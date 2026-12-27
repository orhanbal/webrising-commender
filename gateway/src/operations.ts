// B03: approved operations and their delivery (docs/OPERATION_STATE_MACHINE.md).
//
// Every approval-gated high-risk agent action gets a row in `operations`
// (UUIDv7 id) that moves through a fixed state machine:
//
//   APPROVED → DISPATCHED → ACCEPTED → RUNNING → SUCCEEDED | FAILED | INTERRUPTED
//   APPROVED → NOT_EXECUTED_PROVEN        (never sent: the connection was gone)
//   DISPATCHED → UNKNOWN                  (timeout or disconnect, no answer)
//   UNKNOWN → ACCEPTED | RUNNING | SUCCEEDED | FAILED | INTERRUPTED (the agent's journal says)
//   UNKNOWN | DISPATCHED → NOT_EXECUTED_PROVEN (the agent never saw it and wrote a tombstone)
//
// The rule: when it cannot be proven that an operation did not run, nothing
// runs it again and no approval is given back. An approval is given back only
// on NOT_EXECUTED_PROVEN, and even then the client has to call again; UNKNOWN
// and INTERRUPTED need a new approval.
//
// Who writes what: the AgentHub that sends the request moves APPROVED →
// DISPATCHED (conditionally: only that update lets it send, so an operation
// already declared NOT_EXECUTED_PROVEN can never go out) and records the
// agent's accepted/running messages; the caller that waits for the result
// records the final state; the reconciler asks the agent (operation_status)
// about operations whose answer was lost.

import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentAction } from "./protocol.js";
import { redactSecrets } from "./security.js";

export const OPERATION_STATES = [
  "APPROVED", "DISPATCHED", "ACCEPTED", "RUNNING", "SUCCEEDED", "FAILED",
  "INTERRUPTED", "UNKNOWN", "NOT_EXECUTED_PROVEN", "DENIED",
] as const;
export type OperationState = (typeof OPERATION_STATES)[number];

export const FINAL_STATES: ReadonlySet<OperationState> = new Set([
  "SUCCEEDED", "FAILED", "INTERRUPTED", "NOT_EXECUTED_PROVEN", "DENIED",
]);

/** Allowed moves. Everything else is refused (the update matches no row). */
export const NEXT: Readonly<Record<OperationState, readonly OperationState[]>> = {
  APPROVED: ["DISPATCHED", "NOT_EXECUTED_PROVEN", "DENIED"],
  DISPATCHED: ["ACCEPTED", "RUNNING", "SUCCEEDED", "FAILED", "INTERRUPTED", "UNKNOWN", "NOT_EXECUTED_PROVEN"],
  UNKNOWN: ["ACCEPTED", "RUNNING", "SUCCEEDED", "FAILED", "INTERRUPTED", "NOT_EXECUTED_PROVEN"],
  ACCEPTED: ["RUNNING", "SUCCEEDED", "FAILED", "INTERRUPTED"],
  RUNNING: ["SUCCEEDED", "FAILED", "INTERRUPTED"],
  SUCCEEDED: [],
  FAILED: [],
  INTERRUPTED: [],
  NOT_EXECUTED_PROVEN: [],
  DENIED: [],
};

export function canTransition(from: OperationState, to: OperationState) {
  return NEXT[from].includes(to);
}

/** The states an operation may be in to move to `to`. */
export function sourcesFor(to: OperationState): OperationState[] {
  return OPERATION_STATES.filter((from) => canTransition(from, to));
}

