import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  addMonths,
  adjustBusinessDay,
  dayOfWeek,
  daysFromCivil,
  epochDaysToISO,
  isBusinessDay,
  isLeapYear,
  isoToEpochDays,
} from '../src/math/calendar.ts';
import { dayCountFraction } from '../src/math/daycount.ts';

describe('Calendar & Civil Date Arithmetic', () => {
  it('handles leap years including century rules (1900 vs 2000 vs 2024)', () => {
    assert.equal(isLeapYear(2024), true);
    assert.equal(isLeapYear(2025), false);
    assert.equal(isLeapYear(2000), true);
    assert.equal(isLeapYear(1900), false);
    assert.equal(isoToEpochDays('1970-01-01'), 0);
    assert.equal(epochDaysToISO(isoToEpochDays('2024-02-29')), '2024-02-29');
  });

  it('rejects invalid calendar dates like Feb 29 in non-leap year', () => {
    assert.throws(() => isoToEpochDays('2025-02-29'), RangeError);
    assert.throws(() => isoToEpochDays('2025-13-01'), RangeError);
    assert.throws(() => isoToEpochDays('bad-date'), RangeError);
  });

  it('preserves End-of-Month when adding months', () => {
    const jan31 = { year: 2024, month: 1, day: 31 };
    const feb = addMonths(jan31, 1, true);
    assert.deepEqual(feb, { year: 2024, month: 2, day: 29 });
    const mar = addMonths(feb, 1, true);
    assert.deepEqual(mar, { year: 2024, month: 3, day: 31 });
  });

  it('applies ModifiedFollowing month-end rollback and IN_MUMBAI holidays', () => {
    // 2026-01-31 is Saturday; Following would enter Feb (2026-02-02), so ModifiedFollowing rolls back to 2026-01-30 (Friday)
    const satJan31 = isoToEpochDays('2026-01-31');
    assert.equal(dayOfWeek(satJan31), 6);
    const modFol = adjustBusinessDay(satJan31, 'ModifiedFollowing', 'WEEKEND_ONLY');
    assert.equal(epochDaysToISO(modFol), '2026-01-30');

    // 2026-01-26 is Monday (Republic Day in IN_MUMBAI)
    const repDay = isoToEpochDays('2026-01-26');
    assert.equal(isBusinessDay(repDay, 'WEEKEND_ONLY'), true);
    assert.equal(isBusinessDay(repDay, 'IN_MUMBAI'), false);
    assert.equal(
      epochDaysToISO(adjustBusinessDay(repDay, 'Following', 'IN_MUMBAI')),
      '2026-01-27',
    );
  });
});

describe('Day-Count Conventions', () => {
  it('computes ACT/365F and ACT/360 across leap boundary accurately', () => {
    const d1 = daysFromCivil(2024, 1, 1);
    const d2 = daysFromCivil(2025, 1, 1); // 2024 has 366 days
    assert.equal(dayCountFraction(d1, d2, 'ACT/365F'), 366 / 365);
    assert.equal(dayCountFraction(d1, d2, 'ACT/360'), 366 / 360);
    assert.equal(dayCountFraction(d1, d2, 'ACT/ACT_ISDA'), 1.0);
  });

  it('computes 30/360 US vs 30E/360 differences on 31st day boundaries', () => {
    const d1 = isoToEpochDays('2025-01-30');
    const d2 = isoToEpochDays('2025-03-31');
    // Under 30/360 US: d1=30 -> d2=31 becomes 30 => 60/360
    assert.equal(dayCountFraction(d1, d2, '30/360'), 60 / 360);

    const jan29 = isoToEpochDays('2025-01-29');
    // Under 30/360 US: d1=29, so d2=31 stays 31 => 62/360; under 30E/360 d2=31 always becomes 30 => 61/360
    assert.equal(dayCountFraction(jan29, d2, '30/360'), 62 / 360);
    assert.equal(dayCountFraction(jan29, d2, '30E/360'), 61 / 360);
  });

  it('computes ACT/ACT_ICMA semi-annual full and partial fractions', () => {
    const refStart = isoToEpochDays('2025-01-15');
    const refEnd = isoToEpochDays('2025-07-15');
    const mid = isoToEpochDays('2025-04-15');
    assert.equal(
      dayCountFraction(refStart, refEnd, 'ACT/ACT_ICMA', {
        frequency: 2,
        refStartEpoch: refStart,
        refEndEpoch: refEnd,
      }),
      0.5,
    );
    const partial = dayCountFraction(refStart, mid, 'ACT/ACT_ICMA', {
      frequency: 2,
      refStartEpoch: refStart,
      refEndEpoch: refEnd,
    });
    assert.ok(Math.abs(partial - 90 / (2 * 181)) < 1e-12);
  });
});
