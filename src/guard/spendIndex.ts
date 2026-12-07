import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import dayjs from "dayjs";
import { calculateMessageCost } from "../core/costCalculator.js";
import { KERF_SPEND_INDEX } from "../core/paths.js";
import type { ParsedMessage, RawJsonlMessage } from "../types/jsonl.js";

/**
 * Incremental spend index for Claude Code transcripts.
 *
 * The budget hook runs before every tool call, so it must not re-parse whole
 * session files. This index remembers, per JSONL file, the byte offset already
 * read and the cost per local calendar day. Each update reads only the bytes
 * appended since the last call. State lives in ~/.kerf/spend-index.json and is
 * written atomically (temp file + rename); every file entry is a consistent
 * snapshot, so a lost update from a parallel hook only causes a re-read, never
 * a double count.
 */

// 2: per-branch spend (FileSpend.branches). Older indexes are rebuilt once.
const STATE_VERSION = 2;
/** Message ids remembered per file to merge streaming chunks of one message. */
const RECENT_IDS = 200;
/** Drop file entries with no spend newer than this many days. */
const RETENTION_DAYS = 40;
/** Largest single read; long files are consumed in chunks. */
const CHUNK = 4 * 1024 * 1024;

export interface FileSpend {
  offset: number;
  mtimeMs: number;
  /** Cost per local date (YYYY-MM-DD). */
  days: Record<string, number>;
  total: number;
  /** Recently seen message ids and the cost already counted for each. */
  recent: Record<string, number>;
  /** Last seen model, for messages and status display. */
  lastModel?: string;
  /** The most recent assistant turns (newest last), for runaway checks. */
  lastTurns?: TurnStat[];
  /** Cost per git branch (as Claude Code recorded it on each message) per local date. */
  branches?: Record<string, Record<string, number>>;
}

/** Compact per-turn stats: cost (USD) and input/cache-read/cache-write tokens. */
export interface TurnStat {
  c: number;
  i: number;
  r: number;
  w: number;
}

const LAST_TURNS = 50;

interface SpendState {
  version: number;
  files: Record<string, FileSpend>;
}

function emptyFile(): FileSpend {
  return { offset: 0, mtimeMs: 0, days: {}, total: 0, recent: {} };
}

export class SpendIndex {
  private state: SpendState;
  private dirty = false;

  constructor(private readonly statePath: string = KERF_SPEND_INDEX) {
    this.state = this.load();
  }

