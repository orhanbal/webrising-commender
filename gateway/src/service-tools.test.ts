import assert from "node:assert/strict";
import test from "node:test";

// mcp.ts loads modules that read configuration at import; nothing connects here.
process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ??= "unit-test-control-key-0123456789-0123456789";
process.env.APPROVAL_SIGNING_SECRET ??= "unit-test-approval-secret-0123456789-01234";
const { actionFromTool, ALWAYS_APPROVE, handleMcp, listedTools } = await import("./mcp.js");
const { actionRisk, parseAgentAction } = await import("./protocol.js");
const { toolAnnotations } = await import("./tool-annotations.js");
const { db } = await import("./db.js");

const DEVICE = "00000000-0000-4000-8000-0000000000d2";

test("service tools map to strictly validated agent actions", () => {
  assert.deepEqual(actionFromTool("service_list", { device_id: DEVICE }), { kind: "service_list" });
  assert.deepEqual(parseAgentAction(actionFromTool("service_action", { device_id: DEVICE, unit: "nginx.service", action: "restart" })),
    { kind: "service_action", unit: "nginx.service", action: "restart" });
  for (const action of ["start", "stop", "restart", "enable", "disable"])
    assert.doesNotThrow(() => parseAgentAction({ kind: "service_action", unit: "getty@tty1.service", action }), action);
  for (const action of ["mask", "unmask", "kill", "reload", "daemon-reload", ""])
    assert.throws(() => parseAgentAction({ kind: "service_action", unit: "nginx.service", action }), action);
  for (const unit of ["", ".service", "-x.service", "getty@.service", "a b.service", "a;reboot.service",
    "$(id).service", "dev-x\\x2dy.service", "../x.service", "x.service\n", "a".repeat(250) + ".service",
    // Windows service names: never an option, a space, quotes, wildcards or shell characters.
    "-Name", "Bonjour Service", "a'b", "a\"b", "a*", "a?", "a[b]", "a\\b", "$(id)", "a;b", "a\n", "a".repeat(257)])
    assert.throws(() => parseAgentAction({ kind: "service_action", unit, action: "stop" }), unit);
  // Windows devices name a service as the Service Control Manager lists it.
  for (const unit of ["Spooler", "wuauserv", "postgresql-x64-16", "MSSQL_SQLEXPRESS", "a.b@c", "nginx", "nginx.timer"])
    assert.deepEqual(parseAgentAction(actionFromTool("service_action", { device_id: DEVICE, unit, action: "restart" })),
      { kind: "service_action", unit, action: "restart" }, unit);
  assert.throws(() => parseAgentAction({ kind: "service_action", unit: "nginx.service", action: "stop", now: true }));
  assert.throws(() => parseAgentAction({ kind: "service_list", all: true }));
});

test("service_logs is log_query on agent devices (source journal, or eventlog for a Windows service)", () => {
  assert.deepEqual(parseAgentAction(actionFromTool("service_logs", { device_id: DEVICE, unit: " Spooler ", level: "warning" })),
    { kind: "log_query", source: "eventlog", unit: "Spooler", level: "warning" });
  assert.deepEqual(parseAgentAction({ kind: "log_query", source: "eventlog", sinceMinutes: 30 }),
    { kind: "log_query", source: "eventlog", sinceMinutes: 30 });
  assert.throws(() => parseAgentAction({ kind: "log_query", source: "oslog" }));
  const logQuery = (listedTools() as any[]).find((t) => t.name === "log_query").inputSchema;
  assert.deepEqual(logQuery.properties.source.enum, ["journal", "eventlog", "unifiedlog", "file"]);
  assert.deepEqual(parseAgentAction({ kind: "log_query", source: "unifiedlog", unit: "org.nginx.nginx", level: "error" }),
    { kind: "log_query", source: "unifiedlog", unit: "org.nginx.nginx", level: "error" });
  assert.deepEqual(parseAgentAction(actionFromTool("service_action", { device_id: DEVICE, unit: "homebrew.mxcl.postgresql@16", action: "stop" })),
    { kind: "service_action", unit: "homebrew.mxcl.postgresql@16", action: "stop" });
  assert.deepEqual(actionFromTool("service_logs", { device_id: DEVICE, unit: "nginx.service" }),
    { kind: "log_query", source: "journal", unit: "nginx.service" });
  assert.deepEqual(parseAgentAction(actionFromTool("service_logs",
    { device_id: DEVICE, unit: " nginx.service ", since_minutes: 30, limit: 50, level: "error" })),
    { kind: "log_query", source: "journal", unit: "nginx.service", sinceMinutes: 30, limit: 50, level: "error" });
  assert.equal(actionRisk("log_query"), "low");
  assert.ok(!ALWAYS_APPROVE.has("service_logs"));
  assert.deepEqual([toolAnnotations("service_logs").readOnlyHint, toolAnnotations("service_logs").destructiveHint], [true, false]);
  const schema = (listedTools() as any[]).find((t) => t.name === "service_logs").inputSchema;
  assert.deepEqual(schema.required, ["unit"]);
  assert.deepEqual(schema.properties.level.enum, ["error", "warning", "info", "debug"]);
  assert.ok(schema.properties.target && schema.properties.device_id);
});

