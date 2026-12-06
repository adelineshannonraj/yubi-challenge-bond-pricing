/**
 * High-precision numerical primitives:
 * - Neumaier compensated summation (eliminates O(N * eps) drift on long cash-flow schedules)
 * - Fixed-point BigInt micro-unit accounting (1e-8 resolution) for exact monetary parity
 * - Deterministic Mulberry32 PRNG for reproducible out-of-sample stress testing
 */

export const MICRO_SCALE = 100_000_000;
export const MICRO_SCALE_BIGINT = 100_000_000n;

/**
 * Kahan-Babuška-Neumaier compensated sum over an iterable or array of numbers.
 * Maintains precision when summing cash flows of vastly differing magnitudes (e.g. small coupons + large principal).
 */
export function neumaierSum(values: readonly number[]): number {
  let sum = 0;
  let compensation = 0;
  for (let i = 0; i < values.length; i++) {
    const x = values[i];
    const t = sum + x;
    if (Math.abs(sum) >= Math.abs(x)) {
      compensation += (sum - t) + x;
    } else {
      compensation += (x - t) + sum;
    }
    sum = t;
  }
  return sum + compensation;
}

/**
 * Converts a finite floating-point monetary amount into fixed-point 1e-8 BigInt units
 * using banker's rounding (round half to even) to eliminate bias.
 */
export function toMicros(value: number): bigint {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Cannot convert non-finite number to fixed-point micros: ${value}`);
  }
  const scaled = value * MICRO_SCALE;
  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  let rounded: number;
  if (diff > 0.5 + 1e-12) {
    rounded = floor + 1;
  } else if (diff < 0.5 - 1e-12) {
    rounded = floor;
  } else {
    rounded = floor % 2 === 0 ? floor : floor + 1;
  }
  return BigInt(rounded);
}

/** Converts fixed-point 1e-8 BigInt units back to standard JS number. */
export function fromMicros(micros: bigint): number {
  return Number(micros) / MICRO_SCALE;
}

/**
 * Rounds a number to `decimals` decimal places using deterministic half-to-even (banker's rounding).
 */
export function roundDecimal(value: number, decimals = 8): number {
  const factor = 10 ** decimals;
  const scaled = value * factor;
  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  let rounded: number;
  if (diff > 0.5 + 1e-11) {
    rounded = floor + 1;
  } else if (diff < 0.5 - 1e-11) {
    rounded = floor;
  } else {
    rounded = floor % 2 === 0 ? floor : floor + 1;
  }
  return rounded / factor;
}

/**
 * Computes exact accounting parity error at 1e-8 fixed-point precision:
 * |toMicros(dirty) - (toMicros(clean) + toMicros(accrued))| / 1e8.
 */
export function computeAccountingParityError(
  dirtyPrice: number,
  cleanPrice: number,
  accruedInterest: number,
): number {
  const dirtyM = toMicros(dirtyPrice);
  const cleanM = toMicros(cleanPrice);
  const accruedM = toMicros(accruedInterest);
  const diff = dirtyM - (cleanM + accruedM);
  const absDiff = diff < 0n ? -diff : diff;
  return fromMicros(absDiff);
}

/**
 * Allocates `totalAmount` into `weights` (summing to 1 or positive weights) in exact BigInt micros
 * using Largest Remainder Method (Hamilton apportionment) so sum(allocated) === toMicros(totalAmount).
 */
export function allocateExactMicros(totalAmount: number, fractions: readonly number[]): number[] {
  const totalMicros = toMicros(totalAmount);
  const n = fractions.length;
  if (n === 0) return [];

  const exacts = fractions.map((f) => f * Number(totalMicros));
  const floors = exacts.map((v) => BigInt(Math.floor(v)));
  const remainders = exacts.map((v, idx) => ({ idx, rem: v - Math.floor(v) }));

  let allocatedSum = 0n;
  for (const fl of floors) allocatedSum += fl;
  let remaining = totalMicros - allocatedSum;

  remainders.sort((a, b) => b.rem - a.rem || a.idx - b.idx);
  let cursor = 0;
  while (remaining > 0n) {
    floors[remainders[cursor % n].idx] += 1n;
    remaining -= 1n;
    cursor++;
  }
  while (remaining < 0n) {
    const idx = remainders[(n - 1 - (cursor % n)) % n].idx;
    if (floors[idx] > 0n) {
      floors[idx] -= 1n;
      remaining += 1n;
    }
    cursor++;
  }

  return floors.map(fromMicros);
}

/**
 * Deterministic Mulberry32 PRNG returning a function yielding floats in [0, 1).
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
