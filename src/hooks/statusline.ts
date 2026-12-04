import { evaluateGuard, formatUsd, sessionSpend, type GuardDeps, type LimitStatus } from "../guard/limits.js";
import { SpendIndex } from "../guard/spendIndex.js";
import { existsSync } from "node:fs";
import { nativeCostFromStatusline, saveNativeCost, type NativeCost } from "../guard/nativeCost.js";
import { compareCosts, readCrossCheckSettings, recordCrossCheck } from "../guard/crossCheck.js";
import { checkTranscript } from "../guard/transcriptWatch.js";
import type { SpendIndex as SpendIndexType } from "../guard/spendIndex.js";

/**
 * `kerf statusline`: one short line for Claude Code's status line
 * (https://code.claude.com/docs/en/statusline). Claude Code passes session
 * JSON on stdin (session_id, transcript_path, workspace.project_dir, ...) and
 * shows whatever the command prints on stdout when it exits 0.
 *
 * Output: the limit closest to its cap, e.g. "kerf $3.20 / $5.00 session (64%) · native";
 * with no limits set, this session's spend, e.g. "kerf $1.23 this session · native".
 * The label says where the number comes from: Claude Code's own cost
 * ("native", from `cost.total_cost_usd` on stdin) or kerf's "price table".
 * The status line also saves the native cost for the PreToolUse hook, which
 * does not receive it (src/guard/nativeCost.ts).
 */

export interface StatuslineInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  workspace?: { current_dir?: string; project_dir?: string };
  cost?: { total_cost_usd?: number };
  model?: { id?: string; display_name?: string };
  fast_mode?: boolean;
}

const SHORT: Record<LimitStatus["scope"], string> = {
  project: "project",
  session: "session",
  "global-daily": "today",
  run: "run",
  "repo-daily": "repo today",
  branch: "branch",
};

const COLORS = { green: "\x1b[32m", yellow: "\x1b[33m", red: "\x1b[31m", reset: "\x1b[0m" };

export function renderStatusline(
  input: StatuslineInput,
  opts: { deps?: GuardDeps; color?: boolean; projectDir?: string } = {},
): string {
  const index = opts.deps?.index ?? new SpendIndex();
  const projectPath =
    opts.projectDir ?? input.workspace?.project_dir ?? process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd();
  const native = nativeCostFromStatusline(input);
  if (native) {
    try {
      saveNativeCost(native, opts.deps?.nativeDir);
    } catch {
      // Saving is best effort; the line itself still shows the figure.
    }
  }
  const ctx = { projectPath, transcriptPath: input.transcript_path, sessionId: input.session_id, native };
  const result = evaluateGuard(ctx, { ...opts.deps, index });
  const paint = (text: string, color: keyof typeof COLORS): string =>
    opts.color === false ? text : `${COLORS[color]}${text}${COLORS.reset}`;

  const noTranscript = transcriptMissing(ctx, native, opts.deps) ? " · no transcript" : "";
  const warn = noTranscript + (crossCheck(ctx, native, index, opts.deps) ? " ⚠" : "");
  const w = result.worst;
  if (w) {
    const color = w.over ? "red" : w.percent >= result.warnAtPercent ? "yellow" : "green";
    const text = `kerf ${formatUsd(w.spent)} / ${formatUsd(w.limit)} ${SHORT[w.scope]} (${w.percent.toFixed(0)}%) · ${w.source}${w.origin === "repo rules" ? " · .kerf.json" : ""}`;
    return paint(text, color) + (w.over && result.override ? " override on" : "") + warn;
  }
  if (input.transcript_path) {
    const s = sessionSpend(ctx, index, opts.deps?.nativeDir);
    index.save();
    return `kerf ${formatUsd(s.spent)} this session · ${s.source}${warn}`;
  }
  return "kerf: no session";
}

/**
 * Compare Claude Code's own cost with kerf's price table for this session
 * (src/guard/crossCheck.ts). Returns true when they differ by more than the
 * allowed percentage. Skipped when the transcript does not exist yet, since a
 * missing transcript says nothing about prices. Never throws.
 */
function crossCheck(
  ctx: { transcriptPath?: string; sessionId?: string; projectPath: string; native: NativeCost | null },
  native: NativeCost | null,
  index: SpendIndexType,
  deps: GuardDeps | undefined,
): boolean {
  try {
    if (!native || !ctx.transcriptPath || !existsSync(ctx.transcriptPath)) return false;
    const { tableUsd } = sessionSpend(ctx, index, deps?.nativeDir);
    const result = compareCosts(
      { sessionId: native.sessionId, model: native.model ?? "unknown model", nativeUsd: native.usd, tableUsd, fastMode: native.fastMode },
      readCrossCheckSettings(deps?.configPath),
    );
    if (!result) return false;
    recordCrossCheck(result, deps?.crossCheckPath);
    return !result.ok;
  } catch {
    return false;
  }
}

/** True when this session is confirmed to save no transcript (src/guard/transcriptWatch.ts). Never throws. */
function transcriptMissing(
  ctx: { transcriptPath?: string; sessionId?: string; projectPath: string },
  native: NativeCost | null,
  deps: GuardDeps | undefined,
): boolean {
  try {
    return checkTranscript(
      { sessionId: ctx.sessionId, transcriptPath: ctx.transcriptPath, projectPath: ctx.projectPath, nativeUsd: native?.usd ?? 0 },
      { path: deps?.noTranscriptPath },
    ).missing;
  } catch {
    return false;
  }
}
