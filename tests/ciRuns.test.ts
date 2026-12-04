import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGuarded } from "../src/guard/runner.js";
import { readRunLog, programName, runSummaryMarkdown, type GuardRunRecord } from "../src/guard/runLog.js";
import { addGuardRuns, computeCiCost, renderCiMarkdown } from "../src/core/ciReporter.js";
import { runMigrations } from "../src/db/migrations.js";
import { samePath } from "../src/core/paths.js";
import { assistantLine, makeSandbox, type Sandbox } from "./helpers/transcripts.js";

/** A stand-in for `claude -p`: appends `count` $3 messages to a transcript, then exits with `code`. */
function fakeAgent(transcript: string, count: number, code = 0, extraArg = "do the thing with SECRET-PROMPT-TEXT"): string[] {
  const line = assistantLine("X").trim();
  const script = `
    const fs = require("fs");
    for (let i = 0; i < ${count}; i++) fs.appendFileSync(${JSON.stringify(transcript)}, ${JSON.stringify(line)}.replace('"X"', '"m' + i + '"') + "\\n");
    setTimeout(() => process.exit(${code}), 50);`;
  return [process.execPath, "-e", script, extraArg];
}

function setup(): Sandbox & { summary: string; log: string; deps: () => ReturnType<Sandbox["deps"]> & { runsDir: string; overridePath: string; runsLogPath: string } } {
  const sb = makeSandbox();
  mkdirSync(sb.projectPath, { recursive: true });
  const base = sb.deps;
  const log = join(sb.root, "kerf", "guard-runs.jsonl");
  return {
    ...sb,
    summary: join(sb.root, "step-summary.md"),
    log,
    deps: () => ({ ...base(), runsDir: join(sb.root, "kerf", "runs"), overridePath: join(sb.root, "kerf", "override.json"), runsLogPath: log }),
  };
}

const ciEnv = (sb: ReturnType<typeof setup>): NodeJS.ProcessEnv => ({ ...process.env, GITHUB_STEP_SUMMARY: sb.summary, GITHUB_HEAD_REF: "feature/ci" });

describe("kerf guard on GitHub Actions: job summary and run log", () => {
  it("a finished run: summary table and a log entry with spend per file", async () => {
    const sb = setup();
    const r = await runGuarded({ maxUsd: 10, command: fakeAgent(sb.transcript("ci1"), 2), cwd: sb.projectPath, pollMs: 20, deps: sb.deps(), stdio: "pipe", env: ciEnv(sb), log: () => {} });
    expect(r.exitCode).toBe(0);
    const md = readFileSync(sb.summary, "utf8");
    expect(md).toContain("### kerf guard run");
    expect(md).toContain("| Command | `node` |");
    expect(md).toContain("| Branch | `feature/ci` |");
    expect(md).toContain("| Limit | $10.00 |");
    expect(md).toContain("| Spent | $6.00 (kerf price table) |");
    expect(md).toContain("| Result | finished (exit 0) |");
    const [rec] = readRunLog(sb.log);
    expect(rec).toMatchObject({ branch: "feature/ci", program: "node", maxUsd: 10, result: "finished", exitCode: 0 });
    expect(rec.spentUsd).toBeCloseTo(6, 6);
    expect(Object.values(rec.files).reduce((a, b) => a + b, 0)).toBeCloseTo(6, 6);
  });

  it("never records the command's arguments (prompts can be secret)", async () => {
    const sb = setup();
    await runGuarded({ maxUsd: 10, command: fakeAgent(sb.transcript("ci2"), 1), cwd: sb.projectPath, pollMs: 20, deps: sb.deps(), stdio: "pipe", env: ciEnv(sb), log: () => {} });
    expect(readFileSync(sb.summary, "utf8")).not.toContain("SECRET-PROMPT-TEXT");
    expect(readFileSync(sb.log, "utf8")).not.toContain("SECRET-PROMPT-TEXT");
    expect(programName(["/usr/local/bin/claude.cmd", "-p", "x"])).toBe("claude");
  });

  it("a run stopped at the limit, and a run never started because a limit was reached", async () => {
    const sb = setup();
    const stopped = await runGuarded({ maxUsd: 5, command: fakeAgent(sb.transcript("ci3"), 4), cwd: sb.projectPath, pollMs: 20, graceMs: 200, deps: sb.deps(), stdio: "pipe", env: ciEnv(sb), log: () => {} });
    expect(stopped.stoppedAtLimit).toBe(true);
    expect(readFileSync(sb.summary, "utf8")).toContain("| Result | **stopped at the limit** |");
    writeFileSync(sb.configPath, JSON.stringify({ guard: { globalDailyMaxUsd: 1 } })); // already over today
    const blocked = await runGuarded({ maxUsd: 5, command: fakeAgent(sb.transcript("ci4"), 1), cwd: sb.projectPath, pollMs: 20, deps: sb.deps(), stdio: "pipe", env: ciEnv(sb), log: () => {} });
    expect(blocked.blockedBeforeStart).toBeDefined();
    expect(readFileSync(sb.summary, "utf8")).toContain("| Result | **not started: a limit was already reached** |");
  });

  it("outside GitHub Actions: no summary, and a run that spent nothing is not logged", async () => {
    const sb = setup();
    const env = { ...process.env };
    delete env.GITHUB_STEP_SUMMARY;
    await runGuarded({ maxUsd: 10, command: [process.execPath, "-e", "0"], cwd: sb.projectPath, pollMs: 20, deps: sb.deps(), stdio: "pipe", env, log: () => {} });
    expect(existsSync(sb.summary)).toBe(false);
    expect(existsSync(sb.log)).toBe(false);
  });

  it("summary cells cannot break the table", () => {
    const md = runSummaryMarkdown({ program: "x|y", branch: "a`b|c", maxUsd: 1, spentUsd: 0, exitCode: 0, result: "finished" } as GuardRunRecord);
    expect(md).toContain("| Command | `x y` |");
    expect(md).toContain("| Branch | `a b c` |");
  });
});

