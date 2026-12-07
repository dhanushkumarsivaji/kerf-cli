import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

/**
 * Repo rules file (`.kerf.json`), version 1: team limits and model rules that
 * travel with a repository.
 *
 * Design (see docs/limits.md "Repo rules"):
 * - Stricter only. Each limit becomes the lower of the user's and the repo's;
 *   the file can add limits and model rules but has no key that removes or
 *   raises one. Zero, negative and non-numeric values are invalid, never "no
 *   limit".
 * - Data only: numbers, a version number and patterns limited to
 *   A-Z a-z 0-9 . _ / - *. No free text, URLs or commands, so a repository
 *   cannot put words into the block messages Claude reads.
 * - Unknown keys, invalid rules and newer versions produce problems for
 *   `kerf doctor`; they never crash and never loosen anything.
 * - A user can ignore one repository's rules on their own machine
 *   (`kerf guard limits --ignore-repo-rules`).
 */

export const RULES_FILE = ".kerf.json";
export const RULES_VERSION = 1;
export const RULE_PERIODS = ["total", "daily", "weekly", "monthly"] as const;
export type RulePeriod = (typeof RULE_PERIODS)[number];

export interface BranchRule {
  pattern: string;
  maxUsd: number;
  period: RulePeriod;
}

export interface ModelRule {
  model: string;
  branches: string;
  action: "warn" | "block";
}

export interface RepoRules {
  /** Absolute path of the .kerf.json file. */
  path: string;
  version: number;
  sessionUsd?: number;
  dailyUsd?: number;
  branches: BranchRule[];
  models: ModelRule[];
  /** Everything ignored or doubtful, for kerf doctor. */
  problems: string[];
  /** True when the file is not valid JSON (no rules apply). */
  invalid: boolean;
}

