# kerf-cli — Claude Code Cost Intelligence

## Project Overview
TypeScript CLI: spend guardrail for AI coding agents (Claude Code, Codex CLI, …): accurate costs, hard limits, live warnings.
Name origin: kerf = width of material removed by a cutting tool (token waste).
Published as `kerf-cli` on npm. Install globally (`npm install -g kerf-cli`); hooks need a stable install path. No terminal UI framework (Ink and React were removed in 4.0).

## Architecture
- CLI: Commander.js; src/cli/program.ts builds the tree; main help shows the core commands, advanced ones are hidden; removed commands are stubs in src/cli/removed.ts
- Data: Parse JSONL from ~/.claude/projects/, SQLite for budgets
- Hooks: one Node entry point, dist/hook.js <event> (src/hooks/), registered in Claude settings.json or via the plugin in plugin/
- Limits: src/guard/ (spend index, limits, kerf guard runner, runaway detection)
- Prices: src/pricing/prices.json (bundled snapshot) < ~/.kerf/pricing-cache.json (daily auto-refresh from normal commands, never the hook) < ~/.kerf/pricing.json overrides
- Storage: ~/.kerf/kerf.db (SQLite), ~/.kerf/session-log.jsonl

## Conventions
- Use Day.js for all date operations (not Moment.js)
- Pin exact versions in package.json (no ^ or ~)
- No logging framework: user-facing output goes to stdout/stderr; hooks and the MCP server must keep stdout for protocol output only
- Money is plain JS numbers (float64), USD. Compute per message as tokens × rate / 1,000,000 (multiply first), sum, and round only for display (2 decimals). Do not compare money for exact equality; tests use toBeCloseTo. (CLAUDE.md used to claim string-based precision; the code never did that.)
- ESM modules only (type: module in package.json)
- Prefer named exports over default exports
- Error messages must be actionable (tell user what to do)
- CLI commands end with exitCli(code) from src/cli/exit.ts, never process.exit() (except Ctrl+C handlers), so the price refresh can finish

## Key Paths
- JSONL logs: ~/.claude/projects/<encoded-path>/<session>.jsonl ($CLAUDE_CONFIG_DIR replaces ~/.claude; always use CLAUDE_DIR / claudeConfigDir() from src/core/paths.ts, never homedir() + ".claude")
- A nested interactive claude (CLAUDE_CODE_CHILD_SESSION=1 inherited) writes no transcript; detect by file existence, not env (see src/guard/transcriptWatch.ts)
- Settings: ~/.claude/settings.json (global), .claude/settings.json (project)
- MCP config: .mcp.json (project), ~/.claude.json (user)
- Hooks: ~/.claude/settings.json hooks[] array
- kerf data: ~/.kerf/kerf.db, ~/.kerf/config.json, ~/.kerf/pricing.json, ~/.kerf/pricing-cache.json (auto-refresh), ~/.kerf/spend-index.json, ~/.kerf/install.json, ~/.kerf/native/<session>.json (Claude Code's own cost, from the status line)
- Hook docs: https://code.claude.com/docs/en/hooks (check before changing hook output)

## Testing
- vitest for all tests
- Fixtures in tests/fixtures/
- Mock JSONL data for parser tests

## Build
- tsup bundles to dist/
- npm prepublishOnly runs build
- Two entries: dist/index.js (CLI) and dist/hook.js (fast hook/status line path; must not import commander or CLI commands)
- `npm run test:bench` checks hook latency (< 100 ms over Node start-up)
- Target: Node 20+
