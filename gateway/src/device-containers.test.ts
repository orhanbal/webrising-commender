import test from "node:test";
import assert from "node:assert/strict";
import { containerRole, containerStep, healthFromStatus, matchContainerRoute, withContainerHealth, CONTAINER_LOG_DEFAULT_TAIL } from "./device-containers.js";
import { actionRisk, parseAgentAction } from "./protocol.js";

const dev = "0f8fad5b-d9cb-469f-a165-70867728950e";
const q = (s = "") => new URLSearchParams(s);

test("matches the container routes by method", () => {
  assert.deepEqual(matchContainerRoute("GET", `/api/devices/${dev}/containers`), { deviceId: dev, route: { op: "containers_list" } });
  assert.deepEqual(matchContainerRoute("GET", `/api/devices/${dev.toUpperCase()}/containers/logs`)?.route, { op: "containers_logs" });
  assert.equal(matchContainerRoute("GET", `/api/devices/${dev.toUpperCase()}/containers/logs`)?.deviceId, dev);
  assert.deepEqual(matchContainerRoute("POST", `/api/devices/${dev}/containers/action`)?.route, { op: "containers_action" });
  assert.equal(matchContainerRoute("POST", `/api/devices/${dev}/containers`), null);
  assert.equal(matchContainerRoute("POST", `/api/devices/${dev}/containers/logs`), null);
  assert.equal(matchContainerRoute("GET", `/api/devices/${dev}/containers/action`), null);
  assert.equal(matchContainerRoute("GET", `/api/devices/${dev}/containers/other`), null);
  assert.equal(matchContainerRoute("GET", `/api/devices/not-a-uuid/containers`), null);
});

test("reading is viewer, actions are admin", () => {
  assert.equal(containerRole({ op: "containers_list" }), "viewer");
  assert.equal(containerRole({ op: "containers_logs" }), "viewer");
  assert.equal(containerRole({ op: "containers_action" }), "admin");
});

test("builds valid agent actions", () => {
  const list = containerStep({ op: "containers_list" }, q(), undefined);
  assert.deepEqual(list.action, { kind: "docker_containers_list" });
  assert.equal(list.approve, false);
  assert.deepEqual(containerStep({ op: "containers_list" }, q("daemon=u1000"), undefined).action, { kind: "docker_containers_list", daemon: "u1000" });
  assert.throws(() => containerStep({ op: "containers_list" }, q("daemon=root"), undefined));

  const logs = containerStep({ op: "containers_logs" }, q("container=web-1"), undefined);
  assert.deepEqual(logs.action, { kind: "docker_container_logs", daemon: "system", container: "web-1", tail: CONTAINER_LOG_DEFAULT_TAIL });
  assert.ok(parseAgentAction(logs.action));
  const since = containerStep({ op: "containers_logs" }, q("container=abc&daemon=u1000&tail=50&since=10m"), undefined);
  assert.deepEqual(since.action, { kind: "docker_container_logs", daemon: "u1000", container: "abc", tail: 50, since: "10m" });
  assert.throws(() => containerStep({ op: "containers_logs" }, q("container=-rm"), undefined));
  assert.throws(() => containerStep({ op: "containers_logs" }, q("container=a&tail=5000"), undefined));
  assert.throws(() => containerStep({ op: "containers_logs" }, q(), undefined));

  const act = containerStep({ op: "containers_action" }, q(), { container: "abc123", action: "restart", name: "/web" });
  assert.deepEqual(act.action, { kind: "docker_container_action", daemon: "system", container: "abc123", action: "restart" });
  assert.equal(act.approve, true);
  assert.equal(act.audit, "app.docker_action");
  assert.equal(act.label, "restart web");
  assert.equal(actionRisk(act.action.kind), "high");
  assert.ok(parseAgentAction(act.action));
  assert.equal(containerStep({ op: "containers_action" }, q(), { container: "abc123", daemon: "u1000", action: "stop" }).label, "stop abc123@u1000");
  assert.throws(() => containerStep({ op: "containers_action" }, q(), { container: "abc", action: "rm" }));
  assert.throws(() => containerStep({ op: "containers_action" }, q(), { container: "a b", action: "stop" }));
});

test("reads health from Docker's status", () => {
  assert.equal(healthFromStatus("Up 3 hours (healthy)"), "healthy");
  assert.equal(healthFromStatus("Up 2 minutes (unhealthy)"), "unhealthy");
  assert.equal(healthFromStatus("Up 5 seconds (health: starting)"), "starting");
  assert.equal(healthFromStatus("Exited (0) 2 days ago"), null);
  assert.equal(healthFromStatus(undefined), null);
});

test("adds health and a summary to the list", () => {
  const out = withContainerHealth({
    dockerInstalled: true,
    daemons: [
      { daemon: "system", containers: [
        { id: "a", state: "running", status: "Up 1 hour (healthy)" },
        { id: "b", state: "running", status: "Up 1 hour (unhealthy)" },
        { id: "c", state: "exited", status: "Exited (1) 3 minutes ago" },
        { id: "d", state: "restarting", status: "Restarting (1) 5 seconds ago" },
      ] },
      { daemon: "u1000", containers: [], error: "permission denied" },
    ],
  }) as any;
  assert.deepEqual(out.daemons[0].containers.map((c: any) => c.health), ["healthy", "unhealthy", null, null]);
  assert.deepEqual(out.summary, { total: 4, running: 2, stopped: 1, unhealthy: 1, restarting: 1 });
  assert.equal(out.daemons[1].error, "permission denied");
  assert.equal(out.dockerInstalled, true);
  assert.equal(withContainerHealth(null), null);
  assert.deepEqual(withContainerHealth({ error: "x" }), { error: "x" });
});
