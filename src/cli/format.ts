import chalk from "chalk";

/** Small text helpers shared by status, report and the other table outputs. */

export function pad(str: string, width: number, align: "left" | "right" = "left"): string {
  if (str.length >= width) return str;
  const padding = " ".repeat(width - str.length);
  return align === "left" ? str + padding : padding + str;
}

export function renderTable(headers: string[], rows: string[][], aligns: ("left" | "right")[]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const sep = "  ";
  const headerLine = headers.map((h, i) => pad(h, widths[i]!, aligns[i] ?? "left")).join(sep);
  const dividerLine = widths.map((w) => "-".repeat(w)).join(sep);
  const dataLines = rows.map((r) => r.map((c, i) => pad(c ?? "", widths[i]!, aligns[i] ?? "left")).join(sep));
  return [chalk.bold(headerLine), dividerLine, ...dataLines].join("\n");
}

/** Indent every line of a rendered table by two spaces. */
export function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => "  " + l)
    .join("\n");
}

export function toCsv(headers: string[], rows: string[][]): string {
  const escape = (s: string): string => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return [headers.map(escape).join(","), ...rows.map((r) => r.map(escape).join(","))].join("\n");
}

export function relativeTime(iso: string, now: number = Date.now()): string {
  const then = new Date(iso).getTime();
  if (isNaN(then)) return iso;
  const sec = Math.floor((now - then) / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  const mo = Math.floor(day / 30);
  if (mo < 12) return `${mo}mo ago`;
  return `${Math.floor(mo / 12)}y ago`;
}

export function formatDuration(firstIso: string, lastIso: string): string {
  const ms = new Date(lastIso).getTime() - new Date(firstIso).getTime();
  if (isNaN(ms) || ms < 0) return "-";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h${remMin > 0 ? `${remMin}m` : ""}`;
}

export function parseModels(json: string): string[] {
  try {
    const arr = JSON.parse(json) as unknown;
    if (Array.isArray(arr)) return arr.filter((m): m is string => typeof m === "string" && m !== "");
  } catch {
    // ignore
  }
  return [];
}

/** claude-opus-4-20250514 -> opus-4 */
export function shortModel(m: string): string {
  return m.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}

const TOOL_LABELS: Record<string, string> = { "claude-code": "claude", codex: "codex", gemini: "gemini", external: "external" };

export function shortTool(t: string): string {
  return TOOL_LABELS[t] ?? t;
}