/** A UUIDv7: 48-bit Unix milliseconds, version 7, variant 10, random rest. */
export function uuidv7(now = Date.now()): string {
  const bytes = crypto.randomBytes(16);
  let ms = BigInt(Math.max(0, Math.floor(now)));
  for (let i = 5; i >= 0; i--) {
    bytes[i] = Number(ms & 0xffn);
    ms >>= 8n;
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const MAX_RESULT_BYTES = 64 * 1024;

/** Secrets masked in every string, then at most 64 KiB (else only the size). */
export function storedResult(value: unknown): unknown {
  if (value === undefined) return null;
  const masked = maskStrings(value, 0);
  const text = JSON.stringify(masked) ?? "null";
  const bytes = Buffer.byteLength(text, "utf8");
  return bytes <= MAX_RESULT_BYTES ? masked : { truncated: true, bytes };
}

// PostgreSQL's jsonb cannot hold U+0000 ("unsupported Unicode escape
// sequence"), and Windows tools such as wsl.exe print UTF-16, whose NULs reach
// the result as text: drop them so the operation's result can be stored.
const NUL = /\u0000/g;

function maskStrings(value: unknown, depth: number): unknown {
  if (typeof value === "string") return redactSecrets(value.replace(NUL, ""));
  if (depth > 32 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => maskStrings(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k.replace(NUL, ""), maskStrings(v, depth + 1)]));
}

/**
 * What the operations list shows about an action: its kind and the
 * identifiers the audit log already keeps (a pid, a unit, a container, a
 * session), never a command body, file content or terminal input.
 */
export function operationSummary(action: AgentAction | { kind: string; [key: string]: unknown }): string {
  const a = action as Record<string, unknown>;
  const s = (key: string) => (typeof a[key] === "string" ? String(a[key]).slice(0, 120) : null);
  const n = (key: string) => (typeof a[key] === "number" ? String(a[key]) : null);
  const root = a.runAs === "root" ? " (root)" : "";
  let detail: string | null = null;
  switch (action.kind) {
    case "process_exec":
    case "task_start": {
      const command = s("command");
      detail = command === null ? null : `command, ${command.length} characters`;
      break;
    }
    case "terminal_input": {
      const data = s("dataBase64");
      detail = `session ${s("sessionId") ?? "?"}, input ${data ? Math.floor((data.length * 3) / 4) : 0} bytes`;
      break;
    }
    case "terminal_start": detail = null; break;
    case "terminal_stop": detail = `session ${s("sessionId") ?? "?"}`; break;
    case "task_cancel": detail = `task ${s("taskId") ?? "?"}`; break;
    case "process_kill": detail = `pid ${n("pid") ?? "?"}`; break;
    case "server_process_signal": detail = `pid ${n("pid") ?? "?"} ${s("signal") ?? ""}`.trim(); break;
    case "service_action": detail = `${s("action") ?? ""} ${s("unit") ?? s("name") ?? ""}`.trim(); break;
    case "docker_container_action": detail = `${s("action") ?? ""} ${s("container") ?? ""}`.trim(); break;
    case "machine_power": detail = `${s("action") ?? ""} ${s("deviceName") ?? ""}`.trim(); break;
    case "fs_delete": detail = s("path"); break;
    default: detail = s("path") ?? s("unit") ?? s("container") ?? null;
  }
  return redactSecrets(`${action.kind}${detail ? `: ${detail}` : ""}${root}`).slice(0, 300);
}

export type OperationRow = {
  id: string;
  organization_id: string;
  device_id: string | null;
  ssh_target_id: string | null;
  approval_request_id: string | null;
  approval_nonce: string | null;
  action_kind: string;
  action_summary: string;
  idempotency_key: string | null;
  request_hash: string | null;
  state: OperationState;
  result: unknown;
  error: string | null;
  requested_by: string;
  created_at: Date;
  updated_at: Date;
  finished_at: Date | null;
};

export type Query = (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;

const COLUMNS = `id,organization_id,device_id,ssh_target_id,approval_request_id,approval_nonce,action_kind,
  action_summary,idempotency_key,request_hash,state,result,error,requested_by,created_at,updated_at,finished_at`;

export type NewOperation = {
  organizationId: string;
  deviceId?: string | null;
  sshTargetId?: string | null;
  approvalRequestId?: string | null;
  approvalNonce?: string | null;
  actionKind: string;
  summary: string;
  idempotencyKey?: string | null;
  requestHash?: string | null;
  requestedBy: string;
  /** The approved action, kept only until the operation is final, so that
   *  NOT_EXECUTED_PROVEN can give the approval request back. */
  refundAction?: unknown;
  state?: "APPROVED" | "DISPATCHED";
};

export class IdempotencyConflict extends Error {
  constructor(readonly existing: OperationRow) {
    super("idempotency_key_in_use");
  }
}

export async function createOperation(q: Query, input: NewOperation): Promise<OperationRow> {
  try {
    const inserted = await q(
      `insert into operations(id,organization_id,device_id,ssh_target_id,approval_request_id,approval_nonce,
         action_kind,action_summary,idempotency_key,request_hash,state,requested_by,refund_action)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)
       returning ${COLUMNS}`,
      [uuidv7(), input.organizationId, input.deviceId ?? null, input.sshTargetId ?? null,
        input.approvalRequestId ?? null, input.approvalNonce ?? null, input.actionKind,
        input.summary.slice(0, 300), input.idempotencyKey ?? null, input.requestHash ?? null,
        input.state ?? "APPROVED", input.requestedBy.slice(0, 200),
        input.refundAction === undefined || input.refundAction === null ? null : JSON.stringify(input.refundAction)],
    );
    return inserted.rows[0] as OperationRow;
  } catch (error) {
    // The same idempotency key raced in: that operation stands.
    if ((error as { code?: string }).code === "23505" && input.idempotencyKey) {
      const existing = await findByIdempotencyKey(q, input.organizationId, input.idempotencyKey);
      if (existing) throw new IdempotencyConflict(existing);
    }
    throw error;
  }
}

export async function getOperation(q: Query, organizationId: string, id: string): Promise<OperationRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const found = await q(`select ${COLUMNS} from operations where id=$1 and organization_id=$2`, [id, organizationId]);
  return (found.rows[0] as OperationRow | undefined) ?? null;
}

/** Explicit keys stay bound for a day, keys derived from a JSON-RPC id for 10 minutes. */
export function idempotencyWindowMinutes(key: string) {
  return key.startsWith("rpc:") ? 10 : 24 * 60;
}

export async function findByIdempotencyKey(q: Query, organizationId: string, key: string): Promise<OperationRow | null> {
  // An expired binding is released, so a much later call with the same key is a new operation.
  await q(
    `update operations set idempotency_key=null
      where organization_id=$1 and idempotency_key=$2 and created_at < now() - ($3::int * interval '1 minute')`,
    [organizationId, key, idempotencyWindowMinutes(key)],
  );
  const found = await q(
    `select ${COLUMNS} from operations where organization_id=$1 and idempotency_key=$2`,
    [organizationId, key],
  );
  return (found.rows[0] as OperationRow | undefined) ?? null;
}

export function requestHash(parts: unknown[]): string {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** A client idempotency key: printable, at most 200 characters. */
export function validIdempotencyKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const key = value.trim();
  return key.length >= 1 && key.length <= 200 && /^[\x21-\x7e]+$/.test(key) ? key : null;
}

/** States that get an audit entry of their own (B03: the human must see them). */
const AUDITED: ReadonlySet<OperationState> = new Set(["UNKNOWN", "INTERRUPTED", "NOT_EXECUTED_PROVEN"]);

export type Transition = {
  result?: unknown;
  error?: string | null;
  /** Why (audit detail): timeout, disconnected, never_seen, not_sent, ... */
  reason?: string;
  /** Only an operation of this device moves (agent messages). */
  deviceId?: string;
  /** Only from these states (default: every state allowed by NEXT). */
  from?: OperationState[];
};

/**
 * Moves an operation to `to` if the state machine allows it from its current
 * state; returns the updated row, or null when it did not move (already
 * further along, final, or not this device's). Audits UNKNOWN, INTERRUPTED
 * and NOT_EXECUTED_PROVEN; NOT_EXECUTED_PROVEN gives the approval back.
 */
export async function transition(q: Query, id: string, to: OperationState, patch: Transition = {}): Promise<OperationRow | null> {
  const from = (patch.from ?? sourcesFor(to)).filter((state) => canTransition(state, to));
  if (!from.length) return null;
  const final = FINAL_STATES.has(to);
  const updated = await q(
    `with previous as (
       select id,state,refund_action from operations
        where id=$1 and state = any($2::text[]) and ($6::uuid is null or device_id=$6::uuid)
        for update
     )
     update operations o
        set state=$3,
            result=case when $4::jsonb is null then o.result else $4::jsonb end,
            error=coalesce($5,o.error),
            updated_at=now(),
            finished_at=case when $7::boolean then now() else o.finished_at end,
            refund_action=case when $7::boolean then null else o.refund_action end
       from previous
      where o.id=previous.id
      returning o.id,o.organization_id,o.device_id,o.ssh_target_id,o.approval_request_id,o.approval_nonce,
                o.action_kind,o.action_summary,o.idempotency_key,o.request_hash,o.state,o.result,o.error,
                o.requested_by,o.created_at,o.updated_at,o.finished_at,
                previous.state as previous_state,previous.refund_action as previous_refund_action`,
    [id, from, to, patch.result === undefined ? null : JSON.stringify(storedResult(patch.result)),
      patch.error === undefined || patch.error === null ? null : String(patch.error).slice(0, 2_000),
      patch.deviceId ?? null, final],
  );
  const row = updated.rows[0] as (OperationRow & { previous_state: OperationState; previous_refund_action: unknown }) | undefined;
  if (!row) return null;
  if (to === "NOT_EXECUTED_PROVEN") await refundApproval(q, row, row.previous_refund_action);
  if (AUDITED.has(to)) {
    await q(
      "insert into audit_logs(organization_id,actor,device_id,tool,risk,outcome,detail) values($1,'system',$2,'operation.state','high',$3,$4)",
      [row.organization_id, row.device_id, to.toLowerCase(), JSON.stringify({
        operationId: row.id, kind: row.action_kind, from: row.previous_state,
        ...(row.ssh_target_id ? { target: row.ssh_target_id } : {}),
        ...(patch.reason ? { reason: patch.reason } : {}),
      })],
    ).catch(() => undefined);
  }
  const { previous_state: _state, previous_refund_action: _refund, ...plain } = row;
  return plain as OperationRow;
}

/**
 * NOT_EXECUTED_PROVEN only: the consumed approval request becomes approved
 * again with its original action (while it has not expired), and a consumed
 * one-use approval token is usable again. Nothing runs by itself: the client
 * has to call again.
 */
async function refundApproval(q: Query, row: OperationRow, refundAction: unknown) {
  if (row.approval_request_id && refundAction) {
    await q(
      `update approval_requests
          set status='approved', consumed_at=null, action=$3::jsonb
        where id=$1 and organization_id=$2 and status='consumed' and expires_at>now()`,
      [row.approval_request_id, row.organization_id, JSON.stringify(refundAction)],
    );
  }
  if (row.approval_nonce) {
    await q(
      "update approvals set consumed_at=null where nonce=$1 and organization_id=$2 and expires_at>now()",
      [row.approval_nonce, row.organization_id],
    );
  }
}

/** What an MCP client or an app is told about a state that is not plain success or failure. */
export function stateMessage(state: OperationState): string {
  switch (state) {
    case "UNKNOWN":
      return "The device did not answer in time: the operation may have run. Check the device before doing anything else; a retry needs a new approval. operation_status with this operation_id shows what the device reports once it is reachable.";
    case "INTERRUPTED":
      return "The agent restarted while the operation was running: it may have partly run. Check the device; a retry needs a new approval.";
    case "NOT_EXECUTED_PROVEN":
      return "The operation did not run (proven: it never reached the device, or the device confirmed it never saw it and will refuse a late copy). The approval is kept; you can call again.";
    case "ACCEPTED":
    case "RUNNING":
    case "DISPATCHED":
      return "The operation reached the device and is still running or its answer is pending. Do not call it again: use operation_status with this operation_id to get the result.";
    case "APPROVED":
      return "The operation is about to be sent to the device.";
    case "DENIED":
      return "The operation was not approved.";
    case "FAILED":
      return "The operation failed on the device.";
    case "SUCCEEDED":
      return "The operation succeeded.";
  }
}

export type OperationView = {
  id: string;
  deviceId: string | null;
  deviceName: string | null;
  targetKind: "agent" | "ssh";
  actionKind: string;
  summary: string;
  state: OperationState;
  error: string | null;
  requestedBy: string;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  result?: unknown;
};

const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString());

