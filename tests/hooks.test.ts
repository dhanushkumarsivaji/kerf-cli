import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runHook } from "../src/hooks/handlers.js";
import { hookCommand, installHooks, isKerfHookCommand, removeHooks } from "../src/hooks/installer.js";
import { assistantLine, makeSandbox } from "./helpers/transcripts.js";
import { BudgetManager } from "../src/core/budgetManager.js";

function hookInput(sb: ReturnType<typeof makeSandbox>, sessionId = "s1"): string {
  return JSON.stringify({
    session_id: sessionId,
    transcript_path: sb.transcript(sessionId),
    cwd: sb.projectPath,
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "ls" },
  });
}

describe("PreToolUse hook (docs: code.claude.com/docs/en/hooks)", () => {
  it("allows silently when no limit is set", () => {
    const sb = makeSandbox();
    sb.append(sb.transcript("s1"), assistantLine("m1"));
    const out = runHook("pre-tool-use", hookInput(sb), { projectDir: sb.projectPath, deps: sb.deps() });
    expect(out).toEqual({ json: null, exitCode: 0 });
  });

  it("allows under the project budget", () => {
    const sb = makeSandbox();
    sb.setBudget(10);
    sb.append(sb.transcript("s1"), assistantLine("m1"));
    expect(runHook("pre-tool-use", hookInput(sb), { projectDir: sb.projectPath, deps: sb.deps() }).json).toBeNull();
  });

  it("denies with the documented JSON once the budget is reached", () => {
    const sb = makeSandbox();
    sb.setBudget(5);
    sb.append(sb.transcript("s1"), assistantLine("m1") + assistantLine("m2"));
    const out = runHook("pre-tool-use", hookInput(sb), { projectDir: sb.projectPath, deps: sb.deps() });
    expect(out.exitCode).toBe(0);
    const hso = out.json!.hookSpecificOutput as Record<string, string>;
    expect(hso.hookEventName).toBe("PreToolUse");
    expect(hso.permissionDecision).toBe("deny");
    expect(hso.permissionDecisionReason).toMatch(/\$6\.00 of \$5\.00 daily project budget \(120%, price table\)/);
    expect(hso.permissionDecisionReason).not.toMatch(/kerf guard|kerf init/); // no override commands for Claude
    expect(out.json!.systemMessage).toMatch(/kerf blocked a tool call: .*Raise it with `kerf guard limits --project <usd> --period daily`, or allow 30 minutes: kerf guard allow./);
  });

  it("sees a budget change right away (budget cache is invalidated)", () => {
    const sb = makeSandbox();
    sb.setBudget(100);
    sb.append(sb.transcript("s1"), assistantLine("m1") + assistantLine("m2"));
    const env = { projectDir: sb.projectPath, deps: sb.deps() };
    expect(runHook("pre-tool-use", hookInput(sb), env).json).toBeNull();
    sb.setBudget(5);
    expect(runHook("pre-tool-use", hookInput(sb), { ...env, deps: sb.deps() }).json).not.toBeNull();
  });

  it("only counts the current budget period", () => {
    const sb = makeSandbox();
    sb.setBudget(5, "daily");
    sb.append(sb.transcript("s1"), assistantLine("old", { timestamp: "2020-01-01T00:00:00Z" }) + assistantLine("m1"));
    expect(runHook("pre-tool-use", hookInput(sb), { projectDir: sb.projectPath, deps: sb.deps() }).json).toBeNull();
  });

  it("fails open on bad input and unknown events", () => {
    expect(runHook("pre-tool-use", "{not json")).toMatchObject({ json: null, exitCode: 0 });
    expect(runHook("pre-tool-use", "{not json").stderr).toMatch(/fail open/);
    expect(runHook("bogus", "{}")).toMatchObject({ json: null, exitCode: 0 });
  });
});

