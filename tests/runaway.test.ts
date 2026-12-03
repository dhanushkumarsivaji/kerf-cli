import { describe, it, expect } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  detectCacheCollapse,
  detectCostSpike,
  detectRepeatedCall,
  detectRunaway,
  toolSignature,
} from "../src/guard/runaway.js";
import type { TurnStat } from "../src/guard/spendIndex.js";
import { runHook } from "../src/hooks/handlers.js";
import { assistantLine, makeSandbox, type Sandbox } from "./helpers/transcripts.js";

const turn = (c: number, prompt = 50_000, cacheRatio = 0.9): TurnStat => ({
  c,
  i: Math.round(prompt * (1 - cacheRatio)),
  r: Math.round(prompt * cacheRatio),
  w: 0,
});
const repeat = <T>(n: number, x: T): T[] => Array.from({ length: n }, () => x);

describe("cost_spike rule", () => {
  it("fires when the last 3 turns each cost > 5x the usual turn", () => {
    const f = detectCostSpike([...repeat(10, turn(0.05)), ...repeat(3, turn(0.6))]);
    expect(f?.rule).toBe("cost_spike");
    expect(f?.message).toMatch(/12x this session's usual \$0\.05/);
  });

  it("ignores a single expensive turn (false positive: one big file read)", () => {
    expect(detectCostSpike([...repeat(10, turn(0.05)), turn(2), turn(0.05), turn(0.05)])).toBeNull();
  });

  it("ignores spikes that are tiny in dollars", () => {
    expect(detectCostSpike([...repeat(10, turn(0.01)), ...repeat(3, turn(0.2))])).toBeNull();
  });

  it("needs enough history", () => {
    expect(detectCostSpike([...repeat(4, turn(0.05)), ...repeat(3, turn(0.6))])).toBeNull();
  });
});

describe("repeated_call rule", () => {
  const a = toolSignature("Bash", { command: "npm test" });
  const edit = (n: number): string => toolSignature("Edit", { file_path: "src/x.ts", old_string: `v${n}` });

  it("fires on 5 identical calls in a row", () => {
    expect(detectRepeatedCall(repeat(5, a))?.message).toMatch(/5 times in a row/);
  });

  it("fires on 10 identical calls in the last 20", () => {
    const calls = Array.from({ length: 20 }, (_, n) => (n % 2 === 1 ? a : edit(n))); // ends on the repeated call
    expect(detectRepeatedCall(calls)?.message).toMatch(/10 of the last 20/);
  });

  it("does not fire on a normal test-edit loop (false positive)", () => {
    // npm test, edit, edit, npm test, ... : the test command repeats but work is progressing.
    const calls: string[] = [];
    for (let n = 0; n < 7; n++) calls.push(a, edit(n * 2), edit(n * 2 + 1));
    expect(detectRepeatedCall(calls)).toBeNull();
  });

  it("does not fire on 4 identical calls", () => {
    expect(detectRepeatedCall(repeat(4, a))).toBeNull();
  });

  it("treats different inputs as different calls", () => {
    expect(toolSignature("Read", { file_path: "a" })).not.toBe(toolSignature("Read", { file_path: "b" }));
  });
});

describe("cache_collapse rule", () => {
  it("fires when cache hits stay near zero for 3 large turns after being high", () => {
    const f = detectCacheCollapse([...repeat(8, turn(0.05, 50_000, 0.9)), ...repeat(3, turn(0.3, 50_000, 0))]);
    expect(f?.rule).toBe("cache_collapse");
  });

  it("ignores one cold turn after a pause, when the cache recovers (false positive)", () => {
    const turns = [...repeat(8, turn(0.05, 50_000, 0.9)), turn(0.3, 50_000, 0), turn(0.05, 50_000, 0.9), turn(0.05, 50_000, 0.9)];
    expect(detectCacheCollapse(turns)).toBeNull();
  });

  it("ignores small prompts", () => {
    expect(detectCacheCollapse([...repeat(8, turn(0.01, 5_000, 0.9)), ...repeat(3, turn(0.01, 5_000, 0))])).toBeNull();
  });

  it("ignores sessions that never used the cache", () => {
    expect(detectCacheCollapse(repeat(12, turn(0.3, 50_000, 0)))).toBeNull();
  });
});

describe("detectRunaway on a healthy session", () => {
  it("returns nothing", () => {
    const turns = Array.from({ length: 30 }, (_, n) => turn(0.03 + (n % 5) * 0.01));
    const calls = Array.from({ length: 30 }, (_, n) => toolSignature("Read", { file_path: `f${n}.ts` }));
    expect(detectRunaway(turns, calls)).toEqual([]);
  });
});

// ---- End to end through the PreToolUse hook, with fixture sessions ----

function setup(guard: Record<string, unknown>): { sb: Sandbox; env: Parameters<typeof runHook>[2]; statePath: string } {
  const sb = makeSandbox();
  writeFileSync(sb.configPath, JSON.stringify({ guard }));
  const statePath = join(sb.root, "kerf", "session-state.json");
  return { sb, env: { projectDir: sb.projectPath, deps: sb.deps(), sessionStatePath: statePath }, statePath };
}
const call = (sb: Sandbox, tool: string, input: unknown): string =>
  JSON.stringify({ session_id: "s1", transcript_path: sb.transcript("s1"), tool_name: tool, tool_input: input });
const ctx = (out: ReturnType<typeof runHook>): string | undefined =>
  (out.json?.hookSpecificOutput as Record<string, string> | undefined)?.additionalContext;

describe("soft landing (docs: additionalContext in hookSpecificOutput)", () => {
  it("is off by default and writes no state", () => {
    const { sb, env, statePath } = setup({ sessionMaxUsd: 10 });
    sb.append(sb.transcript("s1"), repeat(3, 0).map((_, n) => assistantLine(`m${n}`)).join("")); // $9 = 90%
    expect(runHook("pre-tool-use", call(sb, "Read", { file_path: "a" }), env).json).toBeNull();
    expect(existsSync(statePath)).toBe(false);
  });

  it("asks the model to wrap up once at the warning level, and again at 95%", () => {
    const { sb, env } = setup({ sessionMaxUsd: 10, softLanding: true });
    sb.append(sb.transcript("s1"), assistantLine("m1") + assistantLine("m2")); // $6 = 60%
    expect(runHook("pre-tool-use", call(sb, "Read", { file_path: "a" }), env).json).toBeNull();

    sb.append(sb.transcript("s1"), assistantLine("m3", { inputTokens: 700_000 })); // $8.10 = 81%
    const first = runHook("pre-tool-use", call(sb, "Read", { file_path: "b" }), { ...env, deps: env!.deps });
    expect(first.json!.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse" });
    expect(first.json!.hookSpecificOutput).not.toHaveProperty("permissionDecision");
    expect(ctx(first)).toMatch(/81% of its session limit.*wrapping up.*cheaper model/s);
    expect(first.json!.systemMessage).toMatch(/asked Claude to wrap up/);

    expect(runHook("pre-tool-use", call(sb, "Read", { file_path: "c" }), env).json).toBeNull(); // not repeated

    sb.append(sb.transcript("s1"), assistantLine("m4", { inputTokens: 500_000 })); // $9.60 = 96%
    expect(ctx(runHook("pre-tool-use", call(sb, "Read", { file_path: "d" }), env))).toMatch(/96%/);
  });
});

describe("runaway detection through the hook", () => {
  it("is off by default", () => {
    const { sb, env } = setup({});
    let out;
    for (let n = 0; n < 6; n++) out = runHook("pre-tool-use", call(sb, "Bash", { command: "curl x" }), env);
    expect(out!.json).toBeNull();
  });

  it("warn mode: tells the model once when the same call repeats", () => {
    const { sb, env } = setup({ runaway: { enabled: true, action: "warn" } });
    const outs = Array.from({ length: 7 }, () => runHook("pre-tool-use", call(sb, "Bash", { command: "curl x" }), env));
    expect(outs.slice(0, 4).every((o) => o.json === null)).toBe(true);
    expect(ctx(outs[4])).toMatch(/possible runaway: the same tool call ran 5 times in a row/);
    expect(outs[5].json).toBeNull(); // warned once per rule per session
  });

  it("block mode: denies the looping call", () => {
    const { sb, env } = setup({ runaway: { enabled: true, action: "block" } });
    let out;
    for (let n = 0; n < 5; n++) out = runHook("pre-tool-use", call(sb, "Bash", { command: "curl x" }), env);
    const hso = out!.json!.hookSpecificOutput as Record<string, string>;
    expect(hso.permissionDecision).toBe("deny");
    expect(hso.permissionDecisionReason).toMatch(/stuck in a loop/);
  });

  it("flags a cost spike from the session transcript", () => {
    const { sb, env } = setup({ runaway: { enabled: true, action: "warn" } });
    let text = "";
    for (let n = 0; n < 10; n++) text += assistantLine(`n${n}`, { inputTokens: 10_000 }); // $0.03 each
    for (let n = 0; n < 3; n++) text += assistantLine(`s${n}`, { inputTokens: 200_000 }); // $0.60 each
    sb.append(sb.transcript("s1"), text);
    expect(ctx(runHook("pre-tool-use", call(sb, "Read", { file_path: "x" }), env))).toMatch(/possible runaway: the last 3 turns/);
  });

  it("does not flag a healthy fixture session", () => {
    const { sb, env } = setup({ runaway: { enabled: true, action: "block" }, softLanding: true, sessionMaxUsd: 100 });
    let text = "";
    for (let n = 0; n < 20; n++) text += assistantLine(`n${n}`, { inputTokens: 10_000 + (n % 4) * 3_000 });
    sb.append(sb.transcript("s1"), text);
    for (let n = 0; n < 12; n++) {
      const tool = n % 3 === 0 ? ["Bash", { command: "npm test" }] : ["Edit", { file_path: "a.ts", old_string: String(n) }];
      expect(runHook("pre-tool-use", call(sb, tool[0] as string, tool[1]), env).json).toBeNull();
    }
  });
});
