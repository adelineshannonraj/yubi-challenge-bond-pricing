import { parentPort, workerData } from 'node:worker_threads';
import { runInvariantSuite } from './invariants/verifier.ts';
import { runStressBenchmark } from './benchmark/runner.ts';

interface WorkerPayload {
  task: 'invariants' | 'benchmark';
}

const payload = workerData as WorkerPayload;

if (payload.task === 'invariants') {
  parentPort?.postMessage(runInvariantSuite());
} else if (payload.task === 'benchmark') {
  parentPort?.postMessage(runStressBenchmark(5000, 1500));
} else {
  throw new Error(`Unknown worker task: ${String((payload as { task?: unknown }).task)}`);
}
