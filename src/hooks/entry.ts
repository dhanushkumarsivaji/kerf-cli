/**
 * Fast hook entry point, bundled to dist/hook.js.
 *
 * Claude Code runs this before every tool call when budget enforcement is on,
 * so it deliberately avoids commander, Ink and React. Usage:
 *   node dist/hook.js <pre-tool-use|stop|notification>   (hook JSON on stdin)
 */
import { emit, readStdin, runHook } from "./handlers.js";
import { KERF_UNKNOWN_PENDING } from "../core/paths.js";

const event = process.argv[2] ?? "";
readStdin()
  .then((stdin) => emit(runHook(event, stdin, { pendingPath: KERF_UNKNOWN_PENDING })))
  .catch((err: unknown) => {
    process.stderr.write(`kerf hook: ${(err as Error).message}; allowing (fail open).\n`);
    process.exitCode = 0;
  });
