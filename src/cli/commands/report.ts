import { Command } from "commander";
import chalk from "chalk";
import type Database from "better-sqlite3";
import { initDatabase } from "../../db/schema.js";
import { runMigrations } from "../../db/migrations.js";
import { IngestService } from "../../core/ingest.js";
import { formatCost } from "../../core/costCalculator.js";
import { exitCli } from "../exit.js";
import { indent, renderTable, shortModel, toCsv } from "../format.js";
import { PERIODS, messageFilter, periodTotals, type Period } from "./status.js";

/**
 * `kerf report`: where the money went, from kerf's database (4.0).
 *
 *   kerf report [--period today|week|month|all] [--by project|branch|model|day]
 *               [--project <path>] [--tool <tool>] [--json | --csv] [--no-sync]
 *
 * Reads new session logs first (like `kerf status`), then groups spend. Totals
 * come from the same query as `kerf status`, so the two always agree for the
 * same period and project. Rows that include sessions with no transcript
 * (Claude Code's own figure) are labelled "native".
 */

export const REPORT_DIMENSIONS = ["project", "branch", "model", "day", "agent"] as const;
export type ReportDimension = (typeof REPORT_DIMENSIONS)[number];

const GROUP_EXPR: Record<ReportDimension, string> = {
  project: "project_path",
  branch: "COALESCE(NULLIF(git_branch, ''), '(no branch)')",
  model: "model",
  day: "date(timestamp)",
  // Sub-agent type; the main session; or native-only sessions, which have no transcript to split.
  agent: `CASE WHEN cost_source = 'native' THEN '(native, not split)' WHEN agent_id IS NULL THEN '(main session)' ELSE COALESCE(agent_type, 'unknown type') END`,
};

export interface ReportGroup {
  key: string;
  cost_usd: number;
  share: number;
  sessions: number;
  messages: number;
  /** Distinct sub-agent runs in the group (0 for the main session). */
  runs: number;
  /** Part of cost_usd that comes from Claude Code's own figure (sessions with no transcript). */
  native_cost_usd: number;
  /** "price table", "native" or "price table + native". */
  source: string;
}

export interface ReportResult {
  period: Period;
  by: ReportDimension;
  project: string | null;
  tool: string | null;
  totals: ReturnType<typeof periodTotals>;
  /** Share of prompt tokens served from the prompt cache (cache reads are billed far below input). */
  cache_hit_rate: number;
  groups: ReportGroup[];
}

export function buildReport(db: Database.Database, opts: { period: Period; by: ReportDimension; project?: string; tool?: string }): ReportResult {
  const totals = periodTotals(db, opts.period, opts.project, opts.tool);
  const { where, params } = messageFilter(opts.period, opts.project, opts.tool);
  const expr = GROUP_EXPR[opts.by];
  const rows = db
    .prepare(
      `SELECT ${expr} AS key, COALESCE(SUM(cost_usd), 0) AS cost_usd, COUNT(DISTINCT session_id) AS sessions, COUNT(*) AS messages, COUNT(DISTINCT agent_id) AS runs,
              COALESCE(SUM(CASE WHEN cost_source = 'native' THEN cost_usd ELSE 0 END), 0) AS native_cost_usd
       FROM messages WHERE ${where} GROUP BY ${expr} ORDER BY ${opts.by === "day" ? "key DESC" : "cost_usd DESC, key ASC"}`,
    )
    .all(...params) as Array<Omit<ReportGroup, "share" | "source">>;
  const groups = rows.map((r) => ({
    ...r,
    key: r.key ?? "(unknown)",
    share: totals.cost_usd > 0 ? r.cost_usd / totals.cost_usd : 0,
    source: r.native_cost_usd <= 0 ? "price table" : r.native_cost_usd >= r.cost_usd ? "native" : "price table + native",
  }));
  const prompt = totals.input_tokens + totals.cache_read_tokens + totals.cache_creation_tokens;
  return {
    period: opts.period,
    by: opts.by,
    project: opts.project ?? null,
    tool: opts.tool ?? null,
    totals,
    cache_hit_rate: prompt > 0 ? totals.cache_read_tokens / prompt : 0,
    groups,
  };
}

