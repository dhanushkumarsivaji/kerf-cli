import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import dayjs from "dayjs";
import {
  GRACE_MS,
  checkTranscript,
  noTranscriptMessage,
  readTranscriptWatch,
  recentMissingTranscripts,
} from "../src/guard/transcriptWatch.js";
import { claudeConfigDir } from "../src/core/paths.js";
import { expensiveSessionFix, transcriptsCheck } from "../src/cli/commands/doctor.js";
import { FORCED_PERSISTENCE_NOTICE, needsForcedPersistence, runGuarded } from "../src/guard/runner.js";
import { nativeOnlySessions, saveNativeCost } from "../src/guard/nativeCost.js";
import { evaluateGuard, nativeOnlySpend } from "../src/guard/limits.js";
import { runHook } from "../src/hooks/handlers.js";
import { renderStatusline } from "../src/hooks/statusline.js";
import { runMigrations } from "../src/db/migrations.js";
import { IngestService } from "../src/core/ingest.js";
import { parseSessionFile } from "../src/core/parser.js";
import { assistantLine, makeSandbox, type Sandbox } from "./helpers/transcripts.js";

const T0 = new Date("2026-12-03T12:00:00Z");
const at = (ms: number): Date => new Date(T0.getTime() + ms);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

// ---------------------------------------------------------------- item 1
describe("1. detecting a live session with no transcript", () => {
  it("transcript exists: nothing recorded, no state file written", () => {
    const sb = makeSandbox();
    sb.append(sb.transcript("s1"), assistantLine("m1"));
    const r = checkTranscript({ sessionId: "s1", transcriptPath: sb.transcript("s1") }, { path: sb.noTranscriptPath, now: T0 });
    expect(r).toEqual({ missing: false, warnNow: false });
    expect(existsSync(sb.noTranscriptPath)).toBe(false);
  });

  it("missing file: allowed the documented write lag, confirmed after 30 s (hook, no cost known)", () => {
    const sb = makeSandbox();
    const input = { sessionId: "s1", transcriptPath: sb.transcript("s1"), projectPath: sb.projectPath };
    const o = { path: sb.noTranscriptPath };
    expect(checkTranscript(input, { ...o, now: T0 }).missing).toBe(false);
    expect(checkTranscript(input, { ...o, now: at(GRACE_MS - 1000) }).missing).toBe(false);
    expect(checkTranscript(input, { ...o, now: at(GRACE_MS) }).missing).toBe(true);
    expect(readTranscriptWatch(sb.noTranscriptPath).sessions.s1).toMatchObject({ confirmedAt: at(GRACE_MS).toISOString(), projectPath: sb.projectPath });
  });

  it("status line: only confirmed once Claude Code's own cost is above $0", () => {
    const sb = makeSandbox();
    const o = { path: sb.noTranscriptPath };
    const base = { sessionId: "s1", transcriptPath: sb.transcript("s1") };
    checkTranscript({ ...base, nativeUsd: 0 }, { ...o, now: T0 });
    expect(checkTranscript({ ...base, nativeUsd: 0 }, { ...o, now: at(60_000) }).missing).toBe(false);
    expect(checkTranscript({ ...base, nativeUsd: 0.02 }, { ...o, now: at(61_000) }).missing).toBe(true);
  });

  it("the user is told once per session", () => {
    const sb = makeSandbox();
    const input = { sessionId: "s1", transcriptPath: sb.transcript("s1") };
    const o = { path: sb.noTranscriptPath, markWarned: true };
    checkTranscript(input, { ...o, now: T0 });
    expect(checkTranscript(input, { ...o, now: at(GRACE_MS) }).warnNow).toBe(true);
    expect(checkTranscript(input, { ...o, now: at(GRACE_MS + 5000) })).toEqual({ missing: true, warnNow: false });
  });

  it("a transcript that appears later resolves the record; a lagging write leaves no trace", () => {
    const sb = makeSandbox();
    const o = { path: sb.noTranscriptPath };
    const s1 = { sessionId: "s1", transcriptPath: sb.transcript("s1") };
    const s2 = { sessionId: "s2", transcriptPath: sb.transcript("s2") };
    checkTranscript(s1, { ...o, now: T0 });
    checkTranscript(s1, { ...o, now: at(GRACE_MS) });
    checkTranscript(s2, { ...o, now: T0 });
    sb.append(sb.transcript("s1"), assistantLine("m1"));
    sb.append(sb.transcript("s2"), assistantLine("m2"));
    checkTranscript(s1, { ...o, now: at(GRACE_MS + 1000) });
    checkTranscript(s2, { ...o, now: at(5000) });
    const state = readTranscriptWatch(sb.noTranscriptPath);
    expect(state.sessions.s1.resolvedAt).toBeDefined();
    expect(state.sessions.s2).toBeUndefined();
    expect(recentMissingTranscripts(sb.noTranscriptPath)).toEqual([]);
  });

  it("PreToolUse hook: one systemMessage per session, naming the likely cause and the fix", () => {
    const sb = makeSandbox();
    // Seen 60 s ago, still no transcript.
    writeFileSync(
      sb.noTranscriptPath,
      JSON.stringify({ sessions: { s1: { sessionId: "s1", transcriptPath: sb.transcript("s1"), firstSeen: at(-60_000).toISOString(), lastSeen: at(-60_000).toISOString() } } }),
    );
    const stdin = JSON.stringify({ session_id: "s1", transcript_path: sb.transcript("s1"), cwd: sb.projectPath, tool_name: "Bash", tool_input: {} });
    const first = runHook("pre-tool-use", stdin, { projectDir: sb.projectPath, deps: sb.deps() });
    const msg = (first.json as { systemMessage: string }).systemMessage;
    expect(msg).toMatch(/not saving a transcript/);
    expect(msg).toMatch(/CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1/);
    expect(msg).toMatch(/started from inside another Claude Code session/);
    expect(runHook("pre-tool-use", stdin, { projectDir: sb.projectPath, deps: sb.deps() }).json).toBeNull();
  });

  it("names CLAUDE_CODE_SKIP_PROMPT_HISTORY when that is the cause", () => {
    expect(noTranscriptMessage({ CLAUDE_CODE_SKIP_PROMPT_HISTORY: "1" })).toMatch(/CLAUDE_CODE_SKIP_PROMPT_HISTORY=1 is set/);
  });

  it("status line shows it", () => {
    const sb = makeSandbox();
    writeFileSync(
      sb.noTranscriptPath,
      JSON.stringify({ sessions: { s1: { sessionId: "s1", transcriptPath: sb.transcript("s1"), firstSeen: at(-60_000).toISOString(), lastSeen: at(-60_000).toISOString() } } }),
    );
    const input = { session_id: "s1", transcript_path: sb.transcript("s1"), cwd: sb.projectPath, cost: { total_cost_usd: 0.3 } };
    expect(renderStatusline(input, { deps: sb.deps(), projectDir: sb.projectPath })).toBe("kerf $0.30 this session · native · no transcript");
  });
});