  private load(): SpendState {
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, "utf-8")) as SpendState;
      if (parsed.version === STATE_VERSION && parsed.files) return parsed;
    } catch {
      // missing or corrupt: start fresh
    }
    return { version: STATE_VERSION, files: {} };
  }

  /** Persist if anything changed. Never throws. */
  save(): void {
    if (!this.dirty) return;
    try {
      this.prune();
      mkdirSync(dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state));
      renameSync(tmp, this.statePath);
      this.dirty = false;
    } catch {
      // A failed save only costs a re-read next time.
    }
  }

  private prune(): void {
    const cutoff = dayjs().subtract(RETENTION_DAYS, "day").format("YYYY-MM-DD");
    for (const [path, f] of Object.entries(this.state.files)) {
      const newest = Object.keys(f.days).sort().pop();
      const stale = newest === undefined ? !existsSync(path) : newest < cutoff;
      if (stale) {
        delete this.state.files[path];
        this.dirty = true;
      }
    }
  }

  /** Bring one transcript file up to date and return its spend. */
  update(filePath: string): FileSpend {
    let entry = this.state.files[filePath];
    let st;
    try {
      st = statSync(filePath);
    } catch {
      return entry ?? emptyFile();
    }
    if (entry && st.size === entry.offset && st.mtimeMs === entry.mtimeMs) return entry;
    if (!entry || st.size < entry.offset) {
      entry = emptyFile();
      this.state.files[filePath] = entry;
    }

    const fd = openSync(filePath, "r");
    try {
      let pos = entry.offset;
      let carry = "";
      while (pos < st.size) {
        const len = Math.min(CHUNK, st.size - pos);
        const buf = Buffer.alloc(len);
        const n = readSync(fd, buf, 0, len, pos);
        if (n <= 0) break;
        const text = carry + buf.toString("utf-8", 0, n);
        const lastNl = text.lastIndexOf("\n");
        if (lastNl === -1) {
          carry = text;
          pos += n;
          continue;
        }
        for (const line of text.slice(0, lastNl).split("\n")) this.ingestLine(entry, line, filePath);
        carry = text.slice(lastNl + 1);
        pos += n;
      }
      // Only advance past complete lines; a partial last line is re-read next time.
      entry.offset = st.size - Buffer.byteLength(carry, "utf-8");
      entry.mtimeMs = st.mtimeMs;
    } finally {
      closeSync(fd);
    }
    this.dirty = true;
    return entry;
  }

  private ingestLine(entry: FileSpend, line: string, filePath: string): void {
    if (!line.includes('"usage"')) return;
    let raw: RawJsonlMessage;
    try {
      raw = JSON.parse(line) as RawJsonlMessage;
    } catch {
      return;
    }
    const u = raw.message?.usage;
    const id = raw.message?.id;
    if (!u || !id) return;
    const model = raw.message?.model ?? "unknown";
    const timestamp = raw.timestamp ?? new Date().toISOString();
    const msg: ParsedMessage = {
      id,
      sessionId: basename(filePath, ".jsonl"),
      model,
      timestamp,
      totalCostUsd: typeof raw.total_cost_usd === "number" ? raw.total_cost_usd : null,
      usage: {
        input_tokens: u.input_tokens ?? 0,
        output_tokens: u.output_tokens ?? 0,
        cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
        cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
        cache_creation_1h_input_tokens: u.cache_creation?.ephemeral_1h_input_tokens,
      },
    };
    const cost = calculateMessageCost(msg).totalCost;
    const counted = entry.recent[id];
    // Streaming writes the same message several times; count only growth.
    const delta = counted === undefined ? cost : Math.max(0, cost - counted);
    const turn: TurnStat = {
      c: cost,
      i: msg.usage.input_tokens,
      r: msg.usage.cache_read_input_tokens,
      w: msg.usage.cache_creation_input_tokens,
    };
    if (counted === undefined) {
      entry.recent[id] = cost;
      const ids = Object.keys(entry.recent);
      if (ids.length > RECENT_IDS) delete entry.recent[ids[0]];
      entry.lastTurns = [...(entry.lastTurns ?? []), turn].slice(-LAST_TURNS);
    } else if (cost > counted) {
      entry.recent[id] = cost;
      if (entry.lastTurns && entry.lastTurns.length > 0) entry.lastTurns[entry.lastTurns.length - 1] = turn;
    }
    if (model !== "<synthetic>" && model !== "unknown") entry.lastModel = model;
    if (delta <= 0) return;
    const day = dayjs(timestamp).format("YYYY-MM-DD");
    entry.days[day] = (entry.days[day] ?? 0) + delta;
    entry.total += delta;
    const branch = typeof raw.gitBranch === "string" && raw.gitBranch !== "" ? raw.gitBranch : null;
    if (branch) {
      entry.branches ??= {};
      const perDay = (entry.branches[branch] ??= {});
      perDay[day] = (perDay[day] ?? 0) + delta;
    }
  }

  /** Spend on one git branch across files since a local date (inclusive), or all recorded time. */
  branchSum(files: Iterable<FileSpend>, branch: string, sinceDay?: string): number {
    let total = 0;
    for (const f of files) {
      for (const [day, cost] of Object.entries(f.branches?.[branch] ?? {})) if (!sinceDay || day >= sinceDay) total += cost;
    }
    return total;
  }

  /** Sum spend across files since a local date (inclusive), or all-time. */
  sum(files: Iterable<FileSpend>, sinceDay?: string): number {
    let total = 0;
    for (const f of files) {
      if (!sinceDay) {
        total += f.total;
        continue;
      }
      for (const [day, cost] of Object.entries(f.days)) if (day >= sinceDay) total += cost;
    }
    return total;
  }
}

/** All .jsonl files under a directory (recursive). Missing dirs yield []. */
export function listJsonl(dir: string, modifiedSinceMs = 0): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(cur, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name.endsWith(".jsonl")) {
        if (modifiedSinceMs > 0) {
          try {
            if (statSync(p).mtimeMs < modifiedSinceMs) continue;
          } catch {
            continue;
          }
        }
        out.push(p);
      }
    }
  }
  return out;
}

/**
 * Files that belong to one session: the main transcript plus sub-agent
 * transcripts Claude Code stores under <project dir>/<session id>/.
 */
export function sessionFiles(transcriptPath: string): string[] {
  const sessionDir = join(dirname(transcriptPath), basename(transcriptPath, ".jsonl"));
  return [transcriptPath, ...listJsonl(sessionDir)];
}
