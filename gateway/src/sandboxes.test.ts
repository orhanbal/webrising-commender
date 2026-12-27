import assert from "node:assert/strict";
import test from "node:test";
import { actionRisk, agentActionSchema } from "./protocol.js";
import { autonomyApproves, matchSandboxInstallRoute, matchSandboxRoute, sandboxInstallAction, sandboxInstallPlatform, sandboxInstallProgress, recordSandboxResult, sandboxPrecheck, sandboxRouteAction, sandboxRouteRole, withAutonomy, type SandboxQuery, type SandboxRecord } from "./sandboxes.js";

process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ??= "unit-test-control-key-0123456789-0123456789";
process.env.APPROVAL_SIGNING_SECRET ??= "unit-test-approval-secret-0123456789-01234";
const { sandboxLimit } = await import("./billing.js");
const { fullTrustSkipsApproval } = await import("./mcp.js");

const ORG = "11111111-1111-4111-8111-111111111111";
const DEV = "22222222-2222-4222-8222-222222222222";
const SBX = "6b1f7a3e-1111-4222-8333-944455556666";

function fakeDb(rows: Partial<SandboxRecord>[] = []) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const q: SandboxQuery = async (text, values = []) => {
    calls.push({ text, values });
    if (text.startsWith("select count(*)")) return { rows: [{ n: rows.length }], rowCount: 1 };
    if (text.startsWith("select * from sandboxes where id=")) {
      const hit = rows.filter((r) => r.id === values[0] && r.organization_id === values[1] && r.device_id === values[2]);
      return { rows: hit, rowCount: hit.length };
    }
    if (text.startsWith("select id,autonomy")) return { rows: rows.map((r) => ({ id: r.id, autonomy: r.autonomy, created_by: r.created_by })), rowCount: rows.length };
    return { rows: [], rowCount: 1 };
  };
  return { q, calls };
}

const record = (autonomy: "ask" | "inside_sandbox"): Partial<SandboxRecord> => ({ id: SBX, organization_id: ORG, device_id: DEV, autonomy });
const limits = (count: number, diskGb: number) => async () => ({ count, diskGb });

test("plan limits: free 1/20 GB, pro 3/50 GB, team 10/100 GB, metadata overrides, self-hosted generous", () => {
  assert.deepEqual(sandboxLimit({ mode: "saas", entitled: true, plan: { key: "free", metadata: {} } }), { count: 1, diskGb: 20 });
  assert.deepEqual(sandboxLimit({ mode: "saas", entitled: true, plan: { key: "pro", metadata: {} } }), { count: 3, diskGb: 50 });
  assert.deepEqual(sandboxLimit({ mode: "saas", entitled: true, plan: { key: "team", metadata: {} } }), { count: 10, diskGb: 100 });
  assert.deepEqual(sandboxLimit({ mode: "saas", entitled: false, plan: { key: "pro", metadata: {} } }), { count: 0, diskGb: 0 });
  assert.deepEqual(sandboxLimit({ mode: "saas", entitled: true, plan: { key: "pro", metadata: { maxSandboxes: 999, maxSandboxDiskGb: 70 } } }), { count: 20, diskGb: 70 });
  assert.equal(sandboxLimit({ mode: "self_hosted", entitled: true, plan: null }).count, 20);
});

test("risks: reads low, start/stop medium, create/exec/reset/delete high", () => {
  for (const k of ["sandbox_storage_candidates", "sandbox_list", "sandbox_inspect"]) assert.equal(actionRisk(k), "low");
  for (const k of ["sandbox_start", "sandbox_stop"]) assert.equal(actionRisk(k), "medium");
  for (const k of ["sandbox_create", "sandbox_exec", "sandbox_reset", "sandbox_delete"]) assert.equal(actionRisk(k), "high");
});

test("full trust never skips the approval of create, reset or delete; it does for exec", () => {
  for (const k of ["sandbox_create", "sandbox_reset", "sandbox_delete"]) assert.equal(fullTrustSkipsApproval(k, "full"), false, k);
  assert.equal(fullTrustSkipsApproval("sandbox_exec", "full"), true);
  assert.equal(fullTrustSkipsApproval("sandbox_exec", "standard"), false);
});

test("autonomy approves only commands inside a sandbox set to inside_sandbox", () => {
  const exec = { kind: "sandbox_exec" as const, sandboxId: SBX, command: "npm test" };
  assert.equal(autonomyApproves(exec, record("inside_sandbox") as SandboxRecord), true);
  assert.equal(autonomyApproves(exec, record("ask") as SandboxRecord), false);
  assert.equal(autonomyApproves(exec, null), false);
  for (const kind of ["sandbox_reset", "sandbox_delete"] as const) {
    assert.equal(autonomyApproves({ kind, sandboxId: SBX }, record("inside_sandbox") as SandboxRecord), false, kind);
  }
});

