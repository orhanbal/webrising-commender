import test from "node:test";
import assert from "node:assert/strict";
import { matchSshAppRoute, sshAppRole, sshAppStep } from "./ssh-app-routes.js";
import { isProtectedService } from "./protocol.js";

process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ??= "test-control-key-0123456789-0123456789";
process.env.APPROVAL_SIGNING_SECRET ??= "test-approval-secret-0123456789-012345";
const { normalize } = await import("./ssh-connector.js");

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
  const act = sshAppStep({ op: "containers_action" }, q(), { container: "web", action: "stop", name: "web" })!;
  assert.equal(act.tool, "docker_container_action");
  assert.deepEqual(act.args, { daemon: "system", container: "web", action: "stop" });
  assert.equal(act.audit, "app.docker_action");
  const svc = sshAppStep({ op: "services_action" }, q(), { unit: "nginx.service", action: "restart" })!;
  assert.deepEqual([svc.tool, svc.args, svc.audit], ["service_action", { unit: "nginx.service", action: "restart" }, "app.service_action"]);
  assert.equal(sshAppStep({ op: "services_logs" }, q("unit=nginx.service"), undefined), null);
  assert.throws(() => sshAppStep({ op: "containers_action" }, q(), { container: "web", action: "rm" }));
  // The normalized SSH arguments accept what the routes build.
  for (const step of [act, svc]) assert.ok(!("error" in normalize(step.tool, step.args as any, t)), step.tool);
});

test("protected services are refused on SSH targets too", () => {
  assert.ok(isProtectedService("sshd.service"));
  assert.ok(isProtectedService("wecommander-agent.service"));
  assert.ok(!isProtectedService("nginx.service"));
  const out = normalize("service_action", { unit: "docker.service", action: "restart" }, t);
  assert.equal("error" in out && out.error, "protected_service");
});
