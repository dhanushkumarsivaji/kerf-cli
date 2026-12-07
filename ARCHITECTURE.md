# kerf-cli Architecture

## Overview

kerf-cli is a TypeScript CLI that keeps AI coding agents within a budget and explains the bill. It reads session logs from several tools (Claude Code, Codex CLI, plus external and OpenTelemetry sources) through a pluggable **adapter layer**, prices them, stores them in a local SQLite database, enforces limits through Claude Code hooks and `kerf guard`, and reports through a few CLI commands, read-only SQL and an MCP server.

### Adapter layer

Each supported tool has an adapter (`src/adapters/`) implementing a single contract (`IngestAdapter`): detect whether the tool is installed, discover its session files, parse one session into the normalized `ParsedSession` shape, and resolve its project path. The `IngestService` is tool-agnostic: it drives every available adapter and stamps each row with the adapter's `tool` id, so every report works across all tools. Adding a tool means adding an adapter and registering it.

Bulk sources that don't fit the one-file-one-session model — external additions (`~/.kerf/external-additions.json` for Cursor/Copilot/etc.) and OpenTelemetry logs (`~/.kerf/otel-sources.json`) — are parsed into the same `ParsedSession` shape and ingested through the shared `writeSession` path.

## System Diagram

```
 Claude Code / Codex CLI / external / OTel session logs
                       │
        adapters → IngestService (kerf sync, automatic before reports)
                       │
                ~/.kerf/kerf.db (SQLite)
                       │
   ┌──────────┬────────┼─────────┬──────────┬────────────┐
   ▼          ▼        ▼         ▼          ▼            ▼
 status    report    ci      query (SQL)  MCP server   doctor

 Live path (no database writes):
 Claude Code ── PreToolUse / Stop hooks, status line ──► dist/hook.js
                                                          │
                     spend index (~/.kerf/spend-index.json) + native cost
                                                          │
                                  limits (guard) ──► allow / deny / warn
```

## Project Structure

```
kerf-cli/
├── src/
│   ├── adapters/               # Pluggable per-tool ingest layer
│   ├── cli/
│   │   ├── index.ts            # Entry point: buildProgram() + runCli()
│   │   ├── program.ts          # Command tree, main help (advanced commands hidden)
│   │   ├── removed.ts          # Stubs for commands removed in 4.0
│   │   ├── run.ts / exit.ts    # One exit path; waits for the price refresh
│   │   ├── notices.ts          # One-line notices for merged names (budget check: once a day)
│   │   ├── format.ts           # Shared table and time formatting
│   │   └── commands/           # main: init, guard, status, report, ci, doctor
│   │                           # aliases: budget (-> guard), summary and sessions (-> status)
│   │                           # advanced: query, mcp, pricing, import, sync, statusline, hook, monitor
│   ├── pricing/                # prices.json snapshot, registry, update (LiteLLM), autoRefresh, pending
│   ├── core/                   # parser, ingest, costCalculator, forecaster, anomalyDetector,
│   │                           # cacheHealthMonitor, alerts, budgetManager, config, paths, sqlGuard
│   ├── hooks/                  # dist/hook.js entry, handlers, status line, installer
│   ├── guard/                  # spend index, limits, runner, override, runaway, native cost,
│   │                           # cross-check, transcript watch
│   ├── mcp/                    # MCP server and tools (kerf_summary, kerf_query, kerf_forecast,
│   │                           # kerf_budget_status)
│   ├── db/                     # schema and migrations
│   └── types/
├── plugin/                     # Claude Code plugin (hooks, MCP server, /kerf:cost skill)
├── docs/                       # user docs: commands, limits, pricing, ci, plugin-and-mcp, import, privacy, …
├── tests/                      # vitest; fixtures in tests/fixtures/
├── scripts/                    # bench.mjs, refresh-bundle.ts
├── package.json, tsconfig.json, tsup.config.ts, vitest.config.ts
```

## Technology Stack

