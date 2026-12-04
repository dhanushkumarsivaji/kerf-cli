# Privacy, estimates and files

## Estimates

- **Costs** are computed from token counts and the price list (`kerf pricing list`), like Claude Code's own estimate; your invoice is the source of truth.

## Privacy and data

- **Everything stays on your machine.** Session data, cost calculations, and the database never leave your computer.
- **No telemetry.** kerf does not phone home.
- **No API key needed.**
- **Network:** once a day at most, kerf downloads LiteLLM's public price list (a plain download; nothing is sent). Turn it off with `KERF_PRICING_AUTO_REFRESH=0` (see "Keeping prices accurate").
- **Opt-in local listener:** `kerf monitor --otel` receives Claude Code's OpenTelemetry events on 127.0.0.1 only and keeps model, tokens, cost, session id and sub-agent name; e-mail, account and organization ids are dropped before anything is stored.
- **Opt-in outbound call:** `kerf monitor --webhook <url>` sends anomaly alert text to a webhook URL you explicitly configure. It sends only the alert description — no session content, no file paths.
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
