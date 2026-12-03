import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { CLAUDE_DIR } from "../core/paths.js";

/**
 * Installs kerf's Claude Code hooks into settings.json.
 *
 * Every hook runs the same Node entry point (dist/hook.js) with the event name
 * as its argument; there are no shell scripts to keep in sync. Commands use
 * the shell form `node "<abs path>" <event>`, which Claude Code runs with
 * sh/Git Bash/PowerShell (https://code.claude.com/docs/en/hooks). If the file
 * is missing, node exits 1, which Claude Code treats as a non-blocking error:
 * the tool call is allowed (fail open).
 *
 * Installing is idempotent: existing kerf entries (including the legacy
 * `bash ~/.kerf/hooks/*.sh` ones) are replaced, never duplicated.
 */

export type HookEventName = "PreToolUse" | "Stop" | "Notification";

const EVENT_ARG: Record<HookEventName, string> = {
  PreToolUse: "pre-tool-use",
  Stop: "stop",
  Notification: "notification",
};

/** Seconds. A timed-out PreToolUse hook does not block the tool call. */
const HOOK_TIMEOUT_SECONDS = 15;

const LEGACY_HOOKS_DIR = join(homedir(), ".kerf", "hooks");

interface HookHandler {
  type: string;
  command?: string;
  timeout?: number;
  [key: string]: unknown;
}

interface HookConfig {
  matcher?: string;
  hooks: HookHandler[];
}

interface SettingsWithHooks {
  hooks?: Record<string, HookConfig[]>;
  [key: string]: unknown;
}

export interface InstallOptions {
  global?: boolean;
  force?: boolean;
  enforceBudgets?: boolean;
  /** Override the settings file (tests). */
  settingsPath?: string;
  /** Override the hook script location (tests). */
  hookScriptPath?: string;
  /** Where kerf <= 3.3 put its bash scripts (tests). */
  legacyHooksDir?: string;
}

export interface InstallResult {
  installed: string[];
  removed: string[];
  skipped: string[];
  settingsPath: string;
  hookScriptPath: string;
}

export function settingsPathFor(opts: { global?: boolean; settingsPath?: string }): string {
  if (opts.settingsPath) return opts.settingsPath;
  return opts.global ? join(CLAUDE_DIR, "settings.json") : join(process.cwd(), ".claude", "settings.json");
}

/** Absolute path of dist/hook.js next to the running CLI bundle. */
export function defaultHookScriptPath(): string {
  return fileURLToPath(new URL("./hook.js", import.meta.url));
}

/** Shell-form command for one event. Forward slashes work in every shell and in Node on Windows. */
export function hookCommand(scriptPath: string, event: HookEventName): string {
  return `node "${scriptPath.replace(/\\/g, "/")}" ${EVENT_ARG[event]}`;
}

/** True for any hook kerf has ever installed (current or legacy .sh). */
export function isKerfHookCommand(command: string | undefined): boolean {
  if (!command) return false;
  const c = command.replace(/\\/g, "/");
  return /kerf/i.test(c) && (/\/hook\.js"?\s/.test(c) || c.includes(".kerf/hooks/") || /\bkerf(-cli)? hook\b/.test(c));
}

function readSettings(path: string): SettingsWithHooks {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf-8");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as SettingsWithHooks;
  } catch (err) {
    throw new Error(
      `${path} is not valid JSON (${(err as Error).message}). Fix the file, then run kerf init again.`,
    );
  }
}

function writeSettings(path: string, settings: SettingsWithHooks): void {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) copyFileSync(path, path + ".kerf-backup");
  writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");
}

