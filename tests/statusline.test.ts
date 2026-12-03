import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderStatusline } from "../src/hooks/statusline.js";
import { runHook } from "../src/hooks/handlers.js";
import { installStatusline } from "../src/hooks/installer.js";
import { assistantLine, makeSandbox } from "./helpers/transcripts.js";

/** Status line stdin as documented at code.claude.com/docs/en/statusline */
function input(sb: ReturnType<typeof makeSandbox>): Record<string, unknown> {
  return {
    session_id: "s1",
    transcript_path: sb.transcript("s1"),
    cwd: sb.projectPath,
    model: { id: "claude-opus-5-5", display_name: "Opus" },
    workspace: { current_dir: sb.projectPath, project_dir: sb.projectPath },
    cost: { total_cost_usd: 0.3 }, // below the $0.50 cross-check floor
  };
}

describe("renderStatusline", () => {
  it("shows session spend when no limit is set", () => {
    const sb = makeSandbox();
    sb.append(sb.transcript("s1"), assistantLine("m1"));
    expect(renderStatusline(input(sb), { deps: sb.deps() })).toBe("kerf $3.00 this session · price table");
  });

  it("shows the limit closest to its cap, e.g. $3.20 / $5.00 (64%)", () => {
    const sb = makeSandbox();
    writeFileSync(sb.configPath, JSON.stringify({ guard: { sessionMaxUsd: 5 } }));
    sb.append(sb.transcript("s1"), assistantLine("m1", { inputTokens: 1_000_000, outputTokens: 13_334 })); // ~$3.20
    expect(renderStatusline(input(sb), { deps: sb.deps(), color: false })).toBe("kerf $3.20 / $5.00 session (64%) · price table");
    expect(renderStatusline(input(sb), { deps: sb.deps() })).toBe("\x1b[32mkerf $3.20 / $5.00 session (64%) · price table\x1b[0m");
  });

  it("turns yellow at the warning level and red over the limit", () => {
    const sb = makeSandbox();
    sb.setBudget(7, "daily");
    sb.append(sb.transcript("s1"), assistantLine("m1") + assistantLine("m2")); // $6 = 86%
    expect(renderStatusline(input(sb), { deps: sb.deps() })).toMatch(/^\x1b\[33mkerf \$6\.00 \/ \$7\.00 project \(86%\)/);
    sb.append(sb.transcript("s1"), assistantLine("m3"));
    expect(renderStatusline(input(sb), { deps: sb.deps() })).toMatch(/^\x1b\[31m/);
  });

  it("is reachable through the fast hook entry and never fails", () => {
    const sb = makeSandbox();
    sb.append(sb.transcript("s1"), assistantLine("m1"));
    expect(runHook("statusline", JSON.stringify(input(sb)), { deps: sb.deps() }).text).toBe("kerf $3.00 this session · price table");
    expect(runHook("statusline", "not json")).toMatchObject({ exitCode: 0 });
  });
});

describe("installStatusline", () => {
  const setup = (existing?: unknown): string => {
    const dir = mkdtempSync(join(tmpdir(), "kerf-sl-"));
    const p = join(dir, "settings.json");
    if (existing !== undefined) writeFileSync(p, JSON.stringify(existing));
    else mkdirSync(dir, { recursive: true });
    return p;
  };
  const hook = "/opt/node_modules/kerf-cli/dist/hook.js";

  it("writes the documented statusLine setting", () => {
    const p = setup({ model: "opus" });
    installStatusline({ settingsPath: p, hookScriptPath: hook });
    const s = JSON.parse(readFileSync(p, "utf-8"));
    expect(s.model).toBe("opus");
    expect(s.statusLine).toEqual({ type: "command", command: `node "${hook}" statusline`, padding: 0 });
  });

  it("uses forward slashes (Git Bash on Windows treats backslashes as escapes)", () => {
    const p = setup();
    const r = installStatusline({ settingsPath: p, hookScriptPath: "C:\\npm\\node_modules\\kerf-cli\\dist\\hook.js" });
    expect(r.command).toBe('node "C:/npm/node_modules/kerf-cli/dist/hook.js" statusline');
  });

  it("will not replace someone else's status line without --force, and can re-install its own", () => {
    const p = setup({ statusLine: { type: "command", command: "~/.claude/statusline.sh" } });
    expect(() => installStatusline({ settingsPath: p, hookScriptPath: hook })).toThrow(/--force/);
    installStatusline({ settingsPath: p, hookScriptPath: hook, force: true });
    expect(() => installStatusline({ settingsPath: p, hookScriptPath: hook })).not.toThrow();
  });
});
