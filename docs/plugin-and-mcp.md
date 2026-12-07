# Claude Code plugin and MCP server

## The plugin

kerf also ships as a Claude Code plugin: limit enforcement (PreToolUse), cost warnings (Stop), the kerf MCP server, and a `/kerf:cost` skill, with no edits to your settings.json.

First install kerf itself. The plugin cannot do this for you: plugin installs do not build native modules, and kerf's database needs one.

```bash
npm install -g kerf-cli
kerf init --plugin             # database, and tells the plugin where kerf is
```

Then install the plugin, in whichever way suits your Claude Code version:

| Where | Command | Needs |
|---|---|---|
| Inside Claude Code, one step | `/plugin install kerf --marketplace dhanushkumarsivaji/kerf-cli` | Claude Code 2.1.275 or later |
| Your shell, one step | `claude plugin install kerf --marketplace dhanushkumarsivaji/kerf-cli` | Claude Code 2.1.292 or later |
| Your shell, any version | `claude plugin marketplace add dhanushkumarsivaji/kerf-cli` then `claude plugin install kerf@kerf-cli` | |

Inside a session, Claude Code first asks you to confirm the marketplace, then opens the plugin's details so you can pick the installation scope. In the shell the scope defaults to `user`; add `--scope project` to install for one project. `kerf-cli` after the `@` is the marketplace's name from `.claude-plugin/marketplace.json`, not the repository. Sources: [discover plugins](https://code.claude.com/docs/en/discover-plugins), [plugin CLI reference](https://code.claude.com/docs/en/plugins/cli-reference), [plugin marketplaces](https://code.claude.com/docs/en/plugin-marketplaces).

The plugin enforces whatever limits you set with `kerf guard limits` (session, daily and project); with none set it does nothing. If kerf-cli is missing, it lets every tool call through and says how to fix it. Use either the plugin or `kerf init` hooks, not both (`kerf init --plugin` removes the settings.json hooks; `kerf doctor` warns about duplicates).

## Ask your AI assistant about your spend

---

### `kerf mcp` — query costs from inside Claude Code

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
| `kerf_forecast` | Projected spend for the current week/month |
| `kerf_budget_status` | Current budget and how much you've used (same figures as `kerf guard status`) |

**Safety:** The MCP server is completely read-only. It uses the same write-protection as `kerf query` — any attempt to insert, update, or delete data is rejected. It communicates over stdio only (no network port, no external connections).