/** Remove kerf handlers from settings.hooks in place; returns affected events. */
function stripKerfHooks(settings: SettingsWithHooks): string[] {
  const removed: string[] = [];
  if (!settings.hooks) return removed;
  for (const [event, groups] of Object.entries(settings.hooks)) {
    let changed = false;
    const kept: HookConfig[] = [];
    for (const group of groups ?? []) {
      const handlers = (group.hooks ?? []).filter((h) => !isKerfHookCommand(h.command));
      if (handlers.length !== (group.hooks ?? []).length) changed = true;
      if (handlers.length > 0) kept.push({ ...group, hooks: handlers });
    }
    if (changed) removed.push(event);
    if (kept.length > 0) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return removed;
}

export function installHooks(options: InstallOptions = {}): InstallResult {
  const settingsPath = settingsPathFor(options);
  const hookScriptPath = options.hookScriptPath ?? defaultHookScriptPath();

  if (/[\\/]_npx[\\/]/.test(hookScriptPath) && !options.force) {
    throw new Error(
      "kerf is running from the npx cache, which can be cleared at any time, so hooks would break. " +
        "Install it first with `npm install -g kerf-cli`, then run `kerf init` (or pass --force to install anyway).",
    );
  }
  if (!existsSync(hookScriptPath) && !options.force) {
    throw new Error(`Hook script not found at ${hookScriptPath}. Reinstall kerf-cli (npm install -g kerf-cli).`);
  }

  const settings = readSettings(settingsPath);
  const before = new Set(stripKerfHooks(settings));
  settings.hooks ??= {};

  const events: HookEventName[] = ["Notification", "Stop"];
  if (options.enforceBudgets) events.push("PreToolUse");

  const installed: string[] = [];
  for (const event of events) {
    (settings.hooks[event] ??= []).push({
      matcher: "",
      hooks: [{ type: "command", command: hookCommand(hookScriptPath, event), timeout: HOOK_TIMEOUT_SECONDS }],
    });
    installed.push(before.has(event) ? `${event} (updated)` : event);
  }
  const removed = [...before].filter((e) => !events.includes(e as HookEventName));

  writeSettings(settingsPath, settings);
  removeLegacyScripts(options.legacyHooksDir);
  return { installed, removed, skipped: [], settingsPath, hookScriptPath };
}

export function removeHooks(options: { global?: boolean; settingsPath?: string; legacyHooksDir?: string } = {}): {
  removed: string[];
  settingsPath: string;
} {
  const settingsPath = settingsPathFor(options);
  if (!existsSync(settingsPath)) {
    removeLegacyScripts(options.legacyHooksDir);
    return { removed: [], settingsPath };
  }
  const settings = readSettings(settingsPath);
  const removed = stripKerfHooks(settings);
  if (removed.length > 0) writeSettings(settingsPath, settings);
  removeLegacyScripts(options.legacyHooksDir);
  return { removed, settingsPath };
}

/** Delete the bash scripts installed by kerf <= 3.3. */
function removeLegacyScripts(dir: string = LEGACY_HOOKS_DIR): void {
  for (const name of ["notification.sh", "stop.sh", "pretool.sh"]) {
    try {
      rmSync(join(dir, name), { force: true });
    } catch {
      // ignore
    }
  }
}

/** Where the kerf Claude Code plugin finds the installed CLI (see plugin/scripts/kerf.mjs). */
export const INSTALL_POINTER = join(homedir(), ".kerf", "install.json");

/**
 * Record where this kerf install lives, so the Claude Code plugin's launcher
 * can run it. Written by every `kerf init`.
 */
export function writeInstallPointer(
  opts: { hookScriptPath?: string; cliPath?: string; version?: string; path?: string } = {},
): string {
  const path = opts.path ?? INSTALL_POINTER;
  const pointer = {
    version: opts.version ?? "",
    hookScript: opts.hookScriptPath ?? defaultHookScriptPath(),
    cli: opts.cliPath ?? fileURLToPath(new URL("./index.js", import.meta.url)),
    writtenAt: new Date().toISOString(),
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(pointer, null, 2) + "\n");
  return path;
}

/**
 * Point Claude Code's status line at kerf (https://code.claude.com/docs/en/statusline).
 * Refuses to replace a different status line unless `force` is set.
 */
export function installStatusline(
  opts: { global?: boolean; settingsPath?: string; hookScriptPath?: string; force?: boolean } = {},
): { settingsPath: string; command: string; replaced?: unknown } {
  const settingsPath = settingsPathFor({ global: opts.global ?? true, settingsPath: opts.settingsPath });
  const hookScriptPath = opts.hookScriptPath ?? defaultHookScriptPath();
  const command = `node "${hookScriptPath.replace(/\\/g, "/")}" statusline`;
  const settings = readSettings(settingsPath);
  const existing = settings.statusLine as { command?: string } | undefined;
  if (existing && !isKerfHookCommand(`${existing.command ?? ""} `) && !opts.force) {
    throw new Error(
      `${settingsPath} already has a status line (${JSON.stringify(existing)}). ` +
        "Re-run with --force to replace it, or add kerf's output to your own script: " + command,
    );
  }
  settings.statusLine = { type: "command", command, padding: 0 };
  writeSettings(settingsPath, settings);
  return { settingsPath, command, replaced: existing };
}
