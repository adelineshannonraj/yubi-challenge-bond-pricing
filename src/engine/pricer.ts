import type {
  BondPricingResult,
  BondTermSheet,
  CashFlowPeriod,
  MarketContext,
  PaymentFrequency,
} from '../types.ts';
import { isoToEpochDays } from '../math/calendar.ts';
import { dayCountFraction } from '../math/daycount.ts';
import {
  computeAccountingParityError,
  neumaierSum,
  roundDecimal,
} from '../math/decimal.ts';
import { solveBracketedNewton } from '../math/rootfinder.ts';
import { ZeroCurve } from './curve.ts';
import { generateCashFlowSchedule, type GeneratedPeriod } from './schedule.ts';

interface ActiveCashFlow {
  period: GeneratedPeriod;
  timeYears: number;
  curveTimeYears: number;
  effectiveCashFlow: number;
  isExDividend: boolean;
}

interface PreparedBondData {
  bond: BondTermSheet;
  settEpoch: number;
  compounding: number;
  schedule: GeneratedPeriod[];
  activeFlows: ActiveCashFlow[];
  accruedInterest: number;
  totalRemainingPrincipal: number;
}

/**
 * Prepares schedule, accrued interest, ex-dividend treatment, and discounting times for a given settlement date.
 */
function prepareBond(bond: BondTermSheet, market: MarketContext): PreparedBondData {
  const settEpoch = isoToEpochDays(market.settlementDate);
  const schedule = generateCashFlowSchedule(bond, market);
  const compounding: number =
    market.yieldCompounding && market.yieldCompounding > 0
      ? market.yieldCompounding
      : bond.frequency > 0
        ? bond.frequency
        : 2;

  const exDivDays = bond.exDividendDays ?? 0;
  let accruedInterest = 0;
  let totalRemainingPrincipal = 0;
  const activeFlows: ActiveCashFlow[] = [];

  const useCumulativeStreetTime =
    bond.dayCount === '30/360' ||
    bond.dayCount === '30E/360' ||
    bond.dayCount === 'ACT/ACT_ICMA';

  let cumulativeStreetTime = 0;
  let firstFutureEncountered = false;

  for (let i = 0; i < schedule.length; i++) {
    const p = schedule[i];
    if (p.paymentEpoch <= settEpoch) {
      continue;
    }

    // Check if settlement falls inside this accrual period (or before next payment)
    const isCurrentPeriod = !firstFutureEncountered;
    firstFutureEncountered = true;

    let isExDividend = false;
    if (isCurrentPeriod && p.unadjStartEpoch < settEpoch) {
      if (exDivDays > 0 && p.paymentEpoch - settEpoch <= exDivDays) {
        isExDividend = true;
        const remainingFrac = dayCountFraction(
          Math.min(settEpoch, p.unadjEndEpoch),
          p.unadjEndEpoch,
          bond.dayCount,
          {
            frequency: bond.frequency,
            refStartEpoch: p.refStartEpoch,
            refEndEpoch: p.refEndEpoch,
          },
        );
        accruedInterest = -p.remainingPrincipalBefore * p.couponRate * remainingFrac;
      } else {
        const accruedFrac = dayCountFraction(
          p.unadjStartEpoch,
          Math.min(settEpoch, p.unadjEndEpoch),
          bond.dayCount,
          {
            frequency: bond.frequency,
            refStartEpoch: p.refStartEpoch,
            refEndEpoch: p.refEndEpoch,
          },
        );
        accruedInterest = p.remainingPrincipalBefore * p.couponRate * accruedFrac;
      }
    }

    let timeYears: number;
    if (useCumulativeStreetTime) {
      if (isCurrentPeriod) {
        const firstPart = dayCountFraction(
          Math.min(settEpoch, p.unadjEndEpoch),
          p.unadjEndEpoch,
          bond.dayCount,
          {
            frequency: bond.frequency,
            refStartEpoch: p.refStartEpoch,
            refEndEpoch: p.refEndEpoch,
          },
        );
        cumulativeStreetTime = firstPart;
      } else {
        cumulativeStreetTime += p.dayCountFraction;
      }
      timeYears = cumulativeStreetTime;
    } else {
      timeYears = dayCountFraction(settEpoch, p.paymentEpoch, bond.dayCount, {
        frequency: bond.frequency,
        refStartEpoch: p.refStartEpoch,
        refEndEpoch: p.refEndEpoch,
      });
    }

    const curveTimeYears = (p.paymentEpoch - settEpoch) / 365;
    const effectiveCashFlow = isExDividend ? p.principalRepayment : p.totalCashFlow;
    totalRemainingPrincipal += p.principalRepayment;

    activeFlows.push({
      period: p,
      timeYears: Math.max(0, timeYears),
      curveTimeYears: Math.max(0, curveTimeYears),
      effectiveCashFlow,
      isExDividend,
    });
  }

  if (activeFlows.length === 0) {
    throw new RangeError(
      `Bond ${bond.id} has no remaining cash flows after settlementDate ${market.settlementDate}`,
    );
  }

  return {
    bond,
    settEpoch,
    compounding,
    schedule,
    activeFlows,
    accruedInterest,
    totalRemainingPrincipal,
  };
}

