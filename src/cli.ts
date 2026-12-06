import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BondTermSheet, DemandModel, MarketContext } from './types.ts';
import {
  priceBondByQuote,
  type BondQuoteInput,
} from './engine/pricer.ts';
import { solveMarketClearing } from './engine/elasticity.ts';
import { runInvariantSuite } from './invariants/verifier.ts';
import { runStressBenchmark } from './benchmark/runner.ts';
import { startServer } from './server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

interface SampleBondEntry extends BondTermSheet {
  quote?: BondQuoteInput;
}

interface SamplePortfolioFile {
  marketContext: MarketContext;
  bonds: SampleBondEntry[];
  elasticityScenario?: {
    bondId?: string;
    targetIssuanceQuantity: number;
    demandModel?: DemandModel;
    orderBookModel?: DemandModel;
  };
}

function parseCliArgs(argv: readonly string[]): {
  flags: Set<string>;
  inputPath?: string;
} {
  const flags = new Set<string>();
  let inputPath: string | undefined = process.env.INPUT_FILE || undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--input' || arg === '-i') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing file path after --input flag.');
      }
      inputPath = next;
      i++;
    } else if (arg.startsWith('--input=')) {
      inputPath = arg.slice('--input='.length);
      if (!inputPath) {
        throw new Error('Missing file path in --input=<path>.');
      }
    } else if (arg.startsWith('-')) {
      flags.add(arg);
    } else {
      inputPath = arg;
    }
  }
  return { flags, inputPath };
}

function printSection(title: string): void {
  console.log('\n' + '='.repeat(78));
  console.log(`  ${title}`);
  console.log('='.repeat(78));
}

