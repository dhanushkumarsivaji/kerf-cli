import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONTEXT_ESTIMATES, getContextEstimates } from "../src/core/config.js";

describe("context-window estimates (finding H)", () => {
  const cfg = (data: unknown): string => {
    const p = join(mkdtempSync(join(tmpdir(), "kerf-ctx-")), "config.json");
    writeFileSync(p, JSON.stringify(data));
    return p;
  };

  it("uses the documented defaults when nothing is configured", () => {
    expect(getContextEstimates(join(tmpdir(), "missing", "config.json"))).toEqual(DEFAULT_CONTEXT_ESTIMATES);
  });

  it("applies overrides from config.json", () => {
    const e = getContextEstimates(cfg({ context: { windowTokens: 1_000_000, mcpTokensPerTool: 400 } }));
    expect(e.windowTokens).toBe(1_000_000);
    expect(e.mcpTokensPerTool).toBe(400);
    expect(e.systemPromptTokens).toBe(DEFAULT_CONTEXT_ESTIMATES.systemPromptTokens);
  });

  it("ignores invalid values", () => {
    const e = getContextEstimates(cfg({ context: { windowTokens: -5, builtInToolsTokens: "big" } }));
    expect(e).toEqual(DEFAULT_CONTEXT_ESTIMATES);
  });
});
