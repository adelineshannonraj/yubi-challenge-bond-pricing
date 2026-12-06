import type {
  BondTermSheet,
  DemandModel,
  ElasticityAnalysisResult,
  MarketClearingResult,
  MarketContext,
} from '../types.ts';
import {
  priceBondFromCleanPrice,
  priceBondFromYield,
} from './pricer.ts';

interface ResolvedBid {
  investorId: string;
  maxPrice: number;
  maxYield: number;
  quantity: number;
}

function resolveOrderBookBids(
  bond: BondTermSheet,
  market: MarketContext,
  model: Extract<DemandModel, { kind: 'OrderBook' }>,
): ResolvedBid[] {
  return model.bids
    .filter((b) => b.quantity > 0)
    .map((b) => {
      if (b.minPrice !== undefined) {
        const priced = priceBondFromCleanPrice(bond, market, b.minPrice);
        return {
          investorId: b.investorId,
          maxPrice: b.minPrice,
          maxYield: priced.yieldToMaturity,
          quantity: b.quantity,
        };
      }
      if (b.maxYield !== undefined) {
        const priced = priceBondFromYield(bond, market, b.maxYield);
        return {
          investorId: b.investorId,
          maxPrice: priced.cleanPricePct,
          maxYield: b.maxYield,
          quantity: b.quantity,
        };
      }
      throw new Error(`DemandBid ${b.investorId} must specify either minPrice or maxYield.`);
    })
    .sort((a, b) => b.maxPrice - a.maxPrice);
}

/**
 * Evaluates demand quantity Q(P) and derivative dQ/dP at a given Clean Price (% of face).
 */
export function evaluateDemandAtPrice(
  pricePct: number,
  model: DemandModel,
  resolvedBids?: readonly ResolvedBid[],
): { quantity: number; dQdP: number } {
  if (!(pricePct > 0) || !Number.isFinite(pricePct)) {
    throw new RangeError(`pricePct must be positive, got ${pricePct}`);
  }

  switch (model.kind) {
    case 'ConstantElasticity': {
      const q = model.baseQuantity * Math.pow(pricePct / model.referencePrice, model.elasticity);
      const dQdP = (model.elasticity * q) / pricePct;
      return { quantity: q, dQdP };
    }

    case 'Logistic': {
      const exponent = Math.max(-50, Math.min(50, model.steepness * (pricePct - model.midpointPrice)));
      const denom = 1 + Math.exp(exponent);
      const q = model.maxQuantity / denom;
      const dQdP = -model.steepness * q * (1 - q / model.maxQuantity);
      return { quantity: q, dQdP };
    }

    case 'OrderBook': {
      const bids = resolvedBids ?? [];
      let q = 0;
      for (const bid of bids) {
        if (bid.maxPrice >= pricePct - 1e-9) {
          q += bid.quantity;
        }
      }
      // Estimate local slope across a +-0.50% price bandwidth via central difference
      const h = Math.max(0.25, pricePct * 0.005);
      let qUp = 0;
      let qDn = 0;
      for (const bid of bids) {
        if (bid.maxPrice >= pricePct + h) qUp += bid.quantity;
        if (bid.maxPrice >= pricePct - h) qDn += bid.quantity;
      }
      const dQdP = (qUp - qDn) / (2 * h);
      return { quantity: q, dQdP };
    }
  }
}

/**
 * Computes full price elasticity of demand, arc elasticity, marginal proceeds,
 * and yield-demand chain elasticity at a given bond yield.
 */
export function analyzeDemandElasticity(
  bond: BondTermSheet,
  market: MarketContext,
  yieldRate: number,
  model: DemandModel,
  resolvedBids?: readonly ResolvedBid[],
): ElasticityAnalysisResult {
  const bids =
    model.kind === 'OrderBook'
      ? resolvedBids ?? resolveOrderBookBids(bond, market, model)
      : undefined;

  const base = priceBondFromYield(bond, market, yieldRate);
  const price = base.cleanPricePct;
  const { quantity, dQdP } = evaluateDemandAtPrice(price, model, bids);

  // Arc elasticity over +-10 bps yield shift (adaptive wider window for discrete order books)
  const deltaY = model.kind === 'OrderBook' ? 0.0025 : 0.001;
  const up = priceBondFromYield(bond, market, yieldRate + deltaY);
  const dn = priceBondFromYield(bond, market, Math.max(-0.5, yieldRate - deltaY));
  const qUp = evaluateDemandAtPrice(up.cleanPricePct, model, bids).quantity;
  const qDn = evaluateDemandAtPrice(dn.cleanPricePct, model, bids).quantity;

  const midQ = 0.5 * (qUp + qDn);
  const midP = 0.5 * (up.cleanPricePct + dn.cleanPricePct);
  const dP = up.cleanPricePct - dn.cleanPricePct;
  const arcElasticity =
    midQ > 0 && Math.abs(dP) > 1e-12 ? ((qUp - qDn) / midQ) / (dP / midP) : 0;

  const pointElasticity =
    quantity > 0 ? (model.kind === 'OrderBook' ? arcElasticity : (dQdP * price) / quantity) : 0;

  const absEps = Math.abs(pointElasticity);
  const regime: ElasticityAnalysisResult['regime'] =
    absEps > 1.05 ? 'Elastic' : absEps < 0.95 ? 'Inelastic' : 'UnitElastic';

  // Marginal proceeds d(P * Q)/dP = Q * (1 + epsilon)
  const marginalProceedsPerUnitPrice = quantity * (1 + pointElasticity);
  const totalProceeds = price * quantity;
  const yieldDemandElasticity = pointElasticity * base.priceYieldElasticity;

  return {
    price,
    yieldToMaturity: yieldRate,
    demandQuantity: quantity,
    pointElasticity,
    arcElasticity,
    regime,
    marginalProceedsPerUnitPrice,
    totalProceeds,
    yieldDemandElasticity,
  };
}

