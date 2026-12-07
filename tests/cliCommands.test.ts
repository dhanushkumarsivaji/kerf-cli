import { beforeAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assistantLine } from "./helpers/transcripts.js";

/**
 * End-to-end tests of the 4.0 command surface: the built CLI (dist/index.js)
 * runs as a real process with a throwaway home folder, the way a user, a
 * script or an old kerf 3 hook would run it.
 */

// Each test starts several real processes (about 1 s each on Windows).
vi.setConfig({ testTimeout: 60_000 });

const ROOT = join(__dirname, "..");
const CLI = join(ROOT, "dist", "index.js");

beforeAll(() => {
  const r = spawnSync("npm", ["run", "build"], { cwd: ROOT, shell: process.platform === "win32", encoding: "utf8" });
  if (r.status !== 0) throw new Error(`build failed: ${r.stderr}`);
}, 120_000);

interface Home {
  home: string;
  project: string;
  transcriptDir: string;
  kerf: (args: string[], input?: string) => { status: number | null; stdout: string; stderr: string };
}

/** A fresh home folder with a project folder, as a new user would have. */
function makeHome(): Home {
  // Claude Code and kerf see the resolved cwd (macOS: /var -> /private/var), so transcript folders must use it too.
  const home = realpathSync(mkdtempSync(join(tmpdir(), "kerf-cli-")));
  const project = join(home, "work", "app");
  mkdirSync(project, { recursive: true });
  const transcriptDir = join(home, ".claude", "projects", project.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(transcriptDir, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, KERF_PRICING_AUTO_REFRESH: "0" };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CI;
  return {
    home,
    project,
    transcriptDir,
    kerf: (args, input) => {
      const r = spawnSync(process.execPath, [CLI, ...args], { cwd: project, env, input, encoding: "utf8", timeout: 60_000 });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    },
  };
}

/** $3 of spend in this project's transcripts (1M input tokens of claude-sonnet-4-6). */
function spend3(h: Home, session = "s1"): void {
  writeFileSync(join(h.transcriptDir, `${session}.jsonl`), assistantLine(`m-${session}`));
}

const PRE_TOOL_USE = JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });

describe("main help: exactly the six commands", () => {
  it("lists init, guard, status, report, ci, doctor and nothing else", () => {
    const h = makeHome();
    const out = h.kerf(["--help"]).stdout;
    const commands = (out.split("Commands:")[1] ?? "")
      .split("\n")
      .map((l) => /^ {2}([a-z][a-z-]*)/.exec(l)?.[1])
      .filter((n): n is string => Boolean(n) && n !== "help");
    expect(commands).toEqual(["init", "guard", "status", "report", "ci", "doctor"]);
    expect(out).toMatch(/Advanced: query, mcp, pricing, import, sync, statusline, hook, monitor/);
  });

  it("bare `kerf` runs `kerf status`", () => {
    const h = makeHome();
    const r = h.kerf([]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/kerf status — today/);
  });
});

