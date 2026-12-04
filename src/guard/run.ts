import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { CLAUDE_PROJECTS, KERF_DIR, encodeClaudeProjectDir } from "../core/paths.js";
import { SpendIndex, listJsonl } from "./spendIndex.js";

/**
 * Per-run limits for `kerf guard`. A run records, at start, how much each
 * transcript in the project had already cost; run spend is everything added
 * since. The run file's path is passed to child processes as KERF_GUARD_RUN,
 * so kerf's PreToolUse hook (inherited by `claude`) can deny tool calls at the
 * limit before kerf has to stop the process.
 *
 * Note: any other Claude Code session working in the same project at the same
 * time is counted too (the run can only over-count, never under-count).
 */

export const RUN_ENV = "KERF_GUARD_RUN";
export const RUNS_DIR = join(KERF_DIR, "runs");

export interface RunState {
  id: string;
  maxUsd: number;
  /** Working directory of the run (the Claude Code project). */
  cwd: string;
  startedAt: string;
  /** Transcript cost already counted per file when the run started. */
  baseline: Record<string, number>;
}

export interface RunDeps {
  index?: SpendIndex;
  projectsDir?: string;
  runsDir?: string;
  /** Finished-run log (default ~/.kerf/guard-runs.jsonl). */
  runsLogPath?: string;
}

/** Transcripts in the project's Claude Code directory (case-insensitive match). */
function runTranscriptFiles(cwd: string, projectsDir: string): string[] {
  const encoded = encodeClaudeProjectDir(cwd).toLowerCase();
  let dirs: string[];
  try {
    dirs = readdirSync(projectsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.toLowerCase() === encoded)
      .map((e) => e.name);
  } catch {
    return [];
  }
  return dirs.flatMap((d) => listJsonl(join(projectsDir, d)));
}

export function startRun(maxUsd: number, cwd: string, deps: RunDeps = {}): { state: RunState; path: string } {
  const index = deps.index ?? new SpendIndex();
  const projectsDir = deps.projectsDir ?? CLAUDE_PROJECTS;
  const baseline: Record<string, number> = {};
  for (const f of runTranscriptFiles(cwd, projectsDir)) baseline[f] = index.update(f).total;
  index.save();
  const state: RunState = { id: randomUUID(), maxUsd, cwd, startedAt: new Date().toISOString(), baseline };
  const dir = deps.runsDir ?? RUNS_DIR;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${state.id}.json`);
  writeFileSync(path, JSON.stringify(state));
  return { state, path };
}

export function loadRun(path: string): RunState | null {
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as RunState;
  } catch {
    return null;
  }
}

export function endRun(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // ignore
  }
}

/** USD spent per transcript file since the run started (files with no new spend left out). */
export function runFileSpend(state: RunState, deps: RunDeps = {}): Record<string, number> {
  const index = deps.index ?? new SpendIndex();
  const projectsDir = deps.projectsDir ?? CLAUDE_PROJECTS;
  const out: Record<string, number> = {};
  for (const f of runTranscriptFiles(state.cwd, projectsDir)) {
    const d = Math.max(0, index.update(f).total - (state.baseline[f] ?? 0));
    if (d > 0) out[f] = d;
  }
  if (!deps.index) index.save();
  return out;
}

/** USD spent in the project's transcripts since the run started. */
export function runSpend(state: RunState, deps: RunDeps = {}): number {
  const index = deps.index ?? new SpendIndex();
  const projectsDir = deps.projectsDir ?? CLAUDE_PROJECTS;
  let total = 0;
  for (const f of runTranscriptFiles(state.cwd, projectsDir)) {
    total += Math.max(0, index.update(f).total - (state.baseline[f] ?? 0));
  }
  if (!deps.index) index.save();
  return total;
}
