import type { DayCountConvention, PaymentFrequency } from '../types.ts';
import { civilFromDays, daysFromCivil, isLeapYear } from './calendar.ts';

export interface DayCountContext {
  frequency?: PaymentFrequency;
  refStartEpoch?: number;
  refEndEpoch?: number;
}

/**
 * Computes the exact Day-Count Fraction (year fraction) between two epoch-day dates
 * for all major ISDA / ICMA fixed-income conventions.
 */
export function dayCountFraction(
  startEpoch: number,
  endEpoch: number,
  convention: DayCountConvention,
  ctx: DayCountContext = {},
): number {
  if (endEpoch === startEpoch) return 0;
  if (endEpoch < startEpoch) {
    return -dayCountFraction(endEpoch, startEpoch, convention, ctx);
  }

  switch (convention) {
    case 'ACT/365F':
      return (endEpoch - startEpoch) / 365;

    case 'ACT/360':
      return (endEpoch - startEpoch) / 360;

    case '30/360': {
      const c1 = civilFromDays(startEpoch);
      const c2 = civilFromDays(endEpoch);
      const d1 = c1.day === 31 ? 30 : c1.day;
      const d2 = c2.day === 31 && d1 === 30 ? 30 : c2.day;
      return ((c2.year - c1.year) * 360 + (c2.month - c1.month) * 30 + (d2 - d1)) / 360;
    }

    case '30E/360': {
      const c1 = civilFromDays(startEpoch);
      const c2 = civilFromDays(endEpoch);
      const d1 = c1.day === 31 ? 30 : c1.day;
      const d2 = c2.day === 31 ? 30 : c2.day;
      return ((c2.year - c1.year) * 360 + (c2.month - c1.month) * 30 + (d2 - d1)) / 360;
    }

    case 'ACT/ACT_ISDA':
      return actActIsda(startEpoch, endEpoch);

    case 'ACT/ACT_ICMA': {
      const freq = ctx.frequency ?? 2;
      const refStart = ctx.refStartEpoch;
      const refEnd = ctx.refEndEpoch;
      if (!freq || freq === 0 || refStart === undefined || refEnd === undefined || refEnd <= refStart) {
        return actActIsda(startEpoch, endEpoch);
      }
      return (endEpoch - startEpoch) / (freq * (refEnd - refStart));
    }
  }
}

/**
 * ISDA Actual/Actual day-count: partitions [startEpoch, endEpoch) across calendar years,
 * dividing days in year Y by 366 if leap year else 365.
 */
function actActIsda(startEpoch: number, endEpoch: number): number {
  const c1 = civilFromDays(startEpoch);
  const c2 = civilFromDays(endEpoch);

  if (c1.year === c2.year) {
    const denom = isLeapYear(c1.year) ? 366 : 365;
    return (endEpoch - startEpoch) / denom;
  }

  let total = 0;
  // First partial year: startEpoch to Jan 1 of (c1.year + 1)
  const firstYearEnd = daysFromCivil(c1.year + 1, 1, 1);
  total += (firstYearEnd - startEpoch) / (isLeapYear(c1.year) ? 366 : 365);

  // Full intermediate years contribute 1.0 each
  total += c2.year - c1.year - 1;

  // Final partial year: Jan 1 of c2.year to endEpoch
  const lastYearStart = daysFromCivil(c2.year, 1, 1);
  total += (endEpoch - lastYearStart) / (isLeapYear(c2.year) ? 366 : 365);

  return total;
}
