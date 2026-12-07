import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  getBundledPricing,
  getUnknownModels,
  isKnownModel,
  loadPricingTable,
  lookupModelPricing,
  normalizeModelId,
  resolveModelPricing,
  selectRates,
  setUnknownModelHandler,
  validatePricingFile,
} from "../src/pricing/registry.js";
import { convertLiteLlm, planPricingUpdate } from "../src/pricing/update.js";
import { calculateMessageCost } from "../src/core/costCalculator.js";
import { parseJsonlContent } from "../src/core/parser.js";
import { runMigrations } from "../src/db/migrations.js";
import { IngestService } from "../src/core/ingest.js";
import type { ParsedMessage } from "../src/types/jsonl.js";

const bundled = getBundledPricing();
const ids = Object.keys(bundled.models);

/**
 * Model ids as tools actually report them, mapped to the price entry they must
 * use. Several of these resolved to Sonnet 4 pricing in v3.3.1.
 */
const FIXTURE_IDS: Record<string, string> = {
  "claude-opus-4-5-20251101": "claude-opus-4-5",
  "claude-opus-4-5": "claude-opus-4-5",
  "claude-opus-4-5@20251101": "claude-opus-4-5",
  "global.anthropic.claude-opus-4-5-20251101-v1:0": "claude-opus-4-5",
  "claude-opus-4-1-20250805": "claude-opus-4-1",
  "claude-opus-4-20250514": "claude-opus-4",
  "claude-opus-4-6": "claude-opus-4-6",
  "global.anthropic.claude-opus-4-6-v1": "claude-opus-4-6",
  "claude-opus-4-7": "claude-opus-4-7",
  "claude-opus-4-8": "claude-opus-4-8",
  "claude-opus-5": "claude-opus-5",
  "claude-opus-5-5": "claude-opus-5-5",
  "claude-opus-5-5[1m]": "claude-opus-5-5",
  "claude-sonnet-4-20250514": "claude-sonnet-4",
  "claude-sonnet-4-5-20250929": "claude-sonnet-4-5",
  "claude-sonnet-4-6": "claude-sonnet-4-6",
  "claude-sonnet-5": "claude-sonnet-5",
  "claude-sonnet-5-5": "claude-sonnet-5-5",
  "claude-haiku-4-5-20251001": "claude-haiku-4-5",
  "claude-haiku-5-5": "claude-haiku-5-5",
  "claude-fable-5": "claude-fable-5",
  "claude-fable-5-1": "claude-fable-5-1",
  "claude-fable-5-2": "claude-fable-5-2",
  "claude-mythos-5-2": "claude-mythos-5-2",
  "gpt-5": "gpt-5",
  "gpt-5-2025-08-07": "gpt-5",
  "gpt-5.1": "gpt-5.1",
  "gpt-5.4": "gpt-5.4",
  "gpt-5.4-mini": "gpt-5.4-mini",
  "gpt-5.5": "gpt-5.5",
  "gpt-5.6-sol": "gpt-5.6-sol",
  "gpt-5.3-codex": "gpt-5.3-codex",
  "gpt-6-sol": "gpt-6-sol",
  "gpt-6.2-astra": "gpt-6.2-astra",
  "gpt-6.1-terra-2026-10-01": "gpt-6.1-terra",
  "openai/gpt-5.2": "gpt-5.2",
  "gemini-3.1-pro-preview": "gemini-3.1-pro-preview",
  "models/gemini-4-carbon": "gemini-4-carbon",
  OPUS: "claude-opus-5-5",
};

function msg(
  model: string,
  usage: Partial<ParsedMessage["usage"]>,
  timestamp = "2026-11-01T00:00:00Z",
): ParsedMessage {
  return {
    id: "m",
    sessionId: "s",
    model,
    timestamp,
    totalCostUsd: null,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      ...usage,
    },
  };
}

afterEach(() => {
  loadPricingTable({ overridePath: null, cachePath: null });
  setUnknownModelHandler(() => {});
});

describe("bundled price file", () => {
  it("is valid", () => {
    expect(validatePricingFile(bundled)).toEqual([]);
  });

  it("every model resolves to its own entry", () => {
    for (const id of ids) expect(lookupModelPricing(id), id).toBe(bundled.models[id]);
  });

  it("every fixture id resolves to the right model, never another model's price", () => {
    for (const [reported, expected] of Object.entries(FIXTURE_IDS)) {
      expect(lookupModelPricing(reported), reported).toBe(bundled.models[expected]);
    }
  });

  it("a newer model id never matches an older model's price", () => {
    for (const id of ids) {
      for (const newer of [`${id}-9`, `${id}.9`, `${id}-mini`, `${id}-codex`, `${id}9`]) {
        if (bundled.models[newer]) continue;
        expect(lookupModelPricing(newer), `${newer} must not resolve to ${id}`).toBeNull();
      }
    }
  });

  it("does not price models that are no longer on the official pages", () => {
    for (const gone of ["gpt-5-codex", "codex-mini-latest", "o4-mini", "gemini-2.5-pro", "claude-haiku-4-20250514"]) {
      expect(lookupModelPricing(gone), gone).toBeNull();
    }
  });

  it("all aliases point at existing models", () => {
    for (const [alias, target] of Object.entries(bundled.aliases ?? {})) {
      expect(bundled.models[target], alias).toBeDefined();
    }
  });
});

