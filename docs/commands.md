# kerf commands

kerf 4 has six main commands. Everything else is under "advanced" (still there, just not on the main help screen). Run `kerf help <command>` for every option.

| Command | Use it to |
|---|---|
| [`kerf init`](#kerf-init) | set up hooks, the status line and limits |
| [`kerf guard`](#kerf-guard) | set and check every limit: per run, session, day and project |
| [`kerf status`](#kerf-status) | see where you are now |
| [`kerf report`](#kerf-report) | see where the money went, by project, branch, model or day |
| [`kerf ci`](#kerf-ci) | check AI cost in pull requests |
| [`kerf doctor`](#kerf-doctor) | troubleshoot |

Advanced: [`query`](#kerf-query), [`mcp`](plugin-and-mcp.md), [`pricing`](pricing.md), [`import`](import.md), [`sync`](#kerf-sync), [`statusline`](limits.md#live-spend-in-claude-codes-status-line), [`hook`](limits.md), [`monitor`](#kerf-monitor).

Coming from kerf 3? The [CHANGELOG](../CHANGELOG.md) has a table of old commands and their replacements. The old names `budget`, `summary` and `sessions` still work and print a one-line notice.

---

## `kerf init`

Run once in each project (or once with `--global`). It creates `~/.kerf/`, the database, Claude Code hooks and kerf's status line, and can set limits in the same step.

```bash
kerf init                                   # hooks + status line for this project
kerf init --daily 20                        # ... and a $20/day cap across all projects
kerf init --project 50 --period monthly     # ... and a $50/month budget for this folder
kerf init --session 10                      # ... and a $10 limit per Claude Code session
kerf init --global                          # hooks and status line for every project
kerf init --remove                          # remove kerf's hooks (your data stays)
kerf init --plugin                          # prepare for the Claude Code plugin instead of settings.json hooks
```

- **Hooks.** Every kerf hook runs the same small Node script (`node <kerf>/dist/hook.js <event>`), so they work on macOS, Linux and Windows with no bash, python or bc. The **Stop** hook warns you at 80% of a limit; the **Notification** hook logs notifications; the **PreToolUse** hook blocks tool calls once a limit is reached. PreToolUse is installed when you set a limit with `init` (or with `--enforce-budgets`). If kerf breaks or is uninstalled, the hooks let everything through.
- **Status line.** Shows spend against the nearest limit after every reply (see [limits](limits.md#live-spend-in-claude-codes-status-line)). If you already have a status line that isn't kerf's, `init` leaves it alone; use `--replace-statusline` to switch, or `--no-statusline` to skip it.
- **Safe to re-run.** `init` replaces kerf's hooks instead of adding duplicates, and replaces the bash hooks from kerf 3.

## `kerf guard`

All limits in one place. Details, including how blocking works, are in [limits](limits.md).

```bash
kerf guard --max 5 -- claude -p "fix the failing tests"   # stop this run at $5
kerf guard limits                                         # show every limit
kerf guard limits --session 10                            # max $10 per Claude Code session
kerf guard limits --daily 40                              # max $40 per day, all projects
kerf guard limits --project 50 --period weekly            # $50 a week for this folder (--dir for another)
kerf guard limits --clear project                         # or: session, daily, all
kerf guard list                                           # every project budget
kerf guard status                                         # what applies here, including a session cap with no session open
kerf guard status --check                                 # same, exit 2 when a limit is reached (for scripts)
kerf guard allow                                          # let tool calls through for 30 minutes
kerf guard limits --ignore-repo-rules                     # ignore this repository's .kerf.json (only you)
```

A repository can add team limits and model rules in a `.kerf.json` file; see [repo rules](limits.md#repo-rules-kerfjson). Claude cannot run the commands that lift or loosen limits; see [limits](limits.md#agents-cannot-lift-their-own-limits-through-kerf).

`kerf guard --max` exits with the command's own code under the limit, `3` when kerf stopped it (or a limit was already reached), and `125` when the command could not start.

## `kerf status`

Where am I now: spend for the period, every limit with where its number comes from, recent sessions, and a run-rate projection. Typing `kerf` alone runs it.

```bash
kerf status                          # today
kerf status --period week            # today | week | month | all
kerf status --project ~/code/app     # one project
kerf status --sessions               # session list (--sort cost|messages|duration|recent, --limit 50)
kerf status 3f2a9c1d                 # one session in detail (8-character id is enough)
kerf status --json
```

It reads new session logs first; add `--no-sync` to skip that. Costs are labelled: `price table` (kerf's own calculation) or `native` (Claude Code's own figure, for sessions that saved no transcript). See [limits](limits.md#where-the-number-comes-from).

## `kerf report`

Where the money went. Totals always match `kerf status` for the same period and project.

```bash
kerf report                              # this week, by model
kerf report --by project                 # project | branch | model | day | agent
kerf report --by branch --period month
kerf report --by day --period month --csv > spend.csv
kerf report --project ~/code/app --json
```

`--by agent` splits each session's cost between the main conversation and its sub-agents, by sub-agent type, with how many runs each had. The type comes from Claude Code's sub-agent metadata (not documented, so kerf reads only the type and shows `unknown type` when it is missing); sessions that saved no transcript show as `(native, not split)`. `kerf status <id>` shows a session's sub-agent share and a table per type.

It reads new session logs first (`--no-sync` skips that), shows the cache hit rate (the share of prompt tokens read from Claude's prompt cache, billed far below fresh input), and marks rows that include `native` figures.

## `kerf ci`

AI cost per branch or pull request, for CI. See [CI](ci.md).

```bash
kerf ci report --format markdown     # cost for the current branch
kerf ci gate --max 20                # exit 1 if the branch cost more than $20
kerf ci gate                         # use the branch limits and model rules in .kerf.json
```

## `kerf doctor`

Checks your setup and tells you what to run when something is wrong: Claude Code and Codex detection, the database, hooks, prices (date, source, auto-refresh), the price cross-check, and sessions that saved no transcript.

```bash
kerf doctor
kerf doctor --json
```

---

## Advanced commands

### `kerf sync`

Reads session files from your AI coding tools into kerf's database. `status` and `report` do this for you; run it yourself only if you use `--no-sync` or `kerf query`.

```bash
kerf sync                       # Claude Code, Codex and any configured sources
kerf sync --tool codex
kerf sync --json
```

### `kerf query`

Read-only SQL against kerf's database. Write statements are rejected.

```bash
kerf query --schema
kerf query --examples
kerf query "SELECT project_path, ROUND(SUM(cost_usd), 2) AS cost FROM messages GROUP BY 1 ORDER BY 2 DESC LIMIT 10"
kerf query --file my-query.sql --csv
```

Every row has a `tool` column (`claude-code`, `codex`, …) and a `cost_source` column (`price table` or `native`).

### `kerf monitor`

A background watcher that alerts you when a session's spend jumps, for example a loop burning money while you are away. Useful for tools without hooks (Codex) and for team alerts.

```bash
kerf monitor                                   # alert on critical anomalies
kerf monitor --severity warning
kerf monitor --webhook https://hooks.slack.com/...
kerf monitor --once                            # check now and exit (for cron)
```

Persistent settings in `~/.kerf/config.json`:

```json
{ "alerts": { "channels": ["terminal", "desktop", "webhook"], "minSeverity": "critical", "webhookUrl": "https://hooks.slack.com/services/YOUR/WEBHOOK/URL", "debounceSeconds": 120 } }
```

Desktop notifications work on macOS, Linux (`notify-send`) and Windows.

**`kerf monitor --otel`** also receives Claude Code's own per-request cost, live, over OpenTelemetry. It is off by default and listens on `127.0.0.1:4318` only (`--otel-port` to change). In the shell that starts Claude Code (Claude Code ignores these in a repository's `.claude/settings.json`):

```bash
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export OTEL_LOGS_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json
export OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://127.0.0.1:4318/v1/logs
```

kerf keeps only the model, token counts, estimated cost, session id and sub-agent name of each `api_request` event; Claude Code's events also carry your e-mail and account and organization ids, which kerf drops before storing anything ([monitoring docs](https://code.claude.com/docs/en/monitoring-usage)). The events count, labelled `native`, only for sessions that saved no transcript, and replace the status line's single figure for them; a transcript, once read, replaces both. kerf accepts JSON only, because protobuf would need another dependency.

### Others

- `kerf pricing list | update | unknown | reprice`: see [prices](pricing.md).
- `kerf import`: bring in data from other tools, see [import](import.md).
- `kerf mcp`: the MCP server, see [plugin and MCP](plugin-and-mcp.md).
- `kerf statusline`: print or install the status line (`init` does this for you).
- `kerf hook <event>`: what the hooks run; you never need to call it.
