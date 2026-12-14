// Pre-sign-in presence (docs/DEVICE_PRESENCE.md). Starts its own gateway on a
// spare port and checks, over the real routes:
//  - POST /api/agent/presence-key issues a key with the device token, stores
//    only its SHA-256, is audited without the key, and rotates (the old key
//    then gets 401); a wrong token gets 401, a revoked device 403;
//  - POST /api/device-presence with `Authorization: Presence <id>.<key>`
//    makes the device "booted" in /api/devices, /api/fleet/health and the MCP
//    devices_list / targets_list, with the report's numbers; `online` stays false;
//  - a connected agent makes it "online"; a report older than 3 minutes "offline";
//  - strict validation (400), one accepted report per 15 s (429);
//  - the alert sampler opens no offline alert while the device is booted, and
//    resolves an open one like a reconnect;
//  - a revoked device's key gets 401.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import WebSocket from "ws";

const here = path.dirname(fileURLToPath(import.meta.url));
const port = 8803;
const base = `http://127.0.0.1:${port}`;
const controlKey = process.env.CONTROL_API_KEY || "presence-e2e-control-key-0123456789-0123456789";
const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let gatewayLog = "";
const gateway = spawn(process.execPath, [path.join(here, "../dist/index.js")], {
  env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", PUBLIC_BASE_URL: base, DEPLOYMENT_MODE: "self_hosted",
    CONTROL_API_KEY: controlKey, SCHEDULED_TASKS_DISABLED: "true", ALERT_SAMPLER_DISABLED: "true", NODE_ENV: "test" },
  stdio: ["ignore", "pipe", "pipe"],
});
gateway.stdout.on("data", (c) => { gatewayLog = (gatewayLog + c).slice(-20_000); });
gateway.stderr.on("data", (c) => { gatewayLog = (gatewayLog + c).slice(-20_000); });
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
const sockets = [];
let rpcId = 1;

