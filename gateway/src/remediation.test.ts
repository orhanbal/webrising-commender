// P6b: remediation proposals (remediation.ts): validation and the tool
// allowlist, the stepsHash binding, the state machine, who may approve, and
// how one step is bound to its proposal when it runs.
import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ??= "unit-test-control-key-0123456789-0123456789";
process.env.APPROVAL_SIGNING_SECRET ??= "unit-test-approval-secret-0123456789-01234";
const r = await import("./remediation.js");
const { OperationFailed } = await import("./operations.js");
import type { Principal } from "./auth.js";
import type { ProposalRow } from "./remediation.js";

const DEV = "00000000-0000-4000-9000-000000000001";
const ORG = "00000000-0000-4000-8000-00000000000a";
const PID = "01900000-0000-7000-8000-000000000001";

const base = {
  device_id: DEV,
  title: "Restart nginx",
  diagnosis: "nginx is failed after a config reload; a restart brings it back.",
  steps: [{ tool: "service_action", args: { unit: "nginx.service", action: "restart" }, why: "nginx is failed" }],
};
const valid = (extra: Record<string, unknown> = {}) => r.validateProposal({ ...base, ...extra });
const errorOf = (extra: Record<string, unknown>) => {
  const out = valid(extra);
  assert.equal(out.ok, false, JSON.stringify(extra));
  return (out as { invalid: { error: string; step?: number; check?: number; message: string } }).invalid;
};

test("a valid proposal is normalized: defaults, risk and the canonical step form", () => {
  const out = valid({ target: DEV, verify: [{ kind: "service_active", args: { unit: "nginx.service" } }] });
  assert.equal(out.ok, true);
  const v = (out as { value: any }).value;
  assert.equal(v.deviceId, DEV);
  assert.equal(v.waitSeconds, 30);
  assert.equal(v.expiresMinutes, 24 * 60);
  assert.deepEqual(v.verify, [{ kind: "service_active", args: { unit: "nginx.service" }, expect: "active" }]);
  assert.equal(r.proposalRisk(v.steps), "medium");
});

test("only allowlisted remediation tools, never commands, terminals or file writes", () => {
  for (const tool of ["process_exec", "terminal_input", "terminal_start", "task_start", "fs_write", "fs_replace", "fs_move", "scheduled_task_create"]) {
    const invalid = errorOf({ steps: [{ tool, args: { command: "rm -rf /" }, why: "x" }] });
    assert.equal(invalid.error, "tool_not_allowed", tool);
    assert.equal(invalid.step, 0);
  }
  assert.deepEqual([...r.REMEDIATION_TOOLS].sort(), ["docker_container_action", "fs_delete", "machine_power", "process_kill",
    "scheduled_task_run_now", "server_cleanup_run", "server_process_signal", "server_restart_owner", "service_action"]);
});

test("step arguments are exact: unknown, missing and malformed arguments are refused with the step index", () => {
  assert.equal(errorOf({ steps: [{ tool: "service_action", args: { unit: "nginx.service", action: "restart", command: "x" }, why: "x" }] }).error,
    "invalid_step_arguments");
  assert.equal(errorOf({ steps: [{ tool: "service_action", args: { unit: "nginx.service" }, why: "x" }] }).error, "invalid_step_arguments");
  assert.equal(errorOf({ steps: [{ tool: "service_action", args: { unit: "-x.service", action: "restart" }, why: "x" }] }).error,
    "invalid_step_arguments");
  assert.equal(errorOf({ steps: [{ tool: "service_action", args: { unit: "sshd.service", action: "stop" }, why: "x" }] }).error,
    "protected_service");
  assert.equal(errorOf({ steps: [{ tool: "docker_container_action", args: { container: "web; rm -rf /", action: "restart" }, why: "x" }] }).error,
    "invalid_step_arguments");
  assert.equal(errorOf({ steps: [{ tool: "machine_power", args: { action: "shutdown", confirm_name: "web-1" }, why: "x" }] }).error,
    "invalid_step_arguments", "a remediation never shuts down");
  const second = errorOf({ steps: [base.steps[0], { tool: "process_kill", args: { pid: 1 }, why: "x" }] });
  assert.equal(second.error, "invalid_step_arguments");
  assert.equal(second.step, 1);
  assert.equal(errorOf({ steps: [{ tool: "service_action", args: { unit: "nginx.service", action: "restart" }, why: "" }] }).error, "invalid_step");
  assert.equal(errorOf({ steps: [{ tool: "service_action", args: { unit: "nginx.service", action: "restart" }, why: "x", device_id: DEV }] }).error,
    "invalid_step");
});

