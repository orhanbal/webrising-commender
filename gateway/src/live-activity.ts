// Canlı Akış: what the AI is doing right now, line by line, for the apps'
// İzleme screen. Every audited tool call (and the moment a device call
// starts) becomes one line in a per-account ring buffer kept in memory; the
// apps long-poll it with a cursor. Nothing here is stored: the audit log
// (and the apps' local log folder) stay the record. Lines carry the same
// redacted detail the audit feed does, so the endpoint is admin-only.

export type LiveLine = {
  seq: number;
  at: string;
  /** start/done: an AI tool call; event: a remote update step (tool "agent_update"). */
  kind: "start" | "done" | "event";
  callId: string | null;
  deviceId: string | null;
  tool: string;
  outcome: string | null;
  risk: string | null;
  summary: string;
  durationMs: number | null;
  actor: string;
  via: string | null;
};

const MAX_LINES = 500;
const MAX_SUMMARY = 240;

type Waiter = { after: number; resolve: () => void };
type Ring = { lines: LiveLine[]; waiters: Set<Waiter> };

const rings = new Map<string, Ring>();
let seq = 0;
/** Changes on every gateway start so the apps can reset their cursor. */
export const liveBootId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

function ring(organizationId: string) {
  let r = rings.get(organizationId);
  if (!r) {
    r = { lines: [], waiters: new Set() };
    rings.set(organizationId, r);
  }
  return r;
}

function clip(text: string) {
  const one = text.replace(/[\r\n\t]+/g, " ").trim();
  return one.length > MAX_SUMMARY ? one.slice(0, MAX_SUMMARY - 1) + "…" : one;
}

/** A short, single-line description of a tool call's arguments. */
export function summarizeArgs(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const a = args as Record<string, unknown>;
  const pick = (key: string) => (typeof a[key] === "string" && a[key] ? String(a[key]) : null);
  const first =
    pick("command") ?? pick("path") ?? pick("url") ?? pick("container") ?? pick("query") ?? pick("pattern") ??
    pick("source") ?? pick("name") ?? pick("cwd");
  if (first) return clip(first);
  if (Array.isArray(a.paths)) return clip(a.paths.filter((p) => typeof p === "string").slice(0, 3).join(", "));
  if (typeof a.pid === "number") return `pid ${a.pid}`;
  return "";
}

/** A short line from an audit detail (JSON or text). */
export function summarizeDetail(detail: string): string {
  if (!detail) return "";
  try {
    const parsed = JSON.parse(detail);
    if (typeof parsed === "string") return clip(parsed);
    if (parsed && typeof parsed === "object") {
      const o = parsed as Record<string, unknown>;
      for (const key of ["error", "message", "reason", "detail"]) {
        if (typeof o[key] === "string" && o[key]) return clip(String(o[key]));
      }
      return clip(JSON.stringify(parsed));
    }
  } catch {
    // plain text
  }
  return clip(detail);
}

export function publishLive(organizationId: string, line: Omit<LiveLine, "seq" | "at"> & { at?: string }) {
  const r = ring(organizationId);
  const full: LiveLine = { ...line, summary: clip(line.summary), seq: ++seq, at: line.at ?? new Date().toISOString() };
  r.lines.push(full);
  if (r.lines.length > MAX_LINES) r.lines.splice(0, r.lines.length - MAX_LINES);
  for (const waiter of [...r.waiters]) {
    if (full.seq > waiter.after) {
      r.waiters.delete(waiter);
      waiter.resolve();
    }
  }
  return full;
}

/** Lines after `after` (oldest first, at most `limit`); waits up to `waitMs` when there are none yet. */
export async function readLive(organizationId: string, after: number, limit = 200, waitMs = 0) {
  const r = ring(organizationId);
  // A cursor from before a gateway restart: start over.
  if (after > seq) after = 0;
  const pick = () => r.lines.filter((l) => l.seq > after).slice(0, Math.max(1, Math.min(limit, MAX_LINES)));
  let items = pick();
  if (items.length === 0 && waitMs > 0) {
    await new Promise<void>((resolve) => {
      const waiter: Waiter = { after, resolve };
      const timer = setTimeout(() => {
        r.waiters.delete(waiter);
        resolve();
      }, waitMs);
      waiter.resolve = () => {
        clearTimeout(timer);
        resolve();
      };
      r.waiters.add(waiter);
    });
    items = pick();
  }
  // `last` is the cursor for the next call: the last line returned (so a
  // reply capped at `limit` never skips lines), or the newest line held.
  const last = items.length ? items[items.length - 1]!.seq : (r.lines.length ? r.lines[r.lines.length - 1]!.seq : 0);
  return { items, last, bootId: liveBootId };
}

export function resetLive() {
  rings.clear();
}
