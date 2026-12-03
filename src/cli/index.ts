import { Command } from "commander";
import { registerWatchCommand } from "./commands/watch.js";
import { registerMonitorCommand } from "./commands/monitor.js";
import { registerEstimateCommand } from "./commands/estimate.js";
import { registerBudgetCommand } from "./commands/budget.js";
import { registerAuditCommand } from "./commands/audit.js";
import { registerReportCommand } from "./commands/report.js";
import { registerInitCommand } from "./commands/init.js";
import { registerImportCommand } from "./commands/import.js";
import { registerSyncCommand } from "./commands/sync.js";
import { registerSummaryCommand } from "./commands/summary.js";
import { registerSessionsCommand } from "./commands/sessions.js";
import { registerQueryCommand } from "./commands/query.js";
import { registerEfficiencyCommand } from "./commands/efficiency.js";
import { registerForecastCommand } from "./commands/forecast.js";
import { registerCacheCommand } from "./commands/cache.js";
import { registerDoctorCommand } from "./commands/doctor.js";
import { registerDashboardCommand } from "./commands/dashboard.js";
import { registerMcpCommand } from "./commands/mcp.js";
import { registerCiCommand } from "./commands/ci.js";
import { registerRoiCommand } from "./commands/roi.js";
import { registerPricingCommand } from "./commands/pricing.js";
import { registerHookCommand } from "./commands/hook.js";
import { registerGuardCommand } from "./commands/guard.js";
import { registerStatuslineCommand } from "./commands/statusline.js";
import { runCli } from "./run.js";
import { pruneNativeCosts } from "../guard/nativeCost.js";
import { takeCrossCheckWarnings } from "../guard/crossCheck.js";
import { commandAllowsRefresh } from "./autoRefresh.js";

declare const __KERF_VERSION__: string;

const program = new Command();

program
  .name("kerf-cli")
  .version(__KERF_VERSION__)
  .description("Spend guardrail for AI coding agents: accurate costs, hard limits and live warnings.");

// Register all subcommands
registerWatchCommand(program);
registerMonitorCommand(program);
registerEstimateCommand(program);
registerBudgetCommand(program);
registerAuditCommand(program);
registerReportCommand(program);
registerInitCommand(program);
registerImportCommand(program);
registerSyncCommand(program);
registerSummaryCommand(program);
registerSessionsCommand(program);
registerQueryCommand(program);
registerEfficiencyCommand(program);
registerForecastCommand(program);
registerCacheCommand(program);
registerDoctorCommand(program);
registerDashboardCommand(program);
registerMcpCommand(program);
registerCiCommand(program);
registerRoiCommand(program);
registerPricingCommand(program);
registerHookCommand(program);
registerGuardCommand(program);
registerStatuslineCommand(program);

// Default to watch if no command given
program.action(async () => {
  await program.commands.find((c) => c.name() === "watch")?.parseAsync([], { from: "user" });
});

// Run the command with the automatic price refresh around it (src/cli/run.ts).
// Commands end through exitCli(), so a short command still waits for a
// download that is in progress (bounded by its timeout) before exiting.
const result = await runCli(program);
// Claude Code's own session costs saved by the status line: drop week-old files.
// Price cross-check warnings recorded by the status line: once per model per week.
try {
  pruneNativeCosts();
  const top = process.argv[2] ?? "";
  if (commandAllowsRefresh(top)) for (const w of takeCrossCheckWarnings()) process.stderr.write(w + "\n");
} catch {
  // best effort
}
if (result.forced) process.exit(result.code);
process.exitCode = result.code;