test("fs_delete: one path, no recursive delete of a root or a top-level folder; a restart is the last step", () => {
  for (const path of ["/", "/home", "C:\\", "C:\\Users", "/srv/../etc"]) {
    assert.equal(errorOf({ steps: [{ tool: "fs_delete", args: { path, recursive: true }, why: "x" }] }).error, "recursive_delete_too_broad", path);
  }
  assert.equal(valid({ steps: [{ tool: "fs_delete", args: { path: "/srv/app/tmp/cache", recursive: true }, why: "x" }] }).ok, true);
  assert.equal(valid({ steps: [{ tool: "fs_delete", args: { path: "/home" }, why: "x" }] }).ok, true, "a non-recursive delete is the agent's call");
  assert.equal(errorOf({ steps: [{ tool: "fs_delete", args: { path: ["/a", "/b"] }, why: "x" }] }).error, "invalid_step_arguments");
  assert.equal(errorOf({ steps: [
    { tool: "machine_power", args: { action: "restart", confirm_name: "web-1" }, why: "x" }, base.steps[0],
  ] }).error, "restart_must_be_last");
});

test("limits: 1-10 steps, 0-5 checks, title, diagnosis, wait and expiry; SSH targets are refused for now", () => {
  assert.equal(errorOf({ steps: [] }).error, "invalid_steps");
  assert.equal(errorOf({ steps: Array.from({ length: 11 }, () => base.steps[0]) }).error, "invalid_steps");
  assert.equal(errorOf({ verify: Array.from({ length: 6 }, () => ({ kind: "alert_resolved", args: { alert_id: DEV } })) }).error, "invalid_verify");
  assert.equal(errorOf({ title: "x".repeat(201) }).error, "invalid_title");
  assert.equal(errorOf({ diagnosis: "" }).error, "invalid_diagnosis");
  assert.equal(errorOf({ diagnosis: "x".repeat(4001) }).error, "invalid_diagnosis");
  assert.equal(errorOf({ wait_seconds: 601 }).error, "invalid_arguments");
  assert.equal(errorOf({ expires_minutes: 1 }).error, "invalid_arguments");
  assert.equal(errorOf({ device_id: "ssh-0123456789abcdef01234567" }).error, "ssh_target_not_supported");
  assert.equal(errorOf({ device_id: "nope" }).error, "device_id_required");
  assert.equal(errorOf({ approve: true }).error, "invalid_arguments");
  const check = errorOf({ verify: [{ kind: "shell", args: {} }] });
  assert.equal(check.error, "invalid_check");
  assert.equal(check.check, 0);
  assert.equal(errorOf({ verify: [{ kind: "service_active", args: { unit: "nginx.service" }, expect: "running" }] }).error, "invalid_check");
  assert.equal(errorOf({ verify: [{ kind: "metric_below", args: { metric: "disk", value: 5 } }] }).error, "invalid_check_arguments");
  const metric = valid({ verify: [{ kind: "metric_below", args: { metric: "cpu", value: 80 } }] });
  assert.equal((metric as any).value.verify[0].args.samples, 3);
});

