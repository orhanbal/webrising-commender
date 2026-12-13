// Endpoint checks (P5b) with a real agent: checks created over REST; the
// gateway path refuses internal targets (target_not_public); the device path
// checks local HTTP, TCP and TLS servers on the agent's machine (a self-signed
// certificate: tls_untrusted with its expiry, and a tls_expiry alert); the
// scheduler runs a new check by itself; endpoint_down opens after 2 failures
// and resolves on the first success; muting one check (it keeps running and
// its alerts open, nothing is sent; admin only, audited); results, Dene (not stored), pause,
// delete, the 50-check limit, RBAC (a viewer reads only), an older agent
// (agent_update_required), endpoint_checks_list and incident_context over MCP.
//
// Needs a running gateway (TEST_BASE_URL, CONTROL_API_KEY), DATABASE_URL and
// the agent binary (AGENT_BINARY or target/debug), like alerts-e2e.mjs.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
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
const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "commender-endpoint-e2e-")));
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
async function apiToken(organizationId, role) {
  const token = "wrc_" + crypto.randomBytes(36).toString("base64url");
  await db.query("insert into api_tokens(organization_id,name,role,token_hash,created_by) values($1,$2,$3,$4,'endpoint-e2e')",
    [organizationId, `endpoint-e2e ${role}`, role, crypto.createHash("sha256").update(token).digest("hex")]);
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}
let rpcId = 1;
async function mcp(name, args, headers = control) {
  const body = await ok("/mcp", { method: "POST", headers, body: { jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } } });
  return JSON.parse(body.result.content[0].text);
}
function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

/** A self-signed certificate valid for `days` (openssl, as on every CI runner). */
function selfSigned(days) {
  const key = path.join(tempRoot, "key.pem"), cert = path.join(tempRoot, "cert.pem");
  const r = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", String(days),
    "-subj", "/CN=endpoint-e2e.test/O=WECOMMANDER E2E", "-keyout", key, "-out", cert], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`openssl failed: ${r.stderr}`);
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

