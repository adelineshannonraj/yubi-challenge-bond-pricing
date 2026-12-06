import type { BondTermSheet, ISODate, MarketContext } from '../types.ts';
import {
  addMonths,
  adjustBusinessDay,
  daysFromCivil,
  epochDaysToISO,
  isEndOfMonth,
  isoToEpochDays,
  parseISODate,
} from '../math/calendar.ts';
import { dayCountFraction } from '../math/daycount.ts';
import { allocateExactMicros, toMicros, fromMicros } from '../math/decimal.ts';
import { ZeroCurve } from './curve.ts';

export interface GeneratedPeriod {
  periodIndex: number;
  unadjStartEpoch: number;
  unadjEndEpoch: number;
  refStartEpoch: number;
  refEndEpoch: number;
  paymentEpoch: number;
  accrualStart: ISODate;
  accrualEnd: ISODate;
  paymentDate: ISODate;
  dayCountFraction: number;
  couponRate: number;
  remainingPrincipalBefore: number;
  couponAmount: number;
  principalRepayment: number;
  totalCashFlow: number;
}

const VALID_DAY_COUNTS = new Set([
  'ACT/365F',
  'ACT/360',
  '30/360',
  '30E/360',
  'ACT/ACT_ICMA',
  'ACT/ACT_ISDA',
]);

const VALID_COUPON_TYPES = new Set([
  'Fixed',
  'ZeroCoupon',
  'StepUp',
  'Amortizing',
  'Floating',
]);

const VALID_FREQUENCIES = new Set([0, 1, 2, 4, 12]);

const VALID_BDCS = new Set([
  'Unadjusted',
  'Following',
  'ModifiedFollowing',
  'Preceding',
  'ModifiedPreceding',
]);

const VALID_CALENDARS = new Set(['WEEKEND_ONLY', 'IN_MUMBAI', 'NONE']);

/**
 * Largest faceValue for which the 1e-8 fixed-point accounting guarantee holds: dirty * 1e8 must stay
 * below 2^53 (~9.0e15) to be exactly representable in a double, and a premium bond's dirty price can
 * exceed its face value, so we leave headroom. Larger inputs are rejected instead of silently drifting.
 */
export const MAX_FACE_VALUE = 5e7;

const VALID_STUBS = new Set(['Regular', 'ShortFirst', 'LongFirst', 'ShortLast', 'LongLast']);

/** Parses an ISO date, naming the offending field in the error message. */
function dateField(field: string, value: string): number {
  try {
    return isoToEpochDays(value);
  } catch {
    throw new RangeError(`${field} ${JSON.stringify(value)} is not a valid YYYY-MM-DD date`);
  }
}

/**
 * Validates all term-sheet conventions, numeric bounds, and dates up front with field-specific errors.
 */
