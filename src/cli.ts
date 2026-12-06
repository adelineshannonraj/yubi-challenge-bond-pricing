import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BondTermSheet, DemandModel, MarketContext } from './types.ts';
import {
  priceBondFromCleanPrice,
  priceBondFromCurve,
  priceBondFromYield,
} from './engine/pricer.ts';
import { solveMarketClearing } from './engine/elasticity.ts';
import { runInvariantSuite } from './invariants/verifier.ts';
import { runStressBenchmark } from './benchmark/runner.ts';
import { startServer } from './server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

interface SampleBondEntry extends BondTermSheet {
  quote:
    | { mode: 'yield'; value: number }
    | { mode: 'cleanPrice'; value: number }
    | { mode: 'curve'; zSpread: number };
}

interface SamplePortfolioFile {
  marketContext: MarketContext;
  bonds: SampleBondEntry[];
  elasticityScenario: {
    bondId: string;
    targetIssuanceQuantity: number;
    demandModel: DemandModel;
    orderBookModel: DemandModel;
  };
}

function printSection(title: string): void {
  console.log('\n' + '='.repeat(78));
  console.log(`  ${title}`);
  console.log('='.repeat(78));
}

function runSampleEvaluation(): void {
  const samplePath = path.join(ROOT_DIR, 'data', 'sample_portfolio.json');
  const data = JSON.parse(fs.readFileSync(samplePath, 'utf8')) as SamplePortfolioFile;

  printSection('1. SAMPLE PORTFOLIO VALUATION (COMPLEX CONVENTIONS & CURVES)');
  console.log(`Settlement Date: ${data.marketContext.settlementDate}\n`);

  const pricedMap = new Map<string, ReturnType<typeof priceBondFromYield>>();

  for (const entry of data.bonds) {
    let res;
    if (entry.quote.mode === 'cleanPrice') {
      res = priceBondFromCleanPrice(entry, data.marketContext, entry.quote.value);
    } else if (entry.quote.mode === 'curve') {
      res = priceBondFromCurve(entry, data.marketContext, entry.quote.zSpread);
    } else {
      res = priceBondFromYield(entry, data.marketContext, entry.quote.value);
    }
    pricedMap.set(entry.id, res);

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
        `ParityErr=${res.accountingParityError.toExponential(0)}`,
      ].join(' | '),
    );
  }

  printSection('2. PRICE ELASTICITY OF DEMAND & ISSUANCE CLEARING');
  const targetBond = data.bonds.find((b) => b.id === data.elasticityScenario.bondId) ?? data.bonds[0];

  const logisticClearing = solveMarketClearing(
    targetBond,
    data.marketContext,
    data.elasticityScenario.targetIssuanceQuantity,
    data.elasticityScenario.demandModel,
  );
  console.log(
    `[Logistic Demand] Target=${logisticClearing.targetQuantity} | Clearing Clean=${logisticClearing.clearingPrice.toFixed(4)}% | ` +
      `Clearing YTM=${(logisticClearing.clearingYield * 100).toFixed(4)}% | ` +
      `Point Elasticity=${logisticClearing.elasticityAtClearing.pointElasticity.toFixed(3)} (${logisticClearing.elasticityAtClearing.regime}) | ` +
      `Bid/Cover=${logisticClearing.bidToCoverRatio.toFixed(2)}x`,
  );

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

const args = new Set(process.argv.slice(2));

if (args.has('--serve')) {
  startServer();
} else if (args.has('--invariants')) {
  const ok = runInvariantsCli();
  if (!ok) process.exit(1);
} else if (args.has('--bench')) {
  runBenchCli(25000, 6000);
} else {
  // Default (--eval): end-to-end sample evaluation + invariants + stress benchmark
  const tStart = performance.now();
  runSampleEvaluation();
  const ok = runInvariantsCli();
  runBenchCli(10000, 3000);
  const totalSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(`\nEnd-to-end execution completed in ${totalSec}s.`);
  if (!ok) process.exit(1);
}
