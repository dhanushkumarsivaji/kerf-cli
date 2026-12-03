// kerf plugin launcher.
//
// The plugin is a thin layer over the kerf-cli npm package (kerf needs a native
// SQLite module, which plugin installs cannot build). `kerf init` writes
// ~/.kerf/install.json with the paths of the installed CLI and hook script;
// this launcher reads it and runs them in-process.
//
//   node kerf.mjs hook <event>   -> kerf's hook handler (fails open)
//   node kerf.mjs <args...>      -> the kerf CLI (for example `mcp`)
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const FIX = "Run `npm install -g kerf-cli` and then `kerf init --plugin`.";

function locate() {
  try {
    const p = JSON.parse(readFileSync(join(homedir(), ".kerf", "install.json"), "utf-8"));
    if (p && existsSync(p.hookScript) && existsSync(p.cli)) return p;
  } catch {
    // not installed yet
  }
  return null;
}

const args = process.argv.slice(2);
const install = locate();

if (args[0] === "hook") {
  const event = args[1] ?? "";
  if (!install) {
    // Fail open: never block Claude Code because kerf is missing. Tell the user once per turn.
    if (event === "stop") {
      process.stdout.write(JSON.stringify({ systemMessage: `kerf plugin: kerf-cli is not installed, so no limits are enforced. ${FIX}` }) + "\n");
    } else {
      process.stderr.write(`kerf plugin: kerf-cli not found; allowing. ${FIX}\n`);
    }
    process.exit(0);
  }
  // kerf's hook entry reads the event from process.argv[2].
  process.argv.splice(2, 1);
  await import(pathToFileURL(install.hookScript).href);
} else {
  if (!install) {
    process.stderr.write(`kerf plugin: kerf-cli not found. ${FIX}\n`);
    process.exit(1);
  }
  await import(pathToFileURL(install.cli).href);
}