/**
 * Evaluates dirty price and its first two exact analytical derivatives wrt yield `y`.
 */
function evalPriceAndDerivatives(
  activeFlows: readonly ActiveCashFlow[],
  yieldRate: number,
  compounding: number,
): { dirtyPrice: number; dPdy: number; d2Pdy2: number; macaulayNumerator: number } {
  const base = 1 + yieldRate / compounding;
  if (base <= 1e-12) {
    return {
      dirtyPrice: Number.POSITIVE_INFINITY,
      dPdy: Number.NEGATIVE_INFINITY,
      d2Pdy2: Number.POSITIVE_INFINITY,
      macaulayNumerator: 0,
    };
  }

  const pvs = new Array<number>(activeFlows.length);
  const d1s = new Array<number>(activeFlows.length);
  const d2s = new Array<number>(activeFlows.length);
  const macs = new Array<number>(activeFlows.length);
  const invBase = 1 / base;
  const invM = 1 / compounding;

  for (let i = 0; i < activeFlows.length; i++) {
    const af = activeFlows[i];
    const t = af.timeYears;
    const df = Math.pow(base, -compounding * t);
    const pv = af.effectiveCashFlow * df;
    pvs[i] = pv;
    macs[i] = t * pv;
    d1s[i] = -t * invBase * pv;
    d2s[i] = t * (t + invM) * invBase * invBase * pv;
  }

  return {
    dirtyPrice: neumaierSum(pvs),
    dPdy: neumaierSum(d1s),
    d2Pdy2: neumaierSum(d2s),
    macaulayNumerator: neumaierSum(macs),
  };
}

/**
 * Prices a bond deterministically given a flat Yield-to-Maturity (decimal, e.g., 0.075 for 7.5%).
 */