describe("kerf ci report includes guard runs, never twice", () => {
  const run = (files: Record<string, number>, over: Partial<GuardRunRecord> = {}): GuardRunRecord => ({
    id: "r1",
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    cwd: "/work/app",
    branch: "feature/ci",
    program: "claude",
    maxUsd: 10,
    spentUsd: Object.values(files).reduce((a, b) => a + b, 0),
    files,
    exitCode: 0,
    result: "finished",
    ...over,
  });
  const match = { branch: "feature/ci", project: "/work/app", since: null, samePath };

  function db(rows: Array<{ file: string; branch: string | null; cost: number }>): Database.Database {
    const d = new Database(":memory:");
    runMigrations(d);
    const ins = d.prepare(
      `INSERT INTO messages (message_id, session_id, project_path, model, timestamp, cost_usd, source_file, tool, git_branch)
       VALUES (?, 's', '/work/app', 'claude-sonnet-4-6', ?, ?, ?, 'claude-code', ?)`,
    );
    rows.forEach((r, i) => ins.run(`m${i}`, new Date().toISOString(), r.cost, r.file, r.branch));
    return d;
  }

  it("cloud runner with no transcripts in the database: the runs' spend is the total", () => {
    const d = db([]);
    const r = addGuardRuns(d, computeCiCost(d, { branch: "feature/ci", project: null, since: null }), [run({ "/t/a.jsonl": 2.5 })], match);
    expect(r.totalCostUsd).toBeCloseTo(2.5, 9);
    expect(r.guardRuns).toEqual({ runs: 1, costUsd: 2.5, addedUsd: 2.5 });
    expect(renderCiMarkdown(r)).toContain("kerf guard runs on this machine for this branch: 1, $2.50 (kerf price table); $2.50 of it was not in the database yet and is included in the total.");
  });

  it("transcripts already in the database for this branch are not added again", () => {
    const d = db([{ file: "/t/a.jsonl", branch: "feature/ci", cost: 2.5 }]);
    const base = computeCiCost(d, { branch: "feature/ci", project: null, since: null });
    const r = addGuardRuns(d, base, [run({ "/t/a.jsonl": 2.5 })], match);
    expect(r.totalCostUsd).toBeCloseTo(2.5, 9);
    expect(r.guardRuns?.addedUsd).toBe(0);
  });

  it("in the database under another branch (detached CI checkout): added, since the branch total misses it", () => {
    const d = db([{ file: "/t/a.jsonl", branch: "HEAD", cost: 2.5 }]);
    const r = addGuardRuns(d, computeCiCost(d, { branch: "feature/ci", project: null, since: null }), [run({ "/t/a.jsonl": 2.5 })], match);
    expect(r.totalCostUsd).toBeCloseTo(2.5, 9);
  });

  it("only runs for this branch, project and period count", () => {
    const d = db([]);
    const runs = [
      run({ "/t/a.jsonl": 1 }),
      run({ "/t/b.jsonl": 2 }, { branch: "main" }),
      run({ "/t/c.jsonl": 4 }, { cwd: "/other" }),
      run({ "/t/d.jsonl": 8 }, { startedAt: "2020-01-01T00:00:00Z" }),
    ];
    const r = addGuardRuns(d, computeCiCost(d, { branch: "feature/ci", project: null, since: "2026-01-01" }), runs, { ...match, since: "2026-01-01" });
    expect(r.guardRuns).toEqual({ runs: 1, costUsd: 1, addedUsd: 1 });
  });

  it("no runs: the result is unchanged", () => {
    const d = db([]);
    const base = computeCiCost(d, { branch: "feature/ci", project: null, since: null });
    expect(addGuardRuns(d, base, [], match)).toBe(base);
  });
});
