import { existsSync } from "node:fs";
import { KERF_DB_FILE, KERF_UNKNOWN_PENDING } from "../core/paths.js";
import { REMOVED_COMMANDS } from "./removed.js";
import { getUnknownModels, loadPricingTable } from "../pricing/registry.js";
import {
  maybeStartAutoRefresh,
  recordPendingUnknown,
  type RefreshDeps,
  type RefreshOutcome,
} from "../pricing/autoRefresh.js";

/**
 * Glue between the CLI and the automatic price refresh. Commands whose output
 * is a protocol or that must stay fast never refresh: the hook, the status
 * line, the MCP server, `kerf pricing` (which downloads on demand itself) and the
 * stubs of removed commands.
 */
// `budget`: kerf 3 hooks run `kerf budget check` on every tool call; never download there.
const NO_REFRESH_COMMANDS = new Set(["hook", "statusline", "mcp", "pricing", "budget", ...Object.keys(REMOVED_COMMANDS)]);

export function commandAllowsRefresh(topLevelCommand: string): boolean {
  return !NO_REFRESH_COMMANDS.has(topLevelCommand);
}

/** Print a line when exiting waits this long for the price download. */
export const WAIT_NOTICE_MS = 1000;

/** Await the refresh; if it takes longer than `afterMs`, say why the command has not exited yet. */
async function waitWithNotice<T>(p: Promise<T>, write: (line: string) => void, afterMs: number): Promise<T> {
  const timer = setTimeout(() => write("kerf: finishing the daily price download before exiting (at most 10 s)..."), afterMs);
  try {
    return await p;
  } finally {
    clearTimeout(timer);
  }
}

export interface FinishDeps extends RefreshDeps {
  /** Tests shorten the wait notice delay. */
  noticeAfterMs?: number;
  write?: (line: string) => void;
  /** Re-cost $0 messages after new prices arrive. Defaults to the kerf database. */
  reprice?: () => { messages: number; sessions: number } | null;
}

async function repriceDefault(): Promise<{ messages: number; sessions: number } | null> {
  if (!existsSync(KERF_DB_FILE)) return null;
  const [{ initDatabase }, { runMigrations }, { IngestService }] = await Promise.all([
    import("../db/schema.js"),
    import("../db/migrations.js"),
    import("../core/ingest.js"),
  ]);
  const db = initDatabase();
  try {
    runMigrations(db);
    return new IngestService(db).repriceUnpriced();
  } finally {
    db.close();
  }
}

/**
 * Run after the command: wait for a refresh started at launch, or start one
 * now if the command met a model without a price. Then print warnings and
 * re-cost messages that were stored at $0. Never throws.
 */
export async function finishAutoRefresh(started: Promise<RefreshOutcome> | null, deps: FinishDeps = {}): Promise<RefreshOutcome | null> {
  const write = deps.write ?? ((l: string) => process.stderr.write(l + "\n"));
  try {
    const seen = getUnknownModels();
    if (seen.length > 0) recordPendingUnknown(seen, deps.paths?.pendingPath ?? KERF_UNKNOWN_PENDING);
    let outcome = started ? await waitWithNotice(started, write, deps.noticeAfterMs ?? WAIT_NOTICE_MS) : null;
    if (!outcome && seen.length > 0) {
      const late = maybeStartAutoRefresh(deps, seen, write);
      outcome = late ? await waitWithNotice(late, write, deps.noticeAfterMs ?? WAIT_NOTICE_MS) : null;
    }
    if (!outcome) return null;
    for (const m of outcome.messages) write(m);
    if (outcome.changed.length > 0 || outcome.newlyPriced.length > 0) {
      loadPricingTable(deps.paths ? { overridePath: deps.paths.overridePath ?? null, cachePath: deps.paths.cachePath ?? null } : {});
      const result = deps.reprice ? deps.reprice() : await repriceDefault();
      if (result && result.messages > 0) {
        write(`kerf: new prices downloaded; re-costed ${result.messages} stored messages that had no price.`);
      }
    }
    return outcome;
  } catch (err) {
    write(`kerf: price refresh skipped (${(err as Error).message}).`);
    return null;
  }
}
