import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type Database from "better-sqlite3";
import dayjs from "dayjs";
import isoWeek from "dayjs/plugin/isoWeek.js";
import {
  CLAUDE_PROJECTS,
  KERF_CONFIG_FILE,
  KERF_DB_FILE,
  encodeClaudeProjectDir,
  samePath,
} from "../core/paths.js";
import { SpendIndex, listJsonl, sessionFiles } from "./spendIndex.js";
import { RUN_ENV, loadRun, runSpend } from "./run.js";
import { activeOverride, type Override } from "./override.js";
import {
  RULES_FILE,
  branchRulesFor,
  currentBranch,
  describeBranchRule,
  findRulesFile,
  ignoredEntry,
  modelRuleFor,
  readRules,
  type IgnoredRules,
  type ModelRule,
  type RepoRules,
} from "./repoRules.js";
import {
  MIXED_SOURCE,
  NATIVE_SOURCE,
  TABLE_SOURCE,
  nativeOnlySessions,
  readNativeCost,
  type CostSource,
  type NativeCost,
} from "./nativeCost.js";

dayjs.extend(isoWeek);

export type BudgetPeriod = "daily" | "weekly" | "monthly";
export type LimitScope = "project" | "session" | "global-daily" | "run" | "repo-daily" | "branch";

export interface LimitStatus {
  scope: LimitScope;
  /** Human label, e.g. "weekly project budget". */
  label: string;
  limit: number;
  spent: number;
  percent: number;
  over: boolean;
  /** Command that raises or removes this limit. */
  raise: string;
  /** Where `spent` comes from: Claude Code's own figure ("native") or kerf's price table. */
  source: CostSource;
  /** Session limit only: both figures, when both are known. `spent` is the larger. */
  nativeUsd?: number;
  tableUsd?: number;
  /** Set when the limit comes from the repo rules file (.kerf.json). */
  origin?: "repo rules";
  /** Absolute path of that rules file. */
  rulesFile?: string;
  /** The rule, as named in messages, e.g. branches "feature/*". */
  rule?: string;
  /** The user's own, looser limit for the same scope, if any. */
  personalLimit?: number;
  /**
   * The limit is configured, but nothing is being measured against it right
   * now: a session cap with no Claude Code session open. `spent` is 0 and
   * `over` is false. Status shows the cap; `guard status --check` does not
   * treat it as a measured limit, so its exit code stays 0.
   */
  standing?: boolean;
}

export interface GuardConfig {
  /** Max USD per Claude Code session (interactive). */
  sessionMaxUsd?: number;
  /** Max USD per local day across all projects. */
  globalDailyMaxUsd?: number;
  /** Percent at which to warn (default 80). */
  warnAtPercent?: number;
  /** Soft landing: tell the model to wrap up at warnAtPercent (Task 4). */
  softLanding?: boolean;
  /** Runaway detection settings (Task 4). */
  runaway?: { enabled?: boolean; action?: "warn" | "block" };
  /** Repo rules files this user chose to ignore on this machine. */
  ignoreRepoRules?: IgnoredRules[];
}

export interface GuardContext {
  /** Project root (CLAUDE_PROJECT_DIR or cwd). */
  projectPath: string;
  /** Session transcript, when called from a hook. */
  transcriptPath?: string;
  sessionId?: string;
  /**
   * Claude Code's own session cost, when the caller already has it (the status
   * line). Otherwise it is read from ~/.kerf/native/<session>.json.
   */
  native?: NativeCost | null;
}

export interface GuardResult {
  limits: LimitStatus[];
  /** The limit closest to (or furthest over) its cap, if any. */
  worst: LimitStatus | null;
  warnAtPercent: number;
  config: GuardConfig;
  /** Active `kerf guard allow` override (never lifts a run limit). */
  override: Override | null;
  /** The repo rules file that applies here, if any. */
  repo: RepoContext | null;
}

export interface RepoContext {
  /** Absolute path of the .kerf.json found for this project. */
  path: string;
  /** Parsed rules (also when ignored, for display). */
  rules: RepoRules;
  /** Set when the user ignores this file (kerf guard limits --ignore-repo-rules). */
  ignored: IgnoredRules | null;
  /** The checked-out branch, or null (detached HEAD, no repository). */
  branch: string | null;
  /** The model rule that applies to the session's current model on this branch. */
  modelRule: { model: string; rule: ModelRule } | null;
}

