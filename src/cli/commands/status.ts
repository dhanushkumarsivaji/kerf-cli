import { Command } from "commander";
import chalk from "chalk";
import { basename } from "node:path";
import type Database from "better-sqlite3";
import { initDatabase } from "../../db/schema.js";
import { runMigrations } from "../../db/migrations.js";
import { IngestService } from "../../core/ingest.js";
import { formatCost, formatTokens } from "../../core/costCalculator.js";
import { forecastSpend } from "../../core/forecaster.js";
import { describeLimit, evaluateGuard, type GuardResult } from "../../guard/limits.js";
import { exitCli } from "../exit.js";
import { printLimitLines, repoLines } from "./guard.js";
import { formatDuration, indent, parseModels, relativeTime, renderTable, shortModel, shortTool } from "../format.js";

/**
 * `kerf status`: where am I now. Replaces `summary` and `sessions` (4.0).
 *
 *   kerf status                 spend for the period, every limit, recent sessions, projection
 *   kerf status --sessions      the session list (was `kerf sessions`)
 *   kerf status <session-id>    one session in detail (was `kerf sessions <id>`)
 *
 * Syncs the database first (like the old `summary`) unless --no-sync.
 */

export type Period = "today" | "week" | "month" | "all";
export const PERIODS: Period[] = ["today", "week", "month", "all"];

/** SQL filter on messages.timestamp for a period. Shared with `kerf report` so totals agree. */
export function periodFilter(period: Period): string {
  switch (period) {
    case "today":
      return "timestamp >= date('now')";
    case "week":
      return "timestamp >= date('now', '-7 days')";
    case "month":
      return "timestamp >= date('now', '-30 days')";
    case "all":
    default:
      return "1=1";
  }
}

export interface StatusOptions {
  period?: string;
  project?: string;
  tool?: string;
  sessions?: boolean;
  limit?: string;
  sort?: string;
  since?: string;
  sync?: boolean;
  json?: boolean;
}

interface SessionMetaRow {
  session_id: string;
  project_path: string;
  first_message_at: string;
  last_message_at: string;
  message_count: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cache_read: number;
  total_cache_creation: number;
  total_cost_usd: number;
  models: string;
  tool: string;
  last_synced_at: string;
  /** "native": no transcript, cost is Claude Code's own figure. */
  cost_source?: string;
}

interface MessageRow {
  message_id: string;
  timestamp: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  cost_usd: number;
}

export interface StatusTotals {
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  message_count: number;
  session_count: number;
}

/** WHERE clause and parameters for a period, project and tool. */
export function messageFilter(period: Period, project?: string, tool?: string): { where: string; params: unknown[] } {
  let where = periodFilter(period);
  const params: unknown[] = [];
  if (project) {
    where += " AND project_path = ?";
    params.push(project);
  }
  if (tool) {
    where += " AND tool = ?";
    params.push(tool);
  }
  return { where, params };
}