export function priceBondFromYield(
  bond: BondTermSheet,
  market: MarketContext,
  yieldToMaturity: number,
): BondPricingResult {
  if (!Number.isFinite(yieldToMaturity)) {
    throw new RangeError(`yieldToMaturity must be finite, got ${yieldToMaturity}`);
  }
  const prep = prepareBond(bond, market);
  const { activeFlows, compounding, accruedInterest, totalRemainingPrincipal } = prep;
  if (1 + yieldToMaturity / compounding <= 1e-12) {
    throw new RangeError(
      `yieldToMaturity (${yieldToMaturity}) must be strictly greater than -compounding (-${compounding})`,
    );
  }
  const { dirtyPrice: rawDirty, dPdy, d2Pdy2, macaulayNumerator } = evalPriceAndDerivatives(
    activeFlows,
    yieldToMaturity,
    compounding,
  );

  const dirtyPrice = roundDecimal(rawDirty, 8);
  const accruedRounded = roundDecimal(accruedInterest, 8);
  const cleanPrice = roundDecimal(dirtyPrice - accruedRounded, 8);
  const parityErr = computeAccountingParityError(dirtyPrice, cleanPrice, accruedRounded);

  const base = 1 + yieldToMaturity / compounding;
  const macDur = rawDirty > 0 ? macaulayNumerator / rawDirty : 0;
  const modDur = rawDirty > 0 ? -dPdy / rawDirty : 0;
  const convexity = rawDirty > 0 ? d2Pdy2 / rawDirty : 0;
  const dv01 = modDur * rawDirty * 0.0001;
  const priceYieldElasticity = rawDirty > 0 ? (yieldToMaturity / rawDirty) * dPdy : 0;

  const activeMap = new Map<number, ActiveCashFlow>();
  for (const af of activeFlows) {
    activeMap.set(af.period.periodIndex, af);
  }

  const cashFlows: CashFlowPeriod[] = prep.schedule.map((p) => {
    const af = activeMap.get(p.periodIndex);
    if (!af) {
      return {
        periodIndex: p.periodIndex,
        accrualStart: p.accrualStart,
        accrualEnd: p.accrualEnd,
        paymentDate: p.paymentDate,
        dayCountFraction: p.dayCountFraction,
        couponRate: p.couponRate,
        remainingPrincipalBefore: p.remainingPrincipalBefore,
        couponAmount: p.couponAmount,
        principalRepayment: p.principalRepayment,
        totalCashFlow: p.totalCashFlow,
        timeToPaymentYears: 0,
        discountFactor: 0,
        presentValue: 0,
        isSettledPast: true,
        isExDividend: false,
      };
    }

    const df = Math.pow(base, -compounding * af.timeYears);
    return {
      periodIndex: p.periodIndex,
      accrualStart: p.accrualStart,
      accrualEnd: p.accrualEnd,
      paymentDate: p.paymentDate,
      dayCountFraction: p.dayCountFraction,
      couponRate: p.couponRate,
      remainingPrincipalBefore: p.remainingPrincipalBefore,
      couponAmount: af.isExDividend ? 0 : p.couponAmount,
      principalRepayment: p.principalRepayment,
      totalCashFlow: af.effectiveCashFlow,
      timeToPaymentYears: af.timeYears,
      discountFactor: df,
      presentValue: af.effectiveCashFlow * df,
      isSettledPast: false,
      isExDividend: af.isExDividend,
    };
  });

  const scalePct = 100 / bond.faceValue;

  return {
    bondId: bond.id,
    settlementDate: market.settlementDate,
    dirtyPrice,
    cleanPrice,
    accruedInterest: accruedRounded,
    cleanPricePct: roundDecimal(cleanPrice * scalePct, 6),
    dirtyPricePct: roundDecimal(dirtyPrice * scalePct, 6),
    accountingParityError: parityErr,
    yieldToMaturity,
    macaulayDuration: macDur,
    modifiedDuration: modDur,
    convexity,
    dv01,
    priceYieldElasticity,
    totalRemainingPrincipal,
    cashFlows,
  };
}

/**
 * Solves exact Yield-to-Maturity (and Z-spread if zeroCurve is present) from a market Dirty Price.
 */
export function priceBondFromDirtyPrice(
  bond: BondTermSheet,
  market: MarketContext,
  targetDirtyPrice: number,
): BondPricingResult {
  if (!(targetDirtyPrice > 0) || !Number.isFinite(targetDirtyPrice)) {
    throw new RangeError(`targetDirtyPrice must be positive and finite, got ${targetDirtyPrice}`);
  }
  const prep = prepareBond(bond, market);
  const ytm = solveYtmFromPrepared(prep, targetDirtyPrice);
  const zSpread = market.zeroCurve
    ? solveZSpreadFromPrepared(prep, new ZeroCurve(market.zeroCurve.points, market.zeroCurve.interpolation), targetDirtyPrice)
    : undefined;
  const priced = priceBondFromYield(bond, market, ytm);
  return zSpread !== undefined ? { ...priced, zSpread } : priced;
}

/**
 * Solves exact Yield-to-Maturity (and optional Z-spread) from a market Clean Price.
 */
export function priceBondFromCleanPrice(
  bond: BondTermSheet,
  market: MarketContext,
  targetCleanPrice: number,
): BondPricingResult {
  if (!Number.isFinite(targetCleanPrice)) {
    throw new RangeError(`targetCleanPrice must be finite, got ${targetCleanPrice}`);
  }
  const prep = prepareBond(bond, market);
  const targetDirtyPrice = targetCleanPrice + prep.accruedInterest;
  if (!Number.isFinite(targetDirtyPrice) || !(targetDirtyPrice > 0)) {
    throw new RangeError(`Resulting dirty price must be positive and finite (clean=${targetCleanPrice}, accrued=${prep.accruedInterest})`);
  }
  const ytm = solveYtmFromPrepared(prep, targetDirtyPrice);
  const zSpread = market.zeroCurve
    ? solveZSpreadFromPrepared(prep, new ZeroCurve(market.zeroCurve.points, market.zeroCurve.interpolation), targetDirtyPrice)
    : undefined;
  const priced = priceBondFromYield(bond, market, ytm);
  return zSpread !== undefined ? { ...priced, zSpread } : priced;
}

