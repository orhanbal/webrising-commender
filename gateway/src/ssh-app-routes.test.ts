import test from "node:test";
import assert from "node:assert/strict";
import { matchSshAppRoute, matchSshWorkspaceRoute, SSH_FILE_MAX_BYTES, sshAppRole, sshAppStep, sshRoots, sshWorkspaceError, sshWorkspaceStep, withSshListing } from "./ssh-app-routes.js";
import { workspaceRole } from "./device-workspace.js";
import { isProtectedService } from "./protocol.js";

process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ??= "test-control-key-0123456789-0123456789";
process.env.APPROVAL_SIGNING_SECRET ??= "test-approval-secret-0123456789-012345";
const { MAX_REMOTE_READ, MAX_REMOTE_WRITE, normalize } = await import("./ssh-connector.js");

const t = "ssh-0123456789abcdef01234567";
const q = (s = "") => new URLSearchParams(s);

test("matches the SSH Konteynerler and Servisler routes", () => {
  assert.deepEqual(matchSshAppRoute("GET", `/api/ssh-targets/${t}/containers`), { targetId: t, route: { op: "containers_list" } });
  assert.deepEqual(matchSshAppRoute("GET", `/api/ssh-targets/${t}/containers/logs`)?.route, { op: "containers_logs" });
  assert.deepEqual(matchSshAppRoute("POST", `/api/ssh-targets/${t}/containers/action`)?.route, { op: "containers_action" });
  assert.deepEqual(matchSshAppRoute("GET", `/api/ssh-targets/${t}/services`)?.route, { op: "services_list" });
  assert.deepEqual(matchSshAppRoute("GET", `/api/ssh-targets/${t}/services/logs`)?.route, { op: "services_logs" });
  assert.deepEqual(matchSshAppRoute("POST", `/api/ssh-targets/${t}/services/action`)?.route, { op: "services_action" });
  assert.equal(matchSshAppRoute("POST", `/api/ssh-targets/${t}/containers`), null);
  assert.equal(matchSshAppRoute("GET", `/api/ssh-targets/${t}/services/action`), null);
  assert.equal(matchSshAppRoute("GET", `/api/ssh-targets/ssh-XYZ/containers`), null);
  assert.equal(matchSshAppRoute("GET", `/api/ssh-targets/${t}/processes`), null);
});

test("roles and tool calls", () => {
  assert.equal(sshAppRole({ op: "containers_list" }), "viewer");
  assert.equal(sshAppRole({ op: "services_logs" }), "viewer");
  assert.equal(sshAppRole({ op: "containers_action" }), "admin");
  assert.equal(sshAppRole({ op: "services_action" }), "admin");
  assert.deepEqual(sshAppStep({ op: "containers_list" }, q(), undefined), { tool: "docker_containers_list", args: {}, label: "" });
  assert.deepEqual(sshAppStep({ op: "containers_logs" }, q("container=web&tail=50"), undefined),
    { tool: "docker_container_logs", args: { daemon: "system", container: "web", tail: 50 }, label: "" });
  const act = sshAppStep({ op: "containers_action" }, q(), { container: "web", action: "stop", name: "web" });
  assert.equal(act.tool, "docker_container_action");
  assert.deepEqual(act.args, { daemon: "system", container: "web", action: "stop" });
  assert.equal(act.audit, "app.docker_action");
  const svc = sshAppStep({ op: "services_action" }, q(), { unit: "nginx.service", action: "restart" });
  assert.deepEqual([svc.tool, svc.args, svc.audit], ["service_action", { unit: "nginx.service", action: "restart" }, "app.service_action"]);
  // A service's journal: service_logs with the device route's defaults and limits.
  const logs = sshAppStep({ op: "services_logs" }, q("unit=nginx.service"), undefined);
  assert.deepEqual(logs, { tool: "service_logs", args: { unit: "nginx.service", since_minutes: 60, limit: 200 }, label: "" });
  assert.deepEqual(sshAppStep({ op: "services_logs" }, q("unit=dev-x%5Cx2dy.service&sinceMinutes=15&limit=20&level=warning"), undefined).args,
    { unit: "dev-x\\x2dy.service", since_minutes: 15, limit: 20, level: "warning" });
  for (const bad of ["", "unit=nginx", "unit=nginx.service&sinceMinutes=0", "unit=nginx.service&limit=1001", "unit=nginx.service&level=loud", "unit=-x.service"])
    assert.throws(() => sshAppStep({ op: "services_logs" }, q(bad), undefined), bad);
  // SSH servers are Linux: a Windows service name is refused before anything runs.
  assert.throws(() => sshAppStep({ op: "services_action" }, q(), { unit: "Spooler", action: "stop" }));
  assert.throws(() => sshAppStep({ op: "services_logs" }, q("unit=Spooler"), undefined));
  assert.throws(() => sshAppStep({ op: "containers_action" }, q(), { container: "web", action: "rm" }));
  // The normalized SSH arguments accept what the routes build.
  for (const step of [act, svc, logs]) assert.ok(!("error" in normalize(step.tool, step.args as any, t)), step.tool);
});

