import { Command } from "commander";
import chalk from "chalk";
import { loadConfigFile, saveConfigFile } from "../../core/config.js";
import { describeLimit, evaluateGuard, formatUsd, type GuardConfig } from "../../guard/limits.js";
import { DEFAULT_OVERRIDE_MINUTES, clearOverride, setOverride } from "../../guard/override.js";
import { EXIT_CANNOT_START, runGuarded } from "../../guard/runner.js";

function parseUsd(value: string, flag: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} must be a positive dollar amount, for example ${flag} 5`);
  return n;
}

export function registerGuardCommand(program: Command): void {
  program.enablePositionalOptions();

  const guard = program
    .command("guard")
    .description("Spend guardrail: run a command with a $ limit, or manage session/daily limits")
    .usage("--max <usd> -- <command...>   |   guard limits|allow|status")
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
    .description("Show or set the per-session limit, the daily cap across all projects, and the warning level")
    .option("--session <usd>", "Max USD per Claude Code session (enforced by the PreToolUse hook)")
    .option("--daily <usd>", "Max USD per day across all projects")
    .option("--warn <percent>", "Warn at this percent of a limit (default 80)")
    .option("--clear <which>", "Remove a limit: session, daily or all")
    .option("--soft-landing <on|off>", "At the warning level, ask Claude to wrap up (off by default)")
    .option("--runaway <off|warn|block>", "Detect runaway sessions: cost spikes, repeated tool calls, cache collapse (off by default)")
    .option("--json", "Machine-readable JSON output")
    .action((opts: {
      session?: string;
      daily?: string;
      warn?: string;
      clear?: string;
      softLanding?: string;
      runaway?: string;
      json?: boolean;
    }) => {
      const file = loadConfigFile();
      const g: GuardConfig = { ...(file.guard ?? {}) };
      try {
        if (opts.session) g.sessionMaxUsd = parseUsd(opts.session, "--session");
        if (opts.daily) g.globalDailyMaxUsd = parseUsd(opts.daily, "--daily");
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
      if (opts.clear === "session" || opts.clear === "all") delete g.sessionMaxUsd;
      if (opts.clear === "daily" || opts.clear === "all") delete g.globalDailyMaxUsd;
      const changed = Boolean(opts.session || opts.daily || opts.warn || opts.clear || opts.softLanding || opts.runaway);
      if (changed) saveConfigFile({ ...file, guard: g });

      if (opts.json) {
        console.log(JSON.stringify(g, null, 2));
        return;
      }
      console.log(chalk.bold.cyan("\n  kerf guard limits\n"));
      console.log(`  Per session:   ${g.sessionMaxUsd !== undefined ? formatUsd(g.sessionMaxUsd) : chalk.dim("not set")}`);
      console.log(`  Daily cap:     ${g.globalDailyMaxUsd !== undefined ? formatUsd(g.globalDailyMaxUsd) + " (all projects)" : chalk.dim("not set")}`);
      console.log(`  Warn at:       ${g.warnAtPercent ?? 80}%`);
      console.log(`  Soft landing:  ${g.softLanding ? "on" : "off"}`);
      console.log(`  Runaway check: ${g.runaway?.enabled ? (g.runaway.action ?? "warn") : "off"}`);
      console.log(chalk.dim("\n  Project budgets: kerf budget set <usd>. Per run: kerf guard --max <usd> -- <command>."));
      console.log(chalk.dim("  Session and daily limits block tool calls only with the PreToolUse hook: kerf init --enforce-budgets\n"));
    });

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
    .option("--json", "Machine-readable JSON output")
    .action((opts: { json?: boolean }) => {
      const result = evaluateGuard({ projectPath: process.cwd() });
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (result.limits.length === 0) {
        console.log("  No limits apply here. Set one with kerf budget set <usd> or kerf guard limits --daily <usd>.");
        return;
      }
      for (const l of result.limits) {
        const line = `  ${l.over ? "OVER" : "ok  "}  ${describeLimit(l)}`;
        console.log(l.over ? chalk.red(line) : l.percent >= result.warnAtPercent ? chalk.yellow(line) : line);
      }
      if (result.override) console.log(chalk.yellow(`  Override active until ${new Date(result.override.until).toLocaleTimeString()}`));
    });
}
