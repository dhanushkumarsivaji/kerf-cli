import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../core/atomicWrite.js";
import { KERF_NATIVE_DIR, samePath } from "../core/paths.js";

/**
 * Claude Code's own ("native") session cost.
 *
 * Claude Code passes `cost.total_cost_usd` to the status line command
 * (https://code.claude.com/docs/en/statusline). Hooks do not receive it
 * (https://code.claude.com/docs/en/hooks), so `kerf statusline` saves it to
 * ~/.kerf/native/<session_id>.json and the PreToolUse hook reads it back.
 *
 * What it is (docs + measured on Claude Code 2.x, see ARCHITECTURE.md):
 * - an estimate computed by Claude Code at list price (or the organisation's
 *   modelPricing), not a bill;
 * - cumulative for the session, including sub-agents and small auxiliary
 *   requests such as session-title generation;
 * - only available while the status line runs: not in `claude -p`, and not
 *   when another status line command is configured.
 */

export const NATIVE_SOURCE = "native";
export const TABLE_SOURCE = "price table";
export const MIXED_SOURCE = "price table + native";
/** "price table + native": transcripts plus sessions that have no transcript (counted by Claude Code's own figure). */
export type CostSource = typeof NATIVE_SOURCE | typeof TABLE_SOURCE | typeof MIXED_SOURCE;

/** Files older than this are deleted by normal commands once the session's transcript exists. */
export const NATIVE_MAX_AGE_DAYS = 7;
/**
 * A session with no transcript has only this figure, so it is kept longer:
 * long enough for monthly project budgets (and `kerf sync` copies it into
 * history before then).
 */
export const NATIVE_ONLY_MAX_AGE_DAYS = 45;

export interface NativeCost {
  sessionId: string;
  usd: number;
  transcriptPath: string;
  model?: string;
  fastMode?: boolean;
  /** Project folder (workspace.project_dir or cwd from the status line input). */
  projectPath?: string;
  /** ISO time the status line last reported this figure. */
  at: string;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function fileFor(sessionId: string, dir: string): string | null {
  return SAFE_ID.test(sessionId) ? join(dir, `${sessionId}.json`) : null;
}

/** Extract the native cost from status line stdin JSON, or null when absent/invalid. */
export function nativeCostFromStatusline(input: unknown, now: Date = new Date()): NativeCost | null {
  if (typeof input !== "object" || input === null) return null;
  const i = input as {
    session_id?: unknown;
    transcript_path?: unknown;
    cost?: { total_cost_usd?: unknown };
    model?: { id?: unknown };
    fast_mode?: unknown;
    cwd?: unknown;
    workspace?: { project_dir?: unknown };
  };
  const usd = i.cost?.total_cost_usd;
  if (typeof i.session_id !== "string" || typeof i.transcript_path !== "string") return null;
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return null;
  if (!SAFE_ID.test(i.session_id)) return null;
  const out: NativeCost = { sessionId: i.session_id, usd, transcriptPath: i.transcript_path, at: now.toISOString() };
  if (typeof i.model?.id === "string") out.model = i.model.id;
  if (typeof i.fast_mode === "boolean") out.fastMode = i.fast_mode;
  const project = typeof i.workspace?.project_dir === "string" ? i.workspace.project_dir : typeof i.cwd === "string" ? i.cwd : undefined;
  if (project) out.projectPath = project;
  return out;
}

function readFile(path: string): NativeCost | null {
  try {
    const v = JSON.parse(readFileSync(path, "utf-8")) as NativeCost;
    if (typeof v.usd !== "number" || !Number.isFinite(v.usd) || v.usd < 0) return null;
    if (typeof v.sessionId !== "string" || typeof v.transcriptPath !== "string") return null;
    return v;
  } catch {
    return null;
  }
}

/** Save the figure. Skips the write when nothing changed (the status line runs often). */
export function saveNativeCost(n: NativeCost, dir: string = KERF_NATIVE_DIR): void {
  const path = fileFor(n.sessionId, dir);
  if (!path) return;
  const prev = existsSync(path) ? readFile(path) : null;
  if (
    prev &&
    prev.usd === n.usd &&
    prev.model === n.model &&
    prev.fastMode === n.fastMode &&
    prev.transcriptPath === n.transcriptPath &&
    prev.projectPath === n.projectPath
  ) {
    return;
  }
  writeJsonAtomic(path, n);
}

/**
 * The saved native cost for this session, or null when there is none, it is
 * unreadable, or it belongs to a different transcript.
 */
export function readNativeCost(sessionId: string | undefined, transcriptPath: string | undefined, dir: string = KERF_NATIVE_DIR): NativeCost | null {
  if (!sessionId || !transcriptPath) return null;
  const path = fileFor(sessionId, dir);
  if (!path || !existsSync(path)) return null;
  const n = readFile(path);
  if (!n || n.sessionId !== sessionId || !samePath(n.transcriptPath, transcriptPath)) return null;
  return n;
}

/** Every saved native figure, optionally only those updated since `sinceMs`. */
export function listNativeCosts(dir: string = KERF_NATIVE_DIR, sinceMs = 0): Array<NativeCost & { file: string }> {
  if (!existsSync(dir)) return [];
  const out: Array<NativeCost & { file: string }> = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const file = join(dir, name);
    try {
      if (sinceMs > 0 && statSync(file).mtimeMs < sinceMs) continue;
    } catch {
      continue;
    }
    const n = readFile(file);
    if (n) out.push({ ...n, file });
  }
  return out;
}

/**
 * Sessions known only by Claude Code's own figure: a native figure exists and
 * the session's transcript does not. Rule: the native figure counts only while
 * no transcript exists; once one appears, the transcript replaces it. So a
 * session is never counted from both.
 */
export function nativeOnlySessions(dir: string = KERF_NATIVE_DIR, sinceMs = 0): Array<NativeCost & { file: string }> {
  return listNativeCosts(dir, sinceMs).filter((n) => !existsSync(n.transcriptPath));
}

/**
 * Delete saved figures older than `maxAgeDays` (7) whose transcript exists,
 * and native-only figures older than NATIVE_ONLY_MAX_AGE_DAYS (45). Returns
 * how many were removed.
 */
export function pruneNativeCosts(dir: string = KERF_NATIVE_DIR, now: Date = new Date(), maxAgeDays = NATIVE_MAX_AGE_DAYS): number {
  if (!existsSync(dir)) return 0;
  const cutoff = now.getTime() - maxAgeDays * 86_400_000;
  const nativeOnlyCutoff = now.getTime() - NATIVE_ONLY_MAX_AGE_DAYS * 86_400_000;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const p = join(dir, name);
    try {
      const mtime = statSync(p).mtimeMs;
      if (mtime >= cutoff) continue;
      const n = readFile(p);
      const nativeOnly = n !== null && !existsSync(n.transcriptPath);
      if (!nativeOnly || mtime < nativeOnlyCutoff) {
        rmSync(p, { force: true });
        removed++;
      }
    } catch {
      // Another process removed it.
    }
  }
  return removed;
}