export function operationView(row: OperationRow & { device_name?: string | null }, withResult: boolean): OperationView {
  return {
    id: row.id,
    deviceId: row.device_id ?? row.ssh_target_id,
    deviceName: row.device_name ?? null,
    targetKind: row.ssh_target_id ? "ssh" : "agent",
    actionKind: row.action_kind,
    summary: row.action_summary,
    state: row.state,
    error: row.error,
    requestedBy: row.requested_by,
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
    finishedAt: iso(row.finished_at),
    ...(withResult ? { result: row.result ?? null } : {}),
  };
}

export type ListFilter = { state?: OperationState; deviceId?: string; limit: number };

export function parseListFilter(params: URLSearchParams): ListFilter | { error: string } {
  const state = params.get("state");
  const deviceId = params.get("deviceId");
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? 50 : Number(rawLimit);
  if (state !== null && !(OPERATION_STATES as readonly string[]).includes(state)) return { error: "invalid_state" };
  if (deviceId !== null && !/^([0-9a-f-]{36}|ssh-[0-9a-f]{24})$/i.test(deviceId)) return { error: "invalid_device_id" };
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { error: "invalid_limit" };
  return {
    limit,
    ...(state ? { state: state as OperationState } : {}),
    ...(deviceId ? { deviceId: deviceId.toLowerCase() } : {}),
  };
}

