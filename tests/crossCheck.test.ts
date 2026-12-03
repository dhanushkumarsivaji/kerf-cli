import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareCosts,
  crossCheckWarning,
  readCrossCheckSettings,
  readCrossCheckState,
  recordCrossCheck,
  takeCrossCheckWarnings,
  type CrossCheckResult,
} from "../src/guard/crossCheck.js";
import { renderStatusline } from "../src/hooks/statusline.js";
import { crossCheckCheck } from "../src/cli/commands/doctor.js";
import { finishAutoRefresh } from "../src/cli/autoRefresh.js";
import type { RefreshOutcome } from "../src/pricing/autoRefresh.js";
import { assistantLine, makeSandbox, type Sandbox } from "./helpers/transcripts.js";

const SETTINGS = { percent: 5, minUsd: 0.5 };
const NOW = new Date("2026-12-03T12:00:00Z");
const tmpFile = (): string => join(mkdtempSync(join(tmpdir(), "kerf-xc-")), "cross-check.json");

function input(sb: Sandbox, usd: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: "s1",
    transcript_path: sb.transcript("s1"),
    cwd: sb.projectPath,
    model: { id: "claude-sonnet-4-6" },
    cost: { total_cost_usd: usd },
    ...extra,
  };
}

describe("compareCosts (5%, $0.50 by default)", () => {
  const base = { sessionId: "s1", model: "claude-sonnet-4-6" };

  it("defaults are 5% and $0.50, configurable in config.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "kerf-xc-"));
    expect(readCrossCheckSettings(join(dir, "missing.json"))).toEqual(SETTINGS);
    writeFileSync(join(dir, "c.json"), JSON.stringify({ pricing: { crossCheckPercent: 10, crossCheckMinUsd: 2 } }));
    expect(readCrossCheckSettings(join(dir, "c.json"))).toEqual({ percent: 10, minUsd: 2 });
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ pricing: { crossCheckPercent: -1 } }));
    expect(readCrossCheckSettings(join(dir, "bad.json"))).toEqual(SETTINGS);
  });

  it("skips sessions under $0.50 (Claude Code's own figure)", () => {
    expect(compareCosts({ ...base, nativeUsd: 0.49, tableUsd: 0.1 }, SETTINGS, NOW)).toBeNull();
  });

  it("within 5% is OK, over 5% is a mismatch, in either direction", () => {
    expect(compareCosts({ ...base, nativeUsd: 1, tableUsd: 0.96 }, SETTINGS, NOW)?.ok).toBe(true);
    expect(compareCosts({ ...base, nativeUsd: 1, tableUsd: 1.05 }, SETTINGS, NOW)?.ok).toBe(true);
    expect(compareCosts({ ...base, nativeUsd: 1, tableUsd: 0.94 }, SETTINGS, NOW)).toMatchObject({ ok: false, diffPercent: expect.closeTo(6, 5) });
    expect(compareCosts({ ...base, nativeUsd: 1, tableUsd: 1.2 }, SETTINGS, NOW)?.ok).toBe(false);
  });
});

describe("the warning", () => {
  const r: CrossCheckResult = {
    at: NOW.toISOString(),
    sessionId: "s1",
    model: "claude-sonnet-5-5",
    nativeUsd: 2,
    tableUsd: 1.5,
    diffPercent: 25,
    ok: false,
  };

  it("names the model, both figures, and says both are estimates", () => {
    const w = crossCheckWarning(r, SETTINGS);
    expect(w).toContain("claude-sonnet-5-5");
    expect(w).toContain("$2.00");
    expect(w).toContain("$1.50");
    expect(w).toContain("25% higher");
    expect(w).toMatch(/Both are estimates, not your bill/);
    expect(w).toMatch(/may be stale/);
    expect(w).toMatch(/kerf pricing update --dry-run/);
  });

  it("mentions fast mode when the session used it", () => {
    expect(crossCheckWarning({ ...r, fastMode: true }, SETTINGS)).toMatch(/used fast mode/);
  });

  it("normal commands print it once per model per week", () => {
    const path = tmpFile();
    recordCrossCheck(r, path);
    recordCrossCheck({ ...r, model: "gpt-5.4" }, path);
    const first = takeCrossCheckWarnings(path, SETTINGS, NOW);
    expect(first).toHaveLength(2);
    expect(takeCrossCheckWarnings(path, SETTINGS, new Date(NOW.getTime() + 3600_000))).toEqual([]);
    expect(takeCrossCheckWarnings(path, SETTINGS, new Date(NOW.getTime() + 8 * 86_400_000))).toHaveLength(2);
  });
});

