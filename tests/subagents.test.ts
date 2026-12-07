import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UNKNOWN_AGENT_TYPE, readAgentType, sanitizeAgentType, subagentFileInfo } from "../src/core/subagents.js";
import { runMigrations } from "../src/db/migrations.js";
import { IngestService } from "../src/core/ingest.js";
import { ClaudeCodeAdapter } from "../src/adapters/claudeCode.js";
import { decodeProjectPath } from "../src/core/parser.js";
import { assistantLine } from "./helpers/transcripts.js";

// All names, ids and agent types below are made up.

describe("recognising sub-agent transcripts", () => {
  it("finds the parent session, project folder and run id (POSIX and Windows paths)", () => {
    expect(subagentFileInfo("/h/.claude/projects/-work-app/sess-1/subagents/agent-a1.jsonl")).toEqual({
      parentSessionId: "sess-1",
      projectDirName: "-work-app",
      agentId: "agent-a1",
    });
    expect(subagentFileInfo("C:\\h\\.claude\\projects\\C--work-app\\sess-2\\subagents\\agent-b2.jsonl")?.parentSessionId).toBe("sess-2");
    expect(subagentFileInfo("/h/.claude/projects/-work-app/sess-1.jsonl")).toBeNull();
    expect(subagentFileInfo("/h/.claude/projects/-work-app/sess-1/other/agent-a1.jsonl")).toBeNull();
  });

  it("agent type: cleaned, at most 60 characters, else unknown type", () => {
    expect(sanitizeAgentType("helper-alpha")).toBe("helper-alpha");
    expect(sanitizeAgentType("bad\u0007name\n")).toBe("badname");
    expect(sanitizeAgentType("x".repeat(100))).toHaveLength(60);
    expect(sanitizeAgentType("   ")).toBe(UNKNOWN_AGENT_TYPE);
    expect(sanitizeAgentType(42)).toBe(UNKNOWN_AGENT_TYPE);
    expect(sanitizeAgentType(undefined)).toBe(UNKNOWN_AGENT_TYPE);
  });

  it("reads only agentType from the metadata file; missing or broken metadata gives unknown type", () => {
    const d = mkdtempSync(join(tmpdir(), "kerf-sub-"));
    const t = join(d, "agent-a1.jsonl");
    expect(readAgentType(t)).toBe(UNKNOWN_AGENT_TYPE);
    writeFileSync(join(d, "agent-a1.meta.json"), JSON.stringify({ agentType: "helper-alpha", description: "free text kerf ignores" }));
    expect(readAgentType(t)).toBe("helper-alpha");
    writeFileSync(join(d, "agent-a1.meta.json"), "{ broken");
    expect(readAgentType(t)).toBe(UNKNOWN_AGENT_TYPE);
    writeFileSync(join(d, "agent-a1.meta.json"), JSON.stringify({ agentType: 7 }));
    expect(readAgentType(t)).toBe(UNKNOWN_AGENT_TYPE);
  });
});

/** A synthetic Claude Code projects folder: one session with two sub-agent runs ($3 each, $3 main). */
function projects(withMeta = true): { root: string; main: string; a1: string; b2: string } {
  const root = mkdtempSync(join(tmpdir(), "kerf-proj-"));
  const projDir = join(root, "projects", "-work-app");
  const subDir = join(projDir, "sess-1", "subagents");
  mkdirSync(subDir, { recursive: true });
  const main = join(projDir, "sess-1.jsonl");
  const a1 = join(subDir, "agent-a1.jsonl");
  const b2 = join(subDir, "agent-b2.jsonl");
  writeFileSync(main, assistantLine("msg-main"));
  writeFileSync(a1, assistantLine("msg-a1"));
  writeFileSync(b2, assistantLine("msg-b2"));
  if (withMeta) writeFileSync(join(subDir, "agent-a1.meta.json"), JSON.stringify({ agentType: "helper-alpha" })); // b2 has none
  return { root, main, a1, b2 };
}

const fileOf = (path: string) => ({ filePath: path, tool: "claude-code" as const, size: statSync(path).size, modified: statSync(path).mtime.toISOString() });

