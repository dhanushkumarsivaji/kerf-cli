import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  KERF_CONFIG_FILE,
  KERF_PRICING_CACHE,
  KERF_PRICING_PATH,
  KERF_PRICING_STATE,
  KERF_UNKNOWN_PENDING,
} from "../core/paths.js";
import {
  applicableCacheModels,
  getBundledPricing,
  isKnownModel,
  normalizeModelId,
  readPricingCache,
  validatePricingFile,
} from "./registry.js";
import { LITELLM_PRICES_URL, LITELLM_SOURCE_PAGE, convertAndCheck, planPricingUpdate } from "./update.js";
import type { PricingCacheFile, PricingFile } from "../types/pricing.js";
import { readPendingUnknown } from "./pending.js";

export { readPendingUnknown, recordPendingUnknown } from "./pending.js";

/**
 * Automatic price refresh.
 *
 * Normal CLI commands (never the hook or the status line) download LiteLLM's
 * public price list at most once a day, check it, and store the prices that
 * differ from kerf's bundled snapshot in ~/.kerf/pricing-cache.json. It is a
 * plain HTTP GET: kerf uploads nothing. When the download fails or looks
 * wrong, the previous cache (or the bundled snapshot) stays in use.
 *
 * Turn it off with KERF_PRICING_AUTO_REFRESH=0 or
 * {"pricing": {"autoRefresh": false}} in ~/.kerf/config.json. It is also
 * skipped when CI=true.
 */

export const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** An unknown model can trigger an early refresh, but not more than once an hour. */
export const UNKNOWN_RETRY_MS = 60 * 60 * 1000;
export const FETCH_TIMEOUT_MS = 10_000;
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

export interface RefreshState {
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  /** "updated", "unchanged" or "failed". */
  lastResult?: "updated" | "unchanged" | "failed";
  lastError?: string;
  etag?: string;
  noticeShown?: boolean;
  /** Unknown models that already triggered a refresh, with the time. */
  unknownTried?: Record<string, string>;
}

export interface RefreshPaths {
  cachePath: string;
  statePath: string;
  pendingPath: string;
  configPath: string;
  overridePath: string;
}

export const DEFAULT_REFRESH_PATHS: RefreshPaths = {
  cachePath: KERF_PRICING_CACHE,
  statePath: KERF_PRICING_STATE,
  pendingPath: KERF_UNKNOWN_PENDING,
  configPath: KERF_CONFIG_FILE,
  overridePath: KERF_PRICING_PATH,
};

export interface RefreshDeps {
  paths?: Partial<RefreshPaths>;
  fetch?: typeof fetch;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  bundled?: PricingFile;
  url?: string;
  /** Download size cap in bytes (tests lower it). */
  maxBytes?: number;
}

export interface RefreshOutcome {
  status: "updated" | "unchanged" | "failed";
  /** Lines for stderr (warnings, the one-time notice). */
  messages: string[];
  /** Models whose price changed or that were added by this refresh. */
  changed: string[];
  /** Previously unknown models that now have a price. */
  newlyPriced: string[];
  error?: string;
}

function resolvePaths(deps: RefreshDeps): RefreshPaths {
  return { ...DEFAULT_REFRESH_PATHS, ...(deps.paths ?? {}) };
}

function readJson<T>(path: string, fallback: T): T {
  try {
    if (!existsSync(path)) return fallback;
    const v = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    return typeof v === "object" && v !== null ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, path);
}

export function readRefreshState(path: string = KERF_PRICING_STATE): RefreshState {
  return readJson<RefreshState>(path, {});
}

const OFF_VALUES = new Set(["0", "false", "off", "no"]);

/** Why auto-refresh is off, or null when it is on. */
export function autoRefreshDisabledReason(env: NodeJS.ProcessEnv, configPath: string): string | null {
  const flag = env.KERF_PRICING_AUTO_REFRESH;
  if (flag !== undefined && OFF_VALUES.has(flag.trim().toLowerCase())) return "KERF_PRICING_AUTO_REFRESH is off";
  if (env.CI !== undefined && env.CI !== "" && !OFF_VALUES.has(env.CI.trim().toLowerCase())) return "CI=true";
  const config = readJson<{ pricing?: { autoRefresh?: unknown } }>(configPath, {});
  if (config.pricing?.autoRefresh === false) return `"pricing.autoRefresh" is false in ${configPath}`;
  return null;
}