describe("normalizeModelId", () => {
  it("strips snapshot dates, provider prefixes and tags", () => {
    expect(normalizeModelId("claude-opus-4-5-20251101")).toBe("claude-opus-4-5");
    expect(normalizeModelId("us.anthropic.claude-opus-4-5-20251101-v1:0")).toBe("claude-opus-4-5");
    expect(normalizeModelId("claude-opus-4-5@20251101")).toBe("claude-opus-4-5");
    expect(normalizeModelId("claude-sonnet-5-5[1m]")).toBe("claude-sonnet-5-5");
    expect(normalizeModelId("gpt-5-2025-08-07")).toBe("gpt-5");
    expect(normalizeModelId("gemini/gemini-3.6-flash")).toBe("gemini-3.6-flash");
  });
});

describe("unknown models", () => {
  it("are priced at $0, flagged, and warned about once with the model name", () => {
    const handler = vi.fn();
    setUnknownModelHandler(handler);
    const cost = calculateMessageCost(msg("gpt-5-codex", { input_tokens: 1_000_000 }));
    calculateMessageCost(msg("gpt-5-codex", { input_tokens: 1_000_000 }));
    expect(cost.totalCost).toBe(0);
    expect(cost.unknownModel).toBe("gpt-5-codex");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith("gpt-5-codex");
    expect(getUnknownModels()).toEqual(["gpt-5-codex"]);
  });

  it("the default warning names the model and says how to fix it", () => {
    setUnknownModelHandler(null);
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    resolveModelPricing("brand-new-model");
    expect(String(write.mock.calls[0][0])).toMatch(/no price for model "brand-new-model".*kerf pricing update/);
    write.mockRestore();
  });

  it("Claude Code synthetic messages are free, not unknown", () => {
    const handler = vi.fn();
    setUnknownModelHandler(handler);
    expect(resolveModelPricing("<synthetic>").unknown).toBeUndefined();
    expect(isKnownModel("<synthetic>")).toBe(true);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("rate selection", () => {
  it("Haiku 5.5 uses the long-context tier above 100K prompt tokens", () => {
    const small = calculateMessageCost(msg("claude-haiku-5-5", { input_tokens: 100_000, output_tokens: 1_000_000 }));
    expect(small.inputCost).toBeCloseTo(0.01, 9);
    expect(small.outputCost).toBeCloseTo(0.5, 9);
    // 90K input + 10,001 cache read = 100,001 prompt tokens: whole request at the higher tier
    const big = calculateMessageCost(
      msg("claude-haiku-5-5", { input_tokens: 90_000, cache_read_input_tokens: 10_001, output_tokens: 1_000_000 }),
    );
    expect(big.inputCost).toBeCloseTo(0.045, 9);
    expect(big.outputCost).toBeCloseTo(2.5, 9);
  });

  it("OpenAI long-context rates apply above 272K", () => {
    const p = lookupModelPricing("gpt-5.4")!;
    expect(selectRates(p, 272_000).input).toBe(2.5);
    expect(selectRates(p, 272_001).input).toBe(5);
  });

  it("scheduled price changes apply by message date", () => {
    const before = calculateMessageCost(msg("gemini-3.6-flash", { input_tokens: 1_000_000 }, "2026-12-31T23:00:00Z"));
    const after = calculateMessageCost(msg("gemini-3.6-flash", { input_tokens: 1_000_000 }, "2027-01-01T00:00:00Z"));
    expect(before.inputCost).toBeCloseTo(0.75, 9);
    expect(after.inputCost).toBeCloseTo(1.5, 9);
  });

  it("1-hour cache writes use the 1-hour rate", () => {
    const cost = calculateMessageCost(
      msg("claude-opus-5-5", { cache_creation_input_tokens: 1_000_000, cache_creation_1h_input_tokens: 400_000 }),
    );
    // 600K x $5 + 400K x $8
    expect(cost.cacheCreationCost).toBeCloseTo(3 + 3.2, 9);
  });

  it("the parser reads the 1-hour cache split from Claude Code JSONL", () => {
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-01T00:00:00Z",
      message: {
        id: "msg_1",
        model: "claude-opus-5-5",
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 300,
          cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
        },
      },
    });
    const [parsed] = parseJsonlContent(line, "s");
    expect(parsed.usage.cache_creation_1h_input_tokens).toBe(200);
  });
});

describe("~/.kerf/pricing.json override", () => {
  const dir = mkdtempSync(join(tmpdir(), "kerf-pricing-"));

  it("overrides and extends the bundled prices", () => {
    const path = join(dir, "ok.json");
    writeFileSync(
      path,
      JSON.stringify({
        schemaVersion: 1,
        asOf: "2026-12-01",
        models: {
          "claude-opus-5-5": { input: 1, output: 2, cacheRead: 0.1, cacheCreation: 1 },
          "my-model": { input: 3, output: 4, cacheRead: 0.3, cacheCreation: 3 },
        },
      }),
    );
    loadPricingTable({ overridePath: path, cachePath: null });
    expect(resolveModelPricing("claude-opus-5-5").input).toBe(1);
    expect(resolveModelPricing("my-model").output).toBe(4);
    expect(resolveModelPricing("claude-sonnet-5-5").input).toBe(2);
  });

  it("ignores an invalid override with an actionable message", () => {
    const path = join(dir, "bad.json");
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, asOf: "x", models: { "Bad-Model-20250101": { input: -1 } } }));
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    loadPricingTable({ overridePath: path, cachePath: null });
    expect(String(write.mock.calls[0][0])).toMatch(/ignoring .*bad\.json.*delete it/);
    write.mockRestore();
    expect(resolveModelPricing("claude-opus-5-5").input).toBe(4);
  });
});

