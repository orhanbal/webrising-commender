// AI device-removal proposals (docs/DEVICE_IDENTITY.md, "AI proposals").
//
// An AI client may PROPOSE removing a device record (device_remove_propose):
// typically an old record of a re-enrolled machine (supersededBy) or a
// machine that is gone. Nothing is removed then. A person with the admin role
// approves it in a WECOMMANDER app (a browser session or a signed-in app,
// never an MCP/OAuth client or an API token), exactly like an AI remediation
// (remediation.ts). On approval the gateway checks again that the device is
// still offline and revokes it with the normal revoke path.
//
//   PROPOSED → REMOVED | REJECTED | EXPIRED
//
// Only a device of the caller's account that is not revoked, not connected,
// and offline for more than 10 minutes (or listed with supersededBy) may be
// proposed. One open proposal per device: proposing again returns the open one.

import { z } from "zod";
import type { Principal } from "./auth.js";
import { roleAtLeast } from "./auth.js";
import { offlineTooLong } from "./device-update.js";
import { supersededBy, type IdentityRow } from "./device-identity.js";
import { uuidv7 } from "./operations.js";
import { humanApprover, proposer } from "./remediation.js";

export type Query = (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;

export const REMOVAL_STATES = ["PROPOSED", "REMOVED", "REJECTED", "EXPIRED"] as const;
export type RemovalState = (typeof REMOVAL_STATES)[number];

/** A proposal waits this long for a decision. */
export const REMOVAL_EXPIRES_DAYS = 7;
export const MAX_REASON = 1000;
/** Open proposals per workspace: an AI cannot flood the apps. */
export const MAX_OPEN_REMOVALS = 50;

export type RemovalRow = {
  id: string;
  organization_id: string;
  device_id: string;
  created_by: string;
  reason: string;
  state: RemovalState;
  decided_by: string | null;
  decided_at: Date | string | null;
  decision_reason: string | null;
  expires_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
  device_name?: string | null;
  device_hostname?: string | null;
  device_platform?: string | null;
  device_last_seen_at?: Date | string | null;
  device_revoked_at?: Date | string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function iso(value: Date | string | null | undefined) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Plain text: no control characters except new lines. */
export function plainReason(value: string) {
  return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "").trim();
}

export const proposeArgsSchema = z.object({
  deviceId: z.string().regex(UUID, "deviceId must be a device id from devices_list"),
  reason: z.string().min(1).max(MAX_REASON),
});

/** The MCP arguments (deviceId, or device_id / target as the other tools name it). */
export function parseProposeArgs(raw: unknown): { ok: true; deviceId: string; reason: string } | { ok: false; error: string; message: string } {
  const args = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const deviceId = args.deviceId ?? args.device_id ?? args.target;
  const parsed = proposeArgsSchema.safeParse({ deviceId, reason: typeof args.reason === "string" ? plainReason(args.reason) : args.reason });
  if (!parsed.success) {
    return { ok: false, error: "invalid_arguments",
      message: `give deviceId (from devices_list) and reason (plain text, 1-${MAX_REASON} characters)` };
  }
  return { ok: true, deviceId: parsed.data.deviceId.toLowerCase(), reason: parsed.data.reason };
}

/** The state as the apps and the AI see it: a PROPOSED row past its expiry is EXPIRED. */
export function effectiveState(row: Pick<RemovalRow, "state" | "expires_at">, now = Date.now()): RemovalState {
  if (row.state === "PROPOSED" && new Date(row.expires_at).getTime() <= now) return "EXPIRED";
  return row.state;
}

export function stateMessage(state: RemovalState): string {
  switch (state) {
    case "PROPOSED": return "Waiting for an admin to approve the removal in the WECOMMANDER app. Nothing has been removed.";
    case "REMOVED": return "An admin approved it; the device record was removed (revoked).";
    case "REJECTED": return "The person rejected this proposal. The device record stays.";
    case "EXPIRED": return "Nobody decided within 7 days. Nothing was removed; propose again if it is still needed.";
  }
}

export function removalView(row: RemovalRow, online?: boolean) {
  const state = effectiveState(row);
  return {
    id: row.id,
    deviceId: row.device_id,
    deviceName: row.device_name ?? null,
    hostname: row.device_hostname ?? null,
    platform: row.device_platform ?? null,
    lastSeenAt: iso(row.device_last_seen_at),
    ...(online === undefined ? {} : { online }),
    reason: row.reason,
    createdBy: row.created_by,
    state,
    createdAt: iso(row.created_at)!,
    expiresAt: iso(row.expires_at)!,
    decidedBy: row.decided_by,
    decidedAt: iso(row.decided_at),
    decisionReason: row.decision_reason,
    message: stateMessage(state),
  };
}

const COLUMNS = "p.id,p.organization_id,p.device_id,p.created_by,p.reason,p.state,p.decided_by,p.decided_at,p.decision_reason," +
  "p.expires_at,p.created_at,p.updated_at";
const SELECT = `select ${COLUMNS}, d.name as device_name, d.hostname as device_hostname, d.platform as device_platform,
         d.last_seen_at as device_last_seen_at, d.revoked_at as device_revoked_at
    from device_removal_proposals p
    join devices d on d.id=p.device_id and d.organization_id=p.organization_id`;

export async function getRemoval(q: Query, organizationId: string, id: string): Promise<RemovalRow | null> {
  if (!UUID.test(id)) return null;
  const rows = await q(`${SELECT} where p.organization_id=$1 and p.id=$2`, [organizationId, id.toLowerCase()]);
  return (rows.rows[0] as RemovalRow | undefined) ?? null;
}

/** Open proposals, then the decided ones of the last 30 days (newest first). */
export async function listRemovals(q: Query, organizationId: string, limit = 50) {
  const rows = await q(
    `${SELECT}
      where p.organization_id=$1
        and ((p.state='PROPOSED' and p.expires_at>now()) or p.updated_at > now() - interval '30 days')
      order by (p.state='PROPOSED' and p.expires_at>now()) desc, p.created_at desc, p.id desc
      limit $2`,
    [organizationId, limit],
  );
  return rows.rows as RemovalRow[];
}

export async function pendingRemovals(q: Query, organizationId: string) {
  const r = await q("select count(*)::int as n from device_removal_proposals where organization_id=$1 and state='PROPOSED' and expires_at>now()",
    [organizationId]);
  return Number(r.rows[0]?.n ?? 0);
}

/** Writes EXPIRED on rows past their expiry (one device, or the whole workspace). */
async function settleExpired(q: Query, organizationId: string, deviceId?: string) {
  await q(
    `update device_removal_proposals set state='EXPIRED', updated_at=now()
      where organization_id=$1 and state='PROPOSED' and expires_at<=now() and ($2::uuid is null or device_id=$2)`,
    [organizationId, deviceId ?? null],
  );
}

// ---- proposing (MCP) ------------------------------------------------------------

export type ProposeDeps = {
  query: Query;
  isOnline(deviceId: string): Promise<boolean>;
  onlineStatuses(deviceIds: string[]): Promise<Set<string>>;
  audit(deviceId: string | null, outcome: string, detail: Record<string, unknown>): Promise<void>;
  notify(row: RemovalRow): void;
  now?: () => number;
};

type Reply = { status: number; body: unknown };

/**
 * Why a device may not be proposed for removal, or null when it may: online
 * devices never, offline ones only after 10 minutes or as an old record.
 */
export function removalBlocker(device: { revoked_at?: unknown; last_seen_at?: Date | string | null }, online: boolean,
  superseded: boolean, now = Date.now()): { error: string; message: string } | null {
  if (device.revoked_at) return { error: "device_revoked", message: "this device record is already removed" };
  if (online) {
    return { error: "device_online",
      message: "this device is connected now; only a device record that is offline (for more than 10 minutes) or an old record of a re-enrolled machine (supersededBy) can be proposed for removal" };
  }
  if (!superseded && !offlineTooLong(false, device.last_seen_at ?? null, now)) {
    return { error: "device_recently_seen",
      message: "this device was seen in the last 10 minutes; it may only be restarting. Propose removal only when it has been offline longer, or when devices_list shows supersededBy" };
  }
  return null;
}

/** device_remove_propose: a PROPOSED row; never removes anything. */
export async function proposeRemoval(principal: Principal, raw: unknown, deps: ProposeDeps): Promise<Reply> {
  if (!roleAtLeast(principal, "operator")) return { status: 403, body: { error: "forbidden", required_role: "operator" } };
  const args = parseProposeArgs(raw);
  if (!args.ok) return { status: 400, body: { error: args.error, message: args.message } };
  const q = deps.query;
  const org = principal.organizationId;
  const now = deps.now?.() ?? Date.now();
  // The whole account: supersededBy compares a record with its twins.
  const devices = (await q(
    "select id,name,hostname,platform,created_at,last_seen_at,revoked_at,machine_key from devices where organization_id=$1",
    [org])).rows as (IdentityRow & { name: string })[];
  const device = devices.find((d) => d.id === args.deviceId);
  if (!device) return { status: 404, body: { error: "device_not_found", message: "no such device in this workspace" } };
  const online = await deps.isOnline(device.id);
  const onlineSet = await deps.onlineStatuses(devices.filter((d) => !d.revoked_at).map((d) => d.id));
  if (online) onlineSet.add(device.id);
  const superseded = supersededBy(devices, onlineSet, now).has(device.id);
  const blocked = removalBlocker(device, online, superseded, now);
  if (blocked) {
    await deps.audit(device.id, "denied", { error: blocked.error });
    return { status: 409, body: blocked };
  }
  await settleExpired(q, org, device.id);
  const open = (await q(`${SELECT} where p.organization_id=$1 and p.device_id=$2 and p.state='PROPOSED' and p.expires_at>now()`,
    [org, device.id])).rows[0] as RemovalRow | undefined;
  if (open) return { status: 200, body: proposedBody(open, true) };
  if (await pendingRemovals(q, org) >= MAX_OPEN_REMOVALS) {
    return { status: 429, body: { error: "too_many_open_proposals",
      message: `at most ${MAX_OPEN_REMOVALS} device removals may wait for a decision; ask an admin to decide the open ones first` } };
  }
  const id = uuidv7();
  // The partial unique index keeps one open proposal per device, also when two calls race.
  const inserted = await q(
    `insert into device_removal_proposals(id,organization_id,device_id,created_by,reason,state,expires_at)
     values($1,$2,$3,$4,$5,'PROPOSED',now() + ($6::int * interval '1 day'))
     on conflict do nothing returning id`,
    [id, org, device.id, proposer(principal), args.reason, REMOVAL_EXPIRES_DAYS],
  );
  if (!inserted.rowCount) {
    const raced = (await q(`${SELECT} where p.organization_id=$1 and p.device_id=$2 and p.state='PROPOSED'`, [org, device.id])).rows[0] as RemovalRow | undefined;
    if (raced) return { status: 200, body: proposedBody(raced, true) };
    return { status: 409, body: { error: "proposal_conflict", message: "try again" } };
  }
  const row = (await getRemoval(q, org, id))!;
  await deps.audit(device.id, "proposed", { proposalId: row.id, superseded });
  deps.notify(row);
  return { status: 200, body: proposedBody(row, false) };
}

function proposedBody(row: RemovalRow, deduplicated: boolean) {
  return {
    proposal_id: row.id,
    state: effectiveState(row),
    device_id: row.device_id,
    expires_at: iso(row.expires_at),
    ...(deduplicated ? { deduplicated: true } : {}),
    approval: "Waiting for an admin to approve in the WECOMMANDER app",
    message: (deduplicated ? "A removal of this device was already proposed and still waits; this is that proposal. " : "") +
      "Nothing has been removed. An admin sees the device, when it was last seen and your reason in the app and approves or rejects it there. " +
      "Use device_remove_status with this proposal_id to follow it.",
  };
}

// ---- deciding (REST, apps only) --------------------------------------------------

export const rejectBodySchema = z.object({ reason: z.string().max(500).optional() }).strict();

export type DecideDeps = {
  query: Query;
  isOnline(deviceId: string): Promise<boolean>;
  /** The normal revoke path (POST /api/devices/:id/revoke): revoke, disconnect, audit. */
  revoke(principal: Principal, deviceId: string, detail: Record<string, unknown>): Promise<boolean>;
};
export type DecideResult = Reply & { row?: RemovalRow };

export async function approveRemoval(principal: Principal, id: string, deps: DecideDeps): Promise<DecideResult> {
  if (!humanApprover(principal)) {
    return { status: 403, body: { error: "human_approval_required", message: "a device removal is approved only by a person in a WECOMMANDER app" } };
  }
  if (!roleAtLeast(principal, "admin")) return { status: 403, body: { error: "forbidden", requiredRole: "admin" } };
  const q = deps.query;
  const org = principal.organizationId;
  const row = await getRemoval(q, org, id);
  if (!row) return { status: 404, body: { error: "removal_not_found" } };
  const state = effectiveState(row);
  if (state === "EXPIRED") {
    await settleExpired(q, org, row.device_id);
    return { status: 409, body: { error: "removal_expired", state } };
  }
  if (state !== "PROPOSED") return { status: 409, body: { error: "removal_not_pending", state } };
  // Checked again now: the device may have come back since the AI proposed it.
  if (await deps.isOnline(row.device_id)) {
    return { status: 409, body: { error: "device_online", message: "this device connected again; it was not removed and the proposal still waits" } };
  }
  const claimed = await q(
    `update device_removal_proposals set state='REMOVED', decided_by=$3, decided_at=now(), updated_at=now()
      where id=$1 and organization_id=$2 and state='PROPOSED' and expires_at>now() returning id`,
    [row.id, org, principal.actor],
  );
  if (!claimed.rowCount) {
    const now = await getRemoval(q, org, id);
    return { status: 409, body: { error: now && effectiveState(now) === "EXPIRED" ? "removal_expired" : "removal_not_pending", state: now ? effectiveState(now) : null } };
  }
  if (!row.device_revoked_at) {
    const unclaim = () => q("update device_removal_proposals set state='PROPOSED', decided_by=null, decided_at=null, updated_at=now() where id=$1 and state='REMOVED'", [row.id]);
    let revoked: boolean;
    try {
      revoked = await deps.revoke(principal, row.device_id, { via: "device_removal", proposalId: row.id });
    } catch (error) {
      await unclaim().catch(() => undefined);
      throw error;
    }
    if (!revoked) {
      await unclaim();
      return { status: 404, body: { error: "device_not_found" } };
    }
  }
  const after = (await getRemoval(q, org, id))!;
  return { status: 200, body: { ok: true, item: removalView(after, false) }, row: after };
}

export async function rejectRemoval(principal: Principal, id: string, body: unknown, q: Query): Promise<DecideResult> {
  if (!humanApprover(principal)) {
    return { status: 403, body: { error: "human_approval_required", message: "a device removal is decided only by a person in a WECOMMANDER app" } };
  }
  if (!roleAtLeast(principal, "operator")) return { status: 403, body: { error: "forbidden", requiredRole: "operator" } };
  const parsed = rejectBodySchema.safeParse(body ?? {});
  if (!parsed.success) return { status: 400, body: { error: "invalid_request", message: "body is {reason?} (at most 500 characters)" } };
  const org = principal.organizationId;
  const row = await getRemoval(q, org, id);
  if (!row) return { status: 404, body: { error: "removal_not_found" } };
  const state = effectiveState(row);
  if (state === "EXPIRED") {
    await settleExpired(q, org, row.device_id);
    return { status: 409, body: { error: "removal_expired", state } };
  }
  const moved = await q(
    `update device_removal_proposals set state='REJECTED', decided_by=$3, decided_at=now(), decision_reason=$4, updated_at=now()
      where id=$1 and organization_id=$2 and state='PROPOSED' and expires_at>now() returning id`,
    [row.id, org, principal.actor, parsed.data.reason ? plainReason(parsed.data.reason).slice(0, 500) || null : null],
  );
  if (!moved.rowCount) return { status: 409, body: { error: "removal_not_pending", state } };
  const after = (await getRemoval(q, org, id))!;
  return { status: 200, body: { ok: true, item: removalView(after) }, row: after };
}

/** A device revoked some other way: its open proposals are done (REMOVED, by that person). */
export async function settleRemovedDevice(q: Query, organizationId: string, deviceId: string, actor: string) {
  await q(
    `update device_removal_proposals set state='REMOVED', decided_by=$3, decided_at=now(), updated_at=now()
      where organization_id=$1 and device_id=$2 and state='PROPOSED'`,
    [organizationId, deviceId, actor],
  );
}