function label(by: ReportDimension, key: string): string {
  return by === "model" ? shortModel(key) : key;
}

export function registerReportCommand(program: Command): void {
  program
    .command("report")
    .description("Where the money went: by project, branch, model, day or sub-agent")
    .option("--period <period>", "today|week|month|all", "week")
    .option("--by <dimension>", "project|branch|model|day|agent", "model")
    .option("--project <path>", "Only this project folder")
    .option("--tool <tool>", "Only this tool (claude-code, codex, …)")
    .option("--json", "Machine-readable JSON output")
    .option("--csv", "CSV output")
    .option("--no-sync", "Skip reading new session logs first")
    .action(async (opts: { period: string; by: string; project?: string; tool?: string; json?: boolean; csv?: boolean; sync?: boolean }) => {
      const period = opts.period as Period;
      if (!PERIODS.includes(period)) {
        console.error(chalk.red(`Invalid period: ${opts.period}. Use today|week|month|all.`));
        exitCli(1);
      }
      const by = opts.by as ReportDimension;
      if (!REPORT_DIMENSIONS.includes(by)) {
        console.error(chalk.red(`Invalid --by: ${opts.by}. Use ${REPORT_DIMENSIONS.join("|")}.`));
        exitCli(1);
      }

      const db = initDatabase();
      runMigrations(db);
      let report: ReportResult;
      try {
        if (opts.sync !== false) await new IngestService(db).ingestAll();
        report = buildReport(db, { period, by, project: opts.project, tool: opts.tool });
      } finally {
        db.close();
      }

      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      if (opts.csv) {
        console.log(
          toCsv(
            [by, "cost_usd", "share", "sessions", "messages", "runs", "native_cost_usd", "source"],
            report.groups.map((g) => [g.key, String(g.cost_usd), g.share.toFixed(4), String(g.sessions), String(g.messages), String(g.runs), String(g.native_cost_usd), g.source]),
          ),
        );
        return;
      }

      const t = report.totals;
      console.log(chalk.bold.cyan(`\n  kerf report — ${period}, by ${by}${opts.project ? ` (${opts.project})` : ""}\n`));
      if (t.message_count === 0) {
        console.log(chalk.dim("  No spend recorded for this period.\n"));
        return;
      }
      console.log(`  Total:  ${chalk.green(formatCost(t.cost_usd))}  in ${t.session_count} session(s), ${t.message_count} messages`);
      console.log(`  Cache:  ${(report.cache_hit_rate * 100).toFixed(0)}% of prompt tokens were cache reads (billed far below fresh input)\n`);
      const agentView = by === "agent";
      const rows = report.groups.map((g) => [
        label(by, g.key),
        formatCost(g.cost_usd),
        `${(g.share * 100).toFixed(0)}%`,
        String(g.sessions),
        ...(agentView ? [g.runs > 0 ? String(g.runs) : ""] : []),
        agentView || g.source === "price table" ? "" : g.source === "native" ? "native" : `incl. ${formatCost(g.native_cost_usd)} native`,
      ]);
      const headers = [by[0].toUpperCase() + by.slice(1), "Cost", "Share", "Sessions", ...(agentView ? ["Runs"] : []), ""];
      const aligns: ("left" | "right")[] = ["left", "right", "right", "right", ...(agentView ? ["right" as const] : []), "left"];
      console.log(indent(renderTable(headers, rows, aligns)));
      if (agentView) console.log(chalk.dim('\n  Agent types come from Claude Code\'s sub-agent metadata; "unknown type" means it was missing.'));
      if (t.native_sessions > 0) {
        console.log(
          chalk.dim(
            `\n  Includes ${formatCost(t.native_cost_usd)} from ${t.native_sessions} session(s) that saved no transcript, counted by Claude Code's own figure (native).`,
          ),
        );
      }
      console.log(chalk.dim("\n  Costs: kerf's price table unless marked native. Both are estimates; your invoice is the source of truth.\n"));
    });
}
