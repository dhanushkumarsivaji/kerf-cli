import type { Command } from "commander";
import { exitCli } from "./exit.js";

/**
 * Commands removed in 4.0, with what to use instead. Each name stays as a
 * hidden stub that prints one line and exits 1, so old scripts fail loudly
 * with a pointer instead of a generic "unknown command".
 */
export const REMOVED_COMMANDS: Readonly<Record<string, string>> = {
  roi: "kerf report --by branch",
  estimate: "kerf report",
  efficiency: "kerf report --by model",
  cache: "kerf report (it shows the cache hit rate)",
  forecast: "kerf status (it shows the projection)",
  audit: "kerf doctor",
  watch: "kerf status, or the status line (kerf init)",
  dashboard: "kerf report",
};

export function removedMessage(name: string): string {
  return `kerf ${name} was removed in 4.0; use \`${REMOVED_COMMANDS[name]}\`.`;
}

export function registerRemovedCommands(program: Command): void {
  for (const name of Object.keys(REMOVED_COMMANDS)) {
    program
      .command(name, { hidden: true })
      .description(`Removed in 4.0: use ${REMOVED_COMMANDS[name]}`)
      .allowUnknownOption()
      .allowExcessArguments()
      .helpOption(false)
      .action(() => {
        process.stderr.write(removedMessage(name) + "\n");
        exitCli(1);
      });
  }
}