export function runPortfolioEvaluation(inputPath?: string): boolean {
  const resolvedPath = inputPath
    ? path.resolve(process.cwd(), inputPath)
    : path.join(ROOT_DIR, 'data', 'sample_portfolio.json');
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Input portfolio file not found: ${resolvedPath}`);
  }
  const data = JSON.parse(fs.readFileSync(resolvedPath, 'utf8')) as SamplePortfolioFile;
  if (!data?.marketContext?.settlementDate || !Array.isArray(data?.bonds) || data.bonds.length === 0) {
    throw new Error(`Invalid portfolio JSON in ${resolvedPath}: requires marketContext.settlementDate and non-empty bonds array.`);
  }

  printSection('1. PORTFOLIO VALUATION (COMPLEX CONVENTIONS & CURVES)');
  console.log(`Input File:      ${resolvedPath}`);
  console.log(`Settlement Date: ${data.marketContext.settlementDate}\n`);

  let failedBonds = 0;
  const validBonds: SampleBondEntry[] = [];

  for (const entry of data.bonds) {
    const bondId = entry?.id || '(unknown)';
    try {
      const quote: BondQuoteInput = entry.quote ?? { mode: 'yield', value: entry.couponRate };
      const res = priceBondByQuote(entry, data.marketContext, quote);
      validBonds.push(entry);

      const parityLabel =
        res.accountingParityError > 1e-8
          ? `PARITY BREACH (${res.accountingParityError.toExponential(2)})`
          : `ParityErr=${res.accountingParityError.toExponential(0)}`;

      console.log(
        [
          `${entry.id.padEnd(18)}`,
          `${entry.couponType.padEnd(10)}`,
          `${entry.dayCount.padEnd(12)}`,
          `Clean=${res.cleanPrice.toFixed(4).padStart(10)}`,
          `Accr=${res.accruedInterest.toFixed(4).padStart(8)}`,
          `Dirty=${res.dirtyPrice.toFixed(4).padStart(10)}`,
          `YTM=${(res.yieldToMaturity * 100).toFixed(3)}%`,
          `ModDur=${res.modifiedDuration.toFixed(2)}y`,
          parityLabel,
        ].join(' | '),
      );
    } catch (err) {
      failedBonds++;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`ERROR ${bondId}: ${msg}`);
    }
  }

  if (failedBonds > 0) {
    console.error(`\nPortfolio summary: ${failedBonds} bond(s) failed validation/pricing.`);
  }

  if (data.elasticityScenario && validBonds.length > 0) {
    printSection('2. PRICE ELASTICITY OF DEMAND & ISSUANCE CLEARING');
    const targetBond =
      validBonds.find((b) => b.id === data.elasticityScenario?.bondId) ?? validBonds[0];

    if (data.elasticityScenario.demandModel) {
      const logisticClearing = solveMarketClearing(
        targetBond,
        data.marketContext,
        data.elasticityScenario.targetIssuanceQuantity,
        data.elasticityScenario.demandModel,
      );
      console.log(
        `[Demand Model] Target=${logisticClearing.targetQuantity} | Clearing Clean=${logisticClearing.clearingPrice.toFixed(4)}% | ` +
          `Clearing YTM=${(logisticClearing.clearingYield * 100).toFixed(4)}% | ` +
          `Point Elasticity=${logisticClearing.elasticityAtClearing.pointElasticity.toFixed(3)} (${logisticClearing.elasticityAtClearing.regime}) | ` +
          `Bid/Cover=${logisticClearing.bidToCoverRatio.toFixed(2)}x`,
      );
    }

    if (data.elasticityScenario.orderBookModel) {
      const bookClearing = solveMarketClearing(
        targetBond,
        data.marketContext,
        data.elasticityScenario.targetIssuanceQuantity,
        data.elasticityScenario.orderBookModel,
      );
      console.log(
        `[OrderBook Auction] Target=${bookClearing.targetQuantity} | Clearing Clean=${bookClearing.clearingPrice.toFixed(4)}% | ` +
          `Clearing YTM=${(bookClearing.clearingYield * 100).toFixed(4)}% | ` +
          `Arc Elasticity=${bookClearing.elasticityAtClearing.arcElasticity.toFixed(3)} (${bookClearing.elasticityAtClearing.regime}) | ` +
          `Bid/Cover=${bookClearing.bidToCoverRatio.toFixed(2)}x`,
      );
    }
  }

  return failedBonds === 0;
}

function runInvariantsCli(): boolean {
  printSection('3. EMPIRICAL INVARIANT VERIFICATION SUITE');
  const summary = runInvariantSuite();
  for (const r of summary.reports) {
    const tag = r.passed ? 'PASS' : 'FAIL';
    console.log(
      `[${tag}] ${r.name} | cases=${r.casesTested} | maxErr=${r.maxObservedError.toExponential(2)} <= tol=${r.tolerance.toExponential(0)}`,
    );
  }
  console.log(
    `\nSummary: ${summary.allPassed ? 'ALL INVARIANTS VERIFIED' : 'INVARIANT FAILURE'} ` +
      `(${summary.totalCasesTested} checks in ${summary.elapsedMs.toFixed(1)} ms)`,
  );
  return summary.allPassed;
}

function runBenchCli(yieldCount = 10000, ytmCount = 3000): void {
  printSection('4. HIGH-THROUGHPUT DETERMINISTIC STRESS BENCHMARK');
  const report = runStressBenchmark(yieldCount, ytmCount);
  console.log(
    `Runtime: Node ${report.nodeVersion} (${report.platform}) | Seed=${report.seed} | ` +
      `Deterministic Replay=${report.deterministicReplayMatch ? 'BIT-EXACT MATCH' : 'MISMATCH'}\n`,
  );
  for (const s of report.suites) {
    console.log(
      `${s.label.padEnd(38)} | N=${String(s.count).padStart(6)} | ` +
        `${Math.round(s.throughputPerSec).toLocaleString().padStart(8)} bonds/s | ` +
        `p50=${s.p50Us.toFixed(1)}us | p95=${s.p95Us.toFixed(1)}us | p99=${s.p99Us.toFixed(1)}us`,
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    const { flags, inputPath } = parseCliArgs(process.argv.slice(2));

    if (flags.has('--serve')) {
      startServer();
    } else if (flags.has('--invariants')) {
      const ok = runInvariantsCli();
      if (!ok) process.exit(1);
    } else if (flags.has('--bench')) {
      runBenchCli(25000, 6000);
    } else {
      // Default (--eval): end-to-end portfolio evaluation + invariants + stress benchmark
      const tStart = performance.now();
      const portfolioOk = runPortfolioEvaluation(inputPath);
      const invariantsOk = runInvariantsCli();
      runBenchCli(10000, 3000);
      const totalSec = ((performance.now() - tStart) / 1000).toFixed(2);
      console.log(`\nEnd-to-end execution completed in ${totalSec}s.`);
      if (!portfolioOk || !invariantsOk) process.exit(1);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`CLI Error: ${msg}`);
    process.exit(1);
  }
}