test("protected services are refused on SSH targets too", () => {
  assert.ok(isProtectedService("sshd.service"));
  assert.ok(isProtectedService("wecommander-agent.service"));
  assert.ok(!isProtectedService("nginx.service"));
  const out = normalize("service_action", { unit: "docker.service", action: "restart" }, t);
  assert.equal("error" in out && out.error, "protected_service");
});

// ---- Terminal and Files (P1f) ----------------------------------------------

const sid = "0b8d3c1e-1f2a-4b3c-8d4e-5f6a7b8c9d0e";

test("matches the SSH Terminal and Files routes with the device routes' shapes", () => {
  const m = (method: string, tail: string) => matchSshWorkspaceRoute(method, `/api/ssh-targets/${t}${tail}`);
  assert.deepEqual(m("GET", "/files"), { targetId: t, route: { op: "files_list" } });
  assert.deepEqual(m("GET", "/files/content")?.route, { op: "files_read" });
  assert.deepEqual(m("PUT", "/files/content")?.route, { op: "files_write" });
  assert.deepEqual(m("POST", "/files/mkdir")?.route, { op: "files_mkdir" });
  assert.deepEqual(m("POST", "/files/move")?.route, { op: "files_move" });
  assert.deepEqual(m("POST", "/files/delete")?.route, { op: "files_delete" });
  assert.deepEqual(m("POST", "/terminal")?.route, { op: "terminal_start" });
  assert.deepEqual(m("GET", `/terminal/${sid.toUpperCase()}`)?.route, { op: "terminal_read", sessionId: sid });
  assert.deepEqual(m("POST", `/terminal/${sid}/input`)?.route, { op: "terminal_input", sessionId: sid });
  assert.deepEqual(m("POST", `/terminal/${sid}/resize`)?.route, { op: "terminal_resize", sessionId: sid });
  assert.deepEqual(m("DELETE", `/terminal/${sid}`)?.route, { op: "terminal_stop", sessionId: sid });
  // No session list on SSH; wrong methods, ids and paths do not match.
  assert.equal(m("GET", "/terminal"), null);
  assert.equal(m("POST", "/files"), null);
  assert.equal(m("GET", "/terminal/nope"), null);
  assert.equal(m("GET", "/files/x"), null);
  assert.equal(matchSshWorkspaceRoute("GET", "/api/ssh-targets/ssh-XYZ/files"), null);
  assert.equal(matchSshWorkspaceRoute("GET", `/api/ssh-targets/${t}/filesx`), null);
  assert.equal(matchSshAppRoute("GET", `/api/ssh-targets/${t}/files`), null);
  // Roles as on devices.
  assert.equal(workspaceRole(m("GET", "/files")!.route), "viewer");
  assert.equal(workspaceRole(m("PUT", "/files/content")!.route), "operator");
  assert.equal(workspaceRole(m("POST", "/files/delete")!.route), "admin");
  assert.equal(workspaceRole(m("POST", "/terminal")!.route), "admin");
});