test("the list is read-only; actions are high risk, always approved, never allowlisted", () => {
  assert.equal(actionRisk("service_list"), "low");
  assert.equal(actionRisk("service_action"), "high");
  assert.ok(ALWAYS_APPROVE.has("service_action"));
  assert.ok(!ALWAYS_APPROVE.has("service_list"));
  assert.deepEqual([toolAnnotations("service_list").readOnlyHint, toolAnnotations("service_list").destructiveHint], [true, false]);
  assert.deepEqual([toolAnnotations("service_action").readOnlyHint, toolAnnotations("service_action").destructiveHint], [false, true]);
  const byName = new Map((listedTools() as any[]).map((t) => [t.name, t]));
  const action = byName.get("service_action").inputSchema;
  assert.deepEqual(action.required, ["unit", "action"]);
  assert.deepEqual(action.properties.action.enum, ["start", "stop", "restart", "enable", "disable"]);
  // Agent devices and SSH targets alike.
  for (const name of ["service_list", "service_logs", "service_action"]) {
    const schema = byName.get(name).inputSchema;
    assert.ok(schema.properties.target && schema.properties.device_id, name);
    assert.ok(!schema.required.includes("device_id"), name);
  }
});

function fakeDb(trust: "strict" | "standard" | "full", platform?: string) {
  const queries: string[] = [];
  const original = db.query;
  (db as any).query = async (sql: string) => {
    queries.push(sql);
    if (/from devices where id=\$1/.test(sql)) return { rows: [{ trust, platform }], rowCount: 1 };
    if (/insert into approval_requests/.test(sql))
      return { rows: [{ id: "req-1", expires_at: new Date(Date.now() + 600_000) }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  return { queries, restore: () => { (db as any).query = original; } };
}

function fakeRouter(answer: unknown) {
  const sent: unknown[] = [];
  const request = async (_device: string, action: unknown) => { sent.push(action); return answer; };
  // B03: approved operations go through requestOperation (operations.ts).
  const requestOperation = async (d: string, action: unknown) =>
    ({ operation: { id: "op-1", state: "SUCCEEDED" }, data: await request(d, action), replayed: false });
  return { sent, router: { request, requestOperation } as any };
}

const principal = { organizationId: "org-1", actor: "user:1", role: "owner", global: false, authKind: "token" } as any;
const call = (name: string, args: Record<string, unknown>) =>
  ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { device_id: DEVICE, ...args } } });
const payload = (response: any) => JSON.parse(response.result.content[0].text);

for (const trust of ["strict", "standard"] as const) {
  test(`service_action waits for a human approval on a ${trust} trust device`, async () => {
    const database = fakeDb(trust);
    const { sent, router } = fakeRouter({ ok: true });
    try {
      const body = payload(await handleMcp(call("service_action", { unit: "nginx.service", action: "restart" }), router, principal));
      assert.equal(body.error, "approval_required");
      assert.deepEqual(sent, [], "nothing reaches the device before approval");
      // Never allowlisted: only process_exec commands are matched against the allowlist.
      assert.ok(!database.queries.some((q) => /command_allowlist/.test(q)));
    } finally {
      database.restore();
    }
  });
}

