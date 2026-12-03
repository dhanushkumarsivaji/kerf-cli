import { Command } from "commander";
import chalk from "chalk";
import { BudgetManager } from "../../core/budgetManager.js";
import { formatCost } from "../../core/costCalculator.js";
import { describeLimit, evaluateGuard, projectSpend } from "../../guard/limits.js";
import { exitCli } from "../exit.js";

export function registerBudgetCommand(program: Command): void {
  const budget = program.command("budget").description("Per-project budget management");

  budget
    .command("set <amount>")
    .description("Set budget for current project")
    .option("-p, --period <period>", "Budget period (daily|weekly|monthly)", "weekly")
    .option("--project <path>", "Project path")
    .action((amount: string, opts) => {
      const manager = new BudgetManager();
      const projectPath = opts.project || process.cwd();
      const amountNum = parseFloat(amount);

      if (isNaN(amountNum) || amountNum <= 0) {
        console.log(chalk.red("Budget amount must be a positive number."));
        exitCli(1);
      }

      manager.setBudget(projectPath, amountNum, opts.period);
      console.log(
        chalk.green(`Budget set: ${formatCost(amountNum)}/${opts.period} for ${projectPath}`),
      );
      manager.close();
    });

  budget
    .command("show")
    .description("Show current project budget")
    .option("--project <path>", "Project path")
    .option("--json", "Output as JSON")
    .action((opts) => {
      const manager = new BudgetManager();
      const projectPath = opts.project || process.cwd();
      const status = manager.checkBudget(projectPath, { spent: (period) => projectSpend(projectPath, period) });

      if (!status) {
        console.log("No budget set for this project. Use 'kerf-cli budget set <amount>' to set one.");
        manager.close();
        return;
      }

      if (opts.json) {
        console.log(JSON.stringify(status, null, 2));
        manager.close();
        return;
      }

      const pct = status.percentUsed;
      const barWidth = 20;
      const filled = Math.round((Math.min(pct, 100) / 100) * barWidth);
      const empty = barWidth - filled;
      const color = pct < 50 ? "green" : pct < 80 ? "yellow" : "red";
      const barColor = color === "green" ? chalk.green : color === "yellow" ? chalk.yellow : chalk.red;

      console.log(chalk.bold.cyan("\n  kerf-cli budget\n"));
      console.log(`  Period:  ${status.period} (${status.periodStart.slice(0, 10)} to ${status.periodEnd.slice(0, 10)})`);
      console.log(`  Budget:  ${formatCost(status.budget)}`);
      console.log(`  Spent:   ${barColor(formatCost(status.spent))} ${chalk.dim("(price table)")}`);
      console.log(`  ${barColor("[" + "\u2588".repeat(filled) + "\u2591".repeat(empty) + "]")} ${pct.toFixed(1)}%`);

      if (status.isOverBudget) {
        console.log(chalk.red.bold(`\n  OVER BUDGET by ${formatCost(status.spent - status.budget)}`));
      }
      console.log();

      manager.close();
    });

  budget
    .command("list")
    .description("List all project budgets")
    .action(() => {
      const manager = new BudgetManager();
      const projects = manager.listProjects();

      if (projects.length === 0) {
        console.log("No projects with budgets. Use 'kerf-cli budget set <amount>' to set one.");
        manager.close();
        return;
      }

      console.log(chalk.bold.cyan("\n  kerf-cli budget list\n"));
      for (const p of projects) {
        const budgetStr = p.budget ? `${formatCost(p.budget)}/${p.period}` : "no budget";
        const spentStr = p.spent > 0 ? ` (spent: ${formatCost(p.spent)})` : "";
        console.log(`  ${chalk.bold(p.name)} — ${budgetStr}${spentStr}`);
        console.log(chalk.dim(`    ${p.path}`));
      }
      console.log();

      manager.close();
    });

  budget
    .command("remove")
    .description("Remove budget for current project")
    .option("--project <path>", "Project path")
    .action((opts) => {
      const manager = new BudgetManager();
      const projectPath = opts.project || process.cwd();
      const removed = manager.removeBudget(projectPath);

      if (removed) {
        console.log(chalk.green("Budget removed."));
      } else {
        console.log("No budget found for this project.");
      }

      manager.close();
    });

  budget
    .command("check")
    .description("Check all limits for this project. Exit 0 = under, 2 = at or over a limit.")
    .option("--project <path>", "Project path")
    .option("--json", "JSON output")
    .action((opts) => {
      const projectPath = opts.project || process.cwd();
      const result = evaluateGuard({ projectPath });
      const over = result.limits.filter((l) => l.over);
      if (opts.json) {
        console.log(JSON.stringify({ ...result, over: over.length > 0 }));
      } else if (result.limits.length === 0) {
        console.log("No limits set for this project. Set one with: kerf budget set <usd>");
      } else {
        for (const l of result.limits) {
          const line = `  ${l.over ? "OVER" : "ok  "}  ${describeLimit(l)}`;
          console.log(l.over ? chalk.red(line) : l.percent >= result.warnAtPercent ? chalk.yellow(line) : line);
        }
        if (over.length > 0) console.log(chalk.dim(`  Raise a limit: ${over[0].raise}`));
      }
      process.exitCode = over.length > 0 ? 2 : 0;
    });
}
