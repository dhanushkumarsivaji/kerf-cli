# Phase 3 design notes

Notes for the owner to decide on, one item at a time. Each feature fits inside the existing commands (`guard`, `status`, `report`, `ci`, `doctor`) or a config file; no new top-level commands.

## 1. Repo rules file (`.kerf.json`): built

Built in 4.0: team limits (session, day, per branch with an optional period) and model rules (`warn` / `block`), stricter-only, data-only, versioned, enforced by the PreToolUse hook, `kerf ci gate` and the status line, validated by `kerf doctor`, ignorable per user (`kerf guard limits --ignore-repo-rules`). See [limits](../limits.md#repo-rules-kerfjson). Built with it: agents can no longer lift their own limits through kerf's commands (the hook denies them, and Claude's block text no longer contains them).

## 2. Cost per sub-agent: built

Built in 4.0: `kerf report --by agent` and the sub-agent share in `kerf status <id>`; the type is read from `agentType` in the sub-agent metadata, else `unknown type`. Built with it: the sync fix and migration 6 (sub-agent transcripts had been imported as sessions of their own). Original notes:


**Goal:** show which sub-agent spent what in a long session.
**Known now:** Claude Code writes each sub-agent to `<project>/<session>/subagents/agent-*.jsonl` with an `agent-*.meta.json` beside it (seen on real sessions), and kerf already counts those files for the session limit and the cross-check. OpenTelemetry tags sub-agent requests with `agent.name`.
**How:** take the agent type from the `.meta.json` if it carries one (check its fields on real transcripts first), else from the parent's `Task`/`Agent` tool call (`subagent_type`). Add `kerf report --by agent` and a sub-agent line in `kerf status <id>`.
**Effort:** about 1 day.

## 3. Cost per pull request on cloud CI: option B built

Built in 4.0: `kerf guard` writes a GitHub Actions job summary and a run log; `kerf ci report` and `ci gate` include those runs without counting a transcript twice. Option A (git notes) is not built; see the 4.0 hand-off report for the recommendation. Original notes:


**Problem:** CI runners do not have developers' transcripts, so `kerf ci report` shows $0 on GitHub-hosted runners.
**Option B (build first):** headless runs on CI (`kerf guard --max … -- claude -p …`) already record their spend in a run file. Append a summary to `$GITHUB_STEP_SUMMARY` when it is set, and let `kerf ci report` include those runs. Note: the status line does not run under `claude -p`, so the price table is the live figure; Claude Code's own total only arrives in its final `--output-format json` result. About half a day.
**Option A (decide after B):** developers' machines record per-branch spend locally (`messages.git_branch`); `kerf ci note` writes a summary into the commit as a git note (`refs/notes/kerf`, pushed explicitly); CI sums the notes for the PR's commits. Self-reported, not tamper-proof; easy to forget to push. About 3 days.

## 4. Live OpenTelemetry receiver: built

Built in 4.0 as `kerf monitor --otel`: 127.0.0.1 only, off by default, JSON only, allow-listed fields (identity attributes dropped), events counted only for sessions with no transcript. See [commands](../commands.md#kerf-monitor). Original notes:


**Goal:** accept Claude Code's OpenTelemetry events live.
**Why it is worth more now:** it is the only source of Claude Code's own per-request cost for sessions that save no transcript (nested sessions), and per sub-agent (`agent.name`).
**Known now:** OTLP over HTTP with JSON to a receiver on 127.0.0.1 works, but only with `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` (the default is protobuf, which would need a dependency). Each event carries account identity (`user.email`, `user.account_uuid`, `organization.id`); kerf must drop these before storing anything.
**How:** an option of an existing command (for example `kerf monitor --otel`), bound to 127.0.0.1 only, with a bounded queue, writing through `IngestService` with `cost_source` `native`. SECURITY.md needs a section for the listening port.
**Effort:** about 3 days. Plan only for now.
