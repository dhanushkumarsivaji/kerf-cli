import { Command } from "commander";
import { registerMonitorCommand } from "./commands/monitor.js";
import { registerBudgetCommand } from "./commands/budget.js";
import { registerReportCommand } from "./commands/report.js";
import { registerInitCommand } from "./commands/init.js";
import { registerImportCommand } from "./commands/import.js";
import { registerSyncCommand } from "./commands/sync.js";
import { registerSummaryCommand } from "./commands/summary.js";
import { registerSessionsCommand } from "./commands/sessions.js";
import { registerQueryCommand } from "./commands/query.js";
import { registerDoctorCommand } from "./commands/doctor.js";
import { registerMcpCommand } from "./commands/mcp.js";
import { registerCiCommand } from "./commands/ci.js";
import { registerPricingCommand } from "./commands/pricing.js";
import { registerHookCommand } from "./commands/hook.js";
import { registerGuardCommand } from "./commands/guard.js";
import { registerStatuslineCommand } from "./commands/statusline.js";
import { registerStatusCommand } from "./commands/status.js";
import { REMOVED_COMMANDS, registerRemovedCommands } from "./removed.js";

/** The six commands on the main help screen, in order. */
export const MAIN_COMMANDS = ["init", "guard", "status", "report", "ci", "doctor"] as const;

/** Names merged into the main commands in 4.0: hidden aliases that print a notice. */
export const ALIAS_COMMANDS = ["budget", "summary", "sessions"] as const;

/**
 * Commands kept out of the main help screen. They all still work and
 * `kerf help <command>` documents each one.
 */
export const ADVANCED_COMMANDS = ["query", "mcp", "pricing", "import", "sync", "statusline", "hook", "monitor"] as const;

/** Build the kerf command tree (without parsing). */
export function buildProgram(version: string): Command {
  const program = new Command();
  program
    .name("kerf")
    .version(version)
    .description("Spend guardrail for AI coding agents: accurate costs, hard limits and live warnings.");

  registerInitCommand(program);
  registerGuardCommand(program);
  registerStatusCommand(program);
  registerReportCommand(program);
  registerCiCommand(program);
  registerDoctorCommand(program);

  registerBudgetCommand(program);
  registerSummaryCommand(program);
  registerSessionsCommand(program);

  registerQueryCommand(program);
  registerMcpCommand(program);
  registerPricingCommand(program);
  registerImportCommand(program);
  registerSyncCommand(program);
  registerStatuslineCommand(program);
  registerHookCommand(program);
  registerMonitorCommand(program);

  registerRemovedCommands(program);

  const hidden = new Set<string>([...ADVANCED_COMMANDS, ...ALIAS_COMMANDS, ...Object.keys(REMOVED_COMMANDS)]);
  program.configureHelp({
    visibleCommands: (cmd) => cmd.commands.filter((c) => !hidden.has(c.name())),
  });
  program.addHelpText("after", `\nAdvanced: ${ADVANCED_COMMANDS.join(", ")}. Run \`kerf help <command>\` for any of them.`);

  // Bare `kerf` runs `kerf status`.
  program.action(async () => {
    await program.commands.find((c) => c.name() === "status")?.parseAsync([], { from: "user" });
  });
  return program;
}
