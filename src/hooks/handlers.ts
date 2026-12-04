import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { KERF_HOOK_LOG } from "../core/paths.js";
import { describeLimit, evaluateGuard, formatUsd, type GuardDeps, type GuardResult, type LimitStatus } from "../guard/limits.js";
import { RULES_FILE, describeModelRule, loosensKerfLimits } from "../guard/repoRules.js";
import { SpendIndex } from "../guard/spendIndex.js";
import { SessionState, detectRunaway, toolSignature } from "../guard/runaway.js";
import { renderStatusline } from "./statusline.js";
import { getUnknownModels } from "../pricing/registry.js";
import { recordPendingUnknown } from "../pricing/pending.js";
import { checkTranscript, noTranscriptMessage } from "../guard/transcriptWatch.js";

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

export type HookEvent = "pre-tool-use" | "stop" | "notification" | "statusline";
export const HOOK_EVENTS: HookEvent[] = ["pre-tool-use", "stop", "notification", "statusline"];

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
  /** Plain text for stdout (status line). */
  text?: string;
  exitCode: 0;
  /** One-line diagnostic for stderr (Claude Code does not show it on exit 0). */
  stderr?: string;
}

export interface HookEnv {
  projectDir?: string;
  deps?: GuardDeps;
  logPath?: string;
  sessionStatePath?: string;
  /** Where to note models without a price for the next CLI refresh (unset: don't record). */
  pendingPath?: string;
}

function projectPathFor(input: HookInput, env: HookEnv): string {
  return env.projectDir ?? process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd();
}

/**
 * What Claude reads when a limit is reached. It names the source of the limit
 * but no commands that lift it: those are only in the message for the user
 * (userBlockMessage), so the agent is not taught how to override its own limit.
 */
export function blockReason(l: LimitStatus): string {
  const source = l.origin === "repo rules" ? ` Source: repo rules file ${RULES_FILE} (${l.rule}).` : "";
  return `kerf: spending limit reached: ${describeLimit(l)}.${source} Stop using tools, summarise where you got to, and tell the user.`;
}

/** What the user sees when a limit blocks a tool call, with the commands that lift it. */
export function userBlockMessage(l: LimitStatus): string {
  const from =
    l.origin === "repo rules"
      ? `, from ${RULES_FILE}${l.personalLimit !== undefined ? ` (stricter than your ${formatUsd(l.personalLimit)})` : ""}`
      : "";
  const fix =
    l.scope === "run"
      ? `Raise it with \`${l.raise}\`.`
      : l.origin === "repo rules"
        ? "Allow 30 minutes: kerf guard allow."
        : `Raise it with \`${l.raise}\`, or allow 30 minutes: kerf guard allow.`;
  return `kerf blocked a tool call: ${describeLimit(l)}${from}. ${fix}`;
}

/** Text Claude reads when it tries to run a kerf command that lifts or loosens limits. */
export function selfOverrideReason(what: string): string {
  return (
    `kerf: this command would lift or loosen spending limits (${what}). Only the user can do that, in their own terminal, ` +
    "so it was not run. Tell the user what you need and why; do not try other ways to change kerf's limits or settings."
  );
}

export function selfOverrideUserMessage(what: string): string {
  return `kerf stopped Claude from running \`${what}\`, which lifts or loosens spending limits. If you want it, run it yourself in your terminal.`;
}

export function evaluateForHook(input: HookInput, env: HookEnv = {}): GuardResult {
  return evaluateGuard(
    { projectPath: projectPathFor(input, env), transcriptPath: input.transcript_path, sessionId: input.session_id },
    env.deps,
  );
}

function deny(reason: string, userMessage: string): HookOutput {
  return {
    json: {
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
      systemMessage: userMessage,
    },
    exitCode: 0,
  };
}

function softLandingContext(l: LimitStatus): string {
  return (
    `kerf: this session has used ${l.percent.toFixed(0)}% of its ${l.label} (${describeLimit(l)}). ` +
    `Start wrapping up: finish the current step, avoid starting large new explorations, keep tool output small, ` +
    `and give the user a short summary of progress and what is left. If more work is needed, suggest the user ` +
    `switch to a cheaper model (for example /model sonnet or /model haiku).`
  );
}

