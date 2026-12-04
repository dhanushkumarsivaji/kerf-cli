import { existsSync, readFileSync } from "node:fs";

/**
 * Claude Code sub-agent transcripts.
 *
 * Claude Code writes each sub-agent run to
 *   <projects>/<project folder>/<parent session id>/subagents/agent-<id>.jsonl
 * with an `agent-<id>.meta.json` beside it. The metadata is not documented;
 * kerf reads one field from it, `agentType`, as a best-effort label and uses
 * UNKNOWN_AGENT_TYPE when it is missing or not a usable string. Nothing else
 * in the metadata is read (it also carries free text, which kerf ignores).
 */

export const UNKNOWN_AGENT_TYPE = "unknown type";
const MAX_TYPE_LENGTH = 60;

export interface SubagentFile {
  /** Session id of the parent (main) session. */
  parentSessionId: string;
  /** Claude Code's project folder name, e.g. "-home-me-app". */
  projectDirName: string;
  /** The sub-agent run, e.g. "agent-a1b2c3". */
  agentId: string;
}

/** Recognise a sub-agent transcript path; null for main session transcripts. */
export function subagentFileInfo(filePath: string): SubagentFile | null {
  const parts = filePath.split(/[\\/]+/);
  const n = parts.length;
  if (n < 4 || parts[n - 2] !== "subagents" || !parts[n - 1].endsWith(".jsonl")) return null;
  const agentId = parts[n - 1].slice(0, -".jsonl".length);
  const parentSessionId = parts[n - 3];
  const projectDirName = parts[n - 4];
  if (!agentId || !parentSessionId || !projectDirName) return null;
  return { parentSessionId, projectDirName, agentId };
}

/** A displayable agent type: control characters removed, trimmed, at most 60 characters. */
export function sanitizeAgentType(value: unknown): string {
  if (typeof value !== "string") return UNKNOWN_AGENT_TYPE;
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, MAX_TYPE_LENGTH).trim();
  return clean === "" ? UNKNOWN_AGENT_TYPE : clean;
}

/** The agent type from the `.meta.json` beside a sub-agent transcript, or UNKNOWN_AGENT_TYPE. */
export function readAgentType(transcriptPath: string): string {
  const meta = transcriptPath.replace(/\.jsonl$/, ".meta.json");
  if (meta === transcriptPath || !existsSync(meta)) return UNKNOWN_AGENT_TYPE;
  try {
    const data = JSON.parse(readFileSync(meta, "utf-8")) as { agentType?: unknown };
    return sanitizeAgentType(data?.agentType);
  } catch {
    return UNKNOWN_AGENT_TYPE;
  }
}
