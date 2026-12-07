import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "../src/db/migrations.js";
import { buildReport, REPORT_DIMENSIONS } from "../src/cli/commands/report.js";
import { periodTotals } from "../src/cli/commands/status.js";

/** An in-memory kerf database with a few messages across projects, branches, models and days. */
function seed(): Database.Database {
  const db = new Database(":memory:");
  runMigrations(db);
  const now = new Date();
  const iso = (daysAgo: number): string => new Date(now.getTime() - daysAgo * 86_400_000).toISOString();
  const insert = db.prepare(
    `INSERT INTO messages (message_id, session_id, project_path, model, timestamp, cost_usd, source_file, tool, git_branch,
                           input_tokens, cache_read_tokens, cache_creation_tokens, cost_source)
     VALUES (?, ?, ?, ?, ?, ?, 'x', 'claude-code', ?, ?, ?, ?, ?)`,
  );
  insert.run("m1", "s1", "/w/app", "claude-sonnet-4-6", iso(0), 3, "main", 100, 300, 0, "price table");
  insert.run("m2", "s1", "/w/app", "claude-opus-4-8", iso(0), 5, "main", 100, 300, 0, "price table");
  insert.run("m3", "s2", "/w/app", "claude-sonnet-4-6", iso(1), 2, "feature/x", 200, 0, 200, "price table");
  insert.run("m4", "s3", "/w/other", "gpt-5.4", iso(2), 4, null, 400, 0, 0, "price table");
  insert.run("native:s4", "s4", "/w/app", "claude-haiku-5-5", iso(0), 1.5, null, 0, 0, 0, "native");
  insert.run("m5", "s5", "/w/app", "claude-sonnet-4-6", iso(40), 9, "main", 0, 0, 0, "price table"); // outside week/month
  return db;
}

describe("kerf report groups the same spend kerf status counts", () => {
  it.each(REPORT_DIMENSIONS)("by %s: groups add up to the period total", (by) => {
    const db = seed();
    const r = buildReport(db, { period: "week", by });
    expect(r.totals.cost_usd).toBeCloseTo(15.5, 9);
    expect(r.groups.reduce((s, g) => s + g.cost_usd, 0)).toBeCloseTo(r.totals.cost_usd, 9);
    expect(r.groups.reduce((s, g) => s + g.share, 0)).toBeCloseTo(1, 9);
  });

  it("by branch: sessions without a branch are grouped as (no branch)", () => {
    const r = buildReport(seed(), { period: "week", by: "branch" });
    expect(Object.fromEntries(r.groups.map((g) => [g.key, g.cost_usd]))).toEqual({ main: 8, "(no branch)": 5.5, "feature/x": 2 });
  });

  it("labels native spend: a fully native group and a mixed group", () => {
    const db = seed();
    const byModel = buildReport(db, { period: "week", by: "model" });
    expect(byModel.groups.find((g) => g.key === "claude-haiku-5-5")).toMatchObject({ source: "native", native_cost_usd: 1.5 });
    expect(byModel.groups.find((g) => g.key === "claude-opus-4-8")?.source).toBe("price table");
    const byProject = buildReport(db, { period: "week", by: "project" });
    expect(byProject.groups.find((g) => g.key === "/w/app")).toMatchObject({ source: "price table + native", native_cost_usd: 1.5, cost_usd: 11.5 });
    expect(byModel.totals).toMatchObject({ native_sessions: 1, native_cost_usd: 1.5 });
  });

  it("status and report give the same total for the same period and project, native rows included", () => {
    const db = seed();
    for (const period of ["today", "week", "month", "all"] as const) {
      for (const project of [undefined, "/w/app", "/w/other"]) {
        const status = periodTotals(db, period, project);
        for (const by of REPORT_DIMENSIONS) {
          expect(buildReport(db, { period, by, project }).totals.cost_usd, `${period} ${project} ${by}`).toBeCloseTo(status.cost_usd, 9);
        }
      }
    }
    expect(periodTotals(db, "today", "/w/app").cost_usd).toBeCloseTo(9.5, 9); // m1 + m2 + native s4
  });

  it("cache hit rate: cache reads as a share of prompt tokens", () => {
    const r = buildReport(seed(), { period: "week", by: "model" });
    // input 800, cache read 600, cache write 200 -> 600 / 1600
    expect(r.cache_hit_rate).toBeCloseTo(0.375, 9);
  });

  it("by day: newest day first", () => {
    const r = buildReport(seed(), { period: "week", by: "day" });
    const days = r.groups.map((g) => g.key);
    expect([...days].sort().reverse()).toEqual(days);
  });
});
