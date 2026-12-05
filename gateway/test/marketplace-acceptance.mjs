// Marketplace Security Acceptance Gate (docs/marketplace/MARKETPLACE_RELEASE_V1_PLAN.md §6):
// connection profiles, per-connection rate limits and the audit trail of OAuth
// connections, against a live local gateway and PostgreSQL.
// Like security-gate-boundaries.mjs it refuses anything but an isolated
// localhost target and creates throwaway organizations and offline devices.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import pg from "pg";
import { hashPassword } from "../dist/browser-auth.js";

const base = process.env.TEST_BASE_URL || "http://127.0.0.1:8787";
const publicBase = (process.env.PUBLIC_BASE_URL || base).replace(/\/$/, "");
const databaseUrl = process.env.DATABASE_URL || "";
const loopback = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
if (process.env.SECURITY_GATE_ISOLATED !== "true" ||
    !loopback.has(new URL(base).hostname) ||
    !databaseUrl || !loopback.has(new URL(databaseUrl).hostname)) {
  throw new Error("Marketplace gate refuses non-isolated targets: set SECURITY_GATE_ISOLATED=true and use localhost gateway + PostgreSQL");
}

const db = new pg.Client({ connectionString: databaseUrl });
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const orgIds = [], userIds = [], clientIds = [];
let rpcId = 0;
let passed = 0;

function check(condition, description) {
  assert.ok(condition, description);
  passed++;
  console.log("PASS " + description);
}

async function mcp(token, method, params) {
  const response = await fetch(base + "/mcp", {
    method: "POST",
    headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(response.status, 200, "MCP " + method + " HTTP status");
  return (await response.json()).result;
}
async function call(token, name, args) {
  const result = await mcp(token, "tools/call", { name, arguments: args });
  return JSON.parse(result.content[0].text);
}

/** An organization with an owner, a full-trust offline Linux device and an OAuth client. */
async function fixture(name) {
  const org = (await db.query("insert into organizations(name) values($1) returning id", ["Marketplace gate " + name + " " + crypto.randomUUID()])).rows[0].id;
  orgIds.push(org);
  const user = (await db.query("insert into users(email,password_hash,email_verified_at) values($1,'x',now()) returning id",
    ["marketplace-gate-" + crypto.randomUUID() + "@example.test"])).rows[0].id;
  userIds.push(user);
  await db.query("insert into organization_members(organization_id,user_id,role) values($1,$2,'owner')", [org, user]);
  const device = crypto.randomUUID();
  await db.query(
    "insert into devices(id,organization_id,name,hostname,platform,token_hash,trust_level) values($1,$2,$3,'test-host','linux',$4,'full')",
    [device, org, "marketplace-gate-" + name, sha256(crypto.randomUUID())]);
  const client = "mcp_" + crypto.randomBytes(12).toString("hex");
  clientIds.push(client);
  await db.query("insert into oauth_clients(client_id,client_name,redirect_uris,client_kind) values($1,'Claude',$2::jsonb,'claude')",
    [client, JSON.stringify(["https://claude.ai/api/mcp/auth_callback"])]);
  return { org, user, device, client };
}

/** A connection (oauth_sessions row) and its access token; profile undefined uses the column default. */
async function connection(f, profile) {
  const access = "wrco_" + crypto.randomBytes(32).toString("base64url");
  const columns = profile ? ",profile" : "";
  const values = profile ? ",$7" : "";
  const params = [f.client, f.user, f.org, publicBase + "/mcp", sha256(access), sha256("wrcr_" + crypto.randomUUID())];
  if (profile) params.push(profile);
  const row = (await db.query(
    `insert into oauth_sessions(client_id,user_id,organization_id,resource,scope,access_hash,refresh_hash,access_expires_at,refresh_expires_at${columns})
     values($1,$2,$3,$4,'mcp:tools',$5,$6,now()+interval '1 hour',now()+interval '30 days'${values}) returning id,profile`, params)).rows[0];
  return { token: access, id: row.id, profile: row.profile };
}


/** A member with a password who can sign in (consent page, /api/connections). */
async function member(orgId, role = "owner") {
  const password = "marketplace-" + crypto.randomBytes(16).toString("hex");
  const email = "marketplace-member-" + crypto.randomUUID() + "@example.test";
  const id = (await db.query("insert into users(email,password_hash,email_verified_at) values($1,$2,now()) returning id",
    [email, await hashPassword(password)])).rows[0].id;
  userIds.push(id);
  await db.query("insert into organization_members(organization_id,user_id,role) values($1,$2,$3)", [orgId, id, role]);
  const login = await fetch(base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password, organizationId: orgId }), signal: AbortSignal.timeout(10000) });
  assert.equal(login.status, 200, "member login");
  const body = await login.json();
  const cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return { id, email, password, cookie, csrf: body.csrfToken };
}
async function api(session, route, method = "GET", body) {
  const response = await fetch(base + route, { method, headers: { cookie: session.cookie, "x-csrf-token": session.csrf,
    ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000) });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
async function outbox() {
  return Number((await db.query("select count(*) from mail_outbox")).rows[0].count);
}
const REDIRECT = "http://127.0.0.1:33418/callback";
async function registerClient(name) {
  const r = await fetch(base + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT] }) });
  const client = await r.json();
  clientIds.push(client.client_id);
  return client.client_id;
}
function authorizeParams(clientId) {
  const verifier = crypto.randomBytes(48).toString("base64url");
  return { verifier, params: { response_type: "code", client_id: clientId, redirect_uri: REDIRECT,
    code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    resource: publicBase + "/mcp", scope: "mcp:tools", state: crypto.randomUUID() } };
}

