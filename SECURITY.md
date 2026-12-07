# Security policy

## Reporting a vulnerability
Please **do not open a public issue**. Use GitHub's private vulnerability reporting on this repository (Security → Report a vulnerability). Include steps to reproduce and the kerf version (`kerf --version`). You should get a reply within 7 days.

## Supported versions
Security fixes go into the latest minor release.

## What kerf does with your data
- Everything stays on your machine: `~/.kerf/` (SQLite database, config, caches) and the AI tools' own session logs, which kerf only reads.
- Network calls: at most once a day kerf downloads LiteLLM's public price list (a plain download; turn it off with `KERF_PRICING_AUTO_REFRESH=0`); `kerf pricing update` does the same on request; `kerf monitor --webhook` sends alert text to the URL you configure. Nothing about you or your usage is uploaded.
- **Listening port (opt-in):** `kerf monitor --otel` accepts Claude Code's OpenTelemetry events on `127.0.0.1` only (port 4318, or `--otel-port`). It never binds to another interface, refuses non-loopback peers, accepts only `POST /v1/logs` as JSON (bodies over 8 MB are refused), and stores only an allow-list of fields from `api_request` events: model, token counts, estimated cost, session id, request id, query source and sub-agent name. E-mail, account and organization ids, host paths, prompt ids and every other attribute are dropped before anything is written. Off unless you start it.
- `kerf query` and the MCP server open the database read-only and only run statements that return rows.
- Hooks fail open: if kerf breaks, Claude Code keeps working.

## Scope
In scope: anything that lets kerf write where it should not, run unintended commands, leak session content, or let a limit be bypassed silently. Out of scope: prices that are out of date (report as a normal issue).