export function handlePreToolUse(input: HookInput, env: HookEnv = {}): HookOutput {
  // An agent may not lift or loosen its own limits through kerf's commands. Always checked,
  // even under every limit and while `kerf guard allow` is active.
  const command = (input.tool_input as { command?: unknown } | undefined)?.command;
  const loosening = typeof command === "string" ? loosensKerfLimits(command) : null;
  if (loosening) return deny(selfOverrideReason(loosening), selfOverrideUserMessage(loosening));

  const index = env.deps?.index ?? new SpendIndex();
  const result = evaluateForHook(input, { ...env, deps: { ...env.deps, index } });

  // `kerf guard allow` lifts session/project/daily/repo limits and model blocks, never a `kerf guard --max` run limit.
  const over = result.limits.filter((l) => l.over && (!result.override || l.scope === "run"));
  if (over.length > 0) {
    const worst = over.reduce((w, l) => (l.percent > w.percent ? l : w));
    return deny(blockReason(worst), userBlockMessage(worst));
  }

  // Repo model rules (.kerf.json): block denies, warn tells the user once per session.
  const mr = result.repo?.modelRule;
  const branchName = result.repo?.branch ?? "this branch (detached HEAD)";
  if (mr && mr.rule.action === "block" && !result.override) {
    return deny(
      `kerf: model ${mr.model} is blocked on branch ${branchName}. Source: repo rules file ${RULES_FILE} (${describeModelRule(mr.rule)}). ` +
        "Stop using tools and tell the user. The user can switch to another model with /model.",
      `kerf blocked a tool call: ${RULES_FILE} blocks ${mr.model} on ${branchName}. Switch with /model, or allow 30 minutes: kerf guard allow.`,
    );
  }

  // Once per session: tell the user when this session saves no transcript.
  const transcriptNotice = noTranscriptNotice(input, env);

  const { softLanding, runaway } = result.config;
  const warnRule = mr && mr.rule.action === "warn" ? mr : null;
  if (!softLanding && !runaway?.enabled && !warnRule) {
    return transcriptNotice ? { json: { systemMessage: transcriptNotice }, exitCode: 0 } : { json: null, exitCode: 0 };
  }

  const sid = input.session_id ?? "unknown";
  const state = new SessionState(env.sessionStatePath);
  const context: string[] = [];
  const notices: string[] = [];

  if (warnRule && state.firstTime(sid, `model-warn:${warnRule.model}:${describeModelRule(warnRule.rule)}`)) {
    notices.push(
      `kerf: ${RULES_FILE} asks not to use ${warnRule.model} on ${branchName} (${describeModelRule(warnRule.rule)}). Switch with /model if you can.`,
    );
  }

  // Soft landing (off by default): tell the model to wrap up at the warning level and again at 95%.
  if (softLanding) {
    for (const l of result.limits) {
      if (l.percent < result.warnAtPercent) continue;
      const level = l.percent >= 95 ? 95 : result.warnAtPercent;
      if (state.firstTime(sid, `soft:${l.scope}:${level}`)) {
        context.push(softLandingContext(l));
        notices.push(`kerf: ${describeLimit(l)} used; asked Claude to wrap up.`);
      }
    }
  }

  // Runaway detection (off by default): warn once per rule per session, or block.
  if (runaway?.enabled) {
    const calls = state.recordCall(sid, toolSignature(input.tool_name, input.tool_input));
    const turns = input.transcript_path ? (index.update(input.transcript_path).lastTurns ?? []) : [];
    index.save();
    const findings = detectRunaway(turns, calls);
    if (findings.length > 0 && runaway.action === "block" && !result.override) {
      state.save();
      const what = findings.map((f) => f.message).join("; ");
      return deny(
        `kerf: this session looks stuck in a loop (${what}). Stop, explain to the user what you were trying ` +
          `and why it is not working, and ask how to proceed.`,
        `kerf blocked a tool call: possible runaway (${what}). Continue with \`kerf guard allow\`.`,
      );
    }
    for (const f of findings) {
      if (!state.firstTime(sid, `runaway:${f.rule}`)) continue;
      context.push(
        `kerf: possible runaway: ${f.message}. Step back: if an approach keeps failing, stop repeating it, ` +
          `explain the problem to the user and ask how to proceed.`,
      );
      notices.push(`kerf: possible runaway: ${f.message}.`);
    }
  }
  state.save();

  if (transcriptNotice) notices.push(transcriptNotice);
  if (context.length === 0) {
    return notices.length > 0 ? { json: { systemMessage: notices.join(" ") }, exitCode: 0 } : { json: null, exitCode: 0 };
  }
  return {
    json: {
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: context.join("\n\n") },
      systemMessage: notices.join(" "),
    },
    exitCode: 0,
  };
}

/** The one-time "no transcript" message for this session, or null. Never throws. */
function noTranscriptNotice(input: HookInput, env: HookEnv): string | null {
  try {
    const r = checkTranscript(
      { sessionId: input.session_id, transcriptPath: input.transcript_path, projectPath: projectPathFor(input, env) },
      { path: env.deps?.noTranscriptPath, markWarned: true },
    );
    return r.warnNow ? noTranscriptMessage() : null;
  } catch {
    return null;
  }
}

export function handleStop(input: HookInput, env: HookEnv = {}): HookOutput {
  const result = evaluateForHook(input, env);
  const w = result.worst;
  if (!w) return { json: null, exitCode: 0 };
  if (w.over) {
    const note =
      result.override && w.scope !== "run" ? ` (override active until ${result.override.until.slice(11, 16)} UTC)` : "";
    return {
      json: {
        systemMessage:
          w.origin === "repo rules"
            ? `kerf: over a limit from ${RULES_FILE}: ${describeLimit(w)}${note}. Allow 30 minutes: kerf guard allow.`
            : `kerf: over your limit: ${describeLimit(w)}${note}. Raise it with \`${w.raise}\`.`,
      },
      exitCode: 0,
    };
  }
  if (w.percent >= result.warnAtPercent) {
    return { json: { systemMessage: `kerf: ${describeLimit(w)} used${w.origin === "repo rules" ? ` (from ${RULES_FILE})` : ""}.` }, exitCode: 0 };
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
  const out = dispatchHook(event, stdin, env);
  if (env.pendingPath) {
    try {
      recordPendingUnknown(getUnknownModels(), env.pendingPath);
    } catch {
      // Best effort: never let bookkeeping affect the hook's answer.
    }
  }
  return out;
}

function dispatchHook(event: string, stdin: string, env: HookEnv): HookOutput {
  try {
    const input = (stdin.trim() ? JSON.parse(stdin) : {}) as HookInput;
    switch (event) {
      case "pre-tool-use":
        return handlePreToolUse(input, env);
      case "stop":
        return handleStop(input, env);
      case "notification":
        return handleNotification(input, env);
      case "statusline":
        return { json: null, text: renderStatusline(input, { deps: env.deps, projectDir: env.projectDir }), exitCode: 0 };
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
  if (out.text) process.stdout.write(out.text + "\n");
  if (out.stderr) process.stderr.write(out.stderr + "\n");
  process.exitCode = out.exitCode;
}