/**
 * Whether a refresh should run now. `seenUnknown` are unknown models this
 * process noticed; the hook's pending list is added to them.
 */
export function refreshDue(
  state: RefreshState,
  unknownModels: string[],
  now: Date,
): { due: boolean; reason?: "daily" | "unknown-model"; models?: string[] } {
  const last = state.lastAttemptAt ? Date.parse(state.lastAttemptAt) : NaN;
  const since = Number.isNaN(last) ? Infinity : now.getTime() - last;
  if (since >= REFRESH_INTERVAL_MS) return { due: true, reason: "daily" };
  const fresh = unknownModels.filter((m) => !state.unknownTried?.[m]);
  if (fresh.length > 0 && since >= UNKNOWN_RETRY_MS) return { due: true, reason: "unknown-model", models: fresh };
  return { due: false };
}

/** The one-time notice printed before the first download. */
export function refreshNotice(url: string = LITELLM_PRICES_URL): string {
  return (
    `kerf: refreshing model prices. Once a day at most, kerf downloads one public file, LiteLLM's price list ` +
    `(about 5 MB, MIT licensed), from ${url}. It is a plain download: kerf sends no data about you or your usage ` +
    `(GitHub sees an ordinary request). Turn it off with KERF_PRICING_AUTO_REFRESH=0, or set ` +
    `{"pricing": {"autoRefresh": false}} in ~/.kerf/config.json. This notice is shown once.`
  );
}

