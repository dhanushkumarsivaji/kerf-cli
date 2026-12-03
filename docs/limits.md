# Spend limits: `kerf guard`

**Quick start**

```bash
npm install -g kerf-cli && kerf init --daily 40        # hooks, status line and a $40/day cap
kerf guard --max 5 -- claude -p "fix the failing tests"  # stop this run at $5
kerf guard limits --session 10                           # max $10 per interactive session
kerf guard limits --project 50 --period weekly           # $50 a week for this project folder
kerf guard status                                        # what applies here, and how much is used
```

**Per run (headless).** `kerf guard --max <usd> -- <command>` runs the command, watches what it spends in Claude Code's transcripts, and stops it when the run reaches the limit. For `claude -p` it also passes Claude Code's own `--max-budget-usd` flag (turn off with `--no-native`). Claude Code documents that flag as an estimate that can overshoot, so kerf checks independently. When kerf's hooks are installed, Claude's tool calls are denied at the limit first, so the agent can stop cleanly before kerf has to end the process. On Windows the process tree is force-stopped, because Windows has no gentle stop signal for console programs.

**Per session, per day and per project (interactive).** Set limits with `kerf guard limits` (or `kerf init --session/--daily/--project`); the PreToolUse hook, installed by `kerf init` when you set a limit, blocks tool calls once one is reached. The session limit includes sub-agents. The daily cap adds up all projects.

**When blocked** you see what was spent, the limit, and the command to raise it. To keep going without raising it:

```bash
kerf guard allow               # lift session/project/daily limits for 30 minutes
kerf guard allow --minutes 10 --session <id>
kerf guard allow --clear
```

A run limit set with `kerf guard --max` is never lifted by `allow`; re-run with a higher `--max`.

**Soft landing and runaway detection** (both off until you turn them on; they need the PreToolUse hook from `kerf init`):

```bash
kerf guard limits --soft-landing on    # at 80% (and 95%) of a limit, ask Claude to wrap up
kerf guard limits --runaway warn       # or: block, off
```

- **Soft landing**: once per session at the warning level (`--warn`, default 80%) and again at 95%, kerf adds a note to Claude's context: finish the current step, avoid big new explorations, summarise progress, and suggest a cheaper model if more work is needed.
- **Runaway detection** looks for *sustained* patterns only: the last 3 turns each costing over 5x the session's usual turn; the same tool call with the same input 5 times in a row (or 10 of the last 20); or cache hits falling from over 60% to under 10% for 3 large turns. One expensive turn, one cache miss after a break, or re-running tests between edits does not count. `warn` tells Claude (and you) once per rule per session; `block` denies the looping tool call until you run `kerf guard allow`.

## Live spend in Claude Code's status line

`kerf init` sets this up. To do it on its own: `kerf statusline --install` (`--project` for this folder only, `--force` to replace another status line). It runs the same fast script as the hooks and updates after each Claude reply. To add kerf to your own status line script, call `node <kerf>/dist/hook.js statusline` with the same stdin. Plugins cannot set a status line, so plugin users set it up this way too.

The status line then shows the limit closest to its cap, coloured green, yellow (at the warning level) or red (over), for example `kerf $3.20 / $5.00 session (64%) · native`. With no limits set it shows this session's spend (`kerf $1.23 this session · native`).

## Where the number comes from

 Every figure kerf shows for a live limit says where it comes from:

- **native** is Claude Code's own session cost, `cost.total_cost_usd`. Claude Code sends it to the status line command, and kerf saves it in `~/.kerf/native/` for its hooks (hooks do not receive it). It includes sub-agents. It is still an estimate that Claude Code computes at list price, or at your organisation's `modelPricing`; it is not your bill.
- **price table** is kerf's own calculation from the transcripts and its price list. kerf uses it whenever there is no native figure: in `claude -p` runs (the status line does not run there, so `kerf guard` runs always use the price table), when you use a different status line, for Codex CLI, and for history reports.

For the session limit kerf uses the **larger** of the two, so the limit can only trigger earlier, never later. The block message names the figure that triggered it, for example `$5.40 of $5.00 session limit (108%, native)`. Project budgets and the daily cap always use the price table: Claude Code's figure is per session, not per project or per day.

## Sessions that save no transcript

 kerf reads Claude Code's transcripts, so it needs them to be saved. An interactive `claude` started from inside another Claude Code session saves none. That includes a terminal, an editor (for example `code .`) or a script opened from one: it inherits `CLAUDE_CODE_CHILD_SESSION=1`. `CLAUDE_CODE_SKIP_PROMPT_HISTORY=1` also stops transcripts in any mode. kerf handles this as follows:

- **It notices.** The status line shows `· no transcript`, and the tool-call hook tells you once per session, naming the likely cause and the fix: start Claude Code from a normal terminal, or set `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1`. `kerf doctor` lists such sessions from the last 7 days and warns when the current shell has one of these variables set.
- **It still counts them**, by Claude Code's own figure (labelled `native`) and only while no transcript exists for that session. If a transcript appears later, it replaces the native figure, so a session is never counted twice.
  - Project budgets and the daily cap include them; the label then reads `price table + native`.
  - `kerf sync` adds them to history, marked `native` in `kerf status` and `kerf report`.
  - This needs kerf's status line, because that is where Claude Code's figure comes from.
- **`kerf guard` fixes it for its own runs.** Started from inside a Claude Code session, `kerf guard` sets `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1` for the command it runs and prints one line saying so. **Side effect:** that session then appears in `claude --resume` and `claude --continue`, like any normal session.
- **`CLAUDE_CONFIG_DIR` is honoured.** If you moved Claude Code's folder, kerf reads transcripts, settings and CLAUDE.md from there.

## Price cross-check

 When a session has cost at least $0.50 by Claude Code's own estimate, the status line compares that figure with kerf's price-table figure. Sub-agents are counted on both sides. When both use the same rates, the two match to the cent. If they differ by more than 5%, the status line adds `⚠`. The next kerf command then prints a warning naming the model and both figures, once per model per week. Both figures are estimates, not your bill. A gap means kerf's price may be stale, or Claude Code uses other rates (your organisation's `modelPricing`, or fast mode). `kerf doctor` shows the last cross-check. Change the thresholds in `~/.kerf/config.json`: `{"pricing": {"crossCheckPercent": 5, "crossCheckMinUsd": 0.5}}`.

## Exit codes

| Code | Meaning |
|------|---------|
| the command's own code | The command finished under the limit |
| `3` | kerf stopped the command at the limit, or a limit was already reached so it was not started |
| `125` | kerf could not start the command (missing `--max`, bad value, command not found) |

`kerf guard status --check` exits `0` when under every limit (or none is set) and `2` at or over one. kerf 3 hooks call the old name, `kerf guard status --check`, which still works the same way; run `kerf init` to replace them.

Run spend counts every Claude Code session in the same project folder while the run is going, so a parallel session in that folder makes the run stop earlier, never later.
