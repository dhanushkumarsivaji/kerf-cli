# kerf-cli

**Spend guardrail for AI coding agents: accurate costs, hard limits and live warnings for Claude Code, Codex CLI and more.**

[![npm version](https://img.shields.io/npm/v/kerf-cli)](https://www.npmjs.com/package/kerf-cli)
[![CI](https://github.com/dhanushkumarsivaji/kerf-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/dhanushkumarsivaji/kerf-cli/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node 22+](https://img.shields.io/badge/node-22%2B-green.svg)]()

kerf keeps AI coding agents within a budget and explains the bill. It reads the session logs Claude Code and Codex CLI already write, prices every message, blocks Claude Code's tool calls when a limit is reached, and shows live spend in Claude Code's status line. Everything runs on your machine: no account, no API key, and nothing about your usage leaves your computer.

> *kerf (n.): the width of material removed by a cutting tool.*

## Quick start

```bash
npm install -g kerf-cli
kerf init --daily 20          # hooks, status line and a $20/day cap
kerf status                   # where am I now
kerf report --by project      # where the money went
kerf doctor                   # if anything looks wrong
```

You need Node.js 22 or newer. Install globally: Claude Code's hooks need a stable path, and the `npx` cache can be cleared at any time.

## The six commands

| Command | What it does |
|---|---|
| `kerf init` | Set up hooks, the status line and limits (`--daily`, `--session`, `--project <usd> --period`) |
| `kerf guard` | All limits in one place: `--max <usd> -- <cmd>` per run, `limits`, `list`, `status`, `allow` |
| `kerf status` | Where am I now: spend, limits, recent sessions, projection (`kerf` alone runs this) |
| `kerf report` | Where the money went, `--by project\|branch\|model\|day\|agent`, with `--json` and `--csv` |
| `kerf ci` | AI cost for pull requests: `ci report` and `ci gate --max <usd>` |
| `kerf doctor` | Troubleshooting, with the exact command to fix each problem |

Teams can commit limits and model rules in a [`.kerf.json`](docs/limits.md#repo-rules-kerfjson) file; they can only make limits stricter.

Advanced commands (`query`, `mcp`, `pricing`, `import`, `sync`, `statusline`, `hook`, `monitor`) still work; `kerf help <command>` documents each. Full reference: [docs/commands.md](docs/commands.md).

## Claude Code plugin

Prefer a plugin to settings.json hooks? After `npm install -g kerf-cli` and `kerf init --plugin`, run this inside Claude Code 2.1.275 or later ([docs](https://code.claude.com/docs/en/discover-plugins)). It asks you to confirm the marketplace, then lets you choose the scope:

```
/plugin install kerf --marketplace dhanushkumarsivaji/kerf-cli
```

It adds the limit-enforcing hooks, the kerf MCP server and a `/kerf:cost` skill. Older versions and shell commands: [plugin and MCP](docs/plugin-and-mcp.md).

## Supported tools

Claude Code (full support, including limits and the status line), Codex CLI, and Cursor, Copilot, Gemini CLI, OpenCode or Qwen through a manual export or OpenTelemetry. See [how kerf works](docs/how-it-works.md) and [importing data](docs/import.md).

## Upgrading from kerf 3

- Run `kerf init` again in each project. It replaces kerf 3's bash hooks with the new ones, and sets up the status line.
- `budget`, `summary` and `sessions` became `kerf guard` and `kerf status`. The old names still work and print a one-line notice. `roi`, `estimate`, `efficiency`, `cache`, `forecast`, `audit`, `watch` and `dashboard` were removed; each prints its replacement. The [CHANGELOG](CHANGELOG.md) has the full table.

## Learn more

- [Commands](docs/commands.md): every command and option
- [Limits](docs/limits.md): how blocking works, the status line, where each number comes from, sessions without a transcript, the price cross-check
- [Prices](docs/pricing.md): the bundled price list and its automatic refresh
- [CI and pull requests](docs/ci.md): `kerf ci` and the GitHub Action
- [Claude Code plugin and MCP server](docs/plugin-and-mcp.md)
- [Importing data from other tools](docs/import.md)
- [Privacy, estimates and files on your machine](docs/privacy.md)
- [kerf and ccusage](docs/comparison.md)
- [Architecture](ARCHITECTURE.md) and [changelog](CHANGELOG.md)

## Privacy in one paragraph

Session data, costs and the database stay on your machine. kerf sends nothing about you or your usage. Its only automatic network call is a once-a-day download of LiteLLM's public price list (turn it off with `KERF_PRICING_AUTO_REFRESH=0`). Webhook alerts from `kerf monitor` are opt-in, and so is `kerf monitor --otel`, which listens on 127.0.0.1 only and drops e-mail, account and organization ids before storing anything. Details: [docs/privacy.md](docs/privacy.md).

## Contributing

Issues and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) — Dhanush Kumar Sivaji
