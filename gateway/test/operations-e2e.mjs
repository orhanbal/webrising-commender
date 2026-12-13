// B03 (docs/OPERATION_STATE_MACHINE.md) with a real gateway and a real Rust
// agent: the approved-operation state machine and its delivery guarantee.
// Each scenario of the plan is its own step, with fault injection by killing
// processes by PID, dropping the relay socket and restarting the gateway:
//
//  1 not sent (agent gone)          → NOT_EXECUTED_PROVEN, approval back, runs on the explicit retry
//  2 accepted, then socket dropped  → ACCEPTED/RUNNING, no refund, result after reconnect
//  3 running, socket dropped        → RUNNING kept, finishes once, result later
//  4 answer lost after completion   → RUNNING, then SUCCEEDED with the journal's result, once
//  5 same idempotency key           → the existing operation, nothing runs again (MCP and REST)
//  6 gateway restart mid-operation  → state from the table, reconciled, runs once
//  7 agent restart mid-operation    → INTERRUPTED, no refund
//  8 token replay                   → gateway (consumed_at) and agent (nonce journal) refuse
//  + agent unreachable during reconciliation → UNKNOWN stays, no refund
//  + corrupt journal                → high-risk refused, policy_info says so, low-risk works
//
// It starts its own gateway (gateway/dist, port OPS_E2E_PORT, default 8797) on
// DATABASE_URL and its own agent (AGENT_BINARY or target/debug) with a private
// data directory. Loopback only; nothing real is restarted or shut down.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const apiKey = process.env.CONTROL_API_KEY;
if (!apiKey || !process.env.APPROVAL_SIGNING_SECRET) throw new Error("CONTROL_API_KEY and APPROVAL_SIGNING_SECRET are required");
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const port = Number(process.env.OPS_E2E_PORT || 8797);
const base = `http://127.0.0.1:${port}`;
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const gatewayDir = path.join(repoRoot, "gateway");
const agentBinary = process.env.AGENT_BINARY ||
  path.join(repoRoot, "target", "debug", process.platform === "win32" ? "webrising-commender.exe" : "webrising-commender");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wc-ops-e2e-"));
const dataHome = path.join(root, "data");
const work = path.join(root, "work");
fs.mkdirSync(dataHome);
fs.mkdirSync(work);
const config = path.join(root, "agent.json");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const headers = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
const REQUEST_TIMEOUT_MS = 4000;

