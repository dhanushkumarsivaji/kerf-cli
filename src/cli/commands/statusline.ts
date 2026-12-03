import { Command } from "commander";
import chalk from "chalk";
import { emit, readStdin, runHook } from "../../hooks/handlers.js";
import { installStatusline } from "../../hooks/installer.js";
import { KERF_UNKNOWN_PENDING } from "../../core/paths.js";

/**
 * `kerf statusline`: print the status line text for the session JSON on stdin.
 * `kerf statusline --install` points Claude Code's statusLine setting at the
 * fast entry (dist/hook.js statusline), which skips loading the CLI.
 */
export function registerStatuslineCommand(program: Command): void {
  program
    .command("statusline")
    .description("Print a short spend/limit line for Claude Code's status line (reads its JSON on stdin)")
    .option("--install", "Set this as Claude Code's status line")
    .option("--project", "With --install: write .claude/settings.json in this folder instead of ~/.claude")
    .option("--force", "With --install: replace an existing status line")
    .action(async (opts: { install?: boolean; project?: boolean; force?: boolean }) => {
      if (!opts.install) {
        emit(runHook("statusline", await readStdin(), { pendingPath: KERF_UNKNOWN_PENDING }));
        return;
      }
      try {
        const r = installStatusline({ global: !opts.project, force: opts.force });
        console.log(chalk.green(`  Status line set in ${r.settingsPath}`));
        console.log(chalk.dim(`  Command: ${r.command}`));
        if (r.replaced) console.log(chalk.dim(`  Replaced: ${JSON.stringify(r.replaced)}`));
        console.log(chalk.dim("  It updates after each Claude reply. Remove it by deleting statusLine from that file."));
      } catch (err) {
        console.error(chalk.red(`  ${(err as Error).message}`));
        process.exitCode = 1;
      }
    });
}
