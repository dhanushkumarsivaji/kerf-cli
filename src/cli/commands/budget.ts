import { Command } from "commander";
import chalk from "chalk";
import { formatCost } from "../../core/costCalculator.js";
import { exitCli } from "../exit.js";
import { BUDGET_CHECK_NOTICE, aliasNotice, firstTimeToday, writeNotice } from "../notices.js";
import { checkLimits, printProjectBudgets, projectBudgetStatus, removeProjectBudget, setProjectBudget } from "./guard.js";

/**
 * `kerf budget …`, merged into `kerf guard` in 4.0. Hidden aliases that keep
 * working, each printing a one-line notice on stderr.
 *
 * Two kerf 3 hooks depend on this command, so their contract is kept exactly:
 * - PreToolUse ran `kerf budget check 2>&1; exit $?` on every tool call: exit
 *   codes stay 0 (under, or no limit) and 2 (at or over), it stays silent when
 *   no limit is set, and its notice shows at most once a day.
 * - Stop ran `kerf budget show --json 2>/dev/null` and parsed `percentUsed`
 *   and `isOverBudget`: that JSON is unchanged on stdout.
 */
export function registerBudgetCommand(program: Command): void {
  const budget = program.command("budget", { hidden: true }).description("Renamed: use kerf guard");

  budget
    .command("set <amount>")
    .option("-p, --period <period>", "Budget period (daily|weekly|monthly)", "weekly")
    .option("--project <path>", "Project path")
    .action((amount: string, opts: { period: string; project?: string }) => {
      writeNotice(aliasNotice("budget set <usd>", "guard limits --project <usd> --period <period>"));
      const amountNum = parseFloat(amount);
      if (isNaN(amountNum) || amountNum <= 0) {
        console.log(chalk.red("Budget amount must be a positive number."));
        exitCli(1);
      }
      if (!["daily", "weekly", "monthly"].includes(opts.period)) {
        console.log(chalk.red("Budget period must be daily, weekly or monthly."));
        exitCli(1);
      }
      console.log(chalk.green(setProjectBudget(opts.project ?? process.cwd(), amountNum, opts.period as "daily" | "weekly" | "monthly")));
    });

  budget
    .command("show")
    .option("--project <path>", "Project path")
    .option("--json", "Output as JSON")
    .action((opts: { project?: string; json?: boolean }) => {
      writeNotice(aliasNotice("budget show", "guard status"));
      const status = projectBudgetStatus(opts.project ?? process.cwd());
      if (!status) {
        console.log("No budget set for this project. Use 'kerf guard limits --project <usd>' to set one.");
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      console.log(chalk.bold.cyan("\n  kerf budget\n"));
      console.log(`  Period:  ${status.period} (${status.periodStart.slice(0, 10)} to ${status.periodEnd.slice(0, 10)})`);
      console.log(`  Budget:  ${formatCost(status.budget)}`);
      console.log(`  Spent:   ${formatCost(status.spent)} ${chalk.dim("(price table)")}`);
      console.log(`  Used:    ${status.percentUsed.toFixed(1)}%`);
      if (status.isOverBudget) console.log(chalk.red.bold(`\n  OVER BUDGET by ${formatCost(status.spent - status.budget)}`));
      console.log();
    });

  budget
    .command("list")
    .action(() => {
      writeNotice(aliasNotice("budget list", "guard list"));
      printProjectBudgets();
    });

  budget
    .command("remove")
    .option("--project <path>", "Project path")
    .action((opts: { project?: string }) => {
      writeNotice(aliasNotice("budget remove", "guard limits --clear project"));
      console.log(removeProjectBudget(opts.project ?? process.cwd()) ? chalk.green("Budget removed.") : "No budget found for this project.");
    });

  budget
    .command("check")
    .option("--project <path>", "Project path")
    .option("--json", "JSON output")
    .action((opts: { project?: string; json?: boolean }) => {
      if (firstTimeToday("budget-check")) writeNotice(BUDGET_CHECK_NOTICE);
      process.exitCode = checkLimits(opts.project ?? process.cwd(), { json: opts.json });
    });
}
