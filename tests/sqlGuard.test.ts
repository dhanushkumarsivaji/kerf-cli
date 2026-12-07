import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openReadOnlyDatabase, prepareReadOnly } from "../src/core/sqlGuard.js";
import { runMigrations } from "../src/db/migrations.js";
import { MCP_TOOLS, runTool } from "../src/mcp/tools.js";

function fileDb(): { path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "kerf-sql-"));
  const path = join(dir, "kerf.db");
  const rw = new Database(path);
  runMigrations(rw);
  rw.prepare(
    `INSERT INTO messages (message_id, session_id, project_path, model, timestamp, cost_usd, source_file, tool)
     VALUES ('m1', 's1', '/p', 'claude-opus-5-5', '2026-11-01T00:00:00Z', 2.5, 'x', 'claude-code')`,
  ).run();
  rw.close();
  return { path, dir };
}

describe("read-only SQL (finding G)", () => {
  it("rejects VACUUM INTO, which the old keyword guard let through, and writes no file", () => {
    const { path, dir } = fileDb();
    const db = openReadOnlyDatabase(path);
    const target = join(dir, "copy.db").replace(/\\/g, "/");
    expect(() => prepareReadOnly(db, `VACUUM INTO '${target}'`)).toThrow(/read-only.*not VACUUM/);
    expect(existsSync(target)).toBe(false);
    db.close();
  });

  it("rejects ATTACH", () => {
    const { path, dir } = fileDb();
    const db = openReadOnlyDatabase(path);
    expect(() => prepareReadOnly(db, `ATTACH DATABASE '${join(dir, "x.db")}' AS x`)).toThrow(/read-only/);
    db.close();
  });

  it("allows a SELECT with the word 'update' inside a string (old guard rejected it)", () => {
    const { path } = fileDb();
    const db = openReadOnlyDatabase(path);
    const rows = prepareReadOnly(db, "SELECT 'please update the docs' AS note, COUNT(*) AS n FROM messages").all();
    expect(rows).toEqual([{ note: "please update the docs", n: 1 }]);
    db.close();
  });

  it("allows WITH ... SELECT", () => {
    const { path } = fileDb();
    const db = openReadOnlyDatabase(path);
    const rows = prepareReadOnly(db, "WITH t AS (SELECT cost_usd FROM messages) SELECT SUM(cost_usd) AS c FROM t").all();
    expect(rows).toEqual([{ c: 2.5 }]);
    db.close();
  });

  it("a write that returns rows still fails: the connection itself is read-only", () => {
    const { path } = fileDb();
    const db = openReadOnlyDatabase(path);
    expect(db.readonly).toBe(true);
    const stmt = prepareReadOnly(db, "DELETE FROM messages RETURNING message_id"); // reader = true
    expect(() => stmt.all()).toThrow(/readonly/i);
    expect(db.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 1 });
    db.close();
  });

  it("rejects writes, schema changes and multiple statements", () => {
    const { path } = fileDb();
    const db = openReadOnlyDatabase(path);
    for (const sql of [
      "UPDATE messages SET cost_usd = 0",
      "INSERT INTO messages (message_id) VALUES ('x')",
      "DROP TABLE messages",
      "CREATE TABLE t (x)",
      "SELECT 1; DELETE FROM messages",
      "",
    ]) {
      expect(() => prepareReadOnly(db, sql), sql).toThrow();
    }
    db.close();
  });

  it("gives an actionable error when the database does not exist", () => {
    expect(() => openReadOnlyDatabase(join(tmpdir(), "nope", "kerf.db"))).toThrow(/kerf sync/);
  });

  it("every MCP tool works on a read-only connection", () => {
    const { path } = fileDb();
    const db = openReadOnlyDatabase(path);
    for (const tool of MCP_TOOLS) {
      const args = tool.name === "kerf_query" ? { sql: "SELECT 1 AS one" } : {};
      expect(() => runTool(db, tool.name, args), tool.name).not.toThrow();
    }
    db.close();
  });
});
