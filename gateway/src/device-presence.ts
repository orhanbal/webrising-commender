// Pre-sign-in presence (docs/DEVICE_PRESENCE.md).
//
// On Windows the agent runs inside the signed-in user's app, so a PC that is
// on but where no one has signed in yet looked offline. The optional
// WECOMMANDER-Helper service (LocalSystem, starts at boot) reports that the
// machine is on, with basic health, to POST /api/device-presence. It
// authenticates with a separate presence key: the agent asks for one
// (POST /api/agent/presence-key, with its device token) and hands it to the
// helper over the helper's owner-only pipe. The key can only report presence:
// the endpoint never routes an action and returns nothing but
// { ok, intervalSec }.
//
// Device listings then carry `state`: "online" (the agent is connected),
// "booted" (not connected, but a presence report came in the last
// PRESENCE_FRESH_MS) or "offline". `online` keeps its meaning (agent
// connected) for older clients.

import crypto from "node:crypto";
import { z } from "zod";

/** A presence report this recent makes a device that is not connected "booted". */
export const PRESENCE_FRESH_MS = 3 * 60_000;
/** At most one accepted report per device in this window (429 otherwise). */
export const PRESENCE_MIN_INTERVAL_MS = 15_000;
/** What the helper is told to wait between reports. */
export const PRESENCE_INTERVAL_SEC = 60;
export const PRESENCE_MAX_DISKS = 32;

export type DeviceState = "online" | "booted" | "offline";

export type PresenceDisk = { mount: string; usedBytes: number; totalBytes: number };
export type PresenceMetrics = {
  cpuPercent: number | null;
  memUsedBytes: number | null;
  memTotalBytes: number | null;
  disks: PresenceDisk[];
};
export type PresenceView = { at: string; bootedAt: string | null; metrics: PresenceMetrics | null };

/** A new presence key (32 random bytes, base64url) and the SHA-256 (hex) that is stored. */
export function newPresenceKey(): { key: string; hash: string } {
  const key = crypto.randomBytes(32).toString("base64url");
  return { key, hash: hashPresenceKey(key) };
}

export function hashPresenceKey(key: string) {
  return crypto.createHash("sha256").update(key).digest("hex");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9_-]{43}$/;

/** `Presence <deviceId>.<key>` → its parts, or null when malformed. */
export function parsePresenceAuthorization(header: unknown): { deviceId: string; key: string } | null {
  if (typeof header !== "string" || header.length > 200) return null;
  const m = /^Presence ([^.\s]+)\.(\S+)$/.exec(header.trim());
  if (!m || !UUID.test(m[1]!) || !KEY.test(m[2]!)) return null;
  return { deviceId: m[1]!.toLowerCase(), key: m[2]! };
}

