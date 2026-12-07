---
description: Show what this project and session have cost so far, the spend limits that apply, and how close they are. Use when the user asks about cost, spend, budget, or limits.
argument-hint: "[today|week|month]"
allowed-tools: mcp__plugin_kerf_kerf__kerf_summary mcp__plugin_kerf_kerf__kerf_budget_status mcp__plugin_kerf_kerf__kerf_forecast
---

Report AI coding spend using the kerf MCP tools. Period: $ARGUMENTS (default: today).

1. Call `kerf_summary` for the period (use `today` if no period was given).
2. Call `kerf_budget_status` for the current project.
3. If a budget is set, call `kerf_forecast` to project spend to the end of the period.

Reply in at most 8 short lines:
- Total spend for the period, and the top 2 models by cost.
- Each limit as `$spent / $limit (percent%)`, marking any at or over 80%.
- The forecast, if there is one.
- If a limit is near, one concrete suggestion (for example a cheaper model for routine steps).

If the kerf tools are missing or fail, tell the user to run `npm install -g kerf-cli` and `kerf init --plugin`, then restart Claude Code.
