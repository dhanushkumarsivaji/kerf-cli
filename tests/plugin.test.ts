import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { writeInstallPointer } from "../src/hooks/installer.js";

const ROOT = join(__dirname, "..");
const PLUGIN = join(ROOT, "plugin");
const json = (p: string): Record<string, unknown> => JSON.parse(readFileSync(p, "utf-8"));

describe("Claude Code plugin files (docs: code.claude.com/docs/en/plugins-reference)", () => {
  const manifest = json(join(PLUGIN, ".claude-plugin", "plugin.json"));
  const market = json(join(ROOT, ".claude-plugin", "marketplace.json")) as {
    name: string;
    owner: { name: string };
    plugins: Array<{ name: string; source: string }>;
  };

  it("manifest name/version match the marketplace entry and package.json", () => {
    const pkg = json(join(ROOT, "package.json"));
    expect(manifest.name).toBe("kerf");
    expect(manifest.version).toBe(pkg.version);
    expect(market.plugins[0]).toMatchObject({ name: "kerf", source: "./plugin" });
    expect(market.owner.name).toBeTruthy();
  });

  it("the GitHub Action installs this package version unless kerf-version is set", () => {
    const yml = readFileSync(join(ROOT, ".github/actions/kerf-cost/action.yml"), "utf-8");
    const version = String(json(join(ROOT, "package.json")).version);
    expect(yml).toMatch(new RegExp(`kerf-version:[\\s\\S]*?default: "${version}"`));
  });

  it("hooks use exec form `node` + the launcher (works on Windows), under a top-level hooks key", () => {
    const hooks = json(join(PLUGIN, "hooks", "hooks.json")).hooks as Record<
      string,
      Array<{ hooks: Array<{ command: string; args: string[] }> }>
    >;
    expect(Object.keys(hooks).sort()).toEqual(["PreToolUse", "Stop"]);
    for (const groups of Object.values(hooks)) {
      const h = groups[0].hooks[0];
      expect(h.command).toBe("node");
      expect(h.args[0]).toBe("${CLAUDE_PLUGIN_ROOT}/scripts/kerf.mjs");
      expect(h.args[1]).toBe("hook");
    }
    expect(existsSync(join(PLUGIN, "scripts", "kerf.mjs"))).toBe(true);
  });

  it("MCP server runs `kerf mcp` through the launcher", () => {
    const mcp = json(join(PLUGIN, ".mcp.json")).mcpServers as Record<string, { command: string; args: string[] }>;
    expect(mcp.kerf).toEqual({ command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/kerf.mjs", "mcp"] });
  });

  it("cost skill only pre-approves kerf's read-only MCP tools", () => {
    const skill = readFileSync(join(PLUGIN, "skills", "cost", "SKILL.md"), "utf-8");
    const allowed = /allowed-tools: (.*)/.exec(skill)![1].split(" ");
    expect(allowed.every((t) => t.startsWith("mcp__plugin_kerf_kerf__kerf_"))).toBe(true);
    expect(allowed).not.toContain("mcp__plugin_kerf_kerf__kerf_query");
  });
});

describe("plugin launcher", () => {
  const launcher = join(PLUGIN, "scripts", "kerf.mjs");
  const run = (home: string, args: string[], input = "{}") =>
    spawnSync(process.execPath, [launcher, ...args], {
      input,
      encoding: "utf-8",
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });

  it("fails open without kerf-cli, and tells the user how to fix it on Stop", () => {
    const home = mkdtempSync(join(tmpdir(), "kerf-plugin-"));
    const pre = run(home, ["hook", "pre-tool-use"]);
    expect(pre.status).toBe(0);
    expect(pre.stdout).toBe("");
    const stop = run(home, ["hook", "stop"]);
    expect(stop.status).toBe(0);
    expect(JSON.parse(stop.stdout).systemMessage).toMatch(/npm install -g kerf-cli.*kerf init --plugin/);
  });

  it.skipIf(!existsSync(join(ROOT, "dist", "hook.js")))("runs the installed hook through ~/.kerf/install.json", () => {
    const home = mkdtempSync(join(tmpdir(), "kerf-plugin-"));
    mkdirSync(join(home, ".kerf"), { recursive: true });
    writeInstallPointer({
      path: join(home, ".kerf", "install.json"),
      hookScriptPath: join(ROOT, "dist", "hook.js"),
      cliPath: join(ROOT, "dist", "index.js"),
    });
    const r = run(home, ["hook", "pre-tool-use"], JSON.stringify({ session_id: "s", cwd: home }));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(""); // no limits set: allowed silently
    const v = run(home, ["--version"]);
    expect(v.stdout.trim()).toBe(json(join(ROOT, "package.json")).version);
  });
});