describe("Stop hook", () => {
  it("warns the user via systemMessage at the warning threshold, never blocks", () => {
    const sb = makeSandbox();
    sb.setBudget(7);
    sb.append(sb.transcript("s1"), assistantLine("m1") + assistantLine("m2")); // $6 of $7 = 86%
    const out = runHook("stop", hookInput(sb), { projectDir: sb.projectPath, deps: sb.deps() });
    expect(out.json).toEqual({ systemMessage: expect.stringMatching(/\$6\.00 of \$7\.00 daily project budget \(86%, price table\) used/) });
    expect(out.json).not.toHaveProperty("decision");
  });

  it("reports over-budget via systemMessage", () => {
    const sb = makeSandbox();
    sb.setBudget(5);
    sb.append(sb.transcript("s1"), assistantLine("m1") + assistantLine("m2"));
    const out = runHook("stop", hookInput(sb), { projectDir: sb.projectPath, deps: sb.deps() });
    expect(out.json!.systemMessage).toMatch(/over your limit/);
    expect(out.json).not.toHaveProperty("decision");
  });

  it("is quiet below the threshold", () => {
    const sb = makeSandbox();
    sb.setBudget(100);
    sb.append(sb.transcript("s1"), assistantLine("m1"));
    expect(runHook("stop", hookInput(sb), { projectDir: sb.projectPath, deps: sb.deps() }).json).toBeNull();
  });
});

describe("Notification hook", () => {
  it("appends one JSON line to the log", () => {
    const dir = mkdtempSync(join(tmpdir(), "kerf-log-"));
    const logPath = join(dir, "log.jsonl");
    runHook("notification", JSON.stringify({ session_id: "s1", message: "hi" }), { logPath });
    const line = JSON.parse(readFileSync(logPath, "utf-8").trim());
    expect(line).toMatchObject({ session_id: "s1", event: "notification", raw: { message: "hi" } });
  });
});

describe("installer", () => {
  function setup(existing?: unknown): { settingsPath: string; hookScriptPath: string; legacyHooksDir: string } {
    const dir = mkdtempSync(join(tmpdir(), "kerf-settings-"));
    const settingsPath = join(dir, ".claude", "settings.json");
    const hookScriptPath = join(dir, "node_modules", "kerf-cli", "dist", "hook.js");
    mkdirSync(join(dir, "node_modules", "kerf-cli", "dist"), { recursive: true });
    writeFileSync(hookScriptPath, "");
    if (existing !== undefined) {
      mkdirSync(join(dir, ".claude"), { recursive: true });
      writeFileSync(settingsPath, JSON.stringify(existing));
    }
    return { settingsPath, hookScriptPath, legacyHooksDir: join(dir, "legacy") };
  }
  const read = (p: string): { hooks?: Record<string, Array<{ hooks: Array<{ command: string; timeout?: number }> }>> } =>
    JSON.parse(readFileSync(p, "utf-8"));

  it("writes one node command per event, with a timeout", () => {
    const o = setup();
    installHooks({ ...o, enforceBudgets: true });
    const s = read(o.settingsPath);
    expect(Object.keys(s.hooks!).sort()).toEqual(["Notification", "PreToolUse", "Stop"]);
    const cmd = s.hooks!.PreToolUse[0].hooks[0];
    expect(cmd.command).toBe(hookCommand(o.hookScriptPath, "PreToolUse"));
    expect(cmd.command).toMatch(/^node ".*\/hook\.js" pre-tool-use$/);
    expect(cmd.command).not.toContain("\\");
    expect(cmd.command).not.toContain("npx");
    expect(cmd.timeout).toBe(15);
  });

  it("is safe to run twice", () => {
    const o = setup();
    installHooks({ ...o, enforceBudgets: true });
    installHooks({ ...o, enforceBudgets: true });
    const s = read(o.settingsPath);
    for (const event of ["Notification", "PreToolUse", "Stop"]) expect(s.hooks![event]).toHaveLength(1);
  });

  it("replaces legacy bash hooks and keeps other tools' hooks", () => {
    const o = setup({
      model: "opus",
      hooks: {
        Stop: [
          { matcher: "", hooks: [{ type: "command", command: "bash /home/me/.kerf/hooks/stop.sh" }] },
          { matcher: "", hooks: [{ type: "command", command: "my-linter --check" }] },
        ],
      },
    });
    mkdirSync(o.legacyHooksDir, { recursive: true });
    writeFileSync(join(o.legacyHooksDir, "stop.sh"), "#!/bin/bash");
    const r = installHooks(o);
    const s = read(o.settingsPath) as { model?: string } & ReturnType<typeof read>;
    expect(s.model).toBe("opus");
    const commands = s.hooks!.Stop.flatMap((g) => g.hooks.map((h) => h.command));
    expect(commands).toContain("my-linter --check");
    expect(commands.filter((c) => c.includes(".sh"))).toEqual([]);
    expect(r.installed).toContain("Stop (updated)");
    expect(existsSync(join(o.legacyHooksDir, "stop.sh"))).toBe(false);
    expect(existsSync(o.settingsPath + ".kerf-backup")).toBe(true);
  });

  it("removes only kerf hooks with --remove", () => {
    const o = setup({ hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "my-linter" }] }] } });
    installHooks({ ...o, enforceBudgets: true });
    const r = removeHooks(o);
    expect(r.removed.sort()).toEqual(["Notification", "PreToolUse", "Stop"]);
    expect(read(o.settingsPath).hooks).toEqual({ Stop: [{ matcher: "", hooks: [{ type: "command", command: "my-linter" }] }] });
    expect(removeHooks(o).removed).toEqual([]);
  });

  it("refuses to install from the npx cache, with a fix", () => {
    const o = setup();
    expect(() => installHooks({ ...o, hookScriptPath: "/home/me/.npm/_npx/abc/node_modules/kerf-cli/dist/hook.js" })).toThrow(
      /npm install -g kerf-cli/,
    );
  });

  it("explains invalid settings JSON instead of overwriting it", () => {
    const o = setup();
    mkdirSync(join(o.settingsPath, ".."), { recursive: true });
    writeFileSync(o.settingsPath, "{ oops");
    expect(() => installHooks(o)).toThrow(/not valid JSON.*kerf init again/);
    expect(readFileSync(o.settingsPath, "utf-8")).toBe("{ oops");
  });

  it("recognises kerf commands only", () => {
    expect(isKerfHookCommand('node "C:/Users/me/AppData/Roaming/npm/node_modules/kerf-cli/dist/hook.js" stop')).toBe(true);
    expect(isKerfHookCommand("bash /home/me/.kerf/hooks/pretool.sh")).toBe(true);
    expect(isKerfHookCommand("kerf hook stop")).toBe(true);
    expect(isKerfHookCommand("prettier --write")).toBe(false);
    expect(isKerfHookCommand('node "/x/other/dist/hook.js" stop')).toBe(false);
  });
});

