import dayjs from "dayjs";
import isoWeek from "dayjs/plugin/isoWeek.js";
import { BILLING_WINDOW_HOURS } from "./config.js";
import type { ParsedMessage, ParsedSession } from "../types/jsonl.js";
import { getBundledPricing, resolveModelPricing, selectRates } from "../pricing/registry.js";
import type {
  PricingConfig,
  CostBreakdown,
  SessionCostSummary,
  CostVelocity,
  AggregationPeriod,
  AggregatedCost,
} from "../types/pricing.js";

dayjs.extend(isoWeek);

/**
 * Bundled per-model rates (read-only snapshot). Runtime lookups go through
 * the pricing registry, which also applies ~/.kerf/pricing.json overrides.
 */
export const MODEL_PRICING: PricingConfig = getBundledPricing().models;

export { resolveModelPricing };

export function calculateMessageCost(msg: ParsedMessage): CostBreakdown {
  // If authoritative cost is present, use it
  if (msg.totalCostUsd !== null && msg.totalCostUsd > 0) {
    return {
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheCreationCost: 0,
      totalCost: msg.totalCostUsd,
    };
  }

  const pricing = resolveModelPricing(msg.model);
  const MILLION = 1_000_000;
  const u = msg.usage;
  const promptTokens = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens;
  const rates = selectRates(pricing, promptTokens, msg.timestamp);

  // 1-hour cache writes are a subset of cache_creation_input_tokens.
  const write1h = Math.min(u.cache_creation_1h_input_tokens ?? 0, u.cache_creation_input_tokens);
  const write5m = u.cache_creation_input_tokens - write1h;

  // Use multiply-then-divide to avoid floating point issues
  const inputCost = (u.input_tokens * rates.input) / MILLION;
  const outputCost = (u.output_tokens * rates.output) / MILLION;
  const cacheReadCost = (u.cache_read_input_tokens * rates.cacheRead) / MILLION;
  const cacheCreationCost =
    (write5m * rates.cacheCreation + write1h * (rates.cacheCreation1h ?? rates.cacheCreation)) / MILLION;

  const breakdown: CostBreakdown = {
    inputCost,
    outputCost,
    cacheReadCost,
    cacheCreationCost,
    totalCost: inputCost + outputCost + cacheReadCost + cacheCreationCost,
  };
  if (pricing.unknown) breakdown.unknownModel = msg.model;
  return breakdown;
}

export function calculateSessionCost(session: ParsedSession): SessionCostSummary {
  let totalCost = 0;
  const costBreakdown: CostBreakdown = {
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheCreationCost: 0,
    totalCost: 0,
  };

  for (const msg of session.messages) {
    const msgCost = calculateMessageCost(msg);
    costBreakdown.inputCost += msgCost.inputCost;
    costBreakdown.outputCost += msgCost.outputCost;
    costBreakdown.cacheReadCost += msgCost.cacheReadCost;
    costBreakdown.cacheCreationCost += msgCost.cacheCreationCost;
    totalCost += msgCost.totalCost;
  }

  costBreakdown.totalCost = totalCost;

  return {
    sessionId: session.sessionId,
    totalCost,
    tokenBreakdown: {
      input: session.totalInputTokens,
      output: session.totalOutputTokens,
      cacheRead: session.totalCacheReadTokens,
      cacheCreation: session.totalCacheCreationTokens,
    },
    costBreakdown,
    model: session.messages[0]?.model ?? "unknown",
    messageCount: session.messageCount,
    startTime: session.startTime,
    endTime: session.endTime,
  };
}

