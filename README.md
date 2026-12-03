# kerf-cli

**Spend guardrail for AI coding agents: accurate costs, hard limits and live warnings for Claude Code, Codex CLI and more.**

[![npm version](https://img.shields.io/npm/v/kerf-cli)](https://www.npmjs.com/package/kerf-cli)
[![CI](https://github.com/dhanushkumarsivaji/kerf-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/dhanushkumarsivaji/kerf-cli/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node 20+](https://img.shields.io/badge/node-20%2B-green.svg)]()

![kerf dashboard](docs/assets/dashboard.png)

> Real screenshot from a live machine — `$178.04 spent in the last 7 days, 25 sessions, 98% cache hit rate, 37% of weekly budget used, $141/mo potential savings`.

---

## What is kerf?

If you use **Claude Code**, **Codex CLI**, or other AI coding agents, you're spending real money on every token. kerf is a free, local CLI tool that:

- **Tracks** every AI coding session automatically — no setup beyond a one-time `kerf init`
- **Shows** how much you've spent, by model, by project, by tool, by day
- **Alerts** you the instant a session starts running away (runaway loops, cache drops)
- **Helps you spend less** — finds where you're over-using expensive models and how much you'd save by switching
- **Enforces budgets** — can physically stop Claude Code when you go over a limit

Everything happens **100% on your machine**. No cloud account. No API key required. No data leaves your laptop.

> *kerf (n.) — the width of material removed by a cutting tool. Every token operation has a kerf.*

---

## Who is this for?

- **Developers using Claude Code or Codex CLI** who want to understand and control what they're spending
- **Teams** who want to set budgets and get alerts when someone goes over
- **Anyone** who has ever been surprised by an AI billing statement

You don't need to know SQL. You don't need to understand how tokens work. The defaults just work.

---

## Supported tools

| Tool | Status | Where kerf reads data from |
|------|--------|---------------------------|
| **Claude Code** | ✅ Full support | `~/.claude/projects/**/*.jsonl` |
| **Codex CLI** (incl. Codex Desktop) | ✅ Full support | `~/.codex/sessions/**/rollout-*.jsonl` |
| **Cursor, Copilot, others** | ✅ Via manual export | `~/.kerf/external-additions.json` |
| **Gemini CLI, OpenCode, Qwen** | ✅ Via OpenTelemetry | `~/.kerf/otel-sources.json` |

kerf auto-detects which tools are installed on your machine and ingests them all with a single `kerf sync`.

---

## Install

You need **Node.js 20 or newer**. Check with `node --version`. If you don't have it, download from [nodejs.org](https://nodejs.org) — pick any **LTS** version.

**Install globally (recommended — use `kerf` anywhere):**

```bash
npm install -g kerf-cli
```

**Or run without installing** (fine for reports; hooks need the global install, because the npx cache can be cleared at any time):

```bash
npx kerf-cli@latest <command>
```

After a global install, both `kerf` and `kerf-cli` work as command names:

```bash
kerf summary     # shorter
kerf-cli summary # same thing
```

> **Windows users:** if you see a native-module error about "Visual Studio", you're on a very new Node version without a prebuilt binary. Fix: `nvm use 22` (or install Node 22 LTS from nodejs.org) and reinstall.

---

## Claude Code plugin

kerf also ships as a Claude Code plugin: limit enforcement (PreToolUse), cost warnings (Stop), the kerf MCP server, and a `/kerf:cost` skill, with no edits to your settings.json.

```bash
npm install -g kerf-cli        # the plugin runs this install
kerf init --plugin             # database + tells the plugin where kerf is
claude plugin marketplace add dhanushkumarsivaji/kerf-cli
claude plugin install kerf@kerf-cli
```

Or, inside Claude Code 2.1.275 or later: `/plugin install kerf --marketplace dhanushkumarsivaji/kerf-cli`.

The plugin enforces whatever limits you set with `kerf budget set` and `kerf guard limits`; with none set it does nothing. If kerf-cli is missing, it lets every tool call through and says how to fix it. Use either the plugin or `kerf init` hooks, not both (`kerf init --plugin` removes the settings.json hooks; `kerf doctor` warns about duplicates).

## Quick start (5 minutes)

```bash
# Step 1 — one-time setup (creates the database, installs usage hooks)
kerf init

# Step 2 — import your sessions into kerf's database
kerf sync

# Step 3 — see what you've spent
kerf summary

# Step 4 — find wasted money
kerf efficiency

# Step 5 — open the visual dashboard
kerf dashboard
```

That's it. From here, `kerf sync` + `kerf summary` is your daily habit. Everything else is when you want to dig deeper.

---

## How does it work?

When you use Claude Code or Codex CLI, they write **session log files** to your home directory. kerf reads those files, calculates the cost of every message, and stores it all in a local SQLite database (`~/.kerf/kerf.db`). That database is just a file on your machine — you own it, you can query it directly, and deleting it resets everything.

```
Claude Code logs          Codex CLI logs           External / OTel
~/.claude/projects/       ~/.codex/sessions/        ~/.kerf/external-additions.json
  session.jsonl             rollout-*.jsonl          ~/.kerf/otel-sources.json
        │                        │                           │
        └────────────────────────┴───────────────────────────┘
                                 │
                           kerf sync
                                 │
                    ~/.kerf/kerf.db  (SQLite)
                                 │
          ┌──────────────────────┼──────────────────────┐
          ▼                      ▼                      ▼
     CLI commands          Web dashboard          SQL queries
  (summary, efficiency…)  (kerf dashboard)    (kerf query "…")
```

Because all data is local SQLite, every command responds instantly — even with years of session history.

---

## All commands

### First-time setup

---

#### `kerf init` — set up kerf

Run once after installing. Creates the `~/.kerf/` directory, initialises the database, and optionally installs hooks into Claude Code so kerf automatically logs every session.

```bash
kerf init                    # standard setup (recommended for most people)
kerf init --enforce-budgets  # also add a hard BLOCK when you go over budget
kerf init --global           # install hooks for all projects (not just this one)
kerf init --no-hooks         # only create the database, skip hooks entirely
kerf init --hooks-only       # only install hooks, database already exists
kerf init --remove           # remove kerf's hooks again (your data stays)
```

`kerf init` is safe to run again: it replaces kerf's hooks instead of adding duplicates, and upgrades the old bash hooks from kerf 3.3 and earlier.

**What are hooks?** Hooks are commands Claude Code runs at certain moments. Every kerf hook runs the same small Node script (`node <kerf>/dist/hook.js <event>`), so they work on macOS, Linux and Windows with no bash, python or bc. kerf uses three:
- **Stop hook**: when Claude finishes a reply, shows you a warning if you are at 80% or more of a limit
- **Notification hook**: logs Claude Code notifications to `~/.kerf/session-log.jsonl`
- **PreToolUse hook** *(optional, only with `--enforce-budgets`)*: blocks Claude Code's tool calls once a limit is reached. Claude is told why, and you see a message with the command to raise the limit.

The budget check reads only the new lines of each transcript since the last call, so it adds about 50 ms on top of Node's own start-up. If kerf is uninstalled or broken, the hook fails open: Claude Code keeps working.

---

#### `kerf doctor` — check your setup

Runs 10 checks and tells you if anything is misconfigured, with plain-English fixes.

```bash
kerf doctor         # shows a checklist in the terminal
kerf doctor --json  # same output as JSON (useful for scripts)
```

Example output:
```
[OK]   Claude Code installed: /Users/you/.claude
[OK]   Codex CLI detected
[OK]   Claude projects directory has session logs
[OK]   kerf database exists and is writable
[OK]   Database schema up to date
[OK]   All models priced
[WARN] kerf hooks registered in Claude settings: no kerf hooks found
       Fix: kerf init
```

If something is `[FAIL]` or `[WARN]`, the Fix line tells you exactly what to run.

---

#### `kerf sync` — import sessions into the database

Reads all session files from your AI coding tools and imports any new messages into kerf's SQLite database. Incremental — re-running it is safe and only picks up new data.

```bash
kerf sync                  # import everything (Claude Code + Codex + any configured sources)
kerf sync --tool claude-code  # only import Claude Code sessions
kerf sync --tool codex        # only import Codex CLI sessions
kerf sync --json              # show results as JSON
```

After syncing you'll see a breakdown:
```
✔ Synced 285 files, 13,695 new messages in 1.2s
  Claude Code    247 files,  12,491 new messages
  Codex CLI       38 files,   1,204 new messages
```

> Most analytics commands (`summary`, `efficiency`, etc.) auto-sync before running, so you usually don't need to call this manually. Add `--no-sync` to any command to skip it and use whatever's already in the database.

---

### Understanding your spend

---

#### `kerf summary` — how much did I spend?

The command you'll run most often. Shows cost, messages, sessions, and token counts for a time period.

```bash
kerf summary                    # today (default)
kerf summary --period week      # last 7 days
kerf summary --period month     # last 30 days
kerf summary --period all       # all time

# Break it down further
kerf summary --model            # split by model (Opus vs Sonnet vs Haiku)
kerf summary --by-project       # split by project folder
kerf summary --by-tool          # split by tool (Claude Code vs Codex vs …)

# Filter to a specific project or tool
kerf summary --project ~/code/myapp   # only sessions in this folder
kerf summary --tool codex             # only Codex CLI sessions

# Output formats
kerf summary --json     # machine-readable JSON
kerf summary --csv      # spreadsheet-friendly CSV
kerf summary --no-sync  # skip the auto-sync (faster if data is fresh)
```

Example:
```
  kerf summary — today

  Cost:      $26.39
  Messages:  146
  Sessions:  5
  Input:     186
  Output:    107.6K
  Cache rd:  60.9M
  Cache wr:  1.7M
```

**Cross-tool view** with `--by-tool`:
```
  By tool:

  Tool            Cost  Share  Sessions
  -----------  -------  -----  --------
  claude-code  $178.04    63%        25
  codex         $89.12    31%        18
```

**Spend projection:** on `--period week` or `--period month`, kerf appends a one-line forecast of where you'll end up by end of period, based on your current run rate. See `kerf forecast` for the full breakdown.

---

#### `kerf sessions` — list your sessions

Shows individual Claude Code / Codex sessions with their cost, duration, and model. Use this to find which sessions spent the most.

```bash
kerf sessions                       # 20 most recent sessions
kerf sessions --limit 50            # show more
kerf sessions --sort cost           # most expensive first
kerf sessions --sort messages       # most messages first
kerf sessions --sort duration       # longest first
kerf sessions --since 2026-04-01    # only sessions after this date
kerf sessions --project ~/code/app  # only sessions in this folder
kerf sessions --tool codex          # only Codex sessions
kerf sessions --json                # JSON output

kerf sessions abc12345              # drill into a specific session (paste any part of the ID)
```

The list shows a **Tool** column so you can see Claude Code vs Codex at a glance:
```
  When     Tool    Project     Models     Msgs    Cost  Duration  Session
  -------  ------  ----------  ---------  ----  ------  --------  --------
  2h ago   claude  kerf-cli    opus-4-8    387  $38.96    36h 5m  6eb7d6ab
  2mo ago  codex   my-trader   gpt-5.4      22   $0.41        5m  rollout-
```

**Drilling into a session** shows a full timeline — every message with its timestamp, model, token counts, and cost:
```bash
kerf sessions 6eb7d6ab   # paste the ID shown in the list
```

---

#### `kerf report` — historical report with anomalies

A detailed view of a time period, including anomaly detection (unusual spikes in cost or cache drops).

```bash
kerf report                   # today
kerf report --period week     # last 7 days
kerf report --period month    # last 30 days
kerf report --sessions        # include per-session breakdown
kerf report --model           # include per-model breakdown
kerf report --sessions --model  # both
kerf report --json
kerf report --csv
```

Example (anomaly detection built in):
```
  kerf-cli report — today

  Total Cost:       $22.17
  Cache Hit Rate:   98.4%

  Anomalies Detected: 2
    [CRITICAL] Turn cost $0.85 is 6x the session average of $0.14
      → Investigate this turn for unnecessary tool calls or large file reads
    [CRITICAL] Cache ratio dropped from 100% to 7%
      → Cache may have been evicted — consider shorter sessions
```

---

#### `kerf forecast` — where am I headed this month?

Projects your total spend for the current week or month based on how much you've spent so far, compared to your typical spend in prior periods.

```bash
kerf forecast                # project this month's total
kerf forecast --period week  # project this week's total
kerf forecast --json
```

Example:
```
  kerf forecast — this month

  Spent so far:    $86.40
  Daily run-rate:  $8.64/day
  Projected total: $259.20  ($172.80 remaining)
  vs. your usual:  ↑ 18% above
  Confidence:      high
```

**Confidence** is how much of the period has elapsed. After 3+ weeks it's `high`; in the first few days it's `low` — the projection is a rough extrapolation.

> A one-line version of this forecast also appears automatically at the bottom of `kerf summary --period week` and `kerf summary --period month`.

---

#### `kerf efficiency` — am I wasting money on expensive models?

The most actionable command. Tells you how much you'd save if you moved Opus traffic to Sonnet, and which sessions are driving the most cost.

```bash
kerf efficiency                      # last 30 days (default)
kerf efficiency --period week
kerf efficiency --period month
kerf efficiency --period all
kerf efficiency --project ~/code/app   # filter to one project
kerf efficiency --tool codex           # filter to one tool
kerf efficiency --expensive-sessions   # list the 10 most expensive sessions
kerf efficiency --cross-tool           # cross-model + cross-tool optimization tips (experimental)
kerf efficiency --json
```

Example:
```
  kerf efficiency report  (month)

  Estimated savings: $144.55 (72.0% of spend)
  if Opus traffic were routed to Sonnet for this month.

  Total spend: $200.69

  Model breakdown:
    opus     $180.69  (90.0% — 2569 msgs, 30 sessions) ##############################
    sonnet    $13.22  ( 6.6% — 365 msgs,   3 sessions) ##
    haiku      $6.78  ( 3.4% — 239 msgs,  21 sessions) #
```

**What is `--cross-tool`?** When you use multiple tools (Claude Code + Codex), kerf can identify cases where you're doing similar work on a more expensive tool. It produces ranked recommendations:
```
  Cross-tool optimization:
    $29.31/mo  Routing Opus traffic to Sonnet would save ~$29.31/month
               380 Opus messages across 1 sessions in the last 30 days
```

**Run this weekly.** If your Opus share is over 50%, you're leaving significant money on the table.

---

#### `kerf cache` — is my context caching working?

Claude's prompt caching can reduce costs by up to 90% on repeated context. This command shows how much you're benefiting from it — and how much you're leaving on the table.

```bash
kerf cache                       # last 30 days
kerf cache --period week
kerf cache --period month
kerf cache --period all
kerf cache --project ~/code/app  # filter to one project
kerf cache --tool codex          # filter to one tool
kerf cache --poor-sessions       # list sessions with low cache utilization
kerf cache --json
```

Example:
```
  kerf cache report  (month)

  Cache hit rate: 98.7%  (102.1M read / 102.1M cacheable)

  Tokens:
    Input (uncached):    13.4K
    Cache reads:        102.1M
    Cache creation:       1.3M

  Cost breakdown:
    Cache read cost:    $30.62
    Non-cached input:    $0.04
    Saved by cache:    $275.54   ← money cache saved you
    Could still save:    $0.00   ← additional savings at 80% hit rate
```

A hit rate above 70% is healthy. Below 30%, your sessions are probably starting cold too often — consider keeping sessions alive longer or reducing how often you restart Claude Code.

---

#### `kerf query` — write your own SQL queries

For when you want to ask a question kerf doesn't have a built-in command for. Runs directly against the SQLite database. Completely **read-only** — write operations (INSERT, UPDATE, DELETE, etc.) are rejected.

```bash
kerf query --schema                     # print the full database schema
kerf query --examples                   # show 5 useful example queries

kerf query "SELECT ..."                 # run a query inline
kerf query --file my-query.sql          # run a query from a file
kerf query --json "SELECT ..."          # JSON output
kerf query --csv "SELECT ..."           # CSV output
```

**You don't need to know SQL to use kerf** — all the useful things are already built-in commands. But if you do know SQL, the full database is yours to explore.

Useful queries:

```sql
-- How much have I spent per project, all time?
SELECT project_path, ROUND(SUM(cost_usd), 2) AS cost
FROM messages
GROUP BY project_path
ORDER BY cost DESC
LIMIT 10;

-- Daily spend over the last 30 days
SELECT date(timestamp) AS day, ROUND(SUM(cost_usd), 2) AS cost
FROM messages
WHERE timestamp >= date('now', '-30 days')
GROUP BY day
ORDER BY day DESC;

-- My most expensive sessions
SELECT session_id, project_path, total_cost_usd, message_count
FROM sessions_meta
WHERE total_cost_usd > 5
ORDER BY total_cost_usd DESC;

-- Spend by tool (Claude Code vs Codex vs …)
SELECT tool, ROUND(SUM(cost_usd), 2) AS cost, COUNT(DISTINCT session_id) AS sessions
FROM messages
WHERE timestamp >= date('now', '-30 days')
GROUP BY tool
ORDER BY cost DESC;
```

Every row in the database carries a `tool` column (`claude-code`, `codex`, `cursor`, etc.), so you can filter any query to a specific tool by adding `WHERE tool = 'claude-code'`.

---

### Watching your spend in real time

---

#### `kerf watch` — live terminal dashboard

Opens a real-time dashboard in your terminal that updates every 2 seconds while Claude Code is running. Open this in a second terminal tab alongside your Claude Code session.

```bash
kerf watch                         # auto-finds your active session
kerf watch --session abc123        # watch a specific session by its ID
kerf watch --project ~/code/app    # filter to a specific project
kerf watch --interval 5000         # refresh every 5 seconds instead of 2
kerf watch --alerts                # also fire desktop notifications for anomalies
```

The dashboard shows:
- **Cost meter** — how much you've spent this session and at what rate
- **Context bar** — how full your context window is (helps you know when to start a new session)
- **Cache health** — HEALTHY / DEGRADED / BROKEN with the current hit rate
- **Anomaly alerts** — if a turn costs 5× more than usual or cache suddenly drops
- **Recent messages** — last 8 messages with per-turn cost and cache ratio

Press `q` to quit, `b` to toggle the budget view.

> **Note:** `kerf watch` requires a real terminal (TTY). It won't work piped into another command or in a non-interactive environment.

---

#### `kerf monitor` — background alert watcher

A headless (no UI) process that runs in the background and **alerts you the moment a cost anomaly happens** — even while you're not watching. The key use case: a runaway Claude Code loop that would burn $40/hour while you step away.

```bash
kerf monitor                                # watch all active sessions, alert on critical anomalies
kerf monitor --severity warning             # also alert on warnings (lower threshold)
kerf monitor --webhook https://hooks.slack.com/...  # post alerts to Slack or Discord
kerf monitor --interval 5000               # check every 5 seconds (default: every 3s)
kerf monitor --once                        # check right now and exit (good for cron jobs)
```

Alert channels are configurable in `~/.kerf/config.json`. This persists your settings so you don't have to pass flags every time:

```json
{
  "alerts": {
    "channels": ["terminal", "desktop", "webhook"],
    "minSeverity": "critical",
    "webhookUrl": "https://hooks.slack.com/services/YOUR/WEBHOOK/URL",
    "debounceSeconds": 120
  }
}
```

| Setting | Values | Default | Meaning |
|---------|--------|---------|---------|
| `channels` | `terminal`, `desktop`, `webhook` | `["terminal","desktop"]` | Where alerts go |
| `minSeverity` | `critical`, `warning` | `critical` | Only fire for critical by default |
| `webhookUrl` | any URL | (none) | Slack/Discord/generic JSON webhook |
| `debounceSeconds` | any number | `120` | Don't repeat the same alert for 2 minutes |

Desktop notifications work natively on macOS (via `osascript`), Linux (via `notify-send`), and Windows (PowerShell toast).

To start the monitor automatically when your computer starts, add `kerf monitor` to your system's startup items or use a tool like `pm2`.

---

### Controlling costs

---

#### `kerf budget` — set spending limits

Set a dollar limit per project per time period. kerf will warn you when you approach it, and (optionally) block Claude Code when you hit it.

```bash
# Set a budget for the current project
kerf budget set 50 --period weekly     # $50/week
kerf budget set 10 --period daily      # $10/day
kerf budget set 200 --period monthly   # $200/month

# See your current budget and spend
kerf budget show               # current project
kerf budget show --project ~/code/other-project   # a different project
kerf budget show --json

# List budgets across all projects
kerf budget list

# Remove a budget
kerf budget remove             # remove for current project

# Check programmatically (for scripts and hooks)
kerf budget check              # exit 0 if under every limit, exit 2 if at or over one
kerf budget check --json       # returns JSON with full status
```

What `kerf budget show` looks like:
```
  kerf budget

  Period:  weekly (2026-04-07 to 2026-04-13)
  Budget:  $50.00
  Spent:   $42.30
  [████████████████░░░░] 84.6%
```

**Two enforcement modes:**

| Mode | How to enable | What happens when over budget |
|------|--------------|------------------------------|
| **Warning** (default) | `kerf init` | You see a warning, Claude Code keeps running |
| **Blocking** (strict) | `kerf init --enforce-budgets` | Claude Code's tool calls are denied; Claude is told why and stops |

Warning mode is the safe default for most people. Blocking mode is for when you really need a hard cap (e.g. on a shared API key).

---

### Hard spend limits: `kerf guard`

**Quick start**

```bash
npm install -g kerf-cli && kerf init --enforce-budgets   # hooks that can block tool calls
kerf guard --max 5 -- claude -p "fix the failing tests"  # stop this run at $5
kerf guard limits --session 10                           # max $10 per interactive session
kerf guard limits --daily 40                             # max $40 per day, all projects
kerf guard status                                        # what applies here, and how much is used
```

**Per run (headless).** `kerf guard --max <usd> -- <command>` runs the command, watches what it spends in Claude Code's transcripts, and stops it when the run reaches the limit. For `claude -p` it also passes Claude Code's own `--max-budget-usd` flag (turn off with `--no-native`). Claude Code documents that flag as an estimate that can overshoot, so kerf checks independently. When kerf's hooks are installed, Claude's tool calls are denied at the limit first, so the agent can stop cleanly before kerf has to end the process. On Windows the process tree is force-stopped, because Windows has no gentle stop signal for console programs.

**Per session and per day (interactive).** Set limits with `kerf guard limits`; the PreToolUse hook (`kerf init --enforce-budgets`) blocks tool calls once one is reached. The session limit includes sub-agents. The daily cap adds up all projects.

**When blocked** you see what was spent, the limit, and the command to raise it. To keep going without raising it:

```bash
kerf guard allow               # lift session/project/daily limits for 30 minutes
kerf guard allow --minutes 10 --session <id>
kerf guard allow --clear
```

A run limit set with `kerf guard --max` is never lifted by `allow`; re-run with a higher `--max`.

**Soft landing and runaway detection** (both off until you turn them on; they need `kerf init --enforce-budgets`):

```bash
kerf guard limits --soft-landing on    # at 80% (and 95%) of a limit, ask Claude to wrap up
kerf guard limits --runaway warn       # or: block, off
```

- **Soft landing**: once per session at the warning level (`--warn`, default 80%) and again at 95%, kerf adds a note to Claude's context: finish the current step, avoid big new explorations, summarise progress, and suggest a cheaper model if more work is needed.
- **Runaway detection** looks for *sustained* patterns only: the last 3 turns each costing over 5x the session's usual turn; the same tool call with the same input 5 times in a row (or 10 of the last 20); or cache hits falling from over 60% to under 10% for 3 large turns. One expensive turn, one cache miss after a break, or re-running tests between edits does not count. `warn` tells Claude (and you) once per rule per session; `block` denies the looping tool call until you run `kerf guard allow`.

**Live spend in Claude Code's status line**

```bash
kerf statusline --install          # writes statusLine in ~/.claude/settings.json
```

The status line then shows the limit closest to its cap, coloured green, yellow (at the warning level) or red (over), for example `kerf $3.20 / $5.00 session (64%) · native`. With no limits set it shows this session's spend (`kerf $1.23 this session · native`).

**Where the number comes from.** Every figure kerf shows for a live limit says where it comes from:

- **native** is Claude Code's own session cost, `cost.total_cost_usd`. Claude Code sends it to the status line command, and kerf saves it in `~/.kerf/native/` for its hooks (hooks do not receive it). It includes sub-agents. It is still an estimate that Claude Code computes at list price, or at your organisation's `modelPricing`; it is not your bill.
- **price table** is kerf's own calculation from the transcripts and its price list. kerf uses it whenever there is no native figure: in `claude -p` runs (the status line does not run there, so `kerf guard` runs always use the price table), when you use a different status line, for Codex CLI, and for history reports.

For the session limit kerf uses the **larger** of the two, so the limit can only trigger earlier, never later. The block message names the figure that triggered it, for example `$5.40 of $5.00 session limit (108%, native)`. Project budgets and the daily cap always use the price table: Claude Code's figure is per session, not per project or per day.

**Sessions that save no transcript.** kerf reads Claude Code's transcripts, so it needs them to be saved. An interactive `claude` started from inside another Claude Code session saves none. That includes a terminal, an editor (for example `code .`) or a script opened from one: it inherits `CLAUDE_CODE_CHILD_SESSION=1`. `CLAUDE_CODE_SKIP_PROMPT_HISTORY=1` also stops transcripts in any mode. kerf handles this as follows:

- **It notices.** The status line shows `· no transcript`, and the tool-call hook tells you once per session, naming the likely cause and the fix: start Claude Code from a normal terminal, or set `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1`. `kerf doctor` lists such sessions from the last 7 days and warns when the current shell has one of these variables set.
- **It still counts them**, by Claude Code's own figure (labelled `native`) and only while no transcript exists for that session. If a transcript appears later, it replaces the native figure, so a session is never counted twice.
  - Project budgets and the daily cap include them; the label then reads `price table + native`.
  - `kerf sync` adds them to history, marked `native` in `kerf sessions`, `kerf summary` and `kerf report`.
  - This needs kerf's status line, because that is where Claude Code's figure comes from.
- **`kerf guard` fixes it for its own runs.** Started from inside a Claude Code session, `kerf guard` sets `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1` for the command it runs and prints one line saying so. **Side effect:** that session then appears in `claude --resume` and `claude --continue`, like any normal session.
- **`CLAUDE_CONFIG_DIR` is honoured.** If you moved Claude Code's folder, kerf reads transcripts, settings and CLAUDE.md from there.

**Price cross-check.** When a session has cost at least $0.50 by Claude Code's own estimate, the status line compares that figure with kerf's price-table figure. Sub-agents are counted on both sides. When both use the same rates, the two match to the cent. If they differ by more than 5%, the status line adds `⚠`. The next kerf command then prints a warning naming the model and both figures, once per model per week. Both figures are estimates, not your bill. A gap means kerf's price may be stale, or Claude Code uses other rates (your organisation's `modelPricing`, or fast mode). `kerf doctor` shows the last cross-check. Change the thresholds in `~/.kerf/config.json`: `{"pricing": {"crossCheckPercent": 5, "crossCheckMinUsd": 0.5}}`. It runs the same fast script as the hooks and updates after each Claude reply. `--project` writes `.claude/settings.json` instead; `--force` replaces an existing status line. To add kerf to your own status line script, call `node <kerf>/dist/hook.js statusline` with the same stdin. Plugins cannot set a status line, so plugin users run this command too.

**Exit codes of `kerf guard --max`**

| Code | Meaning |
|------|---------|
| the command's own code | The command finished under the limit |
| `3` | kerf stopped the command at the limit, or a limit was already reached so it was not started |
| `125` | kerf could not start the command (missing `--max`, bad value, command not found) |

`kerf budget check` exits `0` when under every limit and `2` at or over one.

Run spend counts every Claude Code session in the same project folder while the run is going, so a parallel session in that folder makes the run stop earlier, never later.

---

#### `kerf estimate` — know the cost before you start *(experimental)*

Before starting a big Claude Code task, ask kerf to estimate what it will cost. Uses complexity signals (keywords, file sizes) to predict the number of turns and cost range.

```bash
kerf estimate "fix the login bug"
kerf estimate "rewrite the entire auth module"
kerf estimate "add a new dashboard page with charts"

kerf estimate --compare "add OAuth login"      # compare Sonnet vs Opus vs Haiku side-by-side
kerf estimate --model opus "complex task"       # estimate for a specific model
kerf estimate --files 'src/auth/*.ts' "refactor auth"  # include file context in the estimate
kerf estimate --precise "refactor the parser"  # use Anthropic's API for exact token counts (needs ANTHROPIC_API_KEY)
kerf estimate --json "any task"
```

Example `--compare` output:
```
  kerf-cli estimate: 'add OAuth login'
  Complexity: moderate

  Model      Turns      Low       Expected   High
  -------------------------------------------------------
  sonnet     10-32      $0.96     $1.68      $2.65
  opus       10-32      $4.78     $8.38      $13.26
  haiku      10-32      $0.25     $0.45      $0.71

  Cheapest: haiku at $0.45
  Priciest: opus at $8.38
```

The estimate is a range, not a guarantee. Actual cost depends on how many turns it takes, which files Claude Code reads, and whether it uses tools. Use it as a gut-check before committing to a large task on Opus.

---

#### `kerf audit` — find invisible token waste

Your 200K context window fills up with "ghost tokens" — system prompts, built-in tools, MCP server definitions, and the CLAUDE.md file — before you type a single word. This command quantifies that overhead and grades your setup.

```bash
kerf audit                    # full audit with all checks
kerf audit --claude-md-only   # only analyse your CLAUDE.md file
kerf audit --mcp-only         # only analyse MCP server token cost
kerf audit --fix              # auto-reorder CLAUDE.md to put critical rules where Claude reads them best
kerf audit --json
```

Example output:
```
  kerf-cli audit report

  Context Window Health: B (69% usable)

  Ghost Token Breakdown:
    System prompt:         14,328 tokens   (7.2%)
    Built-in tools:        15,000 tokens   (7.5%)
    MCP tools (0 servers):      0 tokens   (0.0%)
    CLAUDE.md:                427 tokens   (0.2%)
    Autocompact buffer:    33,000 tokens  (16.5%)
    ─────────────────────────────────────────────
    Total overhead:        62,755 tokens  (31.4%)
    Effective window:     137,245 tokens  (68.6%)

  CLAUDE.md Analysis:
    1 critical rule in the low-attention dead zone (lines 30-70%)
```

**Grades:** A (>70% usable) · B (50-70%) · C (30-50%) · D (<30%)

**The CLAUDE.md attention trick:** Claude's attention is U-shaped — it pays most attention to the first 30% and last 30% of your CLAUDE.md, and least attention to the middle 40%. Critical rules (NEVER, ALWAYS, MUST) buried in the middle often get ignored. `kerf audit --fix` automatically reorders them to the attention zones. It makes a `.kerf-backup` first so you can undo it.

---

### Keeping prices accurate

kerf ships with a price list for current Claude, OpenAI and Gemini models, taken from each provider's official pricing page (see `kerf pricing list`). Prices change and new models appear, so kerf keeps the list fresh on its own:

- **Automatic refresh.** At most once a day, a normal command (`kerf report`, `kerf sync`, `kerf doctor`, …) downloads [LiteLLM's public price list](https://github.com/BerriAI/litellm) (one ~5 MB JSON file, MIT licensed) while it runs, and saves the prices that differ from the bundled list to `~/.kerf/pricing-cache.json`. A model kerf has no price for triggers an earlier refresh (at most once an hour, and once per model). The hook and the status line never download anything; they only note unknown models for the next command.
- **It only downloads.** It is a plain HTTPS GET of a public file. kerf uploads nothing and sends no data about you or your usage. The first time, kerf prints a one-line notice saying so.
- **Checked before use.** kerf ignores a download that is not valid JSON, is over 20 MB, or prices fewer than 80% of the models kerf knows. A price that moves by more than 5x keeps its old value, and kerf warns, naming the model. When offline, or behind a proxy that Node's `fetch` cannot use (Node ignores `HTTP_PROXY`), kerf keeps the last good download or the bundled prices.
- **Turn it off** with `KERF_PRICING_AUTO_REFRESH=0`, or in `~/.kerf/config.json`: `{"pricing": {"autoRefresh": false}}`. It is also skipped when `CI=true`.
- **Order of precedence:** your `~/.kerf/pricing.json` overrides come first, then the downloaded prices, then the bundled list. Downloaded prices older than the bundled list only add models; they never replace newer bundled prices.
- `kerf doctor` shows the bundled price date, when prices were last downloaded, whether auto-refresh is on, and any price kept because of a 5x change. `kerf pricing list` shows where each model's price comes from: `override`, `downloaded` or `bundled`.
- A short command that starts a refresh waits for it to finish (at most 10 s) before exiting. If the wait is longer than about a second, kerf prints one line saying so.

You can also refresh by hand:

```bash
kerf pricing update --dry-run   # see what changed (downloads LiteLLM's public price list)
kerf pricing update             # save the new prices to ~/.kerf/pricing.json
kerf pricing unknown            # models in your data that kerf cannot price
kerf pricing reprice            # re-cost messages that were stored at $0
```

kerf **never guesses** a price. A model it does not know is counted as **$0** and kerf prints a warning with the model name; `kerf doctor` lists these models too. Add them with `kerf pricing update --all`, or by hand in `~/.kerf/pricing.json` (same format as `kerf pricing list --json`).

### Tools for teams and CI/CD

---

#### `kerf ci` — attribute AI cost to a git branch

Tracks how much AI coding cost is attributable to the branch you're currently working on. Useful for:
- Understanding the AI cost of a specific feature or PR
- Setting hard cost limits on a branch to enforce team budgets
- Adding AI cost as a line item to your PR summaries

> **How it works:** kerf records the git branch for every message. `kerf ci` queries your local database filtered to the current branch. It reads from your local machine — a cloud CI runner won't have this data unless you set up a self-hosted runner with your `~/.kerf/kerf.db`.

**`kerf ci report`** — show what a branch cost:

```bash
kerf ci report                            # current branch, current folder
kerf ci report --format json              # machine-readable output
kerf ci report --branch feature/login     # a specific branch
kerf ci report --any-project              # don't filter to current directory
kerf ci report --since 2026-05-01         # only usage after this date
kerf ci report --no-sync                  # skip syncing before reporting
```

Output (Markdown, ready for a PR comment or GitHub Step Summary):
```markdown
### 🪚 kerf — AI coding cost for this branch

**Branch:** `feature/login`

| Metric | Value |
| --- | --- |
| Total cost | **$11.05** |
| Messages | 75 |
| Sessions | 1 |

| Model | Cost | Messages |
| --- | --- | --- |
| claude-opus-4-8 | $8.67 | 59 |
| claude-sonnet-4-6 | $2.38 | 16 |
```

**`kerf ci gate`** — fail a build if cost is too high:

```bash
kerf ci gate --max 10.00               # exit 1 if this branch cost > $10, exit 0 if under
kerf ci gate --max 10 --branch main    # gate a specific branch
kerf ci gate --max 5 --any-project     # don't filter by project path
```

Exit codes: `0` = within limit, `1` = over limit, `2` = bad arguments.

**Add to your GitHub workflow:**

```yaml
# Add AI cost to the PR job summary
- run: npx kerf-cli@latest ci report --format markdown >> $GITHUB_STEP_SUMMARY

# Or use the included composite action (also supports max-usd gating)
- uses: dhanushkumarsivaji/kerf-cli/.github/actions/kerf-cost@main
  with:
    max-usd: "20"           # optional — fail the job if over $20
    comment-summary: "true" # append the report to the job summary
```

---

#### `kerf roi` — is it paying off? *(exploratory)*

A rough "value for money" view that correlates your AI spend against code delivery (commits and merges) for the current repository. Helpful for the recurring question every manager asks: "what are we getting for this spend?"

```bash
kerf roi                    # this month (default)
kerf roi --period week      # this week
kerf roi --period all       # all time
kerf roi --json
```

Example:
```
  kerf roi — month

  Spent:    $23.01
  Commits:  9
  Merges:   0
  Cost / commit: $2.56

  Exploratory: commits/merges are a rough delivery proxy.
```

> Commit counts are a coarse proxy. They don't measure code quality, complexity, or impact. Use this as a conversation starter, not a hard metric.

---

### Ask your AI assistant about your spend

---

#### `kerf mcp` — query costs from inside Claude Code

kerf ships a **Model Context Protocol (MCP) server** that lets Claude Code, Cursor, or any MCP-compatible AI assistant answer questions about your spend directly — without leaving your editor.

Once registered, you can literally ask:
- *"How much have I spent on this project this week?"*
- *"Which model am I spending the most on?"*
- *"Am I on track to stay within my monthly budget?"*

**Register with Claude Code (one-time):**

```bash
claude mcp add kerf -- kerf mcp
```

Then just ask your assistant naturally — it calls kerf's tools and answers in plain English.

**Available tools the assistant can use:**

| Tool | What it returns |
|------|----------------|
| `kerf_summary` | Cost totals + breakdown by model and tool |
| `kerf_query` | Results of any read-only SQL query |
| `kerf_efficiency` | Model usage report + savings opportunities |
| `kerf_forecast` | Projected spend for the current week/month |
| `kerf_budget_status` | Current budget and how much you've used |

**Safety:** The MCP server is completely read-only. It uses the same write-protection as `kerf query` — any attempt to insert, update, or delete data is rejected. It communicates over stdio only (no network port, no external connections).

---

## Importing data from other tools

---

### Cursor, Copilot, and other tools (external additions)

If you use an AI coding tool that kerf doesn't natively support, you (or a community exporter script) can add its usage data manually via a JSON file at `~/.kerf/external-additions.json`.

`kerf sync` picks this file up automatically. You can also import it explicitly:

```bash
kerf import --external                          # import from ~/.kerf/external-additions.json
kerf import --external ./cursor-export.json     # import from a specific file
kerf import --external --dry-run                # preview without writing anything
```

**File format:**

```json
{
  "tool": "cursor",
  "sessions": [
    {
      "sessionId": "cursor-2026-05-29-001",
      "projectPath": "/code/myapp",
      "messages": [
        {
          "id": "m1",
          "model": "claude-sonnet-4",
          "timestamp": "2026-05-29T10:00:00Z",
          "input_tokens": 1200,
          "output_tokens": 800,
          "cache_read_input_tokens": 5000,
          "cache_creation_input_tokens": 0
        }
      ]
    }
  ]
}
```

Fields: `tool` (the tool name, e.g. `"cursor"`), `sessionId` (any unique string), `projectPath` (folder path), and per-message `model`, `timestamp`, token counts, and optionally `cost_usd` (if you already know the cost; otherwise kerf calculates it from the model's pricing).

---

### Gemini CLI, OpenCode, Qwen Code (OpenTelemetry)

Any AI coding tool that emits the [OpenTelemetry GenAI conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/) can be ingested by kerf. Register your telemetry log files in `~/.kerf/otel-sources.json`:

```json
[
  { "path": "/Users/you/.gemini/telemetry.log", "tool": "gemini" }
]
```

`kerf sync` reads each file, extracts `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, and `gen_ai.request.model`, and stores them in the database tagged with the tool name. After your first sync, run `kerf summary --by-tool` to verify the numbers look right.

---

## Recommended daily workflow

```bash
# Morning: check yesterday's spend
kerf summary --period week

# Before a big task: estimate cost and check your budget
kerf estimate --compare "the task I'm about to start"
kerf budget show

# Any time: open the visual dashboard
kerf dashboard

# Weekly: find wasted money
kerf efficiency
kerf cache

# When something seems wrong: diagnose
kerf doctor
kerf report --period week
```

---

## Quick reference — all commands

| Command | What it does |
|---------|-------------|
| `kerf init` | First-time setup (database + hooks) |
| `kerf init --enforce-budgets` | Setup + hard-block when over budget |
| `kerf doctor` | Check for setup problems |
| `kerf sync` | Import sessions from all tools into the database |
| `kerf sync --tool <id>` | Import from one specific tool |
| `kerf summary` | Cost summary (default: today) |
| `kerf summary --period week\|month\|all` | Different time windows |
| `kerf summary --by-tool` | Split cost by tool (Claude Code vs Codex vs …) |
| `kerf summary --model` | Split cost by model (Opus vs Sonnet vs Haiku) |
| `kerf summary --by-project` | Split cost by project folder |
| `kerf sessions` | List recent sessions |
| `kerf sessions <id>` | Full detail for one session |
| `kerf report` | Detailed report with anomaly detection |
| `kerf efficiency` | Find wasted spend on expensive models |
| `kerf efficiency --cross-tool` | Cross-tool optimization tips *(experimental)* |
| `kerf forecast` | Project spend to end of week/month |
| `kerf cache` | Cache hit rate and savings analysis |
| `kerf query "<sql>"` | Run custom SQL against the analytics database |
| `kerf query --examples` | Show example SQL queries |
| `kerf watch` | Live terminal dashboard (while Claude Code is running) |
| `kerf watch --alerts` | Live dashboard + desktop notifications |
| `kerf monitor` | Background alert watcher (headless) |
| `kerf monitor --once` | Check once and exit |
| `kerf monitor --webhook <url>` | Send alerts to Slack/Discord |
| `kerf dashboard` | Open visual web dashboard in browser |
| `kerf budget set <$> --period <p>` | Set a spending limit |
| `kerf budget show` | Show current budget and spend |
| `kerf budget list` | Show all project budgets |
| `kerf budget remove` | Remove budget for current project |
| `kerf budget check` | Exit 0 if under every limit, 2 if at or over one |
| `kerf init --remove` | Remove kerf's hooks from Claude Code settings |
| `kerf init --plugin` | Prepare for the Claude Code plugin (no settings.json hooks) |
| `kerf statusline --install` | Show spend vs. limit in Claude Code's status line |
| `kerf guard --max <$> -- <cmd>` | Run a command and stop it at a $ limit |
| `kerf guard limits` | Show/set per-session limit and daily cap |
| `kerf guard allow` | Lift session/project/daily limits for 30 min |
| `kerf guard status` | Every limit that applies here, and usage |
| `kerf guard limits --soft-landing on` | Ask Claude to wrap up near a limit |
| `kerf guard limits --runaway warn\|block` | Detect runaway sessions |
| `kerf hook <event>` | Run a hook handler by hand (reads hook JSON on stdin) |
| `kerf estimate "<task>"` | Estimate cost before starting *(experimental)* |
| `kerf estimate --compare "<task>"` | Compare Sonnet vs Opus vs Haiku |
| `kerf audit` | Find invisible token waste |
| `kerf audit --fix` | Reorder CLAUDE.md, asks first *(experimental)* |
| `kerf import` | Import historical Claude Code data into budget tables |
| `kerf import --external [path]` | Import Cursor/Copilot/other tool data |
| `kerf mcp` | Start MCP server (ask AI assistants about your spend) |
| `kerf ci report` | Report branch AI cost as Markdown or JSON |
| `kerf ci gate --max <$>` | Fail CI/build when branch cost is too high |
| `kerf roi` | Spend vs commits/merges *(experimental)* |
| `kerf pricing list` | Show the price used for each model |
| `kerf pricing update` | Refresh prices from the LiteLLM public price list |
| `kerf pricing unknown` | List models in your data that have no price |
| `kerf pricing reprice` | Re-cost stored messages after adding prices |

**Flags that work on most commands:**
- `--json` — machine-readable JSON output
- `--csv` — spreadsheet-friendly CSV output
- `--period today|week|month|all` — time window
- `--project <path>` — filter to a specific project folder
- `--tool claude-code|codex|…` — filter to a specific AI tool
- `--no-sync` — skip auto-sync before querying (faster)

---

## Estimates and experimental features

- **Experimental:** `kerf estimate`, `kerf roi`, `kerf audit --fix` and the cross-tool tips in `kerf efficiency`. They use heuristics; treat their numbers as rough. `audit --fix` shows the change and asks before writing (use `--yes` in scripts).
- **Context-window numbers** in `kerf audit` and the live dashboard are estimates: a 200,000-token window, 14,328 system-prompt tokens, 15,000 built-in-tool tokens, a 33,000-token autocompact buffer and 600 tokens per MCP tool. Many current Claude models have a 1M window. Override them in `~/.kerf/config.json`:

```json
{ "context": { "windowTokens": 1000000, "autocompactBufferTokens": 33000 } }
```

- **Costs** are computed from token counts and the price list (`kerf pricing list`), like Claude Code's own estimate; your invoice is the source of truth.

## Privacy and data

- **Everything stays on your machine.** Session data, cost calculations, and the database never leave your computer.
- **No telemetry.** kerf does not phone home.
- **No API key needed** for core features. The only optional network call is `kerf estimate --precise`, which uses Anthropic's free token-counting API if you have `ANTHROPIC_API_KEY` set.
- **The one outbound call that's opt-in:** `kerf monitor --webhook <url>` sends anomaly alert text to a webhook URL you explicitly configure. It sends only the alert description — no session content, no file paths.
- **Your database is yours.** `~/.kerf/kerf.db` is a standard SQLite file. Open it with any SQLite client, back it up, or delete it.
- **Open source, MIT licensed.** Read every line of code at [github.com/dhanushkumarsivaji/kerf-cli](https://github.com/dhanushkumarsivaji/kerf-cli).

---

## Files on your machine

```
~/.claude/projects/                  ← Claude Code writes session logs here; kerf reads them
~/.claude/settings.json              ← kerf hooks are registered here (after kerf init)
~/.codex/sessions/                   ← Codex CLI writes session logs here; kerf reads them
~/.kerf/
├── kerf.db                          ← The analytics database (all your cost data)
├── config.json                      ← Alert settings (channels, severity, webhook URL)
├── pricing.json                     ← Optional: price overrides (written by kerf pricing update)
├── pricing-cache.json               ← Cache: prices downloaded by auto-refresh (safe to delete)
├── pricing-refresh.json             ← Auto-refresh bookkeeping (last attempt, ETag, notice shown)
├── unknown-models.json              ← Models the hook saw without a price, for the next refresh
├── external-additions.json          ← Optional: manually import Cursor/Copilot/etc. data
├── otel-sources.json                ← Optional: OpenTelemetry log file sources
├── session-log.jsonl                ← Hook event log (written by the notification hook)
├── spend-index.json                 ← Cache: bytes already read per transcript, cost per day
├── budget-cache.json                ← Cache: budgets, so the hook can skip opening SQLite
├── guard-override.json              ← Present while `kerf guard allow` is active
├── native/<session>.json            ← Claude Code's own session cost, saved by the status line (deleted after 7 days)
├── cross-check.json                 ← Last native vs price-table comparison, mismatches per model
├── no-transcript.json               ← Live sessions whose transcript never appeared
├── session-state.json               ← Recent tool calls per session (runaway check)
├── install.json                     ← Where kerf is installed (read by the Claude Code plugin)
└── runs/                            ← One file per running `kerf guard --max` command
```

---

## kerf and ccusage

[ccusage](https://github.com/ccusage/ccusage) is an excellent, fast usage report. It covers about 20 AI coding tools (Claude Code, Codex, Gemini CLI, OpenCode, Copilot CLI and more), per-project reports for Claude Code, 5-hour blocks, a status line and JSON output. kerf's focus is different: stopping spend, not only reporting it.

| | ccusage | kerf |
|--|---------|------|
| Daily / monthly / session reports, JSON | ✅ | ✅ |
| Tools covered | ~20 (Claude Code, Codex, Gemini CLI, …) | Claude Code, Codex CLI, plus OTel / manual import |
| Per-project costs | ✅ Claude Code (`--instances`, `--project`) | ✅ all tools |
| Status line | ✅ (beta) | ✅ spend vs. your limit |
| Price list | LiteLLM / models.dev, offline mode | bundled official prices, `kerf pricing update` (LiteLLM), unknown models flagged |
| **Hard limits that block tool calls** (project, session, daily, per run) | ❌ | ✅ |
| **Stop a headless run at $X** (`kerf guard`) | ❌ | ✅ |
| Soft landing / runaway detection | ❌ | ✅ (opt-in) |
| Claude Code plugin + MCP server | ❌ (Codex status line MCP only) | ✅ |
| SQL queries, web dashboard, CI cost gate | ❌ | ✅ |

Compared on 2026-12-02 against ccusage's own docs (ccusage.com, guide pages). They complement each other: ccusage for broad reporting, kerf when a limit must hold.

---

## Learn more

- [CHANGELOG.md](CHANGELOG.md) — full version history
- [ARCHITECTURE.md](ARCHITECTURE.md) — how the code is structured (for contributors)

---

## Contributing

```bash
git clone https://github.com/dhanushkumarsivaji/kerf-cli.git
cd kerf-cli
npm install
npm test
```

Issues and PRs are welcome. Please open an issue first for large changes so we can discuss the approach.

### Releasing (maintainers only)

kerf publishes to npm automatically via GitHub Actions — no manual `npm publish`.

**One-time setup:** create an npm Automation token at npmjs.com → Access Tokens, then add it as `NPM_TOKEN` in the GitHub repo's Settings → Secrets and variables → Actions.

**To cut a release:**

```bash
# 1. Update CHANGELOG.md, then bump the version (this also creates a git tag)
npm version 3.4.0 -m "release: v%s"

# 2. Push the commit and the tag
git push && git push --tags
```

Pushing the tag (`v3.4.0`) triggers the workflow: lint → test → build → publish to npm → create GitHub Release with CHANGELOG notes. The workflow is idempotent — if that version is already on npm it skips rather than failing.

---

## License

[MIT](LICENSE) — Dhanush Kumar Sivaji
