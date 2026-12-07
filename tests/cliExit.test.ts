import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { runCli } from "../src/cli/run.js";
import { exitCli, isCliExit } from "../src/cli/exit.js";
import { registerStatusCommand } from "../src/cli/commands/status.js";
import { writeFileAtomic, writeJsonAtomic } from "../src/core/atomicWrite.js";
import { getPricingSources, loadPricingTable, getBundledPricing } from "../src/pricing/registry.js";
import { readRefreshState, type RefreshPaths } from "../src/pricing/autoRefresh.js";
import type { PricingCacheFile, PricingFile } from "../src/types/pricing.js";

const SAMPLE = readFileSync(join(__dirname, "fixtures", "litellm-sample.json"), "utf-8");
const BUNDLED: PricingFile = {
  schemaVersion: 1,
  asOf: "2026-12-01",
  models: {
    "claude-opus-4-5": { provider: "anthropic", input: 5, output: 25, cacheRead: 0.5, cacheCreation: 6.25, cacheCreation1h: 10 },
    "gpt-5.4": { provider: "openai", input: 2.5, output: 15, cacheRead: 0.25, cacheCreation: 2.5 },
  },
};

function paths(): RefreshPaths {
  const dir = mkdtempSync(join(tmpdir(), "kerf-exit-"));
  return {
    cachePath: join(dir, "pricing-cache.json"),
    statePath: join(dir, "pricing-refresh.json"),
    pendingPath: join(dir, "unknown-models.json"),
    configPath: join(dir, "config.json"),
    overridePath: join(dir, "pricing.json"),
  };
}

/** A download that takes `ms` to arrive, like a slow network. */
function slowFetch(ms: number) {
  return vi.fn(
    (_u: string | URL | Request, _i?: RequestInit) =>
      new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(SAMPLE, { status: 200 })), ms)),
  );
}

afterEach(() => {
  loadPricingTable({ overridePath: null, cachePath: null });
  process.exitCode = undefined;
});

