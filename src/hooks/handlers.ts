import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { KERF_HOOK_LOG } from "../core/paths.js";
import { describeLimit, evaluateGuard, type GuardDeps, type GuardResult, type LimitStatus } from "../guard/limits.js";

/**
 * Claude Code hook handlers. One Node entry point (`dist/hook.js <event>`, or
 * `kerf hook <event>`) reads the hook JSON from stdin and answers in the
 * format documented at https://code.claude.com/docs/en/hooks :
 *
 * - PreToolUse: exit 0 with
 *   {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny",
 *   "permissionDecisionReason":"..."}} to block; the reason is shown to Claude.
 * - Stop: exit 0 with {"systemMessage":"..."} to warn the user. kerf never
 *   returns decision:"block" on Stop: that would make Claude keep working
 *   (and keep spending).
 * - Any internal error: exit 0 with no stdout (fail open).
 */

export type HookEvent = "pre-tool-use" | "stop" | "notification";
export const HOOK_EVENTS: HookEvent[] = ["pre-tool-use", "stop", "notification"];

export interface HookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: unknown;
  stop_hook_active?: boolean;
  [key: string]: unknown;
}

export interface HookOutput {
  /** JSON object to print on stdout, or null for no output. */
  json: Record<string, unknown> | null;
  exitCode: 0;
  /** One-line diagnostic for stderr (Claude Code does not show it on exit 0). */
  stderr?: string;
}

export interface HookEnv {
  projectDir?: string;
  deps?: GuardDeps;
  logPath?: string;
}

function projectPathFor(input: HookInput, env: HookEnv): string {
  return env.projectDir ?? process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd();
}

function blockReason(l: LimitStatus): string {
  const allow = l.scope === "run" ? "" : " or allow it for 30 minutes (kerf guard allow)";
  return (
    `kerf: spending limit reached: ${describeLimit(l)}. ` +
    `Stop using tools, summarise where you got to, and tell the user. ` +
    `To continue, the user can raise the limit (${l.raise})${allow}.`
  );
}

export function evaluateForHook(input: HookInput, env: HookEnv = {}): GuardResult {
  return evaluateGuard(
    { projectPath: projectPathFor(input, env), transcriptPath: input.transcript_path, sessionId: input.session_id },
    env.deps,
  );
}

export function handlePreToolUse(input: HookInput, env: HookEnv = {}): HookOutput {
  const result = evaluateForHook(input, env);
  // `kerf guard allow` lifts session/project/daily limits, never a `kerf guard --max` run limit.
  const over = result.limits.filter((l) => l.over && (!result.override || l.scope === "run"));
  if (over.length === 0) return { json: null, exitCode: 0 };
  const worst = over.reduce((w, l) => (l.percent > w.percent ? l : w));
  return {
    json: {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: blockReason(worst),
      },
      systemMessage: `kerf blocked a tool call: ${describeLimit(worst)}. Raise it with \`${worst.raise}\`.`,
    },
    exitCode: 0,
  };
}

export function handleStop(input: HookInput, env: HookEnv = {}): HookOutput {
  const result = evaluateForHook(input, env);
  const w = result.worst;
  if (!w) return { json: null, exitCode: 0 };
  if (w.over) {
    const note =
      result.override && w.scope !== "run" ? ` (override active until ${result.override.until.slice(11, 16)} UTC)` : "";
    return {
      json: { systemMessage: `kerf: over your limit: ${describeLimit(w)}${note}. Raise it with \`${w.raise}\`.` },
      exitCode: 0,
    };
  }
  if (w.percent >= result.warnAtPercent) {
    return { json: { systemMessage: `kerf: ${describeLimit(w)} used.` }, exitCode: 0 };
  }
  return { json: null, exitCode: 0 };
}

export function handleNotification(input: HookInput, env: HookEnv = {}): HookOutput {
  const path = env.logPath ?? KERF_HOOK_LOG;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(
    path,
    JSON.stringify({ timestamp: new Date().toISOString(), session_id: input.session_id ?? "", event: "notification", raw: input }) +
      "\n",
  );
  return { json: null, exitCode: 0 };
}

/** Run one hook event on raw stdin text. Never throws. */
export function runHook(event: string, stdin: string, env: HookEnv = {}): HookOutput {
  try {
    const input = (stdin.trim() ? JSON.parse(stdin) : {}) as HookInput;
    switch (event) {
      case "pre-tool-use":
        return handlePreToolUse(input, env);
      case "stop":
        return handleStop(input, env);
      case "notification":
        return handleNotification(input, env);
      default:
        return { json: null, exitCode: 0, stderr: `kerf hook: unknown event "${event}" (expected ${HOOK_EVENTS.join(", ")}); allowing.` };
    }
  } catch (err) {
    return { json: null, exitCode: 0, stderr: `kerf hook: ${(err as Error).message}; allowing (fail open).` };
  }
}

/** Read stdin fully (hooks get their input as one JSON document). */
export async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf-8");
}

export function emit(out: HookOutput): void {
  if (out.json) process.stdout.write(JSON.stringify(out.json) + "\n");
  if (out.stderr) process.stderr.write(out.stderr + "\n");
  process.exitCode = out.exitCode;
}
