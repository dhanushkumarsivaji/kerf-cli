import { Command } from "commander";
import { aliasNotice, writeNotice } from "../notices.js";
import { runStatus } from "./status.js";

/**
 * `kerf summary`, merged into `kerf status` in 4.0: a hidden alias. The
 * breakdown flags (--model, --by-project, --by-tool, --csv) belong to
 * `kerf report --by …` now; the alias says so and shows the status overview.
 */
export function registerSummaryCommand(program: Command): void {
  program
    .command("summary", { hidden: true })
    .description("Renamed: use kerf status")
    .option("--period <period>", "today|week|month|all", "today")
    .option("--project <path>")
    .option("--tool <tool>")
    .option("--model")
    .option("--by-project")
    .option("--by-tool")
    .option("--csv")
    .option("--no-sync")
    .option("--json")
    .action(async (opts: { period: string; project?: string; tool?: string; model?: boolean; byProject?: boolean; byTool?: boolean; csv?: boolean; sync?: boolean; json?: boolean }) => {
      writeNotice(aliasNotice("summary", "status"));
      if (opts.model || opts.byProject || opts.byTool || opts.csv) {
        const by = opts.byProject ? "project" : opts.byTool ? "tool" : "model";
        writeNotice(`kerf: breakdowns and CSV moved to \`kerf report --by ${by}${opts.csv ? " --csv" : ""}\`.`);
      }
      await runStatus(undefined, { period: opts.period, project: opts.project, tool: opts.tool, sync: opts.sync, json: opts.json });
    });
}