/**
 * Prices a bond directly against the spot ZeroCurve in `market.zeroCurve`,
 * computing exact curve-discounted dirty/clean prices, equivalent YTM, and risk metrics.
 */
export function priceBondFromCurve(
  bond: BondTermSheet,
  market: MarketContext,
  zSpread = 0,
): BondPricingResult {
  if (!Number.isFinite(zSpread)) {
    throw new RangeError(`zSpread must be finite, got ${zSpread}`);
  }
  if (!market.zeroCurve) {
    throw new Error('priceBondFromCurve requires market.zeroCurve to be specified.');
  }
  const curve = new ZeroCurve(market.zeroCurve.points, market.zeroCurve.interpolation);
  const prep = prepareBond(bond, market);
  const { activeFlows, accruedInterest, totalRemainingPrincipal } = prep;

  const pvs = new Array<number>(activeFlows.length);
  const dfs = new Array<number>(activeFlows.length);
  for (let i = 0; i < activeFlows.length; i++) {
    const af = activeFlows[i];
    const df = curve.discountFactor(af.curveTimeYears, zSpread);
    dfs[i] = df;
    pvs[i] = af.effectiveCashFlow * df;
  }

  const rawDirty = neumaierSum(pvs);
  const equivYtm = solveYtmFromPrepared(prep, rawDirty);
  const { dPdy, d2Pdy2, macaulayNumerator } = evalPriceAndDerivatives(
    activeFlows,
    equivYtm,
    prep.compounding,
  );

  const dirtyPrice = roundDecimal(rawDirty, 8);
  const accruedRounded = roundDecimal(accruedInterest, 8);
  const cleanPrice = roundDecimal(dirtyPrice - accruedRounded, 8);
  const parityErr = computeAccountingParityError(dirtyPrice, cleanPrice, accruedRounded);

  const activeMap = new Map<number, { af: ActiveCashFlow; df: number; pv: number }>();
  for (let i = 0; i < activeFlows.length; i++) {
    activeMap.set(activeFlows[i].period.periodIndex, {
      af: activeFlows[i],
      df: dfs[i],
      pv: pvs[i],
    });
  }

  const cashFlows: CashFlowPeriod[] = prep.schedule.map((p) => {
    const entry = activeMap.get(p.periodIndex);
    if (!entry) {
      return {
        periodIndex: p.periodIndex,
        accrualStart: p.accrualStart,
        accrualEnd: p.accrualEnd,
        paymentDate: p.paymentDate,
        dayCountFraction: p.dayCountFraction,
        couponRate: p.couponRate,
        remainingPrincipalBefore: p.remainingPrincipalBefore,
        couponAmount: p.couponAmount,
        principalRepayment: p.principalRepayment,
        totalCashFlow: p.totalCashFlow,
        timeToPaymentYears: 0,
        discountFactor: 0,
        presentValue: 0,
        isSettledPast: true,
        isExDividend: false,
      };
    }
    return {
      periodIndex: p.periodIndex,
      accrualStart: p.accrualStart,
      accrualEnd: p.accrualEnd,
      paymentDate: p.paymentDate,
      dayCountFraction: p.dayCountFraction,
      couponRate: p.couponRate,
      remainingPrincipalBefore: p.remainingPrincipalBefore,
      couponAmount: entry.af.isExDividend ? 0 : p.couponAmount,
      principalRepayment: p.principalRepayment,
      totalCashFlow: entry.af.effectiveCashFlow,
      timeToPaymentYears: entry.af.curveTimeYears,
      discountFactor: entry.df,
      presentValue: entry.pv,
      isSettledPast: false,
      isExDividend: entry.af.isExDividend,
    };
  });

  const macDur = rawDirty > 0 ? macaulayNumerator / rawDirty : 0;
  const modDur = rawDirty > 0 ? -dPdy / rawDirty : 0;
  const convexity = rawDirty > 0 ? d2Pdy2 / rawDirty : 0;
  const dv01 = modDur * rawDirty * 0.0001;
  const priceYieldElasticity = rawDirty > 0 ? (equivYtm / rawDirty) * dPdy : 0;
  const scalePct = 100 / bond.faceValue;

  return {
    bondId: bond.id,
    settlementDate: market.settlementDate,
    dirtyPrice,
    cleanPrice,
    accruedInterest: accruedRounded,
    cleanPricePct: roundDecimal(cleanPrice * scalePct, 6),
    dirtyPricePct: roundDecimal(dirtyPrice * scalePct, 6),
    accountingParityError: parityErr,
    yieldToMaturity: equivYtm,
    zSpread,
    macaulayDuration: macDur,
    modifiedDuration: modDur,
    convexity,
    dv01,
    priceYieldElasticity,
    totalRemainingPrincipal,
    cashFlows,
  };
}

