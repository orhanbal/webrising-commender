// AI device-removal proposals (gateway/src/device-removal.ts). Starts its own
// gateway on a spare port (DEVICE_REMOVAL_E2E_PORT, default 8794) and checks,
// over MCP and the REST routes the apps use:
//  - device_remove_propose on a connected device → refused (device_online);
//  - on an offline device → PROPOSED (deduplicated on a second call), listed
//    with the device's name and last seen time; device_remove_status reads it;
//  - approve by an operator in an app → 403; by an API token → 403;
//  - approve when the device came back online → 409 device_online, still pending;
//  - approve by an admin in an app → REMOVED and the device is revoked (audited);
//  - reject by an operator in an app; devices_list carries supersededBy and updateOffline.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import WebSocket from "ws";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.DEVICE_REMOVAL_E2E_PORT || 8794);
const base = `http://127.0.0.1:${port}`;
const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let gatewayLog = "";
const gateway = spawn(process.execPath, ["dist/index.js"], {
  cwd: path.resolve(here, ".."),
  // Self-hosted: no plan quota (several enrollments below).
  env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", PUBLIC_BASE_URL: base, DEPLOYMENT_MODE: "self_hosted",
    SCHEDULED_TASKS_DISABLED: "true", ALERT_SAMPLER_DISABLED: "true", NODE_ENV: "test" },
  stdio: ["ignore", "pipe", "pipe"],
});
gateway.stdout.on("data", (c) => { gatewayLog = (gatewayLog + c).slice(-20_000); });
gateway.stderr.on("data", (c) => { gatewayLog = (gatewayLog + c).slice(-20_000); });
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
const sockets = [];
let org = null;
const users = [];
let rpcId = 100;

async function until(what, predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate().catch(() => false)) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

