# Importing data from other tools

---

### Cursor, Copilot, and other tools (external additions)

If you use an AI coding tool that kerf doesn't natively support, you (or a community exporter script) can add its usage data manually via a JSON file at `~/.kerf/external-additions.json`.

`kerf sync` picks this file up automatically. You can also import it explicitly:

```bash
kerf import --external                          # import from ~/.kerf/external-additions.json
kerf import --external ./cursor-export.json     # import from a specific file
kerf import --external --dry-run                # preview without writing anything
```

**File format:**

```json
{
  "tool": "cursor",
  "sessions": [
    {
      "sessionId": "cursor-2026-05-29-001",
      "projectPath": "/code/myapp",
      "messages": [
        {
          "id": "m1",
          "model": "claude-sonnet-4",
          "timestamp": "2026-05-29T10:00:00Z",
          "input_tokens": 1200,
          "output_tokens": 800,
          "cache_read_input_tokens": 5000,
          "cache_creation_input_tokens": 0
        }
      ]
    }
  ]
}
```

Fields: `tool` (the tool name, e.g. `"cursor"`), `sessionId` (any unique string), `projectPath` (folder path), and per-message `model`, `timestamp`, token counts, and optionally `cost_usd` (if you already know the cost; otherwise kerf calculates it from the model's pricing).

---

### Gemini CLI, OpenCode, Qwen Code (OpenTelemetry)

Any AI coding tool that emits the [OpenTelemetry GenAI conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/) can be ingested by kerf. Register your telemetry log files in `~/.kerf/otel-sources.json`:

```json
[
  { "path": "/Users/you/.gemini/telemetry.log", "tool": "gemini" }
]
```

`kerf sync` reads each file, extracts `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, and `gen_ai.request.model`, and stores them in the database tagged with the tool name. After your first sync, run `kerf status --by-tool` to verify the numbers look right.
