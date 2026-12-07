/**
 * The CLI's one exit path. Commands call `exitCli(code)` instead of
 * `process.exit(code)`: it unwinds to src/cli/index.ts, which runs `finally`
 * blocks on the way, waits for a running price refresh (bounded by its
 * timeout) and then exits with the code. `process.exit()` is left only in
 * Ctrl+C handlers of long-running commands.
 */
export class CliExit extends Error {
  constructor(readonly code: number) {
    super(`kerf exit ${code}`);
    this.name = "CliExit";
  }
}

export function exitCli(code: number): never {
  throw new CliExit(code);
}

export function isCliExit(err: unknown): err is CliExit {
  return err instanceof CliExit;
}
