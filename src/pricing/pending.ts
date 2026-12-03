import { existsSync, readFileSync } from "node:fs";
import { writeJsonAtomic } from "../core/atomicWrite.js";
import { KERF_UNKNOWN_PENDING } from "../core/paths.js";

/**
 * Models seen without a price by the hook or status line. They cannot
 * download prices themselves (they must stay fast and offline), so they note
 * the model here and the next normal command refreshes. Kept tiny because the
 * hook bundle imports it.
 */

function readModels(path: string): Record<string, string> {
  try {
    if (!existsSync(path)) return {};
    const v = JSON.parse(readFileSync(path, "utf-8")) as { models?: unknown };
    return typeof v.models === "object" && v.models !== null ? (v.models as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Add models to the pending list. Does nothing (no write) when none are new. */
export function recordPendingUnknown(models: string[], path: string = KERF_UNKNOWN_PENDING, now: Date = new Date()): void {
  if (models.length === 0) return;
  const map = readModels(path);
  const fresh = models.filter((m) => !map[m]);
  if (fresh.length === 0) return;
  for (const m of fresh) map[m] = now.toISOString();
  writeJsonAtomic(path, { models: map });
}

export function readPendingUnknown(path: string = KERF_UNKNOWN_PENDING): string[] {
  return Object.keys(readModels(path));
}
