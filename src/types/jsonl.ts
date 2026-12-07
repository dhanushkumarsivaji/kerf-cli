export interface MessageUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  /** Portion of cache_creation_input_tokens written to the 1-hour cache. */
  cache_creation_1h_input_tokens?: number;
}

/** Usage as it appears in raw JSONL (Claude Code adds a cache_creation split). */
export type RawUsage = Partial<MessageUsage> & {
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
};

export interface RawJsonlMessage {
  type?: string;
  message?: {
    id?: string;
    role?: string;
    model?: string;
    usage?: RawUsage;
  };
  usage?: RawUsage;
  timestamp?: string;
  total_cost_usd?: number;
  /** Git branch the session was on (Claude Code records this per line) */
  gitBranch?: string;
  // streaming delta events
  delta?: {
    usage?: RawUsage;
  };
}

export interface ParsedMessage {
  id: string;
  sessionId: string;
  model: string;
  timestamp: string;
  usage: MessageUsage;
  totalCostUsd: number | null;
  /** Git branch this message was recorded on, if the tool reports it. */
  gitBranch?: string | null;
  /** Sub-agent run that produced this message (Claude Code sub-agents); absent for the main session. */
  agentId?: string | null;
  /** Sub-agent type, best effort (see src/core/subagents.ts). */
  agentType?: string | null;
}

export interface SessionData {
  sessionId: string;
  filePath: string;
  messages: ParsedMessage[];
  startTime: string;
  endTime: string;
  lastModified: Date;
}

export interface ParsedSession {
  sessionId: string;
  filePath: string;
  messages: ParsedMessage[];
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
  totalCostUsd: number;
  startTime: string;
  endTime: string;
  messageCount: number;
}
