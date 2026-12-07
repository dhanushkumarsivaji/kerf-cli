import { Command } from "commander";
import { HOOK_EVENTS, emit, readStdin, runHook } from "../../hooks/handlers.js";

/**
 * `kerf hook <event>`: same handlers as dist/hook.js, for manual testing.
 * Installed hooks call dist/hook.js directly, which skips loading the CLI.
 */
export function registerHookCommand(program: Command): void {
  program
    .command("hook <event>")
    .description(`Run a Claude Code hook handler (${HOOK_EVENTS.join(", ")}); reads hook JSON on stdin`)
    .action(async (event: string) => {
      emit(runHook(event, await readStdin()));
    });
}
