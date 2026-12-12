import test from "node:test";
import assert from "node:assert/strict";
import { maskJournal, matchServiceRoute, serviceLogSource, serviceRole, serviceStep, SERVICE_LOG_DEFAULT_LIMIT, SERVICE_LOG_DEFAULT_MINUTES } from "./device-services.js";
import { actionRisk, parseAgentAction } from "./protocol.js";

const dev = "0f8fad5b-d9cb-469f-a165-70867728950e";
const q = (s = "") => new URLSearchParams(s);

test("matches the service routes by method", () => {
  assert.deepEqual(matchServiceRoute("GET", `/api/devices/${dev}/services`), { deviceId: dev, route: { op: "services_list" } });
  assert.deepEqual(matchServiceRoute("GET", `/api/devices/${dev.toUpperCase()}/services/logs`), { deviceId: dev, route: { op: "services_logs" } });
  assert.deepEqual(matchServiceRoute("POST", `/api/devices/${dev}/services/action`)?.route, { op: "services_action" });
  assert.equal(matchServiceRoute("POST", `/api/devices/${dev}/services`), null);
  assert.equal(matchServiceRoute("POST", `/api/devices/${dev}/services/logs`), null);
  assert.equal(matchServiceRoute("GET", `/api/devices/${dev}/services/action`), null);
  assert.equal(matchServiceRoute("GET", `/api/devices/${dev}/services/other`), null);
  assert.equal(matchServiceRoute("GET", `/api/devices/not-a-uuid/services`), null);
  assert.equal(matchServiceRoute("GET", `/api/devices/${dev}/containers`), null);
});

test("reading is viewer, actions are admin", () => {
  assert.equal(serviceRole({ op: "services_list" }), "viewer");
  assert.equal(serviceRole({ op: "services_logs" }), "viewer");
  assert.equal(serviceRole({ op: "services_action" }), "admin");
});

test("the list is service_list, read-only", () => {
  const list = serviceStep({ op: "services_list" }, q(), undefined);
  assert.deepEqual(list.action, { kind: "service_list" });
  assert.equal(list.approve, false);
  assert.equal(list.audit, undefined);
  assert.equal(actionRisk(list.action.kind), "low");
});

test("the journal is log_query on the unit, with defaults and bounds", () => {
  const logs = serviceStep({ op: "services_logs" }, q("unit=nginx.service"), undefined);
  assert.deepEqual(logs.action, { kind: "log_query", source: "journal", unit: "nginx.service",
    sinceMinutes: SERVICE_LOG_DEFAULT_MINUTES, limit: SERVICE_LOG_DEFAULT_LIMIT });
  assert.ok(parseAgentAction(logs.action));
  assert.equal(logs.approve, false);
  const filtered = serviceStep({ op: "services_logs" }, q("unit=systemd-fsck@dev-disk-by\\x2duuid-1.service&sinceMinutes=1440&limit=50&level=error"), undefined);
  assert.deepEqual(filtered.action, { kind: "log_query", source: "journal", unit: "systemd-fsck@dev-disk-by\\x2duuid-1.service",
    sinceMinutes: 1440, limit: 50, level: "error" });
  assert.ok(parseAgentAction(filtered.action));
  for (const bad of ["", "unit=", "unit=-x.service", "unit=-Name", "unit=a%20b.service", "unit=a;id.service", "unit=Bonjour%20Service",
    "unit=a'b", "unit=a*", "unit=a%5Cb", "unit=" + "a".repeat(257),
    "unit=nginx.service&sinceMinutes=0", "unit=nginx.service&sinceMinutes=10081", "unit=nginx.service&limit=1001",
    "unit=nginx.service&level=trace"]) {
    assert.throws(() => serviceStep({ op: "services_logs" }, q(bad), undefined), bad);
  }
});

