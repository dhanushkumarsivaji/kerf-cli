import { Command } from "commander";
import chalk from "chalk";
import { loadConfigFile, saveConfigFile } from "../../core/config.js";
import { BudgetManager } from "../../core/budgetManager.js";
import { formatCost } from "../../core/costCalculator.js";
import {
  describeLimit,
  evaluateGuard,
  formatUsd,
  limitOriginNote,
  projectSpend,
  type BudgetPeriod,
  type GuardConfig,
  type GuardResult,
} from "../../guard/limits.js";
import { DEFAULT_OVERRIDE_MINUTES, clearOverride, setOverride } from "../../guard/override.js";
import { EXIT_CANNOT_START, runGuarded } from "../../guard/runner.js";
import { RULES_FILE, findRulesFile, ignoredEntry, summarizeRules } from "../../guard/repoRules.js";

/** Exit code of `kerf guard status --check` (and the old `kerf budget check`) when a limit is reached. */
export const EXIT_OVER_LIMIT = 2;
const PERIODS: BudgetPeriod[] = ["daily", "weekly", "monthly"];

function parseUsd(value: string, flag: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} must be a positive dollar amount, for example ${flag} 5`);
  return n;
}

function parsePeriod(value: string): BudgetPeriod {
  if (!PERIODS.includes(value as BudgetPeriod)) throw new Error(`--period must be daily, weekly or monthly (got ${value})`);
  return value as BudgetPeriod;
}

// ---------------------------------------------------------------- shared with the `budget` aliases

/** Set the budget for one project folder. Returns a one-line confirmation. */
export function setProjectBudget(dir: string, amount: number, period: BudgetPeriod): string {
  const manager = new BudgetManager();
  try {
    manager.setBudget(dir, amount, period);
  } finally {
    manager.close();
  }
  return `Project budget set: ${formatCost(amount)}/${period} for ${dir}`;
}

export function removeProjectBudget(dir: string): boolean {
  const manager = new BudgetManager();
  try {
    return manager.removeBudget(dir);
  } finally {
    manager.close();
  }
}

/** Print every project budget. */
export function printProjectBudgets(): void {
  const manager = new BudgetManager();
  try {
    // Projects whose budget was removed stay in the table without one; list only real budgets.
    const projects = manager.listProjects().filter((p) => p.budget);
    if (projects.length === 0) {
      console.log("  No project budgets. Set one with: kerf guard limits --project <usd>");
      return;
    }
    console.log(chalk.bold.cyan("\n  kerf guard list: project budgets\n"));
    for (const p of projects) {
      const budgetStr = `${formatCost(p.budget ?? 0)}/${p.period}`;
      const spentStr = p.spent > 0 ? ` (spent: ${formatCost(p.spent)})` : "";
      console.log(`  ${chalk.bold(p.name)} — ${budgetStr}${spentStr}`);
      console.log(chalk.dim(`    ${p.path}`));
    }
    console.log();
  } finally {
    manager.close();
  }
}

/** The v3 `budget show --json` shape (kerf 3's Stop hook parses percentUsed and isOverBudget). */
export function projectBudgetStatus(dir: string): ReturnType<BudgetManager["checkBudget"]> {
  const manager = new BudgetManager();
  try {
    return manager.checkBudget(dir, { spent: (period) => projectSpend(dir, period) });
  } finally {
    manager.close();
  }
}

export function printLimitLines(result: GuardResult): void {
  for (const l of result.limits) {
    if (l.standing) {
      console.log(`  Per session: ${formatUsd(l.limit)} (applies to each Claude Code session)${limitOriginNote(l)}`);
      continue;
    }
    const line = `  ${l.over ? "OVER" : "ok  "}  ${describeLimit(l)}${limitOriginNote(l)}`;
    console.log(l.over ? chalk.red(line) : l.percent >= result.warnAtPercent ? chalk.yellow(line) : line);
  }
  for (const line of repoLines(result)) console.log(line);
}

/** Lines about the repo rules file and the `kerf guard allow` override, for guard status and status. */
export function repoLines(result: GuardResult): string[] {
  const out: string[] = [];
  const r = result.repo;
  if (r) {
    if (r.ignored) {
      out.push(chalk.yellow(`  Repo rules: ${r.path} IGNORED by you since ${r.ignored.since.slice(0, 10)}. Undo: kerf guard limits --use-repo-rules`));
    } else if (r.rules.invalid) {
      out.push(chalk.yellow(`  Repo rules: ${r.path} is not valid: no repo rules applied (details: kerf doctor)`));
    } else {
      const problems = r.rules.problems.length > 0 ? chalk.yellow(` (${r.rules.problems.length} problem(s): kerf doctor)`) : "";
      out.push(`  Repo rules: ${r.path} (version ${r.rules.version}): ${summarizeRules(r.rules)}${problems}`);
      if (r.modelRule) {
        out.push(`  Model rule on ${r.branch ?? "this branch (detached HEAD)"}: ${r.modelRule.model} → ${r.modelRule.rule.action} (model "${r.modelRule.rule.model}")`);
      }
    }
  }
  if (result.override) {
    out.push(
      chalk.yellow(
        `  Override active until ${new Date(result.override.until).toLocaleTimeString()}: limits${r && !r.ignored ? `, ${RULES_FILE} limits and model blocks` : ""} are lifted (run limits are not). End it: kerf guard allow --clear`,
      ),
    );
  }
  return out;
}

/**
 * `kerf guard status --check`: print the limits and return the exit code,
 * 0 under every limit (or none set), 2 at or over one. Prints nothing when no
 * measured limit is set, so kerf 3 hooks that call `kerf budget check` stay
 * silent. A session cap with no session open is configured but not measured
 * (`standing`), so it does not change this exit code or this silence.
 */
export function checkLimits(dir: string, opts: { json?: boolean } = {}): number {
  const result = evaluateGuard({ projectPath: dir });
  const measured = result.limits.filter((l) => !l.standing);
  const over = measured.filter((l) => l.over);
  if (opts.json) {
    console.log(JSON.stringify({ ...result, over: over.length > 0 }));
  } else if (measured.length > 0) {
    printLimitLines({ ...result, limits: measured });
    if (over.length > 0) console.log(chalk.dim(`  Raise a limit: ${over[0].raise}`));
  }
  return over.length > 0 ? EXIT_OVER_LIMIT : 0;
}

// ---------------------------------------------------------------- the command

export function registerGuardCommand(program: Command): void {
  program.enablePositionalOptions();

  const guard = program
    .command("guard")
    .description("All spend limits in one place: per run, session, day and project")
    .usage("--max <usd> -- <command...>   |   guard limits|list|status|allow")
    .option("--max <usd>", "Stop the command once this run has spent this many USD")
    .option("--no-native", "Do not pass --max-budget-usd to `claude -p`")
    .option("--poll <ms>", "How often to check spend, in milliseconds", "1000")
    .argument("[command...]", "Command to run (put it after --)")
    .passThroughOptions()
    .action(async (command: string[], opts: { max?: string; native: boolean; poll: string }) => {
      if (command.length === 0) {
        guard.help();
        return;
      }
      if (!opts.max) {
        console.error(chalk.red("kerf guard: --max <usd> is required, for example: kerf guard --max 5 -- claude -p \"fix the tests\""));
        process.exitCode = EXIT_CANNOT_START;
        return;
      }
      let maxUsd: number;
      try {
        maxUsd = parseUsd(opts.max, "--max");
      } catch (err) {
        console.error(chalk.red(`kerf guard: ${(err as Error).message}`));
        process.exitCode = EXIT_CANNOT_START;
        return;
      }
      const result = await runGuarded({ maxUsd, command, native: opts.native, pollMs: Number(opts.poll) || 1000 });
      process.exitCode = result.exitCode;
    });

  guard
    .command("limits")
    .description("Show or set limits: per session, daily across all projects, and per project")
    .option("--session <usd>", "Max USD per Claude Code session")
    .option("--daily <usd>", "Max USD per day across all projects")
    .option("--project <usd>", "Budget for this project folder (see --period and --dir)")
    .option("--period <period>", "Period of the project budget: daily, weekly or monthly", "weekly")
    .option("--dir <path>", "Project folder for --project and --clear project (default: current folder)")
    .option("--warn <percent>", "Warn at this percent of a limit (default 80)")
    .option("--clear <which>", "Remove a limit: session, daily, project or all")
    .option("--soft-landing <on|off>", "At the warning level, ask Claude to wrap up (off by default)")
    .option("--runaway <off|warn|block>", "Detect runaway sessions: cost spikes, repeated tool calls, cache collapse (off by default)")
    .option("--ignore-repo-rules", "Ignore this repository's .kerf.json on this machine (only you; undo with --use-repo-rules)")
    .option("--use-repo-rules", "Apply this repository's .kerf.json again")
    .option("--json", "Machine-readable JSON output")
    .action(
      (opts: {
        session?: string;
        daily?: string;
        project?: string;
        period: string;
        dir?: string;
        warn?: string;
        clear?: string;
        softLanding?: string;
        runaway?: string;
        ignoreRepoRules?: boolean;
        useRepoRules?: boolean;
        json?: boolean;
      }) => {
        const dir = opts.dir ?? process.cwd();
        const file = loadConfigFile();
        const g: GuardConfig = { ...(file.guard ?? {}) };
        let projectMessage: string | null = null;
        try {
          if (opts.clear && !["session", "daily", "project", "all"].includes(opts.clear)) {
            throw new Error("--clear must be session, daily, project or all");
          }
          if (opts.session) g.sessionMaxUsd = parseUsd(opts.session, "--session");
          if (opts.daily) g.globalDailyMaxUsd = parseUsd(opts.daily, "--daily");
          if (opts.project) projectMessage = setProjectBudget(dir, parseUsd(opts.project, "--project"), parsePeriod(opts.period));
          if (opts.warn) {
            const w = Number(opts.warn);
            if (!Number.isFinite(w) || w <= 0 || w > 100) throw new Error("--warn must be a percent between 1 and 100");
            g.warnAtPercent = w;
          }
          if (opts.softLanding) {
            if (opts.softLanding !== "on" && opts.softLanding !== "off") throw new Error("--soft-landing must be on or off");
            g.softLanding = opts.softLanding === "on";
          }
          if (opts.runaway) {
            if (!["off", "warn", "block"].includes(opts.runaway)) throw new Error("--runaway must be off, warn or block");
            g.runaway = opts.runaway === "off" ? { enabled: false } : { enabled: true, action: opts.runaway as "warn" | "block" };
          }
        } catch (err) {
          console.error(chalk.red(`kerf guard limits: ${(err as Error).message}`));
          process.exitCode = 1;
          return;
        }
        let rulesMessage: string | null = null;
        if (opts.ignoreRepoRules || opts.useRepoRules) {
          const rulesPath = findRulesFile(dir);
          if (!rulesPath) {
            console.error(chalk.red(`kerf guard limits: no ${RULES_FILE} found in ${dir} or the folders above it (up to the git root).`));
            process.exitCode = 1;
            return;
          }
          const others = (g.ignoreRepoRules ?? []).filter((e) => e !== ignoredEntry(g.ignoreRepoRules, rulesPath));
          if (opts.ignoreRepoRules) {
            g.ignoreRepoRules = [...others, { path: rulesPath, since: new Date().toISOString() }];
            rulesMessage = `Ignoring ${rulesPath} on this machine. Undo: kerf guard limits --use-repo-rules`;
          } else {
            g.ignoreRepoRules = others;
            rulesMessage = `Applying ${rulesPath} again.`;
          }
        }
        if (opts.clear === "session" || opts.clear === "all") delete g.sessionMaxUsd;
        if (opts.clear === "daily" || opts.clear === "all") delete g.globalDailyMaxUsd;
        const projectCleared = opts.clear === "project" || opts.clear === "all" ? removeProjectBudget(dir) : false;
        const changed = Boolean(
          opts.session || opts.daily || opts.warn || opts.softLanding || opts.runaway || opts.ignoreRepoRules || opts.useRepoRules || (opts.clear && opts.clear !== "project"),
        );
        if (changed) saveConfigFile({ ...file, guard: g });

        const project = projectBudgetStatus(dir);
        if (opts.json) {
          console.log(JSON.stringify({ ...g, project: project ? { dir, budget: project.budget, period: project.period } : null }, null, 2));
          return;
        }
        if (projectMessage) console.log(chalk.green(`  ${projectMessage}`));
        if (projectCleared) console.log(chalk.green(`  Project budget removed for ${dir}`));
        if (rulesMessage) console.log(chalk.green(`  ${rulesMessage}`));
        console.log(chalk.bold.cyan("\n  kerf guard limits\n"));
        console.log(`  Per session:   ${g.sessionMaxUsd !== undefined ? formatUsd(g.sessionMaxUsd) : chalk.dim("not set")}`);
        console.log(`  Daily cap:     ${g.globalDailyMaxUsd !== undefined ? formatUsd(g.globalDailyMaxUsd) + " (all projects)" : chalk.dim("not set")}`);
        console.log(`  This project:  ${project ? `${formatUsd(project.budget)}/${project.period}` : chalk.dim("not set")}`);
        console.log(`  Warn at:       ${g.warnAtPercent ?? 80}%`);
        console.log(`  Soft landing:  ${g.softLanding ? "on" : "off"}`);
        console.log(`  Runaway check: ${g.runaway?.enabled ? (g.runaway.action ?? "warn") : "off"}`);
        console.log(chalk.dim("\n  Per run: kerf guard --max <usd> -- <command>. All project budgets: kerf guard list."));
        console.log(chalk.dim("  Limits block tool calls through the PreToolUse hook: kerf init\n"));
      },
    );

  guard
    .command("list")
    .description("List every project budget")
    .action(() => printProjectBudgets());

  guard
    .command("allow")
    .description(`Let tool calls through for a while even though a limit is reached (default ${DEFAULT_OVERRIDE_MINUTES} min)`)
    .option("--minutes <n>", "How long the override lasts", String(DEFAULT_OVERRIDE_MINUTES))
    .option("--session <id>", "Only for this Claude Code session id")
    .option("--clear", "End the override now")
    .action((opts: { minutes: string; session?: string; clear?: boolean }) => {
      if (opts.clear) {
        clearOverride();
        console.log("  Override cleared; limits apply again.");
        return;
      }
      const minutes = Number(opts.minutes);
      if (!Number.isFinite(minutes) || minutes <= 0) {
        console.error(chalk.red("kerf guard allow: --minutes must be a positive number"));
        process.exitCode = 1;
        return;
      }
      const o = setOverride(minutes, opts.session);
      console.log(
        `  Limits are lifted until ${new Date(o.until).toLocaleTimeString()}${opts.session ? ` for session ${opts.session}` : ""}. ` +
          "Run limits set with kerf guard --max still apply. End early with: kerf guard allow --clear",
      );
    });

  guard
    .command("status")
    .description("Show every limit that applies here and how much of it is used")
    .option("--dir <path>", "Project folder (default: current folder)")
    .option("--check", `Exit ${EXIT_OVER_LIMIT} when a limit is reached (for scripts); silent when no limit is set`)
    .option("--json", "Machine-readable JSON output")
    .action((opts: { dir?: string; check?: boolean; json?: boolean }) => {
      const dir = opts.dir ?? process.cwd();
      if (opts.check) {
        process.exitCode = checkLimits(dir, { json: opts.json });
        return;
      }
      const result = evaluateGuard({ projectPath: dir });
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (result.limits.length === 0) {
        console.log("  No limits apply here. Set one with kerf guard limits --session <usd>, --daily <usd> or --project <usd>.");
        for (const line of repoLines(result)) console.log(line);
        return;
      }
      printLimitLines(result);
    });
}
