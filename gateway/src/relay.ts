import crypto from "node:crypto";
import type WebSocket from "ws";
import { isNativeContentCheckpoint, isNativeFilenameCheckpoint } from "./search-checkpoint.js";
import { db } from "./db.js";
import { publishUpdateLine } from "./device-update.js";
import { parseMachineKey } from "./device-identity.js";
import type { AgentAction, AgentMessage, GatewayMessage, SearchProgress, UndoScope } from "./protocol.js";
import { transition, type AgentOperationStatus } from "./operations.js";

const dbQuery = (text: string, values?: unknown[]) => db.query(text, values as unknown[]);

/** An error raised before anything was sent to the agent (B03: proven not sent). */
function notSent(message: string) {
  return Object.assign(new Error(message), { phase: "not_sent" as const });
}

const OPERATION_STATUS_TIMEOUT_MS = 10_000;

const dropOperationResults = () =>
  process.env.NODE_ENV !== "production" && process.env.WECOMMANDER_TEST_FAULTS === "drop_operation_results";

// Agent liveness (ms). Overridable for tests; the stale window must exceed the
// agent's 20 s heartbeat interval.
const agentPingMs = () => Math.max(1000, Number(process.env.AGENT_PING_INTERVAL_MS) || 20_000);
const agentStaleMs = () => Math.max(agentPingMs() * 2, Number(process.env.AGENT_STALE_MS) || 65_000);

const MAX_PENDING_TOTAL = 1024;
const MAX_PENDING_PER_DEVICE = 64;

type Pending = {
  deviceId: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  abortCleanup?: () => void;
  onProgress?: ((progress: SearchProgress) => void) | undefined;
  signal?: AbortSignal | undefined;
  isSearch: boolean;
  searchSessionId?: string | undefined;
  control?: { paused: boolean; resolve: (ok: boolean) => void; timer: NodeJS.Timeout } | undefined;
  /** B03: the approved operation this request carries. */
  operationId?: string | undefined;
};

