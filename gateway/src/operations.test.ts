// B03: the approved-operation state machine (operations.ts) against an
// in-memory table: transitions, refunds, idempotent repeats, reconciliation.
import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ??= "unit-test-control-key-0123456789-0123456789";
process.env.APPROVAL_SIGNING_SECRET ??= "unit-test-approval-secret-0123456789-01234";
const ops = await import("./operations.js");
const { replayOperation, approvalNonceOf } = await import("./device-router.js");
const { issueApproval } = await import("./security.js");
import type { OperationRow, OperationState, Query } from "./operations.js";

const ORG = "00000000-0000-4000-8000-00000000000a";
const DEV = "00000000-0000-4000-9000-000000000001";

type Row = OperationRow & { refund_action: unknown };

/** A tiny stand-in for the operations table and the statements operations.ts sends. */
function memoryDb() {
  const rows = new Map<string, Row>();
  const audits: Array<{ outcome: string; detail: any }> = [];
  const refunds: string[] = [];
  const nonceRefunds: string[] = [];
  const q: Query = async (text, values = []) => {
    const v = values as any[];
    if (text.includes("insert into operations")) {
      if (v[8] && [...rows.values()].some((r) => r.organization_id === v[1] && r.idempotency_key === v[8])) {
        throw Object.assign(new Error("duplicate key"), { code: "23505" });
      }
      const row: Row = {
        id: v[0], organization_id: v[1], device_id: v[2], ssh_target_id: v[3], approval_request_id: v[4],
        approval_nonce: v[5], action_kind: v[6], action_summary: v[7], idempotency_key: v[8], request_hash: v[9],
        state: v[10], result: null, error: null, requested_by: v[11], created_at: new Date(), updated_at: new Date(),
        finished_at: null, refund_action: v[12] === null ? null : JSON.parse(v[12]),
      };
      rows.set(row.id, row);
      return { rows: [row], rowCount: 1 };
    }
    if (text.includes("with previous as")) {
      const [id, from, to, result, error, deviceId, final] = v;
      const row = rows.get(id);
      if (!row || !from.includes(row.state) || (deviceId && row.device_id !== deviceId)) return { rows: [], rowCount: 0 };
      const previous_state = row.state;
      const previous_refund_action = row.refund_action;
      row.state = to;
      if (result !== null) row.result = JSON.parse(result);
      if (error !== null) row.error = error;
      if (final) { row.finished_at = new Date(); row.refund_action = null; }
      return { rows: [{ ...row, previous_state, previous_refund_action }], rowCount: 1 };
    }
    if (text.includes("insert into audit_logs")) {
      audits.push({ outcome: v[2], detail: JSON.parse(v[3]) });
      return { rows: [], rowCount: 1 };
    }
    if (text.includes("update approval_requests")) { refunds.push(v[0]); return { rows: [], rowCount: 1 }; }
    if (text.includes("update approvals")) { nonceRefunds.push(v[0]); return { rows: [], rowCount: 1 }; }
    if (text.includes("set idempotency_key=null")) return { rows: [], rowCount: 0 };
    if (text.includes("where organization_id=$1 and idempotency_key=$2")) {
      const found = [...rows.values()].filter((r) => r.organization_id === v[0] && r.idempotency_key === v[1]);
      return { rows: found, rowCount: found.length };
    }
    if (text.includes("state='APPROVED' and created_at")) {
      const found = [...rows.values()].filter((r) => r.state === "APPROVED" && Date.now() - r.created_at.getTime() > 5 * 60_000);
      return { rows: found, rowCount: found.length };
    }
    if (text.includes("ssh_target_id is not null")) return { rows: [], rowCount: 0 };
    if (text.includes("state='DISPATCHED' and device_id is not null")) {
      const found = [...rows.values()].filter((r) => r.state === "DISPATCHED" && r.device_id &&
        Date.now() - r.updated_at.getTime() > v[0] * 1000);
      return { rows: found, rowCount: found.length };
    }
    if (text.includes("d.capabilities ? 'operations'")) {
      const found = [...rows.values()].filter((r) => v[0].includes(r.device_id) &&
        (["ACCEPTED", "RUNNING", "UNKNOWN"].includes(r.state) ||
          (r.state === "DISPATCHED" && Date.now() - r.updated_at.getTime() > v[1] * 1000)));
      return { rows: found, rowCount: found.length };
    }
    if (text.startsWith("select") && text.includes("where id=$1")) {
      const row = rows.get(v[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    throw new Error("unexpected statement: " + text.slice(0, 80));
  };
  return { q, rows, audits, refunds, nonceRefunds };
}

async function newOperation(db: ReturnType<typeof memoryDb>, over: Partial<Parameters<typeof ops.createOperation>[1]> = {}) {
  return ops.createOperation(db.q, {
    organizationId: ORG, deviceId: DEV, actionKind: "process_exec", summary: "process_exec: command, 2 characters",
    requestedBy: "user:x", ...over,
  });
}

test("the state machine allows only the documented moves", () => {
  const allowed: Array<[OperationState, OperationState]> = [
    ["APPROVED", "DISPATCHED"], ["APPROVED", "NOT_EXECUTED_PROVEN"], ["APPROVED", "DENIED"],
    ["DISPATCHED", "ACCEPTED"], ["DISPATCHED", "UNKNOWN"], ["UNKNOWN", "ACCEPTED"], ["UNKNOWN", "NOT_EXECUTED_PROVEN"],
    ["ACCEPTED", "RUNNING"], ["RUNNING", "SUCCEEDED"], ["RUNNING", "FAILED"], ["RUNNING", "INTERRUPTED"],
    ["ACCEPTED", "SUCCEEDED"],
  ];
  for (const [from, to] of allowed) assert.ok(ops.canTransition(from, to), `${from} → ${to}`);
  const refused: Array<[OperationState, OperationState]> = [
    // Once it may have run, it can never become "proven not run".
    ["ACCEPTED", "NOT_EXECUTED_PROVEN"], ["RUNNING", "NOT_EXECUTED_PROVEN"], ["INTERRUPTED", "NOT_EXECUTED_PROVEN"],
    // Nothing goes backwards or leaves a final state.
    ["RUNNING", "ACCEPTED"], ["SUCCEEDED", "FAILED"], ["NOT_EXECUTED_PROVEN", "DISPATCHED"], ["UNKNOWN", "DISPATCHED"],
    ["APPROVED", "SUCCEEDED"], ["DENIED", "APPROVED"],
  ];
  for (const [from, to] of refused) assert.ok(!ops.canTransition(from, to), `${from} ↛ ${to}`);
  for (const state of ops.FINAL_STATES) assert.deepEqual(ops.NEXT[state], []);
  assert.deepEqual(ops.sourcesFor("NOT_EXECUTED_PROVEN").sort(), ["APPROVED", "DISPATCHED", "UNKNOWN"]);
});

test("operation ids are UUIDv7 in time order", () => {
  const a = ops.uuidv7(1_765_000_000_000);
  const b = ops.uuidv7(1_765_000_000_001);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(parseInt(a.replace(/-/g, "").slice(0, 12), 16), 1_765_000_000_000);
  assert.ok(a < b);
});

test("summaries never carry a command body or terminal input; results are masked and bounded", () => {
  const summary = ops.operationSummary({ kind: "process_exec", command: "curl -H 'Authorization: Bearer abc' x", runAs: "root" } as any);
  assert.equal(summary, "process_exec: command, 37 characters (root)");
  assert.ok(!ops.operationSummary({ kind: "terminal_input", sessionId: "s1", dataBase64: "cGFzc3dvcmQ9aHVudGVyMgo=" } as any).includes("cGFz"));
  assert.equal(ops.operationSummary({ kind: "process_kill", pid: 42 } as any), "process_kill: pid 42");
  assert.deepEqual(ops.storedResult({ stdout: "password=hunter2 ok" }), { stdout: "password=[REDACTED] ok" });
  // wsl.exe prints UTF-16: its NULs would make PostgreSQL refuse the row.
  assert.deepEqual(ops.storedResult({ stdout: "W\u0000S\u0000L\u0000" }), { stdout: "WSL" });
  const big = ops.storedResult({ stdout: "x".repeat(70_000) }) as { truncated: boolean; bytes: number };
  assert.equal(big.truncated, true);
  assert.ok(big.bytes > 64 * 1024);
});

test("not sent → NOT_EXECUTED_PROVEN, the approval request and token are given back, audited", async () => {
  const db = memoryDb();
  const op = await newOperation(db, { approvalRequestId: "req-1", approvalNonce: "nonce-1", refundAction: { kind: "process_exec", command: "id" } });
  const settled = await ops.settleFailure(db.q, op.id, Object.assign(new Error("device-offline"), { phase: "not_sent" }));
  assert.equal(settled?.state, "NOT_EXECUTED_PROVEN");
  assert.deepEqual(db.refunds, ["req-1"]);
  assert.deepEqual(db.nonceRefunds, ["nonce-1"]);
  assert.equal(db.rows.get(op.id)!.refund_action, null);
  assert.equal(db.audits[0]!.outcome, "not_executed_proven");
});

test("a timeout after dispatch → UNKNOWN, never a refund; ACCEPTED and RUNNING stay", async () => {
  const db = memoryDb();
  const dispatched = await newOperation(db, { approvalRequestId: "req-2", refundAction: { kind: "x" } });
  await ops.transition(db.q, dispatched.id, "DISPATCHED");
  assert.equal((await ops.settleFailure(db.q, dispatched.id, new Error("device-request-timeout")))?.state, "UNKNOWN");
  assert.deepEqual(db.refunds, []);
  assert.equal(db.audits.at(-1)!.outcome, "unknown");

  const running = await newOperation(db);
  await ops.transition(db.q, running.id, "DISPATCHED");
  await ops.transition(db.q, running.id, "RUNNING");
  assert.equal((await ops.settleFailure(db.q, running.id, new Error("device-disconnected")))?.state, "RUNNING");

  // Never dispatched (still APPROVED: the hub never won DISPATCHED) → proven.
  const approved = await newOperation(db);
  assert.equal((await ops.settleFailure(db.q, approved.id, new Error("relay_http_500")))?.state, "NOT_EXECUTED_PROVEN");
  // The agent answered with an error → FAILED (it refused or the action failed).
  const failed = await newOperation(db);
  await ops.transition(db.q, failed.id, "DISPATCHED");
  const agentError = Object.assign(new Error("exit 2"), { phase: "agent", code: "operation_failed" });
  assert.equal((await ops.settleFailure(db.q, failed.id, agentError))?.state, "FAILED");
  // "Already recorded" is not a verdict on this operation: UNKNOWN, reconciled later.
  const replayed = await newOperation(db);
  await ops.transition(db.q, replayed.id, "DISPATCHED");
  const recorded = Object.assign(new Error("already"), { phase: "agent", code: "operation_already_recorded" });
  assert.equal((await ops.settleFailure(db.q, replayed.id, recorded))?.state, "UNKNOWN");
});

test("a device's messages move only that device's operations, never backwards", async () => {
  const db = memoryDb();
  const op = await newOperation(db);
  await ops.transition(db.q, op.id, "DISPATCHED");
  assert.equal(await ops.transition(db.q, op.id, "ACCEPTED", { deviceId: "00000000-0000-4000-9000-0000000000ff" }), null);
  assert.equal((await ops.transition(db.q, op.id, "RUNNING", { deviceId: DEV }))?.state, "RUNNING");
  assert.equal(await ops.transition(db.q, op.id, "ACCEPTED", { deviceId: DEV, from: ["DISPATCHED", "UNKNOWN"] }), null);
  assert.equal((await ops.transition(db.q, op.id, "SUCCEEDED", { result: { ok: 1 } }))?.state, "SUCCEEDED");
  assert.equal(await ops.transition(db.q, op.id, "FAILED"), null);
  assert.deepEqual(db.rows.get(op.id)!.result, { ok: 1 });
});

test("the agent's journal answer moves an UNKNOWN operation; never_seen proves it did not run", async () => {
  const db = memoryDb();
  const states: Record<string, OperationState> = {};
  for (const answer of ["never_seen", "accepted", "running", "succeeded", "failed", "interrupted", "expired"] as const) {
    const op = await newOperation(db, { approvalRequestId: `req-${answer}`, refundAction: { kind: "x" } });
    await ops.transition(db.q, op.id, "DISPATCHED");
    await ops.transition(db.q, op.id, "UNKNOWN");
    await ops.applyAgentStatus(db.q, op.id, "UNKNOWN", { state: answer, result: { out: 1 }, error: "e" });
    states[answer] = db.rows.get(op.id)!.state;
  }
  assert.deepEqual(states, {
    never_seen: "NOT_EXECUTED_PROVEN", accepted: "ACCEPTED", running: "RUNNING", succeeded: "SUCCEEDED",
    failed: "FAILED", interrupted: "INTERRUPTED", expired: "UNKNOWN",
  });
  // Only the proven one gave its approval back.
  assert.deepEqual(db.refunds, ["req-never_seen"]);
  assert.ok(db.audits.some((a) => a.outcome === "interrupted" && a.detail.reason === "agent_restarted"));
});

test("reconciliation asks connected capable devices, leaves an unreachable one UNKNOWN, skips in-flight work", async () => {
  const db = memoryDb();
  const unknown = await newOperation(db, { approvalRequestId: "req-u", refundAction: { kind: "x" } });
  await ops.transition(db.q, unknown.id, "DISPATCHED");
  await ops.transition(db.q, unknown.id, "UNKNOWN");
  const running = await newOperation(db);
  await ops.transition(db.q, running.id, "DISPATCHED");
  await ops.transition(db.q, running.id, "RUNNING");
  const inflight = await newOperation(db);
  await ops.transition(db.q, inflight.id, "DISPATCHED");
  await ops.transition(db.q, inflight.id, "RUNNING");

  const asked: string[] = [];
  // Unreachable: nothing changes, no refund.
  await ops.reconcileOperations({
    query: db.q, onlineIds: () => [DEV], inflight: () => new Set([inflight.id]), requestTimeoutMs: 30_000,
    status: async (_d, id) => { asked.push(id); throw new Error("operation-status-timeout"); },
  });
  assert.deepEqual(asked.sort(), [unknown.id, running.id].sort());
  assert.equal(db.rows.get(unknown.id)!.state, "UNKNOWN");
  assert.deepEqual(db.refunds, []);

  // Reachable: the journal's answers.
  const moved = await ops.reconcileOperations({
    query: db.q, onlineIds: () => [DEV], inflight: () => new Set([inflight.id]), requestTimeoutMs: 30_000,
    status: async (_d, id) => (id === running.id ? { state: "succeeded", result: { exitCode: 0 } } : { state: "never_seen" }),
  }, DEV);
  assert.equal(moved.length, 2);
  assert.equal(db.rows.get(running.id)!.state, "SUCCEEDED");
  assert.deepEqual(db.rows.get(running.id)!.result, { exitCode: 0 });
  assert.equal(db.rows.get(unknown.id)!.state, "NOT_EXECUTED_PROVEN");
  assert.deepEqual(db.refunds, ["req-u"]);
  assert.equal(db.rows.get(inflight.id)!.state, "RUNNING");

  // Offline devices are not asked.
  asked.length = 0;
  await ops.reconcileOperations({ query: db.q, onlineIds: () => [], inflight: () => new Set(), requestTimeoutMs: 30_000,
    status: async (_d, id) => { asked.push(id); return { state: "never_seen" }; } });
  assert.deepEqual(asked, []);
});

test("idempotency: the same key returns the existing operation, a different call with it is refused", async () => {
  const db = memoryDb();
  const hash = ops.requestHash(["user:x", DEV, { kind: "process_exec", command: "id" }]);
  const first = await newOperation(db, { idempotencyKey: "mcp:k1", requestHash: hash });
  await assert.rejects(newOperation(db, { idempotencyKey: "mcp:k1", requestHash: hash }),
    (error: unknown) => error instanceof ops.IdempotencyConflict && error.existing.id === first.id);
  const found = await ops.findByIdempotencyKey(db.q, ORG, "mcp:k1");
  assert.equal(found?.id, first.id);

  // Still running: the repeat says so and sends nothing.
  await ops.transition(db.q, first.id, "DISPATCHED");
  assert.throws(() => replayOperation(found!, hash),
    (error: any) => error instanceof ops.OperationFailed && error.operationState === "DISPATCHED" && (error as any).replayed === true);
  // Finished: the stored result.
  await ops.transition(db.q, first.id, "SUCCEEDED", { result: { stdout: "uid=0" } });
  const done = await ops.findByIdempotencyKey(db.q, ORG, "mcp:k1");
  assert.deepEqual(replayOperation(done!, hash).data, { stdout: "uid=0" });
  // The same key for another call.
  assert.throws(() => replayOperation(done!, ops.requestHash(["user:x", DEV, { kind: "process_exec", command: "rm" }])),
    /idempotency_key_reused/);

  assert.equal(ops.validIdempotencyKey("abc-123"), "abc-123");
  assert.equal(ops.validIdempotencyKey("has space"), null);
  assert.equal(ops.validIdempotencyKey("x".repeat(201)), null);
  assert.equal(ops.idempotencyWindowMinutes("rpc:abc"), 10);
  assert.equal(ops.idempotencyWindowMinutes("mcp:abc"), 24 * 60);
});

test("REST Idempotency-Key is taken once per request", async () => {
  assert.equal(ops.takeRestIdempotencyKey(), null);
  await ops.withIdempotencyKey("k-1", async () => {
    assert.equal(ops.takeRestIdempotencyKey(), "rest:k-1");
    assert.equal(ops.takeRestIdempotencyKey(), null);
  });
});

test("the list filter and the API view", () => {
  assert.deepEqual(ops.parseListFilter(new URLSearchParams("state=UNKNOWN&limit=5")), { limit: 5, state: "UNKNOWN" });
  assert.deepEqual(ops.parseListFilter(new URLSearchParams("state=bogus")), { error: "invalid_state" });
  assert.deepEqual(ops.parseListFilter(new URLSearchParams("limit=500")), { error: "invalid_limit" });
  assert.deepEqual(ops.parseListFilter(new URLSearchParams("deviceId=x")), { error: "invalid_device_id" });
  const row = {
    id: "0193a1b2-0000-7000-8000-000000000001", organization_id: ORG, device_id: DEV, ssh_target_id: null,
    approval_request_id: null, approval_nonce: null, action_kind: "process_exec", action_summary: "process_exec",
    idempotency_key: null, request_hash: null, state: "UNKNOWN" as const, result: { a: 1 }, error: "no answer",
    requested_by: "user:x", created_at: new Date(0), updated_at: new Date(0), finished_at: null, device_name: "web-1",
  };
  const view = ops.operationView(row, false);
  assert.deepEqual(Object.keys(view).sort(), ["actionKind", "createdAt", "deviceId", "deviceName", "error", "finishedAt",
    "id", "requestedBy", "state", "summary", "targetKind", "updatedAt"]);
  assert.deepEqual(ops.operationView(row, true).result, { a: 1 });
  assert.match(ops.stateMessage("UNKNOWN"), /may have run.*new approval/);
  assert.match(ops.stateMessage("INTERRUPTED"), /partly run.*new approval/);
});

test("the approval nonce is read from a gateway token", () => {
  const { token, claim } = issueApproval(DEV, { kind: "process_exec", command: "id" } as any, 60);
  assert.equal(approvalNonceOf(token), claim.nonce);
  assert.equal(approvalNonceOf("garbage"), null);
});