test("service_action runs without approval on a full trust device; the list never asks", async () => {
  const database = fakeDb("full");
  const { sent, router } = fakeRouter({ ok: true });
  try {
    const response: any = await handleMcp(call("service_action", { unit: "nginx.service", action: "disable" }), router, principal);
    assert.ok(!response.result.isError, JSON.stringify(response.result));
    const list: any = await handleMcp(call("service_list", {}), router, principal);
    assert.ok(!list.result.isError, JSON.stringify(list.result));
    assert.deepEqual(sent, [{ kind: "service_action", unit: "nginx.service", action: "disable" }, { kind: "service_list" }]);
  } finally {
    database.restore();
  }
});

test("service tools refuse bad units and actions before anything reaches the device", async () => {
  const database = fakeDb("full");
  const { sent, router } = fakeRouter({});
  try {
    for (const args of [{ unit: "nginx.service; reboot", action: "stop" }, { unit: "nginx.service", action: "mask" }, { unit: "-x.service", action: "start" }]) {
      const body = payload(await handleMcp(call("service_action", args), router, principal));
      assert.equal(body.error, "invalid_arguments", JSON.stringify(args));
    }
    assert.deepEqual(sent, []);
  } finally {
    database.restore();
  }
});

test("service_logs on a macOS device reads the unified log for a launchd label", async () => {
  for (const [platform, source] of [["macos", "unifiedlog"], ["windows", "eventlog"], ["linux", "journal"]] as const) {
    const database = fakeDb("strict", platform);
    const { sent, router } = fakeRouter({ source, order: "newest_first", scanned: 0, matched: 0, returned: 0, truncated: false,
      entries: [], repeated: [], limitations: [] });
    try {
      const response: any = await handleMcp(call("service_logs", { unit: "org.nginx.nginx", level: "warning" }), router, principal);
      assert.ok(!response.result.isError, JSON.stringify(response.result));
      assert.deepEqual(sent, [{ kind: "log_query", source, unit: "org.nginx.nginx", level: "warning" }], platform);
      const bad = payload(await handleMcp(call("service_logs", { unit: "org.x\" OR 1" }), router, principal));
      assert.equal(bad.error, "invalid_arguments");
      assert.equal(sent.length, 1);
    } finally {
      database.restore();
    }
  }
});

// Built from parts so secret scanners do not take this synthetic sample for a real one.
const REPEATED_SAMPLE = ["tok", "en=", "abc", "def123456"].join("");

test("service_logs reads the journal through log_query, masked, and refuses bad units first", async () => {
  const database = fakeDb("strict");
  const { sent, router } = fakeRouter({
    source: "journal", order: "newest_first", scanned: 1, matched: 1, returned: 1, truncated: false,
    entries: [{ time: null, level: "info", unit: "nginx.service", message: "reload DB_PASSWORD=hunter2xyz" }],
    repeated: [{ count: 2, sample: REPEATED_SAMPLE }], limitations: [],
  });
  try {
    const response: any = await handleMcp(call("service_logs", { unit: "nginx.service", level: "error" }), router, principal);
    assert.ok(!response.result.isError, JSON.stringify(response.result));
    assert.deepEqual(sent, [{ kind: "log_query", source: "journal", unit: "nginx.service", level: "error" }]);
    const text = response.result.content[0].text;
    assert.ok(!text.includes("hunter2xyz") && !text.includes("abcdef123456"), text);
    for (const args of [{ unit: "-x.service" }, { unit: "a b.service" }, { unit: "Bonjour Service" }, { unit: "-Name" }, { unit: "a;b" },
      { unit: "nginx.service", limit: 5000 }, {}]) {
      const body = payload(await handleMcp(call("service_logs", args), router, principal));
      assert.equal(body.error, "invalid_arguments", JSON.stringify(args));
    }
    assert.equal(sent.length, 1);
    // A Windows service name reads the Event Log.
    const windows: any = await handleMcp(call("service_logs", { unit: "Spooler" }), router, principal);
    assert.ok(!windows.result.isError, JSON.stringify(windows.result));
    assert.deepEqual(sent[1], { kind: "log_query", source: "eventlog", unit: "Spooler" });
  } finally {
    database.restore();
  }
});