try {
  for (let i = 0; i < 120; i++) { try { if ((await fetch(base + "/health/live")).ok) break; } catch {} await sleep(250); }
  await db.connect();
  const suffix = crypto.randomBytes(4).toString("hex");
  const org = (await db.query("insert into organizations(name) values($1) returning id", [`presence-e2e ${suffix}`])).rows[0].id;
  const apiToken = "wrc_" + crypto.randomBytes(30).toString("base64url");
  await db.query("insert into api_tokens(organization_id,name,role,token_hash,created_by) values($1,'presence','owner',$2,'presence-e2e')", [org, sha256(apiToken)]);
  const owner = { authorization: `Bearer ${apiToken}` };

  const api = async (route, { method = "GET", body, headers = owner } = {}) => {
    const r = await fetch(base + route, { method, headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const mcp = async (name) => {
    const r = await api("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: {} } } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return JSON.parse(r.body.result.content[0].text);
  };
  const enroll = async (hostname) => {
    const code = crypto.randomBytes(24).toString("base64url");
    await db.query("insert into pairing_codes(organization_id,code_hash,expires_at) values($1,$2,now()+interval '5 minutes')", [org, sha256(code)]);
    const r = await api("/api/agent/enroll", { method: "POST", headers: {}, body: { pairingCode: code, hostname, platform: "windows" } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  const connect = async (id, token) => {
    const ws = new WebSocket(base.replace(/^http/, "ws") + "/agent", { headers: { "x-device-id": id, Authorization: `Bearer ${token}` } });
    sockets.push(ws);
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    ws.send(JSON.stringify({ type: "hello", deviceId: id, hostname: "PRESENCE-PC", os: "windows", version: "1.0.2233", capabilities: ["system"] }));
    return ws;
  };
  const issueKey = (id, token) => api("/api/agent/presence-key", { method: "POST", headers: { "x-device-id": id, authorization: `Bearer ${token}` }, body: {} });
  const report = (id, key, body) => api("/api/device-presence", { method: "POST", headers: { authorization: `Presence ${id}.${key}` }, body });
  /** Lets the next report through the 15 s limit (a DB update of presence_at). */
  const age = (id, seconds) => db.query("update devices set presence_at=presence_at - make_interval(secs => $2) where id=$1", [id, seconds]);
  const listed = async (id) => (await api("/api/devices")).body.items.find((d) => d.id === id);

  const dev = await enroll("PRESENCE-PC");
  const id = dev.deviceId;

  // 1. Key: wrong token 401; issued, stored hashed, audited without the key; rotation.
  assert.equal((await issueKey(id, "wrong-token")).status, 401);
  const first = await issueKey(id, dev.deviceToken);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.match(first.body.key, /^[A-Za-z0-9_-]{43}$/);
  const stored = (await db.query("select presence_key_hash from devices where id=$1", [id])).rows[0].presence_key_hash;
  assert.equal(stored, sha256(first.body.key), "only the SHA-256 is stored");
  const audits = (await db.query("select actor,detail from audit_logs where device_id=$1 and tool='device.presence_key'", [id])).rows;
  assert.equal(audits.length, 1);
  assert.ok(!audits[0].detail.includes(first.body.key), "the key is never audited");
  const second = await issueKey(id, dev.deviceToken);
  assert.equal(second.status, 200);
  assert.notEqual(second.body.key, first.body.key);
  const key = second.body.key;
  console.log("device-presence-e2e: key issued, hashed, audited and rotated");

  // 2. Reports: the old key and bad headers get 401; bad bodies 400.
  const body = {
    bootedAt: new Date(Date.now() - 43 * 60_000).toISOString(),
    cpuPercent: 7.5, memUsedBytes: 3 * 2 ** 30, memTotalBytes: 16 * 2 ** 30,
    disks: [{ mount: "C:\\", usedBytes: 120e9, totalBytes: 500e9 }],
  };
  assert.equal((await report(id, first.body.key, body)).status, 401, "the rotated-out key is refused");
  assert.equal((await api("/api/device-presence", { method: "POST", headers: {}, body })).status, 401);
  assert.equal((await api("/api/device-presence", { method: "POST", headers: { authorization: `Bearer ${dev.deviceToken}` }, body })).status, 401);
  assert.equal((await report(id, key, { ...body, cpuPercent: 300 })).status, 400);
  assert.equal((await report(id, key, { ...body, disks: Array.from({ length: 33 }, (_, i) => ({ mount: `m${i}`, usedBytes: 1, totalBytes: 2 })) })).status, 400);
  assert.equal((await report(id, key, { ...body, command: "shutdown" })).status, 400, "unknown fields are refused");
  assert.equal((await report(id, key, "{not json")).status, 400);
  assert.equal((await listed(id)).state, "offline", "nothing accepted yet");

  const accepted = await report(id, key, body);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.deepEqual(accepted.body, { ok: true, intervalSec: 60 });
  const limited = await report(id, key, body);
  assert.equal(limited.status, 429, "one accepted report per 15 s");
  console.log("device-presence-e2e: validation, 401 for a wrong key, 429 within 15 s");

  // 3. Booted everywhere; online stays false.
  let item = await listed(id);
  assert.equal(item.online, false);
  assert.equal(item.state, "booted");
  assert.equal(item.presence.bootedAt, new Date(Date.parse(body.bootedAt)).toISOString());
  assert.deepEqual(item.presence.metrics, { cpuPercent: 7.5, memUsedBytes: body.memUsedBytes, memTotalBytes: body.memTotalBytes, disks: body.disks });
  const fleet = (await api("/api/fleet/health")).body.items.find((d) => d.id === id);
  assert.equal(fleet.state, "booted");
  assert.equal(fleet.status, "offline", "status keeps its meaning for older apps");
  assert.equal(fleet.presence.metrics.cpuPercent, 7.5);
  const mcpDevice = (await mcp("devices_list")).find((d) => d.id === id);
  assert.equal(mcpDevice.state, "booted");
  assert.equal(mcpDevice.online, false);
  const target = (await mcp("targets_list")).targets.find((t) => t.target_id === id);
  assert.equal(target.state, "booted");
  assert.equal(target.presence.metrics.disks.length, 1);
  console.log("device-presence-e2e: booted in /api/devices, /api/fleet/health, devices_list and targets_list");

  // 4. A connected agent is "online" (presence is then null).
  const ws = await connect(id, dev.deviceToken);
  for (let i = 0; i < 40 && (await listed(id)).online !== true; i++) await sleep(100);
  item = await listed(id);
  assert.equal(item.online, true);
  assert.equal(item.state, "online");
  assert.equal(item.presence, null);
  console.log("device-presence-e2e: a connected agent is online");

  // 5. Alerts: the sampler saw it online; the agent leaves and the helper
  // keeps reporting: no offline alert. Without reports, offline opens; a new
  // report resolves it like a reconnect.
  const round = async () => {
    for (let i = 0; i < 40; i++) {
      const r = await api("/api/alerts/sample-round", { method: "POST", headers: { authorization: `Bearer ${controlKey}` }, body: { deep: false } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      if (!r.body.skipped) return r.body;
      await sleep(250);
    }
    throw new Error("sampling round kept being skipped");
  };
  const offlineAlerts = async (state) => (await db.query(
    "select count(*)::int as n from alert_events where device_id=$1 and rule='offline' and state=$2", [id, state])).rows[0].n;
  // The fake agent answers nothing: the snapshot times out, the device still counts as connected.
  await round();
  ws.close();
  for (let i = 0; i < 40 && (await listed(id)).online !== false; i++) await sleep(100);
  await age(id, 20);
  assert.equal((await report(id, key, body)).status, 200);
  assert.equal((await listed(id)).state, "booted");
  await round();
  await round();
  await round();
  assert.equal(await offlineAlerts("open"), 0, "no offline alert while booted");
  const sample = (await db.query("select online,cpu,disk,disk_mount from device_metric_samples where device_id=$1 order by at desc limit 1", [id])).rows[0];
  assert.deepEqual([sample.online, sample.cpu, Math.round(sample.disk), sample.disk_mount], [false, 7.5, 24, "C:\\"]);
  console.log("device-presence-e2e: no offline alert while booted; the helper's numbers are sampled");

  // 6. After 3 minutes without a report: offline, and the offline alert opens.
  await age(id, 4 * 60);
  item = await listed(id);
  assert.equal(item.state, "offline");
  assert.equal(item.presence, null);
  await round();
  await round();
  assert.equal(await offlineAlerts("open"), 1, "offline opens when the reports stop");
  assert.equal((await report(id, key, body)).status, 200);
  await round();
  assert.equal(await offlineAlerts("open"), 0);
  assert.equal(await offlineAlerts("resolved"), 1, "a report resolves it like a reconnect");
  console.log("device-presence-e2e: offline after 3 minutes; a new report resolves the offline alert");

  // 7. Revoked: the key gets 401, a new key 403.
  await db.query("update devices set revoked_at=now() where id=$1", [id]);
  await age(id, 20);
  assert.equal((await report(id, key, body)).status, 401);
  assert.equal((await issueKey(id, dev.deviceToken)).status, 403);
  console.log("device-presence-e2e: a revoked device gets 401 (report) and 403 (key)");
  console.log("device-presence-e2e: ok");
} catch (error) {
  process.stderr.write(gatewayLog.slice(-4000) + "\n");
  throw error;
} finally {
  for (const ws of sockets) { try { ws.close(); } catch {} }
  await db.end().catch(() => {});
  gateway.kill();
}
