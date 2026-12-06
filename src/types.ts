/**
 * Core domain types for the High-Precision Bond Pricing & Demand Elasticity Engine.
 */

export type DayCountConvention =
  | 'ACT/365F'
  | 'ACT/360'
  | '30/360'
  | '30E/360'
  | 'ACT/ACT_ICMA'
  | 'ACT/ACT_ISDA';

export type BusinessDayConvention =
  | 'Unadjusted'
  | 'Following'
  | 'ModifiedFollowing'
  | 'Preceding'
  | 'ModifiedPreceding';

export type PaymentFrequency = 0 | 1 | 2 | 4 | 12;

export type StubConvention =
  | 'Regular'
  | 'ShortFirst'
  | 'LongFirst'
  | 'ShortLast'
  | 'LongLast';

export type CouponType =
  | 'Fixed'
  | 'ZeroCoupon'
  | 'StepUp'
  | 'Amortizing'
  | 'Floating';

export type InterpolationMethod =
  | 'Linear'
  | 'LogLinearDF'
  | 'NaturalCubicSpline';

export type CalendarId = 'WEEKEND_ONLY' | 'IN_MUMBAI' | 'NONE';

/** Civil date represented as ISO YYYY-MM-DD string. */
export type ISODate = string;

/** Step-up / step-down coupon schedule rule effective on or after effectiveDate. */
export interface CouponStep {
  effectiveDate: ISODate;
  annualRate: number;
}

/** Explicit amortization schedule entry specifying fraction of initial face repaid on paymentDate. */
export interface AmortizationStep {
  date: ISODate;
  /** Fraction of initial face value repaid on this date (0..1). */
  principalFraction: number;
}

export interface BondTermSheet {
  id: string;
  name?: string;
  faceValue: number;
  issueDate: ISODate;
  maturityDate: ISODate;
  /** Annual nominal coupon rate as decimal (e.g., 0.085 for 8.5%). */
  couponRate: number;
  couponType: CouponType;
  frequency: PaymentFrequency;
  dayCount: DayCountConvention;
  businessDayConvention: BusinessDayConvention;
  calendar?: CalendarId;
  endOfMonth?: boolean;
  stubConvention?: StubConvention;
  /** Ex-dividend cutoff in calendar days before coupon payment date (default 0). */
  exDividendDays?: number;
  /** Optional step-up / step-down coupon rates. */
  couponSteps?: CouponStep[];
  /** Optional custom amortization steps; if omitted for Amortizing type, equal linear amortization is applied. */
  amortizationSteps?: AmortizationStep[];
  /** For Floating Rate Notes (FRN): quoted spread over reference forward rate (decimal). */
  floatingSpread?: number;
  /** Optional FRN coupon floor (decimal). */
  floatingFloor?: number;
  /** Optional FRN coupon cap (decimal). */
  floatingCap?: number;
}

export interface CurvePoint {
  /** Tenor in years (>= 0). */
  tenorYears: number;
  /** Continuously or annually compounded zero rate (decimal). */
  zeroRate: number;
}

export interface MarketContext {
  settlementDate: ISODate;
  /** Compounding frequency for yield quotes (defaults to bond frequency or 2 for zero-coupon). */
  yieldCompounding?: PaymentFrequency;
  /** Optional spot zero-coupon curve for curve discounting and Z-spread solving. */
  zeroCurve?: {
    points: CurvePoint[];
    interpolation: InterpolationMethod;
  };
  /** Optional reference index flat rate or curve for FRN projections. */
  referenceIndexRate?: number;
}

export interface CashFlowPeriod {
  periodIndex: number;
  accrualStart: ISODate;
  accrualEnd: ISODate;
  paymentDate: ISODate;
  dayCountFraction: number;
  couponRate: number;
  remainingPrincipalBefore: number;
  couponAmount: number;
  principalRepayment: number;
  totalCashFlow: number;
  /** Year fraction from settlement date to payment date (0 if already paid). */
  timeToPaymentYears: number;
  discountFactor: number;
  presentValue: number;
  isSettledPast: boolean;
  isExDividend: boolean;
}

export interface BondPricingResult {
  bondId: string;
  settlementDate: ISODate;
  dirtyPrice: number;
  cleanPrice: number;
  accruedInterest: number;
  /** Price per 100 face value (clean). */
  cleanPricePct: number;
  /** Price per 100 face value (dirty). */
  dirtyPricePct: number;
  /** Exact fixed-point micro-unit parity delta |dirty - (clean + accrued)|. */
  accountingParityError: number;
  yieldToMaturity: number;
  zSpread?: number;
  macaulayDuration: number;
  modifiedDuration: number;
  convexity: number;
  /** Dollar Value of 1 basis point (0.01% yield shift) per faceValue. */
  dv01: number;
  /** Price elasticity with respect to yield: (y / P) * (dP / dy). */
  priceYieldElasticity: number;
  totalRemainingPrincipal: number;
  cashFlows: CashFlowPeriod[];
}

export interface DemandBid {
  investorId: string;
  /** Maximum yield (decimal, e.g., 0.085) investor accepts; specify either maxYield or minPrice. */
  maxYield?: number;
  /** Minimum clean price (% of face value, e.g., 100.25) investor accepts; specify either maxYield or minPrice. */
  minPrice?: number;
  /** Order quantity in currency notional or bond units. */
  quantity: number;
}

export interface ConstantElasticityDemandModel {
  kind: 'ConstantElasticity';
  /** Base demand Q0 at reference price P0. */
  baseQuantity: number;
  /** Reference clean/dirty price P0. */
  referencePrice: number;
  /** Price elasticity of demand epsilon (typically negative, e.g., -1.8). */
  elasticity: number;
}

export interface LogisticDemandModel {
  kind: 'Logistic';
  /** Maximum addressable institutional demand Q_max. */
  maxQuantity: number;
  /** Midpoint reservation price where demand = 50% of Q_max. */
  midpointPrice: number;
  /** Steepness parameter k > 0 (higher k => steeper / more elastic around midpoint). */
  steepness: number;
}

export interface OrderBookDemandModel {
  kind: 'OrderBook';
  bids: DemandBid[];
}

export type DemandModel =
  | ConstantElasticityDemandModel
  | LogisticDemandModel
  | OrderBookDemandModel;

export interface ElasticityAnalysisResult {
  price: number;
  yieldToMaturity: number;
  demandQuantity: number;
  /** Point price elasticity of demand: (dQ/dP) * (P/Q). */
  pointElasticity: number;
  /** Arc elasticity over +-10 bps yield shock. */
  arcElasticity: number;
  /** Regime classification: Elastic (|e|>1), UnitElastic (|e|~=1), Inelastic (|e|<1). */
  regime: 'Elastic' | 'UnitElastic' | 'Inelastic';
  /** Marginal proceeds d(P*Q)/dP = Q * (1 + epsilon). */
  marginalProceedsPerUnitPrice: number;
  /** Total issuance proceeds P * Q (normalized per 100 face). */
  totalProceeds: number;
  /** Yield elasticity of demand: (dQ/dy) * (y/Q). */
  yieldDemandElasticity: number;
}

export interface MarketClearingResult {
  targetQuantity: number;
  clearingPrice: number;
  clearingYield: number;
  achievedQuantity: number;
  bidToCoverRatio: number;
  elasticityAtClearing: ElasticityAnalysisResult;
  /** Curve points for visualization and sensitivity verification. */
  curveSamples: Array<{
    yieldRate: number;
    price: number;
    demandQuantity: number;
    pointElasticity: number;
    proceeds: number;
  }>;
}
