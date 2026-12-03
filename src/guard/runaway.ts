import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { KERF_DIR } from "../core/paths.js";
import type { TurnStat } from "./spendIndex.js";

/**
 * Runaway detection for live sessions. Builds on the per-session anomaly
 * rules in src/core/anomalyDetector.ts (cost spike, cache drop), but only
 * fires on *sustained* patterns, so one expensive turn or one cache miss
 * after a pause is never flagged.
 *
 * Rules:
 *  - cost_spike:    the last 3 turns each cost > 5x the median of earlier
 *                   turns and > $0.25.
 *  - repeated_call: the same tool call (same tool, same input) 5 times in a
 *                   row, or 10 times in the last 20 calls.
 *  - cache_collapse: earlier turns averaged > 60% cache hits, and the last 3
 *                   turns each had < 10% with over 20K prompt tokens.
 */

export type RunawayRule = "cost_spike" | "repeated_call" | "cache_collapse";

export interface RunawayFinding {
  rule: RunawayRule;
  message: string;
}

export interface RunawayOptions {
  spikeFactor: number;
  spikeMinUsd: number;
  spikeTurns: number;
  minHistory: number;
  repeatStreak: number;
  repeatWindow: number;
  repeatInWindow: number;
  cacheBefore: number;
  cacheAfter: number;
  cacheTurns: number;
  cacheMinPrompt: number;
}

export const DEFAULT_RUNAWAY: RunawayOptions = {
  spikeFactor: 5,
  spikeMinUsd: 0.25,
  spikeTurns: 3,
  minHistory: 5,
  repeatStreak: 5,
  repeatWindow: 20,
  repeatInWindow: 10,
  cacheBefore: 0.6,
  cacheAfter: 0.1,
  cacheTurns: 3,
  cacheMinPrompt: 20_000,
};

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const prompt = (t: TurnStat): number => t.i + t.r + t.w;
const cacheRatio = (t: TurnStat): number => (prompt(t) > 0 ? t.r / prompt(t) : 0);

export function detectCostSpike(turns: TurnStat[], o: RunawayOptions = DEFAULT_RUNAWAY): RunawayFinding | null {
  const recent = turns.slice(-o.spikeTurns);
  const history = turns.slice(0, -o.spikeTurns).slice(2); // skip cold-start turns
  if (recent.length < o.spikeTurns || history.length < o.minHistory) return null;
  const base = median(history.map((t) => t.c));
  if (base <= 0) return null;
  if (!recent.every((t) => t.c > base * o.spikeFactor && t.c > o.spikeMinUsd)) return null;
  const avg = recent.reduce((s, t) => s + t.c, 0) / recent.length;
  return {
    rule: "cost_spike",
    message: `the last ${o.spikeTurns} turns cost $${avg.toFixed(2)} each on average, ${(avg / base).toFixed(0)}x this session's usual $${base.toFixed(2)}`,
  };
}

export function detectRepeatedCall(signatures: string[], o: RunawayOptions = DEFAULT_RUNAWAY): RunawayFinding | null {
  if (signatures.length === 0) return null;
  const last = signatures[signatures.length - 1];
  let streak = 0;
  for (let k = signatures.length - 1; k >= 0 && signatures[k] === last; k--) streak++;
  if (streak >= o.repeatStreak) {
    return { rule: "repeated_call", message: `the same tool call ran ${streak} times in a row` };
  }
  const window = signatures.slice(-o.repeatWindow);
  const count = window.filter((s) => s === last).length;
  if (count >= o.repeatInWindow) {
    return { rule: "repeated_call", message: `the same tool call ran ${count} of the last ${window.length} times` };
  }
  return null;
}

export function detectCacheCollapse(turns: TurnStat[], o: RunawayOptions = DEFAULT_RUNAWAY): RunawayFinding | null {
  const recent = turns.slice(-o.cacheTurns);
  const before = turns.slice(0, -o.cacheTurns).slice(-10);
  if (recent.length < o.cacheTurns || before.length < o.minHistory) return null;
  const beforeAvg = before.reduce((s, t) => s + cacheRatio(t), 0) / before.length;
  if (beforeAvg <= o.cacheBefore) return null;
  if (!recent.every((t) => cacheRatio(t) < o.cacheAfter && prompt(t) > o.cacheMinPrompt)) return null;
  return {
    rule: "cache_collapse",
    message: `cache hits fell from ${(beforeAvg * 100).toFixed(0)}% to under ${(o.cacheAfter * 100).toFixed(0)}% for ${o.cacheTurns} turns, so every turn re-sends the full context`,
  };
}

export function detectRunaway(
  turns: TurnStat[],
  signatures: string[],
  o: RunawayOptions = DEFAULT_RUNAWAY,
): RunawayFinding[] {
  return [detectCostSpike(turns, o), detectRepeatedCall(signatures, o), detectCacheCollapse(turns, o)].filter(
    (f): f is RunawayFinding => f !== null,
  );
}

/** Stable short signature of a tool call (tool name + input). */
export function toolSignature(toolName: string | undefined, toolInput: unknown): string {
  return createHash("sha1")
    .update(`${toolName ?? ""}\u0000${JSON.stringify(toolInput ?? null)}`)
    .digest("hex")
    .slice(0, 16);
}

// ---- Per-session state: recent tool calls and which notices were already sent ----

export const SESSION_STATE_PATH = join(KERF_DIR, "session-state.json");
const MAX_SESSIONS = 50;

interface SessionEntry {
  calls: string[];
  notified: string[];
  touched: number;
}

export class SessionState {
  private data: Record<string, SessionEntry>;

  constructor(private readonly path: string = SESSION_STATE_PATH) {
    try {
      this.data = JSON.parse(readFileSync(path, "utf-8")) as Record<string, SessionEntry>;
    } catch {
      this.data = {};
    }
  }

  private entry(sessionId: string): SessionEntry {
    const e = (this.data[sessionId] ??= { calls: [], notified: [], touched: 0 });
    e.touched = Date.now();
    return e;
  }

  recordCall(sessionId: string, signature: string, keep = 40): string[] {
    const e = this.entry(sessionId);
    e.calls = [...e.calls, signature].slice(-keep);
    return e.calls;
  }

  /** True the first time a key is seen for a session (and remembers it). */
  firstTime(sessionId: string, key: string): boolean {
    const e = this.entry(sessionId);
    if (e.notified.includes(key)) return false;
    e.notified.push(key);
    return true;
  }

  save(): void {
    try {
      const ids = Object.keys(this.data).sort((a, b) => this.data[b].touched - this.data[a].touched);
      for (const id of ids.slice(MAX_SESSIONS)) delete this.data[id];
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data));
      renameSync(tmp, this.path);
    } catch {
      // best effort
    }
  }
}