const PATTERN_RE = /^[A-Za-z0-9._/*-]{1,200}$/;
const TOP_KEYS = new Set(["version", "limits", "models"]);
const LIMIT_KEYS = new Set(["sessionUsd", "dailyUsd", "branches"]);
const BRANCH_KEYS = new Set(["pattern", "maxUsd", "period"]);
const MODEL_KEYS = new Set(["model", "branches", "action"]);

/** `*` matches any run of characters, including `/`. Nothing else is special. Case-sensitive. */
export function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return re.test(value);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function positiveUsd(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

/** Parse and validate a rules file's text. Never throws. */
export function parseRules(text: string, path: string): RepoRules {
  const rules: RepoRules = { path, version: RULES_VERSION, branches: [], models: [], problems: [], invalid: false };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    const m = /position (\d+)/.exec((err as Error).message);
    const line = m ? text.slice(0, Number(m[1])).split("\n").length : undefined;
    rules.invalid = true;
    rules.problems.push(`not valid JSON${line ? ` (line ${line})` : ""}: no repo rules applied`);
    return rules;
  }
  if (!isObject(data)) {
    rules.invalid = true;
    rules.problems.push("not a JSON object: no repo rules applied");
    return rules;
  }
  for (const k of Object.keys(data)) if (!TOP_KEYS.has(k)) rules.problems.push(`unknown key "${k}" ignored`);

  if (data.version === undefined) rules.problems.push(`missing "version"; read as version ${RULES_VERSION}`);
  else if (typeof data.version !== "number" || !Number.isInteger(data.version) || data.version < 1) {
    rules.problems.push(`"version" must be a whole number; read as version ${RULES_VERSION}`);
  } else {
    rules.version = data.version;
    if (data.version > RULES_VERSION) {
      rules.problems.push(`version ${data.version} is newer than this kerf (${RULES_VERSION}): applying what it understands`);
    }
  }

  const limits = data.limits;
  if (limits !== undefined) {
    if (!isObject(limits)) rules.problems.push(`"limits" must be an object: ignored`);
    else {
      for (const k of Object.keys(limits)) if (!LIMIT_KEYS.has(k)) rules.problems.push(`unknown key "limits.${k}" ignored`);
      for (const k of ["sessionUsd", "dailyUsd"] as const) {
        if (limits[k] === undefined) continue;
        if (positiveUsd(limits[k])) rules[k] = limits[k];
        else rules.problems.push(`limits.${k} must be a positive number: ignored`);
      }
      if (limits.branches !== undefined) {
        if (!Array.isArray(limits.branches)) rules.problems.push(`limits.branches must be a list: ignored`);
        else
          limits.branches.forEach((b: unknown, i: number) => {
            const where = `limits.branches[${i}]`;
            if (!isObject(b)) return void rules.problems.push(`${where} must be an object: rule skipped`);
            for (const k of Object.keys(b)) if (!BRANCH_KEYS.has(k)) rules.problems.push(`unknown key "${where}.${k}" ignored`);
            if (typeof b.pattern !== "string" || !PATTERN_RE.test(b.pattern)) {
              return void rules.problems.push(`${where}.pattern must use only A-Z a-z 0-9 . _ / - *: rule skipped`);
            }
            if (!positiveUsd(b.maxUsd)) return void rules.problems.push(`${where}.maxUsd must be a positive number: rule skipped`);
            const period = b.period ?? "total";
            if (!RULE_PERIODS.includes(period as RulePeriod)) {
              return void rules.problems.push(`${where}.period must be total, daily, weekly or monthly: rule skipped`);
            }
            rules.branches.push({ pattern: b.pattern, maxUsd: b.maxUsd, period: period as RulePeriod });
          });
      }
    }
  }

  if (data.models !== undefined) {
    if (!Array.isArray(data.models)) rules.problems.push(`"models" must be a list: ignored`);
    else
      data.models.forEach((m: unknown, i: number) => {
        const where = `models[${i}]`;
        if (!isObject(m)) return void rules.problems.push(`${where} must be an object: rule skipped`);
        for (const k of Object.keys(m)) if (!MODEL_KEYS.has(k)) rules.problems.push(`unknown key "${where}.${k}" ignored`);
        const branches = m.branches ?? "*";
        if (typeof m.model !== "string" || !PATTERN_RE.test(m.model) || typeof branches !== "string" || !PATTERN_RE.test(branches)) {
          return void rules.problems.push(`${where}: model and branches must use only A-Z a-z 0-9 . _ / - *: rule skipped`);
        }
        if (m.action !== "warn" && m.action !== "block") return void rules.problems.push(`${where}.action must be warn or block: rule skipped`);
        rules.models.push({ model: m.model, branches, action: m.action });
      });
  }
  return rules;
}

/**
 * The nearest .kerf.json from `startDir` upwards, stopping at the git root
 * (the first folder that contains .git) or the filesystem root.
 */
export function findRulesFile(startDir: string): string | null {
  let dir = resolve(startDir);
  for (;;) {
    const candidate = join(dir, RULES_FILE);
    if (existsSync(candidate)) return candidate;
    if (existsSync(join(dir, ".git"))) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const cache = new Map<string, { mtimeMs: number; size: number; rules: RepoRules }>();

/** Read and parse a rules file, re-reading only when it changed. */
export function readRules(path: string): RepoRules | null {
  try {
    const st = statSync(path);
    const hit = cache.get(path);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.rules;
    const rules = parseRules(readFileSync(path, "utf-8"), path);
    cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, rules });
    return rules;
  } catch {
    return null;
  }
}

/**
 * The checked-out branch, from .git/HEAD (no git process: the hook runs on
 * every tool call). Handles worktrees and submodules, where .git is a file
 * pointing at the real git dir. Null for a detached HEAD or no repository.
 */
export function currentBranch(startDir: string): string | null {
  let dir = resolve(startDir);
  for (;;) {
    const dotGit = join(dir, ".git");
    if (existsSync(dotGit)) {
      try {
        let gitDir = dotGit;
        if (statSync(dotGit).isFile()) {
          const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf-8"));
          if (!m) return null;
          gitDir = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(dir, m[1].trim());
        }
        const head = readFileSync(join(gitDir, "HEAD"), "utf-8").trim();
        const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
        return ref ? ref[1] : null;
      } catch {
        return null;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Branch rules that apply to a branch (all of them are enforced). */
export function branchRulesFor(rules: RepoRules, branch: string | null): BranchRule[] {
  return rules.branches.filter((b) => (branch === null ? b.pattern === "*" : globMatch(b.pattern, branch)));
}

/** The model rule for a model on a branch: `block` beats `warn`; null when none matches. */
export function modelRuleFor(rules: RepoRules, model: string, branch: string | null): ModelRule | null {
  const id = model.toLowerCase();
  const hits = rules.models.filter(
    (m) => globMatch(m.model.toLowerCase(), id) && (branch === null ? m.branches === "*" : globMatch(m.branches, branch)),
  );
  return hits.find((m) => m.action === "block") ?? hits[0] ?? null;
}

/** How a rule is named in messages, e.g. branches "feature/*", or model "claude-opus-*" on branches "*". */
export function describeBranchRule(b: BranchRule): string {
  return `branches "${b.pattern}"${b.period === "total" ? "" : `, ${b.period}`}`;
}
export function describeModelRule(m: ModelRule): string {
  return `model "${m.model}" on branches "${m.branches}": ${m.action}`;
}

/** One-line summary for guard status, status and doctor. */
export function summarizeRules(r: RepoRules): string {
  const parts: string[] = [];
  if (r.sessionUsd !== undefined) parts.push(`session $${r.sessionUsd.toFixed(2)}`);
  if (r.dailyUsd !== undefined) parts.push(`daily $${r.dailyUsd.toFixed(2)}`);
  if (r.branches.length > 0) parts.push(`${r.branches.length} branch limit${r.branches.length === 1 ? "" : "s"}`);
  if (r.models.length > 0) parts.push(`${r.models.length} model rule${r.models.length === 1 ? "" : "s"}`);
  return parts.length > 0 ? parts.join(", ") : "no rules";
}

// ---------------------------------------------------------------- per-user ignore list

export interface IgnoredRules {
  path: string;
  since: string;
}

/** Whether the user chose to ignore this rules file (stored in ~/.kerf/config.json guard.ignoreRepoRules). */
export function ignoredEntry(list: IgnoredRules[] | undefined, rulesPath: string): IgnoredRules | null {
  const norm = (p: string): string => resolve(p).replace(/\\/g, "/").toLowerCase();
  return (list ?? []).find((e) => typeof e?.path === "string" && norm(e.path) === norm(rulesPath)) ?? null;
}

// ---------------------------------------------------------------- self-override guard

/**
 * kerf commands that lift or loosen limits. The PreToolUse hook refuses to
 * let an agent run them: only the user can, in their own terminal. This stops
 * the obvious route only; an agent could still edit ~/.kerf/config.json or
 * settings files directly.
 */
const LOOSENING: Array<{ re: RegExp; what: string }> = [
  { re: /^guard\s+allow\b/, what: "kerf guard allow" },
  {
    re: /^guard\s+limits\b.*\s--(session|daily|project|clear|warn|soft-landing|runaway|ignore-repo-rules)\b/,
    what: "kerf guard limits",
  },
  { re: /^init\b.*\s--(remove|plugin)\b/, what: "kerf init --remove" },
  { re: /^budget\s+(set|remove)\b/, what: "kerf budget" },
];

/** The kerf command in a shell command line that would lift or loosen limits, or null. */
export function loosensKerfLimits(command: string): string | null {
  const flat = ` ${command.replace(/["']/g, " ").replace(/\s+/g, " ")} `;
  // `kerf`, `kerf-cli`, `npx kerf-cli@x`, `node …/dist/index.js`, with or without .cmd
  const starts = /(?:^|[\s;&|(`])(?:npx\s+(?:-y\s+)?)?(?:\S*[\\/])?(?:kerf(?:-cli)?(?:@\S+)?(?:\.cmd|\.exe)?|dist[\\/]index\.js)\s+(.*)$/;
  let rest = flat;
  for (let guard = 0; guard < 20; guard++) {
    const m = starts.exec(rest);
    if (!m) return null;
    const args = ` ${m[1]}`.replace(/\s+--global\b/g, "");
    const sub = args.trim();
    for (const l of LOOSENING) if (l.re.test(sub)) return l.what;
    rest = m[1];
  }
  return null;
}
