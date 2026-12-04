import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Filesystem locations used by kerf. Kept free of other imports so that fast
 * paths (hooks, status line, pricing) can load it without pulling in the CLI.
 */
export const KERF_DIR = join(homedir(), ".kerf");
export const KERF_PRICING_PATH = join(KERF_DIR, "pricing.json");
/** Prices downloaded by auto-refresh (see src/pricing/autoRefresh.ts). */
export const KERF_PRICING_CACHE = join(KERF_DIR, "pricing-cache.json");
/** Auto-refresh bookkeeping: last attempt, ETag, whether the notice was shown. */
export const KERF_PRICING_STATE = join(KERF_DIR, "pricing-refresh.json");
/** Models the hook or status line saw without a price, for the next refresh. */
export const KERF_UNKNOWN_PENDING = join(KERF_DIR, "unknown-models.json");
/** Claude Code's own session cost, saved by the status line (one file per session). */
export const KERF_NATIVE_DIR = join(KERF_DIR, "native");
/** Last native-vs-price-table comparison and mismatches per model. */
export const KERF_CROSS_CHECK = join(KERF_DIR, "cross-check.json");
/** Finished `kerf guard` runs, for `kerf ci report` and the CI job summary (src/guard/runLog.ts). */
export const KERF_GUARD_RUNS_LOG = join(KERF_DIR, "guard-runs.jsonl");
/** Claude Code api_request events received by `kerf monitor --otel` (allow-listed fields only). */
export const KERF_OTEL_REQUESTS = join(KERF_DIR, "otel-requests.jsonl");
/** Live sessions whose transcript never appeared (see src/guard/transcriptWatch.ts). */
export const KERF_NO_TRANSCRIPT = join(KERF_DIR, "no-transcript.json");
export const KERF_DB_FILE = join(KERF_DIR, "kerf.db");
export const KERF_CONFIG_FILE = join(KERF_DIR, "config.json");
export const KERF_SPEND_INDEX = join(KERF_DIR, "spend-index.json");
export const KERF_HOOK_LOG = join(KERF_DIR, "session-log.jsonl");
/**
 * Claude Code's configuration directory: $CLAUDE_CONFIG_DIR when set, else
 * ~/.claude. "All settings, session history, and plugins are stored under
 * this path" (https://code.claude.com/docs/en/env-vars).
 */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.CLAUDE_CONFIG_DIR?.trim();
  return dir ? resolve(dir) : join(homedir(), ".claude");
}
export const CLAUDE_DIR = claudeConfigDir();
export const CLAUDE_PROJECTS = join(CLAUDE_DIR, "projects");

/**
 * Encode a project path the way Claude Code names its project directories:
 * every character other than A-Z, a-z and 0-9 becomes "-".
 * Example: D:\work\my.app -> D--work-my-app ; /home/me/foo -> -home-me-foo
 */
export function encodeClaudeProjectDir(projectPath: string): string {
  return projectPath.replace(/[^a-zA-Z0-9]/g, "-");
}

/** Compare file paths the way the OS does (case-insensitive on Windows/macOS). */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => p.replace(/[\\/]+$/, "").replace(/\\/g, "/");
  return process.platform === "linux" ? norm(a) === norm(b) : norm(a).toLowerCase() === norm(b).toLowerCase();
}