export const DEFAULT_WARN_PERCENT = 80;

export function periodStartDay(period: BudgetPeriod, now = dayjs()): string {
  const start =
    period === "daily"
      ? now.startOf("day")
      : period === "weekly"
        ? now.startOf("isoWeek" as dayjs.OpUnitType)
        : now.startOf("month");
  return start.format("YYYY-MM-DD");
}

/** Read the `guard` section of ~/.kerf/config.json without loading the CLI. */
export function loadGuardConfig(path: string = KERF_CONFIG_FILE): GuardConfig {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as { guard?: GuardConfig };
    return parsed.guard ?? {};
  } catch {
    return {};
  }
}

interface BudgetRow {
  path: string;
  amount: number;
  period: BudgetPeriod;
}

/** Cache key that changes whenever the database (or its WAL) is written. */
function dbStamp(dbPath: string): string {
  const parts: string[] = [];
  for (const f of [dbPath, `${dbPath}-wal`]) {
    try {
      const st = statSync(f);
      parts.push(`${st.size}:${st.mtimeMs}`);
    } catch {
      parts.push("-");
    }
  }
  return parts.join("|");
}

/**
 * All project budgets. Rows are cached in budget-cache.json next to the
 * database and reused until the database changes, so the hook usually skips
 * loading the native SQLite module. The database is opened read-only.
 */
