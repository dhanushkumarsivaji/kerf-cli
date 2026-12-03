import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Filesystem locations used by kerf. Kept free of other imports so that fast
 * paths (hooks, status line, pricing) can load it without pulling in the CLI.
 */
export const KERF_DIR = join(homedir(), ".kerf");
export const KERF_PRICING_PATH = join(KERF_DIR, "pricing.json");