| Component | Technology | Why |
|-----------|-----------|-----|
| CLI framework | Commander.js | Subcommand routing, option parsing |
| Database | better-sqlite3 | Synchronous access, fast for CLI tools |
| Dates | Day.js | Lightweight, immutable date operations |
| Colors / spinner | chalk, ora | Terminal output |
| MCP | @modelcontextprotocol/sdk | `kerf mcp` server |
| Bundler | tsup | Two ESM entries: `dist/index.js` (CLI) and `dist/hook.js` (hooks, status line) |
| Testing | vitest | Fast, ESM-native test runner |

## Key Design Decisions

### Synchronous SQLite

`better-sqlite3` is used instead of async alternatives because CLI tools benefit from synchronous access — no event loop overhead, faster startup, simpler code.

### Multiply-then-divide cost calculation

To avoid floating point drift in financial calculations:
```typescript
const cost = (tokens * pricePerMillion) / 1_000_000;
```

### JSONL message deduplication

Claude Code streams responses, producing intermediate JSONL entries with partial data (e.g., `output_tokens: 1`). The parser deduplicates by message ID, keeping the **last** occurrence for each ID to get final token counts.

### OpenTelemetry receiver (`kerf monitor --otel`)

`src/otel/receiver.ts` is a `node:http` server bound to `127.0.0.1` (no option to change the host; non-loopback peers get 403). `POST /v1/logs` with a JSON body (max 8 MB, max 10,000 events per request) is parsed as an OTLP `ExportLogsServiceRequest`; `toOtelRequest` keeps only records with `event.name` `api_request` and copies an allow-list (session id, model, `cost_usd` or `cost_usd_micros`, token counts, `request_id`, `query_source`, `agent.name`) into `~/.kerf/otel-requests.jsonl`. Standard attributes such as `user.email`, `user.account_uuid`, `user.account_id` and `organization.id` (https://code.claude.com/docs/en/monitoring-usage) are never copied. `IngestService.ingestOtelRequests` inserts one `native` row per request (`message_id` `otel:<request_id>`, `INSERT OR IGNORE`) for sessions with no transcript rows, deletes that session's `native:` status-line row, and removes the `otel:` rows once a transcript is ingested. `/v1/metrics` and `/v1/traces` are accepted and ignored; protobuf gets 415.

### Cloud CI (`kerf guard` runs)

`src/guard/runLog.ts`: at the end of every run (and when a limit stops it from starting), `runGuarded` builds a `GuardRunRecord` (program name only, branch from the CI variables or `.git/HEAD`, limit, spend, `files` = spend per transcript from `runFileSpend`, result). It is appended to `~/.kerf/guard-runs.jsonl` when the run spent something or a job summary is being written, and `writeJobSummary` appends a Markdown table to `$GITHUB_STEP_SUMMARY`. `addGuardRuns` (in `core/ciReporter.ts`) adds a run's per-file spend to the `ci report`/`ci gate` total only when no message from that file is in the database for the branch.

### Sub-agents

Claude Code writes each sub-agent run to `<project>/<session>/subagents/agent-<id>.jsonl` with an undocumented `agent-<id>.meta.json`. `src/core/subagents.ts` recognises those paths (`subagentFileInfo`) and reads only `agentType` from the metadata (`readAgentType`, cleaned, max 60 characters, else `unknown type`). The Claude Code adapter gives sub-agent messages the parent's session id and project plus `agent_id`/`agent_type` (columns added by migration 6). `report --by agent` groups by `CASE native → '(native, not split)', no agent → '(main session)', else agent_type` and counts `DISTINCT agent_id` as runs.

**Migration 6** first copies a non-empty file database with `VACUUM INTO <db>.pre-v6-<time>.bak` (`backupBeforeRepair`), adds the columns, and, only if rows were imported the old way, runs `IngestService.repairSubagentRows()`: an in-place `UPDATE` per source file (session id, project, agent id, type), dropping a row only when the parent already has the same message id, then recomputing session and daily summaries. It needs no transcript on disk and is idempotent. Live limits were never affected: `sessionFiles()` always counted sub-agent files with their session.

### Repo rules (`.kerf.json`)

`src/guard/repoRules.ts` finds the nearest `.kerf.json` (upwards to the git root), parses it into `RepoRules` (never throws; every unknown key, invalid rule or newer version becomes a `problems` entry), caches it by mtime and size, reads the branch from `.git/HEAD` (worktree `.git` files included; no git process), and matches `*` patterns. `evaluateGuard` adds `RepoContext` to its result and merges the rules as "lower wins": the session limit is `min(yours, repo)` and records `origin`, `rulesFile`, `rule` and the looser `personalLimit`; `repo-daily` and `branch` are new scopes. Branch spend comes from `FileSpend.branches` (spend per branch per day, from each message's `gitBranch`; index version 2). The current model for model rules is the status line's saved `model.id`, else the transcript's last model. `guard.ignoreRepoRules` in `~/.kerf/config.json` lists files a user ignores.

**Self-override guard.** `loosensKerfLimits(command)` recognises kerf invocations (`kerf`, `kerf-cli`, `npx kerf-cli@…`, `node …/dist/index.js`, `.cmd`) that lift or loosen limits. `handlePreToolUse` checks `tool_input.command` of any tool first, before limits and regardless of an override, and denies with `selfOverrideReason`. `blockReason` (what Claude reads) names the limit and its source only; `userBlockMessage` (the user's `systemMessage`) carries the commands. Documented limitation: direct edits to config files are not caught.

### The 4.0 command surface

`src/cli/program.ts` registers every command and overrides commander's `visibleCommands`, so the main help lists only `MAIN_COMMANDS`. Aliases (`budget`, `summary`, `sessions`) delegate to the new code (`guard.ts` exports `checkLimits`, `setProjectBudget`, `printProjectBudgets`, `projectBudgetStatus`; `status.ts` exports `runStatus`, `periodTotals`, `periodFilter`) and print a notice from `notices.ts` on stderr.

**`status` and `report` agree.** Both read new session logs first (`IngestService.ingestAll`) and take their totals from `periodTotals()` in `status.ts`, built on the same `messageFilter()` (period, project, tool), so their totals match for the same period and project, native rows included. `report.ts` (`buildReport`) groups the same rows by `project_path`, `git_branch` (empty as "(no branch)"), `model` or `date(timestamp)`, and labels each group `price table`, `native` or `price table + native` from the `cost_source` column. The cache hit rate is `cache_read / (input + cache_read + cache_creation)` tokens.

**kerf 3 hook compatibility.** kerf 3's PreToolUse hook script ran `kerf budget check 2>&1; exit $?` and its Stop hook ran `kerf budget show --json 2>/dev/null`. So `budget check` keeps exit 0/2, prints nothing when no limit is set, shows its notice at most once per local day (`~/.kerf/notices.json`), and `budget` is excluded from the automatic price refresh; `budget show --json` prints the unchanged `BudgetStatus` JSON. Tests in `tests/cliCommands.test.ts` run the built CLI as a process with a throwaway home folder to check this.

### Removed in 4.0

`kerf watch`, `dashboard`, `estimate`, `efficiency`, `cache`, `forecast`, `audit` and `roi`, the MCP tool `kerf_efficiency`, the Ink UI, the web dashboard, the token counter, the streaming file watcher (and `chokidar`), the CLAUDE.md audit, the context-window estimates, and the old transcript-reading report with its cache-health and hourly analysis are gone. Each removed command is a stub in `src/cli/removed.ts` that names its replacement and exits 1. The forecast logic (`core/forecaster.ts`) stays: it backs `kerf_forecast`, the `/kerf:cost` skill and the projection in the spend summary.

## Hooks and the budget fast path

Claude Code runs hooks as commands and passes JSON on stdin (reference: https://code.claude.com/docs/en/hooks). kerf registers the shell-form command `node "<kerf>/dist/hook.js" <event>` for `Stop`, `Notification` and (with `--enforce-budgets`) `PreToolUse`, with a 15 s timeout. There is one implementation (`src/hooks/handlers.ts`); `kerf hook <event>` calls the same code.

| Event | kerf output | Effect (per the docs) |
|-------|-------------|------------------------|
| PreToolUse, over a limit | exit 0, `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"…"},"systemMessage":"…"}` | Tool call blocked; reason shown to Claude; systemMessage shown to the user |
| Stop, at or above warn % | exit 0, `{"systemMessage":"…"}` | Warning shown to the user. kerf never returns `decision:"block"` on Stop, because that makes Claude continue working |
| Any error | exit 0, no stdout | Fail open |
| Script missing | node exits 1 | Non-blocking error; tool call proceeds |

`dist/hook.js` is a separate tsup entry, so a hook call never loads commander or the CLI commands. Spend comes from `SpendIndex` (`~/.kerf/spend-index.json`): per transcript it stores the byte offset already read and the cost per local day, so each call reads only appended lines. Budgets come from `budget-cache.json`, refreshed when `kerf.db` or its WAL changes; SQLite is opened (read-only) only on a cache miss. `tests/hooks.test.ts` spawns the built hook and records its time over bare `node` (about 50 ms on a Windows dev machine).

Claude Code names a project's transcript directory by replacing every non-alphanumeric character of the path with `-` (`D:\work\my.app` becomes `D--work-my-app`). The drive letter's case can differ, so lookups are case-insensitive. Hooks use `transcript_path` from the hook input directly.

## Limits (`kerf guard`)

`evaluateGuard` (`src/guard/limits.ts`) returns one `LimitStatus` per configured scope:

| Scope | Configured by | Spend counted |
|-------|---------------|---------------|
| project | `kerf budget set` (SQLite `budgets`) | project transcripts since the daily/weekly/monthly period start |
| session | `kerf guard limits --session` (`config.json` `guard.sessionMaxUsd`) | max(Claude Code's own cost saved by the status line, price table over `transcript_path` plus `<session>/subagents/*.jsonl`) |
| global-daily | `kerf guard limits --daily` (`guard.globalDailyMaxUsd`) | every transcript modified today, today's spend only |
| run | `kerf guard --max` (run file in `~/.kerf/runs/`, path in `KERF_GUARD_RUN`) | project transcripts minus the baseline recorded at start |

A limit is reached when spent ≥ limit. `kerf guard allow` writes `guard-override.json`; it lifts every scope except `run`.

`kerf guard --max` (`runner.ts`): checks the other limits first (exit 3 if one is reached), records the run baseline, adds `--max-budget-usd` to `claude -p` (https://code.claude.com/docs/en/cli-reference), spawns the command with `KERF_GUARD_RUN` set so kerf's PreToolUse hook in the child enforces the run limit gracefully, polls spend every second, and at the limit stops the process (SIGTERM then SIGKILL after 5 s; `taskkill /T /F` on Windows). On Windows, `.cmd`/`.bat` shims run through `cmd.exe /d /s /c` with MSVCRT quoting and caret escaping.

## Status line

`kerf statusline --install` writes `{"statusLine":{"type":"command","command":"node \"<kerf>/dist/hook.js\" statusline","padding":0}}` (https://code.claude.com/docs/en/statusline). Forward slashes are used because Git Bash on Windows treats backslashes as escapes. Claude Code passes session JSON on stdin; `src/hooks/statusline.ts` uses `transcript_path` and `workspace.project_dir`, runs `evaluateGuard` (same spend index and budget cache as the hooks) and prints one line with ANSI colour. `npm run test:bench` measures it alongside the PreToolUse hook.

### Native cost (Claude Code's own figure)

**What the docs say.** `cost.total_cost_usd` in the status line input is the "Estimated session cost in USD, computed client-side at list price unless a `modelPricing` table is in effect. May differ from your actual bill" (https://code.claude.com/docs/en/statusline). Hook input has no cost field (https://code.claude.com/docs/en/hooks). Headless `--output-format json` returns `total_cost_usd` and a per-model breakdown, but only in the final result (https://code.claude.com/docs/en/headless). OpenTelemetry has `claude_code.cost.usage` and the `api_request` event's `cost_usd` (https://code.claude.com/docs/en/monitoring-usage), but using them needs a receiver (Phase 3). Codex CLI reports tokens only, no USD (https://learn.chatgpt.com/docs/non-interactive-mode), so Codex always uses the price table.

**What we measured** (on Claude Code 2.x):

| Check | Result |
|---|---|
| Status line in `claude -p` | Does not run. A SessionStart hook in the same settings file did run, so the settings were loaded. |
| `-p` result with one sub-agent | Its `modelUsage` tokens equal the main transcript plus `subagents/agent-*.jsonl`, and kerf's price table over those same files gives exactly the same `total_cost_usd`. The main transcript alone gives about half. |
| Interactive status line with one sub-agent | `total_cost_usd` is exactly the sum of the OTel `api_request` costs, including the sub-agent's requests and a small auxiliary request (the session title). |

So the native figure includes sub-agents, and kerf's side must include them too: `sessionFiles()` already adds `<session>/subagents/*.jsonl`. It also includes small auxiliary requests (session titles) that are not in any transcript, so native can be slightly higher than the price table even when every rate agrees.

**Flow** (`src/guard/nativeCost.ts`):

- The status line takes `{session_id, transcript_path, cost.total_cost_usd, model.id, fast_mode}` from its stdin.
- It saves them atomically to `~/.kerf/native/<session_id>.json`, skipping the write when nothing changed. Session ids must match `[A-Za-z0-9_-]`, so a crafted id cannot become a path.
- `evaluateGuard`'s session scope calls `sessionSpend()`. That reads the file only when the session id and `transcript_path` match, and uses `max(native, price table)`. The larger figure wins because the native one lags by up to one reply (the status line updates after each assistant message, debounced 300 ms), and the price table may be stale or miss organisation rates.
- `LimitStatus.source` is `"native"` or `"price table"`; ties go to native. `describeLimit()` appends it, so block reasons, soft-landing text, `kerf guard status` and `kerf budget check` all carry it.
- `src/cli/index.ts` prunes files older than 7 days after normal commands.

**Cross-check** (`src/guard/crossCheck.ts`):

- The status line has both figures, so it calls `compareCosts()` when the native figure is at least `crossCheckMinUsd` (default $0.50) and the transcript exists. `diffPercent = |native − table| / native`, and anything above `crossCheckPercent` (default 5) is a mismatch.
- Defaults come from the measurement above: with the same requests on both sides the figures were identical, and the only legitimate gap is auxiliary requests such as session titles (a fraction of a cent each), which are negligible above $0.50.
- Results go to `~/.kerf/cross-check.json` as `last` plus `mismatches` per model. An unchanged OK result is rewritten at most once a minute.
- `src/cli/index.ts` prints `takeCrossCheckWarnings()` after normal commands, once per model per week (`warned`). `kerf doctor` reports the last result and the past week's mismatches.

### Sessions that save no transcript

**Cause** (measured on Claude Code 2.x, five interactive variants checked while running):

| Variant | Transcript |
|---|---|
| Environment inherited from a Claude Code session | none |
| + `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1` | written |
| Clean environment | written |
| Only `CLAUDE_CODE_CHILD_SESSION` removed | written |
| Only `CLAUDE_CODE_CHILD_SESSION` kept | none |

**What the docs say** ([env-vars](https://code.claude.com/docs/en/env-vars)):

- A nested interactive `claude` is excluded from resume and history, and `-p` sessions still persist.
- `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1` forces persistence.
- `CLAUDE_CODE_SKIP_PROMPT_HISTORY=1` stops transcripts in any mode, and `--no-session-persistence` does the same in `-p` mode ([cli-reference](https://code.claude.com/docs/en/cli-reference)).
- `CLAUDE_CONFIG_DIR` moves everything.
- The transcript "is written asynchronously and may lag" ([hooks](https://code.claude.com/docs/en/hooks)).

**Detection** (`src/guard/transcriptWatch.ts`):

- It goes by the file, because every process a session starts, kerf's hook included, sees `CLAUDE_CODE_CHILD_SESSION=1`.
- `checkTranscript()` costs one `existsSync` on the normal path. A missing file is recorded at first sight in `~/.kerf/no-transcript.json`, and confirmed after `GRACE_MS` (30 s) if it is still missing and (status line only) Claude Code's cost is above $0.
- The hook passes `markWarned` and shows `noTranscriptMessage()` once per session as a `systemMessage`. The status line appends `· no transcript`.
- A transcript that appears later marks the record resolved, or drops it if it was never confirmed.
- `kerf doctor` runs `transcriptsCheck()`.

**Counting native-only sessions** (`nativeOnlySessions()` in `src/guard/nativeCost.ts`). A native figure counts only while its `transcriptPath` does not exist, so a session is never counted from both sources.

- `nativeOnlySpend()` adds these sessions to project budgets (matched by transcript folder or `projectPath`) and to the daily cap, on the local day of the last update. The limit is then labelled `price table + native`.
- `IngestService.ingestNativeOnly()` (run by `kerf sync` and `ingestAll`) upserts one `messages` row per session: `message_id = native:<session>`, `cost_source = 'native'`, no tokens. It deletes that row once the transcript exists, before or after the adapter ingests the transcript, so it can briefly undercount but never double count. Migration 5 adds `cost_source` to `messages` and `sessions_meta`.
- Native files without a transcript are kept 45 days; others 7.

**`kerf guard`** (`needsForcedPersistence()` in `runner.ts`): when `CLAUDE_CODE_CHILD_SESSION=1` and the force variable is unset, it sets `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1` in the child's environment and logs one line. Side effect: the session appears in `claude --resume`.

**`CLAUDE_CONFIG_DIR`:** `claudeConfigDir()` in `src/core/paths.ts` is the single source for Claude Code's folder. A test fails if any other source file hardcodes `homedir(), ".claude"`.

## Claude Code plugin

`.claude-plugin/marketplace.json` (repo root) lists one plugin, `kerf`, with source `./plugin`. Layout follows https://code.claude.com/docs/en/plugins-reference:

```
plugin/
├── .claude-plugin/plugin.json   # name, version (kept equal to package.json by tests)
├── hooks/hooks.json             # PreToolUse + Stop: exec form, node ${CLAUDE_PLUGIN_ROOT}/scripts/kerf.mjs hook <event>
├── .mcp.json                    # kerf MCP server: node … kerf.mjs mcp
├── skills/cost/SKILL.md         # /kerf:cost, uses the read-only kerf MCP tools
└── scripts/kerf.mjs             # launcher
```

The plugin does not bundle kerf. Plugin installs run npm with install scripts disabled (https://code.claude.com/docs/en/plugins/loading), so `better-sqlite3`'s native binary would never be built. Instead `kerf init` writes `~/.kerf/install.json` (paths of `dist/index.js` and `dist/hook.js`), and the launcher imports those in-process. Without it, hooks fail open (Stop shows how to install). Exec form with `node` is used because Windows cannot exec npm's `.cmd` shims. Plugins cannot provide a status line, so `kerf statusline` is set up separately.

Not submitted to any public marketplace. Validate with `claude plugin validate ./plugin` and `claude plugin validate .`.

## Soft landing and runaway detection

Both run in the PreToolUse handler, only when enabled in `config.json` `guard` (`softLanding`, `runaway: {enabled, action}`). Context for the model is returned as `hookSpecificOutput.additionalContext` with no `permissionDecision` (the call proceeds); the docs list PreToolUse among the events that support it (https://code.claude.com/docs/en/hooks). The user sees a `systemMessage`.

`src/guard/runaway.ts` holds the rules as pure functions over `TurnStat[]` (cost, input, cache read, cache write per assistant turn, kept by `SpendIndex` as `lastTurns`) and tool-call signatures (SHA-1 of tool name + input, kept per session in `session-state.json`). It reuses the ideas of `core/anomalyDetector.ts` (cost spike, cache drop) but requires the pattern to persist for several turns, which keeps one-off spikes out. Each notice is sent once per session (`SessionState.firstTime`). In `block` mode a finding denies the call; `kerf guard allow` lifts it.

## Read-only SQL

`kerf query` and `kerf_query` (MCP) use `src/core/sqlGuard.ts`: `openReadOnlyDatabase()` opens `kerf.db` with `readonly: true`, and `prepareReadOnly()` refuses any statement whose `stmt.reader` is false. There is no keyword matching. `tests/sqlGuard.test.ts` covers `VACUUM INTO`, `ATTACH`, `DELETE … RETURNING` and a SELECT containing "update" in a string.

## Model Pricing

Rates are data, not code. `src/pricing/registry.ts` builds the table from three layers, lowest first:

1. The bundled snapshot `src/pricing/prices.json` (USD per million tokens, with source URLs and an `asOf` date).
2. `~/.kerf/pricing-cache.json`, written by auto-refresh. Only entries that differ from the bundle are stored. If it was fetched before the bundle's `asOf` date (kerf was upgraded since), only models the bundle lacks are used, so an upgrade never brings back older prices.
3. `~/.kerf/pricing.json`, the user's overrides (`kerf pricing update`, or by hand).

**Auto-refresh** lives in `src/pricing/autoRefresh.ts` and is wired in through `src/cli/autoRefresh.ts` and `src/cli/index.ts`.
- **When it runs.** `runCli()` (`src/cli/run.ts`) registers a commander `preAction` hook, which starts `maybeStartAutoRefresh()` alongside every command except `hook`, `statusline`, `mcp` and `pricing`. After the command, `finishAutoRefresh()` waits for the refresh, prints warnings and re-costs $0 messages. Only then does `src/cli/index.ts` exit.
- **One exit path.** Commands end with `exitCli(code)` (`src/cli/exit.ts`). It throws a `CliExit` that unwinds to `runCli()`, runs `finally` blocks on the way, and is turned into the exit code once the refresh has finished. `process.exit()` remains only in Ctrl+C handlers. A test fails if a command calls it anywhere else.
- **Throttle bookkeeping.** `lastAttemptAt` is written when an attempt finishes: success, 304, HTTP error, timeout or rejected file. A download cut off by Ctrl+C is not recorded and runs again on the next command. Only the "notice shown" flag is written at the start.
- **Atomic files.** `src/core/atomicWrite.ts` writes a temp file (named with the pid and time) in the same directory and renames it over the target, so readers see the old file or the new one, never a partial file. The rename is retried for up to about 250 ms on Windows EPERM/EBUSY. On failure the temp file is removed and the old file is left as it was.
- **When it is due.** Either 24 h have passed since the last attempt, or there is an unknown model that has not triggered a refresh yet and the last attempt was over an hour ago. Unknown models come from the command itself, or from the hook, which notes them in `~/.kerf/unknown-models.json` through the tiny `src/pricing/pending.ts`.
- **The download** uses `If-None-Match`, a 10 s timeout and a 20 MB cap.
- **Checks.** `convertAndCheck` rejects non-objects and files that price under 80% of the bundled models. `planPricingUpdate` (the same code as `kerf pricing update`, with `all: true`) compares against the bundle plus the previous cache and keeps the old rate on a >5x move.
- **State** is kept in `~/.kerf/pricing-refresh.json`: last attempt, success, result and error, the ETag, whether the notice was shown, and which unknown models were tried.
- **Switches:** `KERF_PRICING_AUTO_REFRESH=0`, config `pricing.autoRefresh: false`, `CI=true`.
- The hook bundle (`dist/hook.js`) contains no download code.

**Weekly bundle refresh.** `.github/workflows/refresh-prices.yml` runs `npm run pricing:bundle` (`scripts/refresh-bundle.ts`, compiled by tsup into `.build-scripts/`).
- `planBundleUpdate` updates known models only.
- `patchPricesJson` edits just the changed numbers and `asOf` in the hand-formatted file, then checks that the result parses to exactly the planned prices.
- The workflow then opens or updates a PR from `chore/refresh-prices`, with the Markdown from `formatBundleReport` as the body.

**Lookup rules** (`lookupModelPricing` / `resolveModelPricing`):

1. Aliases (`opus`, `sonnet`, `haiku`, `fable`) map to the current model ids.
2. Exact match on the lower-cased id.
3. Exact match after `normalizeModelId` strips *only* known wrappers: provider prefixes (`anthropic/`, `openai/`, `gemini/`, `models/`), Bedrock region prefixes and `-vN:M`, Claude Code's `[1m]`, Vertex `@YYYYMMDD`, Anthropic `-YYYYMMDD` and OpenAI `-YYYY-MM-DD` snapshot dates.
4. Otherwise the model is **unknown**: zero rates, `unknown: true`, a one-time stderr warning naming the model, and it is listed by `kerf doctor` and `kerf pricing unknown`.

There is no prefix matching, so a newer model (`claude-opus-4-5`, `gpt-5.4`) can never pick up an older model's price (`claude-opus-4`, `gpt-5`). `tests/pricing.test.ts` enforces this for every bundled id.

**Rate selection** (`selectRates`): a `schedule` entry replaces base rates for messages dated on/after its `from` date; a `longContext` tier replaces the whole request's rates when prompt tokens (input + cache read + cache write) exceed `aboveInputTokens` (Haiku 5.5 above 100K, OpenAI above 272K, Gemini Pro above 200K). 1-hour (Anthropic) / 12-hour (OpenAI) cache writes use `cacheCreation1h` when the log reports the split (`usage.cache_creation.ephemeral_1h_input_tokens`).

**Refreshing:** `kerf pricing update` downloads LiteLLM's MIT-licensed `model_prices_and_context_window.json`, converts per-token to per-million, and updates only models kerf already prices (`--all` adds the rest). It keeps kerf's long-context tiers and schedules, skips any rate that moves more than 5x, and writes only entries that differ from the bundle. `kerf pricing reprice` then re-costs stored $0 rows whose model is now known.

**Before each release** re-check `prices.json` against the official pages listed in its `sources` field.

OpenAI/Codex report `input_tokens` inclusive of the cached portion; adapters split that into uncached input + `cache_read` so cost math matches each provider's billing.

## Key Paths

| Path | Purpose |
|------|---------|
| `~/.claude/projects/<encoded-path>/<session>.jsonl` | Claude Code session logs |
| `~/.codex/sessions/**/rollout-*.jsonl` | Codex CLI session logs (`CODEX_HOME` overrides) |
| `~/.claude/settings.json` | Global Claude Code settings & hooks |
| `.claude/settings.json` | Project-level settings & hooks |
| `.mcp.json` / `~/.claude.json` | MCP server configurations |
| `~/.kerf/kerf.db` | SQLite database (budgets, usage; `tool`-tagged) |
| `~/.kerf/config.json` | Alert configuration |
| `~/.kerf/pricing.json` | Optional price overrides (`kerf pricing update`) |
| `~/.kerf/pricing-cache.json` | Prices downloaded by auto-refresh |
| `~/.kerf/pricing-refresh.json` | Auto-refresh state (last attempt, ETag, notice shown) |
| `~/.kerf/unknown-models.json` | Unknown models noted by the hook for the next refresh |
| `~/.kerf/native/<session>.json` | Claude Code's own session cost, saved by the status line |
| `~/.kerf/cross-check.json` | Last native vs price-table comparison and mismatches per model |
| `~/.kerf/no-transcript.json` | Live sessions whose transcript never appeared |
| `~/.kerf/external-additions.json` | External usage import (Cursor/Copilot/…) |
| `~/.kerf/otel-sources.json` | OpenTelemetry log source mapping |
| `~/.kerf/session-log.jsonl` | kerf-cli hook event log |
