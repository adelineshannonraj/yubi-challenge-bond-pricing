import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { BondTermSheet, DemandModel, MarketContext } from '../src/types.ts';
import { analyzeDemandElasticity, solveMarketClearing } from '../src/engine/elasticity.ts';
import { priceBondFromCleanPrice } from '../src/engine/pricer.ts';

describe('Price Elasticity of Demand & Market Clearing', () => {
  const bond: BondTermSheet = {
    id: 'ELAS-BOND',
    faceValue: 1000,
    issueDate: '2025-01-15',
    maturityDate: '2030-01-15',
    couponRate: 0.085,
    couponType: 'Fixed',
    frequency: 2,
    dayCount: 'ACT/365F',
    businessDayConvention: 'Unadjusted',
  };
  const market: MarketContext = { settlementDate: '2026-07-15' };

  it('recovers exact constant elasticity and marginal proceeds identity', () => {
    const model: DemandModel = {
      kind: 'ConstantElasticity',
      baseQuantity: 400,
      referencePrice: 100,
      elasticity: -2.2,
    };
    const res = analyzeDemandElasticity(bond, market, 0.085, model);
    assert.ok(Math.abs(res.pointElasticity - -2.2) < 1e-10);
    assert.equal(res.regime, 'Elastic');
    const expectedMarginal = res.demandQuantity * (1 + res.pointElasticity);
    assert.ok(Math.abs(res.marginalProceedsPerUnitPrice - expectedMarginal) < 1e-9);
  });

  it('classifies inelastic vs elastic regimes along logistic institutional demand', () => {
    const logistic: DemandModel = {
      kind: 'Logistic',
      maxQuantity: 1000,
      midpointPrice: 100,
      steepness: 0.1,
    };
    // At Q=920, k=0.1 => P ~= 75.6 => |e| = 0.1 * 75.6 * 0.08 ~= 0.605 < 1 (Inelastic)
    const lowPrice = solveMarketClearing(bond, market, 920, logistic);
    assert.equal(lowPrice.elasticityAtClearing.regime, 'Inelastic');

    // At Q=120, k=0.1 => P ~= 119.9 => |e| = 0.1 * 119.9 * 0.88 ~= 10.55 > 1 (Elastic)
    const highPrice = solveMarketClearing(bond, market, 120, logistic);
    assert.equal(highPrice.elasticityAtClearing.regime, 'Elastic');
    assert.ok(highPrice.clearingPrice > lowPrice.clearingPrice);
    assert.ok(highPrice.clearingYield < lowPrice.clearingYield);
  });

  it('clears discrete institutional order book by uniform marginal bid price', () => {
    const book: DemandModel = {
      kind: 'OrderBook',
      bids: [
        { investorId: 'A', maxYield: 0.081, quantity: 100 },
        { investorId: 'B', maxYield: 0.084, quantity: 250 },
        { investorId: 'C', maxYield: 0.088, quantity: 300 },
      ],
    };
    // Target 300 clears in bid B (cumulative 100 + 250 = 350 >= 300) at 8.4%
    const res = solveMarketClearing(bond, market, 300, book);
    assert.ok(Math.abs(res.clearingYield - 0.084) < 1e-8);
    assert.ok(res.bidToCoverRatio > 2.0);
  });

  it('converts OrderBook minPrice (% of face) accurately for non-100 faceValue bonds and rejects invalid inputs', () => {
    const book: DemandModel = {
      kind: 'OrderBook',
      bids: [
        { investorId: 'P1', minPrice: 101.0, quantity: 100 },
        { investorId: 'P2', minPrice: 100.0, quantity: 200 },
        { investorId: 'P3', minPrice: 98.5, quantity: 200 },
      ],
    };
    const clearedAtPar = solveMarketClearing(bond, market, 250, book);
    const expectedParYield = priceBondFromCleanPrice(bond, market, bond.faceValue).yieldToMaturity;
    assert.equal(clearedAtPar.clearingPrice, 100.0);
    assert.ok(Math.abs(clearedAtPar.clearingYield - expectedParYield) < 1e-10);

    assert.throws(
      () => solveMarketClearing(bond, market, Number.POSITIVE_INFINITY, book),
      RangeError,
    );
    assert.throws(
      () =>
        solveMarketClearing(bond, market, 100, {
          kind: 'OrderBook',
          bids: [{ investorId: 'BAD', minPrice: -5, quantity: 100 }],
        }),
      RangeError,
    );
  });
});