describe("one exit path (exitCli) waits for a refresh in progress", () => {
  it("exitCli throws a CliExit carrying the code", () => {
    let caught: unknown;
    try {
      exitCli(3);
    } catch (err) {
      caught = err;
    }
    expect(isCliExit(caught) && caught.code).toBe(3);
  });

  it("a fast command with a refresh due ends with a complete cache", async () => {
    const p = paths();
    const f = slowFetch(300);
    const program = new Command().exitOverride();
    registerStatusCommand(program);
    const lines: string[] = [];
    const started = Date.now();
    // `status --period bogus` fails validation at once and calls exitCli(1).
    const result = await runCli(program, ["node", "kerf", "status", "--period", "bogus"], {
      paths: p,
      bundled: BUNDLED,
      env: {},
      fetch: f as unknown as typeof fetch,
      write: (l) => lines.push(l),
      reprice: () => null,
    });
    expect(result).toEqual({ code: 1, forced: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(250); // it waited for the download
    expect(f).toHaveBeenCalledOnce();
    const cache = JSON.parse(readFileSync(p.cachePath, "utf-8")) as PricingCacheFile;
    expect(cache.models["gpt-9-preview"]).toBeDefined();
    expect(readRefreshState(p.statePath).lastResult).toBe("updated");
    expect(lines[0]).toMatch(/refreshing model prices/); // the one-time notice
  });

  it("commands that never refresh do not wait or download", async () => {
    const p = paths();
    const f = slowFetch(10);
    const program = new Command().exitOverride();
    program.command("pricing").action(() => exitCli(2));
    const result = await runCli(program, ["node", "kerf", "pricing"], { paths: p, bundled: BUNDLED, env: {}, fetch: f as unknown as typeof fetch });
    expect(result).toEqual({ code: 2, forced: true });
    expect(f).not.toHaveBeenCalled();
  });

  it("a normal finish keeps the command's exitCode and does not force an exit", async () => {
    const program = new Command().exitOverride();
    program.command("ok").action(() => {
      process.exitCode = 4;
    });
    const result = await runCli(program, ["node", "kerf", "ok"], { paths: paths(), env: { KERF_PRICING_AUTO_REFRESH: "0" } });
    expect(result).toEqual({ code: 4, forced: false });
  });

  it("an unexpected error still surfaces after the refresh finishes", async () => {
    const p = paths();
    const program = new Command().exitOverride();
    program.command("boom").action(() => {
      throw new Error("boom");
    });
    await expect(
      runCli(program, ["node", "kerf", "boom"], { paths: p, bundled: BUNDLED, env: {}, fetch: slowFetch(50) as unknown as typeof fetch, write: () => {}, reprice: () => null }),
    ).rejects.toThrow("boom");
    expect(existsSync(p.cachePath)).toBe(true);
  });

  it("no command calls process.exit() except Ctrl+C handlers", () => {
    const dir = join(__dirname, "..", "src", "cli", "commands");
    for (const f of readdirSync(dir)) {
      const lines = readFileSync(join(dir, f), "utf-8").split("\n");
      lines.forEach((line, i) => {
        if (!line.includes("process.exit(")) return;
        expect(lines.slice(Math.max(0, i - 4), i).join("\n"), `${f}:${i + 1}`).toContain('process.on("SIGINT"');
      });
    }
  });
});

describe("atomic writes", () => {
  it("leaves no temp file behind and the result is complete", () => {
    const dir = mkdtempSync(join(tmpdir(), "kerf-atomic-"));
    const target = join(dir, "pricing-cache.json");
    writeJsonAtomic(target, { a: 1 });
    writeJsonAtomic(target, { a: 2 });
    expect(JSON.parse(readFileSync(target, "utf-8"))).toEqual({ a: 2 });
    expect(readdirSync(dir)).toEqual(["pricing-cache.json"]);
  });

  it("many writers in a row: the file always parses", () => {
    const dir = mkdtempSync(join(tmpdir(), "kerf-atomic-"));
    const target = join(dir, "x.json");
    const big = { models: Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`m${i}`, { input: i }])) };
    for (let i = 0; i < 20; i++) {
      writeJsonAtomic(target, { ...big, i });
      expect((JSON.parse(readFileSync(target, "utf-8")) as { i: number }).i).toBe(i);
    }
    expect(readdirSync(dir)).toEqual(["x.json"]);
  });

  it("a failed rename keeps the old target and removes the temp file", () => {
    const dir = mkdtempSync(join(tmpdir(), "kerf-atomic-"));
    const target = join(dir, "busy");
    mkdirSync(target); // a directory cannot be replaced by a file
    writeFileSync(join(target, "keep.txt"), "old");
    expect(() => writeFileAtomic(target, "new")).toThrow();
    expect(readFileSync(join(target, "keep.txt"), "utf-8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["busy"]);
  });
});

describe("price source per model (kerf pricing list)", () => {
  it("labels each model override, downloaded or bundled", () => {
    const p = paths();
    const asOf = getBundledPricing().asOf;
    writeFileSync(
      p.cachePath,
      JSON.stringify({
        schemaVersion: 1,
        asOf,
        fetchedAt: `${asOf}T12:00:00Z`,
        models: {
          "gpt-9-preview": { input: 1, output: 2, cacheRead: 1, cacheCreation: 1 },
          "claude-opus-5-5": { input: 4.4, output: 22, cacheRead: 0.22, cacheCreation: 5.5 },
        },
      }),
    );
    writeFileSync(
      p.overridePath,
      JSON.stringify({ schemaVersion: 1, asOf, models: { "claude-opus-5-5": { input: 9, output: 9, cacheRead: 9, cacheCreation: 9 } } }),
    );
    loadPricingTable({ overridePath: p.overridePath, cachePath: p.cachePath });
    const s = getPricingSources();
    expect(s["gpt-9-preview"]).toBe("downloaded");
    expect(s["claude-opus-5-5"]).toBe("override");
    expect(s["claude-sonnet-5-5"]).toBe("bundled");
  });
});
