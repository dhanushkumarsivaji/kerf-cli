# How kerf works

## Supported tools

| Tool | Status | Where kerf reads data from |
|------|--------|---------------------------|
| **Claude Code** | ✅ Full support | `~/.claude/projects/**/*.jsonl` |
| **Codex CLI** (incl. Codex Desktop) | ✅ Full support | `~/.codex/sessions/**/rollout-*.jsonl` |
| **Cursor, Copilot, others** | ✅ Via manual export | `~/.kerf/external-additions.json` |
| **Gemini CLI, OpenCode, Qwen** | ✅ Via OpenTelemetry | `~/.kerf/otel-sources.json` |

kerf auto-detects which tools are installed on your machine and ingests them all with a single `kerf sync`.

## From session logs to costs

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
               ┌─────────────────┴─────────────────┐
               ▼                                   ▼
          CLI commands                        SQL queries
     (status, report, guard…)              (kerf query "…")
```

Because all data is local SQLite, every command responds instantly — even with years of session history.

`kerf status` and `kerf report` read new session logs before they answer, so you rarely need `kerf sync` yourself. Limits do not wait for the database: the hooks and the status line read the transcripts directly (see [limits](limits.md)).
