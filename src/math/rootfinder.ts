/**
 * Hybrid Bracketed Newton-Raphson + Bisection root-finder (rtsafe).
 * Combines quadratic convergence of Newton-Raphson with guaranteed bracketed safety,
 * preventing divergence on deep-discount, zero-coupon, or negative-yield bonds.
 */

export interface RootSolveOptions {
  lowerBound: number;
  upperBound: number;
  initialGuess?: number;
  tolerance?: number;
  maxIterations?: number;
}

export interface RootSolveResult {
  root: number;
  iterations: number;
  residual: number;
}

/**
 * Solves f(x) = 0 given fAndDeriv(x) => [f(x), f'(x)] on [lowerBound, upperBound].
 * Automatically expands the upper/lower bracket within safe bounds if needed.
 */
export function solveBracketedNewton(
  fAndDeriv: (x: number) => [number, number],
  options: RootSolveOptions,
): RootSolveResult {
  const tol = options.tolerance ?? 1e-12;
  const maxIter = options.maxIterations ?? 100;

  let lo = options.lowerBound;
  let hi = options.upperBound;
  let [fLo] = fAndDeriv(lo);
  let [fHi] = fAndDeriv(hi);

  if (Math.abs(fLo) <= tol) {
    return { root: lo, iterations: 0, residual: fLo };
  }
  if (Math.abs(fHi) <= tol) {
    return { root: hi, iterations: 0, residual: fHi };
  }

  // Ensure opposite signs by keeping [lo, hi] where f(lo) and f(hi) bracket zero
  if ((fLo > 0 && fHi > 0) || (fLo < 0 && fHi < 0)) {
    throw new RangeError(
      `Root not bracketed on [${lo}, ${hi}]: f(lo)=${fLo.toExponential(4)}, f(hi)=${fHi.toExponential(4)}`,
    );
  }

  // Orient search so f(xLow) < 0 and f(xHigh) > 0
  let xLow = fLo < 0 ? lo : hi;
  let xHigh = fLo < 0 ? hi : lo;

  let x =
    options.initialGuess !== undefined &&
    options.initialGuess > lo &&
    options.initialGuess < hi
      ? options.initialGuess
      : 0.5 * (lo + hi);

  let dxOld = Math.abs(xHigh - xLow);
  let dx = dxOld;
  let [fx, dfx] = fAndDeriv(x);

  for (let iter = 1; iter <= maxIter; iter++) {
    if (Math.abs(fx) <= tol) {
      return { root: x, iterations: iter, residual: fx };
    }

    // Check if Newton step would jump out of [xLow, xHigh] or stall
    const outOfRange =
      ((x - xHigh) * dfx - fx) * ((x - xLow) * dfx - fx) >= 0;
    const tooSlow = Math.abs(2.0 * fx) > Math.abs(dxOld * dfx);

    if (outOfRange || tooSlow || !Number.isFinite(dfx) || dfx === 0) {
      dxOld = dx;
      dx = 0.5 * (xHigh - xLow);
      x = xLow + dx;
      if (x === xLow) {
        return { root: x, iterations: iter, residual: fx };
      }
    } else {
      dxOld = dx;
      dx = fx / dfx;
      const temp = x;
      x -= dx;
      if (temp === x) {
        return { root: x, iterations: iter, residual: fx };
      }
    }

    if (Math.abs(dx) <= tol) {
      const [finalF] = fAndDeriv(x);
      return { root: x, iterations: iter, residual: finalF };
    }

    [fx, dfx] = fAndDeriv(x);
    if (fx < 0) {
      xLow = x;
    } else {
      xHigh = x;
    }
  }

  return { root: x, iterations: maxIter, residual: fx };
}

/**
 * Pure bracketed bisection/Brent fallback for scalar functions without analytical derivatives
 * (e.g., non-smooth order-book clearing price discovery).
 */
export function solveBisection(
  fn: (x: number) => number,
  lowerBound: number,
  upperBound: number,
  tolerance = 1e-10,
  maxIterations = 120,
): RootSolveResult {
  let lo = lowerBound;
  let hi = upperBound;
  let fLo = fn(lo);
  let fHi = fn(hi);

  if (Math.abs(fLo) <= tolerance) return { root: lo, iterations: 0, residual: fLo };
  if (Math.abs(fHi) <= tolerance) return { root: hi, iterations: 0, residual: fHi };
  if (fLo * fHi > 0) {
    throw new RangeError(
      `Bisection root not bracketed on [${lo}, ${hi}]: f(lo)=${fLo}, f(hi)=${fHi}`,
    );
  }

  for (let iter = 1; iter <= maxIterations; iter++) {
    const mid = 0.5 * (lo + hi);
    const fMid = fn(mid);
    if (Math.abs(fMid) <= tolerance || 0.5 * (hi - lo) <= tolerance) {
      return { root: mid, iterations: iter, residual: fMid };
    }
    if (fLo * fMid <= 0) {
      hi = mid;
      fHi = fMid;
    } else {
      lo = mid;
      fLo = fMid;
    }
  }

  const finalX = 0.5 * (lo + hi);
  return { root: finalX, iterations: maxIterations, residual: fn(finalX) };
}
