import crypto from "node:crypto";
import { db } from "./db.js";
import {
  createOperation, findByIdempotencyKey, getOperation, IdempotencyConflict, OperationFailed, operationSummary,
  requestHash, settleFailure, takeRestIdempotencyKey, transition, type AgentOperationStatus, type OperationRow,
} from "./operations.js";
import { actionRisk, type AgentAction, type SearchProgress, type UndoScope } from "./protocol.js";
import type { AgentHub } from "./relay.js";
import {
  callRelay,
  callRelayStream,
  connectedRelayForDevice,
  relayOnlineDeviceIds,
  regionalRelayEnabled,
} from "./relay-cluster.js";

export class DeviceRouter {
  constructor(private readonly hub: AgentHub) {}

  /** Ping round trip of a device connected to this gateway (null through a regional relay). */
  rttMs(deviceId: string): number | null {
    return this.hub.rttMs(deviceId);
  }

  async onlineStatuses(deviceIds: string[]) {
    const online = new Set<string>();
    for (const deviceId of deviceIds) {
      if (this.hub.isOnline(deviceId)) online.add(deviceId);
    }

    if (regionalRelayEnabled()) {
      const remote = await relayOnlineDeviceIds(
        deviceIds.filter((id) => !online.has(id)),
      );
      for (const id of remote) online.add(id);
    }
    return online;
  }

  async isOnline(deviceId: string) {
    if (this.hub.isOnline(deviceId)) return true;
    if (!regionalRelayEnabled()) return false;
    return (await relayOnlineDeviceIds([deviceId])).has(deviceId);
  }

  async request(
    deviceId: string,
    action: AgentAction,
    approvalToken?: string | null,
    signal?: AbortSignal,
    onProgress?: (progress: SearchProgress) => void,
    searchSessionId?: string,
    startPaused?: boolean,
    undoScope?: UndoScope,
  ) {
    // B03: an approved high-risk action becomes an operation (operations.ts),
    // wherever it comes from (app routes, scheduled tasks, direct API). The
    // MCP path calls requestOperation itself (idempotency, approval refund).
    // The operation journal reset (P6b) is the one high-risk action that is
    // not journaled: the journal is what it repairs (still a signed, one-use
    // approval of a person's click; the agent ignores an operation id for it).
    if (typeof approvalToken === "string" && approvalToken && actionRisk(action.kind) === "high" &&
        action.kind !== "operation_journal_reset") {
      const key = takeRestIdempotencyKey();
      const { data } = await this.requestOperation(deviceId, action, approvalToken, {
        organizationId: undoScope?.organizationId ?? null,
        requestedBy: undoScope?.actor ?? "system",
        undoScope,
        idempotencyKey: key,
        requestHash: key ? requestHash([undoScope?.actor ?? "system", deviceId, action]) : null,
      });
      return data;
    }
    return this.dispatch(deviceId, action, approvalToken, signal, onProgress, searchSessionId, startPaused, undoScope);
  }

