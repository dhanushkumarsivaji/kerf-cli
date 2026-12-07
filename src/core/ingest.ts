import type Database from "better-sqlite3";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { listNativeCosts } from "../guard/nativeCost.js";
import { UNKNOWN_AGENT_TYPE, readAgentType, subagentFileInfo } from "./subagents.js";
import { decodeProjectPath } from "./parser.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { KERF_OTEL_REQUESTS } from "./paths.js";
import { calculateMessageCost } from "./costCalculator.js";
import { isKnownModel } from "../pricing/registry.js";
import { getAdapters } from "../adapters/registry.js";
import type { IngestAdapter, AdapterSessionFile, ToolId } from "../adapters/types.js";
import type { ParsedSession } from "../types/jsonl.js";
import { loadExternalSessions } from "../adapters/external.js";
import { loadOtelSessions } from "../adapters/otel.js";

export interface IngestStats {
  filesProcessed: number;
  newMessages: number;
  durationMs: number;
}

export interface FileIngestResult {
  newMessages: number;
  skipped: boolean;
}

/**
 * IngestService — drives a set of adapters (Claude Code, Codex, …) to parse
 * their session files and writes them into the kerf SQLite analytics tables.
 * Tracks file size + mtime so it only processes files that changed since the
 * last sync. Adapters produce the normalized ParsedSession shape; this service
 * is tool-agnostic and stamps each row with the adapter's tool id.
 */
export class IngestService {
  private insertMessage: Database.Statement;
  private upsertSessionMeta: Database.Statement;
  private upsertIngestState: Database.Statement;
  private getIngestState: Database.Statement;
  private getSessionAggregate: Database.Statement;
  private deleteSummariesSince: Database.Statement;
  private insertDailySummary: Database.Statement;

