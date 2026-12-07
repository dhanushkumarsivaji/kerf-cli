import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../core/atomicWrite.js";
import { KERF_DIR } from "../core/paths.js";

/**
 * One-line notices for command names merged in 4.0 (`budget`, `summary`,
 * `sessions`). They go to stderr, so `--json` output on stdout stays valid.
 */

export const NOTICES_FILE = join(KERF_DIR, "notices.json");

export function aliasNotice(oldName: string, newName: string): string {
  return `kerf: \`kerf ${oldName}\` is now \`kerf ${newName}\`; the old name still works for now.`;
}

/**
 * The notice for `kerf budget check`. kerf 3's PreToolUse hook ran it on every
 * tool call, so the notice also says how to replace those hooks.
 */
export const BUDGET_CHECK_NOTICE =
  "kerf: `kerf budget check` is now `kerf guard status --check`. If a Claude Code hook ran this, " +
  "those hooks are from kerf 3: run `kerf init` to replace them.";

/**
 * True the first time `key` is asked for on a local calendar day; records it.
 * Fails open: if the state file cannot be read or written, the notice shows.
 */
export function firstTimeToday(key: string, path: string = NOTICES_FILE, now: Date = new Date()): boolean {
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  let state: Record<string, string> = {};
  try {
    if (existsSync(path)) state = JSON.parse(readFileSync(path, "utf-8")) as Record<string, string>;
  } catch {
    state = {};
  }
  if (state[key] === today) return false;
  try {
    writeJsonAtomic(path, { ...state, [key]: today });
  } catch {
    // Read-only home: show the notice, never fail the command.
  }
  return true;
}

export function writeNotice(line: string): void {
  process.stderr.write(line + "\n");
}