describe("kerf sync attributes sub-agents to their parent session", () => {
  it("parent session id, real project, agent id and type", () => {
    const p = projects();
    const db = new Database(":memory:");
    runMigrations(db);
    const ingest = new IngestService(db);
    const adapter = new ClaudeCodeAdapter();
    for (const f of [p.main, p.a1, p.b2]) ingest.ingestFile(fileOf(f), adapter);
    const rows = db.prepare("SELECT message_id, session_id, project_path, agent_id, agent_type FROM messages ORDER BY message_id").all();
    const project = decodeProjectPath("-work-app");
    expect(rows).toEqual([
      { message_id: "msg-a1", session_id: "sess-1", project_path: project, agent_id: "agent-a1", agent_type: "helper-alpha" },
      { message_id: "msg-b2", session_id: "sess-1", project_path: project, agent_id: "agent-b2", agent_type: UNKNOWN_AGENT_TYPE },
      { message_id: "msg-main", session_id: "sess-1", project_path: project, agent_id: null, agent_type: null },
    ]);
    expect(db.prepare("SELECT session_id, total_cost_usd FROM sessions_meta").all()).toEqual([{ session_id: "sess-1", total_cost_usd: 9 }]);
    db.close();
  });
});

/**
 * A database as kerf 3.x / early 4.0 left it: migrations 1-5 only, with
 * sub-agent transcripts imported as their own sessions in a bogus project.
 */
function oldDatabase(p: ReturnType<typeof projects>, file?: string): Database.Database {
  const db = new Database(file ?? ":memory:");
  runMigrations(db, 5);
  const insert = db.prepare(
    `INSERT INTO messages (message_id, session_id, project_path, model, timestamp, input_tokens, cost_usd, source_file, tool)
     VALUES (?, ?, ?, 'claude-sonnet-4-6', ?, 1000000, ?, ?, 'claude-code')`,
  );
  const day = new Date().toISOString();
  insert.run("msg-main", "sess-1", decodeProjectPath("-work-app"), day, 3, p.main);
  insert.run("msg-a1", "agent-a1", decodeProjectPath("subagents"), day, 3, p.a1);
  insert.run("msg-b2", "agent-b2", decodeProjectPath("subagents"), day, 3, p.b2);
  // Session and daily summaries as the old code computed them (plain SQL: the v5 schema has no agent columns).
  db.exec(`
    INSERT INTO sessions_meta (session_id, project_path, first_message_at, last_message_at, message_count,
                               total_input_tokens, total_output_tokens, total_cache_read, total_cache_creation, total_cost_usd, models, tool)
    SELECT session_id, project_path, MIN(timestamp), MAX(timestamp), COUNT(*), SUM(input_tokens), SUM(output_tokens),
           SUM(cache_read_tokens), SUM(cache_creation_tokens), SUM(cost_usd), json_group_array(DISTINCT model), 'claude-code'
    FROM messages GROUP BY session_id;
    INSERT INTO daily_summaries (date, total_cost_usd, total_input_tokens, total_output_tokens, total_cache_read, total_cache_creation,
                                 message_count, session_count, model_breakdown, project_breakdown, tool_breakdown)
    SELECT date(timestamp), SUM(cost_usd), SUM(input_tokens), SUM(output_tokens), SUM(cache_read_tokens), SUM(cache_creation_tokens),
           COUNT(*), COUNT(DISTINCT session_id), '{}',
           (SELECT json_group_object(project_path, c) FROM (SELECT project_path, SUM(cost_usd) AS c FROM messages GROUP BY project_path)), '{}'
    FROM messages GROUP BY date(timestamp);
  `);
  return db;
}

function totals(db: Database.Database) {
  return {
    messages: (db.prepare("SELECT COUNT(*) AS n, SUM(cost_usd) AS c FROM messages").get() as { n: number; c: number }),
    daily: (db.prepare("SELECT SUM(total_cost_usd) AS c FROM daily_summaries").get() as { c: number }).c,
    sessions: (db.prepare("SELECT SUM(total_cost_usd) AS c FROM sessions_meta").get() as { c: number }).c,
  };
}

