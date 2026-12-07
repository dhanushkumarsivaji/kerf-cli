import { defineConfig } from "tsup";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync("./package.json", "utf-8"));

export default defineConfig({
  // index.js is the CLI; hook.js is the lightweight hook entry (no commander/Ink/React).
  entry: { index: "src/cli/index.ts", hook: "src/hooks/entry.ts" },
  format: ["esm"],
  // One self-contained file per entry: package.json "files" lists them explicitly.
  splitting: false,
  target: "node20",
  clean: true,
  sourcemap: true,
  define: {
    __KERF_VERSION__: JSON.stringify(pkg.version),
  },
  banner: {
    js: "#!/usr/bin/env node",
  },
});