export function validateBond(
  bond: BondTermSheet,
  market?: Pick<MarketContext, 'settlementDate' | 'zeroCurve' | 'referenceIndexRate'>,
): { issueEpoch: number; maturityEpoch: number } {
  if (!bond || typeof bond !== 'object') {
    throw new RangeError('Bond term sheet must be an object.');
  }
  if (!VALID_COUPON_TYPES.has(bond.couponType)) {
    throw new RangeError(
      `Invalid couponType "${String(bond.couponType)}"; expected one of Fixed, ZeroCoupon, StepUp, Amortizing, Floating`,
    );
  }
  if (!VALID_FREQUENCIES.has(bond.frequency)) {
    throw new RangeError(
      `Invalid frequency ${String(bond.frequency)}; expected one of 0 (ZeroCoupon only), 1, 2, 4, 12`,
    );
  }
  if (bond.frequency === 0 && bond.couponType !== 'ZeroCoupon') {
    throw new RangeError(
      `Invalid frequency 0 for couponType "${bond.couponType}"; frequency 0 is only allowed for ZeroCoupon bonds`,
    );
  }
  if (!VALID_DAY_COUNTS.has(bond.dayCount)) {
    throw new RangeError(
      `Invalid dayCount "${String(bond.dayCount)}"; expected one of ACT/365F, ACT/360, 30/360, 30E/360, ACT/ACT_ICMA, ACT/ACT_ISDA`,
    );
  }
  if (!VALID_BDCS.has(bond.businessDayConvention)) {
    throw new RangeError(
      `Invalid businessDayConvention "${String(bond.businessDayConvention)}"`,
    );
  }
  if (bond.calendar !== undefined && !VALID_CALENDARS.has(bond.calendar)) {
    throw new RangeError(
      `Invalid calendar "${String(bond.calendar)}"; expected WEEKEND_ONLY, IN_MUMBAI, or NONE`,
    );
  }
  if (bond.stubConvention !== undefined && !VALID_STUBS.has(bond.stubConvention)) {
    throw new RangeError(
      `Invalid stubConvention "${String(bond.stubConvention)}"`,
    );
  }
  if (!(bond.faceValue > 0) || !Number.isFinite(bond.faceValue)) {
    throw new RangeError(`faceValue must be a positive finite number, got ${bond.faceValue}`);
  }
  if (bond.faceValue > MAX_FACE_VALUE) {
    throw new RangeError(
      `faceValue ${bond.faceValue} exceeds the supported maximum ${MAX_FACE_VALUE}; ` +
        `the 1e-8 accounting-parity guarantee cannot be met above this notional`,
    );
  }
  if (!Number.isFinite(bond.couponRate) || bond.couponRate < 0) {
    throw new RangeError(`couponRate must be a finite non-negative number, got ${bond.couponRate}`);
  }
  if (bond.exDividendDays !== undefined && (!Number.isFinite(bond.exDividendDays) || bond.exDividendDays < 0)) {
    throw new RangeError(`exDividendDays must be finite and >= 0, got ${bond.exDividendDays}`);
  }
  if (market?.referenceIndexRate !== undefined && !Number.isFinite(market.referenceIndexRate)) {
    throw new RangeError(`referenceIndexRate must be finite, got ${market.referenceIndexRate}`);
  }
  if (bond.floatingSpread !== undefined && !Number.isFinite(bond.floatingSpread)) {
    throw new RangeError(`floatingSpread must be finite, got ${bond.floatingSpread}`);
  }
  if (bond.floatingFloor !== undefined && !Number.isFinite(bond.floatingFloor)) {
    throw new RangeError(`floatingFloor must be finite, got ${bond.floatingFloor}`);
  }
  if (bond.floatingCap !== undefined && !Number.isFinite(bond.floatingCap)) {
    throw new RangeError(`floatingCap must be finite, got ${bond.floatingCap}`);
  }
  if (
    bond.floatingFloor !== undefined &&
    bond.floatingCap !== undefined &&
    bond.floatingFloor > bond.floatingCap
  ) {
    throw new RangeError(`floatingFloor (${bond.floatingFloor}) cannot exceed floatingCap (${bond.floatingCap})`);
  }

  const issueEpoch = dateField('issueDate', bond.issueDate);
  const maturityEpoch = dateField('maturityDate', bond.maturityDate);
  if (maturityEpoch <= issueEpoch) {
    throw new RangeError(`maturityDate (${bond.maturityDate}) must be strictly after issueDate (${bond.issueDate})`);
  }

  if (bond.couponSteps) {
    for (const step of bond.couponSteps) {
      isoToEpochDays(step.effectiveDate);
      if (!Number.isFinite(step.annualRate) || step.annualRate < 0) {
        throw new RangeError(`couponSteps annualRate must be finite and >= 0, got ${step.annualRate}`);
      }
    }
  }
  if (bond.amortizationSteps) {
    for (const step of bond.amortizationSteps) {
      isoToEpochDays(step.date);
      if (!Number.isFinite(step.principalFraction) || step.principalFraction <= 0) {
        throw new RangeError(`amortizationSteps principalFraction must be finite and > 0, got ${step.principalFraction}`);
      }
    }
  }

  return { issueEpoch, maturityEpoch };
}

/**
 * Generates a deterministic, conservation-exact cash-flow schedule for Fixed, Zero-Coupon,
 * Step-Up, Amortizing, and Floating Rate bonds across arbitrary stub and calendar conventions.
 */