export async function listOperations(q: Query, organizationId: string, filter: ListFilter) {
  const rows = await q(
    `select ${COLUMNS.split(",").map((c) => `o.${c.trim()}`).join(",")},
            coalesce(d.name, t.name) as device_name
       from operations o
       left join devices d on d.id=o.device_id and d.organization_id=o.organization_id
       left join connector_targets t on t.target_id=o.ssh_target_id and t.organization_id=o.organization_id
      where o.organization_id=$1
        and ($2::text is null or o.state=$2)
        and ($3::text is null or o.device_id::text=$3 or o.ssh_target_id=$3)
      order by o.created_at desc, o.id desc
      limit $4`,
    [organizationId, filter.state ?? null, filter.deviceId ?? null, filter.limit],
  );
  return rows.rows as Array<OperationRow & { device_name: string | null }>;
}

export async function getOperationWithName(q: Query, organizationId: string, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const rows = await q(
    `select ${COLUMNS.split(",").map((c) => `o.${c.trim()}`).join(",")},
            coalesce(d.name, t.name) as device_name
       from operations o
       left join devices d on d.id=o.device_id and d.organization_id=o.organization_id
       left join connector_targets t on t.target_id=o.ssh_target_id and t.organization_id=o.organization_id
      where o.organization_id=$1 and o.id=$2`,
    [organizationId, id],
  );
  return (rows.rows[0] as (OperationRow & { device_name: string | null }) | undefined) ?? null;
}