/**
 * End-to-end: spawn the built dist/hook.js the way Claude Code does and record
 * how long a budget check takes. Skipped when the bundle has not been built
 * (CI builds before testing).
 */
const HOOK_JS = join(__dirname, "..", "dist", "hook.js");
/**
 * Target: < 100 ms over bare Node on a warm machine. `npm run test:bench` runs this file
 * alone and enforces that (KERF_BENCH_STRICT=1). Inside the parallel `npm test`, other
 * test files compete for the CPU, so only a loose sanity limit applies there.
 */
const LIMIT_MS = process.env.KERF_BENCH_STRICT ? (process.env.CI ? 150 : 100) : 400;

/** Measured rounds (after two warm-up rounds). */
const BENCH_ROUNDS = 15;

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * Robust start-up overhead. Each round times bare Node and each kerf entry
 * back to back, alternating the order between rounds, and the overhead is the
 * median of the per-round differences. Load that hits a whole round slows both
 * sides of that round's difference, and a load spike in a few rounds cannot
 * move the median, so the result neither goes negative nor fails on a busy
 * machine the way a single min-of-runs comparison did.
 */
function interleavedOverhead<K extends string>(
  run: (args: string[]) => { ms: number },
  cases: { bare: string[] } & Record<K, string[]>,
  rounds = BENCH_ROUNDS,
): { bare: number; overhead: Record<K, number> } & Record<K, number> {
  const names = Object.keys(cases).filter((k) => k !== "bare") as K[];
  const order: Array<"bare" | K> = ["bare", ...names];
  const times: Record<string, number[]> = Object.fromEntries(order.map((k) => [k, []]));
  for (let i = 0; i < rounds + 2; i++) {
    const roundOrder = i % 2 === 0 ? order : [...order].reverse();
    const round: Record<string, number> = {};
    for (const k of roundOrder) round[k] = run(cases[k as keyof typeof cases] as string[]).ms;
    if (i < 2) continue; // warm-up
    for (const k of order) times[k].push(round[k]);
  }
  const overhead = {} as Record<K, number>;
  const out = { bare: median(times.bare) } as { bare: number; overhead: Record<K, number> } & Record<K, number>;
  for (const k of names) {
    (out as Record<string, number>)[k] = median(times[k]);
    overhead[k] = median(times[k].map((t, i) => t - times.bare[i]!));
  }
  out.overhead = overhead;
  return out;
}
describe.skipIf(!existsSync(HOOK_JS))("dist/hook.js benchmark", () => {
  it("answers a PreToolUse budget check quickly", () => {
    const sb = makeSandbox();
    const home = sb.root;
    const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PROJECT_DIR: sb.projectPath };
    // Put a budget and a 2,000-message transcript where the hook will look.
    const kerfDb = join(home, ".kerf", "kerf.db");
    mkdirSync(join(home, ".kerf"), { recursive: true });
    const m = new BudgetManager(kerfDb);
    m.setBudget(sb.projectPath, 1_000_000, "daily");
    m.close();
    const projDir = join(home, ".claude", "projects", sb.projectPath.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(projDir, { recursive: true });
    const transcript = join(projDir, "s1.jsonl");
    // Repo rules on: a git checkout on a feature branch with a branch cap and a model
    // rule, so every call also reads .kerf.json, .git/HEAD and the per-branch spend.
    mkdirSync(join(sb.projectPath, ".git"), { recursive: true });
    writeFileSync(join(sb.projectPath, ".git", "HEAD"), "ref: refs/heads/feature/bench\n");
    writeFileSync(
      join(sb.projectPath, ".kerf.json"),
      JSON.stringify({
        version: 1,
        limits: { sessionUsd: 1_000_000, dailyUsd: 1_000_000, branches: [{ pattern: "feature/*", maxUsd: 1_000_000 }] },
        models: [{ model: "claude-fable-*", branches: "*", action: "block" }],
      }),
    );
    let text = "";
    for (let i = 0; i < 2000; i++) text += assistantLine(`m${i}`, { inputTokens: 1000, gitBranch: "feature/bench" });
    writeFileSync(transcript, text);
    const input = JSON.stringify({ session_id: "s1", transcript_path: transcript, cwd: sb.projectPath });

    const run = (args: string[]): { ms: number; stdout: string; stderr: string; status: number | null } => {
      const t = performance.now();
      const r = spawnSync(process.execPath, args, { input, env, encoding: "utf-8" });
      return { ms: performance.now() - t, stdout: r.stdout, stderr: r.stderr, status: r.status };
    };
    const cold = run([HOOK_JS, "pre-tool-use"]); // builds the spend index
    expect(cold.status, cold.stderr).toBe(0);
    expect(cold.stdout).toBe("");

    const result = interleavedOverhead(run, {
      bare: ["-e", ""],
      hook: [HOOK_JS, "pre-tool-use"],
      statusline: [HOOK_JS, "statusline"],
    });
    console.log(
      `[bench] ${BENCH_ROUNDS} interleaved rounds (medians): bare node ${result.bare.toFixed(0)} ms; ` +
        `hook ${result.hook.toFixed(0)} ms, kerf overhead ${result.overhead.hook.toFixed(0)} ms; ` +
        `status line ${result.statusline.toFixed(0)} ms, kerf overhead ${result.overhead.statusline.toFixed(0)} ms ` +
        `(cold first hook call ${cold.ms.toFixed(0)} ms)`,
    );
    // Target: < 100 ms on top of Node start-up; CI runners are noisier.
    expect(result.overhead.hook).toBeLessThan(LIMIT_MS);
    expect(result.overhead.statusline).toBeLessThan(LIMIT_MS);
  }, 180_000);
});

