import { existsSync, statSync } from "node:fs";
import { dirname, basename } from "node:path";
import { findJsonlFiles, parseSessionFile, decodeProjectPath } from "../core/parser.js";
import { CLAUDE_PROJECTS_DIR } from "../core/config.js";
import type { IngestAdapter, AdapterSessionFile } from "./types.js";
import type { ParsedSession } from "../types/jsonl.js";
import { readAgentType, subagentFileInfo } from "../core/subagents.js";

export class ClaudeCodeAdapter implements IngestAdapter {
  readonly id = "claude-code" as const;
  readonly displayName = "Claude Code";

  isAvailable(): boolean {
    return existsSync(CLAUDE_PROJECTS_DIR);
  }

  async discoverSessions(): Promise<AdapterSessionFile[]> {
    const files = await findJsonlFiles();
    const out: AdapterSessionFile[] = [];
    for (const filePath of files) {
      try {
        const stat = statSync(filePath);
        out.push({
          filePath,
          tool: this.id,
          size: stat.size,
          modified: stat.mtime.toISOString(),
        });
      } catch {
        // file vanished between listing and stat — skip
      }
    }
    return out;
  }

  /**
   * Sub-agent transcripts (<project>/<session>/subagents/agent-*.jsonl) belong
   * to their parent session: their messages get the parent's session id and
   * project, plus the agent run id and type.
   */
  parseSession(file: AdapterSessionFile): ParsedSession | null {
    try {
      const session = parseSessionFile(file.filePath);
      const sub = subagentFileInfo(file.filePath);
      if (!sub) return session;
      const agentType = readAgentType(file.filePath);
      return {
        ...session,
        sessionId: sub.parentSessionId,
        messages: session.messages.map((m) => ({ ...m, sessionId: sub.parentSessionId, agentId: sub.agentId, agentType })),
      };
    } catch {
      return null;
    }
  }

  resolveProjectPath(file: AdapterSessionFile): string {
    const sub = subagentFileInfo(file.filePath);
    return decodeProjectPath(sub ? sub.projectDirName : basename(dirname(file.filePath)));
  }
}
