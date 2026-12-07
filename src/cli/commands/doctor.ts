import { Command } from "commander";
import chalk from "chalk";
import { existsSync, readFileSync, readdirSync, accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import dayjs from "dayjs";
import { initDatabase } from "../../db/schema.js";
import { runMigrations } from "../../db/migrations.js";
import {
  KERF_DB_PATH,
  CLAUDE_PROJECTS_DIR,
  CLAUDE_SETTINGS_GLOBAL,
} from "../../core/config.js";
import { getAdapters } from "../../adapters/registry.js";
import { getPricingInfo, isKnownModel, readPricingCache } from "../../pricing/registry.js";
import { autoRefreshDisabledReason, readRefreshState, type RefreshState } from "../../pricing/autoRefresh.js";
import {
  CLAUDE_DIR,
  KERF_CONFIG_FILE,
  KERF_CROSS_CHECK,
  KERF_NO_TRANSCRIPT,
  KERF_PRICING_CACHE,
  KERF_PRICING_STATE,
} from "../../core/paths.js";
import { recentMissingTranscripts, type MissingTranscript } from "../../guard/transcriptWatch.js";
import { findRulesFile, ignoredEntry, readRules, summarizeRules, type IgnoredRules, type RepoRules } from "../../guard/repoRules.js";
import { configuredLimitLabels, loadGuardConfig } from "../../guard/limits.js";
import type { PricingCacheFile } from "../../types/pricing.js";
import {
  WARN_AGAIN_MS,
  readCrossCheckSettings,
  readCrossCheckState,
  type CrossCheckSettings,
  type CrossCheckState,
} from "../../guard/crossCheck.js";
import { INSTALL_POINTER, isKerfHookCommand } from "../../hooks/installer.js";

type Status = "ok" | "fail" | "warn";

interface Check {
  name: string;
  status: Status;
  message: string;
  fix?: string;
}

const KERF_DIR = join(homedir(), ".kerf");
const LATEST_MIGRATION = 6;

function jsonlExists(dir: string): boolean {
  if (!existsSync(dir)) return false;
  try {
    const stack = [dir];
    let depth = 0;
    while (stack.length && depth < 200) {
      const cur = stack.pop()!;
      const entries = readdirSync(cur, { withFileTypes: true });
      for (const e of entries) {
        const p = join(cur, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (e.isFile() && e.name.endsWith(".jsonl")) return true;
      }
      depth++;
    }
  } catch {
    return false;
  }
  return false;
}

function runChecks(): Check[] {
  const checks: Check[] = [];

  // 1. Claude Code installed
  if (existsSync(CLAUDE_DIR)) {
    checks.push({ name: "Claude Code installed", status: "ok", message: CLAUDE_DIR });
  } else {
    checks.push({
      name: "Claude Code installed",
      status: "fail",
      message: `${CLAUDE_DIR} not found`,
      fix: "Install Claude Code: https://code.claude.com/docs/en/setup",
    });
  }

  // 1b. Detect additional supported tools (informational — Claude Code is the baseline)
  for (const adapter of getAdapters()) {
    if (adapter.id === "claude-code") continue;
    checks.push({
      name: `${adapter.displayName} detected`,
      status: "ok",
      message: `kerf will ingest ${adapter.displayName} sessions on 'kerf sync'`,
    });
  }

  // 2. Projects dir with JSONL files
  if (existsSync(CLAUDE_PROJECTS_DIR) && jsonlExists(CLAUDE_PROJECTS_DIR)) {
    checks.push({
      name: "Claude projects directory has session logs",
      status: "ok",
      message: CLAUDE_PROJECTS_DIR,
    });
  } else {
    checks.push({
      name: "Claude projects directory has session logs",
      status: "fail",
      message: `No JSONL files in ${CLAUDE_PROJECTS_DIR}`,
      fix: "Run a Claude Code session, then re-run kerf doctor",
    });
  }

  // 3. kerf.db exists and writable
  if (existsSync(KERF_DB_PATH)) {
    try {
      accessSync(KERF_DB_PATH, constants.W_OK);
      checks.push({
        name: "kerf database exists and is writable",
        status: "ok",
        message: KERF_DB_PATH,
      });
    } catch {
      checks.push({
        name: "kerf database exists and is writable",
        status: "fail",
        message: `${KERF_DB_PATH} not writable`,
        fix: `chmod u+w ${KERF_DB_PATH}`,
      });
    }
  } else {
    checks.push({
      name: "kerf database exists and is writable",
      status: "fail",
      message: `${KERF_DB_PATH} not found`,
      fix: "kerf init",
    });
  }

  // 4. Schema at latest migration version
  let db: ReturnType<typeof initDatabase> | null = null;
  try {
    db = initDatabase();
    runMigrations(db);
    const row = db
      .prepare("SELECT MAX(version) as v FROM schema_migrations")
      .get() as { v: number | null };
    const v = row.v ?? 0;
    if (v >= LATEST_MIGRATION) {
      checks.push({
        name: "Database schema up to date",
        status: "ok",
        message: `migration v${v}`,
      });
    } else {
      checks.push({
        name: "Database schema up to date",
        status: "fail",
        message: `at v${v}, expected v${LATEST_MIGRATION}`,
        fix: "kerf sync",
      });
    }
  } catch (err) {
    checks.push({
      name: "Database schema up to date",
      status: "fail",
      message: `Failed to query schema: ${(err as Error).message}`,
      fix: "kerf init",
    });
  }

  // 4b. Every model seen in the database has a price
  if (db) {
    try {
      const rows = db
        .prepare("SELECT model, COUNT(*) as n FROM messages GROUP BY model")
        .all() as Array<{ model: string; n: number }>;
      const unknown = rows.filter((r) => !isKnownModel(r.model));
      if (unknown.length === 0) {
        checks.push({ name: "All models priced", status: "ok", message: `${rows.length} model(s) seen` });
      } else {
        checks.push({
          name: "All models priced",
          status: "warn",
          message: `no price for: ${unknown.map((u) => `${u.model} (${u.n} msgs)`).join(", ")}; counted as $0`,
          fix: "kerf pricing update --all && kerf pricing reprice",
        });
      }
    } catch {
      // messages table missing: reported by the schema check above
    }
  }

  // 4c. Where prices come from and whether auto-refresh works
  checks.push(
    pricesCheck({
      info: getPricingInfo(),
      cache: readPricingCache(KERF_PRICING_CACHE),
      state: readRefreshState(KERF_PRICING_STATE),
      disabled: autoRefreshDisabledReason(process.env, KERF_CONFIG_FILE),
    }),
  );

  // 4d. Last comparison of Claude Code's own cost with kerf's price table
  checks.push(crossCheckCheck(readCrossCheckState(KERF_CROSS_CHECK), readCrossCheckSettings(KERF_CONFIG_FILE)));

  // 4e. Sessions that save no transcript, and environment that causes it
  checks.push(transcriptsCheck(recentMissingTranscripts(KERF_NO_TRANSCRIPT, Date.now() - 7 * 86_400_000), process.env, CLAUDE_DIR));

  // 4f. The repository's .kerf.json, if any
  {
    const path = findRulesFile(process.cwd());
    const rules = path ? readRules(path) : null;
    checks.push(repoRulesCheck(path, rules, path ? ignoredEntry(loadGuardConfig().ignoreRepoRules, path) : null));
  }

  // 5. Hooks installed in Claude settings (global or this project), and runnable
  {
    const files = [CLAUDE_SETTINGS_GLOBAL, join(process.cwd(), ".claude", "settings.json")].filter((f) => existsSync(f));
    const commands: string[] = [];
    let pluginEnabled = false;
    for (const f of files) {
      try {
        const parsed = JSON.parse(readFileSync(f, "utf-8")) as {
          hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;
          enabledPlugins?: Record<string, boolean>;
        };
        for (const groups of Object.values(parsed.hooks ?? {})) {
          for (const g of groups ?? []) for (const h of g.hooks ?? []) if (isKerfHookCommand(h.command)) commands.push(h.command!);
        }
        for (const [id, on] of Object.entries(parsed.enabledPlugins ?? {})) if (on && id.startsWith("kerf@")) pluginEnabled = true;
      } catch (err) {
        checks.push({
          name: "kerf hooks registered in Claude settings",
          status: "warn",
          message: `Could not parse ${f}: ${(err as Error).message}`,
          fix: `Repair ${f}`,
        });
      }
    }
    const legacy = commands.filter((c) => c.includes(".kerf/hooks/") || c.includes(".sh"));
    const missing = commands
      .map((c) => /node "([^"]+)"/.exec(c)?.[1])
      .filter((path): path is string => Boolean(path) && !existsSync(path!));
    if (pluginEnabled) {
      const pointerOk = existsSync(INSTALL_POINTER);
      checks.push(
        commands.length > 0
          ? {
              name: "kerf hooks registered in Claude settings",
              status: "warn",
              message: "the kerf plugin is enabled and settings.json also has kerf hooks, so every hook runs twice",
              fix: "kerf init --plugin (removes the settings.json hooks)",
            }
          : pointerOk
            ? { name: "kerf hooks registered in Claude settings", status: "ok", message: "provided by the kerf plugin" }
            : {
                name: "kerf hooks registered in Claude settings",
                status: "fail",
                message: "the kerf plugin is enabled but cannot find kerf-cli (no ~/.kerf/install.json), so no limits are enforced",
                fix: "npm install -g kerf-cli && kerf init --plugin",
              },
      );
    } else if (commands.length === 0) {
      checks.push({ name: "kerf hooks registered in Claude settings", status: "warn", message: "no kerf hooks found", fix: "kerf init" });
    } else if (legacy.length > 0) {
      checks.push({
        name: "kerf hooks registered in Claude settings",
        status: "warn",
        message: "old bash hooks found (slow, need python3/bc, do not run on Windows)",
        fix: "kerf init (replaces them with the Node hook)",
      });
    } else if (missing.length > 0) {
      checks.push({
        name: "kerf hooks registered in Claude settings",
        status: "fail",
        message: `hook script missing: ${missing[0]} (hooks are allowed through, so limits are not enforced)`,
        fix: "npm install -g kerf-cli && kerf init",
      });
    } else {
      checks.push({ name: "kerf hooks registered in Claude settings", status: "ok", message: `${commands.length} hook(s)` });
    }
  }

  // 7. Last sync ran recently
  if (db) {
    try {
      const row = db
        .prepare("SELECT MAX(last_ingested_at) as last FROM ingest_state")
        .get() as { last: string | null };
      if (row.last) {
        const last = dayjs(row.last);
        const hoursAgo = dayjs().diff(last, "hour", true);
        if (hoursAgo > 24) {
          checks.push({
            name: "Recent sync",
            status: "warn",
            message: `last sync ${hoursAgo.toFixed(1)}h ago`,
            fix: "kerf sync",
          });
        } else {
          checks.push({
            name: "Recent sync",
            status: "ok",
            message: `last sync ${hoursAgo.toFixed(1)}h ago`,
          });
        }
      } else {
        checks.push({
          name: "Recent sync",
          status: "warn",
          message: "never synced",
          fix: "kerf sync",
        });
      }
    } catch {
      checks.push({
        name: "Recent sync",
        status: "warn",
        message: "could not query ingest_state",
        fix: "kerf sync",
      });
    }
  }

  // 8. ANTHROPIC_API_KEY in env
  if (process.env.ANTHROPIC_API_KEY) {
    checks.push({
      name: "ANTHROPIC_API_KEY privacy",
      status: "warn",
      message: "ANTHROPIC_API_KEY is set in your environment",
      fix: "Unset if you don't need it: unset ANTHROPIC_API_KEY",
    });
  } else {
    checks.push({
      name: "ANTHROPIC_API_KEY privacy",
      status: "ok",
      message: "not exposed in env",
    });
  }

  // 9. Any session in last 24h > $50
  if (db) {
    try {
      const row = db
        .prepare(
          `SELECT session_id, total_cost_usd FROM sessions_meta
           WHERE last_message_at >= datetime('now', '-1 day')
           ORDER BY total_cost_usd DESC LIMIT 1`,
        )
        .get() as { session_id: string; total_cost_usd: number } | undefined;
      if (row && row.total_cost_usd > 50) {
        checks.push({
          name: "Billing surprise check",
          status: "warn",
          message: `Session ${row.session_id.slice(0, 8)} cost $${row.total_cost_usd.toFixed(2)} in last 24h`,
          fix: expensiveSessionFix(row.session_id),
        });
      } else {
        checks.push({
          name: "Billing surprise check",
          status: "ok",
          message: "no >$50 sessions in last 24h",
        });
      }
    } catch {
      // ignore
    }
  }

  // 10. Budgets configured: any limit counts (session, daily, project, repo rules).
  if (db) {
    const labels = configuredLimitLabels(process.cwd());
    const none: Check = {
      name: "Budgets configured",
      status: "warn",
      message: "no limits set",
      fix: "kerf guard limits --session <usd>, --daily <usd>, or --project <usd>",
    };
    try {
      db.prepare("SELECT COUNT(*) as c FROM budgets").get();
      checks.push(labels.length === 0 ? none : { name: "Budgets configured", status: "ok", message: labels.join(", ") });
    } catch {
      checks.push(
        labels.length > 0
          ? { name: "Budgets configured", status: "ok", message: labels.join(", ") }
          : { name: "Budgets configured", status: "warn", message: "budgets table not found", fix: "kerf init" },
      );
    }
  }

  // db file size sanity touchpoint (avoid unused-import warning)
  if (existsSync(KERF_DB_PATH)) {
    try {
      statSync(KERF_DB_PATH);
    } catch {
      // ignore
    }
  }

  if (db) db.close();
  return checks;
}

/** The "Prices" doctor check: price dates, source, auto-refresh state. */
export function pricesCheck(input: {
  info: ReturnType<typeof getPricingInfo>;
  cache: PricingCacheFile | null;
  state: RefreshState;
  disabled: string | null;
  now?: Date;
}): Check {
  const { info, cache, state, disabled } = input;
  const now = input.now ?? new Date();
  const parts = [`bundled prices as of ${info.bundledAsOf}`];
  if (info.cache) {
    parts.push(`downloaded ${dayjs(info.cache.fetchedAt).format("YYYY-MM-DD HH:mm")} from LiteLLM (${info.cache.models} models differ from the bundle)`);
  } else if (cache) {
    parts.push("downloaded prices are older than this kerf version, so the bundled prices apply");
  }
  if (info.overridePath) parts.push(`your overrides: ${info.overridePath}`);
  parts.push(disabled ? `auto-refresh off (${disabled})` : "auto-refresh on (once a day)");
  if (state.lastAttemptAt) {
    parts.push(`last refresh ${dayjs(state.lastAttemptAt).format("YYYY-MM-DD HH:mm")}: ${state.lastResult ?? "unknown"}${state.lastError ? ` (${state.lastError})` : ""}`);
  }
  const rejected = cache?.rejected ?? [];
  if (rejected.length > 0) parts.push(`kept old prices for ${rejected.map((r) => r.model).join(", ")} (changed by more than 5x)`);

  const lastSuccess = state.lastSuccessAt ? Date.parse(state.lastSuccessAt) : NaN;
  const staleDays = Number.isNaN(lastSuccess) ? Infinity : (now.getTime() - lastSuccess) / 86_400_000;
  let status: Status = "ok";
  let fix: string | undefined;
  if (!disabled && state.lastResult === "failed" && staleDays > 7) {
    status = "warn";
    fix = "Check your network or proxy (Node's fetch ignores HTTP_PROXY), then run kerf pricing update";
  } else if (rejected.length > 0) {
    status = "warn";
    fix = "kerf pricing update --dry-run, then set the price in ~/.kerf/pricing.json if the new one is right";
  }
  return { name: "Prices", status, message: parts.join("; "), fix };
}

/** The "Repo rules" doctor check (src/guard/repoRules.ts). */
export function repoRulesCheck(path: string | null, rules: RepoRules | null, ignored: IgnoredRules | null): Check {
  const name = "Repo rules";
  if (!path) return { name, status: "ok", message: "no .kerf.json in this repository" };
  if (ignored) {
    return { name, status: "ok", message: `${path} is ignored by you since ${ignored.since.slice(0, 10)}`, fix: "kerf guard limits --use-repo-rules" };
  }
  if (!rules) return { name, status: "warn", message: `${path} could not be read: no repo rules applied. Your own limits are unchanged.` };
  if (rules.invalid) {
    return { name, status: "warn", message: `${path} ${rules.problems.join("; ").replace(/^not/, "is not")}. Your own limits are unchanged.`, fix: "correct .kerf.json, or ignore it here: kerf guard limits --ignore-repo-rules" };
  }
  const summary = `${path}: version ${rules.version}, ${summarizeRules(rules)}`;
  if (rules.problems.length === 0) return { name, status: "ok", message: `${summary}; all valid` };
  return {
    name,
    status: "warn",
    message: `${path}: ${rules.problems.join("; ")}. Your own limits are unchanged.`,
    fix: "correct .kerf.json, or ignore it here: kerf guard limits --ignore-repo-rules",
  };
}

/** What to run for a session that cost more than $50 in the last day. */
export function expensiveSessionFix(sessionId: string): string {
  return `kerf status ${sessionId}`;
}

/** The "Transcripts" doctor check (src/guard/transcriptWatch.ts). */
export function transcriptsCheck(missing: MissingTranscript[], env: NodeJS.ProcessEnv, claudeDir: string): Check {
  const name = "Transcripts";
  const warnings: string[] = [];
  const fixes: string[] = [];
  const nested = env.CLAUDE_CODE_CHILD_SESSION === "1" && !env.CLAUDE_CODE_FORCE_SESSION_PERSISTENCE;
  if (missing.length > 0) {
    const list = missing
      .map((m) => {
        const cost = m.nativeUsd !== undefined ? ` $${m.nativeUsd.toFixed(2)} (native)` : "";
        return `${m.sessionId.slice(0, 8)} in ${m.projectPath ?? "unknown project"}${cost}`;
      })
      .join(", ");
    warnings.push(
      `${missing.length} session(s) in the last 7 days saved no transcript: ${list}. kerf counts them only by Claude Code's own figure, and only while kerf's status line runs`,
    );
    // The nested-shell fix below is the same advice, with the extra note about claude --resume.
    if (!nested) fixes.push("start Claude Code from a normal terminal, not one opened from inside a Claude Code session, or set CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1");
  }
  if (env.CLAUDE_CODE_SKIP_PROMPT_HISTORY === "1") {
    warnings.push("CLAUDE_CODE_SKIP_PROMPT_HISTORY=1 is set in this shell: Claude Code started here saves no transcripts");
    fixes.push("unset CLAUDE_CODE_SKIP_PROMPT_HISTORY");
  }
  if (nested) {
    warnings.push(
      "this shell was started from inside a Claude Code session (CLAUDE_CODE_CHILD_SESSION=1): an interactive claude started here saves no transcript (claude -p and kerf guard runs are fine)",
    );
    fixes.push("use a normal terminal, or set CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1 (the session then also appears in claude --resume)");
  }
  const info = [`reading transcripts from ${claudeDir}${env.CLAUDE_CONFIG_DIR ? " (CLAUDE_CONFIG_DIR)" : ""}`];
  if (env.CLAUDE_CODE_PROJECT_DIR_NAME) {
    info.push(`CLAUDE_CODE_PROJECT_DIR_NAME=${env.CLAUDE_CODE_PROJECT_DIR_NAME}: sessions started from this shell are stored under that project folder name`);
  }
  if (warnings.length === 0) return { name, status: "ok", message: info.join("; ") };
  return { name, status: "warn", message: [...warnings, ...info].join("; "), fix: fixes.join("; or ") };
}

/** The "Price cross-check" doctor check. */
export function crossCheckCheck(state: CrossCheckState, settings: CrossCheckSettings, now: Date = new Date()): Check {
  const name = "Price cross-check";
  const last = state.last;
  if (!last) {
    return {
      name,
      status: "ok",
      message: `no comparison yet: it runs in kerf's status line once a session has cost $${settings.minUsd.toFixed(2)} (Claude Code's own estimate vs kerf's price table; both are estimates)`,
      fix: "kerf statusline --install",
    };
  }
  const when = dayjs(last.at).format("YYYY-MM-DD HH:mm");
  const parts = [
    `last ${when}, ${last.model}: Claude Code $${last.nativeUsd.toFixed(2)} vs price table $${last.tableUsd.toFixed(2)} (${last.diffPercent.toFixed(1)}% apart, limit ${settings.percent}%)`,
  ];
  const recent = Object.values(state.mismatches ?? {}).filter((m) => now.getTime() - Date.parse(m.at) < WARN_AGAIN_MS);
  if (recent.length === 0) return { name, status: "ok", message: parts.join("; ") };
  parts.push(`differ by more than ${settings.percent}% this week for: ${recent.map((m) => `${m.model} (${m.diffPercent.toFixed(0)}%)`).join(", ")}; both figures are estimates`);
  return { name, status: "warn", message: parts.join("; "), fix: "kerf pricing update --dry-run (kerf's price may be stale), or check your organisation's modelPricing / fast mode" };
}

function symbolFor(s: Status): string {
  if (s === "ok") return chalk.green("[OK]");
  if (s === "fail") return chalk.red("[FAIL]");
  return chalk.yellow("[WARN]");
}

export function registerDoctorCommand(program: Command): void {
  program
    .command("doctor")
    .description("Diagnose kerf installation and Claude Code integration")
    .option("--json", "Machine-readable JSON output")
    .action((opts) => {
      const checks = runChecks();

      if (opts.json) {
        console.log(JSON.stringify({ checks }, null, 2));
        return;
      }

      console.log(chalk.bold.cyan("\n  kerf doctor\n"));
      for (const c of checks) {
        console.log(`  ${symbolFor(c.status)} ${chalk.bold(c.name)}`);
        console.log(`        ${chalk.dim(c.message)}`);
        if (c.fix && c.status !== "ok") {
          console.log(`        ${chalk.cyan("Fix:")} ${c.fix}`);
        }
      }

      const failed = checks.filter((c) => c.status === "fail").length;
      const warned = checks.filter((c) => c.status === "warn").length;
      const passed = checks.filter((c) => c.status === "ok").length;
      console.log();
      console.log(
        `  ${chalk.green(passed + " passed")}  ${chalk.yellow(warned + " warnings")}  ${chalk.red(
          failed + " failed",
        )}\n`,
      );
      if (failed > 0) process.exitCode = 1;
    });
}
