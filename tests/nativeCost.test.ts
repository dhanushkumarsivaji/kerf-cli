import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  nativeCostFromStatusline,
  pruneNativeCosts,
  readNativeCost,
  saveNativeCost,
  type NativeCost,
} from "../src/guard/nativeCost.js";
import { describeLimit, evaluateGuard } from "../src/guard/limits.js";
import { runHook } from "../src/hooks/handlers.js";
import { renderStatusline } from "../src/hooks/statusline.js";
import { assistantLine, makeSandbox, type Sandbox } from "./helpers/transcripts.js";

const tmp = (): string => mkdtempSync(join(tmpdir(), "kerf-native-"));

/** Status line stdin as documented at code.claude.com/docs/en/statusline. */
function statusInput(sb: Sandbox, usd: number | undefined, sessionId = "s1"): Record<string, unknown> {
  return {
    session_id: sessionId,
    transcript_path: sb.transcript(sessionId),
    cwd: sb.projectPath,
    model: { id: "claude-opus-5-5", display_name: "Opus" },
    workspace: { current_dir: sb.projectPath, project_dir: sb.projectPath },
    ...(usd === undefined ? {} : { cost: { total_cost_usd: usd } }),
    fast_mode: false,
  };
}

function preToolUse(sb: Sandbox, sessionId = "s1"): string {
  return JSON.stringify({
    session_id: sessionId,
    transcript_path: sb.transcript(sessionId),
    cwd: sb.projectPath,
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "ls" },
  });
}

describe("reading Claude Code's own cost from status line input", () => {
  it("takes cost.total_cost_usd, the model and fast mode", () => {
    const sb = makeSandbox();
    const n = nativeCostFromStatusline(statusInput(sb, 1.25), new Date("2026-12-03T00:00:00Z"));
    expect(n).toEqual({
      sessionId: "s1",
      usd: 1.25,
      transcriptPath: sb.transcript("s1"),
      model: "claude-opus-5-5",
      fastMode: false,
      projectPath: sb.projectPath,
      at: "2026-12-03T00:00:00.000Z",
    });
  });

  it("returns null when the cost is missing or not a usable number", () => {
    const sb = makeSandbox();
    expect(nativeCostFromStatusline(statusInput(sb, undefined))).toBeNull();
    expect(nativeCostFromStatusline({ ...statusInput(sb, 1), cost: { total_cost_usd: -1 } })).toBeNull();
    expect(nativeCostFromStatusline({ ...statusInput(sb, 1), cost: { total_cost_usd: "1" } })).toBeNull();
    expect(nativeCostFromStatusline({ ...statusInput(sb, 1), cost: { total_cost_usd: Number.NaN } })).toBeNull();
    expect(nativeCostFromStatusline(null)).toBeNull();
  });

  it("refuses a session id that is not a plain id (no path tricks)", () => {
    const sb = makeSandbox();
    expect(nativeCostFromStatusline({ ...statusInput(sb, 1), session_id: "../../evil" })).toBeNull();
    expect(nativeCostFromStatusline({ ...statusInput(sb, 1), session_id: "a/b" })).toBeNull();
  });
});

