import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  autoRefreshDisabledReason,
  maybeStartAutoRefresh,
  readPendingUnknown,
  readRefreshState,
  recordPendingUnknown,
  refreshDue,
  refreshNotice,
  refreshPrices,
  type RefreshDeps,
  type RefreshPaths,
} from "../src/pricing/autoRefresh.js";
import { finishAutoRefresh, commandAllowsRefresh } from "../src/cli/autoRefresh.js";
import {
  getBundledPricing,
  getPricingInfo,
  loadPricingTable,
  lookupModelPricing,
  resolveModelPricing,
} from "../src/pricing/registry.js";
import { runHook } from "../src/hooks/handlers.js";
import { pricesCheck } from "../src/cli/commands/doctor.js";
import type { PricingCacheFile, PricingFile } from "../src/types/pricing.js";
import { assistantLine, makeSandbox } from "./helpers/transcripts.js";

const SAMPLE = readFileSync(join(__dirname, "fixtures", "litellm-sample.json"), "utf-8");

/** A small bundle that the LiteLLM fixture fully covers. */
const BUNDLED: PricingFile = {
  schemaVersion: 1,
  asOf: "2026-12-01",
  models: {
    "claude-opus-4-5": { provider: "anthropic", input: 5, output: 25, cacheRead: 0.5, cacheCreation: 6.25, cacheCreation1h: 10 },
    "gpt-5.4": { provider: "openai", input: 2.5, output: 15, cacheRead: 0.25, cacheCreation: 2.5 },
    // The fixture has gpt-5 input at $125/M: a 100x jump that must be rejected.
    "gpt-5": { provider: "openai", input: 1.25, output: 10, cacheRead: 0.125, cacheCreation: 1.25 },
  },
};

const NOW = new Date("2026-12-03T10:00:00Z");
const HOUR = 3_600_000;

function sandbox(): RefreshPaths {
  const dir = mkdtempSync(join(tmpdir(), "kerf-refresh-"));
  return {
    cachePath: join(dir, "pricing-cache.json"),
    statePath: join(dir, "pricing-refresh.json"),
    pendingPath: join(dir, "unknown-models.json"),
    configPath: join(dir, "config.json"),
    overridePath: join(dir, "pricing.json"),
  };
}

function okFetch(body: string = SAMPLE, headers: Record<string, string> = { etag: '"v1"' }) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(body, { status: 200, headers }));
}

function deps(paths: RefreshPaths, extra: Partial<RefreshDeps> = {}): RefreshDeps {
  return { paths, bundled: BUNDLED, now: () => NOW, env: {}, fetch: okFetch() as unknown as typeof fetch, ...extra };
}

const readCache = (p: RefreshPaths): PricingCacheFile => JSON.parse(readFileSync(p.cachePath, "utf-8")) as PricingCacheFile;

afterEach(() => {
  loadPricingTable({ overridePath: null, cachePath: null });
  vi.unstubAllGlobals();
});

describe("auto-refresh switches", () => {
  it("is on by default", () => {
    expect(autoRefreshDisabledReason({}, sandbox().configPath)).toBeNull();
  });

  it("is off with KERF_PRICING_AUTO_REFRESH=0 / false / off", () => {
    for (const v of ["0", "false", "OFF", "no"]) {
      expect(autoRefreshDisabledReason({ KERF_PRICING_AUTO_REFRESH: v }, sandbox().configPath)).toMatch(/KERF_PRICING_AUTO_REFRESH/);
    }
    expect(autoRefreshDisabledReason({ KERF_PRICING_AUTO_REFRESH: "1" }, sandbox().configPath)).toBeNull();
  });

  it("is off when CI=true, but not when CI=false", () => {
    expect(autoRefreshDisabledReason({ CI: "true" }, sandbox().configPath)).toMatch(/CI/);
    expect(autoRefreshDisabledReason({ CI: "false" }, sandbox().configPath)).toBeNull();
  });

  it('is off with {"pricing": {"autoRefresh": false}} in config.json', () => {
    const p = sandbox();
    writeFileSync(p.configPath, JSON.stringify({ pricing: { autoRefresh: false } }));
    expect(autoRefreshDisabledReason({}, p.configPath)).toMatch(/autoRefresh/);
  });

  it("never runs for the hook, status line, MCP server or pricing commands", () => {
    for (const c of ["hook", "statusline", "mcp", "pricing"]) expect(commandAllowsRefresh(c)).toBe(false);
    for (const c of ["report", "sync", "doctor", "guard"]) expect(commandAllowsRefresh(c)).toBe(true);
  });
});

