import type {
  BondTermSheet,
  DayCountConvention,
  DemandModel,
  MarketContext,
} from '../types.ts';
import { isoToEpochDays } from '../math/calendar.ts';
import { dayCountFraction } from '../math/daycount.ts';
import { createSeededRng, neumaierSum } from '../math/decimal.ts';
import {
  priceBondFromCleanPrice,
  priceBondFromCurve,
  priceBondFromDirtyPrice,
  priceBondFromYield,
} from '../engine/pricer.ts';
import { generateCashFlowSchedule } from '../engine/schedule.ts';
import { analyzeDemandElasticity, solveMarketClearing } from '../engine/elasticity.ts';

export interface InvariantCheckReport {
  name: string;
  casesTested: number;
  passed: boolean;
  maxObservedError: number;
  tolerance: number;
  detail: string;
}

export interface InvariantSuiteSummary {
  allPassed: boolean;
  totalChecks: number;
  totalCasesTested: number;
  elapsedMs: number;
  reports: InvariantCheckReport[];
}

const CONVENTIONS: DayCountConvention[] = [
  'ACT/365F',
  'ACT/360',
  '30/360',
  '30E/360',
  'ACT/ACT_ICMA',
  'ACT/ACT_ISDA',
];

function buildStressCorpus(seed = 20261206, count = 120): Array<{ bond: BondTermSheet; market: MarketContext; ytm: number }> {
  const rng = createSeededRng(seed);
  const couponTypes: BondTermSheet['couponType'][] = ['Fixed', 'ZeroCoupon', 'StepUp', 'Amortizing', 'Floating'];
  const freqs: BondTermSheet['frequency'][] = [1, 2, 4, 12];
  const bdcs: BondTermSheet['businessDayConvention'][] = [
    'Unadjusted',
    'Following',
    'ModifiedFollowing',
    'Preceding',
    'ModifiedPreceding',
  ];
  const stubs: BondTermSheet['stubConvention'][] = ['Regular', 'ShortFirst', 'LongFirst', 'ShortLast', 'LongLast'];

  const corpus: Array<{ bond: BondTermSheet; market: MarketContext; ytm: number }> = [];

  for (let i = 0; i < count; i++) {
    const couponType = couponTypes[i % couponTypes.length];
    const frequency = couponType === 'ZeroCoupon' ? 0 : freqs[Math.floor(rng() * freqs.length)];
    const dayCount = CONVENTIONS[Math.floor(rng() * CONVENTIONS.length)];
    const bdc = bdcs[Math.floor(rng() * bdcs.length)];
    const stubConvention = stubs[Math.floor(rng() * stubs.length)];

    const startYear = 2022 + Math.floor(rng() * 3);
    const startMonth = 1 + Math.floor(rng() * 12);
    const startDay = 1 + Math.floor(rng() * 28);
    const tenorYears = 1 + Math.floor(rng() * 12);
    const endMonth = ((startMonth - 1 + Math.floor(rng() * 4)) % 12) + 1;
    const endYear = startYear + tenorYears;
    const issueDate = `${startYear}-${String(startMonth).padStart(2, '0')}-${String(startDay).padStart(2, '0')}`;
    const maturityDate = `${endYear}-${String(endMonth).padStart(2, '0')}-${String(startDay).padStart(2, '0')}`;

    // Settlement inside first half of bond life
    const settYear = startYear + Math.floor(rng() * Math.max(1, Math.floor(tenorYears / 2)));
    const settMonth = 1 + Math.floor(rng() * 12);
    const settDay = 1 + Math.floor(rng() * 28);
    const settlementDate = `${settYear}-${String(settMonth).padStart(2, '0')}-${String(settDay).padStart(2, '0')}`;

    const faceValue = [100, 1000, 100000][Math.floor(rng() * 3)];
    const couponRate = 0.02 + rng() * 0.12;
    const ytm = -0.01 + rng() * 0.18; // Includes negative yield edge cases (-1% to +17%)

    const bond: BondTermSheet = {
      id: `STRESS-${i + 1}`,
      faceValue,
      issueDate,
      maturityDate,
      couponRate,
      couponType,
      frequency,
      dayCount,
      businessDayConvention: bdc,
      calendar: i % 3 === 0 ? 'IN_MUMBAI' : 'WEEKEND_ONLY',
      endOfMonth: i % 4 === 0,
      stubConvention,
      exDividendDays: i % 10 === 0 ? 7 : 0,
      couponSteps:
        couponType === 'StepUp'
          ? [
              { effectiveDate: `${startYear + 1}-01-01`, annualRate: couponRate + 0.01 },
              { effectiveDate: `${startYear + 3}-01-01`, annualRate: couponRate + 0.025 },
            ]
          : undefined,
      floatingSpread: couponType === 'Floating' ? 0.015 : undefined,
      floatingFloor: couponType === 'Floating' ? 0.03 : undefined,
      floatingCap: couponType === 'Floating' ? 0.14 : undefined,
    };

    const market: MarketContext = {
      settlementDate,
      referenceIndexRate: 0.065,
      zeroCurve: {
        interpolation: 'LogLinearDF',
        points: [
          { tenorYears: 0.25, zeroRate: 0.061 },
          { tenorYears: 1, zeroRate: 0.064 },
          { tenorYears: 3, zeroRate: 0.068 },
          { tenorYears: 5, zeroRate: 0.071 },
          { tenorYears: 10, zeroRate: 0.074 },
          { tenorYears: 20, zeroRate: 0.076 },
        ],
      },
    };

    corpus.push({ bond, market, ytm });
  }

  return corpus;
}

