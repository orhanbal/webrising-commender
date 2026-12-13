// AI permissions of SSH targets end to end (docs/AI_PERMISSIONS.md, Hybrid
// Access): trust strict/standard/full with expiry, run as root only with the
// computer's sudo setting (two keys), the safety net, the per-target
// allowlist, readonly winning over everything, re-authentication, browser
// session only, owner-only scoping and the audit log. A fake desktop app
// (Center token) publishes the hosts and answers the calls like
// wecommander-core's mcp.remoteCall. Starts its own gateway (spare port)
// against DATABASE_URL.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { hashPassword } from "../dist/browser-auth.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.SSH_PERMISSIONS_E2E_PORT || 8798);
const base = `http://127.0.0.1:${port}`;
const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const gateway = spawn(process.execPath, [path.join(here, "../dist/index.js")], {
  env: {
    ...process.env, PORT: String(port), HOST: "127.0.0.1", PUBLIC_BASE_URL: base,
    DEPLOYMENT_MODE: "self_hosted", SCHEDULED_TASKS_DISABLED: "true", CONNECTOR_CLAIM_WITHIN_MS: "2000",
    TRUST_EXPIRY_INTERVAL_MS: "300",
  },
  stdio: ["ignore", "ignore", "inherit"],
});
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });

async function http(headers, method, url, body) {
  const auth = typeof headers === "string" ? { authorization: "Bearer " + headers } : headers;
  const res = await fetch(base + url, {
    method,
    headers: { ...auth, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
let rpcId = 0;
async function tool(token, name, args) {
  const r = await (await fetch(base + "/mcp", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  })).json();
  const text = r.result?.content?.[0]?.text ?? "";
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { isError: r.result?.isError === true, data };
}

const app = { running: false, seen: [], loop: null, files: new Map(), shells: new Map() };
/** Like wecommander-core for the app's Files (SFTP) and Terminal on an SSH
 *  server: null when the call is not one of those. */
function fakeWorkspace(call) {
  const a = call.args;
  const fail = (error, message) => ({ fail: { ok: false, error, message } });
  if (call.tool.startsWith("terminal_")) {
    if (a.app !== true || typeof a.scope !== "string") return fail("unsupported_for_target", "app only");
    if (call.tool === "terminal_start") {
      if (!call.approved) return fail("approval_required", "needs approval");
      const id = crypto.randomUUID();
      app.shells.set(id, { scope: a.scope, host: a.target, out: "ayse@web-1:~$ " });
      return { result: { sessionId: id } };
    }
    const shell = app.shells.get(a.session_id);
    if (!shell || shell.scope !== a.scope || shell.host !== a.target) return fail("session_not_found", "terminal session not found");
    if (call.tool === "terminal_read") {
      const text = shell.out;
      shell.out = "";
      return { result: { bytes: text.length, dataBase64: Buffer.from(text).toString("base64"), text, remainingBytes: 0, promptDetected: false } };
    }
    if (call.tool === "terminal_input") {
      if (!call.approved) return fail("approval_required", "needs approval");
      shell.out += Buffer.from(a.data_base64, "base64").toString();
      return { result: { ok: true } };
    }
    if (call.tool === "terminal_stop") app.shells.delete(a.session_id);
    return { result: { ok: true } };
  }
  if (!call.tool.startsWith("fs_")) return null;
  const home = "/home/ayse";
  const path = a.path === "~" ? home : a.path;
  switch (call.tool) {
    case "fs_stat": return { result: { path, kind: "dir", isFile: false, isDirectory: true, size: 4096 } };
    case "fs_list": {
      const entries = [...app.files.keys()].filter((f) => f.startsWith(path + "/") && !f.slice(path.length + 1).includes("/"))
        .map((f) => ({ name: f.slice(path.length + 1), path: f, kind: app.files.get(f) === null ? "dir" : "file", size: (app.files.get(f) ?? "").length }));
      return { result: { path, entries: [...entries, { name: "link", path: path + "/link", kind: "link", size: 1 }], truncated: false } };
    }
    case "fs_read":
      if (path.endsWith("/big.iso")) return fail("file_too_large", `file exceeds read limit of ${a.max_bytes} bytes`);
      if (typeof app.files.get(path) !== "string") return fail("fs_error", "no such file");
      return { result: { path, encoding: "utf8", size: app.files.get(path).length, content: app.files.get(path) } };
    case "fs_write": {
      const content = Buffer.from(a.content_base64, "base64").toString();
      if (a.expected_sha256 && sha256(app.files.get(path) ?? "") !== a.expected_sha256) return fail("stale_content", "the file changed");
      app.files.set(path, content);
      return { result: { path, size: content.length, sha256: sha256(content) } };
    }
    case "fs_mkdir": app.files.set(path, null); return { result: { path, created: true } };
    case "fs_move": app.files.set(a.destination, app.files.get(a.source)); app.files.delete(a.source); return { result: { ok: true } };
    case "fs_delete": app.files.delete(path); return { result: { path, deleted: true } };
  }
  return null;
}
function startApp(centerToken) {
  app.running = true;
  app.loop = (async () => {
    while (app.running) {
      const claim = await http(centerToken, "GET", "/api/center/connector/claim?waitMs=500");
      assert.equal(claim.status, 200, JSON.stringify(claim.body));
      for (const call of claim.body.items) {
        app.seen.push(call);
        const workspace = fakeWorkspace(call);
        if (workspace) {
          await http(centerToken, "POST", `/api/center/connector/calls/${call.id}/result`, workspace.fail ?? { ok: true, result: workspace.result });
          continue;
        }
        const result = call.tool === "docker_containers_list"
          ? { dockerInstalled: true, daemons: [{ daemon: "system", label: "Docker", containers: [
            { id: "a".repeat(64), name: "web", image: "nginx", state: "running", status: "Up 1 hour (unhealthy)" }] }] }
          : call.tool === "docker_container_logs"
            ? { daemon: "system", container: "a".repeat(64), name: "web", text: "2026-12-12T10:00:00Z password=hunter2\n", lines: 1, truncated: false }
            : call.tool === "service_list"
              ? { privilege: "sudo", items: [], summary: { total: 0, running: 0, failed: 0 }, truncated: false }
              : call.tool === "service_logs"
                ? { observedAt: "2026-12-12T10:00:00Z", source: "journal", order: "newest_first", scanned: 2, matched: 2, returned: 2,
                  truncated: false, entries: [
                    { time: "2026-12-12T10:00:00Z", level: "error", unit: "nginx.service", message: "reload failed DB_PASSWORD=hunter2xyz" },
                    { time: "2026-12-12T09:59:00Z", level: "info", unit: "nginx.service", message: "started" }],
                  repeated: [{ count: 2, sample: "api_key=hunter2xyz" }], limitations: ["time window: last 60 minutes"] }
                : call.tool === "listening_ports"
                  ? { ports: [{ proto: "tcp", address: "0.0.0.0", port: 22, exposed: true, pid: 812, process: "sshd", user: "root" }],
                    partial: true, note: "run as root to see all processes" }
                : call.tool === "firewall_status"
                  ? { active: true, product: "ufw", summary: "ufw active api_key=hunter2xyz", rules: 3 }
                : call.tool === "security_summary"
                  ? { checks: [{ id: "reboot_required", status: "warn", title: "Restart required", detail: "token=hunter2xyz needed by linux-image" },
                    { id: "firewall", status: "ok", title: "Firewall", detail: "ufw active" }], generatedAt: "2026-12-12T10:00:00Z" }
                : call.tool === "machine_power"
                  // Like wc-server's machine_power, without running anything.
                  ? { ok: true, action: call.args.action, dryRun: true, delaySeconds: call.args.delay_seconds ?? 5,
                    scheduledAt: Math.floor(Date.now() / 1000) + (call.args.delay_seconds ?? 5),
                    bootId: "0e2e0000-0000-4000-8000-0000000000aa", bootTime: 1_765_000_000, hostname: "web-1", command: "systemctl reboot" }
                  : { exitCode: 0, output: "ok", runAs: call.args.run_as === "root" ? "root" : "user" };
        await http(centerToken, "POST", `/api/center/connector/calls/${call.id}/result`, { ok: true, result });
      }
    }
  })();
}

try {
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base + "/health/live")).ok) break; } catch {} await sleep(250); }
  await db.connect();
  const suffix = crypto.randomBytes(4).toString("hex");
  const password = "ssh-permissions-" + suffix;
  const org = (await db.query("insert into organizations(name) values($1) returning id", ["ssh permissions " + suffix])).rows[0].id;
  const user = async (role) => {
    const email = `ssh-perm-${role}-${suffix}@example.test`;
    const id = (await db.query("insert into users(email,password_hash,email_verified_at) values($1,$2,now()) returning id",
      [email, await hashPassword(password)])).rows[0].id;
    await db.query("insert into organization_members(organization_id,user_id,role) values($1,$2,$3)", [org, id, role]);
    return { id, email };
  };
  const token = async (role, userId) => {
    const t = "wrc_" + crypto.randomBytes(30).toString("base64url");
    await db.query("insert into api_tokens(organization_id,name,role,token_hash,created_by) values($1,$2,$3,$4,$5)",
      [org, role, role, sha256(t), "user:" + userId]);
    return t;
  };
  const center = async (userId, name) => {
    const t = "wmc_" + crypto.randomBytes(30).toString("base64url");
    const id = (await db.query("insert into management_centers(organization_id,user_id,name,token_hash,platform) values($1,$2,$3,$4,'windows') returning id",
      [org, userId, name, sha256(t)])).rows[0].id;
    return { id, token: t };
  };
  const login = async (email) => {
    const r = await fetch(base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password, organizationId: org }) });
    assert.equal(r.status, 200);
    const body = await r.json();
    return { Cookie: r.headers.getSetCookie().map((v) => v.split(";")[0]).join("; "), "X-CSRF-Token": body.csrfToken };
  };
  const owner = await user("owner");
  const other = await user("admin");
  const ownerMcp = await token("owner", owner.id);
  const pc = await center(owner.id, "Ayşe's PC");
  const ownerSession = await login(owner.email);
  const otherSession = await login(other.email);

  const publish = (targets) => http(pc.token, "PUT", "/api/center/connector/targets", { targets });
  const shared = [
    { hostId: "host-web", name: "web-1", preset: "approval", sudo: "never" },
    { hostId: "host-db", name: "db-1", preset: "approval", sudo: "sudoers" },
    { hostId: "host-ro", name: "ro-1", preset: "readonly", sudo: "sudoers" },
  ];
  const ids = Object.fromEntries((await publish(shared)).body.items.map((t) => [t.hostId, t.targetId]));
  const [web, dbTarget, ro] = [ids["host-web"], ids["host-db"], ids["host-ro"]];
  startApp(pc.token);

  // The panel lists the user's own SSH targets, grouped data, no host ids.
  let list = await http(ownerSession, "GET", "/api/ssh-targets");
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.items.map((t) => t.name).sort(), ["db-1", "ro-1", "web-1"]);
  const item = (id) => list.body.items.find((t) => t.target_id === id);
  assert.deepEqual([item(web).trust_level, item(web).run_as, item(web).safety_net, item(web).root_capable, item(web).center_name],
    ["standard", "user", true, false, "Ayşe's PC"]);
  assert.equal(item(dbTarget).root_capable, true);
  assert.ok(!JSON.stringify(list.body).includes("host-web"), "host ids stay on the server");
  assert.deepEqual((await http(otherSession, "GET", "/api/ssh-targets")).body.items, [], "personal: another admin sees none");

  // Who may change: browser session (CSRF) of the computer's owner, admin role.
  const route = (id, what) => `/api/ssh-targets/${id}/${what}`;
  assert.equal((await http(ownerMcp, "PUT", route(web, "trust"), { level: "full", currentPassword: password })).body.error,
    "browser_session_required", "an AI client cannot widen its own permissions");
  assert.equal((await http({ Cookie: ownerSession.Cookie }, "PUT", route(web, "trust"), { level: "full", currentPassword: password })).status, 403, "CSRF");
  assert.equal((await http(otherSession, "PUT", route(web, "trust"), { level: "full", currentPassword: password })).status, 404, "not their computer");
  // The signed-in desktop app may change trust too, but every raise needs the
  // password there (its stored token alone must never widen AI's trust).
  // Adding or removing an allowed command needs no password (owner decision,
  // 13 Dec 2026); a password sent by an older app is ignored.
  assert.equal((await http(pc.token, "PUT", route(web, "trust"), { level: "strict" })).status, 200, "app: narrowing needs no password");
  assert.equal((await http(pc.token, "PUT", route(web, "trust"), { level: "standard" })).body.error, "reauthentication_failed",
    "app: strict → standard needs the password");
  assert.equal((await http(pc.token, "PUT", route(web, "trust"), { level: "standard", currentPassword: password })).status, 200);
  assert.equal((await http(pc.token, "PUT", route(web, "run-as"), { runAs: "user" })).status, 200, "app: back to user needs no password");
  const appAdded = await http(pc.token, "POST", route(web, "command-allowlist"), { pattern: "df -h" });
  assert.equal(appAdded.status, 201, "app: adding an allowed command needs no password " + JSON.stringify(appAdded.body));
  const oldApp = await http(pc.token, "POST", route(web, "command-allowlist"), { pattern: "uptime", currentPassword: "ignored-by-gateway" });
  assert.equal(oldApp.status, 201, "app: a password from an older app is ignored " + JSON.stringify(oldApp.body));
  assert.equal((await http(pc.token, "GET", route(web, "command-allowlist"))).body.items.length, 2);
  assert.equal((await http(pc.token, "DELETE", route(web, "command-allowlist") + "/" + appAdded.body.item.id)).status, 200,
    "app: removing needs no password");
  assert.equal((await http(pc.token, "DELETE", route(web, "command-allowlist") + "/" + oldApp.body.item.id)).status, 200);
  // Re-authentication to widen.
  assert.equal((await http(ownerSession, "PUT", route(web, "trust"), { level: "full" })).body.error, "reauthentication_failed");
  assert.equal((await http(ownerSession, "PUT", route(web, "trust"), { level: "full", currentPassword: "wrong-password-123" })).body.error, "reauthentication_failed");

  // Standard: a command waits for approval.
  let r = await tool(ownerMcp, "process_exec", { target: web, command: "systemctl restart web" });
  assert.equal(r.data.error, "approval_required");

  // Full trust (no time limit): no approval, the call is marked approved.
  assert.equal((await http(ownerSession, "PUT", route(web, "trust"), { level: "full", currentPassword: password })).status, 200);
  if (process.env.SMTP_HOST && process.env.MAIL_OUTBOX_KEY) {
    // Widening is mailed to the admins and owners.
    let mails = 0;
    for (let i = 0; i < 20 && !mails; i++) {
      mails = (await db.query("select count(*)::int as n from mail_outbox where recipient_hash=$1", [sha256(owner.email.toLowerCase())])).rows[0].n;
      if (!mails) await sleep(250);
    }
    assert.ok(mails >= 1, "full trust on an SSH target is e-mailed");
  }
  r = await tool(ownerMcp, "process_exec", { target: web, command: "systemctl restart web" });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  let ran = app.seen.at(-1);
  assert.deepEqual([ran.tool, ran.approved, ran.args.run_as], ["process_exec", true, undefined]);
  r = await tool(ownerMcp, "fs_delete", { target: web, path: "/srv/old" });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  // targets_list shows it.
  const tl = (await tool(ownerMcp, "targets_list", {})).data.targets;
  const webView = tl.find((t) => t.target_id === web);
  assert.deepEqual([webView.trust, webView.run_as, webView.safety_net, webView.root_capable], ["full", "user", true, false]);

  // Readonly wins over full trust.
  assert.equal((await http(ownerSession, "PUT", route(ro, "trust"), { level: "full", currentPassword: password })).status, 200);
  let n = app.seen.length;
  assert.equal((await tool(ownerMcp, "process_exec", { target: ro, command: "uptime" })).data.error, "readonly_preset");
  assert.equal((await tool(ownerMcp, "fs_write", { target: ro, path: "/x", content_base64: "eA==" })).data.error, "readonly_preset");
  assert.equal(app.seen.length, n);

  // Safety net: refused under full trust, nothing reaches the computer.
  r = await tool(ownerMcp, "process_exec", { target: web, command: "sudo rm -rf --no-preserve-root /" });
  assert.equal(r.data.error, "safety_net_blocked");
  assert.equal(app.seen.length, n);
  // Turning it off needs the password; on again does not.
  assert.equal((await http(ownerSession, "PUT", route(web, "safety-net"), { enabled: false })).body.error, "reauthentication_failed");
  assert.equal((await http(ownerSession, "PUT", route(web, "safety-net"), { enabled: true, allowPower: true })).body.error, "reauthentication_failed");
  assert.equal((await http(ownerSession, "PUT", route(web, "safety-net"), { enabled: false, currentPassword: password })).status, 200);
  assert.equal((await tool(ownerMcp, "process_exec", { target: web, command: "reboot" })).isError, false);
  assert.equal((await http(ownerSession, "PUT", route(web, "safety-net"), { enabled: true })).status, 200);
  assert.equal((await tool(ownerMcp, "process_exec", { target: web, command: "reboot" })).data.error, "safety_net_blocked");

  // Run as root: refused while the computer does not allow sudo for the host.
  assert.equal((await http(ownerSession, "PUT", route(web, "run-as"), { runAs: "root" })).body.error, "reauthentication_failed");
  r = await http(ownerSession, "PUT", route(web, "run-as"), { runAs: "root", currentPassword: password });
  assert.deepEqual([r.status, r.body.error], [409, "target_not_root_capable"]);
  // Allowed on the computer (sudo: sudoers): root, bound into the approval.
  assert.equal((await http(ownerSession, "PUT", route(dbTarget, "run-as"), { runAs: "root", currentPassword: password })).status, 200);
  r = await tool(ownerMcp, "process_exec", { target: dbTarget, command: "id -u" });
  assert.equal(r.data.error, "approval_required");
  const pending = (await http(pc.token, "GET", "/api/approval-requests")).body.items.find((p) => p.id === r.data.approval_request_id);
  assert.equal(pending.action.runAs, "root", "the person sees and approves root");
  assert.equal((await http(pc.token, "POST", `/api/approval-requests/${r.data.approval_request_id}/approve`, {})).status, 200);
  r = await tool(ownerMcp, "process_exec", { target: dbTarget, command: "id -u" });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  ran = app.seen.at(-1);
  assert.deepEqual([ran.approved, ran.args.run_as, r.data.runAs], [true, "root", "root"]);
  // The computer takes sudo away: root falls back to user (audited).
  await publish(shared.map((t) => t.hostId === "host-db" ? { ...t, sudo: "never" } : t));
  list = await http(ownerSession, "GET", "/api/ssh-targets");
  assert.deepEqual([item(dbTarget).run_as, item(dbTarget).root_capable], ["user", false]);
  assert.equal((await db.query("select count(*)::int as n from audit_logs where organization_id=$1 and tool='ssh_target.run_as' and outcome='fallback'", [org])).rows[0].n, 1);

  // Standard + allowlist: an allowlisted command runs without approval.
  assert.equal((await http(ownerSession, "PUT", route(web, "trust"), { level: "standard" })).status, 200, "narrowing needs no password");
  assert.equal((await http(ownerSession, "POST", route(web, "command-allowlist"), { pattern: "sudo ls" })).body.error, "pattern_not_allowed");
  assert.equal((await http(ownerMcp, "POST", route(web, "command-allowlist"), { pattern: "df -h" })).body.error, "browser_session_required");
  const added = await http(ownerSession, "POST", route(web, "command-allowlist"), { pattern: "df  -h" });
  assert.equal(added.status, 201);
  assert.equal(added.body.item.pattern, "df -h");
  r = await tool(ownerMcp, "process_exec", { target: web, command: "df -h /" });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  assert.equal(app.seen.at(-1).approved, true);
  assert.equal((await tool(ownerMcp, "process_exec", { target: web, command: "df -h / ; id" })).data.error, "approval_required");
  assert.equal((await http(ownerSession, "PUT", route(web, "trust"), { level: "strict" })).status, 200);
  assert.equal((await tool(ownerMcp, "process_exec", { target: web, command: "df -h /" })).data.error, "approval_required", "strict ignores the allowlist");
  assert.equal((await http(ownerSession, "GET", route(web, "command-allowlist"))).body.items.length, 1);
  assert.equal((await http(ownerSession, "DELETE", route(web, "command-allowlist") + "/" + added.body.item.id)).status, 200);

  // Time-limited full trust expires back to standard (audited, actor system).
  assert.equal((await http(ownerSession, "PUT", route(web, "trust"), { level: "full", minutes: 5, currentPassword: password })).status, 200);
  await db.query("update connector_targets set trust_full_until=now()-interval '1 second' where target_id=$1", [web]);
  assert.equal((await tool(ownerMcp, "process_exec", { target: web, command: "uptime" })).data.error, "approval_required", "expired full acts as standard at once");
  for (let i = 0; i < 40; i++) {
    if ((await db.query("select trust_level from connector_targets where target_id=$1", [web])).rows[0].trust_level === "standard") break;
    await sleep(250);
  }
  assert.equal((await db.query("select trust_level from connector_targets where target_id=$1", [web])).rows[0].trust_level, "standard");

  // Konteynerler and Servisler screens of the apps on an SSH server: the
  // app's (Center's) click is the approval; read-only still refuses changes.
  {
    const r = (t, p) => `/api/ssh-targets/${t}/${p}`;
    const list = await http(pc.token, "GET", r(web, "containers"));
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.daemons[0].containers[0].health, "unhealthy");
    assert.equal(list.body.summary.unhealthy, 1);
    assert.equal(typeof list.body.observedAt, "string");
    const logs = await http(pc.token, "GET", r(web, "containers/logs") + "?container=web&tail=50");
    assert.equal(logs.status, 200, JSON.stringify(logs.body));
    assert.doesNotMatch(logs.body.text, /hunter2/, "logs are masked");
    assert.equal((await http(pc.token, "GET", r(web, "containers/logs") + "?container=-rm")).status, 400);
    const before = app.seen.length;
    const acted = await http(pc.token, "POST", r(web, "containers/action"), { container: "web", action: "restart", name: "web" });
    assert.equal(acted.status, 200, JSON.stringify(acted.body));
    const call = app.seen.slice(before).find((c) => c.tool === "docker_container_action");
    assert.ok(call && call.approved === true, "sent to the computer as approved");
    const readOnly = await http(pc.token, "POST", r(ro, "containers/action"), { container: "web", action: "stop" });
    assert.equal(readOnly.status, 422);
    assert.equal(readOnly.body.code, "readonly_preset");
    assert.equal((await http(pc.token, "POST", r(web, "containers/action"), { container: "web", action: "rm" })).status, 400);
    const services = await http(pc.token, "GET", r(web, "services"));
    assert.equal(services.status, 200, JSON.stringify(services.body));
    assert.equal(services.body.privilege, "sudo");
    const svcAct = await http(pc.token, "POST", r(web, "services/action"), { unit: "nginx.service", action: "restart" });
    assert.equal(svcAct.status, 200, JSON.stringify(svcAct.body));
    assert.equal((await http(pc.token, "POST", r(web, "services/action"), { unit: "sshd.service", action: "stop" })).status, 422,
      "protected services are refused");
    const beforeLogs = app.seen.length;
    const svcLogs = await http(pc.token, "GET", r(web, "services/logs") + "?unit=nginx.service&sinceMinutes=30&level=info");
    assert.equal(svcLogs.status, 200, JSON.stringify(svcLogs.body));
    assert.equal(svcLogs.body.order, "newest_first");
    assert.equal(svcLogs.body.entries.length, 2);
    assert.doesNotMatch(JSON.stringify(svcLogs.body), /hunter2xyz/, "service logs are masked");
    const logCall = app.seen.slice(beforeLogs).find((c) => c.tool === "service_logs");
    assert.ok(logCall, "sent to the computer as service_logs");
    assert.deepEqual({ unit: logCall.args.unit, since_minutes: logCall.args.since_minutes, limit: logCall.args.limit, level: logCall.args.level },
      { unit: "nginx.service", since_minutes: 30, limit: 200, level: "info" });
    // A read: works on a server shared read-only too, and bad units never leave the gateway.
    assert.equal((await http(pc.token, "GET", r(ro, "services/logs") + "?unit=nginx.service")).status, 200);
    assert.equal((await http(pc.token, "GET", r(web, "services/logs") + "?unit=-x.service")).status, 400);
    // The same tool for AI clients: read-only, no approval, masked.
    const mcpLogs = await tool(ownerMcp, "service_logs", { target: web, unit: "nginx.service", level: "error" });
    assert.equal(mcpLogs.isError, false, JSON.stringify(mcpLogs.data));
    assert.equal(mcpLogs.data.source, "journal");
    assert.doesNotMatch(JSON.stringify(mcpLogs.data), /hunter2xyz/);
    assert.equal((await tool(ownerMcp, "service_logs", { target: web, unit: "nginx" })).data.error, "invalid_arguments");
    assert.equal((await http(otherSession, "GET", r(web, "containers"))).status, 404, "another member does not see this person's server");
    const rows = (await db.query("select tool,outcome from audit_logs where organization_id=$1", [org])).rows;
    assert.ok(rows.some((a) => a.tool === "app.docker_action" && a.outcome === "app_approved"));
    assert.ok(rows.some((a) => a.tool === "app.docker_action" && a.outcome === "success"));
    assert.ok(rows.some((a) => a.tool === "app.service_action" && a.outcome === "success"));
  }

  // Yeniden başlat / Kapat on an SSH server (machine_power): the app's click
  // is the approval; AI clients always need one, even under full trust;
  // read-only servers and a wrong name are refused before the computer.
  {
    const r = (t) => `/api/ssh-targets/${t}/power`;
    const viewer = await token("viewer", owner.id);
    assert.equal((await http(viewer, "POST", r(web), { action: "restart", confirmName: "web-1" })).status, 403, "viewers cannot");
    assert.deepEqual((await http(viewer, "GET", r(web))).body, { operation: null }, "viewers see the state");
    const before = app.seen.length;
    const readOnly = await http(pc.token, "POST", r(ro), { action: "restart", confirmName: "ro-1" });
    assert.deepEqual([readOnly.status, readOnly.body.error], [403, "readonly_preset"]);
    const wrong = await http(pc.token, "POST", r(web), { action: "restart", confirmName: "Web-1" });
    assert.deepEqual([wrong.status, wrong.body.error], [422, "confirm_name_mismatch"]);
    assert.equal((await http(pc.token, "POST", r(web), { action: "restart", confirmName: "web-1", delaySeconds: 400 })).status, 400);
    assert.equal((await http(otherSession, "POST", r(web), { action: "restart", confirmName: "web-1" })).status, 404);
    assert.equal(app.seen.length, before, "nothing reached the computer");
    // AI: full trust does not skip the approval for machine_power.
    assert.equal((await http(ownerSession, "PUT", route(web, "trust"), { level: "full", currentPassword: password })).status, 200);
    assert.equal((await tool(ownerMcp, "machine_power", { target: web, action: "restart", confirm_name: "web-2" })).data.error,
      "confirm_name_mismatch");
    const ai = await tool(ownerMcp, "machine_power", { target: web, action: "restart", confirm_name: "web-1" });
    assert.equal(ai.data.error, "approval_required", JSON.stringify(ai.data));
    assert.equal((await tool(ownerMcp, "machine_power", { target: ro, action: "restart", confirm_name: "ro-1" })).data.error, "readonly_preset");
    assert.equal(app.seen.length, before);
    assert.equal((await http(ownerSession, "PUT", route(web, "trust"), { level: "standard" })).status, 200);
    // The app's click.
    const done = await http(pc.token, "POST", r(web), { action: "restart", confirmName: " web-1 ", delaySeconds: 30 });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.operation.state, "scheduled");
    assert.equal(done.body.operation.delaySeconds, 30);
    const call = app.seen.slice(before).find((c) => c.tool === "machine_power");
    assert.ok(call && call.approved === true, "sent to the computer as approved");
    assert.deepEqual([call.args.action, call.args.confirm_name, call.args.delay_seconds], ["restart", "web-1", 30]);
    const again = await http(pc.token, "POST", r(web), { action: "shutdown", confirmName: "web-1" });
    assert.deepEqual([again.status, again.body.error], [409, "power_pending"]);
    assert.equal((await http(ownerSession, "GET", r(web))).body.operation.state, "scheduled");
    const fleet = await http(ownerSession, "GET", "/api/fleet/health");
    const card = fleet.body.items.find((i) => i.id === web);
    assert.ok(card, JSON.stringify(fleet.body).slice(0, 300));
    assert.equal(card.powerOperation?.state, "scheduled");
    assert.equal(card.canPower, true);
    assert.equal(fleet.body.items.find((i) => i.id === ro)?.canPower, false, "read-only: no power menu");
    const rows = (await db.query("select tool,outcome from audit_logs where organization_id=$1", [org])).rows;
    assert.ok(rows.some((a) => a.tool === "app.machine_power" && a.outcome === "success"));
    assert.ok(rows.some((a) => a.tool === "app.machine_power" && a.outcome === "denied"));
    assert.equal((await db.query("select count(*)::int as n from power_operations where organization_id=$1 and ssh_target_id=$2",
      [org, web])).rows[0].n, 1);
  }

  // Ağ ve güvenlik on an SSH server (P5c): read-only, so a viewer and a
  // read-only share read it; ports and firewall in parallel; the summary is
  // masked and gets tls_certificates from an endpoint check on the server's
  // name; another member gets 404; an offline computer 409.
  {
    const r = (t, p) => `/api/ssh-targets/${t}/${p}`;
    const viewer = await token("viewer", owner.id);
    const check = (await db.query(
      "insert into endpoint_checks(organization_id,name,kind,target,enabled) values($1,'web-1 cert','tls','web-1:443',false) returning id", [org])).rows[0].id;
    await db.query("insert into endpoint_results(check_id,organization_id,ok,tls_expires_at) values($1,$2,true,now() + interval '60 days')", [check, org]);
    const before = app.seen.length;
    const network = await http(viewer, "GET", r(web, "network"));
    assert.equal(network.status, 200, JSON.stringify(network.body));
    assert.deepEqual(network.body.ports.ports.map((p) => [p.proto, p.port, p.exposed, p.process]), [["tcp", 22, true, "sshd"]]);
    assert.equal(network.body.ports.partial, true);
    assert.equal(network.body.firewall.product, "ufw");
    assert.ok(!JSON.stringify(network.body).includes("hunter2xyz"), "firewall text masked");
    const tools = app.seen.slice(before).map((c) => c.tool).sort();
    assert.deepEqual(tools, ["firewall_status", "listening_ports"]);
    const security = await http(viewer, "GET", r(ro, "security"));
    assert.equal(security.status, 200, JSON.stringify(security.body));
    assert.deepEqual(security.body.checks.map((c) => c.id), ["reboot_required", "firewall"], "no endpoint check on ro-1's name");
    const sec = await http(pc.token, "GET", r(web, "security"));
    assert.deepEqual(sec.body.checks.map((c) => [c.id, c.status]), [["reboot_required", "warn"], ["firewall", "ok"], ["tls_certificates", "ok"]]);
    assert.ok(!JSON.stringify(sec.body).includes("hunter2xyz"), "details masked");
    assert.equal(sec.body.generatedAt, "2026-12-12T10:00:00Z");
    assert.equal((await http(otherSession, "GET", r(web, "network"))).status, 404, "another member: no such server");
    assert.equal((await http(otherSession, "GET", r(web, "security"))).status, 404);
    // MCP: read tools on SSH targets, read-only shares included.
    for (const name of ["listening_ports", "firewall_status", "security_summary"]) {
      const out = await tool(ownerMcp, name, { target: ro });
      assert.equal(out.isError, false, `${name}: ${JSON.stringify(out.data)}`);
    }
    assert.ok(!JSON.stringify((await tool(ownerMcp, "security_summary", { target: web })).data).includes("hunter2xyz"));
    // The computer is off: 409 connector_offline.
    app.running = false;
    await app.loop;
    await db.query("update management_centers set connector_seen_at=now()-interval '10 minutes' where id=$1", [pc.id]);
    const off = await http(pc.token, "GET", r(web, "network"));
    assert.deepEqual([off.status, off.body.code], [409, "connector_offline"]);
    assert.equal((await http(pc.token, "GET", r(web, "security"))).status, 409);
    startApp(pc.token);
    await db.query("delete from endpoint_checks where id=$1", [check]);
    console.log("ssh-permissions: network and security over REST and MCP ok");
  }

  // Files and Terminal of the apps on an SSH server (P1f): the device
  // routes' shapes; the admin's click is the approval; read-only browses
  // only; another member sees nothing; an offline computer is 409; AI
  // clients never get the terminal.
  {
    const r = (t, p) => `/api/ssh-targets/${t}/${p}`;
    app.files.set("/home/ayse/notes.txt", "hello");
    let res = await http(pc.token, "GET", r(web, "files"));
    assert.deepEqual([res.status, res.body], [200, { path: null, roots: ["/home/ayse", "/"], fileWrites: true }], JSON.stringify(res.body));
    res = await http(pc.token, "GET", r(ro, "files"));
    assert.equal(res.body.fileWrites, false, "read-only share: browse and read only");
    res = await http(pc.token, "GET", r(web, "files") + "?path=" + encodeURIComponent("/home/ayse"));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.items.map((i) => [i.name, i.type]), [["notes.txt", "file"], ["link", "other"]]);
    assert.equal(res.body.entries, undefined);
    res = await http(pc.token, "GET", r(web, "files/content") + "?path=" + encodeURIComponent("/home/ayse/notes.txt"));
    assert.deepEqual([res.status, res.body.content, res.body.sha256], [200, "hello", sha256("hello")]);
    assert.equal(app.seen.at(-1).args.max_bytes, 1024 * 1024, "SSH files are read up to 1 MiB");
    res = await http(pc.token, "GET", r(web, "files/content") + "?path=/home/ayse/big.iso");
    assert.deepEqual([res.status, res.body.error], [413, "file_too_large"]);
    const big = Buffer.alloc(1024 * 1024 + 1, 97).toString("base64");
    res = await http(pc.token, "PUT", r(web, "files/content"), { path: "/home/ayse/big.txt", contentBase64: big });
    assert.deepEqual([res.status, res.body.error], [413, "file_too_large"], "over 1 MiB is not sent to the computer");
    res = await http(pc.token, "PUT", r(web, "files/content"),
      { path: "/home/ayse/notes.txt", contentBase64: Buffer.from("hello world").toString("base64"), expectedSha256: sha256("hello") });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(app.files.get("/home/ayse/notes.txt"), "hello world");
    const save = app.seen.at(-1);
    assert.deepEqual([save.tool, save.approved, save.args.expected_sha256], ["fs_write", true, sha256("hello")]);
    assert.equal((await http(pc.token, "POST", r(web, "files/mkdir"), { path: "/home/ayse/new" })).status, 200);
    assert.equal((await http(pc.token, "POST", r(web, "files/move"), { source: "/home/ayse/notes.txt", destination: "/home/ayse/new/notes.txt" })).status, 200);
    assert.equal(app.files.get("/home/ayse/new/notes.txt"), "hello world");
    assert.equal((await http(pc.token, "POST", r(web, "files/delete"), { path: "/home/ayse/new", recursive: true })).status, 200);
    assert.equal(app.seen.at(-1).args.recursive, true);
    assert.equal((await http(pc.token, "POST", r(web, "files/mkdir"), { path: "/x", extra: 1 })).status, 400);
    // Read-only share: list and read work; save, delete and the terminal are refused before the computer.
    assert.equal((await http(pc.token, "GET", r(ro, "files") + "?path=/home/ayse")).status, 200);
    let n = app.seen.length;
    for (const [method, p, body] of [["PUT", "files/content", { path: "/x", contentBase64: "eA==" }],
      ["POST", "files/delete", { path: "/x" }], ["POST", "files/mkdir", { path: "/x" }], ["POST", "terminal", { cols: 80, rows: 24 }]]) {
      const refused = await http(pc.token, method, r(ro, p), body);
      assert.deepEqual([refused.status, refused.body.error], [403, "readonly_preset"], p);
    }
    assert.equal(app.seen.length, n);
    // Terminal: start, type, read, resize, stop; the same "not found" as the agent afterwards.
    res = await http(pc.token, "POST", r(web, "terminal"), { cols: 120, rows: 40 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const sid = res.body.sessionId;
    const started = app.seen.at(-1);
    assert.deepEqual([started.tool, started.approved, started.args.cols, started.args.app, started.args.run_as], ["terminal_start", true, 120, true, undefined]);
    assert.match(started.args.scope, /^[0-9a-f-]{36}:/, "scoped to the organization and actor");
    res = await http(pc.token, "GET", r(web, `terminal/${sid}`));
    assert.deepEqual([res.status, res.body.text, res.body.remainingBytes], [200, "ayse@web-1:~$ ", 0]);
    assert.equal(app.seen.at(-1).args.wait_ms, 1500);
    res = await http(pc.token, "POST", r(web, `terminal/${sid}/input`), { dataBase64: Buffer.from("ls\n").toString("base64") });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(app.seen.at(-1).approved, true);
    assert.equal((await http(pc.token, "GET", r(web, `terminal/${sid}`))).body.text, "ls\n");
    assert.equal((await http(pc.token, "POST", r(web, `terminal/${sid}/resize`), { cols: 80, rows: 24 })).status, 200);
    assert.equal((await http(otherSession, "GET", r(web, `terminal/${sid}`))).status, 404, "another member: no such server");
    assert.equal((await http(otherSession, "GET", r(web, "files"))).status, 404);
    assert.equal((await http(pc.token, "DELETE", r(web, `terminal/${sid}`))).status, 200);
    res = await http(pc.token, "GET", r(web, `terminal/${sid}`));
    assert.deepEqual([res.status, res.body.error], [422, "terminal session not found"]);
    // AI clients: the terminal is not a tool of SSH targets; capabilities say so.
    n = app.seen.length;
    for (const name of ["terminal_start", "terminal_read", "terminal_input"]) {
      const ai = await tool(ownerMcp, name, { target: web, session_id: sid, data_base64: "bHMK" });
      assert.equal(ai.data.error, "unsupported_for_target", `${name}: ${JSON.stringify(ai.data)}`);
    }
    assert.equal(app.seen.length, n);
    const view = (await tool(ownerMcp, "targets_list", {})).data.targets.find((t) => t.target_id === web);
    assert.equal(view.capabilities.terminal, false);
    // App files never run as root, even on a server set to run_as root.
    await publish(shared);
    assert.equal((await http(ownerSession, "PUT", route(dbTarget, "run-as"), { runAs: "root", currentPassword: password })).status, 200);
    res = await http(pc.token, "PUT", r(dbTarget, "files/content"), { path: "/etc/motd", contentBase64: "eA==" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([app.seen.at(-1).tool, app.seen.at(-1).args.run_as], ["fs_write", undefined]);
    assert.equal((await http(ownerSession, "PUT", route(dbTarget, "run-as"), { runAs: "user" })).status, 200);
    // The computer is off: 409 connector_offline.
    app.running = false;
    await app.loop;
    await db.query("update management_centers set connector_seen_at=now()-interval '10 minutes' where id=$1", [pc.id]);
    res = await http(ownerSession, "GET", r(web, "files") + "?path=/home/ayse");
    assert.deepEqual([res.status, res.body.error], [409, "connector_offline"]);
    assert.equal((await http(ownerSession, "POST", r(web, "terminal"), {})).status, 409);
    startApp(pc.token);
    // Audit: shell start/stop and file changes, never reads, polls or keys.
    const rows = (await db.query("select actor,tool,outcome from audit_logs where organization_id=$1", [org])).rows;
    for (const t of ["app.fs_write", "app.fs_mkdir", "app.fs_move", "app.fs_delete", "app.terminal_start", "app.terminal_stop"]) {
      assert.ok(rows.some((a) => a.tool === t && a.outcome === "success"), t);
    }
    assert.ok(rows.some((a) => a.tool === "app.fs_write" && a.outcome === "denied"), "read-only refusal is audited");
    // (The AI clients' refused terminal_* calls above are audited as theirs, by their token.)
    assert.ok(!rows.some((a) => !a.actor.startsWith("token:") &&
      /^(app\.)?(fs_list|fs_read|fs_stat|terminal_read|terminal_input|terminal_resize)$/.test(a.tool)));
  }

  // Audit: every change by the owner, the decisions of the calls.
  const audit = (await db.query("select actor,tool,outcome,detail from audit_logs where organization_id=$1 order by id", [org])).rows;
  for (const t of ["ssh_target.trust_level", "ssh_target.run_as", "ssh_target.safety_net", "ssh_command_allowlist.add", "ssh_command_allowlist.remove"]) {
    assert.ok(audit.some((a) => a.tool === t && a.outcome === "success"), t);
  }
  assert.ok(audit.some((a) => a.tool === "ssh_target.run_as" && a.outcome === "denied"));
  assert.ok(audit.some((a) => a.tool === "ssh_target.trust_level" && a.outcome === "expired" && a.actor === "system"));
  for (const outcome of ["trusted_full", "allowlisted", "denied"]) {
    assert.ok(audit.some((a) => a.tool === "process_exec" && a.outcome === outcome), outcome);
  }
  assert.ok(audit.some((a) => a.tool === "process_exec" && a.outcome === "denied" && JSON.parse(a.detail).reason === "safety_net"));

  // Unsharing drops the permissions; sharing again starts at the defaults.
  await publish(shared.filter((t) => t.hostId !== "host-ro"));
  await publish(shared);
  list = await http(ownerSession, "GET", "/api/ssh-targets");
  assert.deepEqual([item(ro).trust_level, item(ro).run_as, item(ro).safety_net], ["standard", "user", true]);
  console.log("ssh permissions acceptance passed");
} finally {
  app.running = false;
  await app.loop?.catch(() => {});
  await db.end().catch(() => {});
  gateway.kill();
}