// ---- dispatch outcome --------------------------------------------------------

/** How a failed request ended, as AgentHub / the relay mark it. */
export type FailurePhase = "not_sent" | "agent" | undefined;

export function failurePhase(error: unknown): FailurePhase {
  const phase = (error as { phase?: unknown } | null)?.phase;
  return phase === "not_sent" || phase === "agent" ? phase : undefined;
}

/**
 * The final word of the caller that waited for a dispatched operation:
 * - not sent (proven) → NOT_EXECUTED_PROVEN (approval back);
 * - the agent answered with an error → FAILED (it refused or the action failed);
 * - otherwise (timeout, disconnect, relay error): still APPROVED means the hub
 *   never sent it → NOT_EXECUTED_PROVEN; DISPATCHED → UNKNOWN; ACCEPTED and
 *   RUNNING stay (the result is fetched from the journal later).
 */
export async function settleFailure(q: Query, id: string, error: unknown): Promise<OperationRow | null> {
  const message = error instanceof Error ? error.message : String(error);
  const phase = failurePhase(error);
  const code = (error as { code?: unknown } | null)?.code;
  if (phase === "not_sent") {
    return transition(q, id, "NOT_EXECUTED_PROVEN", { from: ["APPROVED", "DISPATCHED"], error: message, reason: "not_sent" });
  }
  if (phase === "agent" && code !== "operation_already_recorded") {
    return transition(q, id, "FAILED", { error: message });
  }
  const proven = await transition(q, id, "NOT_EXECUTED_PROVEN", { from: ["APPROVED"], error: message, reason: "not_dispatched" });
  if (proven) return proven;
  const unknown = await transition(q, id, "UNKNOWN", { from: ["DISPATCHED"], error: message, reason: message.slice(0, 80) });
  if (unknown) return unknown;
  return (await q(`select ${COLUMNS} from operations where id=$1`, [id])).rows[0] ?? null;
}

