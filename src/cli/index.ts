import { buildProgram } from "./program.js";
import { runCli } from "./run.js";
import { pruneNativeCosts } from "../guard/nativeCost.js";
import { takeCrossCheckWarnings } from "../guard/crossCheck.js";
import { commandAllowsRefresh } from "./autoRefresh.js";

declare const __KERF_VERSION__: string;

const program = buildProgram(__KERF_VERSION__);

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
