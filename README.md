# Yubi Engineering Challenge — Problem 1: High-Precision Bond Pricing Engine

A deterministic, zero-external-dependency fixed-income pricing, yield-curve, and price-elasticity-of-demand engine built with native **TypeScript on Node.js 22.16.0** (`--experimental-strip-types`), pinned via `package-lock.json` and containerized via `Dockerfile`.

---

## One-Command Execution Routine

Run the end-to-end sample evaluation, 8-invariant verification suite, and deterministic stress benchmark (completes in **~2 seconds**):

```bash
npm start
```

Equivalent routines:
- **Makefile:** `make run`
- **Docker:**
  ```bash
  docker build -t yubi-bond-pricer .
  docker run --rm yubi-bond-pricer
  ```

### Additional Commands
| Command | Purpose |
|---|---|
| `npm start -- --input my.json` | Evaluate a custom out-of-sample portfolio JSON file + invariants + benchmark |
| `npm test` | Run all 27 automated unit, edge-case, HTTP API, and invariant tests |
| `npm run typecheck` | Run strict TypeScript static type checking (`tsc --noEmit`) |
| `npm run invariants` | Run the 8-invariant verification suite across 693+ stress cases |
| `npm run bench` | Run the 25,000-bond throughput & latency (`p50`/`p95`/`p99`) benchmark |
| `npm run ui` | Launch the interactive Web UI workbench at `http://localhost:3000` |

*(For Docker with UI exposed: `docker run --rm -p 3000:3000 yubi-bond-pricer npm run ui`)*

---

## Repository Architecture

```text
yubi-challenge-bond-pricing/
├── README.md                    # Architectural execution flow & run commands
├── SUBMISSION.md                # Technical engineering write-up (<= 800 words)
├── Dockerfile                   # Reproducible Node 22.16.0-alpine container
├── Makefile                     # Standard run/test/bench/ui targets
├── package.json                 # Pinned engine & script entrypoints
├── package-lock.json            # Strict dependency lockfile (zero external runtime deps)
├── data/
│   └── sample_portfolio.json    # Multi-convention bonds, spot curve, & demand bids
├── src/
│   ├── types.ts                 # Term-sheet, market context, & elasticity schemas
│   ├── math/
│   │   ├── decimal.ts           # BigInt 1e-8 micro-unit accounting & Neumaier summation
│   │   ├── calendar.ts          # Civil epoch-day arithmetic, BDCs, EOM, IN_MUMBAI calendar
│   │   ├── daycount.ts          # ACT/365F, ACT/360, 30/360, 30E/360, ACT/ACT_ICMA, ACT/ACT_ISDA
│   │   └── rootfinder.ts        # Hybrid Bracketed Newton-Raphson + Bisection solver
│   ├── engine/
│   │   ├── curve.ts             # ZeroCurve (Linear, LogLinearDF, NaturalCubicSpline)
│   │   ├── schedule.ts          # Fixed, Zero, StepUp, Amortizing, Floating & Stub generator
│   │   ├── pricer.ts            # Dirty/Clean/Accrued, YTM, Z-Spread, Duration, Convexity, DV01
│   │   └── elasticity.ts        # Constant-Elasticity, Logistic, & Order-Book clearing engine
│   ├── invariants/
│   │   └── verifier.ts          # 8 empirical mathematical & accounting invariants
│   ├── benchmark/
│   │   └── runner.ts            # Deterministic seeded stress benchmark & replay check
│   ├── ui/
│   │   └── index.html           # Interactive bond pricer, SVG charts, & clearing simulator
│   ├── server.ts                # HTTP router, 1 MiB body guard, & worker-thread offload
│   ├── worker.ts                # Worker-thread runner for invariants & benchmarks
│   └── cli.ts                   # CLI entrypoint (--eval, --input, --bench, --invariants)
└── tests/
    ├── calendar_daycount.test.ts
    ├── schedule_pricer.test.ts
    ├── elasticity.test.ts
    ├── invariants.test.ts
    └── server.test.ts
```

---

## Architectural Execution Flow

```text
[BondTermSheet + MarketContext]
        │
        ▼
[Calendar & Day-Count Engine] ──► Civil epoch-day integer math (UTC-immune), BDC, EOM
        │
        ▼
[Cash-Flow Schedule Generator] ──► Stubs (Short/Long First/Last), Step-Up, FRN,
        │                          Hamilton exact micro-unit principal amortization
        ▼
[Valuation & Solver Core] ───────► Neumaier PV summation, 1e-8 BigInt Dirty/Clean parity,
        │                          Bracketed Newton-Raphson YTM & Z-Spread, Greeks
        ▼
[Demand Elasticity & Clearing] ──► Q(P) models (Logistic, Power-Law, OrderBook),
                                   Point/Arc elasticity, marginal clearing price/yield
```

---

## Interactive Workbench UI (`npm run ui`)

### 1. Bond Pricer & Yield Curves
![Bond Pricer and Yield Curves](docs/ui-bond-pricer.png)

### 2. Term-Sheet Conventions & Cash-Flow Schedule
![Term-Sheet Conventions and Cash-Flow Schedule](docs/ui-cashflow-schedule.jpg)

### 3. Price Elasticity of Demand & Market Clearing
![Price Elasticity of Demand and Market Clearing](docs/ui-demand-elasticity.png)

### 4. Empirical Invariants & Stress Benchmark
![Empirical Invariants and Stress Benchmark](docs/ui-invariants-benchmark.png)