/** The error a caller sees for an operation that did not succeed. */
export class OperationFailed extends Error {
  readonly operationId: string;
  readonly operationState: OperationState;
  readonly code?: string;
  constructor(readonly operation: OperationRow, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.operationId = operation.id;
    this.operationState = operation.state;
    const code = (cause as { code?: unknown } | null)?.code;
    if (typeof code === "string") this.code = code;
  }
}

// ---- REST Idempotency-Key ----------------------------------------------------

type KeyHolder = { key: string | null };
const restKeys = new AsyncLocalStorage<KeyHolder>();

/** Runs an HTTP request with its Idempotency-Key header (app REST calls). */
export function withIdempotencyKey<T>(key: string | null, fn: () => Promise<T>): Promise<T> {
  return key ? restKeys.run({ key }, fn) : fn();
}

/** The request's key, once: a second operation in the same request has none. */
export function takeRestIdempotencyKey(): string | null {
  const holder = restKeys.getStore();
  if (!holder?.key) return null;
  const key = holder.key;
  holder.key = null;
  return `rest:${key}`;
}

// ---- reconciliation ------------------------------------------------------------

export type AgentOperationStatus = {
  state: "never_seen" | "accepted" | "running" | "succeeded" | "failed" | "interrupted" | "expired" | "error";
  result?: unknown;
  error?: string | null;
};

export type ReconcileDeps = {
  query: Query;
  /** Devices connected to this gateway node. */
  onlineIds: () => string[];
  /** Operations this node is waiting for right now (not to be asked about). */
  inflight: () => Set<string>;
  status: (deviceId: string, operationId: string) => Promise<AgentOperationStatus>;
  /** The relay request timeout (ms): a DISPATCHED operation older than this lost its answer. */
  requestTimeoutMs: number;
};

/**
 * One reconciliation pass (gateway start, an agent's hello, and every 30 s):
 * - APPROVED for more than 5 minutes: never sent → NOT_EXECUTED_PROVEN;
 * - DISPATCHED past the request timeout and not answered: UNKNOWN, unless the
 *   device is here to ask;
 * - SSH operations DISPATCHED for more than 15 minutes: UNKNOWN;
 * - for devices connected here that report the `operations` capability: ask
 *   operation_status about their DISPATCHED (stale), ACCEPTED, RUNNING and
 *   UNKNOWN operations of the last 6 days and move them by the answer.
 * An unreachable device leaves its operations as they are (UNKNOWN stays
 * UNKNOWN: no automatic refund, no re-run).
 */
