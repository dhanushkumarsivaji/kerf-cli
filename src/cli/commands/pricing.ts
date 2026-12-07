import { Command } from "commander";
import chalk from "chalk";
import dayjs from "dayjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { KERF_PRICING_PATH } from "../../core/config.js";
import {
  getBundledPricing,
  getPricingInfo,
  getPricingModels,
  getPricingSources,
  isKnownModel,
  loadPricingTable,
  normalizeModelId,
  validatePricingFile,
} from "../../pricing/registry.js";
import { LITELLM_PRICES_URL, convertLiteLlm, planPricingUpdate } from "../../pricing/update.js";
import { initDatabase } from "../../db/schema.js";
import { runMigrations } from "../../db/migrations.js";
import { IngestService } from "../../core/ingest.js";

const FETCH_TIMEOUT_MS = 30_000;

/** Models in kerf's database that have no known price, with message counts. */
export function findUnpricedModels(): Array<{ model: string; messages: number }> {
  const db = initDatabase();
  try {
    runMigrations(db);
    const rows = db
      .prepare(`SELECT model, COUNT(*) as messages FROM messages GROUP BY model ORDER BY messages DESC`)
      .all() as Array<{ model: string; messages: number }>;
    return rows.filter((r) => !isKnownModel(r.model));
  } finally {
    db.close();
  }
}

async function fetchJson(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return (await res.json()) as Record<string, unknown>;
}

export function registerPricingCommand(program: Command): void {
  const pricing = program.command("pricing").description("Show and refresh model prices");

  pricing
    .command("list")
    .description("List priced models (bundled snapshot, downloaded prices, then ~/.kerf/pricing.json)")
    .option("--json", "Machine-readable JSON output")
    .action((opts) => {
      const models = getPricingModels();
      const info = getPricingInfo();
      if (opts.json) {
        console.log(JSON.stringify({ ...info, models, sources: getPricingSources() }, null, 2));
        return;
      }
      console.log(chalk.bold.cyan(`\n  kerf pricing — USD per million tokens (bundled prices as of ${info.bundledAsOf})\n`));
      if (info.cache) {
        console.log(chalk.dim(`  Downloaded prices (${info.cache.models} models): ${info.cache.path}, fetched ${info.cache.fetchedAt}`));
      }
      if (info.overridePath) console.log(chalk.dim(`  Overrides: ${info.overridePath}`));
      if (info.cache || info.overridePath) console.log();
      console.log(
        chalk.dim(
          `  ${"model".padEnd(26)}${"input".padStart(9)}${"output".padStart(9)}${"cache rd".padStart(10)}${"cache wr".padStart(10)}  ${"source".padEnd(10)}`,
        ),
      );
      const sources = getPricingSources();
      for (const [id, p] of Object.entries(models).sort(([a], [b]) => a.localeCompare(b))) {
        const extra = [p.longContext ? `>${p.longContext.aboveInputTokens / 1000}K tier` : "", p.schedule ? "scheduled change" : ""]
          .filter(Boolean)
          .join(", ");
        console.log(
          `  ${id.padEnd(26)}${String(p.input).padStart(9)}${String(p.output).padStart(9)}${String(p.cacheRead).padStart(10)}${String(p.cacheCreation).padStart(10)}  ${(sources[id] ?? "bundled").padEnd(10)}${extra ? chalk.dim("  " + extra) : ""}`,
        );
      }
      console.log();
    });

  pricing
    .command("update")
    .description(`Refresh prices from LiteLLM's public price list (${LITELLM_PRICES_URL})`)
    .option("--all", "Also add models kerf does not price yet (Anthropic, OpenAI, Gemini)")
    .option("--dry-run", "Show what would change without writing anything")
    .option("--json", "Machine-readable JSON output")
    .action(async (opts) => {
      let source;
      try {
        source = convertLiteLlm(await fetchJson(LITELLM_PRICES_URL));
      } catch (err) {
        console.error(
          chalk.red(`Could not download prices: ${(err as Error).message}.`) +
            ` Check your network connection, or edit ${KERF_PRICING_PATH} by hand (see \`kerf pricing list --json\` for the format).`,
        );
        process.exitCode = 1;
        return;
      }

      const plan = planPricingUpdate(getBundledPricing(), getPricingModels(), source, {
        all: Boolean(opts.all),
        asOf: dayjs().format("YYYY-MM-DD"),
      });
      // Drop any id that would fail validation rather than reject the whole file.
      for (const id of Object.keys(plan.override.models)) {
        if (normalizeModelId(id) !== id) delete plan.override.models[id];
      }
      const errors = validatePricingFile(plan.override);

      if (opts.json) {
        console.log(JSON.stringify({ ...plan, errors, written: !opts.dryRun && errors.length === 0 }, null, 2));
      } else {
        console.log(chalk.bold.cyan("\n  kerf pricing update\n"));
        if (plan.changes.length === 0 && plan.added.length === 0) console.log("  All known prices are up to date.");
        for (const c of plan.changes) {
          console.log(`  ${c.model.padEnd(26)} ${c.field.padEnd(16)} ${c.from} → ${chalk.bold(String(c.to))}`);
        }
        if (plan.added.length > 0) console.log(`\n  Added ${plan.added.length} models: ${plan.added.join(", ")}`);
        for (const s of plan.skipped) console.log(chalk.yellow(`  Skipped ${s.model}: ${s.reason}`));
      }

      if (errors.length > 0) {
        console.error(chalk.red(`\n  Not written: ${errors.join("; ")}. Please report this at https://github.com/dhanushkumarsivaji/kerf-cli/issues`));
        process.exitCode = 1;
        return;
      }
      if (opts.dryRun) {
        if (!opts.json) console.log(chalk.dim("\n  Dry run: nothing written.\n"));
        return;
      }
      mkdirSync(dirname(KERF_PRICING_PATH), { recursive: true });
      writeFileSync(KERF_PRICING_PATH, JSON.stringify(plan.override, null, 2) + "\n");
      loadPricingTable();
      if (!opts.json) {
        console.log(chalk.green(`\n  Wrote ${KERF_PRICING_PATH}.`));
        console.log(chalk.dim("  Run `kerf pricing reprice` to fix stored costs for models that had no price.\n"));
      }
    });

  pricing
    .command("unknown")
    .description("List models in kerf's database that have no price")
    .option("--json", "Machine-readable JSON output")
    .action((opts) => {
      const unknown = findUnpricedModels();
      if (opts.json) {
        console.log(JSON.stringify({ unknown }, null, 2));
        return;
      }
      if (unknown.length === 0) {
        console.log(chalk.green("  Every model in the database has a price."));
        return;
      }
      console.log(chalk.yellow(`  ${unknown.length} model(s) have no price; their cost is counted as $0:`));
      for (const u of unknown) console.log(`    ${u.model} (${u.messages} messages)`);
      console.log(chalk.dim(`  Fix: kerf pricing update --all, or add them to ${KERF_PRICING_PATH}, then kerf pricing reprice`));
    });

  pricing
    .command("reprice")
    .description("Recalculate stored $0 costs for models that now have a price")
    .option("--json", "Machine-readable JSON output")
    .action((opts) => {
      const db = initDatabase();
      try {
        runMigrations(db);
        const result = new IngestService(db).repriceUnpriced();
        if (opts.json) console.log(JSON.stringify(result));
        else console.log(`  Re-priced ${result.messages} messages in ${result.sessions} sessions.`);
      } finally {
        db.close();
      }
    });
}
