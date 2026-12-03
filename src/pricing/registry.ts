import { existsSync, readFileSync } from "node:fs";
import { KERF_PRICING_CACHE, KERF_PRICING_PATH } from "../core/paths.js";
import bundled from "./prices.json" with { type: "json" };
import type {
  ModelPricing,
  PricingCacheFile,
  PricingConfig,
  PricingFile,
  RateSet,
} from "../types/pricing.js";

/**
 * Model pricing registry.
 *
 * Rates come from three layers, lowest first: the bundled snapshot
 * (src/pricing/prices.json), the auto-refresh cache (~/.kerf/pricing-cache.json)
 * and the user's ~/.kerf/pricing.json (written by `kerf pricing update`). Lookups are exact after normalisation: there is deliberately no
 * prefix matching, so a newer model can never pick up an older model's price.
 * Unknown models resolve to zero rates with `unknown: true` and a warning.
 */

const RATE_FIELDS = ["input", "output", "cacheRead", "cacheCreation"] as const;

/** Models that never carry billable usage (Claude Code synthetic messages). */
const FREE_MODELS = new Set(["<synthetic>", "unknown", ""]);

const ZERO_RATES: RateSet = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };

interface PricingTable {
  models: PricingConfig;
  aliases: Record<string, string>;
  asOf: string;
  overridePath: string | null;
  cache: CacheInfo | null;
  sources: Record<string, PriceSource>;
}

/** Which layer a model's price comes from. */
export type PriceSource = "override" | "downloaded" | "bundled";

/** Downloaded prices in effect (null when none apply). */
export interface CacheInfo {
  path: string;
  fetchedAt: string;
  /** Number of models priced from the cache. */
  models: number;
}

let table: PricingTable | null = null;
const warned = new Set<string>();
const unknownSeen = new Set<string>();

export type UnknownModelHandler = (model: string) => void;

const defaultHandler: UnknownModelHandler = (model) => {
  process.stderr.write(
    `kerf: no price for model "${model}"; its cost is counted as $0. ` +
      `Run \`kerf pricing update\`, or add it to ${KERF_PRICING_PATH}.\n`,
  );
};
let unknownHandler: UnknownModelHandler = defaultHandler;

/** Validate a pricing file. Returns a list of problems (empty when valid). */
export function validatePricingFile(data: unknown): string[] {
  const errors: string[] = [];
  if (typeof data !== "object" || data === null) return ["pricing file is not a JSON object"];
  const f = data as Partial<PricingFile>;
  if (f.schemaVersion !== 1) errors.push(`unsupported schemaVersion ${String(f.schemaVersion)} (expected 1)`);
  if (typeof f.models !== "object" || f.models === null) {
    errors.push("missing \"models\" object");
    return errors;
  }
  const checkRates = (where: string, r: Record<string, unknown>): void => {
    for (const field of RATE_FIELDS) {
      const v = r[field];
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        errors.push(`${where}: "${field}" must be a non-negative number`);
      }
    }
    if (r.cacheCreation1h !== undefined && (typeof r.cacheCreation1h !== "number" || r.cacheCreation1h < 0)) {
      errors.push(`${where}: "cacheCreation1h" must be a non-negative number`);
    }
  };
  for (const [id, entry] of Object.entries(f.models)) {
    if (id !== normalizeModelId(id)) errors.push(`model "${id}": ids must be lowercase base ids without date suffixes`);
    const e = entry as unknown as Record<string, unknown>;
    checkRates(`model "${id}"`, e);
    const lc = e.longContext as Record<string, unknown> | undefined;
    if (lc !== undefined) {
      checkRates(`model "${id}" longContext`, lc);
      if (typeof lc.aboveInputTokens !== "number" || lc.aboveInputTokens <= 0) {
        errors.push(`model "${id}" longContext: "aboveInputTokens" must be a positive number`);
      }
    }
    const sched = e.schedule as Array<Record<string, unknown>> | undefined;
    if (sched !== undefined) {
      if (!Array.isArray(sched)) errors.push(`model "${id}": "schedule" must be an array`);
      else
        sched.forEach((s, i) => {
          checkRates(`model "${id}" schedule[${i}]`, s);
          if (typeof s.from !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s.from)) {
            errors.push(`model "${id}" schedule[${i}]: "from" must be YYYY-MM-DD`);
          }
        });
    }
  }
  for (const [alias, target] of Object.entries(f.aliases ?? {})) {
    if (!f.models[target] && !(bundled as PricingFile).models[target]) {
      errors.push(`alias "${alias}" points to unknown model "${target}"`);
    }
  }
  return errors;
}

