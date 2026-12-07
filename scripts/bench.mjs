// Run the hook/status line benchmark on its own (no parallel test files competing
// for the CPU) and enforce the < 100 ms target, using interleaved runs and medians
// (see interleavedOverhead in tests/hooks.test.ts). Usage: npm run test:bench
import { spawnSync } from "node:child_process";

const r = spawnSync("npx", ["vitest", "run", "tests/hooks.test.ts", "-t", "benchmark"], {
  stdio: "inherit",
  shell: process.platform === "win32",
  env: { ...process.env, KERF_BENCH_STRICT: "1" },
});
process.exit(r.status ?? 1);