try {
  await until("gateway", async () => (await fetch(base + "/health/live")).ok, 30_000);
  await db.connect();
  const suffix = crypto.randomBytes(4).toString("hex");
  org = (await db.query("insert into organizations(name) values($1) returning id", [`removal-e2e ${suffix}`])).rows[0].id;
  const apiToken = "wrc_" + crypto.randomBytes(30).toString("base64url");
  await db.query("insert into api_tokens(organization_id,name,role,token_hash,created_by) values($1,'removal','owner',$2,'removal-e2e')", [org, sha256(apiToken)]);
  const ai = { authorization: `Bearer ${apiToken}` };
  const person = async (role) => {
    const id = (await db.query("insert into users(email,password_hash,email_verified_at) values($1,'x',now()) returning id",
      [`removal-${role}-${suffix}@example.test`])).rows[0].id;
    users.push(id);
    await db.query("insert into organization_members(organization_id,user_id,role) values($1,$2,$3)", [org, id, role]);
    const token = "wmc_" + crypto.randomBytes(30).toString("base64url");
    await db.query("insert into management_centers(organization_id,user_id,name,platform,token_hash) values($1,$2,'Removal PC','windows',$3)",
      [org, id, sha256(token)]);
    return { authorization: `Bearer ${token}` };
  };
  const adminApp = await person("admin");
  const operatorApp = await person("operator");

  const api = async (route, method = "GET", body, auth = ai) => {
    const r = await fetch(base + route, { method, headers: { ...auth, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const mcp = async (name, args, auth = ai) => {
    const r = await api("/mcp", "POST", { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }, auth);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return { isError: r.body.result.isError === true, body: JSON.parse(r.body.result.content[0].text) };
  };
  const enroll = async (hostname) => {
    const code = crypto.randomBytes(24).toString("base64url");
    await db.query("insert into pairing_codes(organization_id,code_hash,expires_at) values($1,$2,now()+interval '5 minutes')", [org, sha256(code)]);
    const r = await fetch(base + "/api/agent/enroll", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingCode: code, hostname, platform: "linux" }) });
    const json = await r.json();
    assert.equal(r.status, 201, JSON.stringify(json));
    return json;
  };
  const connect = async (id, token) => {
    const ws = new WebSocket(base.replace(/^http/, "ws") + "/agent", { headers: { "x-device-id": id, Authorization: `Bearer ${token}` } });
    sockets.push(ws);
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    ws.send(JSON.stringify({ type: "hello", deviceId: id, hostname: "h", os: "linux", version: "1.0.2233", capabilities: ["system"] }));
    return ws;
  };
  const isOnline = async (id) => (await api("/api/devices")).body.items.find((d) => d.id === id)?.online === true;

  // 1. A connected device cannot be proposed.
  const live = await enroll(`live-${suffix}`);
  await connect(live.deviceId, live.deviceToken);
  await until("live device online", () => isOnline(live.deviceId));
  const refused = await mcp("device_remove_propose", { deviceId: live.deviceId, reason: "test" });
  assert.equal(refused.isError, true);
  assert.equal(refused.body.error, "device_online");
  assert.equal((await db.query("select count(*)::int as n from device_removal_proposals where device_id=$1", [live.deviceId])).rows[0].n, 0);
  console.log("device-removal-e2e: a connected device is refused");

  // 2. An offline device (enrolled, never connected): PROPOSED, deduplicated, listed.
  const stale = await enroll(`stale-${suffix}`);
  const proposed = await mcp("device_remove_propose", { deviceId: stale.deviceId, reason: "Never connected since enrollment." });
  assert.equal(proposed.isError, false, JSON.stringify(proposed.body));
  assert.equal(proposed.body.state, "PROPOSED");
  const proposalId = proposed.body.proposal_id;
  const expires = Date.parse(proposed.body.expires_at) - Date.now();
  assert.ok(expires > 6.9 * 86400_000 && expires <= 7 * 86400_000 + 60_000, "expires after 7 days");
  const again = await mcp("device_remove_propose", { deviceId: stale.deviceId, reason: "again" });
  assert.equal(again.body.proposal_id, proposalId);
  assert.equal(again.body.deduplicated, true);
  const status = await mcp("device_remove_status", { proposalId });
  assert.equal(status.body.state, "PROPOSED");
  const list = await api("/api/device-removals", "GET", undefined, operatorApp);
  assert.equal(list.status, 200);
  const item = list.body.items.find((i) => i.id === proposalId);
  assert.ok(item, "listed for the apps");
  assert.equal(item.reason, "Never connected since enrollment.");
  assert.ok(item.deviceName);
  assert.ok("lastSeenAt" in item);
  assert.equal(item.online, false);
  assert.ok(list.body.pendingCount >= 1);
  assert.equal(list.body.canApprove, false, "an operator may not approve");
  assert.equal((await api("/api/device-removals", "GET", undefined, adminApp)).body.canApprove, true);
  assert.equal((await api("/api/device-removals", "GET", undefined, ai)).body.canApprove, false, "an API token never approves");
  const audited = await db.query("select outcome from audit_logs where organization_id=$1 and device_id=$2 and tool='device_remove_propose'", [org, stale.deviceId]);
  assert.equal(audited.rows[0]?.outcome, "proposed");
  console.log("device-removal-e2e: an offline device is proposed once, listed and readable");

  // 3. Only an admin person in an app approves.
  const byOperator = await api(`/api/device-removals/${proposalId}/approve`, "POST", {}, operatorApp);
  assert.equal(byOperator.status, 403);
  const byToken = await api(`/api/device-removals/${proposalId}/approve`, "POST", {}, ai);
  assert.equal(byToken.status, 403);
  assert.equal(byToken.body.error, "human_approval_required");
  assert.equal((await mcp("device_remove_approve", { proposalId })).body.error, "unknown_tool", "no approve over MCP");
  console.log("device-removal-e2e: operator and API token approvals are refused");

  // 4. The device came back: 409 device_online, the proposal still waits.
  const back = await enroll(`back-${suffix}`);
  const backProposal = (await mcp("device_remove_propose", { deviceId: back.deviceId, reason: "Looks gone." })).body.proposal_id;
  assert.ok(backProposal);
  const backSocket = await connect(back.deviceId, back.deviceToken);
  await until("device back online", () => isOnline(back.deviceId));
  const conflict = await api(`/api/device-removals/${backProposal}/approve`, "POST", {}, adminApp);
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.error, "device_online");
  assert.equal((await api(`/api/device-removals/${backProposal}`, "GET", undefined, adminApp)).body.item.state, "PROPOSED");
  assert.equal((await db.query("select revoked_at from devices where id=$1", [back.deviceId])).rows[0].revoked_at, null);
  backSocket.close();
  console.log("device-removal-e2e: a device that came back online is not removed");

  // 5. An admin in an app approves: revoked through the normal revoke path.
  const approved = await api(`/api/device-removals/${proposalId}/approve`, "POST", {}, adminApp);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.item.state, "REMOVED");
  assert.ok((await db.query("select revoked_at from devices where id=$1", [stale.deviceId])).rows[0].revoked_at, "revoked");
  const revokeAudit = await db.query("select detail from audit_logs where organization_id=$1 and device_id=$2 and tool='device.revoke'", [org, stale.deviceId]);
  assert.equal(JSON.parse(revokeAudit.rows[0].detail).proposalId, proposalId);
  assert.equal((await db.query("select count(*)::int as n from audit_logs where device_id=$1 and tool='device_removal.approve' and outcome='success'", [stale.deviceId])).rows[0].n, 1);
  assert.equal((await mcp("device_remove_status", { proposalId })).body.state, "REMOVED");
  assert.equal((await api(`/api/device-removals/${proposalId}/approve`, "POST", {}, adminApp)).status, 409, "not twice");
  console.log("device-removal-e2e: an admin in the app approves and the device is revoked");

  // 6. Reject (operator in an app); devices_list shows what the AI needs.
  const rejected = await api(`/api/device-removals/${backProposal}/reject`, "POST", { reason: "Still in use" }, operatorApp);
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(rejected.body.item.state, "REJECTED");
  const devices = await mcp("devices_list", {});
  const row = devices.body.find((d) => d.id === live.deviceId);
  assert.ok("last_seen_at" in row && "supersededBy" in row && "updateOffline" in row, JSON.stringify(row));
  assert.equal(row.supersededBy, null);
  assert.equal(row.updateOffline, false);
  assert.equal("machine_key" in row, false);
  console.log("device-removal-e2e: reject works and devices_list carries supersededBy and updateOffline");
  console.log("device-removal-e2e: ok");
} catch (error) {
  console.error("--- gateway log ---\n" + gatewayLog.slice(-6000));
  throw error;
} finally {
  for (const ws of sockets) { try { ws.close(); } catch {} }
  if (org) await db.query("delete from organizations where id=$1", [org]).catch(() => {});
  for (const id of users) await db.query("delete from users where id=$1", [id]).catch(() => {});
  await db.end().catch(() => {});
  gateway.kill();
}