function loadOverride(path: string): PricingFile | null {
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    const errors = validatePricingFile(data);
    if (errors.length > 0) {
      process.stderr.write(
        `kerf: ignoring ${path} (${errors[0]}). Fix the file or delete it to use the bundled prices.\n`,
      );
      return null;
    }
    return data as PricingFile;
  } catch (err) {
    process.stderr.write(
      `kerf: ignoring ${path}: ${(err as Error).message}. Fix the file or delete it to use the bundled prices.\n`,
    );
    return null;
  }
}

/** Read the auto-refresh cache. Invalid or unreadable files are ignored silently (auto-refresh reports problems). */
export function readPricingCache(path: string): PricingCacheFile | null {
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf-8")) as PricingCacheFile;
    if (validatePricingFile(data).length > 0 || typeof data.fetchedAt !== "string") return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * The cache entries that apply on top of a bundled snapshot. A cache fetched
 * before the bundle's `asOf` date only adds models the bundle lacks, so
 * upgrading kerf never brings back older downloaded prices.
 */
export function applicableCacheModels(base: PricingFile, cache: PricingCacheFile | null): PricingConfig {
  if (!cache) return {};
  if (cache.fetchedAt.slice(0, 10) >= base.asOf) return cache.models;
  const out: PricingConfig = {};
  for (const [id, entry] of Object.entries(cache.models)) if (!base.models[id]) out[id] = entry;
  return out;
}

/**
 * (Re)load the pricing table: bundled snapshot, then the auto-refresh cache,
 * then the user's overrides (highest). Tests pass `overridePath: null` and
 * `cachePath: null` to use only the bundled snapshot.
 */
export function loadPricingTable(opts: { overridePath?: string | null; cachePath?: string | null } = {}): void {
  const overridePath = opts.overridePath === undefined ? KERF_PRICING_PATH : opts.overridePath;
  const cachePath = opts.cachePath === undefined ? KERF_PRICING_CACHE : opts.cachePath;
  const base = bundled as PricingFile;
  const cache = cachePath ? readPricingCache(cachePath) : null;
  const cacheModels = applicableCacheModels(base, cache);
  const override = overridePath ? loadOverride(overridePath) : null;
  table = {
    models: { ...base.models, ...cacheModels, ...(override?.models ?? {}) },
    sources: {
      ...Object.fromEntries(Object.keys(base.models).map((id) => [id, "bundled" as const])),
      ...Object.fromEntries(Object.keys(cacheModels).map((id) => [id, "downloaded" as const])),
      ...Object.fromEntries(Object.keys(override?.models ?? {}).map((id) => [id, "override" as const])),
    },
    aliases: { ...(base.aliases ?? {}), ...(override?.aliases ?? {}) },
    asOf: override?.asOf ?? base.asOf,
    overridePath: override ? overridePath : null,
    cache: cache && Object.keys(cacheModels).length > 0 ? { path: cachePath!, fetchedAt: cache.fetchedAt, models: Object.keys(cacheModels).length } : null,
  };
  warned.clear();
  unknownSeen.clear();
}

function getTable(): PricingTable {
  if (!table) loadPricingTable();
  return table!;
}

/** The bundled snapshot, untouched by user overrides. */
export function getBundledPricing(): PricingFile {
  return bundled as PricingFile;
}

/** All priced models (bundled + override), keyed by base id. */
/** Which layer each priced model comes from (override, downloaded, bundled). */
export function getPricingSources(): Record<string, PriceSource> {
  return getTable().sources;
}

export function getPricingModels(): PricingConfig {
  return getTable().models;
}

export function getPricingInfo(): {
  asOf: string;
  bundledAsOf: string;
  overridePath: string | null;
  cache: CacheInfo | null;
  modelCount: number;
} {
  const t = getTable();
  return {
    asOf: t.asOf,
    bundledAsOf: (bundled as PricingFile).asOf,
    overridePath: t.overridePath,
    cache: t.cache,
    modelCount: Object.keys(t.models).length,
  };
}

export function setUnknownModelHandler(handler: UnknownModelHandler | null): void {
  unknownHandler = handler ?? defaultHandler;
}

/** Unknown models looked up since the table was last loaded. */
export function getUnknownModels(): string[] {
  return [...unknownSeen].sort();
}

/**
 * Normalise a model id as reported by a tool to kerf's base id form.
 * Strips: provider prefixes (anthropic/, openai/, gemini/, models/), Bedrock
 * region prefixes and `-vN:M` suffixes, Claude Code's `[1m]` tag, Vertex
 * `@YYYYMMDD`, Anthropic `-YYYYMMDD` and OpenAI `-YYYY-MM-DD` snapshot dates.
 */
export function normalizeModelId(model: string): string {
  let m = model.trim().toLowerCase();
  m = m.replace(/\[[^\]]*\]$/, "");
  m = m.replace(/^(anthropic|openai|google|gemini|models)\//, "");
  m = m.replace(/^(?:(?:global|us|eu|apac|jp|au)\.)?anthropic\./, "");
  m = m.replace(/-v\d+(?::\d+)?$/, "");
  m = m.replace(/@\d{8}$/, "");
  m = m.replace(/-\d{8}$/, "");
  m = m.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  return m;
}

/** Look up a model's pricing. Returns null when the model is not priced. */
export function lookupModelPricing(model: string): ModelPricing | null {
  const t = getTable();
  const raw = model.trim().toLowerCase();
  const aliased = t.aliases[raw] ?? raw;
  if (t.models[aliased]) return t.models[aliased];
  const base = normalizeModelId(aliased);
  return t.models[base] ?? null;
}

/**
 * Resolve pricing for a model. Unknown models return zero rates flagged
 * `unknown: true` and trigger a one-time warning per model name.
 */
export function resolveModelPricing(model: string): ModelPricing {
  const found = lookupModelPricing(model);
  if (found) return found;
  if (FREE_MODELS.has(model.trim().toLowerCase())) return { ...ZERO_RATES };
  unknownSeen.add(model);
  if (!warned.has(model)) {
    warned.add(model);
    unknownHandler(model);
  }
  return { ...ZERO_RATES, unknown: true };
}

/** True when a model id resolves to a price (aliases and snapshots included). */
export function isKnownModel(model: string): boolean {
  return lookupModelPricing(model) !== null || FREE_MODELS.has(model.trim().toLowerCase());
}

/**
 * Pick the rates that apply to one request: scheduled rates by date, then
 * long-context rates when prompt tokens exceed the model's threshold.
 */
export function selectRates(pricing: ModelPricing, promptTokens: number, timestamp?: string): RateSet {
  let rates: RateSet = pricing;
  if (pricing.schedule && timestamp) {
    const day = timestamp.slice(0, 10);
    const applicable = pricing.schedule
      .filter((s) => s.from <= day)
      .sort((a, b) => a.from.localeCompare(b.from));
    if (applicable.length > 0) rates = applicable[applicable.length - 1];
  }
  if (pricing.longContext && promptTokens > pricing.longContext.aboveInputTokens) {
    rates = pricing.longContext;
  }
  return rates;
}