export function readBudgets(dbPath: string = KERF_DB_FILE): BudgetRow[] {
  if (!existsSync(dbPath)) return [];
  const cachePath = join(dirname(dbPath), "budget-cache.json");
  const stamp = dbStamp(dbPath);
  try {
    const cached = JSON.parse(readFileSync(cachePath, "utf-8")) as { stamp: string; rows: BudgetRow[] };
    if (cached.stamp === stamp) return cached.rows;
  } catch {
    // no cache yet
  }
  let db: Database.Database | null = null;
  try {
    const BetterSqlite = createRequire(import.meta.url)("better-sqlite3") as typeof Database;
    db = new BetterSqlite(dbPath, { readonly: true, fileMustExist: true });
    const rows = db
      .prepare(
        `SELECT p.path AS path, b.amount_usd AS amount, b.period AS period
         FROM budgets b JOIN projects p ON p.id = b.project_id
         ORDER BY b.created_at DESC`,
      )
      .all() as BudgetRow[];
    try {
      writeFileSync(cachePath, JSON.stringify({ stamp, rows }));
    } catch {
      // read-only home: just skip caching
    }
    return rows;
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

/** Look up a project's budget read-only. Returns null when none is set. */
export function readProjectBudget(
  projectPath: string,
  dbPath: string = KERF_DB_FILE,
): { amount: number; period: BudgetPeriod } | null {
  const row = readBudgets(dbPath).find((r) => samePath(r.path, projectPath));
  return row ? { amount: row.amount, period: row.period } : null;
}

/**
 * Limits that are configured, whether or not a session is open. `kerf doctor`
 * treats any of these as "budgets configured". A run limit (`kerf guard --max`)
 * is left out: it exists only for that one run. Ignored or invalid repo rules
 * are left out too: they do not apply.
 */
export function configuredLimitLabels(projectPath: string, deps: { configPath?: string; dbPath?: string } = {}): string[] {
  const config = loadGuardConfig(deps.configPath);
  const labels: string[] = [];
  if (config.sessionMaxUsd !== undefined) labels.push(`session ${formatUsd(config.sessionMaxUsd)}`);
  if (config.globalDailyMaxUsd !== undefined) labels.push(`daily cap ${formatUsd(config.globalDailyMaxUsd)}`);
  const budgets = readBudgets(deps.dbPath);
  if (budgets.length > 0) labels.push(`${budgets.length} project budget${budgets.length === 1 ? "" : "s"}`);
  const rulesPath = findRulesFile(projectPath);
  if (rulesPath && !ignoredEntry(config.ignoreRepoRules, rulesPath)) {
    const rules = readRules(rulesPath);
    const hasRule =
      rules !== null &&
      !rules.invalid &&
      (rules.sessionUsd !== undefined || rules.dailyUsd !== undefined || rules.branches.length > 0 || rules.models.length > 0);
    if (hasRule) labels.push("repo rules");
  }
  return labels;
}

/** Claude Code's transcript directory for a project (handles drive-letter case). */
export function projectTranscriptDir(projectPath: string, projectsDir: string = CLAUDE_PROJECTS): string | null {
  const encoded = encodeClaudeProjectDir(projectPath);
  const exact = join(projectsDir, encoded);
  if (existsSync(exact)) return exact;
  try {
    const match = readdirSync(projectsDir).find((d) => d.toLowerCase() === encoded.toLowerCase());
    return match ? join(projectsDir, match) : null;
  } catch {
    return null;
  }
}

/** Spend in a project's Claude Code transcripts since the start of a budget period. */
export function projectSpend(projectPath: string, period: BudgetPeriod, deps: GuardDeps = {}): number {
  const index = deps.index ?? new SpendIndex();
  const dir = projectTranscriptDir(projectPath, deps.projectsDir);
  const files = dir ? listJsonl(dir).map((f) => index.update(f)) : [];
  const spent = index.sum(files, periodStartDay(period, deps.now));
  if (!deps.index) index.save();
  return spent;
}

function status(
  scope: LimitScope,
  label: string,
  limit: number,
  spent: number,
  raise: string,
  source: CostSource = TABLE_SOURCE,
): LimitStatus {
  const percent = limit > 0 ? (spent / limit) * 100 : 0;
  return { scope, label, limit, spent, percent, over: spent >= limit, raise, source };
}

/**
 * This session's spend: the larger of Claude Code's own figure and kerf's
 * price-table figure (sub-agent transcripts included on kerf's side, as they
 * are in Claude Code's total). The larger one is used so a limit can only
 * fire earlier, never later: the native figure lags by up to one reply
 * (the status line updates after each message), and the price table may be
 * stale or miss organisation-specific rates.
 */
export function sessionSpend(
  ctx: GuardContext,
  index: SpendIndex,
  nativeDir?: string,
): { spent: number; source: CostSource; nativeUsd?: number; tableUsd: number } {
  const tableUsd = ctx.transcriptPath ? index.sum(sessionFiles(ctx.transcriptPath).map((f) => index.update(f))) : 0;
  const native = ctx.native !== undefined ? ctx.native : readNativeCost(ctx.sessionId, ctx.transcriptPath, nativeDir);
  if (native && native.usd >= tableUsd) return { spent: native.usd, source: NATIVE_SOURCE, nativeUsd: native.usd, tableUsd };
  return { spent: tableUsd, source: TABLE_SOURCE, nativeUsd: native?.usd, tableUsd };
}

export interface GuardDeps {
  index?: SpendIndex;
  dbPath?: string;
  configPath?: string;
  projectsDir?: string;
  now?: dayjs.Dayjs;
  /** Run state file (defaults to the KERF_GUARD_RUN environment variable). */
  runPath?: string;
  overridePath?: string;
  /** Where the status line saves Claude Code's own cost (default ~/.kerf/native). */
  nativeDir?: string;
  /** Cross-check state file (default ~/.kerf/cross-check.json). */
  crossCheckPath?: string;
  /** Sessions with no transcript (default ~/.kerf/no-transcript.json). */
  noTranscriptPath?: string;
  /** Repo rules file to use (tests); default: the nearest .kerf.json. null: none. */
  rulesPath?: string | null;
}

/**
 * Spend of sessions that have no transcript, counted by Claude Code's own
 * figure (src/guard/nativeCost.ts nativeOnlySessions: only while no
 * transcript exists, so never on top of transcript spend). A session counts
 * on the local day of its last update. `project` matches the session's
 * transcript folder or its project path.
 */
export function nativeOnlySpend(
  filter: { sinceDay: string; transcriptDir?: string | null; projectPath?: string },
  nativeDir?: string,
): number {
  const sinceMs = dayjs(filter.sinceDay).startOf("day").valueOf();
  let usd = 0;
  for (const n of nativeOnlySessions(nativeDir, sinceMs)) {
    if (dayjs(n.at).format("YYYY-MM-DD") < filter.sinceDay) continue;
    if (filter.transcriptDir !== undefined || filter.projectPath !== undefined) {
      const inDir = filter.transcriptDir ? samePath(dirname(n.transcriptPath), filter.transcriptDir) : false;
      const inProject = filter.projectPath && n.projectPath ? samePath(n.projectPath, filter.projectPath) : false;
      if (!inDir && !inProject) continue;
    }
    usd += n.usd;
  }
  return usd;
}

/**
 * Evaluate every configured limit for this context. Reads transcripts
 * incrementally through the spend index and never writes to the database.
 */
export function evaluateGuard(ctx: GuardContext, deps: GuardDeps = {}): GuardResult {
  const index = deps.index ?? new SpendIndex();
  const now = deps.now ?? dayjs();
  const projectsDir = deps.projectsDir ?? CLAUDE_PROJECTS;
  const config = loadGuardConfig(deps.configPath);
  const limits: LimitStatus[] = [];

  const budget = readProjectBudget(ctx.projectPath, deps.dbPath);
  if (budget) {
    const dir = ctx.transcriptPath ? dirname(ctx.transcriptPath) : projectTranscriptDir(ctx.projectPath, projectsDir);
    const files = dir ? listJsonl(dir).map((f) => index.update(f)) : [];
    const since = periodStartDay(budget.period, now);
    const extra = nativeOnlySpend({ sinceDay: since, transcriptDir: dir, projectPath: ctx.projectPath }, deps.nativeDir);
    const spent = index.sum(files, since) + extra;
    limits.push(
      status(
        "project",
        `${budget.period} project budget`,
        budget.amount,
        spent,
        `kerf guard limits --project <usd> --period ${budget.period}`,
        extra > 0 ? MIXED_SOURCE : TABLE_SOURCE,
      ),
    );
  }

  const repo = repoContext(ctx, index, deps, config);
  const active = repo && !repo.ignored && !repo.rules.invalid ? repo.rules : null;

  const repoSession = active?.sessionUsd;
  const personalSession = config.sessionMaxUsd;
  if (personalSession !== undefined || repoSession !== undefined) {
    const fromRepo = repoSession !== undefined && (personalSession === undefined || repoSession < personalSession);
    const limit = fromRepo ? repoSession! : personalSession!;
    const raise = fromRepo ? repoRaise() : "kerf guard limits --session <usd>";
    const repoFields = fromRepo
      ? { origin: "repo rules" as const, rulesFile: repo!.path, rule: "limits.sessionUsd", personalLimit: personalSession }
      : {};
    // No transcript means no session is open. The cap still applies to the next
    // one, so status and guard status list it. The hook measures it once a
    // session starts, because it always passes a transcript.
    if (ctx.transcriptPath) {
      const s = sessionSpend(ctx, index, deps.nativeDir);
      limits.push({
        ...status("session", "session limit", limit, s.spent, raise, s.source),
        nativeUsd: s.nativeUsd,
        tableUsd: s.tableUsd,
        ...repoFields,
      });
    } else {
      limits.push({ ...status("session", "session limit", limit, 0, raise), standing: true, ...repoFields });
    }
  }

  // Repo rules: a daily limit for this repository, and caps per branch.
  if (active) {
    const dir = ctx.transcriptPath ? dirname(ctx.transcriptPath) : projectTranscriptDir(ctx.projectPath, projectsDir);
    const files = dir ? listJsonl(dir).map((f) => index.update(f)) : [];
    if (active.dailyUsd !== undefined) {
      const today = now.format("YYYY-MM-DD");
      const extra = nativeOnlySpend({ sinceDay: today, transcriptDir: dir, projectPath: ctx.projectPath }, deps.nativeDir);
      limits.push({
        ...status("repo-daily", "daily limit for this repository", active.dailyUsd, index.sum(files, today) + extra, repoRaise(), extra > 0 ? MIXED_SOURCE : TABLE_SOURCE),
        origin: "repo rules",
        rulesFile: repo!.path,
        rule: "limits.dailyUsd",
      });
    }
    if (repo!.branch) {
      for (const b of branchRulesFor(active, repo!.branch)) {
        const since = b.period === "total" ? undefined : periodStartDay(b.period, now);
        const label = `${b.period === "total" ? "" : `${b.period} `}branch limit for ${repo!.branch}`;
        limits.push({
          ...status("branch", label, b.maxUsd, index.branchSum(files, repo!.branch, since), repoRaise()),
          origin: "repo rules",
          rulesFile: repo!.path,
          rule: describeBranchRule(b),
        });
      }
    }
  }

  if (config.globalDailyMaxUsd !== undefined) {
    const today = now.startOf("day");
    const files = listJsonl(projectsDir, today.valueOf()).map((f) => index.update(f));
    const extra = nativeOnlySpend({ sinceDay: today.format("YYYY-MM-DD") }, deps.nativeDir);
    const spent = index.sum(files, today.format("YYYY-MM-DD")) + extra;
    limits.push(
      status("global-daily", "daily cap (all projects)", config.globalDailyMaxUsd, spent, "kerf guard limits --daily <usd>", extra > 0 ? MIXED_SOURCE : TABLE_SOURCE),
    );
  }

  const runPath = deps.runPath ?? process.env[RUN_ENV];
  const run = runPath ? loadRun(runPath) : null;
  if (run) {
    const spent = runSpend(run, { index, projectsDir });
    limits.push(status("run", "run limit", run.maxUsd, spent, "kerf guard --max <higher usd> -- <command>"));
  }

  index.save();
  const worst = limits.reduce<LimitStatus | null>((w, l) => (!w || l.percent > w.percent ? l : w), null);
  return {
    limits,
    worst,
    warnAtPercent: config.warnAtPercent ?? DEFAULT_WARN_PERCENT,
    config,
    override: activeOverride(ctx.sessionId, deps.overridePath),
    repo,
  };
}

function repoRaise(): string {
  return `edit ${RULES_FILE} in the repository, or ignore it on this machine: kerf guard limits --ignore-repo-rules`;
}

/**
 * Find and read the repo rules file for this project (src/guard/repoRules.ts),
 * the current branch, and the model rule for the session's current model.
 */
function repoContext(ctx: GuardContext, index: SpendIndex, deps: GuardDeps, config: GuardConfig): RepoContext | null {
  const path = deps.rulesPath !== undefined ? deps.rulesPath : findRulesFile(ctx.projectPath);
  if (!path) return null;
  const rules = readRules(path);
  if (!rules) return null;
  const branch = currentBranch(ctx.projectPath);
  const ignored = ignoredEntry(config.ignoreRepoRules, path);
  let modelRule: RepoContext["modelRule"] = null;
  if (!ignored && !rules.invalid && rules.models.length > 0) {
    const native = ctx.native !== undefined ? ctx.native : readNativeCost(ctx.sessionId, ctx.transcriptPath, deps.nativeDir);
    const model = native?.model ?? (ctx.transcriptPath ? index.update(ctx.transcriptPath).lastModel : undefined);
    const rule = model ? modelRuleFor(rules, model, branch) : null;
    if (model && rule) modelRule = { model, rule };
  }
  return { path, rules, ignored, branch, modelRule };
}

/** Where a limit comes from, for one-line displays: "", " · .kerf.json" or " · .kerf.json (stricter than your $20.00)". */
export function limitOriginNote(l: LimitStatus): string {
  if (l.origin !== "repo rules") return "";
  return ` · ${RULES_FILE}${l.personalLimit !== undefined ? ` (stricter than your ${formatUsd(l.personalLimit)})` : ""}`;
}

export function formatUsd(n: number): string {
  return `$${n.toFixed(2)}`;
}

/** One-line description of a limit, e.g. "$5.20 of $5.00 session limit (104%, native)". */
export function describeLimit(l: LimitStatus): string {
  return `${formatUsd(l.spent)} of ${formatUsd(l.limit)} ${l.label} (${l.percent.toFixed(0)}%, ${l.source})`;
}