export type BondQuoteInput =
  | { mode: 'yield'; value: number }
  | { mode: 'cleanPrice'; value: number }
  | { mode: 'dirtyPrice'; value: number }
  | { mode: 'curve'; zSpread?: number; value?: number };

/**
 * Dispatches bond valuation strictly by quote mode, rejecting unknown quote modes loudly.
 */
export function priceBondByQuote(
  bond: BondTermSheet,
  market: MarketContext,
  quote: BondQuoteInput,
): BondPricingResult {
  const mode = (quote as { mode?: unknown })?.mode;
  const rawValue = (quote as { value?: unknown })?.value;
  if ((mode === 'yield' || mode === 'cleanPrice' || mode === 'dirtyPrice') && typeof rawValue !== 'number') {
    throw new RangeError(
      `${mode} quote value must be a number, got ${JSON.stringify(rawValue)} (${typeof rawValue})`,
    );
  }
  switch (mode) {
    case 'yield':
      return priceBondFromYield(bond, market, (quote as { value: number }).value);
    case 'cleanPrice':
      return priceBondFromCleanPrice(bond, market, (quote as { value: number }).value);
    case 'dirtyPrice':
      return priceBondFromDirtyPrice(bond, market, (quote as { value: number }).value);
    case 'curve': {
      const q = quote as { zSpread?: number; value?: number };
      return priceBondFromCurve(bond, market, q.zSpread ?? q.value ?? 0);
    }
    default:
      throw new RangeError(
        `Unknown quoteMode "${String(mode)}" for bond ${bond.id}; expected yield, cleanPrice, dirtyPrice, or curve`,
      );
  }
}

function solveYtmFromPrepared(prep: PreparedBondData, targetDirtyPrice: number): number {
  const m = prep.compounding;
  const lowerMin = -0.95 * m + 1e-5;
  let lo = Math.max(lowerMin, -0.5);
  let hi = 1.0;

  // Dynamically bracket targetDirtyPrice (monotonically decreasing P(y))
  while (evalPriceAndDerivatives(prep.activeFlows, lo, m).dirtyPrice < targetDirtyPrice && lo > lowerMin) {
    lo = Math.max(lowerMin, lo * 2 - 0.1);
  }
  while (evalPriceAndDerivatives(prep.activeFlows, hi, m).dirtyPrice > targetDirtyPrice && hi < 20.0) {
    hi *= 2;
  }

  const guess = Math.max(lo + 1e-4, Math.min(hi - 1e-4, prep.bond.couponRate || 0.06));
  const res = solveBracketedNewton(
    (y) => {
      const { dirtyPrice, dPdy } = evalPriceAndDerivatives(prep.activeFlows, y, m);
      return [dirtyPrice - targetDirtyPrice, dPdy];
    },
    {
      lowerBound: lo,
      upperBound: hi,
      initialGuess: guess,
      tolerance: 1e-12,
      maxIterations: 100,
    },
  );
  return res.root;
}

function solveZSpreadFromPrepared(
  prep: PreparedBondData,
  curve: ZeroCurve,
  targetDirtyPrice: number,
): number {
  const evalSpread = (s: number): [number, number] => {
    const pvs = new Array<number>(prep.activeFlows.length);
    const d1s = new Array<number>(prep.activeFlows.length);
    for (let i = 0; i < prep.activeFlows.length; i++) {
      const af = prep.activeFlows[i];
      const df = curve.discountFactor(af.curveTimeYears, s);
      const pv = af.effectiveCashFlow * df;
      pvs[i] = pv;
      d1s[i] = -af.curveTimeYears * pv;
    }
    return [neumaierSum(pvs) - targetDirtyPrice, neumaierSum(d1s)];
  };

  let lo = -0.5;
  let hi = 1.0;
  while (evalSpread(lo)[0] < 0 && lo > -2.0) lo *= 2;
  while (evalSpread(hi)[0] > 0 && hi < 5.0) hi *= 2;

  const res = solveBracketedNewton(evalSpread, {
    lowerBound: lo,
    upperBound: hi,
    initialGuess: 0.01,
    tolerance: 1e-12,
    maxIterations: 100,
  });
  return res.root;
}
