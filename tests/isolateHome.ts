import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs before any src/ module is imported: src/core/paths.ts resolves ~/.kerf and ~/.claude at import
// time, so a test that forgets to pass a path still lands in this throwaway home, never the real one.
// Keep this file free of src/ imports.
const home = realpathSync(mkdtempSync(join(tmpdir(), "kerf-test-home-")));
process.env.HOME = home;
process.env.USERPROFILE = home;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;