async function approvals(f) {
  return Number((await db.query("select count(*) from approval_requests where organization_id=$1", [f.org])).rows[0].count);
}

try {
  await db.connect();

  // MSAG-01: a new connection is managed.
  const a = await fixture("profiles");
  const managed = await connection(a);
  check(managed.profile === "managed", "MSAG-01 a new OAuth connection starts with the managed profile");

  // MSAG-02: managed + full-trust device: a command waits for a human approval.
  const exec = await call(managed.token, "process_exec", { device_id: a.device, command: "echo marketplace-gate" });
  check(exec.error === "approval_required", "MSAG-02 managed connection on a full-trust device: process_exec needs an approval");
  const trusted = await connection(a, "trusted");
  const trustedExec = await call(trusted.token, "process_exec", { device_id: a.device, command: "echo marketplace-gate" });
  check(trustedExec.error !== "approval_required", "MSAG-02 control: a trusted connection keeps the device's full trust");

  // A medium-risk write needs an approval only in a managed connection.
  const write = { device_id: a.device, path: "/tmp/marketplace-gate.txt", content_base64: Buffer.from("x").toString("base64") };
  check((await call(managed.token, "fs_write", write)).error === "approval_required", "MSAG-02 managed connection: a file write needs an approval");
  check((await call(trusted.token, "fs_write", write)).error !== "approval_required", "MSAG-02 control: a trusted connection writes without one");

  // MSAG-03: the command allowlist does not replace the approval in a managed connection.
  const b = await fixture("allowlist");
  await db.query("update devices set trust_level='standard' where id=$1", [b.device]);
  await db.query("insert into device_command_allowlist(organization_id,device_id,pattern,created_by) values($1,$2,'uptime','marketplace-gate')", [b.org, b.device]);
  const bManaged = await connection(b);
  const bTrusted = await connection(b, "trusted");
  check((await call(bManaged.token, "process_exec", { device_id: b.device, command: "uptime" })).error === "approval_required",
    "MSAG-03 managed connection: an allowlisted command still needs an approval");
  check((await call(bTrusted.token, "process_exec", { device_id: b.device, command: "uptime" })).error !== "approval_required",
    "MSAG-03 control: a trusted connection uses the allowlist");
  // MSAG-03: autonomous mode (full trust for a set time) does not skip it either.
  const auto = await fixture("autonomy");
  await db.query("update devices set trust_level='full', trust_full_until=now()+interval '30 minutes' where id=$1", [auto.device]);
  const autoManaged = await connection(auto);
  const autoTrusted = await connection(auto, "trusted");
  check((await call(autoManaged.token, "process_exec", { device_id: auto.device, command: "echo autonomy" })).error === "approval_required",
    "MSAG-03 managed connection: a device in autonomous mode still needs an approval");
  check((await call(autoTrusted.token, "process_exec", { device_id: auto.device, command: "echo autonomy" })).error !== "approval_required",
    "MSAG-03 control: a trusted connection uses autonomous mode");

  const targets = await call(managed.token, "targets_list", {});
  check(targets.connection_profile === "managed" && /approval/.test(targets.connection_note),
    "MR-07 targets_list tells a managed connection that every change needs an approval");

  // MSAG-04: a scheduled task on a full-trust device is automatic only in a trusted connection.
  const task = { device_id: a.device, name: "marketplace gate", command: "uptime", schedule: { kind: "cron", expr: "0 3 * * *" } };
  check((await call(managed.token, "scheduled_task_create", task)).error === "approval_required",
    "MSAG-04 managed connection: creating a scheduled task on a full-trust device needs an approval");
  check((await call(trusted.token, "scheduled_task_create", task)).error === undefined,
    "MSAG-04 control: a trusted connection creates it under the device's full trust");

  // MSAG-05: a read-only connection lists and runs only reads.
  const readOnly = await connection(a, "read_only");
  const listed = (await mcp(readOnly.token, "tools/list", {})).tools;
  check(listed.length > 10 && listed.every((t) => t.annotations.readOnlyHint || ["stop_search", "pause_search", "resume_search"].includes(t.name)),
    "MSAG-05 read-only connection: tools/list has only read tools (and search controls)");
  check(!listed.some((t) => t.name === "process_exec" || t.name === "fs_write"), "MSAG-05 read-only connection: no command or write tool is listed");
  const denied = await call(readOnly.token, "fs_write", write);
  check(denied.error === "forbidden_by_profile", "MSAG-05 read-only connection: fs_write is refused by the profile");
  check((await call(readOnly.token, "fs_list", { device_id: a.device, path: "/tmp" })).error !== "forbidden_by_profile",
    "MSAG-05 read-only connection: fs_list is allowed");
  const deniedAudit = await db.query("select 1 from audit_logs where organization_id=$1 and tool='fs_write' and outcome='denied' and via like $2",
    [a.org, "oauth:" + readOnly.id + ":%"]);
  check(deniedAudit.rowCount === 1, "MSAG-05 the refusal is in the audit log with the connection");

  // MSAG-10 / MSAG-13: 120 tool calls a minute per connection; another connection is not affected.
  const c = await fixture("limits");
  const busy = await connection(c, "trusted");
  const other = await connection(c, "trusted");
  let firstLimited = 0;
  for (let i = 1; i <= 121; i++) {
    const r = await call(busy.token, "devices_list", {});
    if (r.error === "rate_limited") { firstLimited = i; break; }
  }
  check(firstLimited === 121, "MSAG-10 the 121st tool call in a minute is refused with rate_limited");
  const limitedBody = await call(busy.token, "process_exec", { device_id: c.device, command: "echo x" });
  check(limitedBody.error === "rate_limited" && limitedBody.retry_after_seconds > 0, "MSAG-10 rate_limited says when to retry");
  check((await call(other.token, "devices_list", {})).error === undefined, "MSAG-13 another connection of the same user is not limited");

  // MSAG-11: 20 high-risk calls a minute (the same command reuses one pending approval).
  const d = await fixture("high-risk");
  const highRisk = await connection(d);
  let highLimited = 0;
  for (let i = 1; i <= 21; i++) {
    const r = await call(highRisk.token, "process_exec", { device_id: d.device, command: "echo same" });
    if (r.error === "rate_limited") { highLimited = i; break; }
  }
  check(highLimited === 21, "MSAG-11 the 21st high-risk tool call in a minute is refused");

  // MSAG-12: 10 new approval requests a minute; the 11th is not stored (no e-mail).
  const e = await fixture("approvals");
  const asking = await connection(e);
  let approvalLimited = 0;
  for (let i = 1; i <= 11; i++) {
    const r = await call(asking.token, "process_exec", { device_id: e.device, command: "echo request-" + i });
    if (r.error === "rate_limited") { approvalLimited = i; break; }
  }
  check(approvalLimited === 11, "MSAG-12 the 11th new approval request in a minute is refused");
  check(await approvals(e) === 10, "MSAG-12 only 10 approval requests were stored");

  // MSAG-17: every tool call of a connection is audited with the connection.
  const via = await db.query("select count(*)::int as n, count(*) filter (where via like $2)::int as with_via from audit_logs where organization_id=$1",
    [e.org, "oauth:" + asking.id + ":claude:managed"]);
  check(via.rows[0].n > 0 && via.rows[0].n === via.rows[0].with_via, "MSAG-17 audit records name the connection, client and profile");


  // ---------------- Sprint 2: connected apps page, consent page, notices
  const g = await fixture("sprint2");
  const owner = await member(g.org, "owner");
  const operator = await member(g.org, "operator");
  const ownerConn = await connection({ ...g, user: owner.id });
  const operatorConn = await connection({ ...g, user: operator.id });

  // MSAG-06: an AI app's own token cannot reach the connections API.
  const fromAi = await fetch(base + "/api/connections", { headers: { authorization: "Bearer " + ownerConn.token } });
  check(fromAi.status === 401, "MSAG-06 an OAuth token cannot list or change connections (/api is closed to it)");

  // Members see their own connections, owners all of the workspace.
  const ownerList = await api(owner, "/api/connections");
  const operatorList = await api(operator, "/api/connections");
  check(ownerList.status === 200 && ownerList.body.items.length === 2 && operatorList.body.items.length === 1 && operatorList.body.items[0].id === operatorConn.id,
    "MR-03 owners list every connection of the workspace, members only their own");
  check((await api(operator, `/api/connections/${ownerConn.id}/revoke`, "POST", {})).status === 404,
    "MR-03 a member cannot disconnect someone else's connection");

  // MSAG-07: widening to trusted needs the password and tells the admins.
  const before = await outbox();
  check((await api(owner, `/api/connections/${ownerConn.id}/profile`, "POST", { profile: "trusted" })).status === 403,
    "MSAG-07 widening a connection to trusted without the password is refused");
  check((await api(owner, `/api/connections/${ownerConn.id}/profile`, "POST", { profile: "trusted", currentPassword: "wrong-password-123" })).status === 403,
    "MSAG-07 a wrong password is refused");
  const widened = await api(owner, `/api/connections/${ownerConn.id}/profile`, "POST", { profile: "trusted", currentPassword: owner.password });
  const profileNow = (await db.query("select profile from oauth_sessions where id=$1", [ownerConn.id])).rows[0].profile;
  check(widened.status === 200 && profileNow === "trusted", "MSAG-07 with the password the connection becomes trusted");
  if (process.env.SMTP_HOST) {
    await new Promise((r) => setTimeout(r, 300));
    check(await outbox() > before, "MSAG-07 the admins' notice is queued (mail configured)");
  }
  check((await api(owner, `/api/connections/${ownerConn.id}/profile`, "POST", { profile: "read_only" })).status === 200,
    "MSAG-07 narrowing needs no password");
  const audited = await db.query("select count(*)::int as n from audit_logs where organization_id=$1 and tool='connection.profile'", [g.org]);
  check(audited.rows[0].n >= 4, "MSAG-07 profile changes and refusals are audited");

  // MSAG-08: disconnecting revokes the token at once.
  check((await call(operatorConn.token, "devices_list", {})).error === undefined, "MSAG-08 control: the connection works before it is disconnected");
  check((await api(operator, `/api/connections/${operatorConn.id}/revoke`, "POST", {})).status === 200, "MSAG-08 a member disconnects their own connection");
  const afterRevoke = await fetch(base + "/mcp", { method: "POST", headers: { authorization: "Bearer " + operatorConn.token, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list" }) });
  check(afterRevoke.status === 401, "MSAG-08 the disconnected connection's token is refused (401)");

  // MSAG-09: another workspace cannot see or touch these connections.
  const h = await fixture("sprint2-other");
  const stranger = await member(h.org, "owner");
  const strangerList = await api(stranger, "/api/connections");
  check(!strangerList.body.items.some((c) => c.id === ownerConn.id), "MSAG-09 another workspace does not list them");
  check((await api(stranger, `/api/connections/${ownerConn.id}/revoke`, "POST", {})).status === 404, "MSAG-09 another workspace cannot disconnect them (404)");
  check((await api(stranger, `/api/connections/${ownerConn.id}/profile`, "POST", { profile: "read_only" })).status === 404, "MSAG-09 nor change their profile");

  // MSAG-14 / MSAG-15: the consent page.
  const claude = await registerClient("Claude");
  const { verifier, params } = authorizeParams(claude);
  const query = new URLSearchParams(params).toString();
  const pageTr = await fetch(base + "/oauth/authorize?" + query, { headers: { cookie: owner.cookie, "accept-language": "tr-TR,tr;q=0.9" } });
  const htmlTr = await pageTr.text();
  check(/frame-ancestors 'none'/.test(pageTr.headers.get("content-security-policy") || ""), "MSAG-14 the consent page cannot be framed");
  check(htmlTr.includes("Claude") && htmlTr.includes("127.0.0.1:33418") && htmlTr.includes("Her değişiklikten önce bana sor") && !htmlTr.includes("ChatGPT"),
    "MSAG-15 consent (tr) names the client and where it returns, offers the profiles, no fixed \"ChatGPT\"");
  check(/name="profile" value="managed" checked/.test(htmlTr), "MSAG-15 managed is the preselected profile");
  const htmlEn = await (await fetch(base + "/oauth/authorize?" + query, { headers: { cookie: owner.cookie, "accept-language": "en-US" } })).text();
  check(htmlEn.includes("Connect Claude to WECOMMANDER") && htmlEn.includes('lang="en"'), "MSAG-15 consent is localized (en)");
  const post = (extra) => fetch(base + "/oauth/authorize", { method: "POST", redirect: "manual",
    headers: { cookie: owner.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...params, ...extra }) });
  check((await post({ decision: "allow" })).status === 403, "MSAG-14 a consent POST without the CSRF token is refused");
  const consentDenied = await post({ csrf_token: owner.csrf, decision: "deny" });
  check(consentDenied.status === 302 && new URL(consentDenied.headers.get("location")).searchParams.get("error") === "access_denied", "MSAG-14 deny returns access_denied");
  const noPassword = await post({ csrf_token: owner.csrf, decision: "allow", profile: "trusted" });
  check(noPassword.status === 200 && (await noPassword.text()).includes('role="alert"'), "MSAG-07 choosing trusted on the consent page without the password gives no code");
  const mailsBefore = await outbox();
  const granted = await post({ csrf_token: owner.csrf, decision: "allow", profile: "read_only" });
  check(granted.status === 302, "consent grant with the read-only profile");
  const code = new URL(granted.headers.get("location")).searchParams.get("code");
  const token = await fetch(base + "/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: claude, code, redirect_uri: REDIRECT, code_verifier: verifier, resource: publicBase + "/mcp" }) });
  const access = (await token.json()).access_token;
  const chosen = (await db.query("select profile from oauth_sessions where access_hash=$1", [sha256(access)])).rows[0]?.profile;
  check(chosen === "read_only", "MR-05 the profile chosen on the consent page is the connection's profile");
  const created = await db.query("select risk,via from audit_logs where tool='connection.create' and organization_id=$1 order by created_at desc limit 1", [g.org]);
  check(created.rowCount === 1 && /^oauth:[0-9a-f-]+:claude:read_only$/.test(created.rows[0].via),
    "MSAG-17 a new connection is audited with its connection id, client and profile");
  check((await call(access, "fs_write", write)).error === "forbidden_by_profile", "MR-05 and it is enforced");
  if (process.env.SMTP_HOST) {
    await new Promise((r) => setTimeout(r, 300));
    check(await outbox() > mailsBefore, "MR-11 a new connection queues an e-mail to the person who connected it");
  }

  // MR-07: approval_required says where to approve.
  const g2 = await connection(g);
  const pendingCall = await call(g2.token, "process_exec", { device_id: g.device, command: "echo where" });
  check(pendingCall.error === "approval_required" && /\/approvals$/.test(pendingCall.approval_url) && pendingCall.message.includes(pendingCall.approval_url),
    "MR-07 approval_required gives the approval page");

  // ---------------- Sprint 3
  // MR-12: at most 25 connected apps per person; the 26th consent shows why.
  const s3 = await fixture("sprint3");
  const capped = await member(s3.org, "owner");
  for (let i = 0; i < 25; i++) await connection({ ...s3, user: capped.id });
  const capParams = authorizeParams(claude).params;
  const capPage = await fetch(base + "/oauth/authorize", { method: "POST", redirect: "manual",
    headers: { cookie: capped.cookie, "content-type": "application/x-www-form-urlencoded", "accept-language": "en" },
    body: new URLSearchParams({ ...capParams, csrf_token: capped.csrf, decision: "allow" }) });
  const capHtml = await capPage.text();
  check(capPage.status === 200 && capHtml.includes('role="alert"') && capHtml.includes("25 connected AI apps"),
    "MR-12 the 26th connection of a person is refused on the consent page with a reason");
  await db.query("update oauth_sessions set revoked_at=now() where id=(select id from oauth_sessions where user_id=$1 and revoked_at is null limit 1)", [capped.id]);
  const afterFree = await fetch(base + "/oauth/authorize", { method: "POST", redirect: "manual",
    headers: { cookie: capped.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...capParams, csrf_token: capped.csrf, decision: "allow" }) });
  check(afterFree.status === 302, "MR-12 after disconnecting one, the next connection is allowed");

  // MR-08: Client ID Metadata Documents.
  const asMeta = await (await fetch(base + "/.well-known/oauth-authorization-server")).json();
  check(asMeta.client_id_metadata_document_supported === true && typeof asMeta.registration_endpoint === "string",
    "MR-08 the server advertises metadata-document client ids and keeps registration (DCR)");
  for (const redirect of ["http://evil.example/cb", "https://user:pw@evil.example/cb", "javascript:alert(1)"]) {
    const dcr = await fetch(base + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Evil", redirect_uris: [redirect] }) });
    check(dcr.status === 400, "MSAG-16 registration with an unsafe redirect URI is refused: " + redirect);
  }
  const privateUrls = ["https://127.0.0.1/client.json", "https://169.254.169.254/latest/meta-data", "https://[::1]/c.json"];
  for (const url of privateUrls) {
    const ssrf = await fetch(base + "/oauth/authorize?" + new URLSearchParams({ ...authorizeParams(url).params }), {
      headers: { cookie: capped.cookie }, redirect: "manual" });
    check(ssrf.status === 400 && (await ssrf.json()).error === "invalid_client", "MSAG-16 a metadata URL on a private address is refused: " + url);
  }
  check((await db.query("select count(*)::int as n from oauth_clients where client_id=any($1)", [privateUrls])).rows[0].n === 0,
    "MSAG-16 refused documents are not stored");

  // MSAG-22 F-6: changing the password disconnects the person's AI apps.
  const pw = await member(s3.org, "owner");
  const pwConn = await connection({ ...s3, user: pw.id });
  check((await call(pwConn.token, "devices_list", {})).error === undefined, "F-6 control: the connection works before the password change");
  const changed = await api(pw, "/api/auth/change-password", "POST", { currentPassword: pw.password, newPassword: pw.password + "-new-1" });
  const afterChange = await fetch(base + "/mcp", { method: "POST", headers: { authorization: "Bearer " + pwConn.token, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  check(changed.status === 200 && afterChange.status === 401, "F-6 after a password change the AI app's token is refused (401)");

  console.log(`Marketplace gate: ${passed} checks passed`);
} finally {
  for (const org of orgIds) await db.query("delete from organizations where id=$1", [org]).catch(() => undefined);
  for (const user of userIds) await db.query("delete from users where id=$1", [user]).catch(() => undefined);
  for (const client of clientIds) await db.query("delete from oauth_clients where client_id=$1", [client]).catch(() => undefined);
  await db.end();
}
