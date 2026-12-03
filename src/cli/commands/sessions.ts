import { Command } from "commander";
import { aliasNotice, writeNotice } from "../notices.js";
import { runStatus } from "./status.js";

/**
 * `kerf sessions`, merged into `kerf status` in 4.0: a hidden alias.
 * `kerf sessions` = `kerf status --sessions`; `kerf sessions <id>` = `kerf status <id>`.
 * Like before, it does not sync first.
 */
export function registerSessionsCommand(program: Command): void {
  program
    .command("sessions [session_id]", { hidden: true })
    .description("Renamed: use kerf status --sessions")
    .option("--limit <n>", "Maximum number of sessions to show", "20")
    .option("--project <path>")
    .option("--tool <tool>")
    .option("--since <iso_date>")
    .option("--sort <key>", "cost|messages|duration|recent", "recent")
    .option("--json")
    .action(async (sessionId: string | undefined, opts: { limit: string; project?: string; tool?: string; since?: string; sort: string; json?: boolean }) => {
      writeNotice(aliasNotice(sessionId ? "sessions <id>" : "sessions", sessionId ? "status <id>" : "status --sessions"));
      await runStatus(sessionId, { ...opts, sessions: true, sync: false });
    });
}