test("stepsHash: canonical (key order does not matter) and bound to every step detail", () => {
  const a = [{ tool: "service_action" as const, args: { unit: "nginx.service", action: "restart" }, why: "w" }];
  const b = [{ why: "w", args: { action: "restart", unit: "nginx.service" }, tool: "service_action" as const }];
  assert.equal(r.stepsHash(a), r.stepsHash(b));
  assert.match(r.stepsHash(a), /^[0-9a-f]{64}$/);
  assert.notEqual(r.stepsHash(a), r.stepsHash([{ ...a[0]!, args: { unit: "nginx.service", action: "stop" } }]));
  assert.notEqual(r.stepsHash(a), r.stepsHash([{ ...a[0]!, why: "other" }]));
  assert.equal(r.canonicalJson({ b: [1, { d: 1, c: 2 }], a: null }), '{"a":null,"b":[1,{"c":2,"d":1}]}');
});

test("state machine: nothing runs without APPROVED, final states stay final", () => {
  assert.ok(r.canMove("PROPOSED", "APPROVED"));
  assert.ok(!r.canMove("PROPOSED", "RUNNING"), "never from a proposal straight to running");
  assert.ok(!r.canMove("REJECTED", "APPROVED"));
  assert.ok(!r.canMove("EXPIRED", "APPROVED"));
  assert.ok(r.canMove("RUNNING", "CANCELLED"));
  assert.ok(!r.canMove("VERIFYING", "RUNNING"), "never retried");
  for (const s of ["REJECTED", "EXPIRED", "SUCCEEDED", "FAILED", "PARTIAL", "VERIFY_FAILED", "CANCELLED"] as const) {
    assert.deepEqual(r.REMEDIATION_NEXT[s], [], s);
  }
});

const principal = (authKind: Principal["authKind"], extra: Partial<Principal> = {}): Principal =>
  ({ organizationId: ORG, actor: "x", role: "owner", global: false, authKind, ...extra });
const noDb = async () => { throw new Error("the database must not be reached"); };

test("only a person in an app approves: MCP/OAuth, API tokens and the control key get 403 before anything is read", async () => {
  const body = { stepsHash: "0".repeat(64) };
  for (const p of [principal("oauth", { userId: "u" }), principal("token"), principal("control"), principal("session"), principal("center")]) {
    const out = await r.approveProposal(noDb, p, PID, body);
    assert.equal(out.status, 403, p.authKind);
    assert.equal((out.body as any).error, "human_approval_required");
    const rejected = await r.rejectProposal(noDb, p, PID, {});
    assert.equal(rejected.status, 403);
  }
  assert.ok(r.humanApprover(principal("session", { userId: "u" })));
  assert.ok(r.humanApprover(principal("center", { userId: "u" })));
  const viewer = await r.approveProposal(noDb, principal("session", { userId: "u", role: "viewer" }), PID, body);
  assert.equal(viewer.status, 403);
  assert.equal((viewer.body as any).error, "forbidden");
  // Approving needs admin, like every other approval request; rejecting stays operator.
  const operator = await r.approveProposal(noDb, principal("center", { userId: "u", role: "operator" }), PID, body);
  assert.equal(operator.status, 403);
  assert.deepEqual(operator.body, { error: "forbidden", requiredRole: "admin" });
  const admin = await r.approveProposal(noDb, principal("center", { userId: "u", role: "admin" }), PID, { stepsHash: "nope" });
  assert.equal(admin.status, 400, "an admin person passes the role check");
  const operatorReject = await r.rejectProposal(noDb, principal("center", { userId: "u", role: "operator" }), PID, { reason: 5 });
  assert.equal(operatorReject.status, 400, "an operator person passes the reject role check");
  const bad = await r.approveProposal(noDb, principal("session", { userId: "u" }), PID, { stepsHash: "nope" });
  assert.equal(bad.status, 400);
});

test("proposing needs operator; it validates before touching the database", async () => {
  const viewer = await r.proposeRemediation(principal("oauth", { role: "viewer" }), base, { query: noDb, audit: async () => {}, notify: () => {} });
  assert.equal(viewer.status, 403);
  const audits: string[] = [];
  const bad = await r.proposeRemediation(principal("oauth"), { ...base, steps: [{ tool: "process_exec", args: {}, why: "x" }] },
    { query: noDb, audit: async (_d, outcome) => { audits.push(outcome); }, notify: () => {} });
  assert.equal(bad.status, 400);
  assert.equal((bad.body as any).error, "tool_not_allowed");
  assert.deepEqual(audits, ["error"]);
});

