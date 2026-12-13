// P6b (INF-23, docs/REMEDIATION.md) with a real gateway and a real Rust agent:
// AI remediation proposals and the operation journal reset.
//
//  - propose over MCP → PROPOSED, nothing runs, also on a full-trust device
//  - approve only by an admin person in an app (Center token), echoing stepsHash:
//    wrong hash → 409, API token / control key → 403, an operator or viewer → 403
//  - approved: steps run as operations (bound to the proposal) → verify → SUCCEEDED
//  - reject, expire, cancel; a failing step → FAILED and later steps never run;
//    a later failure → PARTIAL; a failing check → VERIFY_FAILED
//  - workspace isolation; incident_context lists the proposals
//  - a corrupt operation journal shows on /api/devices and /api/fleet/health;
//    the app's reset (human only) moves it aside; high-risk works again
//
// It starts its own gateway (gateway/dist, port REMEDIATION_E2E_PORT, default
// 8798) on DATABASE_URL and its own agent (AGENT_BINARY or target/debug) with a
// private data directory. Loopback only; nothing real is restarted.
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
const port = Number(process.env.REMEDIATION_E2E_PORT || 8798);
const base = `http://127.0.0.1:${port}`;
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const gatewayDir = path.join(repoRoot, "gateway");
const agentBinary = process.env.AGENT_BINARY ||
  path.join(repoRoot, "target", "debug", process.platform === "win32" ? "webrising-commender.exe" : "webrising-commender");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wc-remediation-e2e-"));
const dataHome = path.join(root, "data");
const work = path.join(root, "work");
fs.mkdirSync(dataHome);
fs.mkdirSync(work);
const config = path.join(root, "agent.json");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const control = { authorization: `Bearer ${apiKey}` };
const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

let gateway = null;
let agent = null;
let gatewayLog = "";
let agentLog = "";
let deviceId = null;
let rpcId = 5000;
const cleanup = { orgs: [], users: [] };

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

