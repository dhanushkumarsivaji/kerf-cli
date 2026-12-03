import { Command } from "commander";
import chalk from "chalk";
import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { initDatabase } from "../../db/schema.js";
import { runMigrations } from "../../db/migrations.js";
import { installHooks, installStatusline, removeHooks, writeInstallPointer } from "../../hooks/installer.js";
import { loadConfigFile, saveConfigFile } from "../../core/config.js";
import type { BudgetPeriod } from "../../guard/limits.js";
import { setProjectBudget } from "./guard.js";

/** Validate the limit flags before anything is written. Throws an actionable message. */
export function parseInitLimits(opts: { session?: string; daily?: string; project?: string; period?: string }): {
  session?: number;
  daily?: number;
  project?: number;
  period: BudgetPeriod;
} {
  const usd = (v: string | undefined, flag: string): number | undefined => {
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} must be a positive dollar amount, for example ${flag} 5`);
    return n;
  };
  const period = (opts.period ?? "weekly") as BudgetPeriod;
  if (!["daily", "weekly", "monthly"].includes(period)) throw new Error("--period must be daily, weekly or monthly");
  return { session: usd(opts.session, "--session"), daily: usd(opts.daily, "--daily"), project: usd(opts.project, "--project"), period };
}

declare const __KERF_VERSION__: string;

export function registerInitCommand(program: Command): void {
  program
    .command("init")
    .description("Set up hooks, the status line and limits")
    .option("--global", "Install hooks globally")
    .option("--hooks-only", "Only install hooks")
    .option("--no-hooks", "Skip hook installation")
    .option("--force", "Skip confirmation prompts")
    .option("--enforce-budgets", "Install PreToolUse hook that BLOCKS Claude Code when over budget")
    .option("--remove", "Remove kerf hooks from Claude Code settings (keeps your data)")
    .option("--plugin", "Prepare for the kerf Claude Code plugin (database + install pointer, no settings.json hooks)")
    .option("--session <usd>", "Set a per-session limit")
    .option("--daily <usd>", "Set a daily cap across all projects")
    .option("--project <usd>", "Set a budget for this project folder")
    .option("--period <period>", "Period of the project budget: daily, weekly or monthly", "weekly")
    .option("--no-statusline", "Do not set up the status line")
    .option("--replace-statusline", "Replace an existing status line that is not kerf's")
    .action(async (opts) => {
      if (opts.remove) {
        try {
          const result = removeHooks({ global: opts.global });
          if (result.removed.length === 0) console.log(chalk.dim(`  No kerf hooks found in ${result.settingsPath}`));
          else console.log(chalk.green(`  Removed kerf hooks (${result.removed.join(", ")}) from ${result.settingsPath}`));
          console.log(chalk.dim("  Your data in ~/.kerf/ was not touched."));
        } catch (err) {
          console.error(chalk.red(`  ${(err as Error).message}`));
          process.exitCode = 1;
        }
        return;
      }
      let limits: ReturnType<typeof parseInitLimits>;
      try {
        limits = parseInitLimits(opts);
      } catch (err) {
        console.error(chalk.red(`  kerf init: ${(err as Error).message}`));
        process.exitCode = 1;
        return;
      }
      const settingLimits = limits.session !== undefined || limits.daily !== undefined || limits.project !== undefined;
      console.log(chalk.bold.cyan("\n  Welcome to kerf-cli!\n"));
      console.log("  Setting up cost intelligence for Claude Code...\n");

      // Create ~/.kerf/ directory
      const kerfDir = join(homedir(), ".kerf");
      if (!existsSync(kerfDir)) {
        mkdirSync(kerfDir, { recursive: true });
        console.log(chalk.green("  Created ~/.kerf/"));
      }

      if (!opts.hooksOnly) {
        try {
          const db = initDatabase();
          runMigrations(db);
          db.close();
          console.log(chalk.green("  Created ~/.kerf/kerf.db"));
        } catch (err) {
          console.log(chalk.red(`  Failed to create database: ${err}`));
        }
      }

      // Detect existing tools
      try {
        const { execSync } = await import("node:child_process");
        try {
          execSync("which rtk", { stdio: "ignore" });
          console.log(chalk.green("  Detected RTK (command compression) -- kerf will show combined savings!"));
        } catch {
          console.log(chalk.dim("  Tip: Install RTK for 60-90% bash compression (brew install rtk-ai/tap/rtk)"));
        }
        try {
          execSync("which ccusage", { stdio: "ignore" });
          console.log(chalk.green("  Detected ccusage -- will import historical data"));
        } catch { /* not installed */ }
      } catch { /* ignore */ }

      // Let the Claude Code plugin find this install.
      try {
        writeInstallPointer({ version: typeof __KERF_VERSION__ !== "undefined" ? __KERF_VERSION__ : "" });
      } catch (err) {
        console.log(chalk.yellow(`  Could not write ~/.kerf/install.json: ${(err as Error).message}`));
      }

      if (opts.plugin) {
        // The plugin brings its own hooks; settings.json hooks would run twice.
        for (const global of [false, true]) {
          try {
            const r = removeHooks({ global });
            if (r.removed.length > 0) console.log(chalk.dim(`  Removed kerf hooks from ${r.settingsPath} (the plugin provides them)`));
          } catch {
            // unreadable settings: doctor reports it
          }
        }
        console.log(chalk.green("  Ready for the kerf Claude Code plugin."));
        console.log("  Then, in a terminal:");
        console.log(chalk.cyan("    claude plugin marketplace add dhanushkumarsivaji/kerf-cli"));
        console.log(chalk.cyan("    claude plugin install kerf@kerf-cli"));
        console.log();
        return;
      }

      // Install hooks
      if (opts.hooks !== false) {
        console.log("\n  Installing Claude Code hooks:");
        console.log("    - Stop: shows a budget warning when you near or pass a limit");
        console.log("    - Notification: logs Claude Code notifications to ~/.kerf/session-log.jsonl");
        const enforce = Boolean(opts.enforceBudgets) || settingLimits;
        if (enforce) console.log("    - PreToolUse: blocks tool calls once a limit is reached");
        console.log(`\n  Hooks will be added to ${opts.global ? "~/.claude" : ".claude"}/settings.json`);

        try {
          const result = installHooks({ global: opts.global, force: opts.force, enforceBudgets: enforce });
          for (const hook of result.installed) {
            console.log(chalk.green(`  Installed ${hook} hook`));
          }
          for (const hook of result.removed) {
            console.log(chalk.dim(`  Removed ${hook} hook (not requested this time)`));
          }
          console.log(chalk.dim(`  Hooks run: node ${result.hookScriptPath}`));
          console.log(chalk.dim("  Safe to run again; undo with: kerf init --remove" + (opts.global ? " --global" : "")));
        } catch (err) {
          console.log(chalk.yellow(`\n  Skipped hook installation: ${err}`));
        }
      }

      // Status line: live spend vs limit, and Claude Code's own cost for the hooks.
      if (opts.statusline !== false) {
        try {
          const r = installStatusline({ global: Boolean(opts.global), force: Boolean(opts.replaceStatusline) });
          console.log(chalk.green(`  Status line set in ${r.settingsPath}`));
        } catch (err) {
          console.log(chalk.yellow(`  Status line not changed: ${(err as Error).message.split(". Re-run")[0]}.`));
          console.log(chalk.dim("  Keep yours, or run kerf init --replace-statusline to use kerf's."));
        }
      }

      // Limits
      if (settingLimits) {
        const file = loadConfigFile();
        const guard = { ...(file.guard ?? {}) };
        if (limits.session !== undefined) guard.sessionMaxUsd = limits.session;
        if (limits.daily !== undefined) guard.globalDailyMaxUsd = limits.daily;
        if (limits.session !== undefined || limits.daily !== undefined) saveConfigFile({ ...file, guard });
        if (limits.session !== undefined) console.log(chalk.green(`  Session limit: $${limits.session.toFixed(2)}`));
        if (limits.daily !== undefined) console.log(chalk.green(`  Daily cap (all projects): $${limits.daily.toFixed(2)}`));
        if (limits.project !== undefined) console.log(chalk.green(`  ${setProjectBudget(process.cwd(), limits.project, limits.period)}`));
      } else {
        console.log(chalk.dim("\n  No limits set yet. Add one with: kerf guard limits --daily <usd> (or --project, --session)"));
      }

      console.log(chalk.bold("\n  Recommended settings for your setup:"));
      console.log(chalk.dim('  Add to .claude/settings.json or ~/.claude/settings.json:'));
      console.log(chalk.dim(JSON.stringify({
        env: {
          MAX_THINKING_TOKENS: "10000",
          CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50",
        },
      }, null, 4).split("\n").map(l => "    " + l).join("\n")));

      console.log(chalk.bold.cyan("\n  Done. Check where you are any time with: kerf status\n"));
    });
}