/**
 * Runs all 8 quantitative and systems invariants across a broad deterministic stress corpus.
 */
export function runInvariantSuite(seed = 20261206): InvariantSuiteSummary {
  const t0 = performance.now();
  const corpus = buildStressCorpus(seed, 120);
  const reports: InvariantCheckReport[] = [];

  // 1. Accounting Parity: Dirty === Clean + Accrued
  {
    let maxErr = 0;
    for (const item of corpus) {
      const res = priceBondFromYield(item.bond, item.market, item.ytm);
      maxErr = Math.max(maxErr, res.accountingParityError);
    }
    reports.push({
      name: '1. Fixed-Point Accounting Parity (Dirty = Clean + Accrued)',
      casesTested: corpus.length,
      passed: maxErr <= 1e-8,
      maxObservedError: maxErr,
      tolerance: 1e-8,
      detail: 'Verifies exact 1e-8 BigInt micro-unit equality across all coupon types, ex-dividend & stub periods.',
    });
  }

  // 2. YTM Round-Trip Parity (Price -> YTM -> Price)
  {
    let maxErr = 0;
    for (const item of corpus) {
      const baseline = priceBondFromYield(item.bond, item.market, item.ytm);
      const fromDirty = priceBondFromDirtyPrice(item.bond, item.market, baseline.dirtyPrice);
      const fromClean = priceBondFromCleanPrice(item.bond, item.market, baseline.cleanPrice);
      const err = Math.max(
        Math.abs(fromDirty.dirtyPrice - baseline.dirtyPrice) / item.bond.faceValue,
        Math.abs(fromClean.cleanPrice - baseline.cleanPrice) / item.bond.faceValue,
      );
      maxErr = Math.max(maxErr, err);
    }
    reports.push({
      name: '2. YTM Root-Finder Round-Trip Parity',
      casesTested: corpus.length * 2,
      passed: maxErr <= 1e-7,
      maxObservedError: maxErr,
      tolerance: 1e-7,
      detail: 'Hybrid Bracketed Newton-Raphson recovers YTM from clean and dirty prices including negative yields.',
    });
  }

  // 3. Price-Yield Monotonicity & Positive Convexity (Jensen's Inequality)
  {
    let violations = 0;
    let maxViolation = 0;
    for (const item of corpus) {
      const y1 = item.ytm;
      const y2 = item.ytm + 0.025;
      const yMid = 0.5 * (y1 + y2);
      const p1 = priceBondFromYield(item.bond, item.market, y1).dirtyPrice;
      const p2 = priceBondFromYield(item.bond, item.market, y2).dirtyPrice;
      const pMid = priceBondFromYield(item.bond, item.market, yMid).dirtyPrice;
      if (!(p1 > p2)) {
        violations++;
        maxViolation = Math.max(maxViolation, p2 - p1);
      }
      const jensenGap = pMid - 0.5 * (p1 + p2);
      if (jensenGap > 1e-6 * item.bond.faceValue) {
        violations++;
        maxViolation = Math.max(maxViolation, jensenGap);
      }
    }
    reports.push({
      name: '3. Strict Price-Yield Monotonicity & Positive Convexity',
      casesTested: corpus.length,
      passed: violations === 0,
      maxObservedError: maxViolation,
      tolerance: 1e-6,
      detail: 'Asserts P(y1) > P(y2) for y1 < y2 and Jensen midpoint convexity P((y1+y2)/2) <= (P(y1)+P(y2))/2.',
    });
  }

  // 4. Principal Conservation Across Amortization Schedules
  {
    let maxErr = 0;
    for (const item of corpus) {
      const sched = generateCashFlowSchedule(item.bond, item.market);
      const sumPrincipal = neumaierSum(sched.map((p) => p.principalRepayment));
      maxErr = Math.max(maxErr, Math.abs(sumPrincipal - item.bond.faceValue));
    }
    reports.push({
      name: '4. Exact Principal Conservation (Sum(Repayments) = FaceValue)',
      casesTested: corpus.length,
      passed: maxErr <= 1e-8,
      maxObservedError: maxErr,
      tolerance: 1e-8,
      detail: 'Hamilton Largest-Remainder micro-unit allocation prevents fractional principal leakage.',
    });
  }

  // 5. Par-Bond & Zero-Coupon Closed-Form Analytical Parity
  {
    let maxErr = 0;
    const parCases: Array<{ coupon: number; freq: 1 | 2 | 4 | 12; years: number; dc: '30/360' | 'ACT/ACT_ICMA' }> = [
      { coupon: 0.06, freq: 1, years: 5, dc: '30/360' },
      { coupon: 0.075, freq: 2, years: 10, dc: '30/360' },
      { coupon: 0.0825, freq: 4, years: 7, dc: 'ACT/ACT_ICMA' },
      { coupon: 0.09, freq: 12, years: 3, dc: '30/360' },
    ];
    for (const pc of parCases) {
      const bond: BondTermSheet = {
        id: 'PAR-CHECK',
        faceValue: 1000,
        issueDate: '2025-01-15',
        maturityDate: `${2025 + pc.years}-01-15`,
        couponRate: pc.coupon,
        couponType: 'Fixed',
        frequency: pc.freq,
        dayCount: pc.dc,
        businessDayConvention: 'Unadjusted',
      };
      const res = priceBondFromYield(bond, { settlementDate: '2025-01-15' }, pc.coupon);
      maxErr = Math.max(maxErr, Math.abs(res.cleanPrice - 1000), Math.abs(res.accruedInterest));
    }
    // Zero-coupon closed form check: F / (1 + y/2)^(2 * T)
    const zeroBond: BondTermSheet = {
      id: 'ZERO-PARITY',
      faceValue: 1000,
      issueDate: '2025-01-15',
      maturityDate: '2030-01-15',
      couponRate: 0,
      couponType: 'ZeroCoupon',
      frequency: 0,
      dayCount: '30/360',
      businessDayConvention: 'Unadjusted',
    };
    const zRes = priceBondFromYield(zeroBond, { settlementDate: '2025-01-15', yieldCompounding: 2 }, 0.08);
    const analytical = 1000 / Math.pow(1 + 0.08 / 2, 10);
    maxErr = Math.max(maxErr, Math.abs(zRes.dirtyPrice - analytical));

    reports.push({
      name: '5. Closed-Form Par-Bond & Zero-Coupon Parity',
      casesTested: parCases.length + 1,
      passed: maxErr <= 1e-8,
      maxObservedError: maxErr,
      tolerance: 1e-8,
      detail: 'Matches exact analytical formulas at coupon-date par pricing and zero-coupon discounting.',
    });
  }

  // 6. Day-Count Additivity & Identity
  {
    const additiveConventions: DayCountConvention[] = ['ACT/365F', 'ACT/360', 'ACT/ACT_ISDA'];
    const dates = ['2023-02-15', '2024-02-29', '2024-12-31', '2025-07-04', '2028-02-29'];
    let maxErr = 0;
    let checks = 0;
    for (const conv of additiveConventions) {
      for (let i = 0; i < dates.length; i++) {
        const d1 = isoToEpochDays(dates[i]);
        maxErr = Math.max(maxErr, Math.abs(dayCountFraction(d1, d1, conv)));
        checks++;
        for (let j = i + 1; j < dates.length; j++) {
          for (let k = j + 1; k < dates.length; k++) {
            const d2 = isoToEpochDays(dates[j]);
            const d3 = isoToEpochDays(dates[k]);
            const err = Math.abs(
              dayCountFraction(d1, d3, conv) -
                (dayCountFraction(d1, d2, conv) + dayCountFraction(d2, d3, conv)),
            );
            maxErr = Math.max(maxErr, err);
            checks++;
          }
        }
      }
    }
    reports.push({
      name: '6. Day-Count Leap-Year Additivity & Zero Identity',
      casesTested: checks,
      passed: maxErr <= 1e-12,
      maxObservedError: maxErr,
      tolerance: 1e-12,
      detail: 'Verifies dcf(d1, d3) = dcf(d1, d2) + dcf(d2, d3) across leap days (2024-02-29, 2028-02-29).',
    });
  }

  // 7. Spot Curve & Z-Spread Round-Trip Recovery
  {
    let maxErr = 0;
    const subset = corpus.slice(0, 40);
    for (let i = 0; i < subset.length; i++) {
      const item = subset[i];
      const injectedSpread = 0.005 + (i % 7) * 0.004;
      const curvePriced = priceBondFromCurve(item.bond, item.market, injectedSpread);
      const recovered = priceBondFromDirtyPrice(item.bond, item.market, curvePriced.dirtyPrice);
      const err = Math.abs((recovered.zSpread ?? 0) - injectedSpread);
      maxErr = Math.max(maxErr, err);
    }
    reports.push({
      name: '7. Spot Zero-Curve & Z-Spread Recovery Parity',
      casesTested: subset.length,
      passed: maxErr <= 1e-7,
      maxObservedError: maxErr,
      tolerance: 1e-7,
      detail: 'Recovers injected Z-spreads over LogLinearDF spot curves from dirty market prices.',
    });
  }

  // 8. Demand Elasticity Identity & Auction Clearing Monotonicity
  {
    const sampleBond = corpus[0].bond.couponType === 'ZeroCoupon' ? corpus[1].bond : corpus[0].bond;
    const sampleMarket = corpus[0].market;
    const constModel: DemandModel = {
      kind: 'ConstantElasticity',
      baseQuantity: 500,
      referencePrice: 100,
      elasticity: -1.75,
    };
    const eRes = analyzeDemandElasticity(sampleBond, sampleMarket, 0.075, constModel);
    let maxErr = Math.abs(eRes.pointElasticity - -1.75);

    const logModel: DemandModel = {
      kind: 'Logistic',
      maxQuantity: 1000,
      midpointPrice: 100,
      steepness: 0.25,
    };
    const cSmall = solveMarketClearing(sampleBond, sampleMarket, 250, logModel);
    const cLarge = solveMarketClearing(sampleBond, sampleMarket, 750, logModel);
    if (!(cLarge.clearingPrice < cSmall.clearingPrice && cLarge.clearingYield > cSmall.clearingYield)) {
      maxErr = Math.max(maxErr, 1);
    }
    reports.push({
      name: '8. Price Elasticity Identity & Clearing Yield Monotonicity',
      casesTested: 3,
      passed: maxErr <= 1e-8,
      maxObservedError: maxErr,
      tolerance: 1e-8,
      detail: 'Verifies exact analytical point elasticity and downward-sloping clearing price as supply scales.',
    });
  }

  const totalCasesTested = reports.reduce((acc, r) => acc + r.casesTested, 0);
  const allPassed = reports.every((r) => r.passed);
  const elapsedMs = performance.now() - t0;

  return {
    allPassed,
    totalChecks: reports.length,
    totalCasesTested,
    elapsedMs,
    reports,
  };
}