export function generateCashFlowSchedule(
  bond: BondTermSheet,
  market?: Pick<MarketContext, 'settlementDate' | 'zeroCurve' | 'referenceIndexRate'>,
): GeneratedPeriod[] {
  const { issueEpoch, maturityEpoch } = validateBond(bond, market);

  const calendar = bond.calendar ?? 'WEEKEND_ONLY';
  const bdc = bond.businessDayConvention ?? 'ModifiedFollowing';

  // Zero-coupon bullet bond: single terminal principal cash flow
  if (bond.couponType === 'ZeroCoupon') {
    const paymentEpoch = adjustBusinessDay(maturityEpoch, bdc, calendar);
    const dcf = dayCountFraction(issueEpoch, maturityEpoch, bond.dayCount, {
      frequency: 1,
      refStartEpoch: issueEpoch,
      refEndEpoch: maturityEpoch,
    });
    return [
      {
        periodIndex: 1,
        unadjStartEpoch: issueEpoch,
        unadjEndEpoch: maturityEpoch,
        refStartEpoch: issueEpoch,
        refEndEpoch: maturityEpoch,
        paymentEpoch,
        accrualStart: bond.issueDate,
        accrualEnd: bond.maturityDate,
        paymentDate: epochDaysToISO(paymentEpoch),
        dayCountFraction: dcf,
        couponRate: 0,
        remainingPrincipalBefore: bond.faceValue,
        couponAmount: 0,
        principalRepayment: bond.faceValue,
        totalCashFlow: bond.faceValue,
      },
    ];
  }

  const stepMonths = 12 / bond.frequency;
  const stub = bond.stubConvention ?? 'Regular';
  const issueCivil = parseISODate(bond.issueDate);
  const maturityCivil = parseISODate(bond.maturityDate);

  const forwardGen = stub === 'ShortLast' || stub === 'LongLast';
  const unadjDates: number[] = [];

  if (!forwardGen) {
    // Backward schedule generation from maturityDate (standard bond convention)
    const preserveEom = Boolean(
      bond.endOfMonth && isEndOfMonth(maturityCivil.year, maturityCivil.month, maturityCivil.day),
    );
    const rev: number[] = [maturityEpoch];
    let k = 1;
    while (true) {
      const prevCivil = addMonths(maturityCivil, -k * stepMonths, preserveEom);
      const prevEpoch = daysFromCivil(prevCivil.year, prevCivil.month, prevCivil.day);
      if (prevEpoch <= issueEpoch) {
        break;
      }
      rev.push(prevEpoch);
      k++;
    }
    rev.push(issueEpoch);
    rev.reverse();

    // Handle LongFirst stub: merge [0..1] and [1..2] if first period is shorter than a full period
    if (stub === 'LongFirst' && rev.length >= 3) {
      const firstRegularTarget = addMonths(
        parseISODate(epochDaysToISO(rev[1])),
        -stepMonths,
        preserveEom,
      );
      const regularStart = daysFromCivil(
        firstRegularTarget.year,
        firstRegularTarget.month,
        firstRegularTarget.day,
      );
      if (rev[0] > regularStart) {
        rev.splice(1, 1);
      }
    }
    unadjDates.push(...rev);
  } else {
    // Forward schedule generation from issueDate (for ShortLast / LongLast)
    const preserveEom = Boolean(
      bond.endOfMonth && isEndOfMonth(issueCivil.year, issueCivil.month, issueCivil.day),
    );
    unadjDates.push(issueEpoch);
    let k = 1;
    while (true) {
      const nextCivil = addMonths(issueCivil, k * stepMonths, preserveEom);
      const nextEpoch = daysFromCivil(nextCivil.year, nextCivil.month, nextCivil.day);
      if (nextEpoch >= maturityEpoch) {
        break;
      }
      unadjDates.push(nextEpoch);
      k++;
    }
    unadjDates.push(maturityEpoch);

    // Handle LongLast stub: merge penultimate & last if final period is short
    if (stub === 'LongLast' && unadjDates.length >= 3) {
      const n = unadjDates.length;
      const expectedNextCivil = addMonths(
        parseISODate(epochDaysToISO(unadjDates[n - 2])),
        stepMonths,
        preserveEom,
      );
      const expectedNextEpoch = daysFromCivil(
        expectedNextCivil.year,
        expectedNextCivil.month,
        expectedNextCivil.day,
      );
      if (unadjDates[n - 1] < expectedNextEpoch) {
        unadjDates.splice(n - 2, 1);
      }
    }
  }

  const numPeriods = unadjDates.length - 1;
  const principalRepayments = computePrincipalSchedule(bond, unadjDates, calendar, bdc);

  const sortedSteps = bond.couponSteps
    ? [...bond.couponSteps]
        .map((s) => ({ epoch: isoToEpochDays(s.effectiveDate), annualRate: s.annualRate }))
        .sort((a, b) => a.epoch - b.epoch)
    : [];

  const curve =
    bond.couponType === 'Floating' && market?.zeroCurve
      ? new ZeroCurve(market.zeroCurve.points, market.zeroCurve.interpolation)
      : undefined;
  const settEpoch = market?.settlementDate ? isoToEpochDays(market.settlementDate) : issueEpoch;

  let remainingMicros = toMicros(bond.faceValue);
  const periods: GeneratedPeriod[] = new Array(numPeriods);

  for (let i = 0; i < numPeriods; i++) {
    const startEp = unadjDates[i];
    const endEp = unadjDates[i + 1];
    const paymentEpoch = adjustBusinessDay(endEp, bdc, calendar);

    // Reference period for ACT/ACT_ICMA stub handling
    let refStartEpoch = startEp;
    let refEndEpoch = endEp;
    if (bond.dayCount === 'ACT/ACT_ICMA') {
      if (i === 0 && numPeriods > 1) {
        const endCivil = parseISODate(epochDaysToISO(endEp));
        const refStartCivil = addMonths(endCivil, -stepMonths, Boolean(bond.endOfMonth));
        refStartEpoch = daysFromCivil(refStartCivil.year, refStartCivil.month, refStartCivil.day);
      } else if (i === numPeriods - 1 && numPeriods > 1) {
        const startCivil = parseISODate(epochDaysToISO(startEp));
        const refEndCivil = addMonths(startCivil, stepMonths, Boolean(bond.endOfMonth));
        refEndEpoch = daysFromCivil(refEndCivil.year, refEndCivil.month, refEndCivil.day);
      }
    }

    const dcf = dayCountFraction(startEp, endEp, bond.dayCount, {
      frequency: bond.frequency,
      refStartEpoch,
      refEndEpoch,
    });

    const couponRate = resolveCouponRate(
      bond,
      startEp,
      endEp,
      settEpoch,
      sortedSteps,
      curve,
      market?.referenceIndexRate,
    );

    const remainingBefore = fromMicros(remainingMicros);
    const principalRepayment = principalRepayments[i];
    const couponAmount = remainingBefore * couponRate * dcf;
    const totalCashFlow = couponAmount + principalRepayment;

    periods[i] = {
      periodIndex: i + 1,
      unadjStartEpoch: startEp,
      unadjEndEpoch: endEp,
      refStartEpoch,
      refEndEpoch,
      paymentEpoch,
      accrualStart: epochDaysToISO(startEp),
      accrualEnd: epochDaysToISO(endEp),
      paymentDate: epochDaysToISO(paymentEpoch),
      dayCountFraction: dcf,
      couponRate,
      remainingPrincipalBefore: remainingBefore,
      couponAmount,
      principalRepayment,
      totalCashFlow,
    };

    remainingMicros -= toMicros(principalRepayment);
  }

  return periods;
}