/**
 * Discovers the market-clearing clean price & clearing yield for a target issuance size `targetQuantity`,
 * plus generates elasticity curve samples across +-200 bps around the clearing yield.
 */
export function solveMarketClearing(
  bond: BondTermSheet,
  market: MarketContext,
  targetQuantity: number,
  model: DemandModel,
): MarketClearingResult {
  if (!(targetQuantity > 0) || !Number.isFinite(targetQuantity)) {
    throw new RangeError(`targetQuantity must be positive, got ${targetQuantity}`);
  }

  let bids: ResolvedBid[] | undefined;
  let clearingPrice: number;
  let achievedQuantity: number;
  let totalAddressable = 0;

  if (model.kind === 'ConstantElasticity') {
    if (model.elasticity >= 0) {
      throw new RangeError(`ConstantElasticity expects negative elasticity (< 0), got ${model.elasticity}`);
    }
    clearingPrice =
      model.referencePrice * Math.pow(targetQuantity / model.baseQuantity, 1 / model.elasticity);
    achievedQuantity = targetQuantity;
    totalAddressable = evaluateDemandAtPrice(clearingPrice * 0.85, model).quantity;
  } else if (model.kind === 'Logistic') {
    totalAddressable = model.maxQuantity;
    if (targetQuantity >= model.maxQuantity) {
      // Oversized supply relative to max addressable demand: clear at deep discount tail (99% saturation)
      const qCap = model.maxQuantity * 0.99;
      clearingPrice =
        model.midpointPrice + Math.log(model.maxQuantity / qCap - 1) / model.steepness;
      achievedQuantity = qCap;
    } else {
      clearingPrice =
        model.midpointPrice + Math.log(model.maxQuantity / targetQuantity - 1) / model.steepness;
      achievedQuantity = targetQuantity;
    }
  } else {
    bids = resolveOrderBookBids(bond, market, model);
    if (bids.length === 0) {
      throw new Error('OrderBook contains no positive bids.');
    }
    let cum = 0;
    let marginalPrice = bids[bids.length - 1].maxPrice;
    for (const bid of bids) {
      cum += bid.quantity;
      marginalPrice = bid.maxPrice;
      if (cum >= targetQuantity) {
        break;
      }
    }
    totalAddressable = bids.reduce((acc, b) => acc + b.quantity, 0);
    clearingPrice = marginalPrice;
    achievedQuantity = Math.min(cum, totalAddressable);
  }

  // Convert clean price % back to faceValue currency units for YTM solver
  const clearingCleanCurrency = (clearingPrice / 100) * bond.faceValue;
  const clearingPriced = priceBondFromCleanPrice(bond, market, clearingCleanCurrency);
  const clearingYield = clearingPriced.yieldToMaturity;

  const elasticityAtClearing = analyzeDemandElasticity(
    bond,
    market,
    clearingYield,
    model,
    bids,
  );

  const curveSamples: MarketClearingResult['curveSamples'] = [];
  const steps = 17;
  const span = 0.02; // +-200 bps
  for (let i = 0; i < steps; i++) {
    const y = Math.max(0.0005, clearingYield - span + (2 * span * i) / (steps - 1));
    const res = analyzeDemandElasticity(bond, market, y, model, bids);
    curveSamples.push({
      yieldRate: y,
      price: res.price,
      demandQuantity: res.demandQuantity,
      pointElasticity: res.pointElasticity,
      proceeds: res.totalProceeds,
    });
  }

  return {
    targetQuantity,
    clearingPrice,
    clearingYield,
    achievedQuantity,
    bidToCoverRatio: totalAddressable / targetQuantity,
    elasticityAtClearing,
    curveSamples,
  };
}