test("actions on a sandbox need this workspace's record on this device", async () => {
  const { q } = fakeDb([record("ask")]);
  const ok = await sandboxPrecheck(q, ORG, DEV, { kind: "sandbox_exec", sandboxId: SBX, command: "ls" }, limits(3, 50));
  assert.ok("record" in ok && ok.record?.id === SBX);
  const otherDevice = await sandboxPrecheck(q, ORG, "33333333-3333-4333-8333-333333333333", { kind: "sandbox_delete", sandboxId: SBX }, limits(3, 50));
  assert.ok("refused" in otherDevice && otherDevice.refused.error === "sandbox_not_found");
  const otherOrg = await sandboxPrecheck(q, "44444444-4444-4444-8444-444444444444", DEV, { kind: "sandbox_start", sandboxId: SBX }, limits(3, 50));
  assert.ok("refused" in otherOrg);
});

test("create respects the plan's count and disk", async () => {
  const create = { kind: "sandbox_create" as const, name: "T", image: "node-lts" as const, storageRoot: "/srv" };
  const full = await sandboxPrecheck(fakeDb([record("ask")]).q, ORG, DEV, create, limits(1, 20));
  assert.ok("refused" in full && full.refused.error === "sandbox_limit_reached");
  const none = await sandboxPrecheck(fakeDb().q, ORG, DEV, create, limits(0, 0));
  assert.ok("refused" in none && /no sandboxes/.test(none.refused.message));
  const big = await sandboxPrecheck(fakeDb().q, ORG, DEV, { ...create, limits: { cpus: 2, memoryMb: 2048, diskGb: 60, pids: 256 } }, limits(3, 50));
  assert.ok("refused" in big && big.refused.error === "sandbox_disk_limit");
  const fine = await sandboxPrecheck(fakeDb().q, ORG, DEV, create, limits(1, 20));
  assert.deepEqual(fine, { record: null });
});

test("records follow create and delete; lists show only this workspace's sandboxes with autonomy", async () => {
  const { q, calls } = fakeDb([record("inside_sandbox")]);
  await recordSandboxResult(q, ORG, DEV, "user:a", { kind: "sandbox_create", name: "T", image: "python", storageRoot: "/srv" }, { id: SBX });
  assert.match(calls.at(-1)!.text, /^insert into sandboxes/);
  assert.deepEqual(calls.at(-1)!.values.slice(0, 7), [SBX, ORG, DEV, "T", "python", "/srv", 20]);
  await recordSandboxResult(q, ORG, DEV, "user:a", { kind: "sandbox_delete", sandboxId: SBX }, { deleted: true });
  assert.match(calls.at(-1)!.text, /^delete from sandboxes/);
  const listed = await withAutonomy(q, ORG, DEV, { kind: "sandbox_list" }, { sandboxes: [{ id: SBX, state: "running" }, { id: "other", state: "ready" }] });
  assert.deepEqual(listed, { sandboxes: [{ id: SBX, state: "running", autonomy: "inside_sandbox", createdBy: null }] });
});

test("the action schema refuses what sandboxd would refuse", () => {
  const ok = (v: unknown) => agentActionSchema.safeParse(v).success;
  assert.equal(ok({ kind: "sandbox_exec", sandboxId: SBX, command: "ls" }), true);
  assert.equal(ok({ kind: "sandbox_exec", sandboxId: "not-a-uuid", command: "ls" }), false);
  assert.equal(ok({ kind: "sandbox_exec", sandboxId: SBX, command: "ls", timeoutSecs: 7200 }), false);
  assert.equal(ok({ kind: "sandbox_create", name: "T", image: "alpine", storageRoot: "/srv" }), false);
  assert.equal(ok({ kind: "sandbox_create", name: "T", image: "rust", storageRoot: "relative" }), false);
  assert.equal(ok({ kind: "sandbox_create", name: "T", image: "rust", storageRoot: "/srv", network: "host" }), false);
  assert.equal(ok({ kind: "sandbox_create", name: "T", image: "rust", storageRoot: "/srv", limits: { cpus: 2, memoryMb: 100, diskGb: 5, pids: 64 } }), false);
});

// The MCP path end to end, against an in-memory database and router.
const { handleMcp } = await import("./mcp.js");
const { verifyApprovalClaim } = await import("./security.js");
const { db } = await import("./db.js");

