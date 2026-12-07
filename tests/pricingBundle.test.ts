import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatBundleReport, patchPricesJson, planBundleUpdate } from "../src/pricing/update.js";
import type { PricingConfig, PricingFile } from "../src/types/pricing.js";

const PRICES_TEXT = readFileSync(join(__dirname, "..", "src", "pricing", "prices.json"), "utf-8");
const BUNDLED = JSON.parse(PRICES_TEXT) as PricingFile;

/** A source that matches the bundle exactly, with optional edits. */
function sourceWith(edit: (s: PricingConfig) => void = () => {}): PricingConfig {
  const s = JSON.parse(JSON.stringify(BUNDLED.models)) as PricingConfig;
  for (const m of Object.values(s)) {
    delete m.longContext;
    delete m.schedule;
  }
  s["gpt-new-1"] = { provider: "openai", input: 1, output: 2, cacheRead: 0.1, cacheCreation: 1 };
  edit(s);
  return s;
}

describe("weekly bundle refresh (pricing:bundle)", () => {
  it("no changes: prices.json and its date stay as they are", () => {
    const plan = planBundleUpdate(BUNDLED, sourceWith(), "2027-01-05");
    expect(plan.changes).toEqual([]);
    expect(plan.file.asOf).toBe(BUNDLED.asOf);
    expect(plan.newModels).toEqual(["gpt-new-1"]);
    expect(plan.file.models["gpt-new-1"]).toBeUndefined(); // never added automatically
  });

  it("patches only the changed number and the date, keeping the hand formatting", () => {
    const plan = planBundleUpdate(BUNDLED, sourceWith((s) => (s["claude-opus-4-5"].output = 30)), "2027-01-05");
    expect(plan.changes).toEqual([{ model: "claude-opus-4-5", field: "output", from: 25, to: 30 }]);
    const patched = patchPricesJson(PRICES_TEXT, plan.changes, plan.file);
    const before = PRICES_TEXT.split("\n");
    const after = patched.split("\n");
    expect(after.length).toBe(before.length);
    const diff = after.map((l, i) => (l !== before[i] ? i : -1)).filter((i) => i >= 0);
    expect(diff).toHaveLength(2); // the asOf line and the model line
    expect(after[diff[1]]).toContain('"claude-opus-4-5": { "provider": "anthropic", "input": 5, "output": 30,');
    expect(JSON.parse(patched).asOf).toBe("2027-01-05");
  });

  it("changes a base rate of a model with a long-context tier without touching the tier", () => {
    const id = Object.keys(BUNDLED.models).find((k) => BUNDLED.models[k].longContext && !BUNDLED.models[k].schedule)!;
    const plan = planBundleUpdate(BUNDLED, sourceWith((s) => (s[id].input = BUNDLED.models[id].input * 2)), "2027-01-05");
    const patched = JSON.parse(patchPricesJson(PRICES_TEXT, plan.changes, plan.file)) as PricingFile;
    expect(patched.models[id].input).toBe(BUNDLED.models[id].input * 2);
    expect(patched.models[id].longContext).toEqual(BUNDLED.models[id].longContext);
  });

  it("does not apply a >5x change and lists it in the report", () => {
    const plan = planBundleUpdate(BUNDLED, sourceWith((s) => (s["claude-opus-4-5"].input = 500)), "2027-01-05");
    expect(plan.changes).toEqual([]);
    expect(plan.skipped).toContainEqual(expect.objectContaining({ model: "claude-opus-4-5", kind: "factor" }));
    const report = formatBundleReport(plan, "https://example.test/prices.json");
    expect(report).toMatch(/Not applied: changed by more than 5x[\s\S]*claude-opus-4-5/);
    expect(report).toMatch(/Models in the source that kerf does not bundle \(1\)[\s\S]*gpt-new-1/);
  });

  it("the report has a table of changes", () => {
    const plan = planBundleUpdate(BUNDLED, sourceWith((s) => (s["claude-opus-4-5"].output = 30)), "2027-01-05");
    expect(formatBundleReport(plan, "u")).toContain("| claude-opus-4-5 | output | 25 | 30 |");
  });

  it("refuses to write when the patch would not match the plan", () => {
    const plan = planBundleUpdate(BUNDLED, sourceWith((s) => (s["claude-opus-4-5"].output = 30)), "2027-01-05");
    expect(() => patchPricesJson(PRICES_TEXT, [{ ...plan.changes[0], model: "no-such-model" }], plan.file)).toThrow(/not found/);
    expect(() => patchPricesJson(PRICES_TEXT, [], plan.file)).toThrow(/does not match/);
  });
});
