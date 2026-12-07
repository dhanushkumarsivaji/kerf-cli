import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import { KERF_DB_FILE } from "./paths.js";

/**
 * Read-only SQL for the CLI `query` command and the MCP server's `kerf_query`
 * tool. Two layers, neither based on keywords:
 *
 * 1. The database is opened with `readonly: true`, so SQLite itself refuses
 *    any write (including `INSERT … RETURNING`).
 * 2. A statement is only run if SQLite reports it returns rows
 *    (better-sqlite3 `stmt.reader`), which rejects `VACUUM INTO`, `ATTACH`,
 *    `DELETE` and every other non-query statement before it runs.
 *
 * The old keyword blocklist let `VACUUM INTO '…'` through and rejected a
 * SELECT that merely contained the word "update" inside a string.
 */

export class ReadOnlySqlError extends Error {}

/** Open kerf.db read-only. Throws an actionable error when it does not exist yet. */
export function openReadOnlyDatabase(path: string = KERF_DB_FILE): Database.Database {
  if (!existsSync(path)) {
    throw new Error(`No kerf database at ${path} yet. Run \`kerf sync\` first.`);
  }
  return new Database(path, { readonly: true, fileMustExist: true });
}

/**
 * Prepare one statement and make sure it only reads. Throws ReadOnlySqlError
 * (message contains "read-only") for anything else.
 */
export function prepareReadOnly(db: Database.Database, sql: string, label = "kerf query"): Database.Statement {
  if (sql.trim() === "") throw new ReadOnlySqlError(`${label} needs a SQL statement.`);
  let stmt: Database.Statement;
  try {
    stmt = db.prepare(sql);
  } catch (err) {
    throw new ReadOnlySqlError(`${label}: ${(err as Error).message}`);
  }
  if (!stmt.reader) {
    const verb = sql.trim().split(/\s+/)[0]?.toUpperCase() ?? "";
    throw new ReadOnlySqlError(
      `${label} is read-only: only statements that return rows (SELECT, WITH … SELECT) are allowed, not ${verb}.`,
    );
  }
  return stmt;
}
