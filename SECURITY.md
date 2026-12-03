# Security policy

## Reporting a vulnerability
Please **do not open a public issue**. Use GitHub's private vulnerability reporting on this repository (Security → Report a vulnerability). Include steps to reproduce and the kerf version (`kerf --version`). You should get a reply within 7 days.

## Supported versions
Security fixes go into the latest minor release.

## What kerf does with your data
- Everything stays on your machine: `~/.kerf/` (SQLite database, config, caches) and the AI tools' own session logs, which kerf only reads.
- Network calls happen only when you ask for them: `kerf pricing update` (downloads a public price list from GitHub), `kerf estimate --precise` (Anthropic token counting, with your API key), and `kerf monitor --webhook` (sends alert text to the URL you configure).
- `kerf query` and the MCP server open the database read-only and only run statements that return rows.
- Hooks fail open: if kerf breaks, Claude Code keeps working.

## Scope
In scope: anything that lets kerf write where it should not, run unintended commands, leak session content, or let a limit be bypassed silently. Out of scope: prices that are out of date (report as a normal issue).