describe("status line runs the cross-check", () => {
  it("matching figures: recorded as OK, no marker", () => {
    const sb = makeSandbox();
    sb.append(sb.transcript("s1"), assistantLine("m1")); // $3.00 by the price table
    expect(renderStatusline(input(sb, 3.05), { deps: sb.deps(), projectDir: sb.projectPath })).toBe("kerf $3.05 this session · native");
    expect(readCrossCheckState(sb.crossCheckPath).last).toMatchObject({ ok: true, nativeUsd: 3.05, tableUsd: 3, model: "claude-sonnet-4-6" });
  });

  it("figures more than 5% apart: marker in the status line, mismatch recorded for the model", () => {
    const sb = makeSandbox();
    sb.append(sb.transcript("s1"), assistantLine("m1"));
    expect(renderStatusline(input(sb, 4), { deps: sb.deps(), projectDir: sb.projectPath })).toBe("kerf $4.00 this session · native ⚠");
    const state = readCrossCheckState(sb.crossCheckPath);
    expect(state.mismatches?.["claude-sonnet-4-6"]).toMatchObject({ nativeUsd: 4, tableUsd: 3, diffPercent: 25 });
  });

  it("sub-agent transcripts count on kerf's side, as they do in Claude Code's total", () => {
    const sb = makeSandbox();
    sb.append(sb.transcript("s1"), assistantLine("m1")); // $3
    sb.append(join(sb.projectDir, "s1", "subagents", "agent-1.jsonl"), assistantLine("m2")); // +$3
    expect(renderStatusline(input(sb, 6), { deps: sb.deps(), projectDir: sb.projectPath })).toBe("kerf $6.00 this session · native");
    expect(readCrossCheckState(sb.crossCheckPath).last).toMatchObject({ ok: true, tableUsd: 6 });
  });

  it("native cost missing: no check, nothing written", () => {
    const sb = makeSandbox();
    sb.append(sb.transcript("s1"), assistantLine("m1"));
    const { cost: _c, ...noCost } = input(sb, 1);
    renderStatusline(noCost, { deps: sb.deps(), projectDir: sb.projectPath });
    expect(readCrossCheckState(sb.crossCheckPath)).toEqual({});
  });

  it("no transcript on disk: skipped, since that says nothing about prices", () => {
    const sb = makeSandbox();
    expect(renderStatusline(input(sb, 4), { deps: sb.deps(), projectDir: sb.projectPath })).toBe("kerf $4.00 this session · native");
    expect(readCrossCheckState(sb.crossCheckPath)).toEqual({});
  });

  it("an unchanged OK result is not rewritten on every refresh", () => {
    const path = tmpFile();
    const r = compareCosts({ sessionId: "s1", model: "m", nativeUsd: 1, tableUsd: 1 }, SETTINGS, NOW)!;
    recordCrossCheck(r, path);
    recordCrossCheck({ ...r, at: new Date(NOW.getTime() + 5000).toISOString() }, path);
    expect(readCrossCheckState(path).last?.at).toBe(NOW.toISOString());
  });
});

describe("kerf doctor: Price cross-check", () => {
  const ok: CrossCheckResult = { at: NOW.toISOString(), sessionId: "s1", model: "claude-opus-5-5", nativeUsd: 2, tableUsd: 2, diffPercent: 0, ok: true };

  it("before any comparison", () => {
    expect(crossCheckCheck({}, SETTINGS, NOW)).toMatchObject({ status: "ok", message: expect.stringMatching(/no comparison yet.*both are estimates/) });
  });

  it("shows the last cross-check", () => {
    const c = crossCheckCheck({ last: ok }, SETTINGS, NOW);
    expect(c.status).toBe("ok");
    expect(c.message).toMatch(/claude-opus-5-5: Claude Code \$2\.00 vs price table \$2\.00 \(0\.0% apart, limit 5%\)/);
  });

  it("warns about mismatches from the last week", () => {
    const bad = { ...ok, model: "gpt-5.4", nativeUsd: 2, tableUsd: 1, diffPercent: 50, ok: false };
    const c = crossCheckCheck({ last: ok, mismatches: { "gpt-5.4": bad } }, SETTINGS, NOW);
    expect(c.status).toBe("warn");
    expect(c.message).toMatch(/gpt-5\.4 \(50%\); both figures are estimates/);
    const old = crossCheckCheck({ last: ok, mismatches: { "gpt-5.4": { ...bad, at: "2026-11-01T00:00:00Z" } } }, SETTINGS, NOW);
    expect(old.status).toBe("ok");
  });
});

describe("exit waits for the price download", () => {
  it("prints one line when it waits more than ~1 s", async () => {
    vi.useFakeTimers();
    try {
      const lines: string[] = [];
      let resolve!: (o: RefreshOutcome) => void;
      const started = new Promise<RefreshOutcome>((r) => (resolve = r));
      const done = finishAutoRefresh(started, { write: (l) => lines.push(l), reprice: () => null });
      await vi.advanceTimersByTimeAsync(999);
      expect(lines).toEqual([]);
      await vi.advanceTimersByTimeAsync(2);
      expect(lines).toEqual(["kerf: finishing the daily price download before exiting (at most 10 s)..."]);
      resolve({ status: "unchanged", messages: [], changed: [], newlyPriced: [] });
      await done;
      await vi.advanceTimersByTimeAsync(5000);
      expect(lines).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says nothing when the download is already done", async () => {
    const lines: string[] = [];
    await finishAutoRefresh(Promise.resolve({ status: "unchanged", messages: [], changed: [], newlyPriced: [] } as RefreshOutcome), {
      write: (l) => lines.push(l),
    });
    expect(lines).toEqual([]);
  });
});