/** Read a response body, refusing anything over `cap` bytes. */
async function readCapped(res: Response, cap: number): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > cap) throw new Error(`download is ${declared} bytes, over the ${cap}-byte limit`);
  if (!res.body) return await res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel();
      throw new Error(`download is over the ${cap}-byte limit`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

/**
 * Download, check and store prices. Never throws: failures come back as
 * `status: "failed"` and the previous prices stay in use.
 */
export async function refreshPrices(deps: RefreshDeps = {}, unknownModels: string[] = []): Promise<RefreshOutcome> {
  const paths = resolvePaths(deps);
  const now = (deps.now ?? (() => new Date()))();
  const doFetch = deps.fetch ?? fetch;
  const url = deps.url ?? LITELLM_PRICES_URL;
  const bundled = deps.bundled ?? getBundledPricing();
  const state = readRefreshState(paths.statePath);
  const previous = readPricingCache(paths.cachePath);
  const messages: string[] = [];

  const finish = (outcome: RefreshOutcome, patch: Partial<RefreshState>): RefreshOutcome => {
    const tried = { ...(state.unknownTried ?? {}) };
    for (const m of unknownModels) tried[m] = now.toISOString();
    try {
      writeJsonAtomic(paths.statePath, {
        ...state,
        ...patch,
        lastAttemptAt: now.toISOString(),
        lastResult: outcome.status,
        unknownTried: tried,
      } satisfies RefreshState);
    } catch {
      // A read-only home directory must not break the command.
    }
    return outcome;
  };

  let text: string;
  let etag: string | undefined;
  try {
    const headers: Record<string, string> = {};
    if (previous && state.etag) headers["If-None-Match"] = state.etag;
    const res = await doFetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (res.status === 304) {
      return finish({ status: "unchanged", messages, changed: [], newlyPriced: [] }, { lastSuccessAt: now.toISOString(), lastError: undefined });
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    etag = res.headers.get("etag") ?? undefined;
    text = await readCapped(res, deps.maxBytes ?? MAX_DOWNLOAD_BYTES);
  } catch (err) {
    const error = `could not download prices (${(err as Error).message})`;
    return finish(
      { status: "failed", messages: [`kerf: ${error}; using the prices kerf already has.`], changed: [], newlyPriced: [], error },
      { lastError: error },
    );
  }

  let source;
  try {
    source = convertAndCheck(bundled, JSON.parse(text) as unknown);
  } catch (err) {
    const error = `ignored the downloaded prices: ${(err as Error).message}`;
    return finish(
      {
        status: "failed",
        messages: [`kerf: ${error}. Kept the previous prices. If this keeps happening, report it at https://github.com/dhanushkumarsivaji/kerf-cli/issues`],
        changed: [],
        newlyPriced: [],
        error,
      },
      { lastError: error },
    );
  }

  // Compare against what was trusted before: bundled plus the previous cache.
  const current = { ...bundled.models, ...applicableCacheModels(bundled, previous) };
  const plan = planPricingUpdate(bundled, current, source, { all: true, asOf: now.toISOString().slice(0, 10) });
  const rejected = plan.skipped.filter((s) => s.kind === "factor").map(({ model, reason }) => ({ model, reason }));
  const cache: PricingCacheFile = {
    schemaVersion: 1,
    asOf: now.toISOString().slice(0, 10),
    fetchedAt: now.toISOString(),
    notes: `Downloaded by kerf's automatic price refresh from ${LITELLM_SOURCE_PAGE}. Only prices that differ from kerf's bundled snapshot are listed. Safe to delete. Your own overrides belong in ${paths.overridePath}.`,
    sources: { litellm: url },
    models: plan.override.models,
    rejected,
  };
  const problems = validatePricingFile(cache);
  if (problems.length > 0) {
    const error = `ignored the downloaded prices: ${problems[0]}`;
    return finish({ status: "failed", messages: [`kerf: ${error}. Kept the previous prices.`], changed: [], newlyPriced: [], error }, { lastError: error });
  }

  try {
    writeJsonAtomic(paths.cachePath, cache);
  } catch (err) {
    const error = `could not save prices to ${paths.cachePath} (${(err as Error).message})`;
    return finish({ status: "failed", messages: [`kerf: ${error}.`], changed: [], newlyPriced: [], error }, { lastError: error });
  }

  for (const r of rejected) {
    messages.push(
      `kerf: kept the old price for ${r.model}: the downloaded price changed by more than 5x, which is more likely a data error. ` +
        `Check it with \`kerf pricing update --dry-run\` and set it in ${paths.overridePath} if it is right.`,
    );
  }
  const changed = [...new Set([...plan.changes.map((c) => c.model), ...plan.added])].sort();
  const newlyPriced = unknownModels.filter((m) => source[normalizeModelId(m)] !== undefined || source[m] !== undefined);
  return finish(
    { status: changed.length > 0 || !previous ? "updated" : "unchanged", messages, changed, newlyPriced },
    { lastSuccessAt: now.toISOString(), lastError: undefined, etag },
  );
}

/**
 * Entry point for normal CLI commands: start a refresh in the background when
 * one is due and allowed. Returns null when nothing was started. The promise
 * never rejects.
 */
export function maybeStartAutoRefresh(
  deps: RefreshDeps = {},
  seenUnknown: string[] = [],
  write: (line: string) => void = (l) => process.stderr.write(l + "\n"),
): Promise<RefreshOutcome> | null {
  try {
    const paths = resolvePaths(deps);
    const env = deps.env ?? process.env;
    if (autoRefreshDisabledReason(env, paths.configPath)) return null;
    const now = (deps.now ?? (() => new Date()))();
    const state = readRefreshState(paths.statePath);
    const unknown = [...new Set([...seenUnknown, ...readPendingUnknown(paths.pendingPath)])].filter((m) => !isKnownModel(m));
    const due = refreshDue(state, unknown, now);
    if (!due.due) return null;
    if (!state.noticeShown) {
      write(refreshNotice(deps.url));
      writeJsonAtomic(paths.statePath, { ...state, noticeShown: true });
    }
    return refreshPrices(deps, due.models ?? unknown).catch((err: unknown) => ({
      status: "failed" as const,
      messages: [`kerf: price refresh failed (${(err as Error).message}); using the prices kerf already has.`],
      changed: [],
      newlyPriced: [],
      error: (err as Error).message,
    }));
  } catch {
    return null;
  }
}
