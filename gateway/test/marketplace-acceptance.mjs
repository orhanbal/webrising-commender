// Marketplace Security Acceptance Gate (docs/marketplace/MARKETPLACE_RELEASE_V1_PLAN.md §6):
// connection profiles, per-connection rate limits and the audit trail of OAuth
// connections, against a live local gateway and PostgreSQL.
// Like security-gate-boundaries.mjs it refuses anything but an isolated
// localhost target and creates throwaway organizations and offline devices.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import pg from "pg";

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
  check(listed.length > 10 && listed.every((t) => t.annotations.readOnlyHint || ["stop_search", "pause_search", "resume_search", "terminal_resize"].includes(t.name)),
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

  console.log(`Marketplace gate: ${passed} checks passed`);
} finally {
  for (const org of orgIds) await db.query("delete from organizations where id=$1", [org]).catch(() => undefined);
  for (const user of userIds) await db.query("delete from users where id=$1", [user]).catch(() => undefined);
  for (const client of clientIds) await db.query("delete from oauth_clients where client_id=$1", [client]).catch(() => undefined);
  await db.end();
}