describe("benchmark method (interleaved medians)", () => {
  /** A simulated machine: bare Node ~200 ms, kerf adds `extra` ms, with heavy load spikes and drift. */
  function noisyMachine(extra: Record<string, number>, seed = 1) {
    let s = seed;
    const rand = (): number => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    let call = 0;
    return (args: string[]): { ms: number } => {
      call++;
      const drift = call * 2; // the machine slowly gets busier
      const spike = rand() < 0.15 ? 400 + rand() * 600 : 0; // 15% of calls hit a load spike
      const key = args[1] ?? "bare";
      return { ms: 200 + drift + spike + rand() * 20 + (extra[key] ?? 0) };
    };
  }

  it("recovers the true overhead despite spikes and drift, never negative", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const r = interleavedOverhead(noisyMachine({ "pre-tool-use": 30, statusline: 25 }, seed), {
        bare: ["-e", ""],
        hook: ["hook.js", "pre-tool-use"],
        statusline: ["hook.js", "statusline"],
      });
      expect(r.overhead.hook, `seed ${seed}`).toBeGreaterThan(10);
      expect(r.overhead.hook, `seed ${seed}`).toBeLessThan(60);
      expect(r.overhead.statusline, `seed ${seed}`).toBeGreaterThan(5);
      expect(r.overhead.statusline, `seed ${seed}`).toBeLessThan(55);
    }
  });

  it("median of an even and an odd list", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});