export async function reconcileOperations(deps: ReconcileDeps, onlyDeviceId?: string) {
  const q = deps.query;
  const moved: Array<{ id: string; state: OperationState }> = [];
  const staleSeconds = Math.ceil(deps.requestTimeoutMs / 1000) + 15;
  const online = new Set(deps.onlineIds());
  const inflight = deps.inflight();

  if (!onlyDeviceId) {
    const neverSent = await q(
      "select id from operations where state='APPROVED' and created_at < now() - interval '5 minutes' limit 200",
    );
    for (const row of neverSent.rows) {
      if (inflight.has(row.id)) continue;
      const done = await transition(q, row.id, "NOT_EXECUTED_PROVEN", { from: ["APPROVED"], reason: "never_dispatched",
        error: "the gateway stopped before sending it" });
      if (done) moved.push({ id: done.id, state: done.state });
    }
    const sshLost = await q(
      `select id from operations where state='DISPATCHED' and ssh_target_id is not null
          and updated_at < now() - interval '15 minutes' limit 200`,
    );
    for (const row of sshLost.rows) {
      const done = await transition(q, row.id, "UNKNOWN", { from: ["DISPATCHED"], reason: "connector_no_answer",
        error: "the computer did not answer" });
      if (done) moved.push({ id: done.id, state: done.state });
    }
    const lost = await q(
      `select id,device_id from operations where state='DISPATCHED' and device_id is not null
          and updated_at < now() - ($1::int * interval '1 second') limit 200`,
      [staleSeconds],
    );
    for (const row of lost.rows) {
      if (inflight.has(row.id) || online.has(row.device_id)) continue;
      const done = await transition(q, row.id, "UNKNOWN", { from: ["DISPATCHED"], reason: "no_answer",
        error: "no answer from the device" });
      if (done) moved.push({ id: done.id, state: done.state });
    }
  }

  const devices = onlyDeviceId ? [onlyDeviceId].filter((id) => online.has(id)) : [...online];
  if (!devices.length) return moved;
  const open = await q(
    `select o.id,o.device_id,o.state
       from operations o join devices d on d.id=o.device_id
      where o.device_id = any($1::uuid[])
        and d.capabilities ? 'operations'
        and o.created_at > now() - interval '6 days'
        and (o.state in ('ACCEPTED','RUNNING','UNKNOWN')
             or (o.state='DISPATCHED' and o.updated_at < now() - ($2::int * interval '1 second')))
      order by o.created_at
      limit 100`,
    [devices, staleSeconds],
  );
  for (const row of open.rows as Array<{ id: string; device_id: string; state: OperationState }>) {
    if (inflight.has(row.id)) continue;
    let answer: AgentOperationStatus;
    try {
      answer = await deps.status(row.device_id, row.id);
    } catch {
      if (row.state === "DISPATCHED") {
        const done = await transition(q, row.id, "UNKNOWN", { from: ["DISPATCHED"], reason: "device_unreachable",
          error: "the device did not answer the status question" });
        if (done) moved.push({ id: done.id, state: done.state });
      }
      continue;
    }
    const done = await applyAgentStatus(q, row.id, row.state, answer);
    if (done) moved.push({ id: done.id, state: done.state });
  }
  return moved;
}

/** Moves an operation by what the agent's journal reports. */
export async function applyAgentStatus(q: Query, id: string, current: OperationState, answer: AgentOperationStatus) {
  switch (answer.state) {
    case "never_seen":
      return transition(q, id, "NOT_EXECUTED_PROVEN", { from: ["DISPATCHED", "UNKNOWN"], reason: "never_seen",
        error: "the device never received it and now refuses it" });
    case "accepted":
      return transition(q, id, "ACCEPTED", { from: ["DISPATCHED", "UNKNOWN"] });
    case "running":
      return transition(q, id, "RUNNING", { from: ["DISPATCHED", "UNKNOWN", "ACCEPTED"] });
    case "succeeded":
      return transition(q, id, "SUCCEEDED", { result: answer.result ?? null });
    case "failed":
      return transition(q, id, "FAILED", { error: answer.error ?? "the operation failed on the device" });
    case "interrupted":
      return transition(q, id, "INTERRUPTED", { reason: "agent_restarted",
        error: answer.error ?? "the agent restarted while it was running; it may have partly run" });
    default:
      // expired / error (a corrupt journal): nothing is proven.
      if (current === "DISPATCHED") {
        return transition(q, id, "UNKNOWN", { from: ["DISPATCHED"], reason: `status_${answer.state}`,
          error: answer.error ?? "the device could not say" });
      }
      return null;
  }
}
