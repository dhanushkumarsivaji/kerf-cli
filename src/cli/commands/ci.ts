import { Command } from "commander";
import chalk from "chalk";
import { execSync } from "node:child_process";
import { initDatabase } from "../../db/schema.js";
import { runMigrations } from "../../db/migrations.js";
import { IngestService } from "../../core/ingest.js";
import {
  addGuardRuns,
  computeCiCost,
  renderCiMarkdown,
  type CiCostResult,
} from "../../core/ciReporter.js";
import { exitCli } from "../exit.js";
import { readRunLog } from "../../guard/runLog.js";
import { samePath } from "../../core/paths.js";
import { branchRulesFor, describeBranchRule, findRulesFile, ignoredEntry, modelRuleFor, readRules } from "../../guard/repoRules.js";
import { loadGuardConfig, periodStartDay } from "../../guard/limits.js";

/** Resolve the branch to attribute to: CI env vars first, then local git. */
export function detectBranch(cwd: string): string | null {
  const env =
    process.env.GITHUB_HEAD_REF ||
    process.env.GITHUB_REF_NAME ||
    process.env.CI_COMMIT_REF_NAME ||
    process.env.BRANCH_NAME;
  if (env) return env;
  try {
    const out = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
    return out && out !== "HEAD" ? out : null;
  } catch {
    return null;
  }
}

/** Add this machine's finished `kerf guard` runs for the branch (cloud CI). */
function withRuns(db: Parameters<typeof computeCiCost>[0], result: CiCostResult, m: { branch: string | null; project: string | null; since: string | null }): CiCostResult {
  return addGuardRuns(db, result, readRunLog(), { ...m, samePath });
}

/** The later of two YYYY-MM-DD dates (null = no lower bound). */
function laterOf(a: string | null, b: string): string {
  return a && a > b ? a : b;
}

interface CommonOpts {
  branch?: string;
  project?: string;
  anyProject?: boolean;
  since?: string;
  sync?: boolean;
}

function resolve(opts: CommonOpts): { branch: string | null; project: string | null; since: string | null } {
  const cwd = process.cwd();
  const branch = opts.branch ?? detectBranch(cwd);
  const project = opts.anyProject ? null : (opts.project ?? cwd);
  return { branch, project, since: opts.since ?? null };
}

export function registerCiCommand(program: Command): void {
  const ci = program
    .command("ci")
    .description("CI/CD helpers: attribute AI cost to the current branch/PR (reads the local kerf DB)");

  ci
    .command("report")
    .description("Report AI cost attributable to the current branch (JSON or Markdown)")
    .option("--branch <name>", "Branch to attribute to (default: auto-detected)")
    .option("--project <path>", "Project path filter (default: current directory)")
    .option("--any-project", "Do not filter by project")
    .option("--since <iso_date>", "Only count usage at/after this date")
    .option("--format <fmt>", "markdown | json", "markdown")
    .option("--no-sync", "Skip syncing local logs before reporting")
    .action(async (opts) => {
      const { branch, project, since } = resolve(opts);
      const db = initDatabase();
      runMigrations(db);
      try {
        if (opts.sync !== false) {
          try {
            await new IngestService(db).ingestAll();
          } catch {
            /* non-fatal */
          }
        }
        const result = withRuns(db, computeCiCost(db, { branch, project, since }), { branch, project, since });
        if (opts.format === "json") {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(renderCiMarkdown(result));
        }
      } finally {
        db.close();
      }
    });

  ci
    .command("gate")
    .description("Fail (exit 1) if the branch's AI cost exceeds a limit (--max and/or the branch limits in .kerf.json)")
    .option("--max <usd>", "Maximum allowed cost in USD (optional when .kerf.json has a branch limit for this branch)")
    .option("--branch <name>", "Branch to attribute to (default: auto-detected)")
    .option("--project <path>", "Project path filter (default: current directory)")
    .option("--any-project", "Do not filter by project")
    .option("--since <iso_date>", "Only count usage at/after this date")
    .option("--no-sync", "Skip syncing local logs before checking")
    .action(async (opts) => {
      const max = opts.max === undefined ? undefined : parseFloat(opts.max);
      if (max !== undefined && (!Number.isFinite(max) || max < 0)) {
        console.error(chalk.red(`--max must be a non-negative number, got: ${opts.max}`));
        exitCli(2);
      }
      const { branch, project, since } = resolve(opts);
      // Repo rules (.kerf.json): branch limits and model rules for this branch, unless ignored here.
      const rulesPath = findRulesFile(process.cwd());
      const rules = rulesPath && !ignoredEntry(loadGuardConfig().ignoreRepoRules, rulesPath) ? readRules(rulesPath) : null;
      const active = rules && !rules.invalid ? rules : null;
      const branchRules = active && branch ? branchRulesFor(active, branch) : [];
      if (max === undefined && branchRules.length === 0) {
        console.error(chalk.red("kerf ci gate: --max <usd> is required, unless .kerf.json has a branch limit for this branch."));
        exitCli(2);
      }
      const db = initDatabase();
      runMigrations(db);
      let result: CiCostResult;
      try {
        if (opts.sync !== false) {
          try {
            await new IngestService(db).ingestAll();
          } catch {
            /* non-fatal */
          }
        }
        result = withRuns(db, computeCiCost(db, { branch, project, since }), { branch, project, since });
        // Each matching branch rule over its own period (total, or since the period start).
        const label = branch ? `branch '${branch}'` : "current scope";
        const checks: Array<{ cost: number; limit: number; from: string }> = [];
        if (max !== undefined) checks.push({ cost: result.totalCostUsd, limit: max, from: "" });
        for (const b of branchRules) {
          const periodSince = b.period === "total" ? since : laterOf(since, periodStartDay(b.period));
          const cost = periodSince === since ? result.totalCostUsd : computeCiCost(db, { branch, project, since: periodSince }).totalCostUsd;
          checks.push({ cost, limit: b.maxUsd, from: ` from .kerf.json (${describeBranchRule(b)})` });
        }
        let failed = false;
        for (const c of checks) {
          if (c.cost > c.limit) {
            failed = true;
            console.error(chalk.red(`✗ AI cost for ${label} is $${c.cost.toFixed(2)}, over the $${c.limit.toFixed(2)} limit${c.from}.`));
          } else {
            console.log(chalk.green(`✓ AI cost for ${label} is $${c.cost.toFixed(2)}, within the $${c.limit.toFixed(2)} limit${c.from}.`));
          }
        }
        // Model rules: a blocked model used on this branch fails the gate; warn only prints.
        if (active && branch) {
          for (const m of result.byModel) {
            const rule = modelRuleFor(active, m.model, branch);
            if (!rule) continue;
            if (rule.action === "block") {
              failed = true;
              console.error(chalk.red(`✗ ${branch} used ${m.model}, which .kerf.json blocks on this branch.`));
            } else {
              console.log(chalk.yellow(`! ${branch} used ${m.model}; .kerf.json asks not to (warn).`));
            }
          }
        }
        if (failed) exitCli(1);
      } finally {
        db.close();
      }
    });
}
