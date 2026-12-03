/**
 * Maintainer script for the weekly price-refresh workflow: update the bundled
 * src/pricing/prices.json from LiteLLM's price list (known models only) and
 * write a Markdown report for the pull request.
 *
 *   npm run pricing:bundle -- [--report <file>] [--source <local json>] [--date YYYY-MM-DD]
 */
import { readFileSync, writeFileSync } from "node:fs";
import {
  LITELLM_PRICES_URL,
  convertAndCheck,
  formatBundleReport,
  patchPricesJson,
  planBundleUpdate,
} from "../src/pricing/update.js";
import { validatePricingFile } from "../src/pricing/registry.js";
import type { PricingFile } from "../src/types/pricing.js";

const PRICES = "src/pricing/prices.json";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const sourceFile = arg("--source");
  const reportFile = arg("--report");
  const date = arg("--date") ?? new Date().toISOString().slice(0, 10);

  let raw: unknown;
  if (sourceFile) raw = JSON.parse(readFileSync(sourceFile, "utf-8"));
  else {
    const res = await fetch(LITELLM_PRICES_URL, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${LITELLM_PRICES_URL}`);
    raw = await res.json();
  }

  const text = readFileSync(PRICES, "utf-8");
  const bundled = JSON.parse(text) as PricingFile;
  const source = convertAndCheck(bundled, raw);
  const plan = planBundleUpdate(bundled, source, date);
  const problems = validatePricingFile(plan.file);
  if (problems.length > 0) throw new Error(`refreshed prices are invalid: ${problems.join("; ")}`);

  if (plan.changes.length > 0) writeFileSync(PRICES, patchPricesJson(text, plan.changes, plan.file));
  const report = formatBundleReport(plan, sourceFile ?? LITELLM_PRICES_URL);
  if (reportFile) writeFileSync(reportFile, report);
  else process.stdout.write(report);
  console.error(`${plan.changes.length} rate change(s), ${plan.skipped.length} skipped, ${plan.newModels.length} unbundled model(s).`);
}

main().catch((err: unknown) => {
  console.error(`pricing:bundle failed: ${(err as Error).message}`);
  process.exitCode = 1;
});