  /**
   * B03: runs one approved operation and records its state. Resolves with the
   * agent's data (SUCCEEDED); otherwise throws OperationFailed carrying the
   * operation in its settled state (FAILED, UNKNOWN, NOT_EXECUTED_PROVEN,
   * or still ACCEPTED/RUNNING after a timeout). With an idempotency key that
   * already has an operation, nothing is sent: that operation is returned
   * (its stored result) or thrown (its state).
   */
  async requestOperation(deviceId: string, action: AgentAction, approvalToken: string, options: OperationRequest):
    Promise<{ operation: OperationRow; data: unknown; replayed: boolean }> {
    const organizationId = options.organizationId ?? await deviceOrganization(deviceId);
    if (!organizationId) throw Object.assign(new Error("device_not_found"), { phase: "not_sent" });
    if (options.idempotencyKey) {
      const existing = await findByIdempotencyKey(dbQuery, organizationId, options.idempotencyKey);
      if (existing) return replayOperation(existing, options.requestHash ?? null);
    }
    let operation: OperationRow;
    try {
      operation = await createOperation(dbQuery, {
        organizationId,
        deviceId,
        approvalRequestId: options.approvalRequestId ?? null,
        approvalNonce: approvalNonceOf(approvalToken),
        actionKind: action.kind,
        summary: options.summary ?? operationSummary(action),
        idempotencyKey: options.idempotencyKey ?? null,
        requestHash: options.requestHash ?? null,
        requestedBy: options.requestedBy,
        refundAction: options.approvalRequestId ? (options.refundAction ?? action) : null,
      });
    } catch (error) {
      if (error instanceof IdempotencyConflict) {
        await options.onIdempotentRace?.();
        return replayOperation(error.existing, options.requestHash ?? null);
      }
      throw error;
    }
    let data: unknown;
    try {
      data = await this.dispatch(deviceId, action, approvalToken, undefined, undefined, undefined, undefined,
        options.undoScope, operation.id);
    } catch (error) {
      // P6b: the agent refused because its journal is corrupt; the apps show it.
      if (error instanceof Error && /operation journal is corrupt/i.test(error.message)) {
        await dbQuery("update devices set operation_journal='corrupt' where id=$1", [deviceId]).catch(() => undefined);
      }
      const settled = await settleFailure(dbQuery, operation.id, error).catch(() => null);
      throw new OperationFailed(settled ?? operation, error);
    }
    const done = await transition(dbQuery, operation.id, "SUCCEEDED", { result: data })
      ?? await getOperation(dbQuery, organizationId, operation.id)
      ?? operation;
    return { operation: done, data, replayed: false };
  }

  /** B03: operation_status to a device on this node or through its regional relay. */
  async operationStatus(deviceId: string, operationId: string): Promise<AgentOperationStatus> {
    if (this.hub.isOnline(deviceId)) return this.hub.operationStatus(deviceId, operationId);
    if (!regionalRelayEnabled()) throw new Error("device-offline");
    const relay = await connectedRelayForDevice(deviceId);
    if (!relay) throw new Error("device-offline");
    const response = await callRelay<{ ok: boolean; status?: AgentOperationStatus; error?: string }>(
      relay.internalBaseUrl, "/internal/relay/operation-status", { deviceId, operationId });
    if (!response.ok || !response.status) throw new Error(response.error || "relay_request_failed");
    return response.status;
  }

