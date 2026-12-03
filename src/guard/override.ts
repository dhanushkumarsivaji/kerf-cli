import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { KERF_DIR } from "../core/paths.js";

/**
 * Temporary override: `kerf guard allow` lets tool calls through even when a
 * session, project or daily limit is reached, until it expires. It never
 * applies to a `kerf guard --max` run limit, which the user set explicitly.
 */

export const OVERRIDE_PATH = join(KERF_DIR, "guard-override.json");
export const DEFAULT_OVERRIDE_MINUTES = 30;

export interface Override {
  until: string;
  /** Limit the override to one Claude Code session id. */
  sessionId?: string;
}

export function setOverride(minutes: number, sessionId?: string, path: string = OVERRIDE_PATH): Override {
  const o: Override = { until: new Date(Date.now() + minutes * 60_000).toISOString(), sessionId };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(o));
  return o;
}

export function clearOverride(path: string = OVERRIDE_PATH): void {
  rmSync(path, { force: true });
}

/** The override in force for this session right now, if any. */
export function activeOverride(sessionId?: string, path: string = OVERRIDE_PATH, now = Date.now()): Override | null {
  try {
    const o = JSON.parse(readFileSync(path, "utf-8")) as Override;
    if (Date.parse(o.until) <= now) return null;
    if (o.sessionId && sessionId && o.sessionId !== sessionId) return null;
    return o;
  } catch {
    return null;
  }
}
