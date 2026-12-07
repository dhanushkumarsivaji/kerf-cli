import { appendFileSync, mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { KERF_OTEL_REQUESTS } from "../core/paths.js";

/**
 * Live OpenTelemetry receiver for Claude Code (`kerf monitor --otel`).
 *
 * Claude Code can export an `api_request` event for every API call, with its
 * own estimated `cost_usd` and token counts
 * (https://code.claude.com/docs/en/monitoring-usage). kerf accepts these over
 * OTLP/HTTP with JSON encoding (`OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json`;
 * protobuf would need a dependency) on 127.0.0.1 only, and keeps an
 * allow-listed subset of each event in ~/.kerf/otel-requests.jsonl.
 *
 * Privacy: every event also carries identity attributes ("standard
 * attributes": user.email, user.account_uuid, user.account_id,
 * organization.id, user.id, and on events prompt.id, workspace.host_paths…).
 * kerf never stores them: it copies only the fields in OtelRequest, so an
 * attribute Claude Code adds later is dropped too.
 */

export const OTEL_DEFAULT_PORT = 4318;
/** Largest request body accepted (OTLP batches are far smaller). */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** Most events kept from one request. */
export const MAX_EVENTS_PER_REQUEST = 10_000;

/** What kerf keeps from one `claude_code.api_request` event. Nothing else is stored. */
export interface OtelRequest {
  timestamp: string;
  sessionId: string;
  model: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** Claude Code's request id, used only to avoid storing a retried export twice. */
  requestId?: string;
  /** e.g. "main", "subagent"; kept for sub-agent reporting. */
  querySource?: string;
  /** Sub-agent type name, when the request came from a sub-agent. */
  agentName?: string;
}

type AnyValue = { stringValue?: string; intValue?: string | number; doubleValue?: number; boolValue?: boolean };
interface KeyValue {
  key: string;
  value?: AnyValue;
}

function valueOf(v: AnyValue | undefined): string | number | boolean | undefined {
  if (!v) return undefined;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.boolValue !== undefined) return v.boolValue;
  return undefined;
}

const ID_RE = /^[A-Za-z0-9._:@/+-]{1,200}$/;

function str(v: unknown, re: RegExp = ID_RE): string | undefined {
  return typeof v === "string" && re.test(v) ? v : undefined;
}
function num(v: unknown): number | undefined {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
}

/**
 * Turn one log record's attributes into an OtelRequest, or null when it is
 * not an api_request event or lacks what kerf needs. Allow-list only.
 */
export function toOtelRequest(attrs: Record<string, unknown>, timeUnixNano?: string | number): OtelRequest | null {
  if (attrs["event.name"] !== "api_request") return null;
  const sessionId = str(attrs["session.id"]);
  const model = str(attrs.model);
  const micros = num(attrs.cost_usd_micros);
  const costUsd = num(attrs.cost_usd) ?? (micros !== undefined ? micros / 1_000_000 : undefined);
  if (!sessionId || !model || costUsd === undefined) return null;
  const ts =
    str(attrs["event.timestamp"], /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z?$/) ??
    (timeUnixNano !== undefined && Number(timeUnixNano) > 0 ? new Date(Number(timeUnixNano) / 1_000_000).toISOString() : new Date().toISOString());
  const out: OtelRequest = {
    timestamp: ts,
    sessionId,
    model,
    costUsd,
    inputTokens: num(attrs.input_tokens) ?? 0,
    outputTokens: num(attrs.output_tokens) ?? 0,
    cacheReadTokens: num(attrs.cache_read_tokens) ?? 0,
    cacheCreationTokens: num(attrs.cache_creation_tokens) ?? 0,
  };
  const requestId = str(attrs.request_id);
  if (requestId) out.requestId = requestId;
  const querySource = str(attrs.query_source);
  if (querySource) out.querySource = querySource;
  const agentName = str(attrs["agent.name"]);
  if (agentName) out.agentName = agentName;
  return out;
}

/** Extract api_request events from an OTLP/HTTP JSON ExportLogsServiceRequest. */
export function parseOtlpLogs(body: unknown): OtelRequest[] {
  const out: OtelRequest[] = [];
  const resourceLogs = (body as { resourceLogs?: unknown })?.resourceLogs;
  if (!Array.isArray(resourceLogs)) return out;
  for (const rl of resourceLogs) {
    for (const sl of (rl as { scopeLogs?: unknown[] })?.scopeLogs ?? []) {
      for (const lr of (sl as { logRecords?: unknown[] })?.logRecords ?? []) {
        if (out.length >= MAX_EVENTS_PER_REQUEST) return out;
        const rec = lr as { attributes?: KeyValue[]; timeUnixNano?: string | number };
        const attrs: Record<string, unknown> = {};
        for (const kv of rec.attributes ?? []) if (kv && typeof kv.key === "string") attrs[kv.key] = valueOf(kv.value);
        const r = toOtelRequest(attrs, rec.timeUnixNano);
        if (r) out.push(r);
      }
    }
  }
  return out;
}

export interface ReceiverOptions {
  port?: number;
  /** Where events are appended (default ~/.kerf/otel-requests.jsonl). */
  storePath?: string;
  onEvents?: (events: OtelRequest[]) => void;
}

function send(res: ServerResponse, status: number, body: string, type = "application/json"): void {
  res.writeHead(status, { "content-type": type });
  res.end(body);
}

function isLoopback(addr: string | undefined): boolean {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

/**
 * Start the receiver on 127.0.0.1 (never another interface). Resolves with
 * the server once it is listening.
 */
export function startOtelReceiver(opts: ReceiverOptions = {}): Promise<Server> {
  const storePath = opts.storePath ?? KERF_OTEL_REQUESTS;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!isLoopback(req.socket.remoteAddress)) return send(res, 403, "{}");
    if (req.method !== "POST") return send(res, 405, "{}");
    const path = (req.url ?? "").split("?")[0];
    if (path === "/v1/metrics" || path === "/v1/traces") {
      req.resume();
      return send(res, 200, "{}"); // accepted and ignored
    }
    if (path !== "/v1/logs") return send(res, 404, "{}");
    if (!String(req.headers["content-type"] ?? "").includes("json")) {
      req.resume();
      return send(res, 415, "kerf accepts OTLP/HTTP JSON only: set OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json", "text/plain");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        tooBig = true; // keep draining, but stop keeping it in memory
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (tooBig) return send(res, 413, "{}");
      let events: OtelRequest[];
      try {
        events = parseOtlpLogs(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
      } catch {
        return send(res, 400, "{}");
      }
      try {
        if (events.length > 0) {
          mkdirSync(dirname(storePath), { recursive: true });
          appendFileSync(storePath, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
        }
      } catch {
        return send(res, 503, "{}"); // retryable for the exporter
      }
      opts.onEvents?.(events);
      send(res, 200, "{}");
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? OTEL_DEFAULT_PORT, "127.0.0.1", () => resolve(server));
  });
}

/** The shell settings Claude Code needs to send events to this receiver. */
export function claudeCodeOtelEnv(port: number): string[] {
  return [
    "CLAUDE_CODE_ENABLE_TELEMETRY=1",
    "OTEL_LOGS_EXPORTER=otlp",
    "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json",
    `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://127.0.0.1:${port}/v1/logs`,
  ];
}
