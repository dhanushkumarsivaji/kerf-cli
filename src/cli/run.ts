import type { Command } from "commander";
import { commandAllowsRefresh, finishAutoRefresh, type FinishDeps } from "./autoRefresh.js";
import { isCliExit } from "./exit.js";
import { maybeStartAutoRefresh, type RefreshOutcome } from "../pricing/autoRefresh.js";

export interface CliResult {
  /** Exit code for the process. */
  code: number;
  /** True when a command asked to exit (exitCli), so the caller should force the exit. */
  forced: boolean;
}

/**
 * Run the CLI with the automatic price refresh around it:
 * 1. a commander `preAction` hook starts the refresh alongside the command
 *    (when due and allowed for that command);
 * 2. the command runs; `exitCli(code)` unwinds back here instead of killing
 *    the process;
 * 3. the refresh is awaited (bounded by its download timeout), warnings are
 *    printed and $0 messages re-costed;
 * 4. the caller exits with the returned code.
 */
export async function runCli(program: Command, argv?: string[], deps: FinishDeps = {}): Promise<CliResult> {
  let refresh: Promise<RefreshOutcome> | null = null;
  let refreshAllowed = false;
  program.hook("preAction", (_root, actionCommand) => {
    if (refresh) return; // the default action re-enters via `watch`
    let top = actionCommand;
    while (top.parent && top.parent !== program) top = top.parent;
    refreshAllowed = top === program || commandAllowsRefresh(top.name());
    if (refreshAllowed) refresh = maybeStartAutoRefresh(deps, [], deps.write);
  });

  let exitCode: number | undefined;
  let failure: unknown;
  try {
    await program.parseAsync(argv);
  } catch (err) {
    if (isCliExit(err)) exitCode = err.code;
    else failure = err;
  }
  if (refreshAllowed) await finishAutoRefresh(refresh, deps);
  if (failure !== undefined) throw failure;
  if (exitCode !== undefined) return { code: exitCode, forced: true };
  return { code: typeof process.exitCode === "number" ? process.exitCode : 0, forced: false };
}
