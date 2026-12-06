**Submission Header:** Problem 1 – High-Precision Bond Pricing Engine  
**Candidate Name:** Adeline Shannon Raj  
**Institution & Roll Identifier:** VIT | 23BCE7806  
**GitHub Repository Link:** https://github.com/adelineshannonraj/yubi-challenge-bond-pricing  
**Target Commit Hash:** `5514f0eb5dc3ef5a4968f21c3ba76d3c54269d25`  

---

## 1. Problem Definition
Institutional debt platforms require a deterministic pricing engine supporting complex fixed-income conventions—day-count fractions, holiday calendars, stubs, amortizing/step-up/floating cash flows, and yield-curve discounting—while connecting pricing to **price elasticity of demand** for primary issuance clearing. Naive floating-point designs suffer penny drift (`dirty ≠ clean + accrued`), DST calendar bugs, and root-finder divergence on negative-yield or deep-discount bonds.

## 2. Solution Approach with Use Case
**End-to-End Flow:**
1. Specify a `BondTermSheet` (Fixed, Zero-Coupon, Step-Up, Amortizing, or Floating FRN) with day-count, stub, calendar, and ex-dividend rules.
2. Provide a `MarketContext` (settlement date, optional spot `ZeroCurve`, reference rate) and quote mode (`YTM`, `Clean`, `Dirty`, or `Zero Curve + Z-Spread`).
3. The engine builds the cash-flow schedule and computes `Dirty/Clean/Accrued`, YTM, Z-spread, Duration, Convexity, and DV01.
4. For issuance book-building, a `DemandModel` (`Logistic`, `ConstantElasticity`, or `OrderBook`) solves market-clearing price, clearing yield, bid-to-cover ratio, and marginal proceeds.

**Design Trade-Off:** Zero external runtime dependencies on **Node.js 22.16.0 native TypeScript (`--experimental-strip-types`)** ensures deterministic builds, sub-second startup, and clean containerization.

## 3. User Interface Design
A self-contained Web UI (`src/ui/index.html`, served by `src/server.ts`) provides:
- Term-sheet editor with 6 presets (`YUBI-NCD-2030`, `IN-GSEC-2034`, `NBFC-AMORT-2029`, etc.).
- Live KPI cards with an `Accounting Parity Error` badge (`<= 1e-8`).
- Interactive SVG charts: **Price-Yield Convexity**, **Zero-Coupon Spot Curve**, **Demand Curve Q(P)**, and **Issuance Proceeds**.
- One-click **Invariants** and **Stress Benchmark** panels.

## 4. System Architecture & Technical Approach
- **Calendar Math (`src/math/calendar.ts`):** Pure integer civil-epoch arithmetic (Howard Hinnant algorithm) avoids JS `Date` timezone bugs and computes O(1) leap-year, EOM, and `ModifiedFollowing`/`IN_MUMBAI` adjustments.
- **Day-Count (`src/math/daycount.ts`):** Exact ISDA/ICMA `ACT/365F`, `ACT/360`, `30/360`, `30E/360`, `ACT/ACT_ISDA` (leap-year split), and `ACT/ACT_ICMA` (stub reference periods).
- **Numerical Core (`src/math/decimal.ts`, `rootfinder.ts`):** Neumaier compensated summation prevents cancellation error; `BigInt` micro-unit scaling (`1e-8`) with Hamilton apportionment guarantees exact principal conservation; Hybrid Bracketed Newton-Raphson (`rtsafe`) ensures quadratic convergence without divergence.
- **Curves & Elasticity (`src/engine/curve.ts`, `elasticity.ts`):** `Linear`, `LogLinearDF`, and tridiagonal `NaturalCubicSpline` curves, plus analytical point elasticity $\varepsilon_d = \frac{dQ}{dP}\frac{P}{Q}$, arc elasticity, and uniform-price clearing.

## 5. Invariants, Concurrency & Edge Conditions
Eight automated invariants (`src/invariants/verifier.ts`) verify 693+ seeded stress cases:
1. **Accounting Parity:** `|toMicros(Dirty) - (toMicros(Clean) + toMicros(Accrued))| <= 1e-8` (guaranteed for `faceValue <= 5e7`; larger notionals are rejected up front because IEEE-754 `double` precision cannot meet 1e-8 beyond ~9e7).
2. **YTM Round-Trip:** `Price(YTM(P)) = P` within `1e-7` (including `-1%` negative yields).
3. **Monotonicity & Convexity:** Strict $P(y_1) > P(y_2)$ and Jensen midpoint convexity.
4. **Principal Conservation:** $\sum \text{PrincipalRepayments} = \text{FaceValue}$ (`<= 1e-8`, tested on prime 7-period amortization).
5. **Closed-Form Parity:** Exact match for par coupon-date and zero-coupon formulas.
6. **Day-Count Additivity:** Leap-day (`2024-02-29`, `2028-02-29`) partition additivity (`<= 1e-12`).
7. **Z-Spread Recovery:** Recovers injected curve spreads (`<= 1e-7`).
8. **Clearing Monotonicity:** Higher supply yields strictly lower clearing price and higher yield.

All engine functions are pure and stateless for race-free concurrency.

## 6. Empirical Benchmarks & Performance Metrics
Measured via `npm run bench` on the author's laptop (Node `v22.16.0`, `win32/x64`, seed `424242`; figures are machine-specific):
- **Yield -> Schedule & Greeks (`N=25,000`):** `22,369 bonds/s` | `p50=22.3 µs`, `p95=156.3 µs`, `p99=301.2 µs`
- **Clean Price -> YTM & Z-Spread (`N=6,000`):** `8,259 bonds/s` | `p50=64.9 µs`, `p95=440.8 µs`, `p99=707.2 µs`
- **Zero-Curve Discounting (`N=6,000`):** `14,832 bonds/s` | `p50=36.0 µs`, `p95=244.2 µs`, `p99=398.7 µs`
- **Replay:** `BIT-EXACT MATCH` across repeated runs; `npm run typecheck` (`tsc --noEmit`) and `npm test` (27/27) pass cleanly.

## 7. Trade-Off Analysis & Scalability Limits
- **Trade-Off:** Returning explicit `CashFlowPeriod[]` objects prioritizes auditability over compact memory layout.
- **10× Bottlenecks:** At 250k+ bonds/batch, V8 schedule object allocation and repeated ISO date parsing dominate GC pause time.
- **Remediation:** Pre-parse epoch-day integers, cache schedule templates by `(issue, maturity, freq, bdc)`, pool `Float64Array` buffers, and shard stateless batches across `worker_threads`.

## 8. AI Assistance Audit Log (Mandatory)
- **Tools Used:** Gemini (Antigravity coding assistant) for scaffolding, test authoring, and invariant design.
- **Diagnosed Flaw & Fix:** In `tests/elasticity.test.ts`, the AI initially assumed a logistic curve (`Qmax=1000, k=0.2, Pmid=100`) at `Q=920` would be `Inelastic`. Test execution failed (`actual: 'Elastic'`). Diagnosis confirmed at `Q=920`, `P ≈ 87.79` yields point elasticity `ε = -0.2 × 87.79 × (1 - 0.92) = -1.404`, which is genuinely elastic (`|ε| > 1`). Additionally, loopback `EACCES` errors in sandboxed HTTP tests were resolved by extracting `createRequestHandler()` in `src/server.ts` for deterministic in-process route testing.