let agent;
let agentLog = "";
let deviceId;
const servers = [];
const createdOrgs = [];
const createdChecks = [];
try {
  // Local targets on the agent's machine: HTTP (switchable), TCP and HTTPS with a 10-day self-signed certificate.
  let healthy = true;
  const web = http.createServer((req, res) => {
    if (req.url === "/health" && healthy) { res.writeHead(200, { "content-type": "text/plain" }); res.end("status: healthy"); return; }
    res.writeHead(503); res.end("down");
  });
  const webPort = await listen(web);
  const tcp = net.createServer((socket) => socket.end());
  const tcpPort = await listen(tcp);
  const pair = selfSigned(10);
  const secure = https.createServer({ key: pair.key, cert: pair.cert }, (_req, res) => res.end("secure"));
  const tlsPort = await listen(secure);
  servers.push(web, tcp, secure);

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
  const device = (await db.query("select organization_id,capabilities from devices where id=$1", [deviceId])).rows[0];
  const organizationId = device.organization_id;
  assert.ok(device.capabilities.includes("endpoint-check"), `capabilities ${JSON.stringify(device.capabilities)}`);
  console.log("endpoint-e2e: agent enrolled and online with the endpoint-check capability");
  const viaDevice = { kind: "device", id: deviceId };

  // 1. RBAC: a viewer reads only.
  const viewer = await apiToken(organizationId, "viewer");
  assert.ok(Array.isArray((await ok("/api/endpoint-checks", { headers: viewer })).checks));
  const refused = await request("/api/endpoint-checks", { method: "POST", headers: viewer, body: { name: "x", kind: "tcp", target: `127.0.0.1:${tcpPort}`, via: viaDevice } });
  assert.deepEqual([refused.status, refused.body.error], [403, "forbidden"]);
  assert.equal((await request("/api/endpoint-checks/test", { method: "POST", headers: viewer, body: { kind: "tcp", target: `127.0.0.1:${tcpPort}`, via: viaDevice } })).status, 403);
  console.log("endpoint-e2e: viewer cannot create or try (403)");

  // 2. The gateway path refuses internal targets, by literal and by name.
  for (const body of [
    { name: "Local web", kind: "http", target: `http://127.0.0.1:${webPort}/health`, via: { kind: "gateway" } },
    { name: "Local name", kind: "tcp", target: `localhost:${tcpPort}`, via: { kind: "gateway" } },
    { name: "Metadata", kind: "http", target: "http://169.254.169.254/latest/meta-data/", via: { kind: "gateway" } },
  ]) {
    const r = await request("/api/endpoint-checks", { method: "POST", body });
    assert.deepEqual([r.status, r.body.error], [400, "target_not_public"], JSON.stringify(r.body));
  }
  const tried = await request("/api/endpoint-checks/test", { method: "POST", body: { kind: "tls", target: `127.0.0.1:${tlsPort}` } });
  assert.deepEqual([tried.status, tried.body.error], [400, "target_not_public"]);
  const invalid = await request("/api/endpoint-checks", { method: "POST", body: { name: "x", kind: "tcp", target: "no-port", via: viaDevice } });
  assert.deepEqual([invalid.status, invalid.body.error, invalid.body.field], [400, "invalid_check", "target"]);
  console.log("endpoint-e2e: the gateway path refuses 127.0.0.1, localhost and metadata addresses (target_not_public)");

  // 3. Dene: an unsaved check through the device, nothing stored.
  const before = (await db.query("select count(*)::int as n from endpoint_results")).rows[0].n;
  const test = await ok("/api/endpoint-checks/test", { method: "POST", body: {
    kind: "http", target: `http://127.0.0.1:${webPort}/health`, via: viaDevice, http: { method: "GET", expectStatus: "2xx", contains: "healthy", followRedirects: true } } });
  assert.equal(test.result.ok, true, JSON.stringify(test));
  assert.equal(test.result.status, 200);
  assert.equal((await db.query("select count(*)::int as n from endpoint_results")).rows[0].n, before, "a test is not stored");
  console.log(`endpoint-e2e: Dene through the agent: ok in ${test.result.latencyMs} ms, not stored`);

  // 4. A device HTTP check: the scheduler runs it by itself (a new check is due at once).
  const web1 = (await ok("/api/endpoint-checks", { method: "POST", body: {
    name: "E2E web", kind: "http", target: `http://127.0.0.1:${webPort}/health`, via: viaDevice, intervalSeconds: 60, timeoutMs: 5000,
    http: { method: "GET", expectStatus: "2xx", contains: "healthy", followRedirects: true } } })).check;
  createdChecks.push(web1.id);
  assert.deepEqual(Object.keys(web1).sort(), ["createdAt", "enabled", "http", "id", "intervalSeconds", "kind", "last", "muteId", "mutedUntil", "name", "openAlert",
    "state", "target", "timeoutMs", "tlsWarnDays", "updatedAt", "uptime24h", "via"]);
  assert.deepEqual(web1.via, viaDevice);
  assert.equal(web1.state, "unknown");
  const scheduled = await waitFor("scheduler ran the new check", async () => {
    const r = await ok(`/api/endpoint-checks/${web1.id}/results?hours=1`);
    return r.results.length ? r.results[0] : null;
  }, 40_000);
  assert.equal(scheduled.ok, true, JSON.stringify(scheduled));
  assert.equal(scheduled.checkId, web1.id);
  const listed = (await ok("/api/endpoint-checks", { headers: viewer })).checks.find((c) => c.id === web1.id);
  assert.deepEqual([listed.state, listed.uptime24h, listed.openAlert], ["up", 1, null]);
  assert.equal(listed.last.status, 200);
  console.log(`endpoint-e2e: the scheduler ran it: up, ${scheduled.latencyMs} ms, uptime 100 %`);

  // 5. Failures: endpoint_down opens after 2 in a row (run now), resolves on the first success.
  healthy = false;
  const fail1 = (await ok(`/api/endpoint-checks/${web1.id}/run`, { method: "POST" })).result;
  assert.deepEqual([fail1.ok, fail1.status, fail1.error], [false, 503, "unexpected_status"]);
  const openDown = async () => (await ok("/api/alerts?state=open")).items.find((a) => a.endpointCheckId === web1.id && a.rule === "endpoint_down");
  assert.equal(await openDown(), undefined, "one failure opens nothing");
  await ok(`/api/endpoint-checks/${web1.id}/run`, { method: "POST" });
  const down = await openDown();
  assert.ok(down, "endpoint_down after 2 failures");
  assert.deepEqual([down.severity, down.subject, down.targetName, down.deviceId, down.sshTargetId, down.message],
    ["critical", web1.id, "E2E web", null, null, "Uç nokta erişilemiyor: E2E web"]);
  const viaMcpAlerts = await mcp("alerts_list", { state: "open" });
  assert.ok(viaMcpAlerts.items.some((a) => a.id === down.id));
  const downList = (await ok("/api/endpoint-checks")).checks.find((c) => c.id === web1.id);
  assert.deepEqual([downList.state, downList.openAlert], ["down", { id: down.id, rule: "endpoint_down", severity: "critical" }]);
  console.log(`endpoint-e2e: endpoint_down opened after 2 failures: "${down.message}"`);

  // incident_context for the endpoint alert: the check's failures and recoveries, no machine sections.
  healthy = true;
  const recovered = (await ok(`/api/endpoint-checks/${web1.id}/run`, { method: "POST" })).result;
  assert.equal(recovered.ok, true);
  const resolved = await ok(`/api/alerts/${down.id}`);
  assert.equal(resolved.state, "resolved");
  const ctx = await mcp("incident_context", { alert_id: down.id });
  assert.equal(ctx.target.kind, "endpoint");
  assert.equal(ctx.target.id, web1.id);
  assert.equal(ctx.target.name, "E2E web");
  assert.equal(ctx.partial, false);
  assert.deepEqual(ctx.metrics, { samples: [], now: null });
  assert.ok(ctx.timeline.some((e) => e.kind === "offline" && e.text === "Endpoint check failed"), JSON.stringify(ctx.timeline).slice(0, 800));
  assert.ok(ctx.timeline.some((e) => e.kind === "online" && e.text === "Endpoint check succeeded again"));
  assert.ok(ctx.timeline.some((e) => e.kind === "alert_resolved" && e.ref.alertId === down.id));
  assert.ok(ctx.endpoint.results.length >= 4 && ctx.endpoint.check.id === web1.id);
  const ctxRest = await ok(`/api/alerts/${down.id}/context`, { headers: viewer });
  assert.equal(ctxRest.target.kind, "endpoint");
  const results = await ok(`/api/endpoint-checks/${web1.id}/results?hours=24`, { headers: viewer });
  assert.deepEqual(results.results.map((r) => r.ok), [true, false, false, true], "newest first");
  console.log("endpoint-e2e: resolved on the first success; incident_context shows the failures and the recovery");

  // 5b. Mute one check: admin only; it keeps running and its alert still opens (claimed, nothing sent); listed with its name; unmuted.
  assert.equal((await request("/api/alert-settings/mutes", { method: "POST", headers: viewer, body: { endpointCheckId: web1.id, minutes: 60 } })).status, 403);
  const checkMute = await ok("/api/alert-settings/mutes", { method: "POST", body: { endpointCheckId: web1.id, minutes: 60 } });
  assert.equal(checkMute.endpointCheckId, web1.id);
  assert.ok(Date.parse(checkMute.until) > Date.now() + 55 * 60_000);
  const mutedListed = (await ok("/api/endpoint-checks", { headers: viewer })).checks.find((c) => c.id === web1.id);
  assert.deepEqual([mutedListed.mutedUntil, mutedListed.muteId], [checkMute.until, checkMute.id]);
  const mutedSettings = await ok("/api/alert-settings", { headers: viewer });
  assert.deepEqual(mutedSettings.mutes.filter((m) => m.endpointCheckId === web1.id).map((m) => [m.id, m.targetName, m.deviceId, m.sshTargetId]),
    [[checkMute.id, "E2E web", null, null]]);
  assert.equal(mutedSettings.workspaceMutedUntil, null, "a check's mute is not the workspace's");
  const unknownCheck = await request("/api/alert-settings/mutes", { method: "POST", body: { endpointCheckId: crypto.randomUUID(), minutes: 60 } });
  assert.deepEqual([unknownCheck.status, unknownCheck.body.error], [404, "check_not_found"]);
  healthy = false;
  await ok(`/api/endpoint-checks/${web1.id}/run`, { method: "POST" });
  await ok(`/api/endpoint-checks/${web1.id}/run`, { method: "POST" });
  const mutedDown = await openDown();
  assert.ok(mutedDown, "a muted check's alert still opens");
  const claimed = (await db.query("select notified_state from alert_events where id=$1", [mutedDown.id])).rows[0];
  assert.equal(claimed.notified_state, "open", "its notification was claimed (and skipped), not left for later");
  await ok(`/api/alert-settings/mutes/${checkMute.id}`, { method: "DELETE" });
  const unmutedCheck = (await ok(`/api/endpoint-checks/${web1.id}`)).check;
  assert.deepEqual([unmutedCheck.mutedUntil, unmutedCheck.muteId], [null, null]);
  healthy = true;
  await ok(`/api/endpoint-checks/${web1.id}/run`, { method: "POST" });
  assert.equal((await ok(`/api/alerts/${mutedDown.id}`)).state, "resolved");
  const muteAudit = (await db.query(
    "select tool,detail from audit_logs where organization_id=$1 and tool in ('alerts.mute','alerts.unmute') and created_at > now() - interval '10 minutes'",
    [organizationId])).rows;
  for (const tool of ["alerts.mute", "alerts.unmute"]) {
    assert.ok(muteAudit.some((r) => r.tool === tool && String(r.detail).includes(web1.id)), `${tool} audited with the check`);
  }
  console.log("endpoint-e2e: muted one check: it kept running, its alert opened quietly; listed as \"E2E web\"; unmuted; audited");

  // 6. TCP and TLS checks through the device.
  const tcpCheck = (await ok("/api/endpoint-checks", { method: "POST", body: { name: "E2E tcp", kind: "tcp", target: `127.0.0.1:${tcpPort}`, via: viaDevice } })).check;
  createdChecks.push(tcpCheck.id);
  const tcpResult = (await ok(`/api/endpoint-checks/${tcpCheck.id}/run`, { method: "POST" })).result;
  assert.equal(tcpResult.ok, true, JSON.stringify(tcpResult));
  const tlsCheck = (await ok("/api/endpoint-checks", { method: "POST", body: { name: "E2E tls", kind: "tls", target: `127.0.0.1:${tlsPort}`, via: viaDevice } })).check;
  createdChecks.push(tlsCheck.id);
  assert.equal(tlsCheck.tlsWarnDays, 14);
  const tlsResult = (await ok(`/api/endpoint-checks/${tlsCheck.id}/run`, { method: "POST" })).result;
  assert.deepEqual([tlsResult.ok, tlsResult.error], [false, "tls_untrusted"], JSON.stringify(tlsResult));
  const days = (Date.parse(tlsResult.tlsExpiresAt) - Date.now()) / 86_400_000;
  assert.ok(days > 9 && days <= 10.01, `expires in ${days} days`);
  assert.equal(tlsResult.tlsSubject, "CN=endpoint-e2e.test, O=WECOMMANDER E2E");
  assert.equal(tlsResult.tlsIssuer, "CN=endpoint-e2e.test, O=WECOMMANDER E2E");
  const tlsAlert = (await ok("/api/alerts?state=open")).items.find((a) => a.endpointCheckId === tlsCheck.id && a.rule === "tls_expiry");
  assert.ok(tlsAlert, "tls_expiry within 14 days");
  assert.deepEqual([tlsAlert.severity, tlsAlert.value, tlsAlert.message], ["warning", 10, "TLS sertifikası 10 gün içinde bitiyor: E2E tls"]);
  const httpsCheck = await ok("/api/endpoint-checks/test", { method: "POST", body: { kind: "http", target: `https://127.0.0.1:${tlsPort}/`, via: viaDevice } });
  assert.deepEqual([httpsCheck.result.ok, httpsCheck.result.error, httpsCheck.result.tlsExpiresAt], [false, "tls_untrusted", tlsResult.tlsExpiresAt]);
  console.log(`endpoint-e2e: tcp ok; tls_untrusted with expiry ${tlsResult.tlsExpiresAt}; tls_expiry warning opened`);

  // 7. Pause resolves its alerts; the scheduler leaves it alone.
  const paused = (await ok(`/api/endpoint-checks/${tlsCheck.id}`, { method: "PATCH", body: { enabled: false } })).check;
  assert.equal(paused.state, "paused");
  assert.equal((await ok(`/api/alerts/${tlsAlert.id}`)).state, "resolved");
  console.log("endpoint-e2e: paused: its tls_expiry alert resolved");

  // 8. An older agent (no endpoint-check capability): agent_update_required.
  await db.query("update devices set capabilities = capabilities - 'endpoint-check' where id=$1", [deviceId]);
  const older = (await ok(`/api/endpoint-checks/${tcpCheck.id}/run`, { method: "POST" })).result;
  assert.deepEqual([older.ok, older.error], [false, "agent_update_required"]);
  await db.query("update devices set capabilities = capabilities || '[\"endpoint-check\"]'::jsonb where id=$1", [deviceId]);
  console.log("endpoint-e2e: an older agent reports agent_update_required");

  // 9. MCP endpoint_checks_list (read-only, a viewer too).
  const viaMcp = await mcp("endpoint_checks_list", {}, viewer);
  assert.ok(viaMcp.checks.some((c) => c.id === web1.id && c.state === "up"));
  assert.match(viaMcp.note, /read-only/);
  console.log(`endpoint-e2e: endpoint_checks_list lists ${viaMcp.checks.length} check(s)`);

  // 10. Limit: 50 per workspace.
  const have = (await db.query("select count(*)::int as n from endpoint_checks where organization_id=$1", [organizationId])).rows[0].n;
  await db.query(
    `insert into endpoint_checks(organization_id,name,kind,target,via_device_id,enabled)
     select $1,'filler '||g,'tcp','127.0.0.1:9',$2,false from generate_series(1,$3::int) g`,
    [organizationId, deviceId, 50 - have]);
  const full = await request("/api/endpoint-checks", { method: "POST", body: { name: "one too many", kind: "tcp", target: `127.0.0.1:${tcpPort}`, via: viaDevice } });
  assert.deepEqual([full.status, full.body.error], [409, "limit_reached"]);
  await db.query("delete from endpoint_checks where organization_id=$1 and name like 'filler %'", [organizationId]);
  console.log("endpoint-e2e: the 51st check is refused (409 limit_reached)");

  // 11. Another workspace sees nothing.
  const other = (await db.query("insert into organizations(name) values('endpoint-e2e other') returning id")).rows[0].id;
  createdOrgs.push(other);
  const stranger = await apiToken(other, "owner");
  assert.deepEqual((await ok("/api/endpoint-checks", { headers: stranger })).checks, []);
  assert.equal((await request(`/api/endpoint-checks/${web1.id}/results`, { headers: stranger })).status, 404);
  assert.equal((await request(`/api/endpoint-checks/${web1.id}`, { method: "DELETE", headers: stranger })).status, 404);

  // 11b. Ağ ve güvenlik (P5c): a viewer reads the device's network and
  // security summary, with tls_certificates from an endpoint check on the
  // device's name; another workspace gets 404; an older agent
  // agent_update_required (REST and MCP).
  {
    assert.ok(device.capabilities.includes("network-security"), `capabilities ${JSON.stringify(device.capabilities)}`);
    const deviceName = (await db.query("select name from devices where id=$1", [deviceId])).rows[0].name;
    const tlsCheck = (await db.query(
      `insert into endpoint_checks(organization_id,name,kind,target,enabled,tls_warn_days)
       values($1,'netsec-e2e cert','tls',$2,false,14) returning id`, [organizationId, `${deviceName.toLowerCase()}:443`])).rows[0].id;
    createdChecks.push(tlsCheck);
    await db.query("insert into endpoint_results(check_id,organization_id,ok,tls_expires_at) values($1,$2,true,now() + interval '6 days')",
      [tlsCheck, organizationId]);
    const network = await ok(`/api/devices/${deviceId}/network`, { headers: viewer });
    assert.ok(Array.isArray(network.ports.ports), JSON.stringify(network).slice(0, 400));
    assert.ok(network.ports.ports.some((p) => p.port === webPort && p.address === "127.0.0.1" && p.exposed === false), "the local web server is listed, not exposed");
    assert.equal(typeof network.firewall.summary, "string", JSON.stringify(network.firewall));
    const summary = await ok(`/api/devices/${deviceId}/security`, { headers: viewer });
    const tls = summary.checks.find((c) => c.id === "tls_certificates");
    assert.ok(tls, JSON.stringify(summary.checks.map((c) => c.id)));
    assert.equal(tls.status, "warn");
    assert.match(tls.detail, /netsec-e2e cert: 6 days left/);
    const viewerMcp = await mcp("security_summary", { device_id: deviceId }, viewer);
    assert.ok(viewerMcp.checks.some((c) => c.id === "exposed_ports"), JSON.stringify(viewerMcp).slice(0, 300));
    assert.ok(Array.isArray((await mcp("listening_ports", { device_id: deviceId }, viewer)).ports));
    assert.equal(typeof (await mcp("firewall_status", { device_id: deviceId }, viewer)).summary, "string");
    for (const op of ["network", "security"]) {
      const r = await request(`/api/devices/${deviceId}/${op}`, { headers: stranger });
      assert.deepEqual([r.status, r.body.error], [404, "device_not_found"], op);
    }
    assert.match(JSON.stringify(await mcp("listening_ports", { device_id: deviceId }, stranger)), /device_not_found/);
    await db.query("update devices set capabilities = capabilities - 'network-security' where id=$1", [deviceId]);
    const old = await request(`/api/devices/${deviceId}/network`, { headers: viewer });
    assert.deepEqual([old.status, old.body.error], [422, "agent_update_required"]);
    assert.equal((await mcp("security_summary", { device_id: deviceId })).error, "agent_update_required");
    await db.query("update devices set capabilities = capabilities || '[\"network-security\"]'::jsonb where id=$1", [deviceId]);
    console.log(`endpoint-e2e: network and security ok for a viewer (${network.ports.ports.length} ports, tls_certificates ${tls.status}); other workspace 404; older agent agent_update_required`);
  }

  // 12. Delete: gone, audited; a deleted check's mute goes with it.
  await ok("/api/alert-settings/mutes", { method: "POST", body: { endpointCheckId: tcpCheck.id, minutes: 30 } });
  for (const id of createdChecks.splice(0)) assert.deepEqual(await ok(`/api/endpoint-checks/${id}`, { method: "DELETE" }), { ok: true });
  assert.equal((await request(`/api/endpoint-checks/${web1.id}`)).status, 404);
  assert.equal((await db.query("select count(*)::int as n from alert_mutes where endpoint_check_id=$1", [tcpCheck.id])).rows[0].n, 0);
  const audit = (await db.query(
    "select tool from audit_logs where organization_id=$1 and tool like 'app.endpoint_check_%' and created_at > now() - interval '10 minutes'", [organizationId])).rows;
  for (const tool of ["app.endpoint_check_create", "app.endpoint_check_update", "app.endpoint_check_delete", "app.endpoint_check_run", "app.endpoint_check_test"]) {
    assert.ok(audit.some((r) => r.tool === tool), `${tool} audited`);
  }
  console.log("endpoint-e2e: deleted; create, update, delete, run and test are audited");
  console.log("endpoint-e2e: ok");
} catch (error) {
  console.error(agentLog.slice(-4000));
  throw error;
} finally {
  if (agent && agent.exitCode === null) agent.kill();
  for (const s of servers) s.close();
  for (const id of createdChecks) await db.query("delete from endpoint_checks where id=$1", [id]).catch(() => {});
  for (const org of createdOrgs) await db.query("delete from organizations where id=$1", [org]).catch(() => {});
  if (deviceId) await db.query("update devices set revoked_at=now() where id=$1", [deviceId]).catch(() => {});
  await db.end();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