/** Totals for a period: the number both `status` and `report` show. */
export function periodTotals(db: Database.Database, period: Period, project?: string, tool?: string): StatusTotals & { native_sessions: number; native_cost_usd: number } {
  const { where, params } = messageFilter(period, project, tool);
  const t = db
    .prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) AS cost_usd, COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens, COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens, COUNT(*) AS message_count,
              COUNT(DISTINCT session_id) AS session_count,
              COUNT(DISTINCT CASE WHEN cost_source = 'native' THEN session_id END) AS native_sessions,
              COALESCE(SUM(CASE WHEN cost_source = 'native' THEN cost_usd ELSE 0 END), 0) AS native_cost_usd
       FROM messages WHERE ${where}`,
    )
    .get(...params) as StatusTotals & { native_sessions: number; native_cost_usd: number };
  return t;
}

export async function runStatus(sessionId: string | undefined, opts: StatusOptions): Promise<void> {
  const period = (opts.period ?? "today") as Period;
  if (!PERIODS.includes(period)) {
    console.error(chalk.red(`Invalid period: ${period}. Use today|week|month|all.`));
    exitCli(1);
  }
  const db = initDatabase();
  runMigrations(db);
  try {
    if (opts.sync !== false) await new IngestService(db).ingestAll();
    if (sessionId) showSessionDetail(db, sessionId, opts);
    else if (opts.sessions) showSessionList(db, opts);
    else showOverview(db, period, opts);
  } finally {
    db.close();
  }
}

function showOverview(db: Database.Database, period: Period, opts: StatusOptions): void {
  const totals = periodTotals(db, period, opts.project, opts.tool);
  const { where, params } = messageFilter(period, opts.project, opts.tool);
  const models = db
    .prepare(`SELECT model, SUM(cost_usd) AS cost, COUNT(*) AS msgs FROM messages WHERE ${where} GROUP BY model ORDER BY cost DESC LIMIT 5`)
    .all(...params) as Array<{ model: string; cost: number; msgs: number }>;
  const limitCount = Number(opts.limit ?? 5);
  const recent = recentSessions(db, { project: opts.project, tool: opts.tool, limit: Number.isFinite(limitCount) && limitCount > 0 ? limitCount : 5 });
  const guard: GuardResult = evaluateGuard({ projectPath: opts.project ?? process.cwd() });
  const projectionPeriod = period === "week" ? "week" : "month";
  const forecast = forecastSpend(db, projectionPeriod);

  if (opts.json) {
    const { native_sessions, native_cost_usd, ...rest } = totals;
    console.log(
      JSON.stringify(
        {
          period,
          project: opts.project ?? null,
          totals: rest,
          native: { sessions: native_sessions, cost_usd: native_cost_usd },
          models,
          limits: guard.limits,
          recentSessions: recent.map((r) => ({ ...r, models: parseModels(r.models) })),
          projection: forecast.projectedTotal > 0 ? forecast : null,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(chalk.bold.cyan(`\n  kerf status — ${period}${opts.project ? ` (${opts.project})` : ""}\n`));
  if (totals.message_count === 0) console.log(chalk.dim("  No spend recorded for this period yet."));
  else {
    console.log(`  Spent:     ${chalk.green(formatCost(totals.cost_usd))}  in ${totals.session_count} session(s), ${totals.message_count} messages`);
    if (models.length > 0) console.log(`  Models:    ${models.slice(0, 3).map((m) => `${shortModel(m.model)} ${formatCost(m.cost)}`).join(", ")}`);
    if (totals.native_sessions > 0) {
      console.log(
        chalk.dim(
          `  Includes ${formatCost(totals.native_cost_usd)} from ${totals.native_sessions} session(s) that saved no transcript, counted by Claude Code's own figure (native).`,
        ),
      );
    }
  }

  console.log(chalk.bold("\n  Limits"));
  if (guard.limits.length === 0) {
    console.log(chalk.dim("  None set. Add one with kerf guard limits --daily <usd> (or --project, --session)."));
    for (const line of repoLines(guard)) console.log(line);
  } else printLimitLines(guard);

  if (recent.length > 0) {
    console.log(chalk.bold("\n  Recent sessions"));
    console.log(indent(sessionTable(recent)));
  }

  if (forecast.projectedTotal > 0) {
    const vs =
      forecast.vsTypical !== 0
        ? ` (${forecast.vsTypical > 0 ? "↑" : "↓"} ${Math.abs(forecast.vsTypical).toFixed(0)}% vs your usual)`
        : "";
    console.log(chalk.dim(`\n  Projected this ${projectionPeriod}: `) + chalk.bold(formatCost(forecast.projectedTotal)) + chalk.dim(vs));
  }
  console.log(chalk.dim("\n  Costs: kerf's price table, or \"native\" (Claude Code's own figure). Details: kerf report.\n"));
}

