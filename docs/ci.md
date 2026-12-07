# AI cost in CI and pull requests

---

### `kerf ci` — attribute AI cost to a git branch

Tracks how much AI coding cost is attributable to the branch you're currently working on. Useful for:
- Understanding the AI cost of a specific feature or PR
- Setting hard cost limits on a branch to enforce team budgets
- Adding AI cost as a line item to your PR summaries

> **How it works:** kerf records the git branch for every message. `kerf ci` queries your local database filtered to the current branch. It reads from your local machine — a cloud CI runner won't have this data unless you set up a self-hosted runner with your `~/.kerf/kerf.db`.

**`kerf ci report`** — show what a branch cost:

```bash
kerf ci report                            # current branch, current folder
kerf ci report --format json              # machine-readable output
kerf ci report --branch feature/login     # a specific branch
kerf ci report --any-project              # don't filter to current directory
kerf ci report --since 2026-05-01         # only usage after this date
kerf ci report --no-sync                  # skip syncing before reporting
```

Output (Markdown, ready for a PR comment or GitHub Step Summary):
```markdown
## 🪚 kerf — AI coding cost for this branch

**Branch:** `feature/login`

| Metric | Value |
| --- | --- |
| Total cost | **$11.05** |
| Messages | 75 |
| Sessions | 1 |

| Model | Cost | Messages |
| --- | --- | --- |
| claude-opus-4-8 | $8.67 | 59 |
| claude-sonnet-4-6 | $2.38 | 16 |
```

**`kerf ci gate`** — fail a build if cost is too high:

```bash
kerf ci gate --max 10.00               # exit 1 if this branch cost > $10, exit 0 if under
kerf ci gate --max 10 --branch main    # gate a specific branch
kerf ci gate --max 5 --any-project     # don't filter by project path
```

Exit codes: `0` = within limit, `1` = over limit, `2` = bad arguments.

**Add to your GitHub workflow:**

```yaml
# Add AI cost to the PR job summary
- run: npx kerf-cli@latest ci report --format markdown >> $GITHUB_STEP_SUMMARY

# Or use the included composite action (also supports max-usd gating)
- uses: dhanushkumarsivaji/kerf-cli/.github/actions/kerf-cost@main
  with:
    max-usd: "20"           # optional — fail the job if over $20
    comment-summary: "true" # append the report to the job summary
    # kerf-version: "4.0.1"  # optional — this is the default
```

With `kerf-version` omitted, the action installs kerf-cli 4.0.1. Set it to keep a workflow on an older release.

## Agent runs on a CI runner

A cloud CI runner does not have your developers' session logs, so `kerf ci report` there only sees agent work done on the runner itself. Run that work through `kerf guard`:

```yaml
- run: npm install -g kerf-cli
- run: kerf guard --max 5 -- claude -p "fix the failing tests"
- run: kerf ci report --format markdown >> "$GITHUB_STEP_SUMMARY"
```

- When `GITHUB_STEP_SUMMARY` is set, every `kerf guard` run appends a short table to the job summary: the program name (never its arguments, which can hold a prompt), the branch, the limit, what it spent (kerf's price table) and how it ended (finished, stopped at the limit, or not started because a limit was already reached).
- Each finished run is also recorded in `~/.kerf/guard-runs.jsonl` with its spend per transcript file. `kerf ci report` and `kerf ci gate` add that spend for the branch, except for transcripts already in kerf's database for the branch, so nothing is counted twice. The branch comes from `GITHUB_HEAD_REF`, `GITHUB_REF_NAME`, `CI_COMMIT_REF_NAME` or `BRANCH_NAME`, because CI checkouts are often detached.
- Claude Code's status line does not run under `claude -p`, so these figures are kerf's price-table estimate.
