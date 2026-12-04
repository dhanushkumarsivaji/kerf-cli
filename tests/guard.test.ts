import { describe, it, expect } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildSpawn, EXIT_LIMIT, isClaudePrint, runGuarded, withNativeBudget } from "../src/guard/runner.js";
import { startRun } from "../src/guard/run.js";
import { setOverride } from "../src/guard/override.js";
import { runHook } from "../src/hooks/handlers.js";
import { assistantLine, makeSandbox, type Sandbox } from "./helpers/transcripts.js";

/**
 * A fake headless agent: appends one $3 assistant message to a transcript
 * every `everyMs`, `count` times, then exits with `code`.
 */
function fakeAgent(transcript: string, count: number, everyMs: number, code = 0): string[] {
  const line = assistantLine("X").trim();
  const script = `
    const fs = require("fs");
    let i = 0;
    const t = setInterval(() => {
      fs.appendFileSync(${JSON.stringify(transcript)}, ${JSON.stringify(line)}.replace('"X"', '"m' + i + '"') + "\\n");
      if (++i >= ${count}) { clearInterval(t); setTimeout(() => process.exit(${code}), 50); }
    }, ${everyMs});`;
  return [process.execPath, "-e", script];
}

function guardDeps(sb: Sandbox): ReturnType<Sandbox["deps"]> & { runsDir: string; overridePath: string; runsLogPath: string } {
  return {
    ...sb.deps(),
    runsDir: join(sb.root, "kerf", "runs"),
    overridePath: join(sb.root, "kerf", "override.json"),
    runsLogPath: join(sb.root, "kerf", "guard-runs.jsonl"),
  };
}

function setup(): Sandbox {
  const sb = makeSandbox();
  mkdirSync(sb.projectPath, { recursive: true });
  return sb;
}

describe("native budget flag (docs: code.claude.com/docs/en/cli-reference)", () => {
  it("adds --max-budget-usd to claude -p runs only", () => {
    expect(withNativeBudget(["claude", "-p", "fix it"], 5)).toEqual({
      argv: ["claude", "--max-budget-usd", "5", "-p", "fix it"],
      added: true,
    });
    expect(withNativeBudget(["claude.cmd", "--print", "x"], 2).added).toBe(true);
    expect(withNativeBudget(["claude", "-p", "--max-budget-usd", "1", "x"], 5).added).toBe(false);
    expect(withNativeBudget(["claude"], 5).added).toBe(false); // interactive
    expect(withNativeBudget(["codex", "exec", "x"], 5).added).toBe(false);
    expect(isClaudePrint(["/usr/local/bin/claude", "-p"])).toBe(true);
  });
});