/** Constant-time comparison of a presented key with the stored hash. */
export function presenceKeyMatches(key: string, storedHash: string | null | undefined): boolean {
  if (!storedHash || !/^[0-9a-f]{64}$/.test(storedHash)) {
    // Same work either way, so a missing key is not told apart by timing.
    crypto.timingSafeEqual(Buffer.alloc(32), Buffer.alloc(32));
    return false;
  }
  const a = Buffer.from(hashPresenceKey(key), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const MAX_BYTES = 2 ** 53 - 1;
const bytes = z.number().int().min(0).max(MAX_BYTES);
const reportSchema = z.object({
  bootedAt: z.string().max(40).nullable().optional(),
  cpuPercent: z.number().finite().min(0).max(100).nullable().optional(),
  memUsedBytes: bytes.nullable().optional(),
  memTotalBytes: bytes.nullable().optional(),
  disks: z.array(z.object({
    mount: z.string().min(1).max(260).refine((s) => !/[\u0000-\u001f]/.test(s)),
    usedBytes: bytes,
    totalBytes: bytes,
  }).strict()).max(PRESENCE_MAX_DISKS).optional(),
}).strict();

/**
 * A presence report body, validated strictly: bounded numbers, at most 32
 * disks, no unknown fields. `bootedAt` must be a time between 2000 and a day
 * after `now`. Null when invalid.
 */
export function parsePresenceReport(body: unknown, now = Date.now()): { bootedAt: Date | null; metrics: PresenceMetrics } | null {
  const parsed = reportSchema.safeParse(body);
  if (!parsed.success) return null;
  const r = parsed.data;
  let bootedAt: Date | null = null;
  if (r.bootedAt) {
    const t = Date.parse(r.bootedAt);
    if (!Number.isFinite(t) || t < Date.UTC(2000, 0, 1) || t > now + 24 * 60 * 60_000) return null;
    bootedAt = new Date(t);
  }
  if (r.memUsedBytes != null && r.memTotalBytes != null && r.memUsedBytes > r.memTotalBytes) return null;
  for (const d of r.disks ?? []) if (d.usedBytes > d.totalBytes) return null;
  return {
    bootedAt,
    metrics: {
      cpuPercent: r.cpuPercent ?? null,
      memUsedBytes: r.memUsedBytes ?? null,
      memTotalBytes: r.memTotalBytes ?? null,
      disks: (r.disks ?? []).map((d) => ({ mount: d.mount, usedBytes: d.usedBytes, totalBytes: d.totalBytes })),
    },
  };
}

function time(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const t = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

/** online: agent connected; booted: a fresh presence report; otherwise offline. */
export function deviceState(online: boolean, presenceAt: Date | string | null | undefined, now = Date.now()): DeviceState {
  if (online) return "online";
  const at = time(presenceAt);
  return at !== null && now - at <= PRESENCE_FRESH_MS && at - now <= PRESENCE_FRESH_MS ? "booted" : "offline";
}

/** Stored metrics read back defensively (jsonb written by this module only, but never trusted blindly). */
export function storedMetrics(value: unknown): PresenceMetrics | null {
  if (!value || typeof value !== "object") return null;
  const parsed = parsePresenceReport(value);
  return parsed ? parsed.metrics : null;
}

export type PresenceRow = {
  presence_at?: Date | string | null;
  presence_booted_at?: Date | string | null;
  presence_metrics?: unknown;
};

/** The listing fields: `state`, and `presence` (only while booted, else null). */
export function presenceFields(online: boolean, row: PresenceRow, now = Date.now()): { state: DeviceState; presence: PresenceView | null } {
  const state = deviceState(online, row.presence_at, now);
  if (state !== "booted") return { state, presence: null };
  const bootedAt = time(row.presence_booted_at);
  return {
    state,
    presence: {
      at: new Date(time(row.presence_at)!).toISOString(),
      bootedAt: bootedAt === null ? null : new Date(bootedAt).toISOString(),
      metrics: storedMetrics(row.presence_metrics),
    },
  };
}

/** The alert sampler's numbers from a presence report: CPU %, memory %, the fullest disk. */
export function presencePercentages(metrics: PresenceMetrics | null): { cpu: number | null; mem: number | null; disk: number | null; diskMount: string | null } {
  if (!metrics) return { cpu: null, mem: null, disk: null, diskMount: null };
  const mem = metrics.memTotalBytes && metrics.memUsedBytes != null
    ? (metrics.memUsedBytes / metrics.memTotalBytes) * 100 : null;
  let disk: number | null = null;
  let diskMount: string | null = null;
  for (const d of metrics.disks) {
    if (!d.totalBytes) continue;
    const pct = (d.usedBytes / d.totalBytes) * 100;
    if (disk === null || pct > disk) { disk = pct; diskMount = d.mount; }
  }
  return { cpu: metrics.cpuPercent, mem, disk, diskMount };
}

/** The SQL columns the listings select. */
export const PRESENCE_COLUMNS = "presence_at,presence_booted_at,presence_metrics";
