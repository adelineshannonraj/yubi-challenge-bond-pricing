import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { BondTermSheet, DemandModel, MarketContext } from './types.ts';
import {
  priceBondByQuote,
  priceBondFromYield,
  type BondQuoteInput,
} from './engine/pricer.ts';
import { ZeroCurve } from './engine/curve.ts';
import { solveMarketClearing } from './engine/elasticity.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const MAX_BODY_BYTES = 1_048_576; // 1 MiB request body limit

class PayloadTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Request body exceeds ${limitBytes} byte limit`);
    this.name = 'PayloadTooLargeError';
  }
}

function readJsonBody<T>(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<T> {
  return new Promise((resolve, reject) => {
    const contentLen = Number(req.headers?.['content-length']);
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      reject(new PayloadTooLargeError(maxBytes));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        req.destroy?.();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve((raw ? JSON.parse(raw) : {}) as T);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function runWorkerTask<T>(task: 'invariants' | 'benchmark'): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), {
      execArgv: ['--no-warnings', '--experimental-strip-types'],
      workerData: { task },
    });
    let done = false;
    worker.on('message', (result: T) => {
      done = true;
      resolve(result);
    });
    worker.on('error', (err) => {
      if (!done) {
        done = true;
        reject(err);
      }
    });
    worker.on('exit', (code) => {
      if (!done && code !== 0) {
        done = true;
        reject(new Error(`Worker exited with code ${code}`));
      }
    });
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

interface PriceRequestBody {
  bond: BondTermSheet;
  market: MarketContext;
  quoteMode: 'yield' | 'cleanPrice' | 'dirtyPrice' | 'curve';
  quoteValue: number;
}

interface ElasticityRequestBody {
  bond: BondTermSheet;
  market: MarketContext;
  targetQuantity: number;
  demandModel: DemandModel;
}

export function createRequestHandler() {
  const uiPath = path.join(__dirname, 'ui', 'index.html');
  const samplePath = path.join(ROOT_DIR, 'data', 'sample_portfolio.json');

  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const urlPath = (req.url ?? '/').split('?')[0];

    try {
      if (req.method === 'GET' && urlPath === '/') {
        const html = fs.readFileSync(uiPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/health') {
        sendJson(res, 200, { status: 'ok', node: process.version });
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/sample') {
        const raw = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
        sendJson(res, 200, raw);
        return;
      }

      if (req.method === 'POST' && urlPath === '/api/price') {
        const body = await readJsonBody<PriceRequestBody>(req);
        const quote = { mode: body.quoteMode, value: body.quoteValue } as BondQuoteInput;
        const pricing = priceBondByQuote(body.bond, body.market, quote);

        // Generate Price-Yield Convexity profile +-300 bps around current YTM
        const priceYieldCurve: Array<{ yieldRate: number; dirtyPricePct: number; cleanPricePct: number }> = [];
        const y0 = pricing.yieldToMaturity;
        for (let i = -6; i <= 6; i++) {
          const y = Math.max(0.0005, y0 + i * 0.005);
          const pt = priceBondFromYield(body.bond, body.market, y);
          priceYieldCurve.push({
            yieldRate: y,
            dirtyPricePct: pt.dirtyPricePct,
            cleanPricePct: pt.cleanPricePct,
          });
        }

        const zeroCurveSamples: Array<{ tenorYears: number; zeroRate: number; discountFactor: number }> = [];
        if (body.market.zeroCurve && body.market.zeroCurve.points.length > 0) {
          const curve = new ZeroCurve(body.market.zeroCurve.points, body.market.zeroCurve.interpolation);
          for (let t = 0.25; t <= 10.0; t += 0.5) {
            zeroCurveSamples.push({
              tenorYears: t,
              zeroRate: curve.zeroRate(t),
              discountFactor: curve.discountFactor(t),
            });
          }
        }

        sendJson(res, 200, { pricing, priceYieldCurve, zeroCurveSamples });
        return;
      }

      if (req.method === 'POST' && urlPath === '/api/elasticity') {
        const body = await readJsonBody<ElasticityRequestBody>(req);
        const result = solveMarketClearing(
          body.bond,
          body.market,
          body.targetQuantity,
          body.demandModel,
        );
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/invariants') {
        const summary = await runWorkerTask('invariants');
        sendJson(res, 200, summary);
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/benchmark') {
        const report = await runWorkerTask('benchmark');
        sendJson(res, 200, report);
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: message });
    }
  };
}

export function createAppServer(): http.Server {
  return http.createServer(createRequestHandler());
}

export function startServer(port = Number(process.env.PORT ?? 3000)): http.Server {
  const host = process.env.HOST ?? '0.0.0.0';
  const server = createAppServer();
  server.listen(port, host, () => {
    console.log(`Yubi Bond Pricing Workbench running at http://localhost:${port}`);
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  startServer();
}