  constructor(private db: Database.Database) {
    this.insertMessage = db.prepare(`
      INSERT OR IGNORE INTO messages (
        message_id, session_id, project_path, model, timestamp,
        input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
        cost_usd, source_file, tool, git_branch, agent_id, agent_type
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.upsertSessionMeta = db.prepare(`
      INSERT INTO sessions_meta (
        session_id, project_path, first_message_at, last_message_at,
        message_count, total_input_tokens, total_output_tokens,
        total_cache_read, total_cache_creation, total_cost_usd, models, tool, cost_source, last_synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(session_id) DO UPDATE SET
        project_path = excluded.project_path,
        cost_source = excluded.cost_source,
        first_message_at = excluded.first_message_at,
        last_message_at = excluded.last_message_at,
        message_count = excluded.message_count,
        total_input_tokens = excluded.total_input_tokens,
        total_output_tokens = excluded.total_output_tokens,
        total_cache_read = excluded.total_cache_read,
        total_cache_creation = excluded.total_cache_creation,
        total_cost_usd = excluded.total_cost_usd,
        models = excluded.models,
        tool = excluded.tool,
        last_synced_at = datetime('now')
    `);

    this.upsertIngestState = db.prepare(`
      INSERT INTO ingest_state (source_file, last_size, last_modified, message_count, last_ingested_at)
      VALUES (?, ?, ?, ?, datetime('now'))
      ON CONFLICT(source_file) DO UPDATE SET
        last_size = excluded.last_size,
        last_modified = excluded.last_modified,
        message_count = excluded.message_count,
        last_ingested_at = datetime('now')
    `);

    this.getIngestState = db.prepare(
      `SELECT last_size, last_modified FROM ingest_state WHERE source_file = ?`,
    );

    this.getSessionAggregate = db.prepare(`
      SELECT
        MIN(timestamp) as first_message_at,
        MAX(timestamp) as last_message_at,
        COUNT(*) as message_count,
        SUM(input_tokens) as total_input_tokens,
        SUM(output_tokens) as total_output_tokens,
        SUM(cache_read_tokens) as total_cache_read,
        SUM(cache_creation_tokens) as total_cache_creation,
        SUM(cost_usd) as total_cost_usd,
        json_group_array(DISTINCT model) as models,
        project_path,
        tool,
        CASE WHEN MAX(cost_source = 'native') = 1 THEN 'native' ELSE 'price table' END as cost_source
      FROM messages
      WHERE session_id = ?
      GROUP BY session_id
    `);

    this.deleteSummariesSince = db.prepare(`DELETE FROM daily_summaries WHERE date >= ?`);

    this.insertDailySummary = db.prepare(`
      INSERT INTO daily_summaries (
        date, total_cost_usd, total_input_tokens, total_output_tokens,
        total_cache_read, total_cache_creation, message_count, session_count,
        model_breakdown, project_breakdown, tool_breakdown
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  /**
   * Ingest a single session file via its adapter. Idempotent — if size+mtime
   * are unchanged since the last ingest, returns immediately.
   */
  ingestFile(file: AdapterSessionFile, adapter: IngestAdapter): FileIngestResult {
    const { filePath } = file;
    const lastModified = file.modified;
    const existing = this.getIngestState.get(filePath) as
      | { last_size: number; last_modified: string }
      | undefined;

    if (existing && existing.last_size === file.size && existing.last_modified === lastModified) {
      return { newMessages: 0, skipped: true };
    }

    const session = adapter.parseSession(file);
    if (!session) {
      return { newMessages: 0, skipped: true };
    }

    if (session.messages.length === 0) {
      this.upsertIngestState.run(filePath, file.size, lastModified, 0);
      return { newMessages: 0, skipped: false };
    }

    const projectPath = adapter.resolveProjectPath(file, session);
    const newMessages = this.writeSession(session, projectPath, adapter.id, filePath);

    this.upsertIngestState.run(filePath, file.size, lastModified, session.messages.length);
    return { newMessages, skipped: false };
  }

  /**
   * Insert a normalized session's messages and refresh its sessions_meta row,
   * stamping each row with the given tool id. Shared by the adapter ingest path
   * and bulk sources (external additions, OTel logs). Returns new message count.
   */
  writeSession(
    session: ParsedSession,
    projectPath: string,
    tool: string,
    sourceFile: string,
  ): number {
    const insertAll = this.db.transaction(() => {
      let inserted = 0;
      for (const msg of session.messages) {
        const cost = msg.totalCostUsd ?? calculateMessageCost(msg).totalCost;
        const result = this.insertMessage.run(
          msg.id,
          session.sessionId,
          projectPath,
          msg.model,
          msg.timestamp,
          msg.usage.input_tokens,
          msg.usage.output_tokens,
          msg.usage.cache_read_input_tokens,
          msg.usage.cache_creation_input_tokens,
          cost,
          sourceFile,
          tool,
          msg.gitBranch ?? null,
          msg.agentId ?? null,
          msg.agentId ? (msg.agentType ?? UNKNOWN_AGENT_TYPE) : null,
        );
        if (result.changes > 0) inserted++;
      }
      return inserted;
    });

    const newMessages = insertAll();
    this.refreshSessionMeta(session.sessionId);
    return newMessages;
  }

  /** Recompute a session's sessions_meta row from its messages. */
  private refreshSessionMeta(sessionId: string): void {
    const agg = this.getSessionAggregate.get(sessionId) as
      | {
          first_message_at: string;
          last_message_at: string;
          message_count: number;
          total_input_tokens: number;
          total_output_tokens: number;
          total_cache_read: number;
          total_cache_creation: number;
          total_cost_usd: number;
          models: string;
          project_path: string;
          tool: string;
          cost_source: string;
        }
      | undefined;

    if (agg) {
      this.upsertSessionMeta.run(
        sessionId,
        agg.project_path,
        agg.first_message_at,
        agg.last_message_at,
        agg.message_count,
        agg.total_input_tokens,
        agg.total_output_tokens,
        agg.total_cache_read,
        agg.total_cache_creation,
        agg.total_cost_usd,
        agg.models,
        agg.tool,
        agg.cost_source,
      );
    } else {
      this.db.prepare(`DELETE FROM sessions_meta WHERE session_id = ?`).run(sessionId);
    }
  }

  /**
   * Re-price messages that were stored at $0 because their model had no known
   * price at ingest time (for example after `kerf pricing update`). Only rows
   * with tokens and a now-known model are touched; session and daily totals
   * are recomputed for the affected sessions and dates.
   */
  repriceUnpriced(): { messages: number; sessions: number } {
    const rows = this.db
      .prepare(
        `SELECT id, session_id, model, timestamp, input_tokens, output_tokens,
                cache_read_tokens, cache_creation_tokens
         FROM messages
         WHERE cost_usd = 0
           AND (input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens) > 0`,
      )
      .all() as Array<{
      id: number;
      session_id: string;
      model: string;
      timestamp: string;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_creation_tokens: number;
    }>;
    const update = this.db.prepare(`UPDATE messages SET cost_usd = ? WHERE id = ?`);
    const sessions = new Set<string>();
    let earliest: string | null = null;
    let count = 0;
    const run = this.db.transaction(() => {
      for (const r of rows) {
        if (!isKnownModel(r.model)) continue;
        const cost = calculateMessageCost({
          id: String(r.id),
          sessionId: r.session_id,
          model: r.model,
          timestamp: r.timestamp,
          totalCostUsd: null,
          usage: {
            input_tokens: r.input_tokens,
            output_tokens: r.output_tokens,
            cache_read_input_tokens: r.cache_read_tokens,
            cache_creation_input_tokens: r.cache_creation_tokens,
          },
        }).totalCost;
        if (cost <= 0) continue;
        update.run(cost, r.id);
        sessions.add(r.session_id);
        const day = r.timestamp.slice(0, 10);
        if (earliest === null || day < earliest) earliest = day;
        count++;
      }
      for (const id of sessions) this.refreshSessionMeta(id);
    });
    run();
    if (earliest !== null) this.recomputeDailySummaries(earliest);
    return { messages: count, sessions: sessions.size };
  }

  /**
   * Ingest all session files across every available adapter, optionally
   * filtered to a specific set of tools.
   */
  async ingestAll(toolFilter?: ToolId[]): Promise<IngestStats> {
    const start = Date.now();
    const adapters = getAdapters(toolFilter);

    let totalNew = 0;
    let processed = 0;

    for (const adapter of adapters) {
      const files = await adapter.discoverSessions();
      for (const file of files) {
        const result = this.ingestFile(file, adapter);
        if (!result.skipped) processed++;
        totalNew += result.newMessages;
      }
    }

    // Bulk sources (external additions + OTel logs) — ingested when their config
    // files exist, unless filtered to a specific tool. Local-first, no network.
    if (!toolFilter || toolFilter.includes("external")) {
      const ext = this.ingestBulkSessions(loadExternalSessions());
      processed += ext.files;
      totalNew += ext.newMessages;
    }
    if (!toolFilter) {
      const otel = this.ingestBulkSessions(loadOtelSessions());
      processed += otel.files;
      totalNew += otel.newMessages;
    }

    // Sessions with no transcript, known only by Claude Code's own figure.
    if (!toolFilter || toolFilter.includes("claude-code")) {
      this.ingestNativeOnly();
      this.ingestOtelRequests();
    }

    // Recompute daily summaries for the last 7 days
    this.recomputeDailySummaries();

    return {
      filesProcessed: processed,
      newMessages: totalNew,
      durationMs: Date.now() - start,
    };
  }

  /**
   * Sessions known only by Claude Code's own cost figure (saved by kerf's status
   * line in ~/.kerf/native/). Rule: the native figure counts only while no
   * transcript exists for the session. Each such session is one row with
   * message_id "native:<session>" and cost_source "native", updated as the
   * figure grows. As soon as the transcript exists, that row is deleted and
   * the transcript's messages (ingested by the adapter) replace it, so a
   * session is never counted twice. Returns rows written and removed.
   */
  ingestNativeOnly(nativeDir?: string): { upserted: number; removed: number } {
    const all = listNativeCosts(nativeDir);
    const upsert = this.db.prepare(`
      INSERT INTO messages (
        message_id, session_id, project_path, model, timestamp, cost_usd, source_file, tool, cost_source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'claude-code', 'native')
      ON CONFLICT(message_id, session_id) DO UPDATE SET
        cost_usd = excluded.cost_usd, timestamp = excluded.timestamp, model = excluded.model,
        project_path = excluded.project_path, source_file = excluded.source_file
    `);
    const remove = this.db.prepare(`DELETE FROM messages WHERE message_id = ? AND session_id = ? AND cost_source = 'native'`);
    let upserted = 0;
    let removed = 0;
    const touched = new Set<string>();
    let earliest: string | null = null;
    const run = this.db.transaction(() => {
      const hasOtel = this.db.prepare(`SELECT 1 FROM messages WHERE session_id = ? AND message_id LIKE 'otel:%' LIMIT 1`);
    for (const n of all) {
        const id = `native:${n.sessionId}`;
        const day = n.at.slice(0, 10);
        // The transcript replaces the native figure; per-request OpenTelemetry figures do too.
        if (existsSync(n.transcriptPath) || hasOtel.get(n.sessionId)) {
          if (remove.run(id, n.sessionId).changes > 0) {
            removed++;
            touched.add(n.sessionId);
            if (!earliest || day < earliest) earliest = day;
          }
          continue;
        }
        upsert.run(id, n.sessionId, n.projectPath ?? dirname(n.transcriptPath), n.model ?? "unknown", n.at, n.usd, n.file);
        upserted++;
        touched.add(n.sessionId);
        if (!earliest || day < earliest) earliest = day;
      }
    });
    run();
    for (const s of touched) this.refreshSessionMeta(s);
    if (earliest) this.recomputeDailySummaries(earliest);
    return { upserted, removed };
  }

  /**
   * Migration 6 repair: before 4.0, `kerf sync` imported each Claude Code
   * sub-agent transcript as a session of its own (session id "agent-…", project
   * decoded from the folder name "subagents"). Fix those rows in place, from
   * the source file path alone, so it works even when the transcripts are gone:
   * parent session id, the parent's project (as already recorded, else decoded
   * from the project folder), agent_id, and agent_type from the metadata file
   * when it still exists (else "unknown type"). Message costs are untouched, so
   * every total stays the same. Safe to run again (rows already fixed are
   * skipped). Returns how many rows were moved.
   */
  repairSubagentRows(): { rows: number; sessions: number } {
    const files = this.db
      .prepare(
        `SELECT DISTINCT source_file FROM messages
         WHERE agent_id IS NULL AND (source_file LIKE '%/subagents/%.jsonl' OR source_file LIKE '%\\subagents\\%.jsonl')`,
      )
      .all() as Array<{ source_file: string }>;
    const parentProject = this.db.prepare(
      `SELECT project_path FROM messages WHERE session_id = ? AND agent_id IS NULL AND source_file NOT LIKE '%subagents%' LIMIT 1`,
    );
    const move = this.db.prepare(
      `UPDATE OR IGNORE messages SET session_id = ?, project_path = ?, agent_id = ?, agent_type = ?
       WHERE source_file = ? AND agent_id IS NULL`,
    );
    // A row left behind by OR IGNORE duplicates one the parent already has: same message id.
    const dropDuplicates = this.db.prepare(
      `DELETE FROM messages WHERE source_file = ? AND agent_id IS NULL
         AND message_id IN (SELECT message_id FROM messages WHERE session_id = ?)`,
    );
    const oldSessions = new Set<string>();
    const parents = new Set<string>();
    let rows = 0;
    let earliest: string | null = null;
    const run = this.db.transaction(() => {
      for (const { source_file } of files) {
        const sub = subagentFileInfo(source_file);
        if (!sub) continue;
        const project =
          (parentProject.get(sub.parentSessionId) as { project_path: string } | undefined)?.project_path ??
          decodeProjectPath(sub.projectDirName);
        const day = (this.db.prepare(`SELECT MIN(date(timestamp)) AS d FROM messages WHERE source_file = ?`).get(source_file) as { d: string | null }).d;
        if (day && (!earliest || day < earliest)) earliest = day;
        for (const r of this.db.prepare(`SELECT DISTINCT session_id FROM messages WHERE source_file = ? AND agent_id IS NULL`).all(source_file) as Array<{ session_id: string }>) {
          oldSessions.add(r.session_id);
        }
        rows += move.run(sub.parentSessionId, project, sub.agentId, readAgentType(source_file), source_file).changes;
        dropDuplicates.run(source_file, sub.parentSessionId);
        parents.add(sub.parentSessionId);
      }
    });
    run();
    for (const s of oldSessions) if (!parents.has(s)) this.refreshSessionMeta(s);
    for (const s of parents) this.refreshSessionMeta(s);
    if (earliest) this.recomputeDailySummaries(earliest);
    return { rows, sessions: parents.size };
  }

  /**
   * Claude Code api_request events received by `kerf monitor --otel`
   * (src/otel/receiver.ts). Same rule as the status line's native figure: they
   * count only for sessions with no transcript in the database. Per-request
   * events replace that session's single native figure; once a transcript is
   * ingested, its rows replace the events. So a session is never counted twice.
   */
  ingestOtelRequests(path: string = KERF_OTEL_REQUESTS): { inserted: number; removed: number } {
    let text = "";
    try {
      if (!existsSync(path)) return { inserted: 0, removed: 0 };
      text = readFileSync(path, "utf-8");
    } catch {
      return { inserted: 0, removed: 0 };
    }
    const bySession = new Map<string, Array<Record<string, unknown>>>();
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as Record<string, unknown>;
        if (typeof e.sessionId !== "string" || typeof e.model !== "string" || typeof e.costUsd !== "number" || typeof e.timestamp !== "string") continue;
        const list = bySession.get(e.sessionId) ?? [];
        list.push(e);
        bySession.set(e.sessionId, list);
      } catch {
        // skip a damaged line
      }
    }
    const hasTranscript = this.db.prepare(`SELECT 1 FROM messages WHERE session_id = ? AND cost_source != 'native' LIMIT 1`);
    const projectOf = this.db.prepare(`SELECT project_path FROM messages WHERE session_id = ? LIMIT 1`);
    const dropOtel = this.db.prepare(`DELETE FROM messages WHERE session_id = ? AND message_id LIKE 'otel:%'`);
    const dropNative = this.db.prepare(`DELETE FROM messages WHERE session_id = ? AND message_id = 'native:' || ?`);
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO messages (
        message_id, session_id, project_path, model, timestamp, input_tokens, output_tokens,
        cache_read_tokens, cache_creation_tokens, cost_usd, source_file, tool, cost_source, agent_type
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'claude-code', 'native', ?)
    `);
    let inserted = 0;
    let removed = 0;
    const touched = new Set<string>();
    let earliest: string | null = null;
    const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
    const run = this.db.transaction(() => {
      for (const [sessionId, events] of bySession) {
        if (hasTranscript.get(sessionId)) {
          const r = dropOtel.run(sessionId).changes;
          if (r > 0) {
            removed += r;
            touched.add(sessionId);
          }
          continue;
        }
        const project = (projectOf.get(sessionId) as { project_path: string } | undefined)?.project_path ?? "(unknown project)";
        dropNative.run(sessionId, sessionId);
        for (const e of events) {
          const id = `otel:${typeof e.requestId === "string" ? e.requestId : createHash("sha1").update(JSON.stringify(e)).digest("hex").slice(0, 16)}`;
          const res = insert.run(
            id, sessionId, project, e.model, e.timestamp,
            n(e.inputTokens), n(e.outputTokens), n(e.cacheReadTokens), n(e.cacheCreationTokens), n(e.costUsd),
            path, typeof e.agentName === "string" ? e.agentName : null,
          );
          inserted += res.changes;
        }
        touched.add(sessionId);
        const day = events.map((e) => String(e.timestamp).slice(0, 10)).sort()[0];
        if (day && (!earliest || day < earliest)) earliest = day;
      }
    });
    run();
    for (const s of touched) this.refreshSessionMeta(s);
    if (earliest) this.recomputeDailySummaries(earliest);
    return { inserted, removed };
  }

  /**
   * Per-adapter ingest that also returns counts, for CLI output that reports
   * results tool-by-tool. Skips daily-summary recompute (caller does it once).
   */
  ingestAdapterFiles(adapter: IngestAdapter, files: AdapterSessionFile[]): IngestStats {
    const start = Date.now();
    let totalNew = 0;
    let processed = 0;
    for (const file of files) {
      const result = this.ingestFile(file, adapter);
      if (!result.skipped) processed++;
      totalNew += result.newMessages;
    }
    return { filesProcessed: processed, newMessages: totalNew, durationMs: Date.now() - start };
  }

  /**
   * Ingest a list of pre-parsed bulk sessions (external additions / OTel logs).
   * Each item carries its own tool id + project path. Idempotent via the
   * messages UNIQUE(message_id, session_id) constraint.
   */
  ingestBulkSessions(
    items: Array<{ tool: string; projectPath: string; session: ParsedSession; sourceFile: string }>,
  ): { files: number; newMessages: number } {
    let files = 0;
    let newMessages = 0;
    for (const item of items) {
      const n = this.writeSession(item.session, item.projectPath, item.tool, item.sourceFile);
      files++;
      newMessages += n;
    }
    return { files, newMessages };
  }

  /**
   * Recompute daily aggregate rows from messages, since the given date (default: 7 days ago).
   */
  recomputeDailySummaries(sinceDate?: string): number {
    const since = sinceDate ?? this.daysAgo(7);
    this.deleteSummariesSince.run(since);

    const rows = this.db
      .prepare(
        `SELECT
          date(timestamp) as date,
          SUM(cost_usd) as total_cost_usd,
          SUM(input_tokens) as total_input_tokens,
          SUM(output_tokens) as total_output_tokens,
          SUM(cache_read_tokens) as total_cache_read,
          SUM(cache_creation_tokens) as total_cache_creation,
          COUNT(*) as message_count,
          COUNT(DISTINCT session_id) as session_count
        FROM messages
        WHERE date(timestamp) >= ?
        GROUP BY date(timestamp)`,
      )
      .all(since) as Array<{
        date: string;
        total_cost_usd: number;
        total_input_tokens: number;
        total_output_tokens: number;
        total_cache_read: number;
        total_cache_creation: number;
        message_count: number;
        session_count: number;
      }>;

    for (const row of rows) {
      // Per-day model, project, and tool breakdowns
      const models = this.db
        .prepare(
          `SELECT model, SUM(cost_usd) as cost FROM messages WHERE date(timestamp) = ? GROUP BY model`,
        )
        .all(row.date) as Array<{ model: string; cost: number }>;
      const projects = this.db
        .prepare(
          `SELECT project_path, SUM(cost_usd) as cost FROM messages WHERE date(timestamp) = ? GROUP BY project_path`,
        )
        .all(row.date) as Array<{ project_path: string; cost: number }>;
      const tools = this.db
        .prepare(
          `SELECT tool, SUM(cost_usd) as cost FROM messages WHERE date(timestamp) = ? GROUP BY tool`,
        )
        .all(row.date) as Array<{ tool: string; cost: number }>;

      const modelBreakdown = Object.fromEntries(models.map((m) => [m.model, m.cost]));
      const projectBreakdown = Object.fromEntries(projects.map((p) => [p.project_path, p.cost]));
      const toolBreakdown = Object.fromEntries(tools.map((t) => [t.tool, t.cost]));

      this.insertDailySummary.run(
        row.date,
        row.total_cost_usd,
        row.total_input_tokens,
        row.total_output_tokens,
        row.total_cache_read,
        row.total_cache_creation,
        row.message_count,
        row.session_count,
        JSON.stringify(modelBreakdown),
        JSON.stringify(projectBreakdown),
        JSON.stringify(toolBreakdown),
      );
    }

    return rows.length;
  }

  private daysAgo(days: number): string {
    const d = new Date();
    d.setDate(d.getDate() - days);
    return d.toISOString().slice(0, 10);
  }
}