export function calculateCostVelocity(messages: ParsedMessage[]): CostVelocity {
  if (messages.length < 2) {
    return { dollarsPerMinute: 0, tokensPerMinute: 0, projectedWindowCost: 0, minutesRemaining: 0 };
  }

  // Use last 10 messages for velocity calculation
  const recent = messages.slice(-10);
  const firstTime = dayjs(recent[0].timestamp);
  const lastTime = dayjs(recent[recent.length - 1].timestamp);
  const durationMinutes = lastTime.diff(firstTime, "minute", true);

  if (durationMinutes <= 0) {
    return { dollarsPerMinute: 0, tokensPerMinute: 0, projectedWindowCost: 0, minutesRemaining: 0 };
  }

  let totalCost = 0;
  let totalTokens = 0;
  for (const msg of recent) {
    totalCost += calculateMessageCost(msg).totalCost;
    totalTokens += msg.usage.input_tokens + msg.usage.output_tokens;
  }

  const dollarsPerMinute = totalCost / durationMinutes;
  const tokensPerMinute = totalTokens / durationMinutes;
  const windowMinutes = BILLING_WINDOW_HOURS * 60;
  const projectedWindowCost = dollarsPerMinute * windowMinutes;

  // Time remaining in current billing window
  const windowStart = dayjs().subtract(BILLING_WINDOW_HOURS, "hour");
  const elapsed = dayjs().diff(windowStart, "minute", true);
  const minutesRemaining = Math.max(0, windowMinutes - elapsed);

  return { dollarsPerMinute, tokensPerMinute, projectedWindowCost, minutesRemaining };
}

export function aggregateCosts(
  messages: ParsedMessage[],
  period: AggregationPeriod,
): AggregatedCost[] {
  const groups = new Map<string, { messages: ParsedMessage[]; sessions: Set<string> }>();

  for (const msg of messages) {
    const key = getPeriodKey(msg.timestamp, period);
    const group = groups.get(key) ?? { messages: [], sessions: new Set() };
    group.messages.push(msg);
    group.sessions.add(msg.sessionId);
    groups.set(key, group);
  }

  return Array.from(groups.entries()).map(([key, group]) => {
    let totalCost = 0;
    let totalInput = 0;
    let totalOutput = 0;

    for (const msg of group.messages) {
      totalCost += calculateMessageCost(msg).totalCost;
      totalInput += msg.usage.input_tokens;
      totalOutput += msg.usage.output_tokens;
    }

    return {
      period: key,
      periodLabel: formatPeriodLabel(key, period),
      totalCost,
      totalInputTokens: totalInput,
      totalOutputTokens: totalOutput,
      messageCount: group.messages.length,
      sessionCount: group.sessions.size,
    };
  });
}

function getPeriodKey(timestamp: string, period: AggregationPeriod): string {
  const d = dayjs(timestamp);
  switch (period) {
    case "hour":
      return d.format("YYYY-MM-DD-HH");
    case "day":
      return d.format("YYYY-MM-DD");
    case "billing_window":
      // 5-hour windows starting from midnight
      const hour = d.hour();
      const windowStart = Math.floor(hour / BILLING_WINDOW_HOURS) * BILLING_WINDOW_HOURS;
      return `${d.format("YYYY-MM-DD")}-W${windowStart}`;
    case "week":
      return `${d.isoWeekYear()}-W${String(d.isoWeek()).padStart(2, "0")}`;
    case "month":
      return d.format("YYYY-MM");
    case "session":
    default:
      return timestamp;
  }
}

function formatPeriodLabel(key: string, period: AggregationPeriod): string {
  switch (period) {
    case "hour": {
      // key is "YYYY-MM-DD-HH", convert to parseable format
      const parts = key.split("-");
      const dateStr = `${parts[0]}-${parts[1]}-${parts[2]}T${parts[3]}:00:00`;
      return dayjs(dateStr).format("MMM D, h A");
    }
    case "day":
      return dayjs(key).format("ddd, MMM D");
    case "week":
      return `Week ${key.split("-W")[1]}`;
    case "month":
      return dayjs(key).format("MMMM YYYY");
    default:
      return key;
  }
}

export function formatCost(cost: number): string {
  return `$${cost.toFixed(2)}`;
}

export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(tokens);
}