  private async dispatch(
    deviceId: string,
    action: AgentAction,
    approvalToken?: string | null,
    signal?: AbortSignal,
    onProgress?: (progress: SearchProgress) => void,
    searchSessionId?: string,
    startPaused?: boolean,
    undoScope?: UndoScope,
    operationId?: string,
  ) {
    if (signal?.aborted) throw notSent("request_cancelled");
    if (this.hub.isOnline(deviceId)) {
      return this.hub.request(deviceId, action, approvalToken, signal, onProgress, searchSessionId,
        startPaused, undoScope, operationId);
    }
    if (!regionalRelayEnabled()) {
      throw notSent("device-offline");
    }

    const relay = await connectedRelayForDevice(deviceId);
    if (!relay) throw notSent("device-offline");

    if (signal?.aborted) throw new Error("request_cancelled");
    const requestId = crypto.randomUUID();
    // A separate signed cancellation request reaches the remote AgentHub.
    // Do not abort the original HTTP call: its native execution slot remains
    // occupied until the Agent acknowledges cancellation or times out.
    const onAbort = () => {
      void callRelay<{ ok: boolean }>(relay.internalBaseUrl, "/internal/relay/cancel", {
        deviceId, requestId,
      }).catch(() => {
        // Remote timeout/disconnection remains bounded by the original request.
      });
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (signal?.aborted) onAbort();
      const payload = {
        deviceId,
        requestId,
        action,
        ...(searchSessionId !== undefined ? { searchSessionId } : {}),
        ...(startPaused !== undefined ? { startPaused } : {}),
        ...(undoScope !== undefined ? { undoScope } : {}),
        ...(approvalToken !== undefined ? { approvalToken } : {}),
        ...(operationId !== undefined ? { operationId } : {}),
        ...(onProgress ? { streamProgress: true } : {}),
      };
      if (onProgress) {
        // Keep one signed HTTP request open while the remote Agent streams
        // progress. The final result is returned only after a complete frame.
        return callRelayStream<unknown>(
          relay.internalBaseUrl, "/internal/relay/request", payload, onProgress,
        );
      }
      const response = await callRelay<{
        ok: boolean;
        data?: unknown;
        error?: string;
      }>(relay.internalBaseUrl, "/internal/relay/request", payload);
      if (!response.ok) {
        throw new Error(response.error || "relay_request_failed");
      }
      return response.data;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async controlSearch(deviceId: string, searchSessionId: string, paused: boolean): Promise<boolean> {
    if (this.hub.isOnline(deviceId)) {
      return this.hub.controlSearch(deviceId, searchSessionId, paused);
    }
    if (!regionalRelayEnabled()) return false;
    const relay = await connectedRelayForDevice(deviceId);
    if (!relay) return false;
    const response = await callRelay<{ ok: boolean; accepted: boolean }>(
      relay.internalBaseUrl, "/internal/relay/search-control",
      { deviceId, searchSessionId, paused },
    );
    return response.ok && response.accepted;
  }

  async disconnect(deviceId: string) {
    if (this.hub.isOnline(deviceId)) {
      return this.hub.disconnect(deviceId);
    }
    if (!regionalRelayEnabled()) return false;

    const relay = await connectedRelayForDevice(deviceId);
    if (!relay) return false;

    const response = await callRelay<{
      ok: boolean;
      disconnected: boolean;
    }>(relay.internalBaseUrl, "/internal/relay/disconnect", { deviceId });
    return Boolean(response.ok && response.disconnected);
  }
}

const dbQuery = (text: string, values?: unknown[]) => db.query(text, values as unknown[]);

function notSent(message: string) {
  return Object.assign(new Error(message), { phase: "not_sent" as const });
}

export type OperationRequest = {
  /** Null: taken from the device. */
  organizationId: string | null;
  requestedBy: string;
  undoScope?: UndoScope | undefined;
  approvalRequestId?: string | null;
  /** The approved action to restore on NOT_EXECUTED_PROVEN (default: the action). */
  refundAction?: unknown;
  idempotencyKey?: string | null;
  requestHash?: string | null;
  summary?: string | null;
  /** The same idempotency key won a race: give back what this call consumed. */
  onIdempotentRace?: () => Promise<void>;
};

async function deviceOrganization(deviceId: string): Promise<string | null> {
  const found = await db.query<{ organization_id: string }>(
    "select organization_id from devices where id=$1 and revoked_at is null", [deviceId]);
  return found.rows[0]?.organization_id ?? null;
}

/** The nonce of a gateway-issued approval token (already verified by the caller). */
export function approvalNonceOf(token: string): string | null {
  try {
    const claim = JSON.parse(Buffer.from(token.split(".")[0] ?? "", "base64url").toString("utf8")) as { nonce?: unknown };
    return typeof claim.nonce === "string" && claim.nonce.length <= 128 ? claim.nonce : null;
  } catch {
    return null;
  }
}

/** An idempotent repeat: the stored result, or the operation's state as an error. Nothing is sent. */
export function replayOperation(existing: OperationRow, hash: string | null) {
  if (existing.request_hash && hash && existing.request_hash !== hash) {
    throw Object.assign(new Error("idempotency_key_reused"), { phase: "not_sent" as const });
  }
  if (existing.state === "SUCCEEDED") return { operation: existing, data: existing.result, replayed: true };
  throw Object.assign(new OperationFailed(existing,
    new Error(existing.state === "FAILED" ? existing.error ?? "operation_failed" : `operation_${existing.state.toLowerCase()}`)),
  { replayed: true });
}
