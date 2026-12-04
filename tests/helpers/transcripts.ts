import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BudgetManager } from "../../src/core/budgetManager.js";
import { SpendIndex } from "../../src/guard/spendIndex.js";
import type { GuardDeps } from "../../src/guard/limits.js";

/** One Claude Code assistant line. 1M input tokens of claude-sonnet-4-6 = $3. */
export function assistantLine(
  id: string,
  opts: { inputTokens?: number; outputTokens?: number; model?: string; timestamp?: string; gitBranch?: string } = {},
): string {
  return (
    JSON.stringify({
      type: "assistant",
      timestamp: opts.timestamp ?? new Date().toISOString(),
      ...(opts.gitBranch ? { gitBranch: opts.gitBranch } : {}),
      message: {
        id,
        model: opts.model ?? "claude-sonnet-4-6",
        usage: {
          input_tokens: opts.inputTokens ?? 1_000_000,
          output_tokens: opts.outputTokens ?? 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    }) + "\n"
  );
}

export function toolUseLine(name: string, input: unknown, id = `toolu_${Math.random()}`): string {
  return (
    JSON.stringify({
      type: "assistant",
      timestamp: new Date().toISOString(),
      message: { id: `msg_${id}`, model: "claude-sonnet-4-6", content: [{ type: "tool_use", id, name, input }] },
    }) + "\n"
  );
}

export interface Sandbox {
  root: string;
  projectsDir: string;
  projectPath: string;
  projectDir: string;
  dbPath: string;
  configPath: string;
  nativeDir: string;
  crossCheckPath: string;
  noTranscriptPath: string;
  deps: () => GuardDeps;
  transcript: (sessionId: string) => string;
  append: (file: string, text: string) => void;
  setBudget: (amount: number, period?: "daily" | "weekly" | "monthly") => void;
}

/** A throwaway HOME-like layout: Claude projects dir, kerf DB, config, index. */
export function makeSandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "kerf-guard-"));
  const projectsDir = join(root, "claude", "projects");
  const projectPath = join(root, "work", "my.app");
  const projectDir = join(projectsDir, projectPath.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(root, "kerf"), { recursive: true });
  const dbPath = join(root, "kerf", "kerf.db");
  const configPath = join(root, "kerf", "config.json");
  const indexPath = join(root, "kerf", "spend-index.json");
  const nativeDir = join(root, "kerf", "native");
  const crossCheckPath = join(root, "kerf", "cross-check.json");
  const noTranscriptPath = join(root, "kerf", "no-transcript.json");
  return {
    root,
    projectsDir,
    projectPath,
    projectDir,
    dbPath,
    configPath,
    nativeDir,
    crossCheckPath,
    noTranscriptPath,
    deps: () => ({ dbPath, configPath, projectsDir, nativeDir, crossCheckPath, noTranscriptPath, index: new SpendIndex(indexPath) }),
    transcript: (sessionId) => join(projectDir, `${sessionId}.jsonl`),
    append: (file, text) => {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, text);
    },
    setBudget: (amount, period = "daily") => {
      const m = new BudgetManager(dbPath);
      m.setBudget(projectPath, amount, period);
      m.close();
    },
  };
}
