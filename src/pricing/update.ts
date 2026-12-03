import { normalizeModelId } from "./registry.js";
import type { LongContextRates, ModelPricing, PricingConfig, PricingFile, RateSet } from "../types/pricing.js";

/**
 * `kerf pricing update` support: convert LiteLLM's public price list into
 * kerf's pricing format and diff it against the current table.
 *
 * Source: https://github.com/BerriAI/litellm (MIT; the file sits outside the
 * repo's enterprise/ directory). Prices are per token there, per million here.
 */
export const LITELLM_PRICES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
export const LITELLM_SOURCE_PAGE = "https://github.com/BerriAI/litellm";

/** LiteLLM providers whose ids match the first-party API ids kerf sees. */
const PROVIDERS: Record<string, string> = {
  anthropic: "anthropic",
  openai: "openai",
  gemini: "google",
};

/** A rate that moves by more than this factor is treated as a data error. */
const MAX_CHANGE_FACTOR = 5;

interface LiteLlmEntry {
  litellm_provider?: string;
  mode?: string;
  input_cost_per_token?: number;
  output_cost_per_token?: number;
  cache_read_input_token_cost?: number;
  cache_creation_input_token_cost?: number;
  cache_creation_input_token_cost_above_1hr?: number;
  [key: string]: unknown;
}

const perMillion = (v: number): number => Math.round(v * 1_000_000 * 1_000_000) / 1_000_000;

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/**
 * Convert LiteLLM entries to kerf pricing, keyed by normalised base id. When
 * several LiteLLM keys normalise to the same id (alias + dated snapshot), the
 * key that already equals the base id wins.
 */
export function convertLiteLlm(data: Record<string, unknown>): PricingConfig {
  const out: PricingConfig = {};
  const exact = new Set<string>();
  for (const [key, value] of Object.entries(data)) {
    if (key === "sample_spec" || typeof value !== "object" || value === null) continue;
    const e = value as LiteLlmEntry;
    const provider = PROVIDERS[e.litellm_provider ?? ""];
    if (!provider) continue;
    if (e.mode && e.mode !== "chat" && e.mode !== "responses") continue;
    const input = num(e.input_cost_per_token);
    const output = num(e.output_cost_per_token);
    if (input === undefined || output === undefined) continue;

    const id = normalizeModelId(key);
    const isExact = key.toLowerCase() === id || key.toLowerCase() === `gemini/${id}`;
    if (out[id] && (exact.has(id) || !isExact)) continue;

    const cacheRead = num(e.cache_read_input_token_cost);
    const cacheWrite = num(e.cache_creation_input_token_cost);
    const cacheWrite1h = num(e.cache_creation_input_token_cost_above_1hr);
    const entry: ModelPricing = {
      provider,
      input: perMillion(input),
      output: perMillion(output),
      cacheRead: perMillion(cacheRead ?? input),
      cacheCreation: perMillion(cacheWrite ?? input),
    };
    if (cacheWrite1h !== undefined) entry.cacheCreation1h = perMillion(cacheWrite1h);

    const lc = findLongContext(e, entry);
    if (lc) entry.longContext = lc;

    out[id] = entry;
    if (isExact) exact.add(id);
  }
  return out;
}

function findLongContext(e: LiteLlmEntry, base: RateSet): LongContextRates | undefined {
  for (const key of Object.keys(e)) {
    const m = /^input_cost_per_token_above_(\d+)k_tokens$/.exec(key);
    if (!m) continue;
    const suffix = `above_${m[1]}k_tokens`;
    const input = num(e[key]);
    if (input === undefined) continue;
    return {
      aboveInputTokens: Number(m[1]) * 1000,
      input: perMillion(input),
      output: perMillion(num(e[`output_cost_per_token_${suffix}`]) ?? 0) || base.output,
      cacheRead: perMillion(num(e[`cache_read_input_token_cost_${suffix}`]) ?? 0) || base.cacheRead,
      cacheCreation: perMillion(num(e[`cache_creation_input_token_cost_${suffix}`]) ?? 0) || base.cacheCreation,
    };
  }
  return undefined;
}

export interface RateChange {
  model: string;
  field: keyof RateSet;
  from: number;
  to: number;
}

export interface PricingUpdatePlan {
  /** The override file to write (only entries that differ from bundled). */
  override: PricingFile;
  changes: RateChange[];
  added: string[];
  /** Models skipped, with the reason. */
  skipped: Array<{ model: string; reason: string }>;
}

const RATE_KEYS: Array<keyof RateSet> = ["input", "output", "cacheRead", "cacheCreation", "cacheCreation1h"];

function sameRates(a: ModelPricing, b: ModelPricing): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Build the new override file. By default only models kerf already prices are
 * updated; `all` also adds every other Anthropic/OpenAI/Gemini chat model.
 * Base rates are taken from the source; kerf's own long-context tiers and
 * dated schedules are kept, and models with a schedule are left untouched.
 */
export function planPricingUpdate(
  bundled: PricingFile,
  current: PricingConfig,
  source: PricingConfig,
  opts: { all?: boolean; asOf: string },
): PricingUpdatePlan {
  const merged: PricingConfig = { ...current };
  const changes: RateChange[] = [];
  const added: string[] = [];
  const skipped: Array<{ model: string; reason: string }> = [];

  for (const [id, ours] of Object.entries(current)) {
    const theirs = source[id];
    if (!theirs) continue;
    if (ours.schedule) {
      skipped.push({ model: id, reason: "has a dated price schedule; kept bundled rates" });
      continue;
    }
    const next: ModelPricing = { ...ours };
    const fieldChanges: RateChange[] = [];
    let suspicious = false;
    for (const field of RATE_KEYS) {
      const to = theirs[field];
      const from = ours[field];
      if (to === undefined || from === undefined || to === from) continue;
      if (from > 0 && (to / from > MAX_CHANGE_FACTOR || from / to > MAX_CHANGE_FACTOR)) suspicious = true;
      fieldChanges.push({ model: id, field, from, to });
      next[field] = to;
    }
    if (suspicious) {
      skipped.push({ model: id, reason: `a rate changed by more than ${MAX_CHANGE_FACTOR}x; check it by hand` });
      continue;
    }
    changes.push(...fieldChanges);
    merged[id] = next;
  }

  if (opts.all) {
    for (const [id, theirs] of Object.entries(source)) {
      if (merged[id]) continue;
      merged[id] = theirs;
      added.push(id);
    }
  }

  const overrideModels: PricingConfig = {};
  for (const [id, entry] of Object.entries(merged)) {
    const base = bundled.models[id];
    if (!base || !sameRates(base, entry)) overrideModels[id] = entry;
  }

  return {
    override: {
      schemaVersion: 1,
      asOf: opts.asOf,
      notes: `Generated by \`kerf pricing update\` from ${LITELLM_SOURCE_PAGE}. Only entries that differ from kerf's bundled prices are listed. Delete this file to go back to the bundled prices.`,
      sources: { litellm: LITELLM_PRICES_URL },
      models: overrideModels,
    },
    changes,
    added: added.sort(),
    skipped,
  };
}