describe("Windows .cmd shims", () => {
  it("runs them through cmd.exe with every argument quoted and escaped", () => {
    const s = buildSpawn(["C:/npm/claude.cmd", "-p", "fix the bug & push", "100%"], { PATH: "" }, "win32");
    expect(s.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(s.windowsVerbatimArguments).toBe(true);
    expect(s.args[3]).toContain('^"fix^ the^ bug^ ^&^ push^"');
    expect(s.args[3]).toContain('^"100^%^"');
  });

  it("spawns other commands directly", () => {
    expect(buildSpawn(["node", "-v"], {}, "linux")).toEqual({ file: "node", args: ["-v"] });
  });
});

describe("kerf guard --max (run limit)", () => {
  it("lets a run under the limit finish and passes its exit code through", async () => {
    const sb = setup();
    const r = await runGuarded({
      maxUsd: 10,
      command: fakeAgent(sb.transcript("run1"), 2, 30, 7),
      cwd: sb.projectPath,
      pollMs: 20,
      deps: guardDeps(sb),
      stdio: "pipe",
      log: () => {},
    });
    expect(r.exitCode).toBe(7);
    expect(r.stoppedAtLimit).toBe(false);
    expect(r.spentUsd).toBeCloseTo(6, 6);
  });

  it("stops a run at the limit with exit code 3", async () => {
    const sb = setup();
    const logs: string[] = [];
    const r = await runGuarded({
      maxUsd: 5,
      command: fakeAgent(sb.transcript("run2"), 50, 40),
      cwd: sb.projectPath,
      pollMs: 20,
      graceMs: 500,
      deps: guardDeps(sb),
      stdio: "pipe",
      log: (l) => logs.push(l),
    });
    expect(r.exitCode).toBe(EXIT_LIMIT);
    expect(r.stoppedAtLimit).toBe(true);
    expect(r.spentUsd).toBeGreaterThanOrEqual(5);
    expect(r.spentUsd).toBeLessThan(50 * 3); // stopped long before the agent finished
    expect(logs.join("\n")).toMatch(/stopping .* of the \$5\.00 run limit/);
  }, 20_000);

  it("does not count spend from before the run started", async () => {
    const sb = setup();
    sb.append(sb.transcript("earlier"), assistantLine("old1") + assistantLine("old2"));
    const r = await runGuarded({
      maxUsd: 5,
      command: fakeAgent(sb.transcript("earlier"), 1, 10),
      cwd: sb.projectPath,
      pollMs: 20,
      deps: guardDeps(sb),
      stdio: "pipe",
      log: () => {},
    });
    expect(r.exitCode).toBe(0);
    expect(r.spentUsd).toBeCloseTo(3, 6);
  });

  it("refuses to start when the daily cap is already reached", async () => {
    const sb = setup();
    writeFileSync(sb.configPath, JSON.stringify({ guard: { globalDailyMaxUsd: 5 } }));
    sb.append(sb.transcript("today"), assistantLine("a") + assistantLine("b"));
    const logs: string[] = [];
    const r = await runGuarded({
      maxUsd: 100,
      command: [process.execPath, "-e", "process.exit(0)"],
      cwd: sb.projectPath,
      deps: guardDeps(sb),
      stdio: "pipe",
      log: (l) => logs.push(l),
    });
    expect(r.exitCode).toBe(EXIT_LIMIT);
    expect(r.blockedBeforeStart?.scope).toBe("global-daily");
    expect(logs[0]).toMatch(/not started: \$6\.00 of \$5\.00 daily cap.*kerf guard limits --daily/);
  });
});

describe("limits enforced by the PreToolUse hook", () => {
  const input = (sb: Sandbox, session: string): string =>
    JSON.stringify({ session_id: session, transcript_path: sb.transcript(session), cwd: sb.projectPath });

  it("session limit counts only this session", () => {
    const sb = setup();
    writeFileSync(sb.configPath, JSON.stringify({ guard: { sessionMaxUsd: 5 } }));
    sb.append(sb.transcript("other"), assistantLine("o1") + assistantLine("o2"));
    sb.append(sb.transcript("mine"), assistantLine("m1"));
    const env = { projectDir: sb.projectPath, deps: guardDeps(sb) };
    expect(runHook("pre-tool-use", input(sb, "mine"), env).json).toBeNull();
    sb.append(sb.transcript("mine"), assistantLine("m2"));
    const out = runHook("pre-tool-use", input(sb, "mine"), { ...env, deps: guardDeps(sb) });
    const reason = (out.json!.hookSpecificOutput as Record<string, string>).permissionDecisionReason;
    expect(reason).toMatch(/\$6\.00 of \$5\.00 session limit/);
    // Claude is not told how to lift its own limit; the user message says how.
    expect(reason).not.toMatch(/kerf guard/);
    expect(out.json!.systemMessage).toMatch(/kerf guard limits --session <usd>.*kerf guard allow/);
  });

  it("session limit includes sub-agent transcripts", () => {
    const sb = setup();
    writeFileSync(sb.configPath, JSON.stringify({ guard: { sessionMaxUsd: 5 } }));
    sb.append(sb.transcript("s"), assistantLine("m1"));
    sb.append(join(sb.projectDir, "s", "subagents", "agent-1.jsonl"), assistantLine("sub1"));
    expect(runHook("pre-tool-use", input(sb, "s"), { projectDir: sb.projectPath, deps: guardDeps(sb) }).json).not.toBeNull();
  });

  it("daily cap counts every project", () => {
    const sb = setup();
    writeFileSync(sb.configPath, JSON.stringify({ guard: { globalDailyMaxUsd: 5 } }));
    sb.append(sb.transcript("s"), assistantLine("m1"));
    sb.append(join(sb.projectsDir, "-other-project", "x.jsonl"), assistantLine("x1"));
    const out = runHook("pre-tool-use", input(sb, "s"), { projectDir: sb.projectPath, deps: guardDeps(sb) });
    expect((out.json!.hookSpecificOutput as Record<string, string>).permissionDecisionReason).toMatch(/daily cap/);
  });

  it("kerf guard allow lifts session/project/daily limits but not a run limit", () => {
    const sb = setup();
    const deps = guardDeps(sb);
    writeFileSync(sb.configPath, JSON.stringify({ guard: { sessionMaxUsd: 1 } }));
    sb.append(sb.transcript("s"), assistantLine("m1"));
    setOverride(30, undefined, deps.overridePath);
    expect(runHook("pre-tool-use", input(sb, "s"), { projectDir: sb.projectPath, deps }).json).toBeNull();

    const { path: runPath } = startRun(2, sb.projectPath, { ...deps, runsDir: deps.runsDir });
    sb.append(sb.transcript("s"), assistantLine("m2"));
    const out = runHook("pre-tool-use", input(sb, "s"), { projectDir: sb.projectPath, deps: { ...guardDeps(sb), runPath } });
    expect((out.json!.hookSpecificOutput as Record<string, string>).permissionDecisionReason).toMatch(/\$3\.00 of \$2\.00 run limit/);
  });

  it("an override for another session does not apply", () => {
    const sb = setup();
    const deps = guardDeps(sb);
    writeFileSync(sb.configPath, JSON.stringify({ guard: { sessionMaxUsd: 1 } }));
    sb.append(sb.transcript("s"), assistantLine("m1"));
    setOverride(30, "someone-else", deps.overridePath);
    expect(runHook("pre-tool-use", input(sb, "s"), { projectDir: sb.projectPath, deps }).json).not.toBeNull();
  });
});
