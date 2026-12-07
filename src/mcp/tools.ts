import type Database from "better-sqlite3";
import { prepareReadOnly } from "../core/sqlGuard.js";
import { forecastSpend } from "../core/forecaster.js";
import { getPeriodEnd, getPeriodStart } from "../core/budgetManager.js";
import { samePath } from "../core/paths.js";
import { projectSpend, type BudgetPeriod, type GuardDeps } from "../guard/limits.js";
import type { BudgetStatus } from "../types/config.js";

/** JSON-Schema definitions advertised to MCP clients (ListTools). */
export const MCP_TOOLS = [
  {
    name: "kerf_summary",
    description:
      "Cost summary from kerf's local analytics DB. Returns totals plus per-model and per-tool breakdowns for a time period.",
    inputSchema: {
      type: "object",
      properties: {
        period: {
          type: "string",
          enum: ["today", "week", "month", "all"],
          description: "Time window (default: today)",
        },
        tool: {
          type: "string",
          description: "Filter to a tool id (e.g. claude-code, codex)",
        },
        project: { type: "string", description: "Filter to a project path" },
      },
    },
  },
  {
    name: "kerf_query",
    description:
      "Run a READ-ONLY SQL query against kerf's analytics database (tables: messages, sessions_meta, daily_summaries). Write statements are rejected.",
    inputSchema: {
      type: "object",
      properties: {
        sql: { type: "string", description: "A read-only SELECT query" },
      },
      required: ["sql"],
    },
  },
  {
    name: "kerf_forecast",
    description:
      "Project total spend for the current week or month from run-rate, compared to typical prior periods.",
    inputSchema: {
      type: "object",
      properties: {
        period: { type: "string", enum: ["week", "month"] },
      },
    },
  },
  {
    name: "kerf_budget_status",
    description:
      "Current budget usage. With a project path, returns that project's budget status; otherwise lists all projects with budgets.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project path (optional)" },
      },
    },
  },
] as const;

export type McpToolName = (typeof MCP_TOOLS)[number]["name"];

const VALID_PERIODS = ["today", "week", "month", "all"] as const;
const MAX_QUERY_ROWS = 500;

function periodFilter(period: string): string {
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

function summary(
  db: Database.Database,
  args: { period?: string; tool?: string; project?: string },
): unknown {
  const period = args.period ?? "today";
  if (!VALID_PERIODS.includes(period as never)) {
    throw new Error(`Invalid period: ${period}. Use today|week|month|all.`);
  }
  let where = periodFilter(period);
  const params: unknown[] = [];
  if (args.project) {
    where += " AND project_path = ?";
    params.push(args.project);
  }
  if (args.tool) {
    where += " AND tool = ?";
    params.push(args.tool);
  }

  const totals = db
    .prepare(
      `SELECT
        COALESCE(SUM(cost_usd), 0) as cost_usd,
        COALESCE(SUM(input_tokens), 0) as input_tokens,
        COALESCE(SUM(output_tokens), 0) as output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens,
        COALESCE(SUM(cache_creation_tokens), 0) as cache_creation_tokens,
        COUNT(*) as message_count,
        COUNT(DISTINCT session_id) as session_count
       FROM messages WHERE ${where}`,
    )
    .get(...params);

  const byModel = db
    .prepare(
      `SELECT model, ROUND(SUM(cost_usd), 4) as cost_usd, COUNT(*) as messages
       FROM messages WHERE ${where} GROUP BY model ORDER BY cost_usd DESC`,
    )
    .all(...params);

  const byTool = db
    .prepare(
      `SELECT tool, ROUND(SUM(cost_usd), 4) as cost_usd, COUNT(DISTINCT session_id) as sessions
       FROM messages WHERE ${where} GROUP BY tool ORDER BY cost_usd DESC`,
    )
    .all(...params);

  return {
    period,
    tool: args.tool ?? null,
    project: args.project ?? null,
    totals,
    byModel,
    byTool,
  };
}

function query(db: Database.Database, args: { sql?: string }): unknown {
  const sql = args.sql;
  if (typeof sql !== "string" || sql.trim() === "") {
    throw new Error("kerf_query requires a non-empty 'sql' string.");
  }
  const stmt = prepareReadOnly(db, sql, "kerf_query");
  const allRows = stmt.all() as Record<string, unknown>[];
  const truncated = allRows.length > MAX_QUERY_ROWS;
  const rows = truncated ? allRows.slice(0, MAX_QUERY_ROWS) : allRows;
  const columns =
    rows.length > 0 ? Object.keys(rows[0]!) : (stmt.columns?.().map((c) => c.name) ?? []);
  return { columns, rowCount: allRows.length, truncated, rows };
}

function forecast(db: Database.Database, args: { period?: string }): unknown {
  const period = args.period ?? "month";
  if (period !== "week" && period !== "month") {
    throw new Error(`Invalid period: ${period}. Use week|month.`);
  }
  return forecastSpend(db, period);
}

interface ProjectBudgetRow {
  name: string;
  path: string;
  amount: number | null;
  period: BudgetPeriod | null;
}

/**
 * Budgets come from the server's read-only connection and spend from the
 * spend index (the numbers `kerf guard status` shows), so this tool never
 * writes to the database.
 */
function budgetStatus(db: Database.Database, args: { project?: string }, deps: GuardDeps): unknown {
  const rows = db
    .prepare(
      `SELECT p.name AS name, p.path AS path, b.amount_usd AS amount, b.period AS period
       FROM projects p LEFT JOIN budgets b ON b.project_id = p.id
       ORDER BY p.name, b.created_at DESC`,
    )
    .all() as ProjectBudgetRow[];
  if (args.project) {
    const row = rows.find((r) => r.amount !== null && r.period !== null && samePath(r.path, args.project!));
    return { project: args.project, status: row ? statusFor(row.path, row.amount!, row.period!, deps) : null };
  }
  return {
    projects: rows.map((r) => ({
      name: r.name,
      path: r.path,
      budget: r.amount,
      period: r.period,
      spent: r.period ? projectSpend(r.path, r.period, deps) : 0,
    })),
  };
}

function statusFor(path: string, budget: number, period: BudgetPeriod, deps: GuardDeps): BudgetStatus {
  const spent = projectSpend(path, period, deps);
  return {
    budget,
    spent,
    remaining: Math.max(0, budget - spent),
    percentUsed: budget > 0 ? (spent / budget) * 100 : 0,
    isOverBudget: spent >= budget,
    period,
    periodStart: getPeriodStart(period).toISOString(),
    periodEnd: getPeriodEnd(period).toISOString(),
  };
}

/**
 * Dispatch an MCP tool call. Returns plain JSON-serializable data.
 * Throws on unknown tool or invalid arguments — callers map that to an MCP error.
 */
export function runTool(
  db: Database.Database,
  name: string,
  args: Record<string, unknown> = {},
  deps: GuardDeps = {},
): unknown {
  switch (name) {
    case "kerf_summary":
      return summary(db, args);
    case "kerf_query":
      return query(db, args);
    case "kerf_forecast":
      return forecast(db, args);
    case "kerf_budget_status":
      return budgetStatus(db, args, deps);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
