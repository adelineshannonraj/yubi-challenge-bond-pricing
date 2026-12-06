import type { BondTermSheet, DayCountConvention, MarketContext } from '../types.ts';
import { createSeededRng } from '../math/decimal.ts';
import {
  priceBondFromCleanPrice,
  priceBondFromCurve,
  priceBondFromYield,
} from '../engine/pricer.ts';

export interface BenchmarkMetrics {
  label: string;
  count: number;
  totalMs: number;
  throughputPerSec: number;
  p50Us: number;
  p95Us: number;
  p99Us: number;
  maxUs: number;
  checksum: number;
}

export interface BenchmarkReport {
  seed: number;
  nodeVersion: string;
  platform: string;
  deterministicReplayMatch: boolean;
  suites: BenchmarkMetrics[];
}

function generateBenchmarkWorkload(
  count: number,
  seed: number,
): Array<{ bond: BondTermSheet; market: MarketContext; yieldRate: number }> {
  const rng = createSeededRng(seed);
  const couponTypes: BondTermSheet['couponType'][] = ['Fixed', 'ZeroCoupon', 'StepUp', 'Amortizing', 'Floating'];
  const dayCounts: DayCountConvention[] = [
    'ACT/365F',
    'ACT/360',
    '30/360',
    '30E/360',
    'ACT/ACT_ICMA',
    'ACT/ACT_ISDA',
  ];
  const freqs: BondTermSheet['frequency'][] = [1, 2, 4, 12];
  const bdcs: BondTermSheet['businessDayConvention'][] = [
    'Unadjusted',
    'ModifiedFollowing',
    'Following',
  ];

  const sharedCurve: MarketContext['zeroCurve'] = {
    interpolation: 'LogLinearDF',
    points: [
      { tenorYears: 0.25, zeroRate: 0.062 },
      { tenorYears: 1, zeroRate: 0.065 },
      { tenorYears: 3, zeroRate: 0.069 },
      { tenorYears: 5, zeroRate: 0.072 },
      { tenorYears: 10, zeroRate: 0.075 },
      { tenorYears: 20, zeroRate: 0.077 },
    ],
  };

  const items: Array<{ bond: BondTermSheet; market: MarketContext; yieldRate: number }> = new Array(count);

  for (let i = 0; i < count; i++) {
    const couponType = couponTypes[i % couponTypes.length];
    const frequency = couponType === 'ZeroCoupon' ? 0 : freqs[i % freqs.length];
    const dayCount = dayCounts[i % dayCounts.length];
    const bdc = bdcs[i % bdcs.length];
    const startYear = 2023 + (i % 3);
    const tenor = 2 + Math.floor(rng() * 8);
    const month = 1 + (i % 12);
    const day = 1 + (i % 27);
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');

    const bond: BondTermSheet = {
      id: `BENCH-${i}`,
      faceValue: 1000,
      issueDate: `${startYear}-${mm}-${dd}`,
      maturityDate: `${startYear + tenor}-${mm}-${dd}`,
      couponRate: 0.05 + rng() * 0.06,
      couponType,
      frequency,
      dayCount,
      businessDayConvention: bdc,
      calendar: 'WEEKEND_ONLY',
      couponSteps:
        couponType === 'StepUp'
          ? [{ effectiveDate: `${startYear + 2}-${mm}-${dd}`, annualRate: 0.095 }]
          : undefined,
      floatingSpread: couponType === 'Floating' ? 0.012 : undefined,
    };

    const market: MarketContext = {
      settlementDate: `${startYear + 1}-${mm}-${dd}`,
      referenceIndexRate: 0.066,
      zeroCurve: sharedCurve,
    };

    items[i] = {
      bond,
      market,
      yieldRate: 0.04 + rng() * 0.08,
    };
  }

  return items;
}

