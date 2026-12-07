# AGENTS.md

Short map for coding agents working in this repo. Conventions: see CLAUDE.md.

## Commands
- `npm ci` · `npm run lint` (tsc) · `npm test` (vitest) · `npm run build` (tsup) · `npm run test:bench` (hook latency)
- All four must pass before a change is done. Every change adds or updates tests in `tests/`.

## Where things are
| Path | What |
|------|------|
| `src/cli/` | Commander commands (`commands/*.ts`), `program.ts` (command tree: six main commands, hidden aliases and advanced commands), `removed.ts` (4.0 stubs), `notices.ts`, `format.ts` |
| `docs/` | User docs; the README stays short and links here |
| `src/core/` | Parsing, ingest into SQLite, cost math, analytics |
| `src/pricing/` | `prices.json` (bundled prices), lookup, `kerf pricing update` |
| `src/guard/` | Spend index, limits, `kerf guard` runner, runaway rules |
| `src/hooks/` | Claude Code hook handlers, `entry.ts` → `dist/hook.js`, installer, status line |
| `src/adapters/` | Per-tool session readers (Claude Code, Codex, OTel, external) |
| `src/mcp/` | MCP server (read-only) |
| `plugin/`, `.claude-plugin/` | Claude Code plugin and marketplace file |
| `tests/` | vitest; fixtures in `tests/fixtures/`, helpers in `tests/helpers/` |

## Rules
- `dist/hook.js` runs before every tool call: keep `src/hooks/entry.ts` free of commander and the CLI commands. Hooks must fail open.
- Hook output format: follow https://code.claude.com/docs/en/hooks. Never return `decision: "block"` from Stop.
- Prices come from official provider pages only; never from memory. Unknown models must not borrow another model's price.
- Exact dependency versions, ESM, named exports, Day.js. Ask before adding a runtime dependency.
- The main help shows exactly six commands (`init`, `guard`, `status`, `report`, `ci`, `doctor`); a test enforces it. New features go inside those, or under advanced.
- `kerf budget check` and `kerf budget show --json` are called by kerf 3 hooks on users' machines: keep their exit codes, silence and JSON.
- Text that Claude reads in a hook (`permissionDecisionReason`, `additionalContext`) must never contain commands that lift or loosen limits; put them in the user's `systemMessage`. The PreToolUse hook blocks agents from running such kerf commands.
- `.kerf.json` can only make limits stricter. Never add a key that removes or raises a limit, and never echo free text from it into messages.
- Do not push, publish, tag, or open PRs/issues without the maintainer's approval.
