/** Per-million-token USD rates for one pricing tier. */
export interface RateSet {
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache write (or the input rate for providers with no write charge). */
  cacheCreation: number;
  /** 1-hour cache write. Falls back to `cacheCreation` when absent. */
  cacheCreation1h?: number;
}

export interface LongContextRates extends RateSet {
  /** Long-context rates apply when prompt tokens are strictly above this. */
  aboveInputTokens: number;
}

export interface ScheduledRates extends RateSet {
  /** ISO date (YYYY-MM-DD). Rates apply to messages on or after this date. */
  from: string;
}

export interface ModelPricing extends RateSet {
  provider?: string;
  longContext?: LongContextRates;
  schedule?: ScheduledRates[];
  /** True when kerf has no price for the model; all rates are 0. */
  unknown?: boolean;
}

export type ModelName = string;

export interface PricingConfig {
  [model: string]: ModelPricing;
}

/** On-disk format of the bundled snapshot and of ~/.kerf/pricing.json. */
export interface PricingFile {
  schemaVersion: 1;
  asOf: string;
  notes?: string;
  sources?: Record<string, string>;
  aliases?: Record<string, string>;
  models: PricingConfig;
}

/**
 * ~/.kerf/pricing-cache.json, written by auto-refresh. Only entries that
 * differ from the bundled snapshot are stored.
 */
export interface PricingCacheFile extends PricingFile {
  /** ISO timestamp of the download these prices came from. */
  fetchedAt: string;
  /** Downloaded prices that were not used, with the reason (e.g. a >5x change). */
  rejected?: Array<{ model: string; reason: string }>;
}

export interface CostBreakdown {
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheCreationCost: number;
  totalCost: number;
  /** Set when the message's model has no known price (cost counted as $0). */
  unknownModel?: string;
}

export interface SessionCostSummary {
  sessionId: string;
  totalCost: number;
  tokenBreakdown: {
    input: number;
    output: number;
    cacheRead: number;
    cacheCreation: number;
  };
  costBreakdown: CostBreakdown;
  model: string;
  messageCount: number;
  startTime: string;
  endTime: string;
}

export interface CostVelocity {
  dollarsPerMinute: number;
  tokensPerMinute: number;
  projectedWindowCost: number;
  minutesRemaining: number;
}

export type AggregationPeriod = "session" | "hour" | "day" | "billing_window" | "week" | "month";

export interface AggregatedCost {
  period: string;
  periodLabel: string;
  totalCost: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  messageCount: number;
  sessionCount: number;
}