function summarizeLatencies(
  label: string,
  latenciesNs: Float64Array,
  totalMs: number,
  checksum: number,
): BenchmarkMetrics {
  const sorted = Float64Array.from(latenciesNs).sort();
  const n = sorted.length;
  const pct = (p: number) => sorted[Math.min(n - 1, Math.floor(p * (n - 1)))] / 1000;
  return {
    label,
    count: n,
    totalMs,
    throughputPerSec: (n / totalMs) * 1000,
    p50Us: pct(0.5),
    p95Us: pct(0.95),
    p99Us: pct(0.99),
    maxUs: sorted[n - 1] / 1000,
    checksum,
  };
}

/**
 * Executes high-throughput pricing, YTM root-solving, and curve-discounting benchmarks
 * plus verifies bit-for-bit deterministic replay across identical seeded workloads.
 */
export function runStressBenchmark(yieldCount = 10000, ytmCount = 3000, seed = 424242): BenchmarkReport {
  const yieldItems = generateBenchmarkWorkload(yieldCount, seed);
  const ytmItems = yieldItems.slice(0, ytmCount);

  // Warmup JIT
  for (let i = 0; i < Math.min(200, yieldItems.length); i++) {
    const it = yieldItems[i];
    priceBondFromYield(it.bond, it.market, it.yieldRate);
  }

  // Suite 1: Yield-to-Price + Greeks (Duration, Convexity, DV01, Elasticity)
  const yieldLatNs = new Float64Array(yieldItems.length);
  let yieldChecksum = 0;
  const t1Start = performance.now();
  for (let i = 0; i < yieldItems.length; i++) {
    const it = yieldItems[i];
    const s0 = process.hrtime.bigint();
    const res = priceBondFromYield(it.bond, it.market, it.yieldRate);
    const s1 = process.hrtime.bigint();
    yieldLatNs[i] = Number(s1 - s0);
    yieldChecksum += res.dirtyPrice;
  }
  const t1Total = performance.now() - t1Start;

  // Determinism replay check on first 500 items
  let replayChecksum = 0;
  for (let i = 0; i < Math.min(500, yieldItems.length); i++) {
    const it = yieldItems[i];
    replayChecksum += priceBondFromYield(it.bond, it.market, it.yieldRate).dirtyPrice;
  }
  let initial500Checksum = 0;
  for (let i = 0; i < Math.min(500, yieldItems.length); i++) {
    const it = yieldItems[i];
    initial500Checksum += priceBondFromYield(it.bond, it.market, it.yieldRate).dirtyPrice;
  }

  // Suite 2: Clean Price -> YTM + Z-Spread Solver
  const ytmLatNs = new Float64Array(ytmItems.length);
  let ytmChecksum = 0;
  const targets = ytmItems.map((it) => priceBondFromYield(it.bond, it.market, it.yieldRate).cleanPrice);
  const t2Start = performance.now();
  for (let i = 0; i < ytmItems.length; i++) {
    const it = ytmItems[i];
    const s0 = process.hrtime.bigint();
    const res = priceBondFromCleanPrice(it.bond, it.market, targets[i]);
    const s1 = process.hrtime.bigint();
    ytmLatNs[i] = Number(s1 - s0);
    ytmChecksum += res.yieldToMaturity;
  }
  const t2Total = performance.now() - t2Start;

  // Suite 3: Spot Zero-Curve Discounting
  const curveLatNs = new Float64Array(ytmItems.length);
  let curveChecksum = 0;
  const t3Start = performance.now();
  for (let i = 0; i < ytmItems.length; i++) {
    const it = ytmItems[i];
    const s0 = process.hrtime.bigint();
    const res = priceBondFromCurve(it.bond, it.market, 0.0075);
    const s1 = process.hrtime.bigint();
    curveLatNs[i] = Number(s1 - s0);
    curveChecksum += res.dirtyPrice;
  }
  const t3Total = performance.now() - t3Start;

  return {
    seed,
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    deterministicReplayMatch: replayChecksum === initial500Checksum,
    suites: [
      summarizeLatencies('Yield -> Full Schedule & Risk Greeks', yieldLatNs, t1Total, yieldChecksum),
      summarizeLatencies('Clean Price -> YTM & Z-Spread Solve', ytmLatNs, t2Total, ytmChecksum),
      summarizeLatencies('Zero-Curve LogLinearDF Discounting', curveLatNs, t3Total, curveChecksum),
    ],
  };
}
