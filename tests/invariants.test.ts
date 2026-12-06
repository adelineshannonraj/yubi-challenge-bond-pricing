import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runInvariantSuite } from '../src/invariants/verifier.ts';
import { runStressBenchmark } from '../src/benchmark/runner.ts';

describe('System Invariants & Deterministic Replay Verification', () => {
  it('passes all 8 quantitative invariants across default and out-of-sample seeds', () => {
    for (const seed of [20261206, 987654321, 13370042]) {
      const summary = runInvariantSuite(seed);
      assert.equal(
        summary.allPassed,
        true,
        `Invariant failed for seed ${seed}: ${JSON.stringify(summary.reports.filter((r) => !r.passed))}`,
      );
    }
  });

  it('maintains bit-for-bit deterministic replay under batch stress', () => {
    const report = runStressBenchmark(1000, 300, 77777);
    assert.equal(report.deterministicReplayMatch, true);
    for (const s of report.suites) {
      assert.ok(s.throughputPerSec > 500);
      assert.ok(Number.isFinite(s.checksum));
    }
  });
});
