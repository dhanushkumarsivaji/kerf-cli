import { Command } from "commander";
import chalk from "chalk";
import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { initDatabase } from "../../db/schema.js";
import { runMigrations } from "../../db/migrations.js";
import { installHooks, removeHooks, writeInstallPointer } from "../../hooks/installer.js";

declare const __KERF_VERSION__: string;

export function registerInitCommand(program: Command): void {
  program
    .command("init")
    .description("Set up kerf-cli for the current project")
    .option("--global", "Install hooks globally")
    .option("--hooks-only", "Only install hooks")
    .option("--no-hooks", "Skip hook installation")
    .option("--force", "Skip confirmation prompts")
    .option("--enforce-budgets", "Install PreToolUse hook that BLOCKS Claude Code when over budget")
    .option("--remove", "Remove kerf hooks from Claude Code settings (keeps your data)")
    .option("--plugin", "Prepare for the kerf Claude Code plugin (database + install pointer, no settings.json hooks)")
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
        if (opts.enforceBudgets) console.log("    - PreToolUse: blocks tool calls once a limit is reached");
        console.log(`\n  Hooks will be added to ${opts.global ? "~/.claude" : ".claude"}/settings.json`);

        try {
          const result = installHooks({ global: opts.global, force: opts.force, enforceBudgets: opts.enforceBudgets });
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

      console.log(chalk.bold("\n  Recommended settings for your setup:"));
      console.log(chalk.dim('  Add to .claude/settings.json or ~/.claude/settings.json:'));
      console.log(chalk.dim(JSON.stringify({
        env: {
          MAX_THINKING_TOKENS: "10000",
          CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50",
        },
      }, null, 4).split("\n").map(l => "    " + l).join("\n")));

      console.log(chalk.bold.cyan("\n  Run 'kerf-cli watch' to start the live dashboard!\n"));
    });
}
