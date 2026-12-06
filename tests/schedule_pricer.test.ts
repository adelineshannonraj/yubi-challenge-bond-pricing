import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { BondTermSheet, MarketContext } from '../src/types.ts';
import { generateCashFlowSchedule, MAX_FACE_VALUE } from '../src/engine/schedule.ts';
import {
  priceBondByQuote,
  priceBondFromCleanPrice,
  priceBondFromCurve,
  priceBondFromDirtyPrice,
  priceBondFromYield,
} from '../src/engine/pricer.ts';
import { ZeroCurve } from '../src/engine/curve.ts';

describe('Schedule Generation & Complex Term-Sheet Conventions', () => {
  it('generates ShortFirst vs LongFirst stubs accurately', () => {
    const base: BondTermSheet = {
      id: 'STUB-TEST',
      faceValue: 1000,
      issueDate: '2025-04-01',
      maturityDate: '2027-01-15',
      couponRate: 0.08,
      couponType: 'Fixed',
      frequency: 2,
      dayCount: '30/360',
      businessDayConvention: 'Unadjusted',
      stubConvention: 'ShortFirst',
    };
    const shortSched = generateCashFlowSchedule(base);
    assert.equal(shortSched.length, 4); // 2025-04-01..07-15, ..2026-01-15, ..07-15, ..2027-01-15
    assert.equal(shortSched[0].accrualStart, '2025-04-01');
    assert.equal(shortSched[0].accrualEnd, '2025-07-15');

    const longSched = generateCashFlowSchedule({ ...base, stubConvention: 'LongFirst' });
    assert.equal(longSched.length, 3); // merged first stub: 2025-04-01..2026-01-15
    assert.equal(longSched[0].accrualStart, '2025-04-01');
    assert.equal(longSched[0].accrualEnd, '2026-01-15');
  });

  it('generates ShortLast vs LongLast stubs accurately', () => {
    const base: BondTermSheet = {
      id: 'STUB-LAST',
      faceValue: 1000,
      issueDate: '2025-01-15',
      maturityDate: '2026-10-01',
      couponRate: 0.08,
      couponType: 'Fixed',
      frequency: 2,
      dayCount: '30/360',
      businessDayConvention: 'Unadjusted',
      stubConvention: 'ShortLast',
    };
    const shortLast = generateCashFlowSchedule(base);
    assert.equal(shortLast.length, 4);
    assert.equal(shortLast[3].accrualStart, '2026-07-15');
    assert.equal(shortLast[3].accrualEnd, '2026-10-01');

    const longLast = generateCashFlowSchedule({ ...base, stubConvention: 'LongLast' });
    assert.equal(longLast.length, 3);
    assert.equal(longLast[2].accrualStart, '2026-01-15');
    assert.equal(longLast[2].accrualEnd, '2026-10-01');
  });

  it('conserves exact principal over prime-period amortizing schedules', () => {
    const bond: BondTermSheet = {
      id: 'AMORT-7',
      faceValue: 1000,
      issueDate: '2025-01-15',
      maturityDate: '2026-10-15',
      couponRate: 0.09,
      couponType: 'Amortizing',
      frequency: 4, // 7 quarterly periods => 1000/7 has infinite repeating decimals
      dayCount: 'ACT/365F',
      businessDayConvention: 'Unadjusted',
      stubConvention: 'Regular',
    };
    const sched = generateCashFlowSchedule(bond);
    assert.equal(sched.length, 7);
    const totalPrincipal = sched.reduce((acc, p) => acc + p.principalRepayment, 0);
    assert.ok(Math.abs(totalPrincipal - 1000) < 1e-12);
    assert.ok(sched[1].remainingPrincipalBefore < sched[0].remainingPrincipalBefore);
  });

  it('applies StepUp coupon rates and Floating cap/floor bounds', () => {
    const stepBond: BondTermSheet = {
      id: 'STEP-1',
      faceValue: 1000,
      issueDate: '2025-01-01',
      maturityDate: '2028-01-01',
      couponRate: 0.07,
      couponType: 'StepUp',
      frequency: 1,
      dayCount: '30/360',
      businessDayConvention: 'Unadjusted',
      couponSteps: [
        { effectiveDate: '2026-01-01', annualRate: 0.085 },
        { effectiveDate: '2027-01-01', annualRate: 0.10 },
      ],
    };
    const stepSched = generateCashFlowSchedule(stepBond);
    assert.deepEqual(
      stepSched.map((p) => p.couponRate),
      [0.07, 0.085, 0.10],
    );

    const frn: BondTermSheet = {
      id: 'FRN-CAP',
      faceValue: 1000,
      issueDate: '2025-01-01',
      maturityDate: '2026-01-01',
      couponRate: 0.05,
      couponType: 'Floating',
      frequency: 2,
      dayCount: 'ACT/360',
      businessDayConvention: 'Unadjusted',
      floatingSpread: 0.02,
      floatingFloor: 0.06,
      floatingCap: 0.095,
    };
    const capped = generateCashFlowSchedule(frn, { settlementDate: '2025-01-01', referenceIndexRate: 0.09 });
    assert.equal(capped[0].couponRate, 0.095);
    const floored = generateCashFlowSchedule(frn, { settlementDate: '2025-01-01', referenceIndexRate: 0.02 });
    assert.equal(floored[0].couponRate, 0.06);
  });
});