test("a Windows service's logs are log_query on the Event Log", () => {
  const logs = serviceStep({ op: "services_logs" }, q("unit=Spooler&level=warning&limit=20"), undefined);
  assert.deepEqual(logs.action, { kind: "log_query", source: "eventlog", unit: "Spooler",
    sinceMinutes: SERVICE_LOG_DEFAULT_MINUTES, limit: 20, level: "warning" });
  assert.ok(parseAgentAction(logs.action));
  for (const unit of ["EventLog", "postgresql-x64-16", "MSSQL_SQLEXPRESS", "nginx", "a.b@c"])
    assert.equal((serviceStep({ op: "services_logs" }, q(`unit=${unit}`), undefined).action as any).source, "eventlog", unit);
  assert.equal(serviceLogSource("nginx.service"), "journal");
  assert.equal(serviceLogSource("Spooler"), "eventlog");
  // SSH targets are Linux: systemd units only.
  for (const unit of ["Spooler", "nginx"])
    assert.throws(() => serviceStep({ op: "services_logs" }, q(`unit=${unit}`), undefined, { systemdOnly: true }), unit);
  assert.equal((serviceStep({ op: "services_logs" }, q("unit=nginx.service"), undefined, { systemdOnly: true }).action as any).source, "journal");
});

test("a Windows service action is the exact service_action", () => {
  const act = serviceStep({ op: "services_action" }, q(), { unit: " Spooler ", action: "stop" });
  assert.deepEqual(act.action, { kind: "service_action", unit: "Spooler", action: "stop" });
  assert.equal(act.label, "stop Spooler");
  assert.ok(parseAgentAction(act.action));
  for (const unit of ["-Name", "Bonjour Service", "a;b", "a'b", "a*", "$(id)"])
    assert.throws(() => serviceStep({ op: "services_action" }, q(), { unit, action: "stop" }), unit);
  assert.throws(() => serviceStep({ op: "services_action" }, q(), { unit: "Spooler", action: "stop" }, { systemdOnly: true }));
  assert.equal(serviceStep({ op: "services_action" }, q(), { unit: "nginx.service", action: "stop" }, { systemdOnly: true }).label,
    "stop nginx.service");
});

test("an action is the exact service_action, approved by the gateway and audited", () => {
  const act = serviceStep({ op: "services_action" }, q(), { unit: " nginx.service ", action: "restart" });
  assert.deepEqual(act.action, { kind: "service_action", unit: "nginx.service", action: "restart" });
  assert.equal(act.approve, true);
  assert.equal(act.audit, "app.service_action");
  assert.equal(act.label, "restart nginx.service");
  assert.equal(actionRisk(act.action.kind), "high");
  assert.ok(parseAgentAction(act.action));
  for (const action of ["start", "stop", "enable", "disable"])
    assert.equal(serviceStep({ op: "services_action" }, q(), { unit: "cron.service", action }).label, `${action} cron.service`);
  for (const body of [{ unit: "nginx.service", action: "mask" }, { unit: "-nginx", action: "stop" }, { unit: "a b.service", action: "stop" },
    { unit: "getty@.service", action: "start" }, { unit: "dev-x\\x2dy.service", action: "stop" }, { action: "stop" }, undefined, null]) {
    assert.throws(() => serviceStep({ op: "services_action" }, q(), body), JSON.stringify(body));
  }
});

test("journal lines are masked", () => {
  const mask = (s: string) => s.replace(/password=\S+/g, "password=[REDACTED]");
  const out = maskJournal({
    source: "journal", entries: [{ time: "t", level: "info", unit: "x.service", message: "login password=hunter2" }, null],
    repeated: [{ count: 3, sample: "retry password=hunter2" }], limitations: [],
  }, mask) as any;
  assert.equal(out.entries[0].message, "login password=[REDACTED]");
  assert.equal(out.entries[1], null);
  assert.equal(out.repeated[0].sample, "retry password=[REDACTED]");
  assert.equal(out.source, "journal");
  assert.equal(maskJournal(null, mask), null);
  assert.deepEqual(maskJournal({ error: "x" }, mask), { error: "x" });
});
