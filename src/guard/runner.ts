import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, delimiter, extname, isAbsolute, join } from "node:path";
import { SpendIndex } from "./spendIndex.js";
import { RUN_ENV, endRun, runFileSpend, runSpend, startRun, type RunDeps } from "./run.js";
import { appendRunLog, ciBranch, programName, writeJobSummary, type GuardRunRecord } from "./runLog.js";
import { randomUUID } from "node:crypto";
import { describeLimit, evaluateGuard, formatUsd, type GuardDeps, type LimitStatus } from "./limits.js";

/**
 * `kerf guard --max <usd> -- <command...>`: run a (headless) agent command,
 * track what it spends from Claude Code's transcripts, and stop it at the
 * limit.
 *
 * Exit codes (documented in README):
 *   child's own code  the command finished under the limit
 *   3                 kerf stopped the command at the limit, or a limit was
 *                     already reached so the command was not started
 *   125               kerf could not start the command (bad arguments, not found)
 */

export const EXIT_LIMIT = 3;
export const EXIT_CANNOT_START = 125;

/**
 * An interactive `claude` started from inside another Claude Code session
 * inherits CLAUDE_CODE_CHILD_SESSION=1 and saves no transcript (measured on
 * Claude Code 2.x; https://code.claude.com/docs/en/env-vars), so kerf
 * could not see the run's spend. CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1
 * makes it save one. Side effect: such a session then also appears in
 * `claude --resume` and `--continue`.
 */
export const FORCE_PERSISTENCE_ENV = "CLAUDE_CODE_FORCE_SESSION_PERSISTENCE";
export const FORCED_PERSISTENCE_NOTICE =
  "kerf guard: started from inside a Claude Code session, so set CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1 for this command; " +
  "without it Claude Code would save no transcript and kerf could not see the run's spend. It also makes the session appear in claude --resume.";

export function needsForcedPersistence(env: NodeJS.ProcessEnv): boolean {
  return env.CLAUDE_CODE_CHILD_SESSION === "1" && !env[FORCE_PERSISTENCE_ENV];
}

export interface GuardRunOptions {
  maxUsd: number;
  command: string[];
  cwd?: string;
  /** Pass `--max-budget-usd` to `claude -p` (default true). */
  native?: boolean;
  /** Milliseconds between spend checks (default 1000). */
  pollMs?: number;
  /** Milliseconds to wait after SIGTERM before force-killing (default 5000). */
  graceMs?: number;
  /** Where messages go (default stderr). */
  log?: (line: string) => void;
  deps?: RunDeps & GuardDeps;
  /** Environment for the child (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Inherit stdio (default) or pipe it (tests). */
  stdio?: "inherit" | "pipe";
}

export interface GuardRunResult {
  exitCode: number;
  spentUsd: number;
  stoppedAtLimit: boolean;
  blockedBeforeStart?: LimitStatus;
  nativeBudgetFlag: boolean;
}

/** True when argv is a `claude` print-mode run that we can pass a native budget to. */
export function isClaudePrint(argv: string[]): boolean {
  if (argv.length === 0) return false;
  const name = basename(argv[0]).toLowerCase().replace(/\.(cmd|exe|bat|ps1)$/, "");
  return name === "claude" && argv.slice(1).some((a) => a === "-p" || a === "--print");
}

/**
 * Add Claude Code's native `--max-budget-usd` flag to `claude -p` runs
 * (https://code.claude.com/docs/en/cli-reference). Leaves argv alone when the
 * flag is already present or the command is not `claude -p`.
 */
export function withNativeBudget(argv: string[], maxUsd: number): { argv: string[]; added: boolean } {
  if (!isClaudePrint(argv) || argv.some((a) => a === "--max-budget-usd" || a.startsWith("--max-budget-usd="))) {
    return { argv, added: false };
  }
  return { argv: [argv[0], "--max-budget-usd", String(maxUsd), ...argv.slice(1)], added: true };
}

// ---- Windows: run .cmd/.bat shims (npm-installed CLIs) through cmd.exe safely ----