function recentSessions(db: Database.Database, f: { project?: string; tool?: string; since?: string; limit: number; sort?: string }): SessionMetaRow[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.project) {
    where.push("project_path = ?");
    params.push(f.project);
  }
  if (f.tool) {
    where.push("tool = ?");
    params.push(f.tool);
  }
  if (f.since) {
    where.push("last_message_at >= ?");
    params.push(f.since);
  }
  const sortMap: Record<string, string> = {
    cost: "total_cost_usd DESC",
    messages: "message_count DESC",
    duration: "(julianday(last_message_at) - julianday(first_message_at)) DESC",
    recent: "last_message_at DESC",
  };
  const orderBy = sortMap[f.sort ?? "recent"] ?? sortMap.recent;
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  return db.prepare(`SELECT * FROM sessions_meta ${whereSql} ORDER BY ${orderBy} LIMIT ?`).all(...params, f.limit) as SessionMetaRow[];
}

function sessionTable(rows: SessionMetaRow[]): string {
  const headers = ["When", "Tool", "Project", "Models", "Msgs", "Cost", "Duration", "Session"];
  const tableRows = rows.map((r) => [
    relativeTime(r.last_message_at),
    shortTool(r.tool ?? "claude-code"),
    basename(r.project_path || ""),
    parseModels(r.models).map(shortModel).join(",") || "-",
    String(r.message_count),
    formatCost(r.total_cost_usd ?? 0) + (r.cost_source === "native" ? " native" : ""),
    formatDuration(r.first_message_at, r.last_message_at),
    r.session_id.slice(0, 8),
  ]);
  return renderTable(headers, tableRows, ["left", "left", "left", "left", "right", "right", "right", "left"]);
}

function showSessionList(db: Database.Database, opts: StatusOptions): void {
  const limit = parseInt(opts.limit ?? "20", 10);
  if (isNaN(limit) || limit <= 0) {
    console.error(chalk.red("--limit must be a positive integer"));
    exitCli(1);
  }
  const rows = recentSessions(db, { project: opts.project, tool: opts.tool, since: opts.since, limit, sort: opts.sort });
  if (opts.json) {
    console.log(JSON.stringify(rows.map((r) => ({ ...r, models: parseModels(r.models) })), null, 2));
    return;
  }
  if (rows.length === 0) {
    console.log(chalk.yellow("No sessions found yet."));
    return;
  }
  console.log(chalk.bold.cyan("\n  kerf status --sessions\n"));
  console.log(indent(sessionTable(rows)));
  console.log();
}

