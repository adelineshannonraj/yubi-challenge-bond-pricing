import type { CurvePoint, InterpolationMethod } from '../types.ts';

/**
 * Institutional Zero-Coupon Spot Curve with precomputed spline coefficients.
 * Supports Linear, Log-Linear on Discount Factors, and Natural Cubic Spline interpolation.
 */
export class ZeroCurve {
  readonly tenors: number[];
  readonly rates: number[];
  readonly method: InterpolationMethod;
  private readonly logDfs: number[];
  private readonly splineM: number[]; // Second derivatives for Natural Cubic Spline

  constructor(points: readonly CurvePoint[], method: InterpolationMethod = 'LogLinearDF') {
    if (!points || points.length === 0) {
      throw new Error('ZeroCurve requires at least one tenor point.');
    }

    const sorted = [...points]
      .map((p) => {
        if (!Number.isFinite(p.tenorYears) || p.tenorYears < 0) {
          throw new RangeError(`ZeroCurve tenorYears must be finite and >= 0, got ${p.tenorYears}`);
        }
        if (!Number.isFinite(p.zeroRate)) {
          throw new RangeError(`ZeroCurve zeroRate must be finite, got ${p.zeroRate}`);
        }
        return { tenorYears: p.tenorYears, zeroRate: p.zeroRate };
      })
      .sort((a, b) => a.tenorYears - b.tenorYears);

    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].tenorYears <= sorted[i - 1].tenorYears) {
        throw new Error(`ZeroCurve tenors must be strictly increasing (duplicate at ${sorted[i].tenorYears}).`);
      }
    }

    this.tenors = sorted.map((p) => p.tenorYears);
    this.rates = sorted.map((p) => p.zeroRate);
    this.method = method;
    this.logDfs = sorted.map((p) => -p.zeroRate * p.tenorYears);
    this.splineM = method === 'NaturalCubicSpline' ? computeNaturalCubicSplineM(this.tenors, this.rates) : [];
  }

  /** Returns the continuously-compounded zero rate r(t) at tenor `t` years. */
  zeroRate(t: number): number {
    if (!Number.isFinite(t)) {
      throw new RangeError(`ZeroCurve tenor t must be finite, got ${t}`);
    }
    if (t <= 0) return this.rates[0];
    const n = this.tenors.length;
    if (n === 1 || t <= this.tenors[0]) return this.rates[0];
    if (t >= this.tenors[n - 1]) return this.rates[n - 1];

    const idx = findInterval(this.tenors, t);
    const t0 = this.tenors[idx];
    const t1 = this.tenors[idx + 1];
    const w = (t - t0) / (t1 - t0);

    if (this.method === 'Linear') {
      return this.rates[idx] + w * (this.rates[idx + 1] - this.rates[idx]);
    }

    if (this.method === 'LogLinearDF') {
      const logDf = this.logDfs[idx] + w * (this.logDfs[idx + 1] - this.logDfs[idx]);
      return -logDf / t;
    }

    // NaturalCubicSpline
    const h = t1 - t0;
    const a = (t1 - t) / h;
    const b = (t - t0) / h;
    const m0 = this.splineM[idx];
    const m1 = this.splineM[idx + 1];
    return (
      a * this.rates[idx] +
      b * this.rates[idx + 1] +
      (((a * a * a - a) * m0 + (b * b * b - b) * m1) * (h * h)) / 6
    );
  }

  /**
   * Returns discount factor DF(t) = exp(-(r(t) + spread) * t) for continuous zero curve + Z-spread.
   */
  discountFactor(t: number, zSpread = 0): number {
    if (!Number.isFinite(t) || !Number.isFinite(zSpread)) {
      throw new RangeError(`discountFactor requires finite t and zSpread (got t=${t}, zSpread=${zSpread})`);
    }
    if (t <= 0) return 1.0;
    if (this.method === 'LogLinearDF' && t >= this.tenors[0] && t <= this.tenors[this.tenors.length - 1] && this.tenors.length > 1) {
      const idx = findInterval(this.tenors, t);
      const t0 = this.tenors[idx];
      const t1 = this.tenors[idx + 1];
      const w = (t - t0) / (t1 - t0);
      const logDf = this.logDfs[idx] + w * (this.logDfs[idx + 1] - this.logDfs[idx]);
      return Math.exp(logDf - zSpread * t);
    }
    const r = this.zeroRate(t) + zSpread;
    return Math.exp(-r * t);
  }

  /** Computes instantaneous/discrete forward rate between t1 and t2. */
  forwardRate(t1: number, t2: number): number {
    if (t2 <= t1) throw new RangeError('forwardRate requires t2 > t1');
    const df1 = this.discountFactor(t1);
    const df2 = this.discountFactor(t2);
    return Math.log(df1 / df2) / (t2 - t1);
  }
}

function findInterval(xs: readonly number[], x: number): number {
  let lo = 0;
  let hi = xs.length - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (x >= xs[mid] && x <= xs[mid + 1]) return mid;
    if (x < xs[mid]) hi = mid - 1;
    else lo = mid + 1;
  }
  return Math.max(0, Math.min(xs.length - 2, lo));
}

/**
 * Thomas algorithm tridiagonal solver for Natural Cubic Spline second derivatives (M_0 = M_{n-1} = 0).
 */
function computeNaturalCubicSplineM(x: readonly number[], y: readonly number[]): number[] {
  const n = x.length;
  const m = new Array<number>(n).fill(0);
  if (n <= 2) return m;

  const size = n - 2;
  const a = new Array<number>(size).fill(0);
  const b = new Array<number>(size).fill(0);
  const c = new Array<number>(size).fill(0);
  const d = new Array<number>(size).fill(0);

  for (let i = 1; i <= n - 2; i++) {
    const hPrev = x[i] - x[i - 1];
    const hNext = x[i + 1] - x[i];
    const row = i - 1;
    a[row] = hPrev;
    b[row] = 2 * (hPrev + hNext);
    c[row] = hNext;
    d[row] = 6 * ((y[i + 1] - y[i]) / hNext - (y[i] - y[i - 1]) / hPrev);
  }

  // Forward elimination
  for (let i = 1; i < size; i++) {
    const factor = a[i] / b[i - 1];
    b[i] -= factor * c[i - 1];
    d[i] -= factor * d[i - 1];
  }

  // Back substitution
  const interior = new Array<number>(size).fill(0);
  interior[size - 1] = d[size - 1] / b[size - 1];
  for (let i = size - 2; i >= 0; i--) {
    interior[i] = (d[i] - c[i] * interior[i + 1]) / b[i];
  }

  for (let i = 0; i < size; i++) {
    m[i + 1] = interior[i];
  }
  return m;
}