describe("kerf pricing update (LiteLLM source)", () => {
  const sample = JSON.parse(
    readFileSync(join(__dirname, "fixtures", "litellm-sample.json"), "utf-8"),
  ) as Record<string, unknown>;
  const source = convertLiteLlm(sample);

  it("converts per-token prices to per-million and keeps only first-party chat models", () => {
    expect(source["claude-opus-4-5"]).toMatchObject({
      input: 5,
      output: 25,
      cacheRead: 0.5,
      cacheCreation: 6.25,
      cacheCreation1h: 10,
    });
    expect(source["gpt-5.4"]).toMatchObject({ input: 3, output: 15, cacheRead: 0.3 });
    expect(source["gpt-5.4"].longContext).toMatchObject({ aboveInputTokens: 272_000, input: 6, output: 22.5 });
    expect(source["gemini-3.6-flash"]).toBeDefined();
    expect(source["text-embedding-9"]).toBeUndefined();
    expect(Object.keys(source)).not.toContain("azure/gpt-5.4");
  });

  it("prefers the undated entry over a dated snapshot with the same base id", () => {
    expect(source["claude-opus-4-5"].input).toBe(5);
  });

  it("updates known models only, keeps schedules, and skips suspicious jumps", () => {
    const plan = planPricingUpdate(bundled, bundled.models, source, { asOf: "2026-12-02" });
    expect(plan.changes).toContainEqual({ model: "gpt-5.4", field: "input", from: 2.5, to: 3 });
    expect(plan.override.models["gpt-5.4"].input).toBe(3);
    // kerf's own long-context tier is kept
    expect(plan.override.models["gpt-5.4"].longContext?.input).toBe(5);
    // unchanged models are not written to the override
    expect(plan.override.models["claude-opus-4-5"]).toBeUndefined();
    expect(plan.skipped.map((s) => s.model)).toEqual(expect.arrayContaining(["gemini-3.6-flash", "gpt-5"]));
    expect(plan.added).toEqual([]);
    expect(validatePricingFile(plan.override)).toEqual([]);
  });

  it("--all adds models kerf does not know yet", () => {
    const plan = planPricingUpdate(bundled, bundled.models, source, { all: true, asOf: "2026-12-02" });
    expect(plan.added).toContain("gpt-9-preview");
    expect(plan.override.models["gpt-9-preview"]).toMatchObject({ input: 1, output: 2 });
  });
});

describe("repriceUnpriced", () => {
  it("re-prices $0 rows whose model is now known and refreshes session totals", () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const ingest = new IngestService(db);
    ingest.writeSession(
      {
        sessionId: "s1",
        filePath: "x",
        messages: [msg("later-model", { input_tokens: 1_000_000 }, "2026-11-01T00:00:00Z")],
        totalInputTokens: 1_000_000,
        totalOutputTokens: 0,
        totalCacheReadTokens: 0,
        totalCacheCreationTokens: 0,
        totalCostUsd: 0,
        startTime: "2026-11-01T00:00:00Z",
        endTime: "2026-11-01T00:00:00Z",
        messageCount: 1,
      },
      "/p",
      "claude-code",
      "x",
    );
    expect(ingest.repriceUnpriced()).toEqual({ messages: 0, sessions: 0 });

    const dir = mkdtempSync(join(tmpdir(), "kerf-reprice-"));
    const path = join(dir, "pricing.json");
    writeFileSync(
      path,
      JSON.stringify({
        schemaVersion: 1,
        asOf: "2026-12-01",
        models: { "later-model": { input: 2, output: 0, cacheRead: 0, cacheCreation: 0 } },
      }),
    );
    loadPricingTable({ overridePath: path, cachePath: null });
    expect(ingest.repriceUnpriced()).toEqual({ messages: 1, sessions: 1 });
    const row = db.prepare("SELECT total_cost_usd FROM sessions_meta WHERE session_id = 's1'").get() as {
      total_cost_usd: number;
    };
    expect(row.total_cost_usd).toBeCloseTo(2, 9);
    db.close();
  });
});