describe('Bond Pricing, Ex-Dividend, Risk Greeks & Curves', () => {
  const sampleBond: BondTermSheet = {
    id: 'CORP-1',
    faceValue: 1000,
    issueDate: '2024-01-15',
    maturityDate: '2029-01-15',
    couponRate: 0.08,
    couponType: 'Fixed',
    frequency: 2,
    dayCount: '30/360',
    businessDayConvention: 'Unadjusted',
    exDividendDays: 7,
  };

  it('computes negative accrued interest and strips next coupon inside ex-dividend window', () => {
    // Next coupon is 2026-07-15; 2026-07-11 is 4 days prior (inside 7-day ex-div window)
    const exDivRes = priceBondFromYield(sampleBond, { settlementDate: '2026-07-11' }, 0.08);
    assert.ok(exDivRes.accruedInterest < 0);
    const nextPeriod = exDivRes.cashFlows.find((c) => !c.isSettledPast);
    assert.equal(nextPeriod?.isExDividend, true);
    assert.equal(nextPeriod?.couponAmount, 0);
  });

  it('matches finite-difference DV01 and Convexity with analytical derivatives', () => {
    const market: MarketContext = { settlementDate: '2026-01-15' };
    const y0 = 0.085;
    const h = 1e-4; // 1 bp
    const base = priceBondFromYield(sampleBond, market, y0);
    const pUp = priceBondFromYield(sampleBond, market, y0 + h).dirtyPrice;
    const pDn = priceBondFromYield(sampleBond, market, y0 - h).dirtyPrice;
    const fdDv01 = (pDn - pUp) / 2;
    assert.ok(Math.abs(base.dv01 - fdDv01) < 1e-4);

    const fdConvexity = (pUp + pDn - 2 * base.dirtyPrice) / (base.dirtyPrice * h * h);
    assert.ok(Math.abs(base.convexity - fdConvexity) < 1e-2);
  });

  it('supports Linear, LogLinearDF, and NaturalCubicSpline zero-curve interpolation + Z-spread recovery', () => {
    const points = [
      { tenorYears: 0.5, zeroRate: 0.06 },
      { tenorYears: 1.0, zeroRate: 0.065 },
      { tenorYears: 3.0, zeroRate: 0.072 },
      { tenorYears: 5.0, zeroRate: 0.076 },
    ];
    for (const method of ['Linear', 'LogLinearDF', 'NaturalCubicSpline'] as const) {
      const curve = new ZeroCurve(points, method);
      assert.ok(Math.abs(curve.zeroRate(1.0) - 0.065) < 1e-12);
      assert.ok(Math.abs(curve.zeroRate(3.0) - 0.072) < 1e-12);

      const market: MarketContext = {
        settlementDate: '2026-01-15',
        zeroCurve: { interpolation: method, points },
      };
      const priced = priceBondFromCurve(sampleBond, market, 0.0125);
      const recovered = priceBondFromDirtyPrice(sampleBond, market, priced.dirtyPrice);
      assert.ok(Math.abs((recovered.zSpread ?? 0) - 0.0125) < 1e-9);
    }
  });

  it('solves YTM reliably even under negative yields and throws cleanly if matured', () => {
    const market: MarketContext = { settlementDate: '2026-01-15' };
    const negRes = priceBondFromYield(sampleBond, market, -0.025);
    const solved = priceBondFromCleanPrice(sampleBond, market, negRes.cleanPrice);
    assert.ok(Math.abs(solved.yieldToMaturity - -0.025) < 1e-10);

    assert.throws(
      () => priceBondFromYield(sampleBond, { settlementDate: '2030-01-01' }, 0.05),
      RangeError,
    );
  });

  it('rejects non-finite and invalid numeric inputs loudly', () => {
    const market: MarketContext = { settlementDate: '2026-01-15' };
    assert.throws(() => priceBondFromYield(sampleBond, market, Number.POSITIVE_INFINITY), RangeError);
    assert.throws(() => priceBondFromYield(sampleBond, market, Number.NaN), RangeError);
    assert.throws(() => priceBondFromYield(sampleBond, market, -2.5), RangeError);
    assert.throws(() => priceBondFromCleanPrice(sampleBond, market, Number.POSITIVE_INFINITY), RangeError);
    assert.throws(() => priceBondFromDirtyPrice(sampleBond, market, -100), RangeError);
    assert.throws(() => priceBondFromYield({ ...sampleBond, faceValue: 0 }, market, 0.05), RangeError);
    assert.throws(() => priceBondFromYield({ ...sampleBond, couponRate: Number.NaN }, market, 0.05), RangeError);
  });

  it('rejects invalid frequency, unknown dayCount/couponType/BDC/calendar, and unknown quoteMode with field names', () => {
    const market: MarketContext = { settlementDate: '2026-01-15' };

    assert.throws(
      () =>
        priceBondFromYield(
          { ...sampleBond, couponType: 'Fixed', frequency: 0 },
          market,
          0.08,
        ),
      /frequency 0.*ZeroCoupon/i,
    );

    assert.throws(
      () =>
        priceBondFromYield(
          { ...sampleBond, frequency: 7 as unknown as BondTermSheet['frequency'] },
          market,
          0.08,
        ),
      /Invalid frequency 7/i,
    );

    assert.throws(
      () =>
        priceBondFromYield(
          { ...sampleBond, dayCount: 'ACT/999' as unknown as BondTermSheet['dayCount'] },
          market,
          0.08,
        ),
      /Invalid dayCount "ACT\/999"/,
    );

    assert.throws(
      () =>
        priceBondFromYield(
          { ...sampleBond, couponType: 'Convertible' as unknown as BondTermSheet['couponType'] },
          market,
          0.08,
        ),
      /Invalid couponType "Convertible"/,
    );

    assert.throws(
      () =>
        priceBondFromYield(
          { ...sampleBond, businessDayConvention: 'RandomBDC' as unknown as BondTermSheet['businessDayConvention'] },
          market,
          0.08,
        ),
      /Invalid businessDayConvention "RandomBDC"/,
    );

    assert.throws(
      () =>
        priceBondFromYield(
          { ...sampleBond, calendar: 'US_NYSE' as unknown as BondTermSheet['calendar'] },
          market,
          0.08,
        ),
      /Invalid calendar "US_NYSE"/,
    );

    assert.throws(
      () =>
        priceBondByQuote(sampleBond, market, {
          mode: 'foo' as unknown as 'yield',
          value: 1,
        }),
      /Unknown quoteMode "foo"/,
    );
  });
  it('rejects face values above the supported notional ceiling instead of drifting past the parity tolerance', () => {
    const market: MarketContext = { settlementDate: '2026-01-15' };
    const atCeiling = priceBondFromYield({ ...sampleBond, faceValue: MAX_FACE_VALUE }, market, 0.08);
    assert.ok(atCeiling.accountingParityError <= 1e-8);
    assert.throws(
      () => priceBondFromYield({ ...sampleBond, faceValue: MAX_FACE_VALUE * 2 }, market, 0.08),
      /exceeds the supported maximum/,
    );
    assert.throws(
      () => priceBondFromYield({ ...sampleBond, faceValue: 1e12 }, market, 0.08),
      RangeError,
    );
  });

  it('names the offending date field and rejects non-numeric quote values', () => {
    const market: MarketContext = { settlementDate: '2026-01-15' };
    assert.throws(
      () => priceBondFromYield({ ...sampleBond, maturityDate: '2030-13-45' }, market, 0.08),
      /maturityDate "2030-13-45" is not a valid YYYY-MM-DD date/,
    );
    assert.throws(
      () => priceBondFromYield({ ...sampleBond, issueDate: '15/06/2025' }, market, 0.08),
      /issueDate "15\/06\/2025" is not a valid/,
    );
    assert.throws(
      () =>
        priceBondByQuote(sampleBond, market, {
          mode: 'yield',
          value: '0.08' as unknown as number,
        }),
      /yield quote value must be a number/,
    );
  });
});
