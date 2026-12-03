import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import type { KerfConfig } from "../types/config.js";
import type { GuardConfig } from "../guard/limits.js";
import { DEFAULT_ALERT_CONFIG, type AlertConfig } from "./alerts.js";

export const DEFAULT_CONFIG: KerfConfig = {
  defaultModel: "sonnet",
  budgetWarningThreshold: 80,
  budgetBlockThreshold: 100,
  pollingInterval: 2000,
  dataDir: join(homedir(), ".kerf"),
  enableHooks: true,
};

/**
 * Context-window figures used by `kerf audit`, the ghost-token report and the
 * live dashboard. These are ESTIMATES (Claude Code does not publish them), and
 * the real window depends on the model: many current Claude models have a 1M
 * window. Override any of them in ~/.kerf/config.json under "context".
 */
export interface ContextEstimates {
  windowTokens: number;
  systemPromptTokens: number;
  builtInToolsTokens: number;
  autocompactBufferTokens: number;
  mcpTokensPerTool: number;
}

export const DEFAULT_CONTEXT_ESTIMATES: ContextEstimates = {
  windowTokens: 200_000,
  systemPromptTokens: 14_328,
  builtInToolsTokens: 15_000,
  autocompactBufferTokens: 33_000,
  mcpTokensPerTool: 600,
};

/** @deprecated use getContextEstimates(); kept for compatibility. */
export const CONTEXT_WINDOW_SIZE = DEFAULT_CONTEXT_ESTIMATES.windowTokens;
/** @deprecated use getContextEstimates(). */
export const SYSTEM_PROMPT_TOKENS = DEFAULT_CONTEXT_ESTIMATES.systemPromptTokens;
/** @deprecated use getContextEstimates(). */
export const BUILT_IN_TOOLS_TOKENS = DEFAULT_CONTEXT_ESTIMATES.builtInToolsTokens;
/** @deprecated use getContextEstimates(). */
export const AUTOCOMPACT_BUFFER_TOKENS = DEFAULT_CONTEXT_ESTIMATES.autocompactBufferTokens;
/** @deprecated use getContextEstimates(). */
export const MCP_TOKENS_PER_TOOL = DEFAULT_CONTEXT_ESTIMATES.mcpTokensPerTool;
export const BILLING_WINDOW_HOURS = 5;

export const CLAUDE_PROJECTS_DIR = join(CLAUDE_DIR, "projects");
export const CLAUDE_SETTINGS_GLOBAL = join(CLAUDE_DIR, "settings.json");
export const KERF_DB_PATH = join(homedir(), ".kerf", "kerf.db");
export const KERF_SESSION_LOG = join(homedir(), ".kerf", "session-log.jsonl");
export const KERF_CONFIG_PATH = join(homedir(), ".kerf", "config.json");
export { KERF_PRICING_PATH } from "./paths.js";
import { CLAUDE_DIR } from "./paths.js";

export function getConfig(): KerfConfig {
  return { ...DEFAULT_CONFIG };
}

/** Shape of the persisted ~/.kerf/config.json file. All sections optional. */
export interface KerfConfigFile {
  alerts?: Partial<AlertConfig>;
  /** Spend limits (kerf guard limits). Read by the hook without loading this module. */
  guard?: GuardConfig;
  /** Overrides for the context-window estimates. */
  context?: Partial<ContextEstimates>;
  /** Price settings. `autoRefresh: false` stops the daily price download (src/pricing/autoRefresh.ts). */
  pricing?: { autoRefresh?: boolean };
}

/** Context-window estimates: defaults overlaid with config.json "context" (positive numbers only). */
export function getContextEstimates(configPath: string = KERF_CONFIG_PATH): ContextEstimates {
  const overrides = loadConfigFile(configPath).context ?? {};
  const out = { ...DEFAULT_CONTEXT_ESTIMATES };
  for (const key of Object.keys(out) as Array<keyof ContextEstimates>) {
    const v = overrides[key];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) out[key] = v;
  }
  return out;
}

/** Read and parse ~/.kerf/config.json. Returns {} if missing or invalid. */
export function loadConfigFile(configPath: string = KERF_CONFIG_PATH): KerfConfigFile {
  try {
    const raw = readFileSync(configPath, "utf-8");
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as KerfConfigFile) : {};
  } catch {
    return {};
  }
}

/** Persist the config file, creating the data directory if needed. */
export function saveConfigFile(
  config: KerfConfigFile,
  configPath: string = KERF_CONFIG_PATH,
): void {
  const dir = dirname(configPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");
}

/**
 * Load the effective alert configuration: defaults overlaid with any
 * persisted `alerts` section from ~/.kerf/config.json.
 */
export function loadAlertConfig(configPath: string = KERF_CONFIG_PATH): AlertConfig {
  const file = loadConfigFile(configPath);
  const overrides = file.alerts ?? {};
  return {
    ...DEFAULT_ALERT_CONFIG,
    ...overrides,
    // Never let a persisted empty array silently disable all channels.
    channels:
      overrides.channels && overrides.channels.length > 0
        ? overrides.channels
        : DEFAULT_ALERT_CONFIG.channels,
  };
}