const META = /([()\][%!^"`<>&|;, *?])/g;

function escapeCmdArgument(arg: string, doubleEscape: boolean): string {
  // MSVCRT quoting, then caret-escape cmd.exe metacharacters (same approach as cross-spawn).
  let a = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  a = `"${a}"`.replace(META, "^$1");
  return doubleEscape ? a.replace(META, "^$1") : a;
}

function resolveOnPath(command: string, env: NodeJS.ProcessEnv): string | null {
  if (isAbsolute(command) || command.includes("/") || command.includes("\\")) return existsSync(command) ? command : null;
  const exts = extname(command) ? [""] : (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").map((e) => e.toLowerCase());
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, command + ext);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

export function buildSpawn(
  argv: string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
  const [command, ...args] = argv;
  if (platform !== "win32") return { file: command, args };
  const resolved = resolveOnPath(command, env) ?? command;
  if (!/\.(cmd|bat)$/i.test(resolved)) return { file: resolved, args };
  const doubleEscape = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(resolved);
  const line = [resolved.replace(META, "^$1"), ...args.map((a) => escapeCmdArgument(a, doubleEscape))].join(" ");
  return { file: env.comspec ?? env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
}

function killTree(child: ChildProcess, force: boolean): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") {
    // Console programs ignore taskkill without /F (there is no SIGTERM on Windows), and
    // cmd.exe shims start grandchildren, so stop the whole tree at once.
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill(force ? "SIGKILL" : "SIGTERM");
  }
}

/**
 * Record a finished run (src/guard/runLog.ts): append it to the run log and,
 * on GitHub Actions, to the job summary. Recorded when a job summary is being
 * written or the run spent something.
 */
function finishRecord(
  opts: GuardRunOptions,
  cwd: string,
  r: Pick<GuardRunRecord, "id" | "startedAt" | "files" | "spentUsd" | "exitCode" | "result">,
  log: (line: string) => void,
): void {
  const env = opts.env ?? process.env;
  const record: GuardRunRecord = {
    ...r,
    endedAt: new Date().toISOString(),
    cwd,
    branch: ciBranch(env, cwd),
    program: programName(opts.command),
    maxUsd: opts.maxUsd,
  };
  if (r.spentUsd > 0 || env.GITHUB_STEP_SUMMARY) appendRunLog(record, opts.deps?.runsLogPath);
  if (writeJobSummary(record, env)) log("kerf guard: added this run to the GitHub Actions job summary.");
}

export async function runGuarded(opts: GuardRunOptions): Promise<GuardRunResult> {
  const log = opts.log ?? ((l: string) => process.stderr.write(l + "\n"));
  const cwd = opts.cwd ?? process.cwd();
  const deps = opts.deps ?? {};
  const index = deps.index ?? new SpendIndex();
  const pollMs = opts.pollMs ?? 1000;
  const graceMs = opts.graceMs ?? 5000;

  // Refuse to start when a project/daily limit is already reached.
  const pre = evaluateGuard({ projectPath: cwd }, { ...deps, index, runPath: "" });
  const blocking = pre.override ? undefined : pre.limits.find((l) => l.over);
  if (blocking) {
    log(`kerf guard: not started: ${describeLimit(blocking)}. Raise it with \`${blocking.raise}\`, or run \`kerf guard allow\` to allow 30 minutes.`);
    finishRecord(opts, cwd, { id: randomUUID(), startedAt: new Date().toISOString(), files: {}, spentUsd: 0, exitCode: EXIT_LIMIT, result: "not started" }, log);
    return { exitCode: EXIT_LIMIT, spentUsd: 0, stoppedAtLimit: false, blockedBeforeStart: blocking, nativeBudgetFlag: false };
  }

  const { argv, added } = opts.native === false ? { argv: opts.command, added: false } : withNativeBudget(opts.command, opts.maxUsd);
  const { state, path: runPath } = startRun(opts.maxUsd, cwd, { ...deps, index });
  const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env), [RUN_ENV]: runPath };
  if (needsForcedPersistence(env)) {
    env[FORCE_PERSISTENCE_ENV] = "1";
    log(FORCED_PERSISTENCE_NOTICE);
  }
  const spec = buildSpawn(argv, env);

  let child: ChildProcess;
  try {
    child = spawn(spec.file, spec.args, {
      cwd,
      env,
      stdio: opts.stdio ?? "inherit",
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
  } catch (err) {
    endRun(runPath);
    log(`kerf guard: could not start ${argv[0]}: ${(err as Error).message}`);
    return { exitCode: EXIT_CANNOT_START, spentUsd: 0, stoppedAtLimit: false, nativeBudgetFlag: added };
  }

  let spent = 0;
  let stopped = false;
  let forceTimer: NodeJS.Timeout | undefined;
  const check = (): void => {
    spent = runSpend(state, { ...deps, index });
    index.save();
    if (!stopped && spent >= opts.maxUsd) {
      stopped = true;
      log(
        `kerf guard: stopping ${basename(argv[0])}: spent ${formatUsd(spent)} of the ${formatUsd(opts.maxUsd)} run limit. ` +
          `Re-run with a higher --max to continue.`,
      );
      killTree(child, false);
      forceTimer = setTimeout(() => killTree(child, true), graceMs);
    }
  };
  const timer = setInterval(check, pollMs);
  // Ctrl-C reaches the child directly; keep kerf alive to report and clean up.
  const ignore = (): void => {};
  process.on("SIGINT", ignore);

  const exitCode = await new Promise<number>((resolve) => {
    child.on("error", (err) => {
      log(`kerf guard: could not start ${argv[0]}: ${err.message}. Check the command name and that it is on PATH.`);
      resolve(EXIT_CANNOT_START);
    });
    child.on("close", (code, signal) => resolve(code ?? (signal === "SIGTERM" ? 143 : 1)));
  });

  clearInterval(timer);
  if (forceTimer) clearTimeout(forceTimer);
  process.off("SIGINT", ignore);
  check(); // final tally after the last writes
  endRun(runPath);

  const atLimit = stopped || spent >= opts.maxUsd;
  const finalCode = exitCode === EXIT_CANNOT_START ? exitCode : atLimit ? EXIT_LIMIT : exitCode;
  finishRecord(
    opts,
    cwd,
    {
      id: state.id,
      startedAt: state.startedAt,
      files: runFileSpend(state, { ...deps, index }),
      spentUsd: spent,
      exitCode: finalCode,
      result: exitCode === EXIT_CANNOT_START ? "could not start" : atLimit ? "stopped at limit" : "finished",
    },
    log,
  );
  if (exitCode !== EXIT_CANNOT_START) {
    log(`kerf guard: run spent ${formatUsd(spent)} of ${formatUsd(opts.maxUsd)}${added ? " (also passed --max-budget-usd to claude)" : ""}.`);
  }
  return {
    exitCode: finalCode,
    spentUsd: spent,
    stoppedAtLimit: atLimit,
    nativeBudgetFlag: added,
  };
}
