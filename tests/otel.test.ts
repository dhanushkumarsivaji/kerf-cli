import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo, Server } from "node:net";
import { MAX_BODY_BYTES, claudeCodeOtelEnv, parseOtlpLogs, startOtelReceiver, toOtelRequest } from "../src/otel/receiver.js";
import { runMigrations } from "../src/db/migrations.js";
import { IngestService } from "../src/core/ingest.js";

// Every identity value below is made up; the tests prove none of them is stored.
const IDENTITY = {
  "user.email": "someone@example.invalid",
  "user.account_uuid": "11111111-2222-4333-8444-555555555555",
  "user.account_id": "user_FAKEACCOUNT0001",
  "organization.id": "99999999-8888-4777-8666-555555555555",
  "user.id": "fake-anonymous-user-id-0001",
  "workspace.host_paths": "/home/someone/secret-project",
  "prompt.id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  "terminal.type": "fake-terminal",
};

/** One OTLP/HTTP JSON log record, shaped like Claude Code's api_request event. */
function record(extra: Record<string, string | number> = {}): unknown {
  const attrs: Record<string, string | number> = {
    "event.name": "api_request",
    "event.timestamp": "2026-12-01T10:00:00.000Z",
    "session.id": "sess-otel-1",
    model: "claude-haiku-5-5",
    cost_usd: 0.25,
    input_tokens: 1200,
    output_tokens: 80,
    cache_read_tokens: 5000,
    cache_creation_tokens: 300,
    request_id: "req_fake_0001",
    query_source: "main",
    ...IDENTITY,
    ...extra,
  };
  return {
    timeUnixNano: "1764583200000000000",
    attributes: Object.entries(attrs).map(([key, v]) => ({
      key,
      value: typeof v === "number" ? (Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : { stringValue: v },
    })),
  };
}
const batch = (...records: unknown[]) => ({ resourceLogs: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "claude-code" } }] }, scopeLogs: [{ logRecords: records }] }] });

let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
});

async function receiver(): Promise<{ url: string; store: string }> {
  const store = join(mkdtempSync(join(tmpdir(), "kerf-otel-")), "otel-requests.jsonl");
  server = await startOtelReceiver({ port: 0, storePath: store });
  const { address, port } = server.address() as AddressInfo;
  return { url: `http://${address}:${port}`, store };
}

const post = (url: string, body: string, type = "application/json") => fetch(url, { method: "POST", headers: { "content-type": type }, body });

describe("parsing Claude Code's api_request events (allow-list only)", () => {
  it("keeps only model, tokens, cost, session, request id, query source and agent name", () => {
    const [e] = parseOtlpLogs(batch(record({ "agent.name": "helper-alpha" })));
    expect(Object.keys(e).sort()).toEqual(
      ["agentName", "cacheCreationTokens", "cacheReadTokens", "costUsd", "inputTokens", "model", "outputTokens", "querySource", "requestId", "sessionId", "timestamp"].sort(),
    );
    expect(e).toMatchObject({ sessionId: "sess-otel-1", model: "claude-haiku-5-5", costUsd: 0.25, inputTokens: 1200, agentName: "helper-alpha" });
    expect(JSON.stringify(e)).not.toMatch(/example\.invalid|FAKEACCOUNT|secret-project|99999999|aaaaaaaa|fake-terminal|fake-anonymous/);
  });

  it("other events (for example user prompts) are ignored", () => {
    expect(parseOtlpLogs(batch(record({ "event.name": "user_prompt", prompt: "secret prompt text" })))).toEqual([]);
  });

  it("uses cost_usd_micros when cost_usd is missing; skips events without session, model or cost", () => {
    expect(toOtelRequest({ "event.name": "api_request", "session.id": "s", model: "m", cost_usd_micros: 1_500_000 })?.costUsd).toBe(1.5);
    expect(toOtelRequest({ "event.name": "api_request", model: "m", cost_usd: 1 })).toBeNull();
    expect(toOtelRequest({ "event.name": "api_request", "session.id": "s", cost_usd: 1 })).toBeNull();
    expect(toOtelRequest({ "event.name": "api_request", "session.id": "s", model: "m" })).toBeNull();
    expect(toOtelRequest({ "event.name": "api_request", "session.id": "s has spaces", model: "m", cost_usd: 1 })).toBeNull();
  });

  it("documents the Claude Code settings it needs", () => {
    expect(claudeCodeOtelEnv(4318)).toEqual([
      "CLAUDE_CODE_ENABLE_TELEMETRY=1",
      "OTEL_LOGS_EXPORTER=otlp",
      "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json",
      "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://127.0.0.1:4318/v1/logs",
    ]);
  });
});

