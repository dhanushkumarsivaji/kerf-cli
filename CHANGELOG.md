# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [4.0.1] - 2026-12-06

### Fixed: a session limit was enforced but not shown
- `kerf status` and `kerf guard status` said no limits were set when the only limit was a per-session cap and no Claude Code session was open. They now list it (`Per session: $2.00 (applies to each Claude Code session)`), including in `--json`. The hook already blocked at that cap. `kerf guard status --check` still exits 0 and prints nothing in that case, so old `kerf budget check` hooks stay silent.
- `kerf doctor`'s "Budgets configured" check warned "no budgets set" unless a project budget existed. It now passes when a session cap, a daily cap, a project budget or repo rules are set.
- `kerf doctor` told you to install Claude Code from the old docs site. It now points at [the setup page](https://code.claude.com/docs/en/setup).

### Removed: unverified settings advice from `kerf init`
- `kerf init` no longer prints "Recommended settings" for `MAX_THINKING_TOKENS` and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`. Those values were carried over from kerf 3 and were not checked against Claude Code's docs.
- It also no longer suggests installing RTK or says it will import ccusage history. Neither of those still happens.

## [4.0.0] - 2026-12-06

### Fixed: `npm publish` ran the tests a second time
- CI already runs the suite. `prepublishOnly` ran it again, and that second run's hook benchmark exited 1. Publishing now builds only.

### Changed: requires Node 22 or newer
- Node 20 is end of life, and better-sqlite3 12.10 no longer publishes Node 20 binaries. Installing on Windows failed because Node 20 cannot use the Visual Studio that current Windows images ship. Node 22 installs from a prebuilt binary.

### Fixed: `kerf doctor` and the GitHub Action pointed at kerf 3
- A session over $50 suggested `kerf efficiency`, which 4.0 removed. It now suggests `kerf status <session-id>`.
- With a session that saved no transcript and a shell started inside Claude Code, the Transcripts "Fix:" line gave the same advice twice. It now gives the nested-shell fix once.
- The GitHub Action `.github/actions/kerf-cost` defaults `kerf-version` to 4.0.0. A workflow that omits the input no longer installs 3.3.1.

### Fixed: MCP `kerf_budget_status` wrote to the database
- It opened its own read-write connection (running migrations, and with a project path writing `usage_snapshots`) although the MCP server is documented as read-only. It now reads budgets through the server's read-only connection and spend from the spend index, so it shows the same figures as `kerf guard status`.
- The test suite runs with a throwaway home folder, so no test can reach the real `~/.kerf` or `~/.claude`; one test had migrated the developer's real database. CLI tests also resolve symlinked temp folders (macOS `/var` → `/private/var`) the way Claude Code does.

### Added: live OpenTelemetry receiver (`kerf monitor --otel`)
- Off by default. Listens on 127.0.0.1 only (default port 4318), accepts OTLP/HTTP JSON at `/v1/logs` (protobuf gets a 415 naming the setting to change), and keeps only an allow-list of fields from Claude Code's `api_request` events. E-mail, account and organization ids, host paths, prompt ids and any other attribute are dropped before storing; a test proves none reaches the file or the database.
- Events go to `~/.kerf/otel-requests.jsonl` and, on the next sync, into history as `native` rows, only for sessions with no transcript (they replace the status line's single native figure; a transcript replaces both), so nothing is counted twice. Retried exports are stored once (by request id).
- Settings for Claude Code follow the monitoring docs: `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_LOGS_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://127.0.0.1:4318/v1/logs`.

### Added: AI cost on cloud CI (`kerf guard` job summary)
- On GitHub Actions (`GITHUB_STEP_SUMMARY` set), each `kerf guard` run appends a table to the job summary: program name only (never arguments), branch, limit, spend and result.
- Finished runs are recorded in `~/.kerf/guard-runs.jsonl` with spend per transcript file. `kerf ci report` and `kerf ci gate` include them for the branch, skipping transcripts already in the database for that branch, so cloud runners no longer report $0 for agent work done there and nothing is counted twice.

### Added: cost per sub-agent
- `kerf report --by agent`: the main session versus each sub-agent type, with the number of sub-agent runs. `kerf status <id>` adds a "Sub-agents: $X of $Y (N%) in K runs" line and a table per type; `--json` includes `subagents`.
- The type comes from the `agentType` field of Claude Code's sub-agent metadata (`agent-*.meta.json`). It is not documented, so kerf reads only that field, cleans it, and labels runs `unknown type` when it is missing or unusable. Native-only sessions cannot be split and show as `(native, not split)`.

### Fixed: sub-agent transcripts were imported as sessions of their own
- `kerf sync` used to import each `<session>/subagents/agent-*.jsonl` as a separate session in a made-up project called "subagents". It now attributes those messages to the parent session and the real project, with `agent_id` and `agent_type` (migration 6).
- Migration 6 fixes rows imported the old way in place, from the recorded file path alone, so it works even after Claude Code has deleted the transcripts: parent session, the parent's recorded project, agent id, and the type from the metadata if it still exists (else `unknown type`). Costs are not changed, so every total stays the same. Session and daily summaries are recomputed. Before changing rows, kerf copies the database to `~/.kerf/kerf.db.pre-v6-<time>.bak`.

### Added: repo rules (`.kerf.json`)
- A repository can carry team limits (`sessionUsd`, `dailyUsd`, per-branch caps with an optional `daily`/`weekly`/`monthly` period) and model rules (`warn` or `block` a model pattern on a branch pattern) in a versioned `.kerf.json`. They only ever make limits stricter: each limit is the lower of yours and the repository's, and no key removes or raises one.
- Data only: numbers, a version and patterns of `A-Z a-z 0-9 . _ / - *` (`*` matches `/` too); no free text, URLs or commands. Unknown keys, invalid rules, newer versions and invalid JSON produce a `kerf doctor` "Repo rules" warning and never loosen anything.
- Enforced by the PreToolUse hook (block, or warn once per session), `kerf ci gate` (`--max` optional when a branch rule matches) and the status line; every block and warning names `.kerf.json`. `kerf guard status` and `kerf status` show the file, model rules in effect, and an active `kerf guard allow`, which lifts repo limits and model blocks for 30 minutes.
- `kerf guard limits --ignore-repo-rules` / `--use-repo-rules`: ignore a repository's rules on your machine only; shown wherever limits are shown.
- The spend index records spend per branch (index version 2; existing indexes are rebuilt once). Benchmark with repo rules on: kerf overhead 46-57 ms.

### Changed: agents cannot lift their own limits through kerf
- The text Claude reads when a limit or a runaway check blocks it no longer contains the commands that lift it (`kerf guard allow`, `kerf guard limits …`); those are only in the message shown to the user.
- The PreToolUse hook denies tool calls that run kerf commands which lift or loosen limits (`guard allow`, `guard limits` with a changing flag, `init --remove`/`--plugin`, `--ignore-repo-rules`, old `budget set|remove`), telling Claude that only the user can do that in their own terminal. This stops the obvious route only; an agent could still edit config files directly (documented).

### Breaking changes
kerf 4.0 keeps the commands that help you stay within a budget or explain a bill. Removed commands still exist as stubs: they print one line naming the replacement and exit 1.

| Old command | Replacement |
|---|---|
| `kerf roi` | `kerf report --by branch` |
| `kerf estimate` | `kerf report` |
| `kerf efficiency` | `kerf report --by model` |
| `kerf cache` | `kerf report` (shows the cache hit rate) |
| `kerf forecast` | `kerf status` (shows the projection) |
| `kerf audit` | `kerf doctor` |
| `kerf watch` | `kerf status`, or the status line (`kerf init`) |
| `kerf dashboard` | `kerf report` |
| MCP tool `kerf_efficiency` | removed; `kerf_summary`, `kerf_forecast`, `kerf_budget_status` and `kerf_query` remain |
| `kerf budget set <usd> [-p period]` | `kerf guard limits --project <usd> --period <period>` (alias kept) |
| `kerf budget show` | `kerf guard status` (alias kept; `--json` output unchanged) |
| `kerf budget list` | `kerf guard list` (alias kept) |
| `kerf budget remove` | `kerf guard limits --clear project` (alias kept) |
| `kerf budget check` | `kerf guard status --check` (alias kept: same exit codes 0/2, silent with no limit) |
| `kerf summary` | `kerf status` (alias kept); breakdowns and CSV move to `kerf report --by …` |
| `kerf sessions [id]` | `kerf status --sessions` / `kerf status <id>` (alias kept) |
| `kerf` with no command (was `watch`) | `kerf status` |
| `kerf report --sessions` | `kerf status --sessions` |
| `kerf report` anomaly and hourly sections | removed; `kerf report --by day` for spend over time, `kerf monitor` for anomaly alerts |

- The main help shows six commands: `init`, `guard`, `status`, `report`, `ci`, `doctor`. Merged names (`budget`, `summary`, `sessions`) are hidden aliases that print a one-line notice on stderr, so `--json` output stays clean.
- **kerf 3 hooks keep working.** kerf 3's PreToolUse hook ran `kerf budget check` on every tool call and its Stop hook parsed `kerf budget show --json`. Both keep their exit codes and JSON; `budget check` stays silent when no limit is set, never starts the price download, and prints its notice ("run `kerf init` to replace them") at most once a day.
- `kerf init` now also sets up the status line (it keeps a status line that isn't kerf's unless you pass `--replace-statusline`; `--no-statusline` skips it) and takes limits: `--session <usd>`, `--daily <usd>`, `--project <usd> --period <period>`. Setting a limit also installs the PreToolUse hook that enforces it.
- New `kerf status`: spend for the period, every limit with its source label, recent sessions (native-only ones marked), and the run-rate projection; `--sessions` lists sessions, `kerf status <id>` shows one. It reads new session logs first.
- `kerf report` is rebuilt on kerf's database: `--by project|branch|model|day`, `--period` (default now `week`), `--project`, `--tool`, `--json`, `--csv`. Like `kerf status`, it reads new session logs first, and both use the same query, so their totals always match for the same period and project. It shows the cache hit rate and labels rows that include `native` figures.
- `npm run test:bench` now interleaves bare-Node and kerf runs over 15 rounds (after 2 warm-up rounds) and compares medians of the per-round differences, so machine load can no longer produce negative or failing results. The limit stays at 100 ms of kerf overhead on top of Node start-up.
- Plugin install instructions checked against the Claude Code plugin docs: the one-step `/plugin install kerf --marketplace dhanushkumarsivaji/kerf-cli` (Claude Code 2.1.275+), the shell form (2.1.292+) and the two-step form for any version.
- The README is now short: a 5-line quick start, the six commands and links. The full reference moved to `docs/` (`commands.md`, `limits.md`, `pricing.md`, `ci.md`, `plugin-and-mcp.md`, `import.md`, `privacy.md`, `how-it-works.md`, `comparison.md`); release steps moved to CONTRIBUTING.md.
- Advanced commands (`query`, `mcp`, `pricing`, `import`, `sync`, `statusline`, `hook`, `monitor`) no longer appear on the main help screen. They work as before; `kerf help <command>` documents each.
- Runtime dependencies `glob`, `ink`, `react` and `chokidar` are gone: 6 direct dependencies instead of 10, 147 installed packages (28.2 MB) instead of 196 (37.4 MB). The npm package is 437 kB unpacked instead of 1.5 MB (the dashboard screenshot is gone too).
- The `context` section of `~/.kerf/config.json` (context-window estimates for `audit` and `watch`) is no longer read.
- The web dashboard is gone, including its page that loaded React from a public CDN.

### Added: sessions that save no transcript
- **Cause, measured on Claude Code 2.x:** an interactive `claude` that inherits `CLAUDE_CODE_CHILD_SESSION=1` saves no transcript. That happens when it is started from inside another Claude Code session: a terminal, editor or script opened from one. Removing only that variable, or setting `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1`, brings the transcript back ([env-vars](https://code.claude.com/docs/en/env-vars)).
- **Detection:** kerf checks whether the transcript file exists, not the environment, because every process a session starts sees that variable. A session counts as having no transcript when `transcript_path` is still missing 30 s after kerf first saw it (the docs say the file may lag) and, in the status line, Claude Code's cost is above $0.
  - The status line shows `· no transcript`.
  - The PreToolUse hook tells the user once per session, with the likely cause and the fix.
  - Sessions are recorded in `~/.kerf/no-transcript.json`.
- **New `kerf doctor` "Transcripts" check:**
  - sessions with no transcript from the last 7 days, with their native cost;
  - warnings when this shell has `CLAUDE_CODE_SKIP_PROMPT_HISTORY=1`, or `CLAUDE_CODE_CHILD_SESSION=1` without the force variable;
  - where transcripts are read from, including `CLAUDE_CONFIG_DIR` and `CLAUDE_CODE_PROJECT_DIR_NAME`.
- **`CLAUDE_CONFIG_DIR` is honoured** for transcripts, settings and CLAUDE.md. Before, kerf always read `~/.claude`.
- **`kerf guard` inside a Claude Code session** sets `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1` for its command and prints one line. Side effect, documented: that session appears in `claude --resume`.
- **Native-only sessions are counted** by Claude Code's own figure, only while no transcript exists; a transcript replaces it, so no session is counted twice.
  - Project budgets and the daily cap include them, labelled `price table + native`.
  - `kerf sync` keeps one `native:<session>` history row per session (migration 5 adds `cost_source`) and deletes it once the transcript exists.
  - `kerf sessions`, `kerf summary` and `kerf report` label them `native`.
  - Native figures without a transcript are kept 45 days instead of 7.

### Added: price cross-check
- The status line compares Claude Code's own session cost with kerf's price-table cost for the same session, counting sub-agents on both sides. It does this once the session has cost at least $0.50 (`pricing.crossCheckMinUsd`). A gap over 5% (`pricing.crossCheckPercent`) adds `⚠` to the status line, and the next normal command warns, naming the model and both figures, once per model per week. The warning says plainly that both figures are estimates, not a bill. The check is skipped while the session's transcript does not exist yet.
- New `kerf doctor` "Price cross-check" check: the last comparison, plus mismatches from the past week.
- A command that waits more than about a second for the price download at exit now prints one line saying so.

### Added: Claude Code's own cost for live limits
- `kerf statusline` saves Claude Code's own session cost (`cost.total_cost_usd` from the status line input) to `~/.kerf/native/<session>.json`, because hooks do not receive it. Unchanged figures are not rewritten; files older than 7 days are pruned by normal commands.
- The session limit uses the larger of that "native" figure and kerf's price-table figure, so it can only trigger earlier. Every live figure is labelled with its source: `native` or `price table`. Examples: `kerf $3.20 / $5.00 session (64%) · native` in the status line, and `$5.40 of $5.00 session limit (108%, native)` in block messages, `kerf guard status` and `kerf budget check`. JSON output has `source`, plus `nativeUsd` and `tableUsd` for the session limit.
- When there is no native figure, kerf falls back to the price table. That covers `claude -p` runs (the status line does not run there), another status line, Codex CLI, and project and daily limits.
- Measured on Claude Code 2.x:
  - the status line does not run in `-p` mode, although project hooks do;
  - `total_cost_usd` includes sub-agents and auxiliary requests such as session-title generation;
  - with the same requests, it matches kerf's price table to the last digit.

### Added: automatic price refresh
- Normal commands refresh prices from LiteLLM's public price list at most once a day, while the command runs, into `~/.kerf/pricing-cache.json`. Only prices that differ from the bundle are stored. The refresh never runs from the hook, status line, MCP server or `kerf pricing`. It sends the ETag, so an unchanged file is not downloaded again.
- A model without a price triggers an earlier refresh (at most once an hour, once per model). The hook and the status line note such models in `~/.kerf/unknown-models.json` instead of downloading. After new prices arrive, messages stored at $0 are re-costed.
- Downloads are checked: the file must be a valid JSON object of at most 20 MB, price at least 80% of known models, and contain valid rates. A rate that moves by more than 5x keeps its old value, with a warning naming the model. If a download fails, the previous prices are kept.
- On by default, with a one-time notice of what is downloaded and from where. Turn it off with `KERF_PRICING_AUTO_REFRESH=0` or `{"pricing": {"autoRefresh": false}}` in config.json. It is also off when `CI=true`.
- Prices now come from three layers: bundled < downloaded < `~/.kerf/pricing.json`. A download older than the bundled prices only adds models. `kerf pricing list` shows each model's source (override, downloaded, bundled).
- A short command waits for a refresh in progress (up to the 10 s download timeout) instead of exiting part-way through. Commands now end through one exit path (`exitCli`, in `src/cli/exit.ts`) instead of 20 separate `process.exit()` calls. The attempt is recorded when it finishes, so an interrupted download (Ctrl+C) is retried on the next command. A timeout or failure counts as an attempt.
- Cache, state and pending files are written atomically: the data goes to a temp file, which is then renamed over the target (retried briefly on Windows). The temp file is removed on failure.
- New `kerf doctor` "Prices" check: bundled price date, last download, whether auto-refresh is on (and why not), last result, and prices kept because of a 5x change. `kerf pricing list` shows the downloaded layer.
- Weekly workflow `.github/workflows/refresh-prices.yml` and `npm run pricing:bundle`: update the bundled `prices.json` (known models only; only the changed numbers are edited, so the formatting is kept) and open or update a pull request. The PR lists the changes, the >5x changes that were skipped, and models not in the bundle. It needs the repository setting "Allow GitHub Actions to create and approve pull requests". PRs opened with `GITHUB_TOKEN` do not trigger CI, so the job runs lint, tests and build itself.

### Changed — accurate model prices (Task 1)
- Prices moved out of code into `src/pricing/prices.json`, checked against the official Anthropic, OpenAI and Google pricing pages on 2026-12-02. Adds every current Claude model (Opus/Sonnet/Haiku 4.x–5.5, Fable, Mythos), GPT-5.x, GPT-6.x and current Gemini models, with Haiku 5.5 / OpenAI / Gemini Pro long-context tiers, Anthropic 1-hour and OpenAI 12-hour cache-write rates, and Gemini's scheduled 2027-01-01 price change.
- **Unknown models are no longer priced as Sonnet 4.** They count as $0, print a warning naming the model, and appear in `kerf doctor`.
- **No prefix matching.** `gpt-5.4` used to be priced as `gpt-5`, and `claude-opus-4-5` could match `claude-opus-4`. Only exact ids and known snapshot/provider wrappers now match.
- The `opus`, `sonnet` and `haiku` aliases now mean Opus 5.5, Sonnet 5.5 and Haiku 5.5. `kerf estimate` and `kerf efficiency` numbers change accordingly.
- Removed prices for models no longer on the official pages (`gpt-5-codex`, `o4-mini`, `gemini-2.5-pro`, `gemini-2.5-flash`, and the non-existent `claude-haiku-4-20250514`).
- `tokenCounter` now calls count_tokens with `claude-sonnet-5-5` (Sonnet 4 is retired).

### Added
- `kerf pricing list|update|unknown|reprice`. `update` refreshes from LiteLLM's MIT-licensed public price list into `~/.kerf/pricing.json` (known models only unless `--all`; `--dry-run` to preview).
- `kerf doctor` check: "All models priced".

### Security and honesty clean-up (Task 7)
- **`kerf query` and the MCP server open the database read-only** and run only statements SQLite marks as returning rows (`stmt.reader`). The old keyword blocklist let `VACUUM INTO '…'` through and rejected a SELECT containing "update" in a string. The MCP server now syncs with a short-lived write connection, then serves read-only.
- `kerf estimate`, `kerf roi`, `kerf audit --fix` and cross-tool tips are marked experimental. `audit --fix` shows the change and asks before writing (`--yes` to skip).
- Context-window numbers are labelled as estimates and configurable in `config.json` (`context`).
- README comparison with ccusage rewritten from ccusage's current docs; package description aligned with the README.
- CLAUDE.md corrected: money uses JS numbers, not string precision; no structured logger.
- New AGENTS.md, CONTRIBUTING.md, SECURITY.md.
- GitHub Action: `kerf-cli` pinned (input `kerf-version`, default 3.3.1) instead of `@latest`; inputs passed through `env:` instead of inline `${{ }}`.

### Added: live budget in the status line (Task 6)
- `kerf statusline` prints e.g. `kerf $3.20 / $5.00 session (64%)` for Claude Code's status line, on the same fast path as the hooks. `kerf statusline --install` sets it up.
- `npm run test:bench` runs the hook and status line latency benchmark alone (strict < 100 ms over Node start-up); CI runs it on all three OSes.

### Added: Claude Code plugin (Task 5)
- `plugin/` + `.claude-plugin/marketplace.json`: PreToolUse/Stop hooks, the kerf MCP server, and a `/kerf:cost` skill. Passes `claude plugin validate`. Not submitted to any public marketplace.
- `kerf init --plugin`; every `kerf init` writes `~/.kerf/install.json` so the plugin can find kerf-cli. `kerf doctor` warns when plugin and settings.json hooks would both run.

### Added: soft landing and runaway detection (Task 4, off by default)
- `kerf guard limits --soft-landing on`: at the warning level and at 95% of a limit, the PreToolUse hook adds `additionalContext` asking Claude to wrap up and suggest a cheaper model.
- `kerf guard limits --runaway warn|block`: flags sustained cost spikes, repeated identical tool calls and cache-hit collapse. `warn` tells Claude once per rule per session; `block` denies the call until `kerf guard allow`.

### Added: spend limits per run, per session and per day (Task 3)
- `kerf guard --max <usd> -- <command>` runs a (headless) agent and stops it at the limit. It passes `--max-budget-usd` to `claude -p`. Exit codes: the command's own code under the limit, `3` at the limit, `125` if it cannot start.
- `kerf guard limits --session <usd> --daily <usd> --warn <pct>`: per-session limit (sub-agents included) and a daily cap across all projects, enforced by the PreToolUse hook.
- `kerf guard allow [--minutes] [--session]`: temporary override; never lifts a run limit.
- `kerf guard status`. Block messages say what was spent, the limit, and how to raise it or override.

### Changed: fast, cross-platform hooks (Task 2)
- **Hooks are one Node entry point** (`dist/hook.js <event>`, also `kerf hook <event>`). The bash scripts that needed `python3`, `grep`, `sed` and `bc` are gone, along with their duplicate embedded copies. Hooks now work on Windows.
- **No more `npx kerf-cli@latest` fallback.** A missing install fails open. `kerf init` refuses to install hooks from the npx cache.
- **Budget check is much faster**: it reads only new transcript lines (`~/.kerf/spend-index.json`) and caches budgets, instead of re-parsing every JSONL file on each tool call. The hook adds about 50 ms over Node start-up.
- **Hook output follows the Claude Code hooks docs.** PreToolUse returns `permissionDecision: "deny"` with a reason for Claude; Stop shows warnings with `systemMessage`. The old Stop output `{"reason": …}` was not documented as shown to anyone.
- `kerf init` is idempotent and upgrades old hooks; new `kerf init --remove`.
- `kerf budget check` exits 2 at the limit, not only above it, and checks every limit.
- Fixed: project budgets never matched on Windows, or for paths containing `.` or `_`, because transcript directory names were encoded wrongly.
- `kerf doctor` flags old bash hooks and missing hook scripts.
- CI runs on Ubuntu, macOS and Windows.

## [3.3.1] - 2026-06-02

### Fixed
- **`forecast` showed $0 (timezone mismatch):** `dayjs()` returned local date while
  SQLite `date(timestamp)` is UTC, so `daily_summaries` range queries missed
  today's rows when the local clock was behind UTC. Fixed by using `dayjs.utc()`
  so the period start/end always matches the UTC dates stored in the DB.
- **`sessions <partial-id>` returned "not found":** the list shows 8-char ID
  prefixes but the detail view required an exact match. Now accepts both full UUIDs
  and any prefix via `session_id LIKE ? || '%'`.
- **`import --external --dry-run` crashed with raw ENOENT on a missing file:**
  the dry-run path bypassed the existence check that the live path had. Both paths
  now consistently show "No importable sessions found" (exit 0) when the file is
  absent. A file that exists but is unparseable still exits 1 with the parse error.

## [3.3.0] - 2026-06-02

### Added — CI/CD cost gates + ROI (Phase E2)
- **Branch cost attribution:** the ingest now records each message's git branch
  (`git_branch` column) — extracted from Claude Code's `gitBranch` and Codex's
  `session_meta.git.branch`. "HEAD"/detached is treated as no branch. (Populated
  for sessions recorded going forward.)
- **`kerf ci report`** — AI cost attributable to the current branch as Markdown
  (PR-comment / `$GITHUB_STEP_SUMMARY` ready) or JSON. Branch auto-detected from
  CI env (`GITHUB_HEAD_REF`/`GITHUB_REF_NAME`/…) then local git.
- **`kerf ci gate --max <usd>`** — exits `1` when the branch's cost exceeds the
  threshold (`0` within, `2` bad args), to fail a CI check.
- **GitHub composite action** at `.github/actions/kerf-cost` for PR cost summaries
  and gating.
- **`kerf roi`** (exploratory) — spend vs delivery (commits/merges) for the repo.

### Notes
- kerf stays local-first: `kerf ci` reads the local `~/.kerf/kerf.db`, so it's
  meaningful where the usage data lives (your machine / a runner that has it).
  A stock cloud runner with no local data reports $0.00.

## [3.2.0] - 2026-06-02

### Added — kerf MCP server (Phase E1)
- **`kerf mcp`** starts a Model Context Protocol server over stdio so you can ask
  your assistant about your spend from inside Claude Code, Cursor, or any MCP
  client — "how much did I spend on this project this week?" — without leaving the
  editor. Register with `claude mcp add kerf -- kerf mcp`.
- Tools exposed (all read-only): `kerf_summary`, `kerf_query`, `kerf_efficiency`,
  `kerf_forecast`, `kerf_budget_status`.
- **Safety:** `kerf_query` reuses the *exact same* read-only SQL guard as the
  `kerf query` CLI (extracted to `src/core/sqlGuard.ts` so there's one definition).
  Writes (`INSERT/UPDATE/DELETE/DROP/ALTER/…`) are rejected; the server binds to
  stdio only and never opens a network port or modifies the database.

## [3.1.1] - 2026-06-02

### Fixed
- **Install failures on Node 24/25/26 (esp. Windows):** bumped `better-sqlite3`
  `11.9.1 → 12.10.0`, which ships prebuilt binaries for current Node versions
  (its engines now list `20.x || 22.x || 23.x || 24.x || 25.x || 26.x`). Previously,
  newer Node had no prebuilt binary, so npm fell back to compiling from source and
  failed on machines without a C/C++ toolchain (e.g. Visual Studio Build Tools).
  No API or behavior change — purely a dependency upgrade.

### Note
- If a prebuilt binary still isn't available for your exact platform/Node combo,
  use a Node LTS release (20 or 22), which always has one.

## [3.1.0] - 2026-05-31

### Added — Cross-tool views, OpenTelemetry & external import
- **Cross-tool spend view:** `kerf summary --by-tool` breaks total spend down by
  agent (Claude Code vs Codex vs …) with shares and session counts.
- **`--tool <id>` filter** on `summary`, `sessions`, `efficiency`, and `cache`;
  `sessions` gains a **Tool** column; `query` exposes the `tool` column + a by-tool example.
- **OpenTelemetry ingestion (log-file mode):** register GenAI telemetry logs in
  `~/.kerf/otel-sources.json`; kerf maps `gen_ai.usage.*` / `gen_ai.request.model`
  to its schema. Tool-agnostic (works for Gemini/Antigravity, OpenCode, Qwen, …);
  tolerates OTLP/JSON batches and newline-delimited records.
- **External import for tools without logs (Cursor, Copilot, …):**
  `kerf import --external [path]` ingests `~/.kerf/external-additions.json`
  (also auto-picked-up by `kerf sync`). Documented schema for community exporters.
- Gemini pricing added (`gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-3.5-flash`).
- `kerf doctor` now reports every detected tool.

### Fixed
- **CI was broken:** `package-lock.json` was stuck at `0.1.0` while `package.json`
  had advanced, so `npm ci` failed in GitHub Actions. The lockfile is now in sync.
- Removed the npm publish workflow (`.github/workflows/publish.yml`) — releases are
  no longer auto-published to npm.

## [3.0.0] - 2026-05-31

### Added — Multi-tool support: Codex CLI 🎉
- **kerf now tracks Codex CLI usage alongside Claude Code.** It auto-discovers
  Codex rollout files at `~/.codex/sessions/**/rollout-*.jsonl` (honoring
  `CODEX_HOME`, including comma-separated roots) and ingests them into the same
  analytics database, tagged `tool='codex'`.
- `CodexAdapter` parses Codex's real rollout schema (verified against
  `cli_version` 0.117.x): per-call usage from `token_count` events'
  `last_token_usage`, model from `turn_context`, project path from
  `session_meta` cwd. Codex's prompt-inclusive `input_tokens` is split into
  uncached input + `cache_read`, and verbatim-duplicate `token_count` events are
  de-duplicated so per-message totals match Codex's own reported session total.
- OpenAI/Codex pricing added (`gpt-5`, `gpt-5-codex`, `gpt-5-mini`, `o4-mini`;
  `gpt-5.x` resolves via prefix). **Verify current rates before each release.**
- `kerf sync --tool <id>` syncs a single tool; sync output now reports per-tool counts.

### Known limitations
- Codex `service_tier` (priority/fast) pricing multipliers are not yet applied —
  standard pricing is used. Planned for a later release.

## [2.5.0] - 2026-05-31

### Changed — Pluggable adapter architecture (foundation for multi-tool support)
- Introduced an `IngestAdapter` interface (`src/adapters/`) that wraps each tool's
  session discovery + parsing behind a common contract. The existing Claude Code
  logic now lives in `ClaudeCodeAdapter`; `IngestService` is fully adapter-driven.
- Added an adapter registry (`getAdapters`, `getAllAdapterIds`, `getAdapterById`).
- `kerf sync` now reports results per tool and accepts `--tool <id>` to sync one tool.

### Database
- Migration v4 adds a `tool` column to `messages` and `sessions_meta` (default
  `'claude-code'`, so existing rows backfill automatically — **no re-sync required**),
  a `tool_breakdown` column to `daily_summaries`, and supporting indexes.

### Notes
- No user-facing behavior change for existing Claude Code users. This is the
  foundation that lets later versions ingest other AI coding agents.

## [2.3.0] - 2026-05-31

### Added — Intelligence & Alerts (Phase D)
- **Real-time anomaly alerts** — `kerf monitor` is a headless background watcher
  that tails active sessions and fires the instant a cost anomaly appears
  (e.g. a runaway agent loop). Channels: terminal bell, desktop notification
  (osascript/notify-send/PowerShell), and an optional webhook (Slack/Discord/generic).
  Severity filtering and debounce included. Also `kerf watch --alerts` for the
  interactive dashboard.
- **Alert config persistence** — `~/.kerf/config.json` `alerts` section sets default
  channels, minimum severity, webhook URL, and debounce.
- **Cost forecasting** — `kerf forecast [--period week|month]` projects total spend
  from your run-rate and compares it against your typical spend over prior periods,
  with a confidence rating. A one-line projection is appended to
  `kerf summary --period week|month`.
- **Cross-tool / cross-model optimization** — `kerf efficiency --cross-tool` (default
  when more than one model has data) ranks model-downgrade, cache-optimization, and
  (on multi-tool installs) tool-consolidation recommendations by estimated monthly savings.

### Notes
- All new features stay local-first. The only outbound call is the opt-in alert
  webhook you explicitly configure, which sends only the anomaly description.

## [2.2.0] - 2026-04-07

### Added
- Real dashboard hero screenshot (`docs/assets/dashboard-hero.png`) — captured
  from the actual running dashboard with real data, not a mockup
- Honesty disclaimer on README hero image

### Fixed (cumulative across 2.1.x patches)
- **Parser dedup**: now MAX-merges duplicate message IDs per field instead of
  taking last value. Streaming JSONL emits partial usage updates per chunk; the
  old "last" merge was dropping input tokens entirely (2.1.3)
- **Cache hit rate formula**: now `cache_read / (input + cache_read + cache_creation)`
  in api.ts and cacheReporter.ts (was excluding cache_creation, returning ~100%) (2.1.3)
- **Cost chart paint order**: replaced `buildAreaPath` with `buildBandPath` so
  stacked bands render as distinct opus/sonnet/haiku layers (was: opus painted on
  top covering everything) (2.1.3)
- **Sticky hero clipping**: removed `position: sticky` + backdrop blur from hero
  that was hiding the killer features cards (2.1.3)
- **Hero "Tokens" metric**: now includes cache_creation tokens (2.1.3)
- **Period label inconsistency**: added "FOR TODAY/LAST 7 DAYS/LAST 30 DAYS/ALL TIME"
  indicator above metrics; removed period suffix from "Spent" label (2.1.3)
- **Y-axis ugly decimals**: added `niceTicks` helper rounding to clean integers
  ($0/$5/$10/$15/$20 instead of $4.1/$8.1) (2.1.3)
- **fmtDuration confusing multi-day**: capped at "1d+" for resumed sessions (2.1.3)
- **Cost chart x-axis gaps**: `fillCostTrendGaps` emits zero buckets for missing
  hours/days so the time axis is continuous (2.1.4)
- **Recharts blank dashboard**: replaced Recharts (which failed on transitive
  esm.sh deps) with inline SVG chart and donut (2.1.1)
- **Sessions table**: added pagination, sortable headers, formatted Date/Time
  columns, click-to-expand detail row (2.1.2)
- **`--version` reads from package.json**: was hardcoded (2.1.1)

## [2.1.0] - 2026-04-07

### Added — Polished Web Dashboard
- **`kerf dashboard`** is back, now SQLite-backed and Linear-grade
- Hero header with sticky position, 4 big metrics, live indicator, period picker
- Killer-features grid: Budget status, Model Efficiency savings, Cache hit rate
- Stacked area cost-over-time chart broken down by model (Opus/Sonnet/Haiku)
- Sortable session table with click-to-expand drill-down
- Welcome empty state with one-click sync
- Design system: Linear-inspired dark theme, 4px spacing grid, model color coding
- API endpoints: /api/report, /api/cost-trend, /api/sessions, /api/efficiency, /api/cache, /api/budget, /api/sync
- 5-second in-process query cache for fast polling
- Sub-100ms API response times via SQLite analytics layer
- Background ingest on dashboard startup

### Architecture
- Modular file structure: src/web/{server,routes/api,routes/static,ui/dashboardHtml}
- Single-file React SPA via importmap (no build step) — embedded as TS string

## [2.0.0] - 2026-04-07

The analytics rewrite. Kerf is now SQLite-backed: ingest your Claude Code sessions
once, query them forever.

### Added
- **SQLite analytics layer** — `messages`, `sessions_meta`, `ingest_state`, `daily_summaries` tables
- **`kerf sync`** — incremental ingest of all Claude Code session JSONLs into SQLite
- **`kerf summary`** — daily/weekly/monthly cost summaries with --by-project and --model breakdowns
- **`kerf sessions`** — list and inspect individual sessions with cost, models, duration
- **`kerf query "<sql>"`** — read-only SQL escape hatch over the analytics database
- **`kerf efficiency`** — model usage analyzer with concrete savings recommendations (Opus → Sonnet)
- **`kerf cache`** — cross-session cache hit rate analysis
- **`kerf doctor`** — diagnose Claude Code integration and kerf setup issues
- **`kerf budget check`** — exit-code-driven budget check for PreToolUse hook
- **`kerf init --enforce-budgets`** — installs PreToolUse hook that BLOCKS Claude Code over budget
- Real database migrations (schema versioning + idempotent upgrades)
- Tests for parser path encoding and migrations

### Changed
- BREAKING: `percentOfWindow` renamed to `percentOfTypicalWindow` and joined by `actualWindowSpentUsd` + `actualWindowPercentUsed`
- BREAKING: Web dashboard removed (deferred to v2.x team tier)
- BREAKING: Database schema now lives in `migrations.ts`, not `schema.ts`
- Estimator output now shows both typical-window % and actual rolling 5h spend

### Fixed
- `report --project` now correctly resolves Claude Code's encoded project paths
- Budget sync correctly uses Claude Code's path encoding (not naive substring match)
- Removed dead code: `src/integrations/rtkIntegration.ts`

### Upgrade notes
On first run after upgrade, kerf will run schema migrations automatically. Run `kerf sync`
once to populate the new analytics tables. No data migration is needed — kerf re-reads
your `~/.claude/projects/` JSONLs.

## [1.2.1] - 2026-04-05

### Fixed
- Anomaly detector false positives reduced by filtering non-substantive messages

## [1.2.0] - 2026-04-05

### Added — Cache Intelligence & Anomaly Detection
- Real-time cache health monitor — detects broken prompt cache (10-20x cost inflation) LIVE
  - Status: HEALTHY / DEGRADED / BROKEN with hit rate percentage
  - Estimated waste calculation ($ spent due to poor cache performance)
  - Alert + recommendation when cache drops below thresholds
- Per-turn cache ratio in watch dashboard (`cache:87%` next to each message)
- Anomaly detection engine — 5 anomaly types:
  - Cost spike (>3x session average)
  - Cache ratio drop (sudden invalidation)
  - Input explosion (unexpected context growth)
  - Thinking token bloat (>30K output tokens)
  - Session resume bloat (first turn >50K output)
- RTK integration — detects RTK, shows install tip in `kerf init`
- Cache health card in web dashboard API
- Anomaly alerts in web dashboard API and report output
- 19 new tests (92 total)

### Changed
- Watch dashboard shows cache health between ContextBar and Recent Messages
- Recent Messages shows per-turn cache hit ratio
- Report includes cache health summary and anomaly list
- Web dashboard API returns cacheHealth and anomalies in JSON

## [1.0.1] - 2026-04-05

### Fixed
- Remove CORS wildcard from dashboard API (prevents local data exfiltration)
- Validate JSON in notification hook before log embedding
- Sanitize error responses in dashboard server

## [1.0.0] - 2026-04-05

### Added
- Smart estimator with multi-signal complexity scoring (keywords + file size + file count + description length)
- Tool call overhead modeling in cost estimates (1-5 tool calls/turn based on complexity)
- Optional Anthropic count_tokens API integration (`--precise` flag)
- `kerf audit --fix` auto-reorders CLAUDE.md sections for optimal attention curve
- `kerf import` command for syncing all historical session data into budget database
- `kerf dashboard` — React web dashboard with charts (Recharts) on localhost:3847
  - Cost over time area chart
  - Session breakdown table
  - Ghost token visualization
  - Period selector (today/week/month)
  - Auto-refresh every 10 seconds
  - CSV export
- Complexity signals breakdown in estimate output
- `findClaudeMdPath` utility for consistent CLAUDE.md resolution
- Launch content for HN, Reddit, DEV, Twitter

### Changed
- Estimator uses continuous scoring (0-1) instead of 3 fixed tiers
- Keywords weight adjusts when no files specified (60% keywords vs 35% with files)
- Output tokens per turn scales with file size

### Fixed
- All P0/P1/P2 fixes from v0.2.x applied

## [0.2.2] - 2026-04-04

### Fixed
- Smarter task complexity detection with expanded keywords and word-count heuristic

## [0.2.1] - 2026-04-04

### Fixed
- 10 bugs from code review: init hooks, percentOfWindow, budget sync, estimator pricing, dead code, session grouping, streaming parser, linter git root, DRY MCP
- Added 32 new tests (66 total)

## [0.2.0] - 2026-04-04

### Added
- `kerf` binary alias — both `kerf` and `kerf-cli` now work as command names
- Repository metadata (homepage, bugs, repository fields in package.json)
- CI badge in README
- `test:coverage` script
- Separate CHANGELOG.md following Keep a Changelog format
- ARCHITECTURE.md with project structure, design decisions, and data flow
- LAUNCH-POST.md for social media launch content

### Changed
- README rewritten with `kerf` as primary command name for brevity
- All command examples use short `kerf` form

## [0.1.5] - 2026-04-04

### Fixed
- Version injection via tsup `define` instead of runtime `createRequire` — fixes `Cannot find module '../../package.json'` when running from npm

## [0.1.4] - 2026-04-04

### Fixed
- `--version` now reads dynamically from package.json
- `--compare` shows proper side-by-side table for all 3 models (was only rendering first)
- `watch` gracefully exits in non-TTY environments with helpful message
- `useInput` disabled in non-TTY to prevent raw mode crash

## [0.1.3] - 2026-04-04

### Fixed
- CLAUDE.md detection now searches git root and `~/.claude/` (not just cwd)
- `--claude-md-only` shows per-section breakdown with attention zones and suggested reorder
- `--mcp-only` properly filters to MCP-only output and recommendations
- Hourly report dates no longer show "Invalid Date"

## [0.1.1] - 2026-04-04

### Fixed
- ContextBar crash when token usage exceeds 100% of context window (negative `String.repeat`)

## [0.1.0] - 2026-04-04

### Added
- `kerf-cli watch` — Real-time cost dashboard with Ink (React for CLI)
- `kerf-cli estimate <task>` — Pre-flight cost estimation with complexity detection
- `kerf-cli budget set/show/list/remove` — Per-project budget management with SQLite
- `kerf-cli audit` — Ghost token audit with CLAUDE.md attention curve analysis
- `kerf-cli report` — Historical cost reports with hourly charts, CSV/JSON export
- `kerf-cli init` — Setup hooks, database, and detect compatible tools
- JSONL session log parser with message deduplication
- Per-model pricing engine (Sonnet 4, Opus 4, Haiku 4)
- Token counting heuristic (characters / 3.5)
- Context overhead calculator (ghost tokens)
- MCP server token cost analyzer
- Claude Code hook templates (notification + budget enforcement)
- 34 vitest tests with fixture data
- CI/CD with GitHub Actions (test on Node 20/22, publish on release)

[0.2.0]: https://github.com/dhanushkumarsivaji/kerf-cli/compare/v0.1.5...v0.2.0
[0.1.5]: https://github.com/dhanushkumarsivaji/kerf-cli/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/dhanushkumarsivaji/kerf-cli/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/dhanushkumarsivaji/kerf-cli/compare/v0.1.1...v0.1.3
[0.1.1]: https://github.com/dhanushkumarsivaji/kerf-cli/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/dhanushkumarsivaji/kerf-cli/releases/tag/v0.1.0