test("SSH workspace steps map onto the SSH tools and pass their checks", () => {
  assert.equal(SSH_FILE_MAX_BYTES, MAX_REMOTE_READ);
  assert.equal(SSH_FILE_MAX_BYTES, MAX_REMOTE_WRITE);
  assert.equal(sshWorkspaceStep({ op: "files_list" }, q(), undefined), null, "no path: the start folders");
  const steps = [
    [sshWorkspaceStep({ op: "files_list" }, q("path=/etc"), undefined), "fs_list", { path: "/etc" }, null],
    [sshWorkspaceStep({ op: "files_read" }, q("path=/etc/hosts"), undefined), "fs_read", { path: "/etc/hosts", max_bytes: 1048576 }, null],
    [sshWorkspaceStep({ op: "files_write" }, q(), { path: "/tmp/a", contentBase64: "eA==", expectedSha256: "A".repeat(64) }),
      "fs_write", { path: "/tmp/a", content_base64: "eA==", create_parents: false, expected_sha256: "a".repeat(64) }, "app.fs_write"],
    [sshWorkspaceStep({ op: "files_mkdir" }, q(), { path: "/tmp/d" }), "fs_mkdir", { path: "/tmp/d", recursive: false }, "app.fs_mkdir"],
    [sshWorkspaceStep({ op: "files_move" }, q(), { source: "/tmp/a", destination: "/tmp/b" }), "fs_move", { source: "/tmp/a", destination: "/tmp/b" }, "app.fs_move"],
    [sshWorkspaceStep({ op: "files_delete" }, q(), { path: "/tmp/d", recursive: true }), "fs_delete", { path: "/tmp/d", recursive: true }, "app.fs_delete"],
    [sshWorkspaceStep({ op: "terminal_start" }, q(), { cols: 120, rows: 40 }), "terminal_start", { cols: 120, rows: 40 }, "app.terminal_start"],
    [sshWorkspaceStep({ op: "terminal_read", sessionId: sid }, q(), undefined), "terminal_read", { session_id: sid, max_bytes: 65536, wait_ms: 1500 }, null],
    [sshWorkspaceStep({ op: "terminal_input", sessionId: sid }, q(), { dataBase64: "bHMK" }), "terminal_input", { session_id: sid, data_base64: "bHMK" }, null],
    [sshWorkspaceStep({ op: "terminal_resize", sessionId: sid }, q(), { cols: 80, rows: 24 }), "terminal_resize", { session_id: sid, cols: 80, rows: 24 }, null],
    [sshWorkspaceStep({ op: "terminal_stop", sessionId: sid }, q(), undefined), "terminal_stop", { session_id: sid }, "app.terminal_stop"],
  ] as const;
  for (const [step, tool, args, audit] of steps) {
    assert.equal(step!.tool, tool);
    assert.deepEqual(step!.args, args, tool);
    assert.equal(step!.audit, audit, tool);
    const n = normalize(tool, step!.args as any, t);
    assert.ok(!("error" in n), `${tool}: ${JSON.stringify(n)}`);
  }
  // The device schemas refuse bad input before anything is queued.
  assert.throws(() => sshWorkspaceStep({ op: "files_write" }, q(), { path: "/x", contentBase64: "eA==", extra: 1 }));
  assert.throws(() => sshWorkspaceStep({ op: "terminal_input", sessionId: sid }, q(), { dataBase64: "" }));
  assert.throws(() => sshWorkspaceStep({ op: "files_read" }, q(), undefined));
});

test("SSH listings, start folders and errors in the apps' shapes", () => {
  assert.deepEqual(withSshListing({ path: "/srv", truncated: false, entries: [
    { name: "app", path: "/srv/app", kind: "dir", size: 4096 },
    { name: "a.txt", path: "/srv/a.txt", kind: "file", size: 3, modified: "2026-01-01T00:00:00Z" },
    { name: "l", path: "/srv/l", kind: "link", size: 7 },
  ] }), { path: "/srv", truncated: false, items: [
    { name: "app", path: "/srv/app", size: 4096, type: "directory" },
    { name: "a.txt", path: "/srv/a.txt", size: 3, modified: "2026-01-01T00:00:00Z", type: "file" },
    { name: "l", path: "/srv/l", size: 7, type: "other" },
  ] });
  assert.deepEqual(sshRoots("/home/deploy"), ["/home/deploy", "/"]);
  assert.deepEqual(sshRoots("/"), ["/"]);
  assert.deepEqual(sshRoots(undefined), ["/"]);
  assert.deepEqual(sshWorkspaceError({ error: "readonly_preset", message: "x" }).status, 403);
  assert.equal(sshWorkspaceError({ error: "readonly_preset" }).body.error, "readonly_preset");
  assert.deepEqual(sshWorkspaceError({ error: "connector_offline" }).status, 409);
  assert.deepEqual(sshWorkspaceError({ error: "target_not_found" }).status, 404);
  assert.deepEqual(sshWorkspaceError({ error: "file_too_large", message: "m" }), { status: 413, body: { ok: false, error: "file_too_large", code: "file_too_large", message: "m" } });
  // A gone shell reads like the agent's answer (the apps stop polling on it).
  const gone = sshWorkspaceError({ error: "session_not_found", message: "terminal session not found" });
  assert.equal(gone.status, 422);
  assert.equal(gone.body.error, "terminal session not found");
});
