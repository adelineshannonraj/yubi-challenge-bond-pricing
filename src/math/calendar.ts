import type { BusinessDayConvention, CalendarId, ISODate } from '../types.ts';

export interface CivilDate {
  year: number;
  month: number; // 1..12
  day: number;   // 1..31
}

/**
 * Pure integer civil calendar arithmetic (Howard Hinnant algorithm).
 * Completely immune to JS Date timezone/DST quirks and fast for high-throughput pricing.
 */
export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

export function isEndOfMonth(year: number, month: number, day: number): boolean {
  return day === daysInMonth(year, month);
}

/** Parses YYYY-MM-DD strictly without constructing Date objects. */
export function parseISODate(iso: ISODate): CivilDate {
  if (typeof iso !== 'string' || iso.length !== 10 || iso[4] !== '-' || iso[7] !== '-') {
    throw new RangeError(`Invalid ISO date format (expected YYYY-MM-DD): "${iso}"`);
  }
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7));
  const day = Number(iso.slice(8, 10));
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month)
  ) {
    throw new RangeError(`Invalid calendar date: "${iso}"`);
  }
  return { year, month, day };
}

export function formatISODate(year: number, month: number, day: number): ISODate {
  const y = String(year).padStart(4, '0');
  const m = String(month).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Converts civil date (y, m, d) to integer days since 1970-01-01. */
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor((y >= 0 ? y : y - 399) / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** Converts integer epoch days since 1970-01-01 back to civil date (y, m, d). */
export function civilFromDays(epochDays: number): CivilDate {
  const z = epochDays + 719468;
  const era = Math.floor((z >= 0 ? z : z - 146096) / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  const year = y + (month <= 2 ? 1 : 0);
  return { year, month, day };
}

export function isoToEpochDays(iso: ISODate): number {
  const { year, month, day } = parseISODate(iso);
  return daysFromCivil(year, month, day);
}

export function epochDaysToISO(epochDays: number): ISODate {
  const { year, month, day } = civilFromDays(epochDays);
  return formatISODate(year, month, day);
}

/** Returns day of week: 0 = Sunday, 1 = Monday, ..., 6 = Saturday. */
export function dayOfWeek(epochDays: number): number {
  const mod = (epochDays + 4) % 7;
  return mod < 0 ? mod + 7 : mod;
}

/** Adds `months` calendar months to a civil date, respecting optional End-of-Month preservation. */
export function addMonths(date: CivilDate, months: number, preserveEom = false): CivilDate {
  const totalMonths = date.year * 12 + (date.month - 1) + months;
  const newYear = Math.floor(totalMonths / 12);
  const newMonth = ((totalMonths % 12) + 12) % 12 + 1;
  const maxDay = daysInMonth(newYear, newMonth);
  const wasEom = preserveEom && isEndOfMonth(date.year, date.month, date.day);
  const newDay = wasEom ? maxDay : Math.min(date.day, maxDay);
  return { year: newYear, month: newMonth, day: newDay };
}

/**
 * Checks whether an epoch day is a holiday under the given calendar.
 * IN_MUMBAI models weekends + fixed Indian market holidays (Republic Day, Maharashtra Day, Independence Day, Gandhi Jayanti, Christmas).
 */
export function isBusinessDay(epochDays: number, calendar: CalendarId = 'WEEKEND_ONLY'): boolean {
  if (calendar === 'NONE') return true;
  const dow = dayOfWeek(epochDays);
  if (dow === 0 || dow === 6) return false;

  if (calendar === 'IN_MUMBAI') {
    const { month, day } = civilFromDays(epochDays);
    if (
      (month === 1 && day === 26) || // Republic Day
      (month === 5 && day === 1) ||  // Maharashtra Day
      (month === 8 && day === 15) || // Independence Day
      (month === 10 && day === 2) || // Gandhi Jayanti
      (month === 12 && day === 25)   // Christmas
    ) {
      return false;
    }
  }
  return true;
}

/** Adjusts an unadjusted epoch day according to the Business Day Convention and Calendar. */
export function adjustBusinessDay(
  epochDays: number,
  convention: BusinessDayConvention,
  calendar: CalendarId = 'WEEKEND_ONLY',
): number {
  if (convention === 'Unadjusted' || calendar === 'NONE' || isBusinessDay(epochDays, calendar)) {
    return epochDays;
  }

  const orig = civilFromDays(epochDays);

  if (convention === 'Following' || convention === 'ModifiedFollowing') {
    let d = epochDays + 1;
    while (!isBusinessDay(d, calendar)) d++;
    if (convention === 'ModifiedFollowing') {
      const shifted = civilFromDays(d);
      if (shifted.month !== orig.month || shifted.year !== orig.year) {
        d = epochDays - 1;
        while (!isBusinessDay(d, calendar)) d--;
      }
    }
    return d;
  }

  // Preceding or ModifiedPreceding
  let d = epochDays - 1;
  while (!isBusinessDay(d, calendar)) d--;
  if (convention === 'ModifiedPreceding') {
    const shifted = civilFromDays(d);
    if (shifted.month !== orig.month || shifted.year !== orig.year) {
      d = epochDays + 1;
      while (!isBusinessDay(d, calendar)) d++;
    }
  }
  return d;
}