function startGateway() {
  const child = spawn(process.execPath, ["dist/index.js"], {
    cwd: gatewayDir,
    env: {
      ...process.env, PORT: String(port), HOST: "127.0.0.1", PUBLIC_BASE_URL: base,
      SCHEDULED_TASKS_DISABLED: "true", ALERT_SAMPLER_DISABLED: "true", NODE_ENV: "test",
      REMEDIATION_SWEEP_INTERVAL_MS: "1000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (c) => { gatewayLog = (gatewayLog + c).slice(-20_000); });
  child.stderr.on("data", (c) => { gatewayLog = (gatewayLog + c).slice(-20_000); });
  gateway = child;
  return until("gateway health", async () => (await fetch(`${base}/health`)).ok, 30_000, 200);
}
function startAgent() {
  const child = spawn(agentBinary, ["--config", config, "run"], {
    env: { ...process.env, XDG_DATA_HOME: dataHome, RUST_LOG: "warn", WECOMMANDER_POWER_DRY_RUN: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (c) => { agentLog = (agentLog + c).slice(-20_000); });
  child.stderr.on("data", (c) => { agentLog = (agentLog + c).slice(-20_000); });
  agent = child;
}
async function stop(child) {
  if (child && child.exitCode === null && child.signalCode === null) {
    process.kill(child.pid, "SIGKILL");
    await until("exit", () => child.exitCode !== null || child.signalCode !== null, 5000, 20);
  }
}

async function api(route, method = "GET", body, auth = control) {
  const response = await fetch(base + route, {
    method, headers: { ...auth, "content-type": "application/json" }, signal: AbortSignal.timeout(30_000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
async function online() {
  const devices = await api("/api/devices");
  return devices.body.items?.some((d) => d.id === deviceId && d.online);
}
async function mcp(name, args, auth = control) {
  const response = await api("/mcp", "POST", { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }, auth);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const result = response.body.result;
  return { isError: result.isError === true, body: JSON.parse(result.content[0].text) };
}

async function step(name, fn) {
  const started = Date.now();
  await fn();
  console.log(`ok - ${name} (${Date.now() - started} ms)`);
}

const marker = (name, content = name) => {
  const file = path.join(work, name);
  fs.writeFileSync(file, content);
  return file;
};
const del = (file) => ({ tool: "fs_delete", args: { path: file }, why: `remove ${path.basename(file)}` });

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
  await until("journal capability", async () =>
    (await pool.query("select capabilities ? 'operation-journal-reset' as ok from devices where id=$1", [deviceId])).rows[0]?.ok === true);

  // People and principals of the device's workspace (and of another one).
  const suffix = crypto.randomBytes(4).toString("hex");
  const org = (await pool.query("select organization_id from devices where id=$1", [deviceId])).rows[0].organization_id;
  const person = async (orgId, role) => {
    const id = (await pool.query("insert into users(email,password_hash,email_verified_at) values($1,'x',now()) returning id",
      [`remediation-${role}-${crypto.randomBytes(3).toString("hex")}-${suffix}@example.test`])).rows[0].id;
    cleanup.users.push(id);
    await pool.query("insert into organization_members(organization_id,user_id,role) values($1,$2,$3)", [orgId, id, role]);
    const token = "wmc_" + crypto.randomBytes(30).toString("base64url");
    await pool.query("insert into management_centers(organization_id,user_id,name,token_hash,platform) values($1,$2,'Remediation PC',$3,'windows')",
      [orgId, id, sha256(token)]);
    return { authorization: `Bearer ${token}` };
  };
  const apiToken = async (orgId, role) => {
    const token = "wrc_" + crypto.randomBytes(36).toString("base64url");
    await pool.query("insert into api_tokens(organization_id,name,role,token_hash,created_by) values($1,$2,$3,$4,'remediation-e2e')",
      [orgId, `remediation-e2e ${role}`, role, sha256(token)]);
    return { authorization: `Bearer ${token}` };
  };
  const operatorApp = await person(org, "operator");
  const adminApp = await person(org, "admin");
  const viewerApp = await person(org, "viewer");
  const aiToken = await apiToken(org, "owner");
  const otherOrg = (await pool.query("insert into organizations(name) values($1) returning id", [`remediation-e2e other ${suffix}`])).rows[0].id;
  cleanup.orgs.push(otherOrg);
  const strangerApp = await person(otherOrg, "owner");
  const strangerAi = await apiToken(otherOrg, "owner");

  const propose = async (args, auth = aiToken) => mcp("remediation_propose", { device_id: deviceId, wait_seconds: 0, ...args }, auth);
  const detail = async (id, auth = operatorApp) => api(`/api/remediations/${id}`, "GET", undefined, auth);
  const approve = async (id, hash, auth = adminApp) => api(`/api/remediations/${id}/approve`, "POST", { stepsHash: hash }, auth);
  const settled = (id, states) => until(`proposal ${states.join("/")}`, async () => {
    const one = await detail(id);
    return states.includes(one.body.item?.state) ? one.body.item : null;
  }, 60_000, 150);
  const alert = async (state) => (await pool.query(
    `insert into alert_events(organization_id,device_id,rule,subject,severity,state,message,resolved_at)
     values($1,$2,'service_failed',$3,'warning',$4,'nginx failed',case when $4='resolved' then now() else null end) returning id`,
    [org, deviceId, `e2e-${crypto.randomBytes(3).toString("hex")}.service`, state])).rows[0].id;

  let firstId;
  await step("propose over MCP: PROPOSED, nothing runs, also on a full-trust device", async () => {
    await pool.query("update devices set trust_level='full', trust_full_until=null where id=$1", [deviceId]);
    const file = marker("one.txt");
    const resolved = await alert("resolved");
    const out = await propose({
      title: "Remove the stale lock", diagnosis: "A stale lock file blocks the service.\nRemoving it lets it start.",
      steps: [del(file)], verify: [{ kind: "alert_resolved", args: { alert_id: resolved } }], alert_id: resolved,
    });
    assert.equal(out.isError, false, JSON.stringify(out.body));
    assert.equal(out.body.state, "PROPOSED");
    assert.equal(out.body.approval, "Waiting for the person to approve in the WECOMMANDER app");
    firstId = out.body.proposal_id;
    await sleep(2500);
    const one = await detail(firstId);
    assert.equal(one.status, 200);
    assert.equal(one.body.item.state, "PROPOSED");
    assert.equal(one.body.item.risk, "high");
    assert.equal(one.body.item.steps[0].tool, "fs_delete");
    assert.equal(one.body.item.steps[0].result, undefined);
    assert.match(one.body.item.stepsHash, /^[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(file), "nothing ran under full trust");
    const ops = await pool.query("select count(*)::int as n from operations where idempotency_key like $1", [`remediation:${firstId}:%`]);
    assert.equal(ops.rows[0].n, 0);
    const list = await api("/api/remediations?state=PROPOSED", "GET", undefined, viewerApp);
    assert.equal(list.status, 200);
    assert.ok(list.body.items.some((i) => i.id === firstId));
    assert.ok(list.body.pendingCount >= 1);
    assert.deepEqual(Object.keys(list.body.items[0]).sort(), ["alertId", "createdAt", "createdBy", "decidedBy", "deviceId",
      "deviceName", "expiresAt", "finishedAt", "id", "risk", "state", "targetKind", "title"]);
    // canApprove: the approve route's rule (an admin person in an app); the apps hide Onayla otherwise.
    assert.equal(list.body.canApprove, false, "a viewer may not approve");
    assert.equal((await api("/api/remediations", "GET", undefined, operatorApp)).body.canApprove, false, "an operator may not approve");
    assert.equal((await api("/api/remediations", "GET", undefined, adminApp)).body.canApprove, true);
    assert.equal((await api("/api/remediations", "GET", undefined, aiToken)).body.canApprove, false, "an API token never approves");
    assert.equal(one.body.canApprove, false, "the detail says it too (operator)");
    assert.equal((await detail(firstId, adminApp)).body.canApprove, true);
    // Per device: ?deviceId= keeps that device's proposals only.
    const mine = await api(`/api/remediations?deviceId=${deviceId.toUpperCase()}`, "GET", undefined, viewerApp);
    assert.equal(mine.status, 200);
    assert.ok(mine.body.items.length > 0 && mine.body.items.every((i) => i.deviceId === deviceId));
    assert.ok(mine.body.items.some((i) => i.id === firstId));
    const other = await api(`/api/remediations?deviceId=${crypto.randomUUID()}`, "GET", undefined, viewerApp);
    assert.deepEqual(other.body.items, []);
    assert.equal(other.body.pendingCount, list.body.pendingCount, "pendingCount stays the workspace's");
    assert.equal((await api("/api/remediations?deviceId=nope", "GET", undefined, viewerApp)).status, 400);
    const status = await mcp("remediation_status", { proposal_id: firstId }, aiToken);
    assert.equal(status.body.state, "PROPOSED");
    // The AI has no way to approve over MCP.
    assert.equal((await mcp("remediation_approve", { proposal_id: firstId }, aiToken)).body.error, "unknown_tool");
    const context = await mcp("incident_context", { device_id: deviceId, minutes: 5 }, aiToken);
    assert.ok(context.body.remediations.some((r) => r.id === firstId), "incident_context lists it");
  });

  await step("only a person in an app approves, and only the steps they saw", async () => {
    const one = (await detail(firstId)).body.item;
    const wrong = await approve(firstId, "0".repeat(64));
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.error, "steps_hash_mismatch");
    for (const auth of [aiToken, control]) {
      const denied = await approve(firstId, one.stepsHash, auth);
      assert.equal(denied.status, 403, JSON.stringify(denied.body));
      assert.equal(denied.body.error, "human_approval_required");
    }
    const viewer = await approve(firstId, one.stepsHash, viewerApp);
    assert.equal(viewer.status, 403);
    // Approving needs admin, like every other approval request (rejecting stays operator).
    const operator = await approve(firstId, one.stepsHash, operatorApp);
    assert.equal(operator.status, 403, JSON.stringify(operator.body));
    assert.equal(operator.body.error, "forbidden");
    assert.equal(operator.body.requiredRole, "admin");
    const stranger = await approve(firstId, one.stepsHash, strangerApp);
    assert.equal(stranger.status, 404);
    assert.equal((await detail(firstId)).body.item.state, "PROPOSED");
    const audit = await pool.query("select count(*)::int as n from audit_logs where tool='remediation.approve' and outcome='denied' and detail like $1",
      [`%${firstId}%`]);
    assert.ok(audit.rows[0].n >= 2, "denied decisions are audited");
  });

  await step("approved: the step runs as an operation bound to the proposal, then verification → SUCCEEDED", async () => {
    const one = (await detail(firstId)).body.item;
    const ok = await approve(firstId, one.stepsHash);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const done = await settled(firstId, ["SUCCEEDED", "FAILED", "PARTIAL", "VERIFY_FAILED"]);
    assert.equal(done.state, "SUCCEEDED", JSON.stringify(done));
    assert.equal(done.steps[0].result.state, "SUCCEEDED");
    assert.ok(done.steps[0].result.operationId);
    assert.deepEqual(done.verify[0].result, { ok: true, observed: "alert resolved" });
    assert.ok(done.decidedBy.startsWith("user:"));
    assert.ok(!fs.existsSync(path.join(work, "one.txt")));
    const op = (await pool.query("select state,idempotency_key from operations where id=$1", [done.steps[0].result.operationId])).rows[0];
    assert.equal(op.state, "SUCCEEDED");
    assert.equal(op.idempotency_key, `remediation:${firstId}:0`);
    const again = await approve(firstId, one.stepsHash);
    assert.equal(again.status, 409);
    assert.equal(again.body.error, "remediation_not_pending");
  });

  await step("reject with a reason; expire; cancel", async () => {
    const file = marker("two.txt");
    const rejected = await propose({ title: "Remove two", diagnosis: "d", steps: [del(file)] });
    const rid = rejected.body.proposal_id;
    const r1 = await api(`/api/remediations/${rid}/reject`, "POST", { reason: "not now" }, operatorApp);
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r1.body.item.state, "REJECTED");
    assert.equal(r1.body.item.decisionReason, "not now");
    assert.equal((await approve(rid, r1.body.item.stepsHash)).status, 409);

    const expiring = await propose({ title: "Remove two later", diagnosis: "d", steps: [del(file)], expires_minutes: 5 });
    const eid = expiring.body.proposal_id;
    const hash = (await detail(eid)).body.item.stepsHash;
    await pool.query("update remediation_proposals set expires_at=now() - interval '1 second' where id=$1", [eid]);
    const late = await approve(eid, hash);
    assert.equal(late.status, 409);
    assert.equal(late.body.error, "remediation_expired");
    assert.equal((await detail(eid)).body.item.state, "EXPIRED");

    const cancelled = await propose({ title: "Remove two, cancelled", diagnosis: "d", steps: [del(file)] });
    const cid = cancelled.body.proposal_id;
    const c1 = await api(`/api/remediations/${cid}/cancel`, "POST", {}, operatorApp);
    assert.equal(c1.status, 200);
    assert.equal(c1.body.item.state, "CANCELLED");
    assert.equal((await approve(cid, c1.body.item.stepsHash)).status, 409);
    assert.ok(fs.existsSync(file), "nothing ran");
  });

  await step("a failing first step → FAILED, the later steps never run", async () => {
    const keep = marker("keep.txt");
    const out = await propose({ title: "Fail first", diagnosis: "d",
      steps: [del(path.join(work, "missing.txt")), del(keep)] });
    const id = out.body.proposal_id;
    assert.equal((await approve(id, (await detail(id)).body.item.stepsHash)).status, 200);
    const done = await settled(id, ["FAILED", "PARTIAL", "SUCCEEDED", "VERIFY_FAILED"]);
    assert.equal(done.state, "FAILED", JSON.stringify(done));
    assert.equal(done.steps[0].result.state, "FAILED");
    assert.equal(done.steps[1].result.state, "SKIPPED");
    assert.ok(fs.existsSync(keep));
    const ops = await pool.query("select idempotency_key from operations where idempotency_key like $1", [`remediation:${id}:%`]);
    assert.deepEqual(ops.rows.map((r) => r.idempotency_key), [`remediation:${id}:0`], "step 2 was never sent");
  });

  await step("a later failure → PARTIAL; a failing check → VERIFY_FAILED", async () => {
    const first = marker("partial.txt");
    const out = await propose({ title: "Partial", diagnosis: "d", steps: [del(first), del(path.join(work, "missing-2.txt"))] });
    const id = out.body.proposal_id;
    await approve(id, (await detail(id)).body.item.stepsHash);
    const done = await settled(id, ["FAILED", "PARTIAL", "SUCCEEDED", "VERIFY_FAILED"]);
    assert.equal(done.state, "PARTIAL", JSON.stringify(done));
    assert.ok(!fs.existsSync(first));

    const open = await alert("open");
    const file = marker("verify.txt");
    const v = await propose({ title: "Verify fails", diagnosis: "d", steps: [del(file)],
      verify: [{ kind: "alert_resolved", args: { alert_id: open } }] });
    const vid = v.body.proposal_id;
    await approve(vid, (await detail(vid)).body.item.stepsHash);
    const vdone = await settled(vid, ["FAILED", "PARTIAL", "SUCCEEDED", "VERIFY_FAILED"]);
    assert.equal(vdone.state, "VERIFY_FAILED", JSON.stringify(vdone));
    assert.deepEqual(vdone.verify[0].result, { ok: false, observed: "alert open" });
    await pool.query("update alert_events set state='resolved', resolved_at=now() where id=$1", [open]);
  });

  await step("validation errors are precise; the workspace boundary holds", async () => {
    const bad = await propose({ title: "Shell", diagnosis: "d", steps: [{ tool: "process_exec", args: { command: "id" }, why: "x" }] });
    assert.equal(bad.isError, true);
    assert.equal(bad.body.error, "tool_not_allowed");
    assert.equal(bad.body.step, 0);
    const badArgs = await propose({ title: "Bad", diagnosis: "d", steps: [{ tool: "service_action", args: { unit: "nginx.service" }, why: "x" }] });
    assert.equal(badArgs.body.error, "invalid_step_arguments");
    const foreign = await propose({ title: "Foreign", diagnosis: "d", steps: [del(path.join(work, "x"))] }, strangerAi);
    assert.equal(foreign.body.error, "device_not_found");
    assert.equal((await detail(firstId, strangerApp)).status, 404);
    assert.ok(!(await api("/api/remediations", "GET", undefined, strangerApp)).body.items.some((i) => i.id === firstId));
    assert.equal((await mcp("remediation_status", { proposal_id: firstId }, strangerAi)).body.error, "remediation_not_found");
    assert.equal((await api(`/api/remediations/${firstId}/cancel`, "POST", {}, strangerApp)).status, 404);
  });

  await step("operation journal: corrupt → shown → reset by a person in an app → ok", async () => {
    const before = (await api("/api/devices")).body.items.find((d) => d.id === deviceId);
    assert.equal(before.operationJournal, "ok");
    await stop(agent);
    agent = null;
    await until("agent offline", async () => !(await online()));
    fs.appendFileSync(journalFile, "0123456789abcdef0123456789abcdef {\"t\":\"e\"}\n");
    startAgent();
    await until("agent online", online);
    const corrupt = await until("corrupt on /api/devices", async () =>
      (await api("/api/devices")).body.items.find((d) => d.id === deviceId && d.operationJournal === "corrupt"));
    assert.ok(corrupt);
    const fleet = await api("/api/fleet/health");
    assert.equal(fleet.body.items.find((i) => i.id === deviceId).operationJournal, "corrupt");
    // High-risk work is refused meanwhile, and a remediation step fails without running.
    const blocked = marker("blocked.txt");
    const out = await propose({ title: "Blocked", diagnosis: "d", steps: [del(blocked)] });
    await approve(out.body.proposal_id, (await detail(out.body.proposal_id)).body.item.stepsHash);
    const failed = await settled(out.body.proposal_id, ["FAILED", "PARTIAL", "SUCCEEDED", "VERIFY_FAILED"]);
    assert.equal(failed.state, "FAILED");
    assert.match(failed.steps[0].result.error, /corrupt/);
    assert.ok(fs.existsSync(blocked));
    // Never by an AI client, an API token or the control key.
    for (const auth of [aiToken, control]) {
      const denied = await api(`/api/devices/${deviceId}/operation-journal/reset`, "POST", {}, auth);
      assert.equal(denied.status, 403, JSON.stringify(denied.body));
    }
    assert.equal((await api(`/api/devices/${deviceId}/operation-journal/reset`, "POST", {}, viewerApp)).status, 403);
    assert.equal((await api(`/api/devices/${deviceId}/operation-journal/reset`, "POST", {}, strangerApp)).status, 404);
    const direct = await api("/api/approvals", "POST", { deviceId, action: { kind: "operation_journal_reset" } });
    assert.equal(direct.status, 400, "no direct API path");
    const reset = await api(`/api/devices/${deviceId}/operation-journal/reset`, "POST", {}, operatorApp);
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.equal(reset.body.operationJournal, "ok");
    assert.match(reset.body.movedTo, /\.operations\.log\.corrupt-\d+$/);
    assert.ok(fs.existsSync(path.join(path.dirname(journalFile), reset.body.movedTo)), "the corrupt copy is kept");
    assert.ok(fs.existsSync(path.join(path.dirname(journalFile), `${deviceId}.log`)), "the nonce journal is untouched");
    const after = (await api("/api/devices")).body.items.find((d) => d.id === deviceId);
    assert.equal(after.operationJournal, "ok");
    const again = await api(`/api/devices/${deviceId}/operation-journal/reset`, "POST", {}, operatorApp);
    assert.equal(again.status, 409);
    assert.equal(again.body.error, "journal_not_corrupt");
    // High-risk work runs again.
    const retry = await propose({ title: "After reset", diagnosis: "d", steps: [del(blocked)] });
    await approve(retry.body.proposal_id, (await detail(retry.body.proposal_id)).body.item.stepsHash);
    const ok = await settled(retry.body.proposal_id, ["FAILED", "PARTIAL", "SUCCEEDED", "VERIFY_FAILED"]);
    assert.equal(ok.state, "SUCCEEDED", JSON.stringify(ok));
    assert.ok(!fs.existsSync(blocked));
    // A restart keeps it ok.
    await stop(agent);
    startAgent();
    await until("agent online", online);
    await until("ok after restart", async () =>
      (await api("/api/devices")).body.items.find((d) => d.id === deviceId && d.online && d.operationJournal === "ok"));
  });

  console.log("remediation-e2e: all P6b scenarios passed");
} catch (error) {
  console.error("--- gateway log ---\n" + gatewayLog.slice(-6000));
  console.error("--- agent log ---\n" + agentLog.slice(-4000));
  throw error;
} finally {
  await stop(agent).catch(() => undefined);
  await stop(gateway).catch(() => undefined);
  if (deviceId) {
    await pool.query("delete from remediation_proposals where device_id=$1", [deviceId]).catch(() => undefined);
    await pool.query("delete from alert_events where device_id=$1", [deviceId]).catch(() => undefined);
  }
  for (const id of cleanup.orgs) await pool.query("delete from organizations where id=$1", [id]).catch(() => undefined);
  for (const id of cleanup.users) await pool.query("delete from users where id=$1", [id]).catch(() => undefined);
  await pool.end().catch(() => undefined);
  fs.rmSync(root, { recursive: true, force: true });
}