function showSessionDetail(db: Database.Database, sessionId: string, opts: StatusOptions): void {
  // Accept both full ids and the 8-character prefixes shown in lists.
  const meta = db
    .prepare(`SELECT * FROM sessions_meta WHERE session_id = ? OR session_id LIKE ? || '%'`)
    .get(sessionId, sessionId) as SessionMetaRow | undefined;
  if (!meta) {
    console.error(chalk.red(`Session not found: ${sessionId}`));
    console.error("Check the id with kerf status --sessions.");
    exitCli(1);
  }
  const messages = db
    .prepare(
      `SELECT message_id, timestamp, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd
       FROM messages WHERE session_id = ? ORDER BY timestamp ASC`,
    )
    .all(meta.session_id) as MessageRow[];
  const modelBreakdown = db
    .prepare(
      `SELECT model, SUM(cost_usd) as cost, COUNT(*) as msgs, SUM(input_tokens) as input, SUM(output_tokens) as output
       FROM messages WHERE session_id = ? GROUP BY model ORDER BY cost DESC`,
    )
    .all(meta.session_id) as Array<{ model: string; cost: number; msgs: number; input: number; output: number }>;

  const subagents = db
    .prepare(
      `SELECT COALESCE(agent_type, 'unknown type') AS type, COUNT(DISTINCT agent_id) AS runs, COUNT(*) AS msgs, SUM(cost_usd) AS cost
       FROM messages WHERE session_id = ? AND agent_id IS NOT NULL GROUP BY 1 ORDER BY cost DESC`,
    )
    .all(meta.session_id) as Array<{ type: string; runs: number; msgs: number; cost: number }>;
  const subagentCost = subagents.reduce((s, a) => s + a.cost, 0);
  const subagentRuns = subagents.reduce((s, a) => s + a.runs, 0);

  if (opts.json) {
    console.log(JSON.stringify({ session: { ...meta, models: parseModels(meta.models) }, messages, modelBreakdown, subagents }, null, 2));
    return;
  }

  console.log(chalk.bold.cyan(`\n  kerf session ${meta.session_id}\n`));
  console.log(`  Project:   ${meta.project_path}`);
  console.log(
    `  Cost:      ${chalk.green(formatCost(meta.total_cost_usd ?? 0))}` +
      (meta.cost_source === "native" ? chalk.dim(" native: this session saved no transcript; Claude Code's own figure") : ""),
  );
  if (subagentRuns > 0) {
    const total = meta.total_cost_usd ?? 0;
    console.log(`  Sub-agents: ${formatCost(subagentCost)} of ${formatCost(total)} (${total > 0 ? ((subagentCost / total) * 100).toFixed(0) : 0}%) in ${subagentRuns} run${subagentRuns === 1 ? "" : "s"}`);
  }
  console.log(`  Messages:  ${meta.message_count}`);
  console.log(`  First:     ${meta.first_message_at}`);
  console.log(`  Last:      ${meta.last_message_at}`);
  console.log(`  Duration:  ${formatDuration(meta.first_message_at, meta.last_message_at)}`);

  if (messages.length > 0) {
    console.log(chalk.bold("\n  Timeline:\n"));
    const rows = messages.map((m) => [
      m.timestamp.replace("T", " ").slice(0, 19),
      shortModel(m.model || "-"),
      formatTokens(m.input_tokens ?? 0),
      formatTokens(m.output_tokens ?? 0),
      formatCost(m.cost_usd ?? 0),
    ]);
    console.log(indent(renderTable(["Time", "Model", "In", "Out", "Cost"], rows, ["left", "left", "right", "right", "right"])));
  }
  if (subagents.length > 0) {
    console.log(chalk.bold("\n  Sub-agents:\n"));
    const rows = subagents.map((a) => [a.type, String(a.runs), String(a.msgs), formatCost(a.cost)]);
    console.log(indent(renderTable(["Type", "Runs", "Msgs", "Cost"], rows, ["left", "right", "right", "right"])));
  }
  if (modelBreakdown.length > 0) {
    console.log(chalk.bold("\n  By model:\n"));
    const rows = modelBreakdown.map((m) => [
      shortModel(m.model || "-"),
      String(m.msgs),
      formatTokens(m.input ?? 0),
      formatTokens(m.output ?? 0),
      formatCost(m.cost ?? 0),
    ]);
    console.log(indent(renderTable(["Model", "Msgs", "Input", "Output", "Cost"], rows, ["left", "right", "right", "right", "right"])));
  }
  console.log();
}

export function registerStatusCommand(program: Command): void {
  program
    .command("status [session_id]")
    .description("Where am I now: spend, limits, recent sessions and projection")
    .option("--period <period>", "today|week|month|all", "today")
    .option("--project <path>", "Only this project folder")
    .option("--tool <tool>", "Only this tool (claude-code, codex, …)")
    .option("--sessions", "List sessions instead of the overview")
    .option("--limit <n>", "Sessions to show (overview 5, --sessions 20)")
    .option("--sort <key>", "With --sessions: cost|messages|duration|recent", "recent")
    .option("--since <iso_date>", "With --sessions: only sessions active since this date")
    .option("--no-sync", "Skip reading new session logs first")
    .option("--json", "Machine-readable JSON output")
    .action((sessionId: string | undefined, opts: StatusOptions) => runStatus(sessionId, opts));
}