let gateway = null;
let agent = null;
let gatewayLog = "";
let agentLog = "";
let deviceId = null;
let rpcId = 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, predicate, timeoutMs = 30_000, interval = 100) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) { last = error; }
    await sleep(interval);
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ""}`);
}

function startGateway(extraEnv = {}) {
  const child = spawn(process.execPath, ["dist/index.js"], {
    cwd: gatewayDir,
    env: {
      ...process.env, PORT: String(port), HOST: "127.0.0.1", PUBLIC_BASE_URL: base,
      AGENT_REQUEST_TIMEOUT_MS: String(REQUEST_TIMEOUT_MS), OPERATIONS_RECONCILE_INTERVAL_MS: "1000",
      SCHEDULED_TASKS_DISABLED: "true", NODE_ENV: "test", ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (c) => { gatewayLog = (gatewayLog + c).slice(-20_000); });
  child.stderr.on("data", (c) => { gatewayLog = (gatewayLog + c).slice(-20_000); });
  gateway = child;
  return until("gateway health", async () => (await fetch(`${base}/health`)).ok, 30_000, 200);
}
async function killGateway() {
  if (!gateway) return;
  const child = gateway;
  gateway = null;
  if (child.exitCode === null && child.signalCode === null) {
    process.kill(child.pid, "SIGKILL");
    await until("gateway exit", () => child.exitCode !== null || child.signalCode !== null, 5000, 20);
  }
}
function startAgent() {
  const child = spawn(agentBinary, ["--config", config, "run"], {
    env: { ...process.env, XDG_DATA_HOME: dataHome, RUST_LOG: "warn", WECOMMANDER_POWER_DRY_RUN: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (c) => { agentLog = (agentLog + c).slice(-20_000); });
  child.stderr.on("data", (c) => { agentLog = (agentLog + c).slice(-20_000); });
  agent = child;
  return child;
}
async function killAgent(signal = "SIGKILL") {
  if (!agent) return;
  const child = agent;
  agent = null;
  if (child.exitCode === null && child.signalCode === null) {
    process.kill(child.pid, signal);
    await until("agent exit", () => child.exitCode !== null || child.signalCode !== null, 5000, 20);
  }
}

async function api(route, method = "GET", body, extra = {}) {
  const response = await fetch(base + route, {
    method, headers: { ...headers, ...extra }, signal: AbortSignal.timeout(30_000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
async function online() {
  const devices = await api("/api/devices");
  return devices.body.items?.some((d) => d.id === deviceId && d.online);
}
async function capable() {
  const row = await pool.query("select capabilities ? 'operations' as ok from devices where id=$1", [deviceId]);
  return row.rows[0]?.ok === true;
}
async function mcp(name, args, meta) {
  const response = await api("/mcp", "POST", {
    jsonrpc: "2.0", id: ++rpcId, method: "tools/call",
    params: { name, arguments: { device_id: deviceId, ...args }, ...(meta ? { _meta: meta } : {}) },
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const result = response.body.result;
  return { isError: result.isError === true, body: JSON.parse(result.content[0].text), meta: result._meta };
}
/** process_exec with a human approval (approved in the table, as the approver's click would). */
async function approve(command, meta) {
  const first = await mcp("process_exec", { command }, meta);
  assert.equal(first.body.error, "approval_required", JSON.stringify(first.body));
  await pool.query("update approval_requests set status='approved', decided_by='e2e', decided_at=now() where id=$1",
    [first.body.approval_request_id]);
  return first.body.approval_request_id;
}
async function operation(id) {
  return (await pool.query("select * from operations where id=$1", [id])).rows[0];
}
async function operationFor(requestId) {
  return (await pool.query("select * from operations where approval_request_id=$1 order by created_at desc limit 1",
    [requestId])).rows[0];
}
async function requestStatus(id) {
  return (await pool.query("select status from approval_requests where id=$1", [id])).rows[0]?.status;
}
async function apiToken(organizationId, role) {
  const token = "wrc_" + crypto.randomBytes(36).toString("base64url");
  await pool.query("insert into api_tokens(organization_id,name,role,token_hash,created_by) values($1,$2,$3,$4,'operations-e2e')",
    [organizationId, `operations-e2e ${role}`, role, crypto.createHash("sha256").update(token).digest("hex")]);
  return { authorization: `Bearer ${token}` };
}
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0);
const marker = (name) => path.join(work, name);
const sh = (text) => text; // commands run through the agent's shell

async function step(name, fn) {
  const started = Date.now();
  await fn();
  console.log(`ok - ${name} (${Date.now() - started} ms)`);
}

try {
  await startGateway();
  const pairing = await api("/api/pairing", "POST", {});
  assert.equal(pairing.status, 201, JSON.stringify(pairing.body));
  const enrolled = spawnSync(agentBinary, ["--config", config, "enroll", "--control-url", base,
    "--pairing-code", pairing.body.pairingCode, "--allowed-root", work], {
    encoding: "utf8", env: { ...process.env, XDG_DATA_HOME: dataHome },
  });
  assert.equal(enrolled.status, 0, enrolled.stderr);
  deviceId = JSON.parse(fs.readFileSync(config, "utf8")).deviceId;
  const journalFile = path.join(dataHome, "webrising-commender", "approval-nonces", `${deviceId}.operations.log`);
  startAgent();
  await until("agent online", online);
  await until("operations capability", capable);

  await step("1 not sent: NOT_EXECUTED_PROVEN, approval back, the explicit retry runs once", async () => {
    const file = marker("s1");
    const command = sh(`echo s1 >> ${file}`);
    const requestId = await approve(command);
    await killAgent();
    await until("agent offline", async () => !(await online()));
    const failed = await mcp("process_exec", { command });
    assert.equal(failed.isError, true);
    assert.equal(failed.body.error, "device-offline");
    assert.equal(failed.body.state, "NOT_EXECUTED_PROVEN");
    assert.equal(failed.body.approval_request_id, requestId);
    assert.equal((await operation(failed.body.operation_id)).state, "NOT_EXECUTED_PROVEN");
    assert.equal(await requestStatus(requestId), "approved", "the approval is given back");
    assert.equal(lines(file), 0);
    startAgent();
    await until("agent online", online);
    const retried = await mcp("process_exec", { command });
    assert.equal(retried.isError, false, JSON.stringify(retried.body));
    assert.ok(retried.meta?.operationId);
    assert.equal((await operation(retried.meta.operationId)).state, "SUCCEEDED");
    assert.equal(await requestStatus(requestId), "consumed");
    assert.equal(lines(file), 1);
  });

  await step("2 accepted, then the socket drops: no refund, the result after reconnecting", async () => {
    const file = marker("s2");
    const command = sh(`sleep 2; echo s2 >> ${file}`);
    const requestId = await approve(command);
    const call = mcp("process_exec", { command });
    const op = await until("ACCEPTED/RUNNING", async () => {
      const row = await operationFor(requestId);
      return row && ["ACCEPTED", "RUNNING"].includes(row.state) ? row : null;
    }, 10_000, 20);
    const dropped = await api(`/api/devices/${deviceId}/disconnect`, "POST", {});
    assert.equal(dropped.body.disconnected, true);
    const failed = await call;
    assert.equal(failed.isError, true);
    assert.ok(["ACCEPTED", "RUNNING"].includes(failed.body.state), JSON.stringify(failed.body));
    assert.match(failed.body.message, /operation_status/);
    assert.equal(await requestStatus(requestId), "consumed", "no refund once the device has it");
    const done = await until("SUCCEEDED after reconnect", async () => {
      const row = await operation(op.id);
      return row.state === "SUCCEEDED" ? row : null;
    }, 30_000, 200);
    assert.match(JSON.stringify(done.result), /exitCode/);
    assert.equal(lines(file), 1);
    const status = await mcp("operation_status", { operation_id: op.id });
    assert.equal(status.body.state, "SUCCEEDED");
  });

  await step("3 running, the socket drops: RUNNING is kept, it finishes once, the result comes later", async () => {
    const file = marker("s3");
    const command = sh(`sleep 6; echo s3 >> ${file}`);
    const requestId = await approve(command);
    const call = mcp("process_exec", { command });
    const op = await until("RUNNING", async () => {
      const row = await operationFor(requestId);
      return row?.state === "RUNNING" ? row : null;
    }, 10_000, 20);
    await api(`/api/devices/${deviceId}/disconnect`, "POST", {});
    const failed = await call;
    assert.equal(failed.body.state, "RUNNING");
    await until("agent back", online);
    // Reconciled while it still runs: RUNNING, nothing re-run.
    await sleep(1500);
    assert.equal((await operation(op.id)).state, "RUNNING");
    assert.equal(lines(file), 0);
    await until("SUCCEEDED", async () => (await operation(op.id)).state === "SUCCEEDED", 30_000, 200);
    assert.equal(lines(file), 1);
    assert.equal(await requestStatus(requestId), "consumed");
  });

  await step("4 the answer is lost after completion: SUCCEEDED from the journal, no second run", async () => {
    await killGateway();
    await startGateway({ WECOMMANDER_TEST_FAULTS: "drop_operation_results" });
    await until("agent online", online);
    const file = marker("s4");
    const command = sh(`echo s4 >> ${file}; echo answer-from-journal`);
    const requestId = await approve(command);
    const lost = await mcp("process_exec", { command });
    assert.equal(lost.isError, true);
    assert.equal(lost.body.error, "device-request-timeout");
    assert.ok(["RUNNING", "ACCEPTED", "SUCCEEDED"].includes(lost.body.state), JSON.stringify(lost.body));
    const done = await until("SUCCEEDED", async () => {
      const row = await operation(lost.body.operation_id);
      return row.state === "SUCCEEDED" ? row : null;
    }, 20_000, 200);
    assert.match(JSON.stringify(done.result), /answer-from-journal/);
    assert.equal(lines(file), 1);
    assert.equal(await requestStatus(requestId), "consumed");
    await killGateway();
    await startGateway();
    await until("agent online", online);
  });

  await step("5 the same idempotency key: the existing operation, nothing runs again (MCP and REST)", async () => {
    const file = marker("s5");
    const command = sh(`echo s5 >> ${file}`);
    const key = `e2e-${crypto.randomUUID()}`;
    await approve(command, { idempotencyKey: key });
    const first = await mcp("process_exec", { command }, { idempotencyKey: key });
    assert.equal(first.isError, false, JSON.stringify(first.body));
    // The repeat returns the first operation; nothing is sent.
    const second = await mcp("process_exec", { command }, { idempotencyKey: key });
    assert.equal(second.isError, false);
    assert.equal(second.meta.replayed, true);
    assert.equal(second.meta.operationId, first.meta.operationId);
    assert.equal(lines(file), 1);
    const rows = await pool.query("select count(*)::int as n from operations where idempotency_key=$1", [`mcp:${key}`]);
    assert.equal(rows.rows[0].n, 1);
    // Another call under the same key is refused, nothing runs.
    const other = await mcp("process_exec", { command: sh(`echo other >> ${file}`) }, { idempotencyKey: key });
    assert.equal(other.body.error, "idempotency_key_reused");
    assert.equal(lines(file), 1);

    // REST: Idempotency-Key on the direct API (a one-use approval token).
    const restFile = marker("s5-rest");
    const action = { kind: "process_exec", command: `echo rest >> ${restFile}` };
    const token = await api("/api/approvals", "POST", { deviceId, action });
    assert.equal(token.status, 201, JSON.stringify(token.body));
    const restKey = { "idempotency-key": `rest-${crypto.randomUUID()}` };
    const run1 = await api("/api/device/request", "POST", { deviceId, action, approvalToken: token.body.approvalToken }, restKey);
    assert.equal(run1.status, 200, JSON.stringify(run1.body));
    const run2 = await api("/api/device/request", "POST", { deviceId, action, approvalToken: token.body.approvalToken }, restKey);
    assert.equal(run2.status, 200, JSON.stringify(run2.body));
    assert.equal(run2.body.replayed, true);
    assert.equal(lines(restFile), 1);
    const restOther = await api("/api/device/request", "POST",
      { deviceId, action: { kind: "process_exec", command: "echo x" }, approvalToken: token.body.approvalToken }, restKey);
    assert.equal(restOther.status, 409);
    assert.equal(restOther.body.error, "idempotency_key_reused");
  });

  await step("6 the gateway restarts mid-operation: the state survives, reconciled, it ran once", async () => {
    const file = marker("s6");
    const command = sh(`sleep 3; echo s6 >> ${file}`);
    const requestId = await approve(command);
    const call = mcp("process_exec", { command }).catch((error) => ({ lost: String(error) }));
    const op = await until("RUNNING", async () => {
      const row = await operationFor(requestId);
      return row?.state === "RUNNING" ? row : null;
    }, 10_000, 20);
    await killGateway();
    await call;
    assert.equal((await operation(op.id)).state, "RUNNING", "the table keeps the state");
    await startGateway();
    await until("agent online", online);
    await until("SUCCEEDED", async () => (await operation(op.id)).state === "SUCCEEDED", 30_000, 200);
    assert.equal(lines(file), 1);
    assert.equal(await requestStatus(requestId), "consumed");
  });

  await step("7 the agent restarts mid-operation: INTERRUPTED, no refund, a retry needs a new approval", async () => {
    const command = sh("sleep 20");
    const requestId = await approve(command);
    const call = mcp("process_exec", { command });
    const op = await until("RUNNING", async () => {
      const row = await operationFor(requestId);
      return row?.state === "RUNNING" ? row : null;
    }, 10_000, 20);
    await killAgent();
    const failed = await call;
    assert.equal(failed.body.state, "RUNNING");
    startAgent();
    await until("agent online", online);
    const interrupted = await until("INTERRUPTED", async () => {
      const row = await operation(op.id);
      return row.state === "INTERRUPTED" ? row : null;
    }, 20_000, 200);
    assert.match(interrupted.error, /partly run/);
    assert.equal(await requestStatus(requestId), "consumed", "never a refund for INTERRUPTED");
    const status = await mcp("operation_status", { operation_id: op.id });
    assert.match(status.body.message, /new approval/);
    const audit = await pool.query("select 1 from audit_logs where tool='operation.state' and outcome='interrupted' and detail like $1",
      [`%${op.id}%`]);
    assert.equal(audit.rowCount, 1);
    // The same call now asks for a new approval.
    const again = await mcp("process_exec", { command });
    assert.equal(again.body.error, "approval_required");
  });

  await step("8 a used approval token is refused by the gateway and, bypassing it, by the agent", async () => {
    const file = marker("s8");
    const action = { kind: "process_exec", command: `echo s8 >> ${file}` };
    const token = (await api("/api/approvals", "POST", { deviceId, action })).body.approvalToken;
    const ran = await api("/api/device/request", "POST", { deviceId, action, approvalToken: token });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    const again = await api("/api/device/request", "POST", { deviceId, action, approvalToken: token });
    assert.equal(again.status, 403);
    assert.equal(again.body.error, "approval_required");
    // A copy that gets past the gateway (its record cleared as if bypassed):
    // the agent's own nonce journal refuses it.
    const nonce = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8")).nonce;
    await pool.query("update approvals set consumed_at=null where nonce=$1", [nonce]);
    const bypass = await api("/api/device/request", "POST", { deviceId, action, approvalToken: token });
    assert.equal(bypass.status, 422);
    assert.match(bypass.body.error, /already used/);
    assert.equal(bypass.body.operationState, "FAILED");
    assert.equal(lines(file), 1);
  });

  await step("+ the agent is unreachable during reconciliation: UNKNOWN stays, no refund", async () => {
    const file = marker("sx");
    const command = sh(`echo sx >> ${file}`);
    const requestId = await approve(command);
    process.kill(agent.pid, "SIGSTOP");
    try {
      const lost = await mcp("process_exec", { command });
      assert.equal(lost.body.error, "device-request-timeout");
      assert.equal(lost.body.state, "UNKNOWN");
      assert.match(lost.body.message, /may have run.*new approval/);
      // Reconciliation keeps asking and gets no answer: still UNKNOWN, no refund.
      await sleep(3000);
      assert.equal((await operation(lost.body.operation_id)).state, "UNKNOWN");
      assert.equal(await requestStatus(requestId), "consumed");
      const listed = await api(`/api/operations?state=UNKNOWN&deviceId=${deviceId}`);
      assert.ok(listed.body.items.some((item) => item.id === lost.body.operation_id && item.deviceName));
      assert.equal(lines(file), 0);
      process.kill(agent.pid, "SIGCONT");
      // It was delivered: the agent runs it now and the journal says so.
      await until("reconciled", async () => (await operation(lost.body.operation_id)).state === "SUCCEEDED", 40_000, 200);
      assert.equal(lines(file), 1);
      assert.equal(await requestStatus(requestId), "consumed");
    } finally {
      try { process.kill(agent.pid, "SIGCONT"); } catch { /* already running */ }
    }
  });

  await step("+ a corrupt journal: high-risk refused, policy_info reports it, low-risk still works", async () => {
    await killAgent();
    const text = fs.readFileSync(journalFile, "utf8");
    const at = text.indexOf("process_exec");
    assert.ok(at > 0);
    fs.writeFileSync(journalFile, text.slice(0, at) + "process_exeX" + text.slice(at + 12));
    startAgent();
    await until("agent online", online);
    const policy = await mcp("policy_info", {});
    assert.equal(policy.body.operationJournal, "corrupt");
    const listed = await mcp("fs_list", { path: work });
    assert.equal(listed.isError, false, JSON.stringify(listed.body));
    const file = marker("sc");
    const command = sh(`echo sc >> ${file}`);
    await approve(command);
    const refused = await mcp("process_exec", { command });
    assert.equal(refused.isError, true);
    assert.match(refused.body.error, /corrupt/);
    assert.equal(refused.body.state, "FAILED");
    assert.equal(lines(file), 0);
    // Repaired (the damaged file moved aside): high-risk works again.
    await killAgent();
    fs.renameSync(journalFile, journalFile + ".damaged");
    startAgent();
    await until("agent online", online);
    assert.equal((await mcp("policy_info", {})).body.operationJournal, "ok");
  });

  await step("the operations API: list, one, viewer view without results, isolation", async () => {
    const list = await api(`/api/operations?deviceId=${deviceId}&limit=50`);
    assert.equal(list.status, 200);
    const item = list.body.items[0];
    assert.deepEqual(Object.keys(item).sort(), ["actionKind", "createdAt", "deviceId", "deviceName", "error", "finishedAt",
      "id", "requestedBy", "state", "summary", "targetKind", "updatedAt"]);
    assert.ok(list.body.items.every((i) => !/echo s\d/.test(i.summary)), "no command bodies in summaries");
    const one = await api(`/api/operations/${item.id}`);
    assert.equal(one.status, 200);
    assert.equal(one.body.item.id, item.id);
    assert.ok("result" in one.body.item);
    assert.equal((await api("/api/operations?state=NOPE")).status, 400);
    assert.equal((await api("/api/operations/00000000-0000-7000-8000-000000000000")).status, 404);
    // A viewer sees the list and the state, not the stored result.
    const org = (await pool.query("select organization_id from devices where id=$1", [deviceId])).rows[0].organization_id;
    const viewer = await apiToken(org, "viewer");
    const viewerOne = await api(`/api/operations/${item.id}`, "GET", undefined, viewer);
    assert.equal(viewerOne.status, 200);
    assert.ok(!("result" in viewerOne.body.item));
    assert.ok((await api("/api/operations", "GET", undefined, viewer)).body.items.length > 0);
    // Another workspace sees nothing of it.
    const other = (await pool.query("insert into organizations(name) values('operations-e2e other') returning id")).rows[0].id;
    try {
      const stranger = await apiToken(other, "owner");
      assert.equal((await api(`/api/operations/${item.id}`, "GET", undefined, stranger)).status, 404);
      assert.deepEqual((await api("/api/operations", "GET", undefined, stranger)).body.items, []);
      const viaMcp = await api("/mcp", "POST", { jsonrpc: "2.0", id: ++rpcId, method: "tools/call",
        params: { name: "operation_status", arguments: { operation_id: item.id } } }, stranger);
      assert.match(viaMcp.body.result.content[0].text, /operation_not_found/);
    } finally {
      await pool.query("delete from organizations where id=$1", [other]);
    }
  });
  console.log("operations-e2e: all B03 scenarios passed");
} catch (error) {
  console.error("--- gateway log ---\n" + gatewayLog.slice(-6000));
  console.error("--- agent log ---\n" + agentLog.slice(-4000));
  throw error;
} finally {
  await killAgent().catch(() => undefined);
  await killGateway().catch(() => undefined);
  await pool.end().catch(() => undefined);
  fs.rmSync(root, { recursive: true, force: true });
}
