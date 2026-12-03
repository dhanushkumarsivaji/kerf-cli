# Phase 3 design notes (not built)

Short notes for the owner to decide on. Nothing here is implemented.

## 1. Repo rules file (`.kerf.json` in the repo)

**Goal:** limits that travel with the repository, for example "max $20 per pull request" or "Opus only on `release/*`".

**Shape:**
```json
{
  "limits": { "perBranchUsd": 20, "sessionUsd": 5 },
  "models": [
    { "branch": "release/*", "allow": ["claude-opus-*"] },
    { "branch": "*", "deny": ["claude-fable-*"] }
  ]
}
```
**How:** `evaluateGuard` already merges several scopes. Add a `repo` scope: read `.kerf.json` from `CLAUDE_PROJECT_DIR`, and compute branch spend from `messages.git_branch` (already recorded) through the spend index. Model rules would be enforced in the PreToolUse hook by reading the session's `lastModel` from the spend index and denying with a message. Note that a hook cannot switch the model, only stop.
**Risks:** a repo file that limits spend is a policy written by whoever edits the repo. Personal limits (`~/.kerf/config.json`) should win when stricter. Glob matching must not use a new dependency.
**Effort:** about 2 days with tests.

## 2. Cost per sub-agent

**Goal:** show which sub-agent (Task tool) spent what in a long run.
**How:** Claude Code writes sub-agent transcripts under `<project>/<session>/subagents/agent-*.jsonl` (kerf already counts them for session limits). Record per-file totals in the spend index (already there: `FileSpend.total`) and map each file to its agent type. The type name comes from the parent transcript's `Task` tool call (`subagent_type`) or the SubagentStart hook input (`agent_type`, per the hooks docs). Show it in `kerf sessions <id>` and the status line ("sub-agents $1.20").
**Open question:** whether the sub-agent file name is stable enough to join with the parent's tool_use id. Verify on real transcripts first.
**Effort:** about 1 day.

## 3. Cost per pull request on normal cloud CI

**Problem:** CI runners do not have developers' transcripts, so `kerf ci report` shows $0 on GitHub-hosted runners.
**Option A (recommended):** developers' machines record per-branch spend locally (already in `messages.git_branch`). `kerf ci note` writes a small signed summary into the commit as a git note (`refs/notes/kerf`), containing per-commit model, tokens and USD, never prompts. CI reads the notes for the PR's commits and sums them. No server needed; git notes must be pushed explicitly (`git push origin refs/notes/kerf`).
**Option B:** headless runs on CI itself (`kerf guard -- claude -p …`) already know their spend; write it to the job summary. This covers agent work done *in* CI only.
**Risks:** notes are easy to forget to push, and the totals are self-reported, not tamper-proof (fine for visibility, not for billing).
**Effort:** A about 3 days, B about 0.5 day.

## 4. Live OpenTelemetry receiver

**Goal:** accept Claude Code's OTel metrics/logs live instead of reading exported files (`src/adapters/otel.ts`).
**How:** `kerf otel serve` starts an OTLP/HTTP JSON receiver on `127.0.0.1` only (node:http, no new dependency; protobuf would need one, so JSON only). Map the cost and token metrics to the same `ParsedSession` shape the OTel file adapter produces, and write through `IngestService.writeSession`. Needs a bounded queue and back-pressure. Never bind to 0.0.0.0 by default.
**Check first:** Claude Code's monitoring docs for the exact metric and attribute names, and whether OTLP/HTTP JSON export is supported.
**Risks:** a listening port is new attack surface (SECURITY.md would need an update); it duplicates data that the transcripts already give kerf for Claude Code. Most useful for tools kerf cannot read directly.
**Effort:** about 3 days.

---
Please pick which (if any) to build, and in what order.
