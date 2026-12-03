import { existsSync, readFileSync } from "node:fs";
import { writeJsonAtomic } from "../core/atomicWrite.js";
import { KERF_CONFIG_FILE, KERF_CROSS_CHECK } from "../core/paths.js";

/**
 * Cross-check: compare Claude Code's own session cost ("native") with kerf's
 * price-table cost for the same session. Both are estimates. Measured on
 * Claude Code 2.x they agree to the last digit when both count the same
 * requests (sub-agents included on both sides), so a gap larger than a few
 * percent means the two use different rates: kerf's price table may be
 * stale, or Claude Code uses other rates (organisation modelPricing, fast
 * mode). The status line runs the check (it has both figures); normal
 * commands print the warning, once per model per week.
 */

export const DEFAULT_CROSS_CHECK_PERCENT = 5;
export const DEFAULT_CROSS_CHECK_MIN_USD = 0.5;
/** Re-record an unchanged result at most this often (the status line runs often). */
const RECORD_INTERVAL_MS = 60_000;
/** Warn about the same model again after this long. */
export const WARN_AGAIN_MS = 7 * 86_400_000;

export interface CrossCheckResult {
  at: string;
  sessionId: string;
  model: string;
  nativeUsd: number;
  tableUsd: number;
  /** |native - table| / native, in percent. */
  diffPercent: number;
  ok: boolean;
  fastMode?: boolean;
}

export interface CrossCheckState {
  last?: CrossCheckResult;
  /** Latest mismatch per model. */
  mismatches?: Record<string, CrossCheckResult>;
  /** When the warning for a model was last printed. */
  warned?: Record<string, string>;
}

export interface CrossCheckSettings {
  percent: number;
  minUsd: number;
}

export function readCrossCheckSettings(configPath: string = KERF_CONFIG_FILE): CrossCheckSettings {
  let pricing: { crossCheckPercent?: unknown; crossCheckMinUsd?: unknown } = {};
  try {
    const c = JSON.parse(readFileSync(configPath, "utf-8")) as { pricing?: typeof pricing };
    pricing = c.pricing ?? {};
  } catch {
    // defaults
  }
  const pos = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d);
  return {
    percent: pos(pricing.crossCheckPercent, DEFAULT_CROSS_CHECK_PERCENT),
    minUsd: pos(pricing.crossCheckMinUsd, DEFAULT_CROSS_CHECK_MIN_USD),
  };
}

export function readCrossCheckState(path: string = KERF_CROSS_CHECK): CrossCheckState {
  try {
    if (!existsSync(path)) return {};
    const v = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    return typeof v === "object" && v !== null ? (v as CrossCheckState) : {};
  } catch {
    return {};
  }
}

/** Compare the two figures. Returns null when the session is too small to judge. */
export function compareCosts(
  input: { sessionId: string; model: string; nativeUsd: number; tableUsd: number; fastMode?: boolean },
  settings: CrossCheckSettings,
  now: Date = new Date(),
): CrossCheckResult | null {
  if (input.nativeUsd < settings.minUsd) return null;
  // Rounded so floating-point noise cannot turn exactly 5% into "over 5%".
  const diffPercent = Math.round((Math.abs(input.nativeUsd - input.tableUsd) / input.nativeUsd) * 100 * 1e6) / 1e6;
  return { at: now.toISOString(), ...input, diffPercent, ok: diffPercent <= settings.percent };
}

/**
 * Store a result. A mismatch is always stored; an unchanged OK result is
 * re-stored at most once a minute so the status line rarely writes.
 */
export function recordCrossCheck(result: CrossCheckResult, path: string = KERF_CROSS_CHECK): void {
  const state = readCrossCheckState(path);
  const last = state.last;
  const fresh = last && Date.parse(result.at) - Date.parse(last.at) < RECORD_INTERVAL_MS;
  if (result.ok && last?.ok && fresh && last.sessionId === result.sessionId) return;
  const next: CrossCheckState = { ...state, last: result };
  if (!result.ok) next.mismatches = { ...(state.mismatches ?? {}), [result.model]: result };
  writeJsonAtomic(path, next);
}

/** The cross-check warning. It says plainly that both figures are estimates. */
export function crossCheckWarning(r: CrossCheckResult, settings: CrossCheckSettings): string {
  const higher = r.nativeUsd > r.tableUsd ? "higher" : "lower";
  return (
    `kerf: price check for ${r.model}: Claude Code's own estimate for a session ($${r.nativeUsd.toFixed(2)}) is ` +
    `${r.diffPercent.toFixed(0)}% ${higher} than kerf's price-table estimate ($${r.tableUsd.toFixed(2)}); ` +
    `more than the ${settings.percent}% kerf allows. Both are estimates, not your bill. ` +
    `kerf's price for this model may be stale, or Claude Code uses different rates` +
    `${r.fastMode ? " (this session used fast mode, which kerf does not price)" : " (for example your organisation's modelPricing, or fast mode)"}. ` +
    `Check with \`kerf pricing update --dry-run\`; kerf's limits already use the larger figure.`
  );
}

/**
 * Warnings that normal commands should print now: one per model with a
 * mismatch not yet warned about in the last week. Marks them as warned.
 */
export function takeCrossCheckWarnings(
  path: string = KERF_CROSS_CHECK,
  settings: CrossCheckSettings = readCrossCheckSettings(),
  now: Date = new Date(),
): string[] {
  const state = readCrossCheckState(path);
  const out: string[] = [];
  const warned = { ...(state.warned ?? {}) };
  for (const [model, r] of Object.entries(state.mismatches ?? {})) {
    const last = warned[model] ? Date.parse(warned[model]) : NaN;
    if (!Number.isNaN(last) && now.getTime() - last < WARN_AGAIN_MS) continue;
    out.push(crossCheckWarning(r, settings));
    warned[model] = now.toISOString();
  }
  if (out.length > 0) writeJsonAtomic(path, { ...state, warned });
  return out;
}
