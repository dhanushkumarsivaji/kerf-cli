import { existsSync, readFileSync } from "node:fs";
import { writeJsonAtomic } from "../core/atomicWrite.js";
import { KERF_NO_TRANSCRIPT } from "../core/paths.js";

/**
 * Detect live Claude Code sessions that write no transcript.
 *
 * Measured on Claude Code 2.x: an interactive `claude` that inherits
 * CLAUDE_CODE_CHILD_SESSION=1 (it was started from inside another Claude Code
 * session: a terminal, editor or script launched from one) saves no
 * transcript; CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1 turns saving back on
 * (https://code.claude.com/docs/en/env-vars). CLAUDE_CODE_SKIP_PROMPT_HISTORY=1
 * also stops transcripts in any mode. kerf's project, daily and run limits
 * and its history read transcripts, so such a session would count as $0.
 *
 * Detection uses the file, not the environment: every process a Claude Code
 * session starts (including kerf's own hook) sees CLAUDE_CODE_CHILD_SESSION=1,
 * even when that session saves its transcript normally. A session counts as
 * "no transcript" when `transcript_path` is still missing GRACE_MS after kerf
 * first saw the session (the docs say the file "is written asynchronously and
 * may lag", https://code.claude.com/docs/en/hooks), and, when the caller knows
 * Claude Code's own cost, that cost is above $0.
 *
 * The normal path (transcript exists, no record) costs one existsSync per file.
 */

export const GRACE_MS = 30_000;

export interface MissingTranscript {
  sessionId: string;
  transcriptPath: string;
  projectPath?: string;
  firstSeen: string;
  lastSeen: string;
  /** Set once the grace period has passed with the file still missing. */
  confirmedAt?: string;
  /** Claude Code's own cost, when the status line reported it. */
  nativeUsd?: number;
  /** The hook has shown the user its one-time message. */
  warned?: boolean;
  /** The transcript appeared later. */
  resolvedAt?: string;
}

export interface TranscriptWatchState {
  sessions: Record<string, MissingTranscript>;
}

export function readTranscriptWatch(path: string = KERF_NO_TRANSCRIPT): TranscriptWatchState {
  try {
    if (!existsSync(path)) return { sessions: {} };
    const v = JSON.parse(readFileSync(path, "utf-8")) as Partial<TranscriptWatchState>;
    return { sessions: typeof v.sessions === "object" && v.sessions !== null ? v.sessions : {} };
  } catch {
    return { sessions: {} };
  }
}

export interface TranscriptCheck {
  /** True once the session is confirmed to have no transcript. */
  missing: boolean;
  /** True the first time `markWarned` is requested for a confirmed session. */
  warnNow: boolean;
}

/**
 * Look at one session. `nativeUsd` is passed by the status line (undefined
 * from the hook). With `markWarned`, a confirmed session's first check returns
 * `warnNow: true` and records that the user was told.
 */
export function checkTranscript(
  input: { sessionId?: string; transcriptPath?: string; projectPath?: string; nativeUsd?: number },
  opts: { path?: string; now?: Date; markWarned?: boolean } = {},
): TranscriptCheck {
  const none: TranscriptCheck = { missing: false, warnNow: false };
  const { sessionId, transcriptPath } = input;
  if (!sessionId || !transcriptPath) return none;
  const path = opts.path ?? KERF_NO_TRANSCRIPT;
  const now = opts.now ?? new Date();

  if (existsSync(transcriptPath)) {
    // Normal case. Only touch the state file when it tracks this session.
    if (!existsSync(path)) return none;
    const state = readTranscriptWatch(path);
    const entry = state.sessions[sessionId];
    if (entry && !entry.resolvedAt) {
      if (entry.confirmedAt) state.sessions[sessionId] = { ...entry, resolvedAt: now.toISOString() };
      else delete state.sessions[sessionId]; // it was only the normal write lag
      writeJsonAtomic(path, state);
    }
    return none;
  }

  const state = readTranscriptWatch(path);
  const prev = state.sessions[sessionId];
  const entry: MissingTranscript = prev
    ? { ...prev, lastSeen: now.toISOString() }
    : { sessionId, transcriptPath, firstSeen: now.toISOString(), lastSeen: now.toISOString() };
  if (input.projectPath) entry.projectPath = input.projectPath;
  if (input.nativeUsd !== undefined) entry.nativeUsd = input.nativeUsd;
  delete entry.resolvedAt;

  const waited = now.getTime() - Date.parse(entry.firstSeen) >= GRACE_MS;
  const spending = input.nativeUsd === undefined || input.nativeUsd > 0;
  const confirmed = Boolean(entry.confirmedAt) || (waited && spending);
  if (confirmed && !entry.confirmedAt) entry.confirmedAt = now.toISOString();
  const warnNow = confirmed && Boolean(opts.markWarned) && !entry.warned;
  if (warnNow) entry.warned = true;

  // Write on first sighting, confirmation, warning or a new cost; not on every refresh.
  const changed =
    !prev ||
    prev.confirmedAt !== entry.confirmedAt ||
    prev.warned !== entry.warned ||
    prev.nativeUsd !== entry.nativeUsd ||
    prev.projectPath !== entry.projectPath ||
    prev.resolvedAt !== undefined;
  if (changed) {
    state.sessions[sessionId] = entry;
    writeJsonAtomic(path, state);
  }
  return { missing: confirmed, warnNow };
}

/** The user-facing explanation, shown once per session by the hook. */
export function noTranscriptMessage(env: NodeJS.ProcessEnv = process.env): string {
  const cause =
    env.CLAUDE_CODE_SKIP_PROMPT_HISTORY === "1"
      ? "CLAUDE_CODE_SKIP_PROMPT_HISTORY=1 is set, which stops Claude Code saving transcripts. Unset it to let kerf see this spend."
      : "Most likely Claude Code was started from inside another Claude Code session (a terminal, editor or script opened from one), " +
        "so it inherited CLAUDE_CODE_CHILD_SESSION=1 and saves no transcript. Start it from a normal terminal, " +
        "or set CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1 before starting it.";
  return (
    "kerf: this Claude Code session is not saving a transcript, so kerf's project, daily and run limits and its history " +
    "only see it through Claude Code's own cost figure (from kerf's status line, `kerf statusline --install`). " +
    cause
  );
}

/** Confirmed, unresolved sessions seen since `sinceMs` (for kerf doctor). */
export function recentMissingTranscripts(path: string = KERF_NO_TRANSCRIPT, sinceMs = 0): MissingTranscript[] {
  return Object.values(readTranscriptWatch(path).sessions).filter(
    (s) => s.confirmedAt && !s.resolvedAt && Date.parse(s.lastSeen) >= sinceMs,
  );
}