describe("saving and reading the native cost file", () => {
  const n = (over: Partial<NativeCost> = {}): NativeCost => ({
    sessionId: "abc-123",
    usd: 2,
    transcriptPath: "/p/abc-123.jsonl",
    at: "2026-12-03T00:00:00Z",
    ...over,
  });

  it("round-trips per session and checks the transcript", () => {
    const dir = tmp();
    saveNativeCost(n(), dir);
    expect(readNativeCost("abc-123", "/p/abc-123.jsonl", dir)?.usd).toBe(2);
    expect(readNativeCost("abc-123", "/other/abc-123.jsonl", dir)).toBeNull();
    expect(readNativeCost("zzz", "/p/abc-123.jsonl", dir)).toBeNull();
    expect(readNativeCost(undefined, "/p/abc-123.jsonl", dir)).toBeNull();
  });

  it("ignores a corrupt file", () => {
    const dir = tmp();
    writeFileSync(join(dir, "abc-123.json"), "{not json");
    expect(readNativeCost("abc-123", "/p/abc-123.jsonl", dir)).toBeNull();
    writeFileSync(join(dir, "abc-123.json"), JSON.stringify({ ...n(), usd: "lots" }));
    expect(readNativeCost("abc-123", "/p/abc-123.jsonl", dir)).toBeNull();
  });

  it("does not rewrite the file when the figure has not changed", () => {
    const dir = tmp();
    saveNativeCost(n(), dir);
    const path = join(dir, "abc-123.json");
    const old = new Date("2026-01-01T00:00:00Z");
    utimesSync(path, old, old);
    saveNativeCost(n({ at: "2026-12-03T00:00:05Z" }), dir);
    expect(statSync(path).mtime.getTime()).toBe(old.getTime());
    saveNativeCost(n({ usd: 2.5 }), dir);
    expect(statSync(path).mtime.getTime()).not.toBe(old.getTime());
    expect(readdirSync(dir)).toEqual(["abc-123.json"]); // atomic write left no temp file
  });

  it("normal commands prune files older than 7 days once the transcript exists", () => {
    const dir = tmp();
    const transcript = join(dir, "old.jsonl");
    writeFileSync(transcript, "");
    saveNativeCost(n({ sessionId: "old", transcriptPath: transcript }), dir);
    saveNativeCost(n({ sessionId: "new", transcriptPath: transcript }), dir);
    const old = new Date("2026-11-01T00:00:00Z");
    utimesSync(join(dir, "old.json"), old, old);
    expect(pruneNativeCosts(dir, new Date("2026-12-03T00:00:00Z"))).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(["new.json", "old.jsonl"]);
    expect(pruneNativeCosts(join(dir, "missing"))).toBe(0);
  });

  it("a session with no transcript keeps its native figure for 45 days (monthly budgets)", () => {
    const dir = tmp();
    saveNativeCost(n({ sessionId: "month", transcriptPath: join(dir, "none-1.jsonl") }), dir);
    saveNativeCost(n({ sessionId: "ancient", transcriptPath: join(dir, "none-2.jsonl") }), dir);
    utimesSync(join(dir, "month.json"), new Date("2026-11-01T00:00:00Z"), new Date("2026-11-01T00:00:00Z"));
    utimesSync(join(dir, "ancient.json"), new Date("2026-10-01T00:00:00Z"), new Date("2026-10-01T00:00:00Z"));
    expect(pruneNativeCosts(dir, new Date("2026-12-03T00:00:00Z"))).toBe(1);
    expect(readdirSync(dir)).toEqual(["month.json"]);
  });
});