describe("refreshDue", () => {
  it("is due when never attempted, and again after 24 hours", () => {
    expect(refreshDue({}, [], NOW)).toEqual({ due: true, reason: "daily" });
    const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
    expect(refreshDue({ lastAttemptAt: at(23 * HOUR) }, [], NOW).due).toBe(false);
    expect(refreshDue({ lastAttemptAt: at(24 * HOUR) }, [], NOW).due).toBe(true);
  });

  it("an unknown model triggers an early refresh, at most once an hour and once per model", () => {
    const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
    expect(refreshDue({ lastAttemptAt: at(2 * HOUR) }, ["gpt-9"], NOW)).toEqual({ due: true, reason: "unknown-model", models: ["gpt-9"] });
    expect(refreshDue({ lastAttemptAt: at(30 * 60_000) }, ["gpt-9"], NOW).due).toBe(false);
    expect(refreshDue({ lastAttemptAt: at(2 * HOUR), unknownTried: { "gpt-9": at(2 * HOUR) } }, ["gpt-9"], NOW).due).toBe(false);
  });
});

describe("refreshPrices", () => {
  it("stores checked prices, adds new models, and keeps the old price on a >5x change", async () => {
    const p = sandbox();
    const out = await refreshPrices(deps(p), ["gpt-9-preview"]);
    expect(out.status).toBe("updated");
    const cache = readCache(p);
    expect(cache.models["gpt-5.4"]).toMatchObject({ input: 3, output: 15 });
    expect(cache.models["gpt-9-preview"]).toMatchObject({ input: 1, output: 2 });
    expect(cache.models["gpt-5"]).toBeUndefined(); // unchanged from bundle, so not stored
    expect(cache.models["claude-opus-4-5"]).toBeUndefined(); // same as bundle
    expect(cache.rejected).toEqual([expect.objectContaining({ model: "gpt-5" })]);
    expect(out.messages.join("\n")).toMatch(/kept the old price for gpt-5.*more than 5x/);
    expect(out.changed).toEqual(expect.arrayContaining(["gpt-5.4", "gpt-9-preview"]));
    expect(out.newlyPriced).toEqual(["gpt-9-preview"]);
    expect(readRefreshState(p.statePath)).toMatchObject({ lastResult: "updated", etag: '"v1"', unknownTried: { "gpt-9-preview": NOW.toISOString() } });
  });

  it("offline: keeps the previous cache and does not throw", async () => {
    const p = sandbox();
    await refreshPrices(deps(p));
    const before = readFileSync(p.cachePath, "utf-8");
    const offline = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const out = await refreshPrices(deps(p, { fetch: offline as unknown as typeof fetch }));
    expect(out.status).toBe("failed");
    expect(out.messages[0]).toMatch(/could not download prices \(fetch failed\); using the prices kerf already has/);
    expect(readFileSync(p.cachePath, "utf-8")).toBe(before);
    expect(readRefreshState(p.statePath)).toMatchObject({ lastResult: "failed", lastError: expect.stringMatching(/fetch failed/) });
  });

  it("offline with no cache: nothing is written and the bundled prices stay in use", async () => {
    const p = sandbox();
    const offline = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    expect((await refreshPrices(deps(p, { fetch: offline as unknown as typeof fetch }))).status).toBe("failed");
    expect(existsSync(p.cachePath)).toBe(false);
  });

  it("rejects an HTTP error", async () => {
    const p = sandbox();
    const out = await refreshPrices(deps(p, { fetch: okFetch("nope", {}) as unknown as typeof fetch }));
    expect(out.status).toBe("failed"); // "nope" is not JSON
    const e500 = vi.fn(async () => new Response("", { status: 500 }));
    expect((await refreshPrices(deps(p, { fetch: e500 as unknown as typeof fetch }))).error).toMatch(/HTTP 500/);
  });

  it("bad download: invalid JSON keeps the old cache", async () => {
    const p = sandbox();
    await refreshPrices(deps(p));
    const before = readFileSync(p.cachePath, "utf-8");
    const out = await refreshPrices(deps(p, { fetch: okFetch(SAMPLE.slice(0, 200)) as unknown as typeof fetch }));
    expect(out.status).toBe("failed");
    expect(out.messages[0]).toMatch(/ignored the downloaded prices.*Kept the previous prices/);
    expect(readFileSync(p.cachePath, "utf-8")).toBe(before);
  });

  it("bad download: a file missing most known models is rejected as truncated", async () => {
    const p = sandbox();
    const partial = JSON.stringify({ "gpt-9-preview": JSON.parse(SAMPLE)["gpt-9-preview"] });
    const out = await refreshPrices(deps(p, { fetch: okFetch(partial) as unknown as typeof fetch }));
    expect(out.error).toMatch(/only prices 0% of kerf's known models.*truncated/);
    expect(existsSync(p.cachePath)).toBe(false);
  });

  it("bad download: a JSON array is rejected", async () => {
    const p = sandbox();
    expect((await refreshPrices(deps(p, { fetch: okFetch("[]") as unknown as typeof fetch }))).error).toMatch(/not a JSON object/);
  });

  it("bad download: refuses a file over the size cap", async () => {
    const p = sandbox();
    const declared = okFetch(SAMPLE, { "content-length": String(SAMPLE.length) });
    expect((await refreshPrices(deps(p, { fetch: declared as unknown as typeof fetch, maxBytes: 100 }))).error).toMatch(/over the 100-byte limit/);
    const streamed = vi.fn(async () => new Response(new Blob([SAMPLE]).stream(), { status: 200 }));
    expect((await refreshPrices(deps(p, { fetch: streamed as unknown as typeof fetch, maxBytes: 100 }))).error).toMatch(/over the 100-byte limit/);
  });

  it("sends the ETag and treats 304 as unchanged", async () => {
    const p = sandbox();
    await refreshPrices(deps(p));
    const notModified = vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => new Response(null, { status: 304 }));
    const out = await refreshPrices(deps(p, { fetch: notModified as unknown as typeof fetch }));
    expect(out.status).toBe("unchanged");
    expect((notModified.mock.calls[0][1]?.headers as Record<string, string>)["If-None-Match"]).toBe('"v1"');
  });

  it("does not send the ETag when the cache file is gone", async () => {
    const p = sandbox();
    writeFileSync(p.statePath, JSON.stringify({ etag: '"v1"' }));
    const f = okFetch();
    await refreshPrices(deps(p, { fetch: f as unknown as typeof fetch }));
    expect((f.mock.calls[0][1]?.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();
  });

  it("a later download is compared with the previous cache, not only the bundle", async () => {
    const p = sandbox();
    await refreshPrices(deps(p)); // gpt-5.4 input 2.5 -> 3
    const sample = JSON.parse(SAMPLE) as Record<string, Record<string, unknown>>;
    sample["gpt-5.4"].input_cost_per_token = 3.3e-6;
    const out = await refreshPrices(deps(p, { fetch: okFetch(JSON.stringify(sample)) as unknown as typeof fetch }));
    expect(out.changed).toContain("gpt-5.4");
    expect(readCache(p).models["gpt-5.4"].input).toBeCloseTo(3.3);
  });
});

describe("price layers: bundled < downloaded cache < user overrides", () => {
  const bundledAsOf = getBundledPricing().asOf;

  function writeCache(path: string, fetchedAt: string): void {
    const cache: PricingCacheFile = {
      schemaVersion: 1,
      asOf: fetchedAt.slice(0, 10),
      fetchedAt,
      models: {
        "claude-opus-5-5": { provider: "anthropic", input: 4.4, output: 22, cacheRead: 0.22, cacheCreation: 5.5 },
        "gpt-9-preview": { provider: "openai", input: 1, output: 2, cacheRead: 1, cacheCreation: 1 },
      },
    };
    writeFileSync(path, JSON.stringify(cache));
  }

  it("a fresh cache prices new models and updates bundled ones", () => {
    const p = sandbox();
    writeCache(p.cachePath, `${bundledAsOf}T12:00:00Z`);
    loadPricingTable({ overridePath: null, cachePath: p.cachePath });
    expect(lookupModelPricing("gpt-9-preview")?.input).toBe(1);
    expect(lookupModelPricing("claude-opus-5-5")?.input).toBe(4.4);
    expect(getPricingInfo().cache).toMatchObject({ models: 2 });
  });

  it("a cache older than the bundle only adds models; it never brings back older prices", () => {
    const p = sandbox();
    writeCache(p.cachePath, "2020-01-01T00:00:00Z");
    loadPricingTable({ overridePath: null, cachePath: p.cachePath });
    expect(lookupModelPricing("gpt-9-preview")?.input).toBe(1);
    expect(lookupModelPricing("claude-opus-5-5")?.input).toBe(getBundledPricing().models["claude-opus-5-5"].input);
  });

  it("user overrides beat the cache", () => {
    const p = sandbox();
    writeCache(p.cachePath, `${bundledAsOf}T12:00:00Z`);
    writeFileSync(
      p.overridePath,
      JSON.stringify({ schemaVersion: 1, asOf: bundledAsOf, models: { "gpt-9-preview": { input: 7, output: 7, cacheRead: 7, cacheCreation: 7 } } }),
    );
    loadPricingTable({ overridePath: p.overridePath, cachePath: p.cachePath });
    expect(lookupModelPricing("gpt-9-preview")?.input).toBe(7);
  });

  it("an invalid cache file is ignored", () => {
    const p = sandbox();
    writeFileSync(p.cachePath, '{"schemaVersion":1,"models":{"x":{"input":-1}}}');
    loadPricingTable({ overridePath: null, cachePath: p.cachePath });
    expect(getPricingInfo().cache).toBeNull();
  });
});

describe("maybeStartAutoRefresh (normal commands)", () => {
  it("prints the one-time notice (what, where, how to turn off) only on the first refresh", async () => {
    const p = sandbox();
    const lines: string[] = [];
    await maybeStartAutoRefresh(deps(p), [], (l) => lines.push(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("raw.githubusercontent.com/BerriAI/litellm");
    expect(lines[0]).toMatch(/sends no data about you/);
    expect(lines[0]).toMatch(/KERF_PRICING_AUTO_REFRESH=0/);
    expect(lines[0]).toBe(refreshNotice());
    // Next day: refresh again, no notice.
    const later = () => new Date(NOW.getTime() + 25 * HOUR);
    const again = maybeStartAutoRefresh(deps(p, { now: later }), [], (l) => lines.push(l));
    expect(again).not.toBeNull();
    await again;
    expect(lines).toHaveLength(1);
  });

  it("does not download when switched off, in CI, or within 24 hours", async () => {
    const p = sandbox();
    const f = okFetch();
    expect(maybeStartAutoRefresh(deps(p, { fetch: f as unknown as typeof fetch, env: { CI: "true" } }), [], () => {})).toBeNull();
    expect(maybeStartAutoRefresh(deps(p, { fetch: f as unknown as typeof fetch, env: { KERF_PRICING_AUTO_REFRESH: "0" } }), [], () => {})).toBeNull();
    expect(f).not.toHaveBeenCalled();
    await maybeStartAutoRefresh(deps(p, { fetch: f as unknown as typeof fetch }), [], () => {});
    expect(maybeStartAutoRefresh(deps(p, { fetch: f as unknown as typeof fetch }), [], () => {})).toBeNull();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("unknown model: a model the hook noted triggers a refresh after an hour", async () => {
    const p = sandbox();
    await maybeStartAutoRefresh(deps(p), [], () => {});
    recordPendingUnknown(["claude-new-9"], p.pendingPath);
    expect(readPendingUnknown(p.pendingPath)).toEqual(["claude-new-9"]);
    const in30m = () => new Date(NOW.getTime() + 30 * 60_000);
    const in2h = () => new Date(NOW.getTime() + 2 * HOUR);
    expect(maybeStartAutoRefresh(deps(p, { now: in30m }), [], () => {})).toBeNull();
    const started = maybeStartAutoRefresh(deps(p, { now: in2h }), [], () => {});
    expect(started).not.toBeNull();
    await started;
    expect(readRefreshState(p.statePath).unknownTried).toHaveProperty("claude-new-9");
    // Tried once and still unknown: no more early refreshes for it.
    const in4h = () => new Date(NOW.getTime() + 4 * HOUR);
    expect(maybeStartAutoRefresh(deps(p, { now: in4h }), [], () => {})).toBeNull();
  });
});

describe("finishAutoRefresh", () => {
  it("prints warnings and re-costs $0 messages after new prices arrive", async () => {
    const p = sandbox();
    const lines: string[] = [];
    const reprice = vi.fn(() => ({ messages: 4, sessions: 1 }));
    const started = maybeStartAutoRefresh(deps(p), [], () => {});
    await finishAutoRefresh(started, { ...deps(p), write: (l) => lines.push(l), reprice });
    expect(reprice).toHaveBeenCalledOnce();
    expect(lines.join("\n")).toMatch(/kept the old price for gpt-5/);
    expect(lines.join("\n")).toMatch(/re-costed 4 stored messages/);
  });

  it("unknown model seen by the command starts a refresh even when none was due at launch", async () => {
    const p = sandbox();
    writeFileSync(p.statePath, JSON.stringify({ lastAttemptAt: new Date(NOW.getTime() - 2 * HOUR).toISOString(), noticeShown: true }));
    loadPricingTable({ overridePath: null, cachePath: null });
    resolveModelPricing("gpt-9-preview"); // the command met a model with no price
    const f = okFetch();
    const out = await finishAutoRefresh(null, { ...deps(p, { fetch: f as unknown as typeof fetch }), write: () => {}, reprice: () => null });
    expect(f).toHaveBeenCalledOnce();
    expect(out?.newlyPriced).toEqual(["gpt-9-preview"]);
    expect(readPendingUnknown(p.pendingPath)).toContain("gpt-9-preview");
  });

  it("does nothing when no refresh ran and no unknown model was seen", async () => {
    const p = sandbox();
    const f = okFetch();
    expect(await finishAutoRefresh(null, { ...deps(p, { fetch: f as unknown as typeof fetch }), write: () => {} })).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });
});

describe("hook and status line never download", () => {
  it("records an unknown model for the next command instead of fetching", () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("the hook must not fetch");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const sb = makeSandbox();
    const pendingPath = join(sb.root, "kerf", "unknown-models.json");
    sb.append(sb.transcript("s1"), assistantLine("m1", { model: "claude-brand-new-7" }));
    const stdin = JSON.stringify({ session_id: "s1", transcript_path: sb.transcript("s1"), cwd: sb.projectPath });
    const out = runHook("statusline", stdin, { deps: sb.deps(), projectDir: sb.projectPath, pendingPath });
    expect(out.exitCode).toBe(0);
    runHook("pre-tool-use", JSON.stringify({ ...JSON.parse(stdin), tool_name: "Bash", tool_input: {} }), {
      deps: sb.deps(),
      projectDir: sb.projectPath,
      pendingPath,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readPendingUnknown(pendingPath)).toEqual(["claude-brand-new-7"]);
  });

  it("writes nothing when every model is priced", () => {
    const sb = makeSandbox();
    const pendingPath = join(sb.root, "kerf", "unknown-models.json");
    sb.append(sb.transcript("s1"), assistantLine("m1"));
    loadPricingTable({ overridePath: null, cachePath: null });
    runHook("statusline", JSON.stringify({ session_id: "s1", transcript_path: sb.transcript("s1") }), { deps: sb.deps(), projectDir: sb.projectPath, pendingPath });
    expect(existsSync(pendingPath)).toBe(false);
  });
});

describe("kerf doctor: Prices check", () => {
  const info = (cache: ReturnType<typeof getPricingInfo>["cache"] = null): ReturnType<typeof getPricingInfo> => ({
    asOf: "2026-12-02",
    bundledAsOf: "2026-12-02",
    overridePath: null,
    cache,
    modelCount: 59,
  });

  it("shows the price date, source and auto-refresh state", () => {
    const c = pricesCheck({
      info: info({ path: "/x/pricing-cache.json", fetchedAt: "2026-12-03T09:00:00Z", models: 12 }),
      cache: null,
      state: { lastAttemptAt: "2026-12-03T09:00:00Z", lastResult: "updated", lastSuccessAt: "2026-12-03T09:00:00Z" },
      disabled: null,
      now: NOW,
    });
    expect(c.status).toBe("ok");
    expect(c.message).toMatch(/bundled prices as of 2026-12-02/);
    expect(c.message).toMatch(/from LiteLLM \(12 models differ/);
    expect(c.message).toMatch(/auto-refresh on/);
    expect(c.message).toMatch(/last refresh .*: updated/);
  });

  it("warns when refreshes have failed for over a week, and names the reason auto-refresh is off", () => {
    const failing = pricesCheck({
      info: info(),
      cache: null,
      state: { lastAttemptAt: NOW.toISOString(), lastResult: "failed", lastError: "could not download prices (fetch failed)", lastSuccessAt: "2026-11-01T00:00:00Z" },
      disabled: null,
      now: NOW,
    });
    expect(failing.status).toBe("warn");
    expect(failing.fix).toMatch(/proxy/);
    const off = pricesCheck({ info: info(), cache: null, state: {}, disabled: "CI=true", now: NOW });
    expect(off.status).toBe("ok");
    expect(off.message).toMatch(/auto-refresh off \(CI=true\)/);
  });

  it("warns about prices kept because of a >5x change", () => {
    const cache: PricingCacheFile = { schemaVersion: 1, asOf: "2026-12-03", fetchedAt: NOW.toISOString(), models: {}, rejected: [{ model: "gpt-5", reason: "x" }] };
    const c = pricesCheck({ info: info(), cache, state: {}, disabled: null, now: NOW });
    expect(c.status).toBe("warn");
    expect(c.message).toMatch(/kept old prices for gpt-5/);
  });
});

describe("tests never touch the real ~/.kerf", () => {
  it("setup loads only the bundled prices", () => {
    expect(getPricingInfo().cache).toBeNull();
  });
});
