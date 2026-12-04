import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { KERF_GUARD_RUNS_LOG } from "../core/paths.js";
import { currentBranch } from "./repoRules.js";

/**
 * Finished `kerf guard` runs, for cloud CI (Phase 3, option B).
 *
 * A CI runner has no developer transcripts, so `kerf ci report` used to show
 * $0 there. Headless agent runs on the runner (`kerf guard --max … -- claude -p …`)
 * do know their spend: each finished run is appended to
 * ~/.kerf/guard-runs.jsonl with its spend per transcript file, and when
 * GITHUB_STEP_SUMMARY is set (GitHub Actions) a short Markdown table is
 * appended to the job summary. `kerf ci report` adds the runs' spend that is
 * not already in kerf's database for the branch, so nothing is counted twice.
 *
 * Only the program name of the command is recorded (never its arguments,
 * which can hold prompts).
 */

export interface GuardRunRecord {
  id: string;
  startedAt: string;
  endedAt: string;
  cwd: string;
  branch: string | null;
  /** Program name only, e.g. "claude". */
  program: string;
  maxUsd: number;
  spentUsd: number;
  /** Spend per transcript file during the run (price table). */
  files: Record<string, number>;
  exitCode: number;
  result: "finished" | "stopped at limit" | "not started" | "could not start";
}

/** The branch for CI: the CI's own variables first (checkouts are often detached), then .git/HEAD. */
export function ciBranch(env: NodeJS.ProcessEnv, cwd: string): string | null {
  return env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || env.CI_COMMIT_REF_NAME || env.BRANCH_NAME || currentBranch(cwd);
}

/** The program name, without path, extension or anything unusual. */
export function programName(argv: string[]): string {
  const name = basename(argv[0] ?? "").replace(/\.(cmd|exe|bat|ps1)$/i, "");
  return name.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40) || "command";
}

export function appendRunLog(record: GuardRunRecord, path: string = KERF_GUARD_RUNS_LOG): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify(record) + "\n");
  } catch {
    // The run itself matters more than its log.
  }
}

export function readRunLog(path: string = KERF_GUARD_RUNS_LOG): GuardRunRecord[] {
  if (!existsSync(path)) return [];
  const out: GuardRunRecord[] = [];
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as GuardRunRecord;
      if (typeof r.spentUsd === "number" && typeof r.files === "object" && r.files !== null) out.push(r);
    } catch {
      // skip a damaged line
    }
  }
  return out;
}

function cell(text: string): string {
  return text.replace(/[`|\r\n]/g, " ").trim();
}

/** The Markdown block appended to the GitHub Actions job summary. */
export function runSummaryMarkdown(r: GuardRunRecord): string {
  const result =
    r.result === "finished"
      ? `finished (exit ${r.exitCode})`
      : r.result === "stopped at limit"
        ? "**stopped at the limit**"
        : r.result === "not started"
          ? "**not started: a limit was already reached**"
          : "could not start";
  return [
    "### kerf guard run",
    "",
    "| | |",
    "| --- | --- |",
    `| Command | \`${cell(r.program)}\` |`,
    `| Branch | ${r.branch ? `\`${cell(r.branch)}\`` : "(unknown)"} |`,
    `| Limit | $${r.maxUsd.toFixed(2)} |`,
    `| Spent | $${r.spentUsd.toFixed(2)} (kerf price table) |`,
    `| Result | ${result} |`,
    "",
  ].join("\n");
}

/** Append the run to the job summary when GITHUB_STEP_SUMMARY is set. Never throws. */
export function writeJobSummary(record: GuardRunRecord, env: NodeJS.ProcessEnv): boolean {
  const path = env.GITHUB_STEP_SUMMARY;
  if (!path) return false;
  try {
    appendFileSync(path, runSummaryMarkdown(record) + "\n");
    return true;
  } catch {
    return false;
  }
}
