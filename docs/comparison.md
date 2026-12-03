# kerf and ccusage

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
| SQL queries, CI cost gate | ❌ | ✅ |

Compared on 2026-12-02 against ccusage's own docs (ccusage.com, guide pages). They complement each other: ccusage for broad reporting, kerf when a limit must hold.