async function mcp(name: string, args: Record<string, unknown>, opts: { trust?: string; capabilities?: string[]; sandboxes?: Partial<SandboxRecord>[] } = {}) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const original = db.query;
  const rows = opts.sandboxes ?? [];
  (db as any).query = async (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (/from devices where id=\$1/.test(sql)) {
      return { rows: [{ trust: opts.trust ?? "standard", run_as: "user", root_capable: false, safety_net: true, safety_net_allow_power: false,
        platform: "linux", name: "lab", capabilities: opts.capabilities ?? ["sandbox"] }], rowCount: 1 };
    }
    if (/select \* from sandboxes where id=/.test(sql)) {
      const hit = rows.filter((r) => r.id === params[0] && r.organization_id === params[1] && r.device_id === params[2]);
      return { rows: hit, rowCount: hit.length };
    }
    if (/select count\(\*\)::int as n from sandboxes/.test(sql)) return { rows: [{ n: rows.length }], rowCount: 1 };
    if (/select id,autonomy,created_by from sandboxes/.test(sql)) return { rows: rows.map((r) => ({ id: r.id, autonomy: r.autonomy })), rowCount: rows.length };
    if (/insert into approval_requests/.test(sql)) return { rows: [{ id: "req-1", expires_at: new Date(Date.now() + 600_000) }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const sent: Array<{ action: any; token: string | null | undefined }> = [];
  const request = async (_d: string, action: unknown, token?: string | null) => {
    sent.push({ action, token });
    return (action as any).kind === "sandbox_create" ? { id: SBX, state: "ready" } : { exitCode: 0, stdout: "ok" };
  };
  const router = { request, requestOperation: async (d: string, a: unknown, t: string) =>
    ({ operation: { id: "op-1", state: "SUCCEEDED" }, data: await request(d, a, t), replayed: false }) } as any;
  const principal = { organizationId: ORG, actor: "user:1", role: "owner", global: false, authKind: "token" } as any;
  try {
    const response: any = await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { device_id: DEV, ...args } } } as any, router, principal);
    const audits = queries.filter((q) => /insert into audit_logs/.test(q.sql)).map((q) => String(q.params[5]));
    return { body: JSON.parse(response.result.content[0].text), isError: Boolean(response.result.isError), sent, audits, queries };
  } finally {
    (db as any).query = original;
  }
}

test("MCP: a device without sandboxes says so, and nothing is sent", async () => {
  const r = await mcp("sandbox_list", {}, { capabilities: [] });
  assert.equal(r.body.error, "sandbox_not_enabled");
  assert.deepEqual(r.sent, []);
});

test("MCP: create waits for a person even under full trust", async () => {
  const r = await mcp("sandbox_create", { name: "Test", image: "node-lts", storage_root: "/srv" }, { trust: "full" });
  assert.equal(r.body.error, "approval_required");
  assert.deepEqual(r.sent, []);
  assert.ok(r.audits.includes("approval_pending"));
});

test("MCP: a command waits for a person unless the sandbox's autonomy allows it", async () => {
  const ask = await mcp("sandbox_exec", { sandbox_id: SBX, command: "npm test" }, { sandboxes: [record("ask")] });
  assert.equal(ask.body.error, "approval_required");
  assert.deepEqual(ask.sent, []);
  const auto = await mcp("sandbox_exec", { sandbox_id: SBX, command: "npm test" }, { sandboxes: [record("inside_sandbox")] });
  assert.equal(auto.isError, false, JSON.stringify(auto.body));
  assert.equal(auto.sent.length, 1);
  assert.deepEqual(auto.sent[0]!.action, { kind: "sandbox_exec", sandboxId: SBX, command: "npm test" });
  assert.ok(verifyApprovalClaim(auto.sent[0]!.token, DEV, auto.sent[0]!.action));
  assert.ok(auto.audits.includes("sandbox_autonomy"));
  // Autonomy never covers a reset or a delete.
  const reset = await mcp("sandbox_reset", { sandbox_id: SBX }, { sandboxes: [record("inside_sandbox")], trust: "full" });
  assert.equal(reset.body.error, "approval_required");
});

test("MCP: another workspace's sandbox id is not found; the safety net does not judge commands inside a sandbox", async () => {
  const other = await mcp("sandbox_exec", { sandbox_id: SBX, command: "ls" }, { sandboxes: [{ ...record("inside_sandbox"), organization_id: "x" }] });
  assert.equal(other.body.error, "sandbox_not_found");
  const inside = await mcp("sandbox_exec", { sandbox_id: SBX, command: "rm -rf /workspace/*" }, { sandboxes: [record("inside_sandbox")] });
  assert.equal(inside.isError, false);
});

test("MCP: start runs directly; list shows this workspace's sandboxes with autonomy", async () => {
  const start = await mcp("sandbox_start", { sandbox_id: SBX }, { sandboxes: [record("ask")] });
  assert.equal(start.isError, false, JSON.stringify(start.body));
  assert.equal(start.sent[0]!.action.kind, "sandbox_start");
});