describe("migration 6 fixes wrongly imported sub-agent rows in place", () => {
  it("source files still present: parent session, real project, agent id and the type from metadata; totals unchanged", () => {
    const p = projects();
    const db = oldDatabase(p);
    const before = totals(db);
    runMigrations(db);
    expect(totals(db)).toEqual(before);
    expect(db.prepare("SELECT message_id, session_id, project_path, agent_id, agent_type FROM messages ORDER BY message_id").all()).toEqual([
      { message_id: "msg-a1", session_id: "sess-1", project_path: decodeProjectPath("-work-app"), agent_id: "agent-a1", agent_type: "helper-alpha" },
      { message_id: "msg-b2", session_id: "sess-1", project_path: decodeProjectPath("-work-app"), agent_id: "agent-b2", agent_type: UNKNOWN_AGENT_TYPE },
      { message_id: "msg-main", session_id: "sess-1", project_path: decodeProjectPath("-work-app"), agent_id: null, agent_type: null },
    ]);
    expect(db.prepare("SELECT session_id, total_cost_usd, message_count FROM sessions_meta").all()).toEqual([
      { session_id: "sess-1", total_cost_usd: 9, message_count: 3 },
    ]);
    const breakdown = JSON.parse((db.prepare("SELECT project_breakdown FROM daily_summaries").get() as { project_breakdown: string }).project_breakdown);
    expect(breakdown).toEqual({ [decodeProjectPath("-work-app")]: 9 });
    db.close();
  });

  it("source files gone: fixed from the recorded paths alone, type unknown; totals unchanged", () => {
    const p = projects();
    const db = oldDatabase(p);
    const before = totals(db);
    rmSync(join(p.root, "projects"), { recursive: true, force: true }); // deleted, like Claude Code's cleanup
    runMigrations(db);
    expect(totals(db)).toEqual(before);
    expect(db.prepare("SELECT DISTINCT session_id FROM messages").all()).toEqual([{ session_id: "sess-1" }]);
    expect(db.prepare("SELECT agent_type FROM messages WHERE agent_id IS NOT NULL").all()).toEqual([
      { agent_type: UNKNOWN_AGENT_TYPE },
      { agent_type: UNKNOWN_AGENT_TYPE },
    ]);
    db.close();
  });

  it("running it twice changes nothing more", () => {
    const p = projects();
    const db = oldDatabase(p);
    const before = totals(db);
    runMigrations(db);
    const once = db.prepare("SELECT * FROM messages ORDER BY message_id").all();
    runMigrations(db); // already applied: no-op
    expect(new IngestService(db).repairSubagentRows()).toEqual({ rows: 0, sessions: 0 }); // repair again directly
    expect(db.prepare("SELECT * FROM messages ORDER BY message_id").all()).toEqual(once);
    expect(totals(db)).toEqual(before);
    db.close();
  });

  it("a sub-agent message the parent already has is not counted twice", () => {
    const p = projects();
    const db = oldDatabase(p);
    db.prepare(
      `INSERT INTO messages (message_id, session_id, project_path, model, timestamp, cost_usd, source_file, tool)
       VALUES ('msg-a1', 'sess-1', ?, 'claude-sonnet-4-6', ?, 3, ?, 'claude-code')`,
    ).run(decodeProjectPath("-work-app"), new Date().toISOString(), p.main);
    runMigrations(db);
    expect((db.prepare("SELECT COUNT(*) AS n FROM messages WHERE message_id = 'msg-a1'").get() as { n: number }).n).toBe(1);
    db.close();
  });

  it("backs up a file database before changing rows", () => {
    const p = projects();
    const dir = mkdtempSync(join(tmpdir(), "kerf-bak-"));
    const file = join(dir, "kerf.db");
    oldDatabase(p, file).close();
    const db = new Database(file);
    runMigrations(db);
    db.close();
    const backups = readdirSync(dir).filter((f) => /^kerf\.db\.pre-v6-\d{8}-\d{6}\.bak$/.test(f));
    expect(backups).toHaveLength(1);
    const bak = new Database(join(dir, backups[0]), { readonly: true });
    expect(bak.prepare("SELECT session_id FROM messages WHERE message_id = 'msg-a1'").get()).toEqual({ session_id: "agent-a1" });
    bak.close();
    expect(existsSync(file)).toBe(true);
  });
});
