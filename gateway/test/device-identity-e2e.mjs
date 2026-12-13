// One machine, one device record (docs/DEVICE_IDENTITY.md). Starts its own
// gateway on a spare port and checks, over the real enroll route and agent
// WebSocket:
//  - the same machine key enrolling again into the same account gets its
//    existing record back (same id, settings kept, old token dead, audited);
//  - the same key in another account, or no key, adds a new record;
//  - an agent's hello backfills the key of an older record;
//  - an old offline record with a newer twin is listed with supersededBy and
//    no "waiting for the app" progress, and an app may revoke it but not a
//    connected device.
//  - a record whose agent is connected is never taken over (a second install).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import WebSocket from "ws";

const here = path.dirname(fileURLToPath(import.meta.url));
const port = 8798;
const base = `http://127.0.0.1:${port}`;
const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const gateway = spawn(process.execPath, [path.join(here, "../dist/index.js")], {
  // Self-hosted: no plan quota (several enrollments per account below).
  env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", PUBLIC_BASE_URL: base, DEPLOYMENT_MODE: "self_hosted" },
  stdio: ["ignore", "ignore", "inherit"],
});
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
const sockets = [];
try {
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base + "/health/live")).ok) break; } catch {} await sleep(250); }
  await db.connect();
  const suffix = crypto.randomBytes(4).toString("hex");
  const org = async (name) => (await db.query("insert into organizations(name) values($1) returning id", [name + " " + suffix])).rows[0].id;
  const orgA = await org("identity-a");
  const orgB = await org("identity-b");
  const apiToken = "wrc_" + crypto.randomBytes(30).toString("base64url");
  await db.query("insert into api_tokens(organization_id,name,role,token_hash,created_by) values($1,'identity','owner',$2,'test')", [orgA, sha256(apiToken)]);
  const pairing = async (orgId) => {
    const code = crypto.randomBytes(24).toString("base64url");
    await db.query("insert into pairing_codes(organization_id,code_hash,expires_at) values($1,$2,now()+interval '5 minutes')", [orgId, sha256(code)]);
    return code;
  };
  const enroll = async (orgId, body) => {
    const r = await fetch(base + "/api/agent/enroll", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingCode: await pairing(orgId), hostname: "ORHAN-PC", platform: "windows", ...body }),
    });
    const json = await r.json();
    assert.equal(r.status, 201, JSON.stringify(json));
    return json;
  };
  const connect = async (id, token, hello = {}) => {
    const ws = new WebSocket(base.replace(/^http/, "ws") + "/agent", { headers: { "x-device-id": id, Authorization: `Bearer ${token}` } });
    sockets.push(ws);
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    ws.send(JSON.stringify({ type: "hello", deviceId: id, hostname: "ORHAN-PC", os: "windows", version: "1.0.2233", capabilities: ["system"], ...hello }));
    return ws;
  };
  const list = async () => (await (await fetch(base + "/api/devices", { headers: { authorization: "Bearer " + apiToken } })).json()).items;
  const key = sha256("machine-" + suffix);

  // 1. First enrollment with a key, then settings chosen in the apps.
  const first = await enroll(orgA, { machineKey: key });
  await db.query("update devices set name='Orhan masaüstü', trust_level='strict', safety_net_allow_power=true where id=$1", [first.deviceId]);
  const firstSocket = await connect(first.deviceId, first.deviceToken);
  await sleep(300);

  // 1b. While that agent is connected, the same key is a second live agent
  // (another install on the same machine): it gets its own record.
  const twin = await enroll(orgA, { machineKey: key });
  assert.notEqual(twin.deviceId, first.deviceId, "a connected record is never taken over");
  assert.notEqual(twin.replaced, true);
  await db.query("update devices set revoked_at=now() where id=$1", [twin.deviceId]);
  firstSocket.close();
  await sleep(500);

  // 2. The same machine enrolls again (agent.json lost): same record, new token.
  const second = await enroll(orgA, { machineKey: key.toUpperCase(), name: "ignored" });
  assert.equal(second.deviceId, first.deviceId, "the existing record is reused");
  assert.equal(second.replaced, true);
  assert.notEqual(second.deviceToken, first.deviceToken);
  const row = (await db.query("select name,trust_level,safety_net_allow_power,machine_key,revoked_at from devices where id=$1", [first.deviceId])).rows[0];
  assert.deepEqual([row.name, row.trust_level, row.safety_net_allow_power, row.machine_key, row.revoked_at],
    ["Orhan masaüstü", "strict", true, key, null], "settings are kept");
  await assert.rejects(connect(first.deviceId, first.deviceToken), "the old token no longer connects");
  const audit = await db.query("select detail from audit_logs where organization_id=$1 and device_id=$2 and tool='device.re_enroll'", [orgA, first.deviceId]);
  assert.equal(audit.rowCount, 1);
  assert.equal(JSON.parse(audit.rows[0].detail).reason, "same_machine_key");
  await connect(second.deviceId, second.deviceToken);
  console.log("device-identity-e2e: a re-enrolled machine keeps its record, settings and history");

  // 3. Never across accounts, never without a key, never across platforms.
  const other = await enroll(orgB, { machineKey: key });
  assert.notEqual(other.deviceId, first.deviceId, "another account gets its own record");
  const noKey = await enroll(orgA, {});
  assert.notEqual(noKey.deviceId, first.deviceId, "no key: a new record");
  const linux = await enroll(orgA, { machineKey: key, platform: "linux" });
  assert.notEqual(linux.deviceId, first.deviceId, "another platform: a new record");
  const bad = await enroll(orgA, { machineKey: "not-a-key" });
  assert.notEqual(bad.deviceId, first.deviceId);
  console.log("device-identity-e2e: other accounts, platforms and missing keys never merge");

  // 4. The hello backfills the key of a record enrolled without one. An app's
  //    update request that waited while the device was offline starts again.
  await db.query(
    `update devices set agent_version='1.0.2233', last_seen_at=now()-interval '1 hour', update_stage='waiting_app',
            update_percent=5, update_requested_at=now()-interval '1 hour', update_started_at=now()-interval '1 hour'
      where id=$1`, [noKey.deviceId]);
  const backfillKey = sha256("backfill-" + suffix);
  await connect(noKey.deviceId, noKey.deviceToken, { machineKey: backfillKey });
  let stored = null;
  for (let i = 0; i < 30 && !stored; i++) {
    stored = (await db.query("select machine_key from devices where id=$1", [noKey.deviceId])).rows[0].machine_key;
    if (!stored) await sleep(100);
  }
  assert.equal(stored, backfillKey);
  const resumed = (await db.query("select update_stage,extract(epoch from now()-update_started_at) as age from devices where id=$1", [noKey.deviceId])).rows[0];
  assert.equal(resumed.update_stage, "waiting_app");
  assert.ok(Number(resumed.age) < 60, "the wait for the app restarts when the device connects again");
  const resumedItem = (await list()).find((d) => d.id === noKey.deviceId);
  assert.equal(resumedItem.update.stage, "waiting_app");
  assert.ok(resumedItem.update_requested_at, "the app on that computer sees the request again");
  console.log("device-identity-e2e: the agent's hello backfills the machine key and resumes a waiting update request");

  // 5. An old record (no key, offline for days, an update request that never
  //    reached it) next to the newer one.
  const oldId = crypto.randomUUID();
  await db.query(
    `insert into devices(id,organization_id,name,hostname,platform,token_hash,agent_version,last_seen_at,created_at,
                         update_requested_at,update_stage,update_percent,update_started_at,update_progress_at)
     values($1,$2,'ORHAN-PC','orhan-pc','windows',$3,'1.0.2061',now()-interval '3 days',now()-interval '30 days',
            now()-interval '1 hour','waiting_app',5,now()-interval '1 hour',now()-interval '1 hour')`,
    [oldId, orgA, sha256(crypto.randomBytes(16).toString("hex"))]);
  const items = await list();
  const oldItem = items.find((d) => d.id === oldId);
  const live = items.find((d) => d.id === first.deviceId);
  // The newest twin of ORHAN-PC/windows in this account.
  const newest = items.filter((d) => !d.revoked_at && d.platform === "windows" && d.hostname.toLowerCase() === "orhan-pc")
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  assert.equal(oldItem.supersededBy, newest.id);
  assert.equal(live.supersededBy, null, "an online record is never an old record");
  assert.equal(oldItem.update, null, "no waiting-for-the-app progress on a long-offline device");
  assert.equal(oldItem.update_requested_at, null);
  assert.equal(oldItem.updateOffline, true, "a request from the last hour waits for the device");
  const fleet = (await (await fetch(base + "/api/fleet/health", { headers: { authorization: "Bearer " + apiToken } })).json()).items;
  assert.equal(fleet.find((d) => d.id === oldId).supersededBy, newest.id);
  assert.equal(fleet.find((d) => d.id === oldId).update, null);
  console.log("device-identity-e2e: an old record is listed with supersededBy and without a stuck progress bar");

  // 6. An app (center token) may revoke the offline old record, not a connected device.
  const centerToken = "wmc_" + crypto.randomBytes(30).toString("base64url");
  const user = (await db.query("insert into users(email,password_hash) values($1,'x') returning id", [`identity-${suffix}@example.test`])).rows[0].id;
  await db.query("insert into organization_members(organization_id,user_id,role) values($1,$2,'owner')", [orgA, user]);
  await db.query("insert into management_centers(organization_id,user_id,name,platform,token_hash) values($1,$2,'test','android',$3)", [orgA, user, sha256(centerToken)]);
  const revoke = (id) => fetch(base + `/api/devices/${id}/revoke`, { method: "POST", headers: { authorization: "Bearer " + centerToken, "content-type": "application/json" }, body: "{}" });
  const refused = await revoke(first.deviceId);
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, "device_online");
  const removed = await revoke(oldId);
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.ok((await list()).find((d) => d.id === oldId).revoked_at);
  console.log("device-identity-e2e: an app removes the old record, never a connected device");
  console.log("device-identity-e2e: ok");
} finally {
  for (const ws of sockets) { try { ws.close(); } catch {} }
  await db.end().catch(() => {});
  gateway.kill();
}
