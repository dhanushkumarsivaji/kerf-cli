import { describe, it, expect } from "vitest";
import { appendFileSync, writeFileSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpendIndex, listJsonl, sessionFiles } from "../src/guard/spendIndex.js";
import { assistantLine, makeSandbox } from "./helpers/transcripts.js";

function tmp(): { file: string; index: () => SpendIndex } {
  const dir = mkdtempSync(join(tmpdir(), "kerf-idx-"));
  const file = join(dir, "session.jsonl");
  writeFileSync(file, "");
  return { file, index: () => new SpendIndex(join(dir, "index.json")) };
}

describe("SpendIndex", () => {
  it("prices new lines and only reads appended bytes", () => {
    const { file, index } = tmp();
    appendFileSync(file, assistantLine("m1"));
    const a = index();
    expect(a.update(file).total).toBeCloseTo(3, 9);
    a.save();
    const offset = statSync(file).size;

    appendFileSync(file, assistantLine("m2"));
    const b = index(); // fresh process: state comes from disk
    const entry = b.update(file);
    expect(entry.total).toBeCloseTo(6, 9);
    expect(entry.offset).toBeGreaterThan(offset);
  });

  it("counts a streamed message once, adding only growth", () => {
    const { file, index } = tmp();
    appendFileSync(file, assistantLine("m1", { inputTokens: 1_000_000 }));
    appendFileSync(file, assistantLine("m1", { inputTokens: 1_000_000 }));
    appendFileSync(file, assistantLine("m1", { inputTokens: 1_000_000, outputTokens: 100_000 }));
    // $3 input + 100K output x $15/M = $1.50
    expect(index().update(file).total).toBeCloseTo(4.5, 9);
  });

  it("leaves a partial last line for the next read", () => {
    const { file, index } = tmp();
    const line = assistantLine("m1");
    appendFileSync(file, line.slice(0, 40));
    const idx = index();
    expect(idx.update(file).total).toBe(0);
    appendFileSync(file, line.slice(40));
    expect(idx.update(file).total).toBeCloseTo(3, 9);
  });

  it("buckets spend by local day and sums since a date", () => {
    const { file, index } = tmp();
    appendFileSync(file, assistantLine("old", { timestamp: "2026-01-01T12:00:00" }));
    appendFileSync(file, assistantLine("new", { timestamp: "2026-01-05T12:00:00" }));
    const idx = index();
    const e = idx.update(file);
    expect(idx.sum([e])).toBeCloseTo(6, 9);
    expect(idx.sum([e], "2026-01-03")).toBeCloseTo(3, 9);
  });

  it("starts over when a file is truncated or replaced", () => {
    const { file, index } = tmp();
    appendFileSync(file, assistantLine("m1") + assistantLine("m2"));
    const idx = index();
    expect(idx.update(file).total).toBeCloseTo(6, 9);
    writeFileSync(file, assistantLine("m3"));
    expect(idx.update(file).total).toBeCloseTo(3, 9);
  });

  it("survives a corrupt state file", () => {
    const { file } = tmp();
    const statePath = join(mkdtempSync(join(tmpdir(), "kerf-idx-")), "index.json");
    writeFileSync(statePath, "{not json");
    appendFileSync(file, assistantLine("m1"));
    expect(new SpendIndex(statePath).update(file).total).toBeCloseTo(3, 9);
  });

  it("finds sub-agent transcripts for a session", () => {
    const sb = makeSandbox();
    const main = sb.transcript("abc");
    sb.append(main, assistantLine("m1"));
    sb.append(join(sb.projectDir, "abc", "subagents", "agent-1.jsonl"), assistantLine("s1"));
    expect(sessionFiles(main)).toHaveLength(2);
    expect(listJsonl(sb.projectsDir)).toHaveLength(2);
  });
});