describe("the receiver", () => {
  it("listens on 127.0.0.1 only", async () => {
    await receiver();
    expect((server!.address() as AddressInfo).address).toBe("127.0.0.1");
  });

  it("privacy: e-mail, account, organization ids, host paths and prompt ids never reach the file or the database", async () => {
    const { url, store } = await receiver();
    const res = await post(`${url}/v1/logs`, JSON.stringify(batch(record(), record({ request_id: "req_fake_0002", cost_usd: 0.5 }))));
    expect(res.status).toBe(200);
    const stored = readFileSync(store, "utf8");
    expect(stored.trim().split("\n")).toHaveLength(2);
    for (const [key, value] of Object.entries(IDENTITY)) {
      expect(stored, key).not.toContain(String(value));
      expect(stored, key).not.toContain(key);
    }
    const db = new Database(":memory:");
    runMigrations(db);
    new IngestService(db).ingestOtelRequests(store);
    const everything = JSON.stringify([
      db.prepare("SELECT * FROM messages").all(),
      db.prepare("SELECT * FROM sessions_meta").all(),
      db.prepare("SELECT * FROM daily_summaries").all(),
    ]);
    for (const [key, value] of Object.entries(IDENTITY)) expect(everything, key).not.toContain(String(value));
    db.close();
  });

  it("answers OTLP exporters correctly: protobuf 415, metrics accepted, unknown path 404, GET 405, bad JSON 400, too big 413", async () => {
    const { url, store } = await receiver();
    const proto = await post(`${url}/v1/logs`, "\x0a\x00", "application/x-protobuf");
    expect(proto.status).toBe(415);
    expect(await proto.text()).toMatch(/OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http\/json/);
    expect((await post(`${url}/v1/metrics`, "{}")).status).toBe(200);
    expect((await post(`${url}/v2/other`, "{}")).status).toBe(404);
    expect((await fetch(`${url}/v1/logs`)).status).toBe(405);
    expect((await post(`${url}/v1/logs`, "{not json")).status).toBe(400);
    expect((await post(`${url}/v1/logs`, "x".repeat(MAX_BODY_BYTES + 10))).status).toBe(413);
    expect(existsSync(store)).toBe(false);
  });
});

describe("history: received events count only for sessions with no transcript", () => {
  function storeWith(...events: unknown[]): string {
    const store = join(mkdtempSync(join(tmpdir(), "kerf-otel-")), "otel-requests.jsonl");
    writeFileSync(store, parseOtlpLogs(batch(...events)).map((e) => JSON.stringify(e)).join("\n") + "\n");
    return store;
  }
  const total = (db: Database.Database, s = "sess-otel-1") =>
    (db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM messages WHERE session_id = ?").get(s) as { c: number }).c;

  it("no transcript: one native row per request; a retried export is not stored twice", () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const store = storeWith(record(), record({ request_id: "req_fake_0002", cost_usd: 0.5 }), record()); // last one is a retry
    expect(new IngestService(db).ingestOtelRequests(store)).toEqual({ inserted: 2, removed: 0 });
    expect(new IngestService(db).ingestOtelRequests(store).inserted).toBe(0);
    expect(total(db)).toBeCloseTo(0.75, 9);
    expect(db.prepare("SELECT DISTINCT cost_source FROM messages").all()).toEqual([{ cost_source: "native" }]);
    db.close();
  });

  it("they replace the status line's single native figure for that session", () => {
    const db = new Database(":memory:");
    runMigrations(db);
    db.prepare(
      `INSERT INTO messages (message_id, session_id, project_path, model, timestamp, cost_usd, source_file, tool, cost_source)
       VALUES ('native:sess-otel-1', 'sess-otel-1', '/work/app', 'claude-haiku-5-5', ?, 0.7, 'x', 'claude-code', 'native')`,
    ).run(new Date().toISOString());
    new IngestService(db).ingestOtelRequests(storeWith(record(), record({ request_id: "req_fake_0002", cost_usd: 0.5 })));
    expect(total(db)).toBeCloseTo(0.75, 9);
    expect(db.prepare("SELECT DISTINCT project_path FROM messages").all()).toEqual([{ project_path: "/work/app" }]);
    db.close();
  });

  it("once the session's transcript is in the database, it replaces the events: counted once", () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const store = storeWith(record());
    new IngestService(db).ingestOtelRequests(store);
    db.prepare(
      `INSERT INTO messages (message_id, session_id, project_path, model, timestamp, cost_usd, source_file, tool)
       VALUES ('msg-1', 'sess-otel-1', '/work/app', 'claude-haiku-5-5', ?, 0.3, 't.jsonl', 'claude-code')`,
    ).run(new Date().toISOString());
    expect(new IngestService(db).ingestOtelRequests(store)).toEqual({ inserted: 0, removed: 1 });
    expect(total(db)).toBeCloseTo(0.3, 9);
    db.close();
  });
});