// ---------------------------------------------------------------- item 2
describe("2. kerf doctor: Transcripts", () => {
  const claudeDir = join(homedir(), ".claude");

  it("all fine: says where transcripts are read from", () => {
    const c = transcriptsCheck([], {}, claudeDir);
    expect(c).toMatchObject({ status: "ok", message: `reading transcripts from ${claudeDir}` });
  });

  it("lists recent sessions with no transcript, with the native cost", () => {
    const c = transcriptsCheck(
      [{ sessionId: "abcdef123456", transcriptPath: "x", projectPath: "/w/app", firstSeen: "", lastSeen: "", confirmedAt: "", nativeUsd: 1.5 }],
      {},
      claudeDir,
    );
    expect(c.status).toBe("warn");
    expect(c.message).toMatch(/1 session\(s\) in the last 7 days saved no transcript: abcdef12 in \/w\/app \$1\.50 \(native\)/);
    expect(c.fix).toMatch(/normal terminal/);
  });

  it("warns about this shell's environment", () => {
    expect(transcriptsCheck([], { CLAUDE_CODE_SKIP_PROMPT_HISTORY: "1" }, claudeDir).message).toMatch(/SKIP_PROMPT_HISTORY=1 is set/);
    const child = transcriptsCheck([], { CLAUDE_CODE_CHILD_SESSION: "1" }, claudeDir);
    expect(child.status).toBe("warn");
    expect(child.message).toMatch(/started from inside a Claude Code session/);
    expect(child.fix).toMatch(/appears in claude --resume/);
    expect(transcriptsCheck([], { CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: "1" }, claudeDir).status).toBe("ok");
  });

  it("a missing transcript in a nested shell gets the nested-shell fix once", () => {
    const missing = [{ sessionId: "abcdef123456", transcriptPath: "x", projectPath: "/w/app", firstSeen: "", lastSeen: "", confirmedAt: "", nativeUsd: 1.5 }];
    const c = transcriptsCheck(missing, { CLAUDE_CODE_CHILD_SESSION: "1" }, claudeDir);
    expect(c.message).toMatch(/saved no transcript/);
    expect(c.message).toMatch(/CHILD_SESSION/);
    expect(c.fix).toBe("use a normal terminal, or set CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1 (the session then also appears in claude --resume)");
    const both = transcriptsCheck(missing, { CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_CODE_SKIP_PROMPT_HISTORY: "1" }, claudeDir);
    expect(both.fix).toBe(
      "unset CLAUDE_CODE_SKIP_PROMPT_HISTORY; or use a normal terminal, or set CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1 (the session then also appears in claude --resume)",
    );
  });

  it("a session over $50 points at kerf status, not the removed efficiency command", () => {
    expect(expensiveSessionFix("abcdef123456")).toBe("kerf status abcdef123456");
  });

  it("reports CLAUDE_CONFIG_DIR and CLAUDE_CODE_PROJECT_DIR_NAME", () => {
    const c = transcriptsCheck([], { CLAUDE_CONFIG_DIR: "/cfg", CLAUDE_CODE_PROJECT_DIR_NAME: "shared" }, "/cfg");
    expect(c.message).toMatch(/reading transcripts from \/cfg \(CLAUDE_CONFIG_DIR\)/);
    expect(c.message).toMatch(/CLAUDE_CODE_PROJECT_DIR_NAME=shared/);
  });
});