function row(extra: Partial<ProposalRow> = {}): ProposalRow {
  const steps = base.steps as ProposalRow["steps"];
  return {
    id: PID, organization_id: ORG, device_id: DEV, ssh_target_id: null, alert_id: null, created_by: "ai", title: "t",
    diagnosis: "d", risk: "medium", steps, verify: [], wait_seconds: 0, steps_hash: r.stepsHash(steps), state: "RUNNING",
    decided_by: "user:u", decided_at: new Date(), decision_reason: null, expires_at: new Date(Date.now() + 60_000),
    started_at: new Date(), finished_at: null, step_results: [], verify_results: [], error: null,
    created_at: new Date(), updated_at: new Date(), ...extra,
  };
}

test("a step runs as one operation bound to the proposal, the step index and its arguments", async () => {
  const calls: any[] = [];
  const query = async (text: string) => {
    if (text.includes("from devices")) return { rows: [{ name: "web-1", capabilities: ["machine-power"] }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const worker = new r.RemediationWorker({
    query,
    runOperation: async (deviceId, action, options) => {
      calls.push({ deviceId, action, options });
      return { operation: { id: "op-1", state: "SUCCEEDED" } as any, data: {}, replayed: false };
    },
    read: noDb, runScheduledTask: noDb as any, probeEndpoint: noDb as any, audit: async () => {}, notify: () => {},
  });
  const proposal = row();
  const out = await worker.runStep(proposal, 0, proposal.steps[0]!);
  assert.deepEqual(out, { state: "SUCCEEDED", operationId: "op-1", error: null });
  assert.equal(calls[0].deviceId, DEV);
  assert.deepEqual(calls[0].action, { kind: "service_action", unit: "nginx.service", action: "restart" });
  assert.equal(calls[0].options.idempotencyKey, `remediation:${PID}:0`);
  assert.match(calls[0].options.requestHash, /^[0-9a-f]{64}$/);
  assert.match(calls[0].options.requestedBy, /approved by user:u/);
  // Another index of the same proposal is another operation.
  await worker.runStep(proposal, 1, proposal.steps[0]!);
  assert.equal(calls[1].options.idempotencyKey, `remediation:${PID}:1`);
  assert.notEqual(calls[1].options.requestHash, calls[0].options.requestHash);
});

test("a step that fails or whose outcome is unknown reports the operation's state (the run stops on it)", async () => {
  const query = async () => ({ rows: [{ name: "web-1", capabilities: [] }], rowCount: 1 });
  for (const state of ["FAILED", "UNKNOWN", "INTERRUPTED", "NOT_EXECUTED_PROVEN"] as const) {
    const worker = new r.RemediationWorker({
      query,
      runOperation: async () => { throw new OperationFailed({ id: "op-2", state } as any, new Error("boom")); },
      read: noDb, runScheduledTask: noDb as any, probeEndpoint: noDb as any, audit: async () => {}, notify: () => {},
    });
    const out = await worker.runStep(row(), 0, row().steps[0]!);
    assert.equal(out.state, state);
    assert.equal(out.operationId, "op-2");
  }
});

test("verification checks read only and compare as asked", async () => {
  const query = async (text: string) => {
    if (text.includes("from alert_events")) return { rows: [{ state: "resolved" }], rowCount: 1 };
    if (text.includes("device_metric_samples")) return { rows: [{ v: 10 }, { v: 20 }, { v: 30 }], rowCount: 3 };
    return { rows: [], rowCount: 0 };
  };
  const reads: string[] = [];
  const worker = new r.RemediationWorker({
    query,
    runOperation: noDb as any,
    read: async (_d, action) => {
      reads.push(action.kind);
      if (action.kind === "service_list") return { items: [{ unit: "nginx.service", activeState: "active" }] };
      if (action.kind === "docker_containers_list") return { daemons: [{ daemon: "system", containers: [{ name: "web", id: "a".repeat(64), state: "exited" }] }] };
      return { disks: [{ mount: "/", usedPercent: 71.5 }] };
    },
    runScheduledTask: noDb as any,
    probeEndpoint: async () => ({ ok: false, error: "timeout" }),
    audit: async () => {}, notify: () => {},
  });
  const p = row();
  const at = new Date();
  assert.deepEqual(await worker.runCheck(p, { kind: "service_active", args: { unit: "nginx.service" }, expect: "active" }, at),
    { ok: true, observed: "activeState active" });
  assert.equal((await worker.runCheck(p, { kind: "container_running", args: { container: "web" }, expect: "running" }, at)).ok, false);
  assert.equal((await worker.runCheck(p, { kind: "container_running", args: { container: "web" }, expect: "stopped" }, at)).ok, true);
  assert.equal((await worker.runCheck(p, { kind: "disk_below", args: { mount: "/", percent: 80 }, expect: "below" }, at)).ok, true);
  assert.equal((await worker.runCheck(p, { kind: "disk_below", args: { mount: "/", percent: 70 }, expect: "below" }, at)).ok, false);
  assert.equal((await worker.runCheck(p, { kind: "endpoint_ok", args: { check_id: PID }, expect: "ok" }, at)).ok, false);
  assert.equal((await worker.runCheck(p, { kind: "alert_resolved", args: { alert_id: PID }, expect: "resolved" }, at)).ok, true);
  assert.equal((await worker.runCheck(p, { kind: "metric_below", args: { metric: "cpu", value: 50, samples: 3 }, expect: "below" }, at)).ok, true);
  assert.equal((await worker.runCheck(p, { kind: "metric_below", args: { metric: "cpu", value: 25, samples: 3 }, expect: "below" }, at)).ok, false);
  assert.equal((await worker.runCheck(p, { kind: "metric_below", args: { metric: "cpu", value: 50, samples: 5 }, expect: "below" }, at)).ok, false);
  assert.deepEqual(reads.filter((k) => !["service_list", "docker_containers_list", "health_snapshot"].includes(k)), [], "read-only actions only");
});

test("views: an expired PROPOSED row reads EXPIRED; results line up with steps", () => {
  const expired = row({ state: "PROPOSED", expires_at: new Date(Date.now() - 1000), step_results: [] });
  assert.equal(r.listView(expired).state, "EXPIRED");
  const done = r.detailView(row({ state: "FAILED", step_results: [{ state: "FAILED", operationId: "op", error: "no" }] }));
  assert.deepEqual(done.steps[0]!.result, { state: "FAILED", operationId: "op", error: "no" });
  assert.equal(done.stepsHash, r.stepsHash(base.steps as any));
  assert.equal(done.targetKind, "agent");
});

test("canApprove (list and detail) is the approve route's rule: an admin person in an app", () => {
  assert.equal(r.canApproveRemediation(principal("center", { userId: "u", role: "admin" })), true);
  assert.equal(r.canApproveRemediation(principal("session", { userId: "u", role: "owner" })), true);
  assert.equal(r.canApproveRemediation(principal("center", { userId: "u", role: "operator" })), false, "operators reject and cancel only");
  assert.equal(r.canApproveRemediation(principal("session", { userId: "u", role: "viewer" })), false);
  for (const p of [principal("oauth", { userId: "u" }), principal("token"), principal("control"), principal("center")]) {
    assert.equal(r.canApproveRemediation(p), false, p.authKind);
  }
});

test("the list filters by device (agent id or ssh id); a malformed one is refused", () => {
  const params = (s: string) => new URLSearchParams(s);
  assert.deepEqual(r.parseListFilter(params(`deviceId=${DEV.toUpperCase()}&limit=10`)), { limit: 10, deviceId: DEV });
  assert.deepEqual(r.parseListFilter(params("deviceId=ssh-0123456789abcdef01234567")), { limit: 50, deviceId: "ssh-0123456789abcdef01234567" });
  assert.deepEqual(r.parseListFilter(params("deviceId=nope")), { error: "invalid_device_id" });
  assert.equal("deviceId" in (r.parseListFilter(params("")) as object), false);
});

test("metric_below counts only samples read after the steps finished (database clock), not older ones", async () => {
  // A fake database: one proposal with one step and one metric_below check, and
  // samples before and after the moment the run moved to VERIFYING.
  const stepsDone = new Date("2026-12-13T10:00:00.000Z");
  const samples = [
    { at: new Date("2026-12-13T09:59:00.000Z"), cpu: 5 },   // before the steps: never counted
    { at: new Date("2026-12-13T09:59:30.000Z"), cpu: 5 },
    { at: stepsDone, cpu: 5 },                               // the same instant: not after
    { at: new Date("2026-12-13T10:00:20.000Z"), cpu: 95 },  // after: the fix did not help
    { at: new Date("2026-12-13T10:00:40.000Z"), cpu: 96 },
  ];
  let state = "APPROVED";
  let verifyResults: unknown = null;
  let metricSql = "";
  let metricSince: unknown = null;
  const proposal = (extra: Partial<ProposalRow> = {}) => row({
    state: state as ProposalRow["state"], wait_seconds: 30,
    verify: [{ kind: "metric_below", args: { metric: "cpu", value: 50, samples: 2 }, expect: "below" }], ...extra,
  });
  const query = async (text: string, values: unknown[] = []) => {
    if (text.includes("set state='RUNNING'")) { state = "RUNNING"; return { rows: [{ id: PID, organization_id: ORG }], rowCount: 1 }; }
    if (text.includes("select state from remediation_proposals")) return { rows: [{ state }], rowCount: 1 };
    if (text.includes("set step_results")) return { rows: [], rowCount: 1 };
    if (text.includes("set verify_results")) { verifyResults = JSON.parse(String(values[1])); return { rows: [], rowCount: 1 }; }
    if (text.includes("update remediation_proposals p")) {
      state = String(values[2]);
      // The VERIFYING move stamps updated_at=now() on the database clock.
      return { rows: [proposal({ state: state as ProposalRow["state"], updated_at: state === "VERIFYING" ? stepsDone : new Date() })], rowCount: 1 };
    }
    if (text.includes("device_metric_samples")) {
      metricSql = text;
      metricSince = values[2];
      const since = new Date(values[2] as Date).getTime();
      const strict = /\bat > \$3\b/.test(text);
      const hits = samples.filter((s) => (strict ? s.at.getTime() > since : s.at.getTime() >= since))
        .sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, Number(values[3]));
      return { rows: hits.map((s) => ({ v: s.cpu })), rowCount: hits.length };
    }
    if (text.includes("from devices")) return { rows: [{ name: "web-1", capabilities: [] }], rowCount: 1 };
    if (text.includes("from remediation_proposals p")) return { rows: [proposal()], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const slept: number[] = [];
  const worker = new r.RemediationWorker({
    query,
    runOperation: async () => ({ operation: { id: "op-1", state: "SUCCEEDED" } as any, data: {}, replayed: false }),
    read: noDb, runScheduledTask: noDb as any, probeEndpoint: noDb as any, audit: async () => {}, notify: () => {},
    // The wait does not really pass here: the cutoff must not come from "now minus the wait".
    sleep: async (ms) => { slept.push(ms); },
  });
  await worker.run(PID);
  assert.deepEqual(slept, [30_000]);
  assert.match(metricSql, /\bat > \$3\b/, "strictly after the steps finished");
  assert.equal(new Date(metricSince as Date).toISOString(), stepsDone.toISOString(), "the cutoff is when the steps finished");
  assert.deepEqual(verifyResults, [{ ok: false, observed: "max 96 over 2 samples" }]);
  assert.equal(state, "VERIFY_FAILED");

  // Only one sample after the steps: not enough, whatever the older ones said.
  samples.splice(4, 1);
  state = "APPROVED";
  await worker.run(PID);
  assert.deepEqual(verifyResults, [{ ok: false, observed: "only 1 of 2 samples since the steps ran" }]);
});