type StatusPending = {
  deviceId: string;
  operationId: string;
  resolve: (value: AgentOperationStatus) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export class AgentHub {
  private sockets = new Map<string, WebSocket>();
  /** Last WebSocket ping round trip per device, in ms (for the fleet view). */
  private rtts = new Map<string, number>();
  private ready = new Set<string>();
  private pending = new Map<string, Pending>();
  private statusPending = new Map<string, StatusPending>();
  readonly timeoutMs = Math.max(1_000, Number(process.env.AGENT_REQUEST_TIMEOUT_MS || 30_000));
  /** Called when a device said hello (B03: reconcile its operations). */
  onReady: ((deviceId: string) => void) | null = null;

  constructor(private readonly relayNodeId: string | null = null) {}

  /** B03: operations this node is waiting for an answer to. */
  inflightOperationIds(): Set<string> {
    const ids = new Set<string>();
    for (const pending of this.pending.values()) if (pending.operationId) ids.add(pending.operationId);
    return ids;
  }

  /** B03: asks the agent's operation journal about one operation. */
  operationStatus(deviceId: string, operationId: string): Promise<AgentOperationStatus> {
    const socket = this.sockets.get(deviceId);
    if (!this.ready.has(deviceId) || !socket || socket.readyState !== 1) {
      return Promise.reject(notSent("device-offline"));
    }
    if (this.statusPending.size >= MAX_PENDING_TOTAL) return Promise.reject(notSent("gateway-overloaded"));
    const requestId = crypto.randomUUID();
    return new Promise<AgentOperationStatus>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.statusPending.delete(requestId);
        reject(new Error("operation-status-timeout"));
      }, OPERATION_STATUS_TIMEOUT_MS);
      this.statusPending.set(requestId, { deviceId, operationId, resolve, reject, timer });
      const message: GatewayMessage = { type: "operation_status", requestId, operationId };
      socket.send(JSON.stringify(message), (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.statusPending.delete(requestId);
        reject(error);
      });
    });
  }

  /** The last measured ping round trip of a device connected here, or null. */
  rttMs(deviceId: string): number | null {
    return this.sockets.has(deviceId) ? this.rtts.get(deviceId) ?? null : null;
  }

  isOnline(deviceId: string) {
    return this.ready.has(deviceId);
  }

  onlineIds() {
    return [...this.ready];
  }

  private rejectPendingForDevice(deviceId: string, reason: string) {
    for (const [id, pending] of this.pending) {
      if (pending.deviceId !== deviceId) continue;
      clearTimeout(pending.timer);
      pending.abortCleanup?.();
      if (pending.control) {
        clearTimeout(pending.control.timer);
        pending.control.resolve(false);
      }
      pending.reject(new Error(reason));
      this.pending.delete(id);
    }
    for (const [id, pending] of this.statusPending) {
      if (pending.deviceId !== deviceId) continue;
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.statusPending.delete(id);
    }
  }

  disconnect(deviceId: string) {
    const socket = this.sockets.get(deviceId);
    if (!socket) return false;
    this.sockets.delete(deviceId);
    this.ready.delete(deviceId);
    this.rejectPendingForDevice(deviceId, "device-disconnected");
    void this.markDisconnected(deviceId);
    socket.close(4002, "operator-disconnect");
    return true;
  }

  private async markDisconnected(deviceId: string) {
    if (!this.relayNodeId) return;
    await db.query(
      `update devices
          set connected_relay_id=null
        where id=$1
          and connected_relay_id=$2`,
      [deviceId, this.relayNodeId],
    );
  }

  register(deviceId: string, socket: WebSocket) {
    const old = this.sockets.get(deviceId);
    if (old && old !== socket) {
      this.ready.delete(deviceId);
      this.rejectPendingForDevice(deviceId, "device-replaced");
      old.close(4001, "replaced");
    }

    this.sockets.set(deviceId, socket);
    this.ready.delete(deviceId);

    // Liveness: a proxy in between (e.g. Cloudflare) can keep this side of a
    // dead agent connection open indefinitely. Ping every interval and close
    // the socket when nothing (message, heartbeat or pong) arrived within the
    // stale window, so the device shows offline and calls fail fast.
    let lastActivity = Date.now();
    let pingAt = 0;
    this.rtts.delete(deviceId);
    const touch = () => { lastActivity = Date.now(); };
    const liveness = setInterval(() => {
      if (Date.now() - lastActivity > agentStaleMs()) {
        clearInterval(liveness);
        socket.terminate();
        return;
      }
      try { socket.ping(); pingAt = Date.now(); } catch { /* closing */ }
    }, agentPingMs());
    liveness.unref?.();
    socket.on("pong", () => {
      touch();
      if (pingAt && this.sockets.get(deviceId) === socket) this.rtts.set(deviceId, Date.now() - pingAt);
      pingAt = 0;
    });

    socket.on("message", (raw) => {
      touch();
      let message: AgentMessage;
      try {
        message = JSON.parse(raw.toString()) as AgentMessage;
      } catch {
        socket.close(1003, "invalid-json");
        return;
      }

      void this.onMessage(deviceId, socket, message).catch(() => {
        if (this.sockets.get(deviceId) === socket) {
          this.sockets.delete(deviceId);
          this.ready.delete(deviceId);
          this.rejectPendingForDevice(deviceId, "device-state-error");
          void this.markDisconnected(deviceId).catch(() => {});
        }
        socket.close(1011, "state-update-failed");
      });
    });

    socket.on("close", () => {
      clearInterval(liveness);
      if (this.sockets.get(deviceId) !== socket) return;
      this.sockets.delete(deviceId);
      this.ready.delete(deviceId);
      this.rejectPendingForDevice(deviceId, "device-disconnected");
      void this.markDisconnected(deviceId).catch(() => {});
      // A remote update in progress: the agent went away to restart.
      void db.query<{ organization_id: string; id: string; name: string | null }>(
        `update devices set update_stage='restarting', update_percent=85, update_progress_at=now()
          where id=$1 and update_stage in ('starting','downloading','installing')
          returning organization_id, id, name`,
        [deviceId],
      ).then((r) => {
        const row = r.rows[0];
        if (row) publishUpdateLine(row.organization_id, row, "restarting", { percent: 85 });
      }).catch(() => {});
    });
  }

  private async onMessage(deviceId: string, socket: WebSocket, message: AgentMessage) {
    if (this.sockets.get(deviceId) !== socket) return;

    if (message.type === "heartbeat") {
      if (this.relayNodeId) {
        await db.query(
          `update devices
              set last_seen_at=now(),
                  relay_last_seen_at=now(),
                  connected_relay_id=$2
            where id=$1`,
          [deviceId, this.relayNodeId],
        );
      } else {
        await db.query("update devices set last_seen_at=now() where id=$1", [deviceId]);
      }
      return;
    }

    if (message.type === "hello") {
      // root_capable: the machine owner allowed root on this machine
      // (install-linux.sh --allow-root) and sudo works for the agent. When the
      // ceiling is gone, a run_as=root setting falls back to user, audited.
      const rootCapable = message.rootCapable === true;
      // B03/P6b: the agent's operation journal health (null: an older agent).
      const operationJournal = message.operationJournal === "ok" || message.operationJournal === "corrupt"
        ? message.operationJournal : null;
      // Backfills the machine key of records enrolled before agents sent it
      // (docs/DEVICE_IDENTITY.md); an absent or invalid key keeps the stored one.
      const machineKey = parseMachineKey(message.machineKey);
      const updated = await db.query<{
        organization_id: string; previous_run_as: string; name: string | null;
        previous_stage: string | null; update_stage: string | null; update_from_version: string | null;
      }>(
        `with previous as (select run_as, update_stage from devices where id=$1)
         update devices
            set hostname=$2,
                platform=$3,
                update_requested_at=case when agent_version is distinct from $4 then null else update_requested_at end,
                -- Remote update progress: back with another version = done; the same
                -- version after a disconnect = still installing (a network blip).
                update_stage=case
                  when update_stage in ('waiting_app','starting','downloading','installing','restarting')
                       and agent_version is distinct from $4 then 'done'
                  when update_stage='restarting' then 'installing'
                  else update_stage end,
                update_percent=case
                  when update_stage in ('waiting_app','starting','downloading','installing','restarting')
                       and agent_version is distinct from $4 then 100
                  when update_stage='restarting' then 60
                  else update_percent end,
                update_progress_at=case
                  when update_stage in ('waiting_app','starting','downloading','installing','restarting') then now()
                  else update_progress_at end,
                -- An app's update request that waited for this device while it was
                -- offline (device-update.ts updateWaitsForDevice): the wait for the
                -- app on that computer starts again now that it is connected.
                update_started_at=case
                  when update_stage='waiting_app' and agent_version is not distinct from $4
                       and (last_seen_at is null or last_seen_at < now() - interval '10 minutes')
                       and update_started_at > now() - interval '24 hours' then now()
                  else update_started_at end,
                machine_key=coalesce($8, machine_key),
                -- A Store copy came back with a new version: its Store update is installed.
                store_update_available=case when app_store and agent_version is distinct from $4
                  then false else store_update_available end,
                agent_version=$4,
                capabilities=$5::jsonb,
                root_capable=$6,
                run_as=case when $6 then run_as else 'user' end,
                operation_journal=$7,
                last_seen_at=now()${this.relayNodeId ? `,
                relay_last_seen_at=now(),
                connected_relay_id=$9` : ""}
          where id=$1
          returning organization_id, (select run_as from previous) as previous_run_as, name,
                    (select update_stage from previous) as previous_stage, update_stage, update_from_version`,
        [
          deviceId,
          message.hostname,
          message.os,
          message.version,
          JSON.stringify(message.capabilities),
          rootCapable,
          operationJournal,
          machineKey,
          ...(this.relayNodeId ? [this.relayNodeId] : []),
        ],
      );
      const row = updated.rows[0];
      // Canlı Akış: a remote update finished (the agent is back with a new version).
      if (row && row.update_stage === "done" && row.previous_stage !== "done") {
        publishUpdateLine(row.organization_id, { id: deviceId, name: row.name }, "done",
          { from: row.update_from_version, to: message.version });
      }
      if (row && row.previous_run_as === "root" && !rootCapable) {
        await db.query(
          "insert into audit_logs(organization_id,actor,device_id,tool,risk,outcome,detail) values($1,'system',$2,'device.run_as','high','ceiling_removed',$3)",
          [row.organization_id, deviceId, JSON.stringify({ runAs: "user", reason: "agent_not_root_capable" })],
        );
      }
      if (this.sockets.get(deviceId) === socket && socket.readyState === 1) {
        this.ready.add(deviceId);
        try { this.onReady?.(deviceId); } catch { /* reconciliation never breaks a connection */ }
      }
      return;
    }

    // B03: the agent journaled the operation (accepted) or started it (running).
    // Recorded by operation id for this device only, from any earlier state
    // the state machine allows (a late message never moves it backwards).
    if (message.type === "operation_accepted" || message.type === "operation_running") {
      if (typeof message.operationId !== "string" || !/^[0-9a-f-]{36}$/i.test(message.operationId)) return;
      await transition(dbQuery, message.operationId,
        message.type === "operation_accepted" ? "ACCEPTED" : "RUNNING",
        message.type === "operation_accepted"
          ? { deviceId, from: ["DISPATCHED", "UNKNOWN"] }
          : { deviceId, from: ["DISPATCHED", "UNKNOWN", "ACCEPTED"] });
      return;
    }

    if (message.type === "operation_status") {
      const pending = this.statusPending.get(message.requestId);
      if (!pending || pending.deviceId !== deviceId || pending.operationId !== message.operationId) return;
      clearTimeout(pending.timer);
      this.statusPending.delete(message.requestId);
      const states = ["never_seen", "accepted", "running", "succeeded", "failed", "interrupted", "expired", "error"];
      if (typeof message.state !== "string" || !states.includes(message.state)) {
        pending.reject(new Error("invalid-operation-status"));
        return;
      }
      pending.resolve({
        state: message.state as AgentOperationStatus["state"],
        ...(message.result !== undefined ? { result: message.result } : {}),
        ...(typeof message.error === "string" ? { error: message.error.slice(0, 2_000) } : {}),
      });
      return;
    }

    if (message.type === "search_control_ack") {
      const pending = this.pending.get(message.requestId);
      const control = pending?.control;
      if (!pending || pending.deviceId !== deviceId || !pending.isSearch ||
          !control || control.paused !== message.paused) return;
      clearTimeout(control.timer);
      pending.control = undefined;
      control.resolve(true);
      return;
    }

    if (message.type === "search_progress") {
      const pending = this.pending.get(message.requestId);
      if (!pending || pending.deviceId !== deviceId || !pending.isSearch ||
          pending.signal?.aborted || !pending.onProgress) return;
      if (!Number.isSafeInteger(message.scannedEntries) || message.scannedEntries < 0 ||
          message.scannedEntries > 100_000 ||
          !Number.isSafeInteger(message.scannedBytes) || message.scannedBytes < 0 ||
          message.scannedBytes > 64 * 1024 * 1024 ||
          !Array.isArray(message.items) || message.items.length > 500 ||
          Buffer.byteLength(JSON.stringify(message.items), "utf8") > 1024 * 1024 ||
          (message.checkpoint !== undefined &&
            (!(isNativeFilenameCheckpoint(message.checkpoint) ||
                isNativeContentCheckpoint(message.checkpoint)) ||
             Buffer.byteLength(JSON.stringify(message), "utf8") > 1_100_000))) return;
      try { pending.onProgress(message); } catch { /* A progress observer cannot disrupt the native request. */ }
      return;
    }

    if (message.type === "result") {
      const pending = this.pending.get(message.requestId);
      if (!pending || pending.deviceId !== deviceId) return;
      // Test only (operations-e2e.mjs, never in production): an approved
      // operation's answer is lost on the way, so it must come from the journal.
      if (pending.operationId && dropOperationResults()) return;
      clearTimeout(pending.timer);
      pending.abortCleanup?.();
      if (pending.control) {
        clearTimeout(pending.control.timer);
        pending.control.resolve(false);
        pending.control = undefined;
      }
      this.pending.delete(message.requestId);
      if (message.ok) pending.resolve(message.data);
      // phase "agent": the agent answered (B03: refused or failed, not lost).
      else pending.reject(Object.assign(new Error(message.error.message), { code: message.error.code, phase: "agent" }));
    }
  }

  async controlSearch(deviceId: string, searchSessionId: string, paused: boolean): Promise<boolean> {
    const current = [...this.pending.entries()].find(([, req]) =>
      req.deviceId === deviceId && req.isSearch && req.searchSessionId === searchSessionId &&
      !req.signal?.aborted);
    if (!current) return false;
    const [requestId, pending] = current;
    const socket = this.sockets.get(deviceId);
    if (pending.control || !socket || socket.readyState !== 1 || !this.ready.has(deviceId)) {
      return false;
    }
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (pending.control?.timer === timer) pending.control = undefined;
        resolve(false);
      }, 2_000);
      pending.control = { paused, resolve, timer };
      const command: GatewayMessage = { type: "search_control", requestId, paused };
      socket.send(JSON.stringify(command), error => {
        if (error && pending.control?.timer === timer) {
          clearTimeout(timer);
          pending.control = undefined;
          resolve(false);
        }
      });
    });
  }

  request(deviceId: string, action: AgentAction, approvalToken?: string | null, signal?: AbortSignal,
    onProgress?: (progress: SearchProgress) => void, searchSessionId?: string,
    startPaused?: boolean, undoScope?: UndoScope, operationId?: string): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(notSent("request_cancelled"));
    if (this.pending.size >= MAX_PENDING_TOTAL) {
      return Promise.reject(notSent("gateway-overloaded"));
    }

    let devicePending = 0;
    for (const pending of this.pending.values()) {
      if (pending.deviceId === deviceId) devicePending += 1;
    }
    if (devicePending >= MAX_PENDING_PER_DEVICE) {
      return Promise.reject(notSent("device-request-limit"));
    }

    const socket = this.sockets.get(deviceId);
    if (!this.ready.has(deviceId) || !socket || socket.readyState !== 1) {
      return Promise.reject(notSent("device-offline"));
    }
    if (operationId) return this.requestOperation(deviceId, socket, action, approvalToken, undoScope, operationId);
    return this.send(deviceId, socket, action, approvalToken, signal, onProgress, searchSessionId,
      startPaused, undoScope);
  }

  /**
   * B03: APPROVED → DISPATCHED first; only the request that wins that update
   * sends, so an operation already declared NOT_EXECUTED_PROVEN (or sent by
   * someone else) never goes out. No cancel on timeout: the agent's journal
   * keeps the outcome and the reconciler asks for it.
   */
  private async requestOperation(deviceId: string, socket: WebSocket, action: AgentAction,
    approvalToken: string | null | undefined, undoScope: UndoScope | undefined, operationId: string) {
    const dispatched = await transition(dbQuery, operationId, "DISPATCHED", { deviceId, from: ["APPROVED"] });
    if (!dispatched) throw notSent("operation_not_dispatchable");
    if (this.sockets.get(deviceId) !== socket || !this.ready.has(deviceId) || socket.readyState !== 1) {
      throw notSent("device-offline");
    }
    return this.send(deviceId, socket, action, approvalToken, undefined, undefined, undefined, undefined,
      undoScope, operationId);
  }

  private send(deviceId: string, socket: WebSocket, action: AgentAction, approvalToken?: string | null,
    signal?: AbortSignal, onProgress?: (progress: SearchProgress) => void, searchSessionId?: string,
    startPaused?: boolean, undoScope?: UndoScope, operationId?: string) {
    const requestId = crypto.randomUUID();
    const message: GatewayMessage = {
      type: "request",
      requestId,
      action,
      ...(startPaused !== undefined ? { startPaused } : {}),
      ...(approvalToken !== undefined ? { approvalToken } : {}),
      ...(undoScope !== undefined ? { undoScope } : {}),
      ...(operationId !== undefined ? { operationId } : {}),
    };

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pending.get(requestId);
        pending?.abortCleanup?.();
        if (pending?.control) {
          clearTimeout(pending.control.timer);
          pending.control.resolve(false);
        }
        this.pending.delete(requestId);
        // An approved operation is not cancelled: it may already be running,
        // and its outcome is fetched from the agent's journal later (B03).
        if (!operationId) {
          try {
            const cancel: GatewayMessage = { type: "cancel", requestId };
            socket.send(JSON.stringify(cancel));
          } catch {}
        }
        reject(new Error("device-request-timeout"));
      }, this.timeoutMs);

      // Cancellation sends a protocol message but retains the in-flight slot
      // until the Agent acknowledges cooperative exit (or transport timeout).
      const onAbort = () => {
        if (!this.pending.has(requestId)) return;
        try {
          const cancel: GatewayMessage = { type: "cancel", requestId };
          socket.send(JSON.stringify(cancel));
        } catch {}
      };
      const abortCleanup = () => signal?.removeEventListener("abort", onAbort);
      this.pending.set(requestId, { deviceId, resolve, reject, timer, abortCleanup,
        signal, onProgress, searchSessionId, operationId,
        isSearch: action.kind === "fs_search" || action.kind === "text_search" });
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      socket.send(JSON.stringify(message), (error) => {
        if (!error) return;
        clearTimeout(timer);
        abortCleanup();
        const pending = this.pending.get(requestId);
        if (pending?.control) {
          clearTimeout(pending.control.timer);
          pending.control.resolve(false);
        }
        this.pending.delete(requestId);
        reject(error);
      });
      if (signal?.aborted) onAbort();
    });
  }
}