// ---------------------------------------------------------------- item 3
describe("3. CLAUDE_CONFIG_DIR", () => {
  it("defaults to ~/.claude and honours CLAUDE_CONFIG_DIR", () => {
    expect(claudeConfigDir({})).toBe(join(homedir(), ".claude"));
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "  " })).toBe(join(homedir(), ".claude"));
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "/srv/claude" })).toBe(resolve("/srv/claude"));
  });

  it("every transcript, settings and CLAUDE.md path follows it", async () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/srv/claude");
    vi.resetModules();
    const paths = await import("../src/core/paths.js");
    const config = await import("../src/core/config.js");
    expect(paths.CLAUDE_PROJECTS).toBe(join(resolve("/srv/claude"), "projects"));
    expect(config.CLAUDE_PROJECTS_DIR).toBe(join(resolve("/srv/claude"), "projects"));
    expect(config.CLAUDE_SETTINGS_GLOBAL).toBe(join(resolve("/srv/claude"), "settings.json"));
  });

  it("no source file hardcodes ~/.claude any more", async () => {
    const { readdirSync, statSync } = await import("node:fs");
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".ts") && /homedir\(\),\s*"\.claude"/.test(readFileSync(p, "utf-8")) && !p.endsWith("paths.ts")) offenders.push(p);
      }
    };
    walk(join(__dirname, "..", "src"));
    expect(offenders).toEqual([]);
  });
});