describe("session limit: max(native, price table), labelled with its source", () => {
  function setup(sessionMaxUsd = 5): Sandbox {
    const sb = makeSandbox();
    writeFileSync(sb.configPath, JSON.stringify({ guard: { sessionMaxUsd } }));
    sb.append(sb.transcript("s1"), assistantLine("m1")); // $3.00 by the price table
    return sb;
  }
  const saveNative = (sb: Sandbox, usd: number, sessionId = "s1"): void =>
    saveNativeCost({ sessionId, usd, transcriptPath: sb.transcript(sessionId), at: new Date().toISOString() }, sb.nativeDir);

  it("native higher than the price table: the hook blocks and says the native figure triggered it", () => {
    const sb = setup();
    saveNative(sb, 5.4);
    const out = runHook("pre-tool-use", preToolUse(sb), { projectDir: sb.projectPath, deps: sb.deps() });
    const hso = (out.json as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput;
    expect(hso.permissionDecision).toBe("deny");
    expect(hso.permissionDecisionReason).toContain("$5.40 of $5.00 session limit (108%, native)");
  });

  it("price table higher than native: the table figure is used and labelled", () => {
    const sb = setup(3);
    saveNative(sb, 1.0); // e.g. the status line has not updated since the last reply
    const out = runHook("pre-tool-use", preToolUse(sb), { projectDir: sb.projectPath, deps: sb.deps() });
    const hso = (out.json as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput;
    expect(hso.permissionDecisionReason).toContain("$3.00 of $3.00 session limit (100%, price table)");
    const l = evaluateGuard({ projectPath: sb.projectPath, sessionId: "s1", transcriptPath: sb.transcript("s1") }, sb.deps()).limits[0];
    expect(l).toMatchObject({ source: "price table", nativeUsd: 1, tableUsd: 3 });
  });

  it("native cost missing (claude -p, or another status line): falls back to the price table", () => {
    const sb = setup();
    const r = evaluateGuard({ projectPath: sb.projectPath, sessionId: "s1", transcriptPath: sb.transcript("s1") }, sb.deps());
    expect(r.limits[0]).toMatchObject({ spent: 3, source: "price table" });
    expect(r.limits[0].nativeUsd).toBeUndefined();
    expect(runHook("pre-tool-use", preToolUse(sb), { projectDir: sb.projectPath, deps: sb.deps() }).json).toBeNull();
  });

  it("a native figure saved for another session or transcript is ignored", () => {
    const sb = setup();
    saveNative(sb, 9, "s2");
    saveNativeCost({ sessionId: "s1", usd: 9, transcriptPath: join(sb.root, "elsewhere", "s1.jsonl"), at: "x" }, sb.nativeDir);
    const r = evaluateGuard({ projectPath: sb.projectPath, sessionId: "s1", transcriptPath: sb.transcript("s1") }, sb.deps());
    expect(r.limits[0]).toMatchObject({ spent: 3, source: "price table" });
  });

  it("other limits are always labelled price table", () => {
    const sb = setup();
    sb.setBudget(10, "daily");
    saveNative(sb, 4);
    const r = evaluateGuard({ projectPath: sb.projectPath, sessionId: "s1", transcriptPath: sb.transcript("s1") }, sb.deps());
    expect(r.limits.find((l) => l.scope === "project")?.source).toBe("price table");
    expect(r.limits.find((l) => l.scope === "session")?.source).toBe("native");
    expect(describeLimit(r.limits.find((l) => l.scope === "project")!)).toBe("$3.00 of $10.00 daily project budget (30%, price table)");
  });
});

describe("status line saves and shows the native cost", () => {
  it("saves cost.total_cost_usd for the hook and labels it native", () => {
    const sb = makeSandbox();
    sb.append(sb.transcript("s1"), assistantLine("m1")); // $3.00 by the price table
    expect(renderStatusline(statusInput(sb, 3.1), { deps: sb.deps(), projectDir: sb.projectPath })).toBe("kerf $3.10 this session · native");
    expect(readNativeCost("s1", sb.transcript("s1"), sb.nativeDir)?.usd).toBe(3.1);
  });

  it("with a session limit, the hook then sees the same native figure", () => {
    const sb = makeSandbox();
    writeFileSync(sb.configPath, JSON.stringify({ guard: { sessionMaxUsd: 3.05 } }));
    sb.append(sb.transcript("s1"), assistantLine("m1"));
    expect(renderStatusline(statusInput(sb, 3.1), { deps: sb.deps(), projectDir: sb.projectPath, color: false })).toBe(
      "kerf $3.10 / $3.05 session (102%) · native",
    );
    const out = runHook("pre-tool-use", preToolUse(sb), { projectDir: sb.projectPath, deps: sb.deps() });
    expect(JSON.stringify(out.json)).toContain("(102%, native)");
  });

  it("without cost in the input it uses the price table and saves nothing", () => {
    const sb = makeSandbox();
    sb.append(sb.transcript("s1"), assistantLine("m1"));
    expect(renderStatusline(statusInput(sb, undefined), { deps: sb.deps(), projectDir: sb.projectPath })).toBe("kerf $3.00 this session · price table");
    expect(existsSync(sb.nativeDir)).toBe(false);
  });

  it("a read-only native directory does not break the status line", () => {
    const sb = makeSandbox();
    mkdirSync(join(sb.root, "kerf"), { recursive: true });
    writeFileSync(sb.nativeDir, "not a directory");
    sb.append(sb.transcript("s1"), assistantLine("m1"));
    expect(renderStatusline(statusInput(sb, 3.1), { deps: sb.deps(), projectDir: sb.projectPath })).toBe("kerf $3.10 this session · native");
  });
});
