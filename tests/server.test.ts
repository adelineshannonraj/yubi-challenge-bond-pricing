import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type http from 'node:http';
import { createRequestHandler } from '../src/server.ts';

async function invokeRoute(
  handler: ReturnType<typeof createRequestHandler>,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; headers: Record<string, string | number | string[]>; text: string }> {
  const payload = body !== undefined ? JSON.stringify(body) : '';
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []) as unknown as http.IncomingMessage;
  req.method = method;
  req.url = url;

  let status = 200;
  let headers: Record<string, string | number | string[]> = {};
  const chunks: Buffer[] = [];

  await new Promise<void>((resolve, reject) => {
    const res = {
      writeHead(code: number, hdrs?: Record<string, string | number | string[]>) {
        status = code;
        if (hdrs) headers = hdrs;
        return res;
      },
      end(chunk?: string | Buffer) {
        if (chunk) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        }
        resolve();
      },
    } as unknown as http.ServerResponse;

    handler(req, res).catch(reject);
  });

  return {
    status,
    headers,
    text: Buffer.concat(chunks).toString('utf8'),
  };
}

describe('Interactive Workbench HTTP API', () => {
  it('serves UI HTML and processes /api/sample, /api/price, /api/elasticity, and /api/invariants', async () => {
    const handler = createRequestHandler();

    const uiResp = await invokeRoute(handler, 'GET', '/');
    assert.equal(uiResp.status, 200);
    assert.ok(uiResp.text.includes('Yubi High-Precision Bond Pricing'));

    const sampleResp = await invokeRoute(handler, 'GET', '/api/sample');
    assert.equal(sampleResp.status, 200);
    const sample = JSON.parse(sampleResp.text) as {
      marketContext: unknown;
      bonds: Array<Record<string, unknown>>;
      elasticityScenario: { targetIssuanceQuantity: number; demandModel: unknown };
    };
    assert.ok(sample.bonds.length >= 6);

    const priceResp = await invokeRoute(handler, 'POST', '/api/price', {
      bond: sample.bonds[0],
      market: sample.marketContext,
      quoteMode: 'yield',
      quoteValue: 0.0845,
    });
    assert.equal(priceResp.status, 200);
    const priceData = JSON.parse(priceResp.text) as {
      pricing: { accountingParityError: number; cashFlows: unknown[] };
      priceYieldCurve: unknown[];
    };
    assert.ok(priceData.pricing.accountingParityError <= 1e-8);
    assert.equal(priceData.priceYieldCurve.length, 13);

    const elasResp = await invokeRoute(handler, 'POST', '/api/elasticity', {
      bond: sample.bonds[0],
      market: sample.marketContext,
      targetQuantity: sample.elasticityScenario.targetIssuanceQuantity,
      demandModel: sample.elasticityScenario.demandModel,
    });
    assert.equal(elasResp.status, 200);
    const elasData = JSON.parse(elasResp.text) as { clearingPrice: number; clearingYield: number };
    assert.ok(elasData.clearingPrice > 90 && elasData.clearingYield > 0.05);

    const invResp = await invokeRoute(handler, 'GET', '/api/invariants');
    assert.equal(invResp.status, 200);
    const invData = JSON.parse(invResp.text) as { allPassed: boolean };
    assert.equal(invData.allPassed, true);

    const notFound = await invokeRoute(handler, 'GET', '/api/nonexistent');
    assert.equal(notFound.status, 404);
  });
});