// ---------------------------------------------------------------- item 4
describe("4. kerf guard inside a Claude Code session", () => {
  it("only when started from inside a session, and not when already forced", () => {
    expect(needsForcedPersistence({})).toBe(false);
    expect(needsForcedPersistence({ CLAUDE_CODE_CHILD_SESSION: "1" })).toBe(true);
    expect(needsForcedPersistence({ CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: "1" })).toBe(false);
  });

  it("sets CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1 for the command and prints one line", async () => {
    const sb = makeSandbox();
    mkdirSync(sb.projectPath, { recursive: true });
    const out = join(sb.root, "child-env.txt");
    const logs: string[] = [];
    const run = (env: NodeJS.ProcessEnv) =>
      runGuarded({
        maxUsd: 10,
        command: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(out)}, process.env.CLAUDE_CODE_FORCE_SESSION_PERSISTENCE || "unset")`],
        cwd: sb.projectPath,
        pollMs: 20,
        deps: { ...sb.deps(), runsDir: join(sb.root, "kerf", "runs"), overridePath: join(sb.root, "kerf", "override.json"), runsLogPath: join(sb.root, "kerf", "guard-runs.jsonl") },
        stdio: "pipe",
        env,
        log: (l) => logs.push(l),
      });
    await run({ ...process.env, CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: "" });
    expect(readFileSync(out, "utf-8")).toBe("1");
    expect(logs.filter((l) => l === FORCED_PERSISTENCE_NOTICE)).toHaveLength(1);
    expect(FORCED_PERSISTENCE_NOTICE).toMatch(/claude --resume/);

    logs.length = 0;
    const clean = { ...process.env };
    delete clean.CLAUDE_CODE_CHILD_SESSION;
    delete clean.CLAUDE_CODE_FORCE_SESSION_PERSISTENCE;
    await run(clean);
    expect(readFileSync(out, "utf-8")).toBe("unset");
    expect(logs).not.toContain(FORCED_PERSISTENCE_NOTICE);
  });
});

// ---------------------------------------------------------------- item 5
describe("5. sessions with no transcript count by Claude Code's own figure, never twice", () => {
  function nativeSession(sb: Sandbox, sessionId: string, usd: number, atIso = new Date().toISOString()): void {
    saveNativeCost({ sessionId, usd, transcriptPath: sb.transcript(sessionId), projectPath: sb.projectPath, model: "claude-haiku-5-5", at: atIso }, sb.nativeDir);
  }

  it("native-only means: native figure saved and no transcript on disk", () => {
    const sb = makeSandbox();
    nativeSession(sb, "a", 1);
    nativeSession(sb, "b", 2);
    sb.append(sb.transcript("b"), assistantLine("m1"));
    expect(nativeOnlySessions(sb.nativeDir).map((n) => n.sessionId)).toEqual(["a"]);
  });

  it("project budget and daily cap add native-only sessions, labelled price table + native", () => {
    const sb = makeSandbox();
    sb.setBudget(10, "daily");
    writeFileSync(sb.configPath, JSON.stringify({ guard: { globalDailyMaxUsd: 20 } }));
    sb.append(sb.transcript("t1"), assistantLine("m1")); // $3 from a transcript
    nativeSession(sb, "n1", 1.25); // no transcript
    const r = evaluateGuard({ projectPath: sb.projectPath }, sb.deps());
    expect(r.limits.find((l) => l.scope === "project")).toMatchObject({ spent: 4.25, source: "price table + native" });
    expect(r.limits.find((l) => l.scope === "global-daily")).toMatchObject({ spent: 4.25, source: "price table + native" });
  });

  it("once the transcript appears it replaces the native figure: counted once", () => {
    const sb = makeSandbox();
    sb.setBudget(10, "daily");
    nativeSession(sb, "n1", 3.1);
    const before = evaluateGuard({ projectPath: sb.projectPath }, sb.deps()).limits[0];
    expect(before).toMatchObject({ spent: 3.1, source: "price table + native" });
    sb.append(sb.transcript("n1"), assistantLine("m1")); // the same session, $3 by the price table
    const after = evaluateGuard({ projectPath: sb.projectPath }, sb.deps()).limits[0];
    expect(after).toMatchObject({ spent: 3, source: "price table" });
  });

  it("only counts sessions for this project and in the period", () => {
    const sb = makeSandbox();
    saveNativeCost({ sessionId: "other", usd: 5, transcriptPath: join(sb.root, "elsewhere", "other.jsonl"), projectPath: "/somewhere/else", at: new Date().toISOString() }, sb.nativeDir);
    nativeSession(sb, "old", 7, "2020-01-01T00:00:00Z");
    utimesSync(join(sb.nativeDir, "old.json"), new Date("2020-01-01"), new Date("2020-01-01"));
    nativeSession(sb, "mine", 2);
    const today = dayjs().format("YYYY-MM-DD"); // local day, as kerf counts days (not the UTC date)
    expect(nativeOnlySpend({ sinceDay: today, transcriptDir: sb.projectDir, projectPath: sb.projectPath }, sb.nativeDir)).toBe(2);
    expect(nativeOnlySpend({ sinceDay: today }, sb.nativeDir)).toBe(7); // all projects: other ($5) + mine ($2); the 2020 session is outside the period
  });

  it("history: kerf sync keeps one native row, updates it, then swaps it for the transcript; the session is never counted twice", () => {
    const sb = makeSandbox();
    const db = new Database(":memory:");
    runMigrations(db);
    const ingest = new IngestService(db);
    const total = (): number => (db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM messages WHERE session_id = 'n1'").get() as { c: number }).c;
    const meta = (): { total_cost_usd: number; cost_source: string } | undefined =>
      db.prepare("SELECT total_cost_usd, cost_source FROM sessions_meta WHERE session_id = 'n1'").get() as { total_cost_usd: number; cost_source: string } | undefined;

    nativeSession(sb, "n1", 1.5);
    expect(ingest.ingestNativeOnly(sb.nativeDir)).toEqual({ upserted: 1, removed: 0 });
    expect(total()).toBeCloseTo(1.5);
    expect(meta()).toMatchObject({ total_cost_usd: 1.5, cost_source: "native" });

    nativeSession(sb, "n1", 2.75); // the session keeps spending
    ingest.ingestNativeOnly(sb.nativeDir);
    ingest.ingestNativeOnly(sb.nativeDir); // repeated syncs change nothing
    expect(total()).toBeCloseTo(2.75);
    expect((db.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = 'n1'").get() as { n: number }).n).toBe(1);

    // The transcript appears (e.g. the user restarted with persistence on); sync ingests it.
    sb.append(sb.transcript("n1"), assistantLine("m1")); // $3 by the price table
    ingest.writeSession(parseSessionFile(sb.transcript("n1")), sb.projectPath, "claude-code", sb.transcript("n1"));
    expect(ingest.ingestNativeOnly(sb.nativeDir)).toEqual({ upserted: 0, removed: 1 });
    expect(total()).toBeCloseTo(3);
    expect(meta()).toMatchObject({ total_cost_usd: 3, cost_source: "price table" });
    expect((db.prepare("SELECT COUNT(*) AS n FROM messages WHERE cost_source = 'native'").get() as { n: number }).n).toBe(0);
    db.close();
  });

  it("transcript on disk but not ingested yet: the native row goes first, so it can briefly undercount but never double count", () => {
    const sb = makeSandbox();
    const db = new Database(":memory:");
    runMigrations(db);
    const ingest = new IngestService(db);
    nativeSession(sb, "n2", 4);
    ingest.ingestNativeOnly(sb.nativeDir);
    sb.append(sb.transcript("n2"), assistantLine("m1"));
    ingest.ingestNativeOnly(sb.nativeDir); // transcript exists: native row removed first
    expect(db.prepare("SELECT session_id FROM sessions_meta WHERE session_id = 'n2'").get()).toBeUndefined();
    ingest.writeSession(parseSessionFile(sb.transcript("n2")), sb.projectPath, "claude-code", sb.transcript("n2"));
    expect((db.prepare("SELECT SUM(cost_usd) AS c FROM messages WHERE session_id = 'n2'").get() as { c: number }).c).toBeCloseTo(3);
    db.close();
  });
});