function resolveCouponRate(
  bond: BondTermSheet,
  startEp: number,
  endEp: number,
  settEpoch: number,
  sortedSteps: Array<{ epoch: number; annualRate: number }>,
  curve: ZeroCurve | undefined,
  referenceIndexRate: number | undefined,
): number {
  if (bond.couponType === 'StepUp' && sortedSteps.length > 0) {
    let activeRate = bond.couponRate;
    for (const step of sortedSteps) {
      if (step.epoch <= startEp) {
        activeRate = step.annualRate;
      } else {
        break;
      }
    }
    return activeRate;
  }

  if (bond.couponType === 'Floating') {
    let baseRate: number;
    if (referenceIndexRate !== undefined) {
      baseRate = referenceIndexRate;
    } else if (curve) {
      const t1 = Math.max(0, (startEp - settEpoch) / 365);
      const t2 = Math.max(t1 + 1 / 365, (endEp - settEpoch) / 365);
      baseRate = curve.forwardRate(t1, t2);
    } else {
      baseRate = bond.couponRate;
    }

    let eff = baseRate + (bond.floatingSpread ?? 0);
    if (bond.floatingFloor !== undefined) eff = Math.max(eff, bond.floatingFloor);
    if (bond.floatingCap !== undefined) eff = Math.min(eff, bond.floatingCap);
    return eff;
  }

  return bond.couponRate;
}

function computePrincipalSchedule(
  bond: BondTermSheet,
  unadjDates: readonly number[],
  calendar: BondTermSheet['calendar'],
  bdc: BondTermSheet['businessDayConvention'],
): number[] {
  const numPeriods = unadjDates.length - 1;
  const repayments = new Array<number>(numPeriods).fill(0);

  if (bond.couponType !== 'Amortizing' && (!bond.amortizationSteps || bond.amortizationSteps.length === 0)) {
    repayments[numPeriods - 1] = bond.faceValue;
    return repayments;
  }

  if (bond.amortizationSteps && bond.amortizationSteps.length > 0) {
    const fractions = new Array<number>(numPeriods).fill(0);
    const paymentEpochs = unadjDates.slice(1).map((d) => adjustBusinessDay(d, bdc, calendar ?? 'WEEKEND_ONLY'));

    for (const step of bond.amortizationSteps) {
      const targetEp = isoToEpochDays(step.date);
      let bestIdx = numPeriods - 1;
      let bestDist = Infinity;
      for (let i = 0; i < numPeriods; i++) {
        const dUnadj = Math.abs(unadjDates[i + 1] - targetEp);
        const dPay = Math.abs(paymentEpochs[i] - targetEp);
        const d = Math.min(dUnadj, dPay);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      fractions[bestIdx] += step.principalFraction;
    }

    const totalFrac = fractions.reduce((acc, f) => acc + f, 0);
    if (totalFrac <= 0) {
      throw new RangeError('Amortization step fractions must sum to a positive value.');
    }
    const normalized = fractions.map((f) => f / totalFrac);
    return allocateExactMicros(bond.faceValue, normalized);
  }

  // Default Amortizing: equal principal repayment across all periods, exact micro-unit conservation
  const equalWeights = new Array<number>(numPeriods).fill(1 / numPeriods);
  return allocateExactMicros(bond.faceValue, equalWeights);
}
