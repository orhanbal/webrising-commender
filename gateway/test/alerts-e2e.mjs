// Server-side alerts (P3) with a real agent: one sampling round writes a
// metric sample; a per-device override (disk threshold 1 %) opens disk_full
// within one round; it is acknowledged; raising the threshold back resolves it
// in the next round. Also: the REST shapes the apps use, alerts_list over MCP,
// RBAC (a viewer reads and acknowledges, only admins change rules and mutes),
// and isolation (another workspace can neither read nor acknowledge).
//
// Needs a running gateway (TEST_BASE_URL, CONTROL_API_KEY), DATABASE_URL and
// the agent binary (AGENT_BINARY or target/debug), like agent-platform-e2e.mjs.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const base = process.env.TEST_BASE_URL || "http://127.0.0.1:8787";
const apiKey = process.env.CONTROL_API_KEY;
if (!apiKey) throw new Error("CONTROL_API_KEY is required");
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const agentBinary = process.env.AGENT_BINARY
  || path.join(repoRoot, "target", "debug", process.platform === "win32" ? "webrising-commender.exe" : "webrising-commender");
const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "commender-alerts-e2e-")));
const configPath = path.join(tempRoot, "agent.json");
const control = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();

async function request(route, { method = "GET", body, headers = control } = {}) {
  const response = await fetch(base + route, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
async function ok(route, options) {
  const r = await request(route, options);
  if (r.status !== 200 && r.status !== 201) throw new Error(`${options?.method || "GET"} ${route} -> ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
}
async function waitFor(what, predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { last = await predicate(); if (last) return last; } catch (error) { last = error; }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${what}: timeout; last=${last instanceof Error ? last.message : JSON.stringify(last)}`);
}
/** One sampling round now (retried while the timer's own round holds the lock). */
async function round(deep = false) {
  return waitFor("sampling round", async () => {
    const r = await ok("/api/alerts/sample-round", { method: "POST", body: { deep } });
    return r.skipped ? null : r;
  }, 120_000);
}
async function apiToken(organizationId, role) {
  const token = "wrc_" + crypto.randomBytes(36).toString("base64url");
  await db.query("insert into api_tokens(organization_id,name,role,token_hash,created_by) values($1,$2,$3,$4,'alerts-e2e')",
    [organizationId, `alerts-e2e ${role}`, role, crypto.createHash("sha256").update(token).digest("hex")]);
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}
let rpcId = 1;
async function mcp(name, args) {
  const body = await ok("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } } });
  return JSON.parse(body.result.content[0].text);
}

let agent;
let agentLog = "";
let deviceId;
const created = [];
try {
  const pairing = await ok("/api/pairing", { method: "POST", body: {} });
  const enroll = spawnSync(agentBinary, ["--config", configPath, "enroll", "--control-url", base,
    "--pairing-code", pairing.pairingCode, "--allowed-root", tempRoot], { encoding: "utf8" });
  if (enroll.status !== 0) throw new Error(`enrollment failed: ${enroll.stderr || enroll.stdout}`);
  deviceId = JSON.parse(fs.readFileSync(configPath, "utf8")).deviceId;
  agent = spawn(agentBinary, ["--config", configPath, "run"], {
    stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, RUST_LOG: "info", XDG_DATA_HOME: path.join(tempRoot, "xdg-data") },
  });
  agent.stdout.on("data", (c) => { agentLog += c; });
  agent.stderr.on("data", (c) => { agentLog += c; });
  await waitFor("agent online", async () => (await ok("/api/devices")).items.some((d) => d.id === deviceId && d.online));
  const organizationId = (await db.query("select organization_id from devices where id=$1", [deviceId])).rows[0].organization_id;
  console.log("alerts-e2e: agent enrolled and online");

  // 1. A round writes one sample for the device (the gateway samples itself).
  const first = await round();
  assert.ok(first.devices >= 1 && first.contacted >= 1, JSON.stringify(first));
  const sample = (await db.query(
    "select online,cpu,mem,disk,disk_mount from device_metric_samples where device_id=$1 order by at desc limit 1", [deviceId])).rows[0];
  assert.ok(sample, "a sample row");
  assert.equal(sample.online, true);
  assert.ok(sample.disk > 0 && sample.disk < 100, `disk ${sample.disk}`);
  assert.equal(typeof sample.cpu, "number");
  console.log(`alerts-e2e: round ok (${first.devices} device(s), ${first.durationMs} ms), sample disk ${sample.disk.toFixed(1)} % on ${sample.disk_mount}`);
  const deep = await round(true);
  assert.ok(deep.deepChecked >= 1, `5-minute checks ran: ${JSON.stringify(deep)}`);
  console.log(`alerts-e2e: 5-minute checks ok (${deep.deepChecked} target(s), ${deep.durationMs} ms)`);

  // 2. Force the disk rule on this device: threshold 1 %, one sample.
  const set = await ok("/api/alert-settings/rules", { method: "PUT", body: { deviceId, rule: "disk_full", threshold: 1, samples: 1 } });
  assert.deepEqual(set.rule, { rule: "disk_full", severity: "critical", kind: "percent", enabled: true, threshold: 1, clearBelow: 0, samples: 1, source: "target" });
  await round();
  const list = await ok("/api/alerts?state=open");
  const event = list.items.find((i) => i.deviceId === deviceId && i.rule === "disk_full");
  assert.ok(event, `disk_full open after one round: ${JSON.stringify(list).slice(0, 600)}`);
  assert.deepEqual(Object.keys(event).sort(), ["acknowledgedAt", "acknowledgedBy", "deviceId", "id", "message", "openedAt",
    "resolvedAt", "rule", "severity", "sshTargetId", "state", "subject", "targetName", "updatedAt", "value"]);
  assert.equal(event.state, "open");
  assert.equal(event.severity, "critical");
  assert.equal(event.sshTargetId, null);
  assert.match(event.message, /^disk %\d+ dolu/);
  assert.ok(event.value > 1);
  assert.match(list.observedAt, /^\d{4}-\d\d-\d\dT/);
  console.log(`alerts-e2e: disk_full opened within one round: "${event.message}"`);
  // A second round does not open it again.
  await round();
  assert.equal((await db.query("select count(*)::int as n from alert_events where device_id=$1 and rule='disk_full'", [deviceId])).rows[0].n, 1);

  // 3. MCP alerts_list sees it.
  const viaMcp = await mcp("alerts_list", { state: "open" });
  assert.ok(viaMcp.items.some((i) => i.id === event.id), JSON.stringify(viaMcp).slice(0, 400));
  assert.match(viaMcp.note, /nothing runs because of an alert/);

  // 4. Isolation: another workspace cannot read or acknowledge it.
  const other = (await db.query("insert into organizations(name) values('alerts-e2e other') returning id")).rows[0].id;
  created.push(other);
  const stranger = await apiToken(other, "owner");
  assert.equal((await request(`/api/alerts/${event.id}`, { headers: stranger })).status, 404);
  assert.equal((await request(`/api/alerts/${event.id}/acknowledge`, { method: "POST", headers: stranger })).status, 404);
  assert.ok(!(await ok("/api/alerts?state=all", { headers: stranger })).items.some((i) => i.id === event.id));
  assert.ok(!(await mcpAs(stranger)).items.some((i) => i.id === event.id));
  assert.equal((await request("/api/alert-settings/rules", { method: "PUT", headers: stranger, body: { deviceId, rule: "disk_full", threshold: 50 } })).status, 404);
  console.log("alerts-e2e: another workspace cannot read, acknowledge or configure it");

  // 5. RBAC: a viewer cannot change rules or mutes, but may acknowledge.
  const viewer = await apiToken(organizationId, "viewer");
  assert.equal((await request("/api/alert-settings/rules", { method: "PUT", headers: viewer, body: { deviceId, rule: "disk_full", threshold: 50 } })).status, 403);
  assert.equal((await request("/api/alert-settings/mutes", { method: "POST", headers: viewer, body: { deviceId, minutes: 30 } })).status, 403);
  const acked = await ok(`/api/alerts/${event.id}/acknowledge`, { method: "POST", headers: viewer });
  assert.equal(acked.state, "acknowledged");
  assert.ok(acked.acknowledgedAt && acked.acknowledgedBy);
  assert.equal((await ok(`/api/alerts/${event.id}`)).state, "acknowledged");
  console.log("alerts-e2e: viewer acknowledged it; viewer refused for rules and mutes");

  // 6. Settings: effective rules per target, a mute and its removal.
  const settings = await ok("/api/alert-settings");
  const target = settings.targets.find((t) => t.deviceId === deviceId);
  assert.equal(target.rules.find((r) => r.rule === "disk_full").source, "target");
  assert.equal(settings.rules.find((r) => r.rule === "disk_full").threshold, 90);
  const mute = await ok("/api/alert-settings/mutes", { method: "POST", body: { deviceId, minutes: 30 } });
  assert.ok(Date.parse(mute.until) > Date.now() + 25 * 60_000);
  assert.ok((await ok("/api/alert-settings")).targets.find((t) => t.deviceId === deviceId).mutedUntil);
  await ok(`/api/alert-settings/mutes/${mute.id}`, { method: "DELETE" });
  assert.equal((await ok("/api/alert-settings")).targets.find((t) => t.deviceId === deviceId).mutedUntil, null);

  // 7. Threshold back up: the next round resolves it (the apps poll with since).
  const since = (await ok("/api/alerts?state=all")).observedAt;
  await ok("/api/alert-settings/rules", { method: "PUT", body: { deviceId, rule: "disk_full", threshold: 99.9, clearBelow: 99.8 } });
  await round();
  const resolved = await ok(`/api/alerts/${event.id}`);
  assert.equal(resolved.state, "resolved");
  assert.ok(resolved.resolvedAt);
  const changed = await ok(`/api/alerts?state=all&since=${encodeURIComponent(since)}`);
  assert.ok(changed.items.some((i) => i.id === event.id && i.state === "resolved"), "since returns the resolution");
  assert.ok(!(await ok("/api/alerts?state=open")).items.some((i) => i.id === event.id));
  console.log("alerts-e2e: threshold raised, resolved in the next round; ?since= returns the change");

  // 8. Audited admin changes.
  const audit = (await db.query(
    "select tool,outcome from audit_logs where organization_id=$1 and tool like 'alerts.%' and created_at > now() - interval '10 minutes'", [organizationId])).rows;
  for (const tool of ["alerts.rule", "alerts.mute", "alerts.unmute", "alerts.acknowledge"]) {
    assert.ok(audit.some((r) => r.tool === tool && r.outcome === "success"), `${tool} audited`);
  }
  await ok("/api/alert-settings/rules", { method: "PUT", body: { deviceId, rule: "disk_full", reset: true } });
  console.log("alerts-e2e: ok");
} catch (error) {
  console.error(agentLog.slice(-4000));
  throw error;
} finally {
  if (agent && agent.exitCode === null) agent.kill();
  for (const org of created) await db.query("delete from organizations where id=$1", [org]).catch(() => {});
  if (deviceId) await db.query("update devices set revoked_at=now() where id=$1", [deviceId]).catch(() => {});
  await db.end();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

async function mcpAs(headers) {
  const r = await ok("/mcp", { method: "POST", headers, body: { jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name: "alerts_list", arguments: { state: "all" } } } });
  return JSON.parse(r.result.content[0].text);
}