describe("kerf 3 hooks keep working: `kerf budget check` (PreToolUse) and `budget show --json` (Stop)", () => {
  it("no limit set: exit 0 and nothing on stdout, like kerf 3", () => {
    const h = makeHome();
    const r = h.kerf(["budget", "check"], PRE_TOOL_USE);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("same exit codes as `kerf guard status --check`: 0 under, 2 at or over", () => {
    const h = makeHome();
    spend3(h);
    expect(h.kerf(["guard", "limits", "--project", "10", "--period", "daily"]).status).toBe(0);
    expect(h.kerf(["budget", "check"], PRE_TOOL_USE).status).toBe(0);
    expect(h.kerf(["guard", "status", "--check"]).status).toBe(0);
    spend3(h, "s2");
    spend3(h, "s3");
    spend3(h, "s4"); // $12 of a $10 daily budget
    const over = h.kerf(["budget", "check"], PRE_TOOL_USE);
    expect(over.status).toBe(2);
    expect(over.stdout).toMatch(/OVER .*\$12\.00 of \$10\.00 daily project budget/);
    expect(h.kerf(["guard", "status", "--check"]).status).toBe(2);
  });

  it("the notice says to re-run `kerf init`, on stderr, at most once a day", () => {
    const h = makeHome();
    const first = h.kerf(["budget", "check"], PRE_TOOL_USE);
    expect(first.stderr).toMatch(/`kerf budget check` is now `kerf guard status --check`/);
    expect(first.stderr).toMatch(/run `kerf init` to replace them/);
    expect(first.stdout).not.toMatch(/kerf init/); // stdout untouched
    for (let i = 0; i < 3; i++) expect(h.kerf(["budget", "check"], PRE_TOOL_USE).stderr).toBe("");
    // Next day it shows once more.
    const notices = join(h.home, ".kerf", "notices.json");
    writeFileSync(notices, JSON.stringify({ "budget-check": "2000-01-01" }));
    expect(h.kerf(["budget", "check"], PRE_TOOL_USE).stderr).toMatch(/kerf init/);
    expect(h.kerf(["budget", "check"], PRE_TOOL_USE).stderr).toBe("");
  });

  it("never starts the daily price download inside a hook", () => {
    const h = makeHome();
    const env = { ...process.env, HOME: h.home, USERPROFILE: h.home };
    delete env.KERF_PRICING_AUTO_REFRESH;
    delete env.CI;
    const r = spawnSync(process.execPath, [CLI, "budget", "check"], { cwd: h.project, env, input: PRE_TOOL_USE, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(existsSync(join(h.home, ".kerf", "pricing-refresh.json"))).toBe(false);
    expect(r.stderr).not.toMatch(/refreshing model prices/);
  });

  it("`budget show --json` still prints the kerf 3 JSON the old Stop hook parses", () => {
    const h = makeHome();
    spend3(h);
    h.kerf(["budget", "set", "4", "--period", "daily"]);
    const r = h.kerf(["budget", "show", "--json"]);
    const json = JSON.parse(r.stdout) as { percentUsed: number; isOverBudget: boolean; budget: number; period: string };
    expect(json).toMatchObject({ budget: 4, period: "daily", isOverBudget: false });
    expect(json.percentUsed).toBeCloseTo(75, 5);
    expect(r.stderr).toMatch(/is now `kerf guard status`/);
  });
});

describe("merged names stay as aliases with a one-line notice", () => {
  it("budget set / list / remove act on project budgets and point to guard", () => {
    const h = makeHome();
    const set = h.kerf(["budget", "set", "25", "--period", "monthly"]);
    expect(set.stderr).toMatch(/`kerf budget set <usd>` is now `kerf guard limits --project <usd> --period <period>`/);
    expect(h.kerf(["guard", "list"]).stdout).toMatch(/\$25\.00\/monthly/);
    expect(h.kerf(["budget", "list"]).stderr).toMatch(/is now `kerf guard list`/);
    const rm = h.kerf(["budget", "remove"]);
    expect(rm.stdout).toMatch(/Budget removed/);
    expect(rm.stderr).toMatch(/kerf guard limits --clear project/);
  });

  it("summary runs status; its breakdown flags point to report --by", () => {
    const h = makeHome();
    spend3(h);
    const r = h.kerf(["summary", "--by-project"]);
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/`kerf summary` is now `kerf status`/);
    expect(r.stderr).toMatch(/kerf report --by project/);
    expect(r.stdout).toMatch(/kerf status — today/);
    expect(r.stdout).toMatch(/\$3\.00/);
  });

  it("summary --json keeps the old totals fields on stdout; the notice stays on stderr", () => {
    const h = makeHome();
    spend3(h);
    const r = h.kerf(["summary", "--json"]);
    const json = JSON.parse(r.stdout) as { totals: { cost_usd: number; session_count: number } };
    expect(json.totals.cost_usd).toBeCloseTo(3, 6);
    expect(json.totals.session_count).toBe(1);
  });

  it("sessions = status --sessions, sessions <id> = status <id>", () => {
    const h = makeHome();
    spend3(h, "abcd1234-session");
    h.kerf(["status"]); // sync
    const list = h.kerf(["sessions"]);
    expect(list.stderr).toMatch(/`kerf sessions` is now `kerf status --sessions`/);
    expect(list.stdout).toMatch(/abcd1234/);
    const detail = h.kerf(["sessions", "abcd1234"]);
    expect(detail.stderr).toMatch(/`kerf sessions <id>` is now `kerf status <id>`/);
    expect(detail.stdout).toMatch(/kerf session abcd1234-session/);
    expect(h.kerf(["status", "abcd1234"]).stdout).toMatch(/kerf session abcd1234-session/);
  });
});

describe("a session limit is shown with no session running", () => {
  it("status, guard status and doctor all list it; --check still exits 0 and stays silent", () => {
    const h = makeHome();
    const init = h.kerf(["init", "--session", "2"]);
    expect(init.status).toBe(0);
    expect(init.stdout).not.toMatch(/Recommended settings|MAX_THINKING_TOKENS|CLAUDE_AUTOCOMPACT|RTK|ccusage|cost intelligence/);

    const status = h.kerf(["status"]);
    expect(status.status).toBe(0);
    expect(status.stdout).toMatch(/Per session: \$2\.00 \(applies to each Claude Code session\)/);
    expect(status.stdout).not.toMatch(/None set/);
    const statusJson = JSON.parse(h.kerf(["status", "--json"]).stdout) as {
      limits: Array<{ scope: string; limit: number; standing?: boolean; spent: number }>;
    };
    expect(statusJson.limits.find((l) => l.scope === "session")).toMatchObject({ limit: 2, spent: 0, standing: true });

    const guard = h.kerf(["guard", "status"]);
    expect(guard.stdout).toMatch(/Per session: \$2\.00 \(applies to each Claude Code session\)/);
    expect(guard.stdout).not.toMatch(/No limits apply/);
    const guardJson = JSON.parse(h.kerf(["guard", "status", "--json"]).stdout) as {
      limits: Array<{ scope: string; limit: number; standing?: boolean; over: boolean }>;
    };
    expect(guardJson.limits.find((l) => l.scope === "session")).toMatchObject({ limit: 2, standing: true, over: false });

    const check = h.kerf(["guard", "status", "--check"]);
    expect(check.status).toBe(0);
    expect(check.stdout).toBe("");
    expect(h.kerf(["budget", "check"]).stdout).toBe("");

    const doctor = JSON.parse(h.kerf(["doctor", "--json"]).stdout) as {
      checks: Array<{ name: string; status: string; message: string }>;
    };
    expect(doctor.checks.find((c) => c.name === "Budgets configured")).toMatchObject({ status: "ok", message: "session $2.00" });
  });
});

describe("guard holds every limit", () => {
  it("project budget: set, list, show in status, clear", () => {
    const h = makeHome();
    spend3(h);
    const set = h.kerf(["guard", "limits", "--project", "10", "--period", "weekly"]);
    expect(set.stdout).toMatch(/Project budget set: \$10\.00\/weekly/);
    expect(set.stdout).toMatch(/This project:  \$10\.00\/weekly/);
    expect(h.kerf(["guard", "status"]).stdout).toMatch(/\$3\.00 of \$10\.00 weekly project budget \(30%, price table\)/);
    expect(h.kerf(["guard", "limits", "--clear", "project"]).stdout).toMatch(/Project budget removed/);
    expect(h.kerf(["guard", "list"]).stdout).toMatch(/No project budgets/);
  });

  it("rejects a bad period or clear target with a clear message", () => {
    const h = makeHome();
    const r = h.kerf(["guard", "limits", "--project", "10", "--period", "yearly"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--period must be daily, weekly or monthly/);
    expect(h.kerf(["guard", "limits", "--clear", "nope"]).stderr).toMatch(/--clear must be session, daily, project or all/);
  });
});

describe("init sets up hooks, the status line and limits", () => {
  it("one command: hooks (with PreToolUse when limits are set), status line, limits", () => {
    const h = makeHome();
    const r = h.kerf(["init", "--daily", "5", "--project", "20", "--period", "monthly"]);
    expect(r.status).toBe(0);
    const settings = JSON.parse(readFileSync(join(h.project, ".claude", "settings.json"), "utf8")) as {
      hooks: Record<string, unknown>;
      statusLine?: { command: string };
    };
    expect(Object.keys(settings.hooks)).toEqual(expect.arrayContaining(["PreToolUse", "Stop"]));
    expect(settings.statusLine?.command).toMatch(/hook\.js" statusline$/);
    const config = JSON.parse(readFileSync(join(h.home, ".kerf", "config.json"), "utf8")) as { guard: { globalDailyMaxUsd: number } };
    expect(config.guard.globalDailyMaxUsd).toBe(5);
    expect(h.kerf(["guard", "list"]).stdout).toMatch(/\$20\.00\/monthly/);
    expect(r.stdout).toMatch(/Done\. Check where you are any time with: kerf status/);
  });

  it("keeps someone else's status line unless asked to replace it", () => {
    const h = makeHome();
    mkdirSync(join(h.project, ".claude"), { recursive: true });
    writeFileSync(join(h.project, ".claude", "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "my-line.sh" } }));
    const r = h.kerf(["init"]);
    expect(r.stdout).toMatch(/Status line not changed/);
    const kept = JSON.parse(readFileSync(join(h.project, ".claude", "settings.json"), "utf8")) as { statusLine: { command: string } };
    expect(kept.statusLine.command).toBe("my-line.sh");
    h.kerf(["init", "--replace-statusline"]);
    const replaced = JSON.parse(readFileSync(join(h.project, ".claude", "settings.json"), "utf8")) as { statusLine: { command: string } };
    expect(replaced.statusLine.command).toMatch(/statusline$/);
  });

  it("rejects a bad amount before writing anything", () => {
    const h = makeHome();
    const r = h.kerf(["init", "--daily", "abc"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--daily must be a positive dollar amount/);
    expect(existsSync(join(h.project, ".claude", "settings.json"))).toBe(false);
  });
});

describe("status: where am I now", () => {
  it("spend, limits with source labels, recent sessions, and native-only sessions marked", () => {
    const h = makeHome();
    spend3(h);
    h.kerf(["guard", "limits", "--daily", "50"]);
    // A session that saved no transcript, known by Claude Code's own figure.
    mkdirSync(join(h.home, ".kerf", "native"), { recursive: true });
    writeFileSync(
      join(h.home, ".kerf", "native", "nat-1.json"),
      JSON.stringify({ sessionId: "nat-1", usd: 1.5, transcriptPath: join(h.transcriptDir, "nat-1.jsonl"), projectPath: h.project, at: new Date().toISOString() }),
    );
    const r = h.kerf(["status"]);
    expect(r.stdout).toMatch(/Spent: +\$4\.50 +in 2 session/);
    expect(r.stdout).toMatch(/Includes \$1\.50 from 1 session\(s\) that saved no transcript.*\(native\)/);
    expect(r.stdout).toMatch(/\$4\.50 of \$50\.00 daily cap \(all projects\) \(9%, price table \+ native\)/);
    expect(r.stdout).toMatch(/\$1\.50 native/);
    const json = JSON.parse(h.kerf(["status", "--json", "--no-sync"]).stdout) as {
      totals: { cost_usd: number };
      native: { sessions: number; cost_usd: number };
      limits: Array<{ source: string }>;
      recentSessions: unknown[];
    };
    expect(json.totals.cost_usd).toBeCloseTo(4.5, 6);
    expect(json.native).toEqual({ sessions: 1, cost_usd: 1.5 });
    expect(json.limits[0].source).toBe("price table + native");
    expect(json.recentSessions).toHaveLength(2);
  });
});

describe("report: where the money went", () => {
  it("syncs before reading: new transcripts show up without kerf sync", () => {
    const h = makeHome();
    spend3(h);
    expect(h.kerf(["report", "--period", "today"]).stdout).toMatch(/Total: +\$3\.00/);
    spend3(h, "s2"); // written after the last read
    expect(h.kerf(["report", "--period", "today"]).stdout).toMatch(/Total: +\$6\.00/);
  });

  it("status and report agree for the same period and project, including native rows", () => {
    const h = makeHome();
    spend3(h);
    mkdirSync(join(h.home, ".kerf", "native"), { recursive: true });
    writeFileSync(
      join(h.home, ".kerf", "native", "nat-1.json"),
      JSON.stringify({ sessionId: "nat-1", usd: 1.25, transcriptPath: join(h.transcriptDir, "nat-1.jsonl"), projectPath: h.project, model: "claude-haiku-5-5", at: new Date().toISOString() }),
    );
    for (const period of ["today", "week"]) {
      const status = JSON.parse(h.kerf(["status", "--period", period, "--json"]).stdout) as { totals: { cost_usd: number } };
      for (const by of ["project", "model", "branch", "day"]) {
        const report = JSON.parse(h.kerf(["report", "--period", period, "--by", by, "--json"]).stdout) as { totals: { cost_usd: number } };
        expect(report.totals.cost_usd, `${period} by ${by}`).toBeCloseTo(status.totals.cost_usd, 9);
      }
      expect(status.totals.cost_usd).toBeCloseTo(4.25, 9);
    }
    const text = h.kerf(["report", "--period", "today", "--by", "model"]).stdout;
    expect(text).toMatch(/haiku-5-5 +\$1\.25 .*native/);
    expect(text).toMatch(/Includes \$1\.25 from 1 session\(s\) that saved no transcript/);
  });

  it("CSV has one row per group; bad --by and --period are rejected", () => {
    const h = makeHome();
    spend3(h);
    const csv = h.kerf(["report", "--by", "project", "--csv"]).stdout.trim().split("\n");
    expect(csv[0]).toBe("project,cost_usd,share,sessions,messages,runs,native_cost_usd,source");
    expect(csv).toHaveLength(2);
    const bad = h.kerf(["report", "--by", "color"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/Invalid --by: color\. Use project\|branch\|model\|day\|agent\./);
    expect(h.kerf(["report", "--period", "decade"]).status).toBe(1);
  });
});

describe("repo rules (.kerf.json) from the command line", () => {
  function withRules(h: Home, rules: unknown, branch = "feature/login"): string {
    mkdirSync(join(h.project, ".git"), { recursive: true });
    writeFileSync(join(h.project, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
    const path = join(h.project, ".kerf.json");
    writeFileSync(path, JSON.stringify(rules));
    return path;
  }

  it("guard status shows the rules file; ignore and use again, only on this machine", () => {
    const h = makeHome();
    const path = withRules(h, { version: 1, limits: { branches: [{ pattern: "feature/*", maxUsd: 25 }] } });
    writeFileSync(join(h.transcriptDir, "s1.jsonl"), assistantLine("m1", { gitBranch: "feature/login" }));
    const shown = h.kerf(["guard", "status"]).stdout;
    expect(shown).toMatch(/ok {4}\$3\.00 of \$25\.00 branch limit for feature\/login \(12%, price table\) · \.kerf\.json/);
    expect(shown).toContain(`Repo rules: ${path} (version 1): 1 branch limit`);
    const ignore = h.kerf(["guard", "limits", "--ignore-repo-rules"]);
    expect(ignore.stdout).toContain(`Ignoring ${path} on this machine. Undo: kerf guard limits --use-repo-rules`);
    const ignored = h.kerf(["guard", "status"]).stdout;
    expect(ignored).toMatch(/Repo rules: .*\.kerf\.json IGNORED by you since \d{4}-\d{2}-\d{2}\. Undo: kerf guard limits --use-repo-rules/);
    expect(ignored).not.toMatch(/branch limit/);
    expect(h.kerf(["guard", "limits", "--use-repo-rules"]).stdout).toContain(`Applying ${path} again.`);
    expect(h.kerf(["guard", "status"]).stdout).toMatch(/branch limit for feature\/login/);
  });

  it("--ignore-repo-rules without a rules file says so", () => {
    const h = makeHome();
    const r = h.kerf(["guard", "limits", "--ignore-repo-rules"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no \.kerf\.json found in .* or the folders above it \(up to the git root\)/);
  });

  it("ci gate: --max is optional with a branch rule; caps and blocked models fail, warned models print", () => {
    const h = makeHome();
    withRules(h, {
      version: 1,
      limits: { branches: [{ pattern: "feature/*", maxUsd: 5 }] },
      models: [
        { model: "claude-fable-*", branches: "*", action: "block" },
        { model: "claude-sonnet-*", branches: "feature/*", action: "warn" },
      ],
    });
    writeFileSync(
      join(h.transcriptDir, "s1.jsonl"),
      assistantLine("m1", { gitBranch: "feature/login" }) +
        assistantLine("m2", { gitBranch: "feature/login" }) +
        assistantLine("m3", { gitBranch: "feature/login", model: "claude-fable-5-2", inputTokens: 1 }),
    );
    const r = h.kerf(["ci", "gate", "--branch", "feature/login", "--any-project"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/✗ AI cost for branch 'feature\/login' is \$6\.00, over the \$5\.00 limit from \.kerf\.json \(branches "feature\/\*"\)\./);
    expect(r.stderr).toMatch(/✗ feature\/login used claude-fable-5-2, which \.kerf\.json blocks on this branch\./);
    expect(r.stdout).toMatch(/! feature\/login used claude-sonnet-4-6; \.kerf\.json asks not to \(warn\)\./);
  });

  it("ci gate with no --max and no branch rule explains what is missing", () => {
    const h = makeHome();
    const r = h.kerf(["ci", "gate", "--branch", "feature/login", "--any-project"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--max <usd> is required, unless \.kerf\.json has a branch limit for this branch/);
  });
});

describe("cost per sub-agent", () => {
  /** A session with two sub-agent runs; all names and types are made up. */
  function withSubagents(h: Home): void {
    writeFileSync(join(h.transcriptDir, "sess-1.jsonl"), assistantLine("msg-main"));
    const sub = join(h.transcriptDir, "sess-1", "subagents");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "agent-a1.jsonl"), assistantLine("msg-a1") + assistantLine("msg-a1b"));
    writeFileSync(join(sub, "agent-a1.meta.json"), JSON.stringify({ agentType: "helper-alpha" }));
    writeFileSync(join(sub, "agent-b2.jsonl"), assistantLine("msg-b2"));
  }

  it("report --by agent: main session, each type with runs, and unknown type", () => {
    const h = makeHome();
    withSubagents(h);
    const text = h.kerf(["report", "--by", "agent", "--period", "today"]).stdout;
    expect(text).toMatch(/Total: +\$12\.00 +in 1 session\(s\), 4 messages/);
    expect(text).toMatch(/helper-alpha +\$6\.00 +50% +1 +1/);
    expect(text).toMatch(/\(main session\) +\$3\.00 +25% +1/);
    expect(text).toMatch(/unknown type +\$3\.00 +25% +1 +1/);
    expect(text).toMatch(/"unknown type" means it was missing/);
    const json = JSON.parse(h.kerf(["report", "--by", "agent", "--period", "today", "--json", "--no-sync"]).stdout) as { groups: Array<{ key: string; runs: number }> };
    expect(json.groups.map((g) => [g.key, g.runs])).toEqual([["helper-alpha", 1], ["(main session)", 0], ["unknown type", 1]]);
  });

  it("status <id> shows the sub-agent share; sub-agent runs are not sessions of their own", () => {
    const h = makeHome();
    withSubagents(h);
    const detail = h.kerf(["status", "sess-1"]).stdout;
    expect(detail).toMatch(/Cost: +\$12\.00/);
    expect(detail).toMatch(/Sub-agents: \$9\.00 of \$12\.00 \(75%\) in 2 runs/);
    expect(detail).toMatch(/helper-alpha +1 +2 +\$6\.00/);
    expect(detail).toMatch(/unknown type +1 +1 +\$3\.00/);
    const list = h.kerf(["status", "--sessions", "--json", "--no-sync"]).stdout;
    expect((JSON.parse(list) as Array<{ session_id: string }>).map((s) => s.session_id)).toEqual(["sess-1"]);
    const statusJson = JSON.parse(h.kerf(["status", "sess-1", "--json", "--no-sync"]).stdout) as { subagents: Array<{ type: string; runs: number }> };
    expect(statusJson.subagents.map((a) => a.type)).toEqual(["helper-alpha", "unknown type"]);
  });

  it("status and report totals still agree", () => {
    const h = makeHome();
    withSubagents(h);
    const status = JSON.parse(h.kerf(["status", "--json"]).stdout) as { totals: { cost_usd: number } };
    const report = JSON.parse(h.kerf(["report", "--by", "agent", "--period", "today", "--json"]).stdout) as { totals: { cost_usd: number } };
    expect(report.totals.cost_usd).toBeCloseTo(status.totals.cost_usd, 9);
    expect(status.totals.cost_usd).toBeCloseTo(12, 9);
  });
});

describe("ci report on a cloud runner includes kerf guard runs", () => {
  it("reads ~/.kerf/guard-runs.jsonl", () => {
    const h = makeHome();
    mkdirSync(join(h.home, ".kerf"), { recursive: true });
    const record = {
      id: "r1",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      cwd: h.project,
      branch: "feature/ci",
      program: "claude",
      maxUsd: 10,
      spentUsd: 2.5,
      files: { [join(h.transcriptDir, "gone.jsonl")]: 2.5 },
      exitCode: 0,
      result: "finished",
    };
    writeFileSync(join(h.home, ".kerf", "guard-runs.jsonl"), JSON.stringify(record) + "\n");
    const json = JSON.parse(h.kerf(["ci", "report", "--branch", "feature/ci", "--format", "json"]).stdout) as {
      totalCostUsd: number;
      guardRuns: { runs: number; addedUsd: number };
    };
    expect(json.totalCostUsd).toBeCloseTo(2.5, 9);
    expect(json.guardRuns).toMatchObject({ runs: 1, addedUsd: 2.5 });
    const gate = h.kerf(["ci", "gate", "--branch", "feature/ci", "--max", "2"]);
    expect(gate.status).toBe(1);
    expect(gate.stderr).toMatch(/is \$2\.50, over the \$2\.00 limit/);
  });
});