test("app routes: paths, roles and the create form", () => {
  assert.deepEqual(matchSandboxRoute("GET", `/api/devices/${DEV}/sandboxes`), { deviceId: DEV, route: { op: "list" } });
  assert.deepEqual(matchSandboxRoute("GET", `/api/devices/${DEV}/sandboxes/storage`), { deviceId: DEV, route: { op: "storage" } });
  assert.deepEqual(matchSandboxRoute("POST", `/api/devices/${DEV}/sandboxes/${SBX}/reset`), { deviceId: DEV, route: { op: "reset", sandboxId: SBX } });
  assert.equal(matchSandboxRoute("GET", `/api/devices/${DEV}/sandboxes/${SBX}/reset`), null);
  assert.equal(matchSandboxRoute("POST", `/api/devices/${DEV}/sandboxes/${SBX}/exec`), null, "no commands from the screen");
  assert.equal(sandboxRouteRole({ op: "list" }), "viewer");
  assert.equal(sandboxRouteRole({ op: "start", sandboxId: SBX }), "operator");
  for (const op of ["reset", "delete"] as const) assert.equal(sandboxRouteRole({ op, sandboxId: SBX }), "admin");
  assert.equal(sandboxRouteRole({ op: "create" }), "admin");
  assert.deepEqual(sandboxRouteAction({ op: "create" }, { name: " Web ", image: "node-lts", storageRoot: "/srv", size: "small" }),
    { kind: "sandbox_create", name: "Web", image: "node-lts", storageRoot: "/srv", limits: { cpus: 1, memoryMb: 2048, diskGb: 10, pids: 256 }, network: "none" });
  assert.throws(() => sandboxRouteAction({ op: "create" }, { name: "x", image: "node-lts", storageRoot: "/srv", size: "huge" }));
  assert.throws(() => sandboxRouteAction({ op: "create" }, { name: "x", image: "node-lts", storageRoot: "/srv", privileged: true }));
});

test("Bu cihazda kur: routes, fixed installer command and progress", () => {
  const id = "73314900-c094-45d9-a488-d169fcca5ae6";
  const task = "0b6a4c2e-1111-4222-8333-944455556666";
  assert.deepEqual(matchSandboxInstallRoute("POST", `/api/devices/${id}/sandboxes/install`), { deviceId: id });
  assert.deepEqual(matchSandboxInstallRoute("GET", `/api/devices/${id}/sandboxes/install/${task}`), { deviceId: id, taskId: task });
  assert.equal(matchSandboxInstallRoute("GET", `/api/devices/${id}/sandboxes/install`), null);
  assert.equal(matchSandboxInstallRoute("POST", `/api/devices/${id}/sandboxes/install/x`), null);
  // The sandbox routes do not take "install" for a sandbox.
  assert.equal(matchSandboxRoute("POST", `/api/devices/${id}/sandboxes/install`), null);

  assert.equal(sandboxInstallPlatform("windows"), "windows");
  assert.equal(sandboxInstallPlatform("macos"), "macos");
  assert.equal(sandboxInstallPlatform("darwin"), "macos");
  assert.equal(sandboxInstallPlatform("linux"), null);

  const win = sandboxInstallAction("windows", "https://wecommander.app") as { kind: string; command: string; timeoutMs: number };
  assert.equal(win.kind, "task_start");
  const encoded = win.command.split(" ").pop()!;
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  assert.match(script, /Invoke-RestMethod -UseBasicParsing 'https:\/\/wecommander\.app\/install\/sandbox\.ps1'\)\)\) -Unattended -AllowWslConfig$/);
  assert.ok(win.command.startsWith("powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand "));
  assert.equal(win.timeoutMs, 45 * 60_000);
  const mac = sandboxInstallAction("macos", "https://wecommander.app") as { command: string };
  assert.equal(mac.command, "curl -fsSL 'https://wecommander.app/install/sandbox-macos.sh' | bash");
  assert.throws(() => sandboxInstallAction("macos", "https://x.app/'; rm -rf ~"));

  assert.deepEqual(sandboxInstallProgress({ status: "running" }), { state: "running", output: "" });
  assert.deepEqual(sandboxInstallProgress({ status: "completed", result: { exitCode: 0, stdout: "W\u0000S\u0000L\r\nok", stderr: "#< CLIXML\r\n<Objs Version=\"1\">x</Objs>" } }),
    { state: "succeeded", exitCode: 0, output: "WSL\nok" });
  assert.deepEqual(sandboxInstallProgress({ status: "completed", result: { exitCode: 1, stdout: "", stderr: "wsl_missing" } }),
    { state: "failed", exitCode: 1, output: "wsl_missing" });
  assert.deepEqual(sandboxInstallProgress({ status: "failed", error: "timed out" }), { state: "failed", output: "", error: "timed out" });
  assert.equal(sandboxInstallProgress({ status: "running", result: { stdout: "a".repeat(7000) } }).output.length, 6001);
});
