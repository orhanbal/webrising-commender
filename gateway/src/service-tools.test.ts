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
  for (const unit of ["", "nginx", ".service", "nginx.timer", "-x.service", "getty@.service", "a b.service", "a;reboot.service",
    "$(id).service", "dev-x\\x2dy.service", "../x.service", "x.service\n", "a".repeat(250) + ".service"])
    assert.throws(() => parseAgentAction({ kind: "service_action", unit, action: "stop" }), unit);
  assert.throws(() => parseAgentAction({ kind: "service_action", unit: "nginx.service", action: "stop", now: true }));
  assert.throws(() => parseAgentAction({ kind: "service_list", all: true }));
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
  for (const name of ["service_list", "service_action"]) {
    const schema = byName.get(name).inputSchema;
    assert.ok(schema.properties.target && schema.properties.device_id, name);
    assert.ok(!schema.required.includes("device_id"), name);
  }
});

function fakeDb(trust: "strict" | "standard" | "full") {
  const queries: string[] = [];
  const original = db.query;
  (db as any).query = async (sql: string) => {
    queries.push(sql);
    if (/from devices where id=\$1/.test(sql)) return { rows: [{ trust }], rowCount: 1 };
    if (/insert into approval_requests/.test(sql))
      return { rows: [{ id: "req-1", expires_at: new Date(Date.now() + 600_000) }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  return { queries, restore: () => { (db as any).query = original; } };
}

function fakeRouter(answer: unknown) {
  const sent: unknown[] = [];
  return { sent, router: { request: async (_device: string, action: unknown) => { sent.push(action); return answer; } } as any };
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
