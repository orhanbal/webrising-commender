import test from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ??= "unit-test-control-key-0123456789-0123456789";
process.env.APPROVAL_SIGNING_SECRET ??= "unit-test-approval-secret-0123456789-01234";
const mp = await import("./machine-power.js");
const { sampleRound, newSamplerState } = await import("./alert-sampler.js");
const { roleAtLeast } = await import("./auth.js");
const { actionRisk, agentActionSchema } = await import("./protocol.js");
const { fullTrustSkipsApproval } = await import("./mcp.js");
const { normalize, SSH_CHANGE_TOOLS, SSH_TARGET_TOOLS } = await import("./ssh-connector.js");
const { localTools } = await import("./local-tools.js");
const { centerMayAccess } = await import("./center-link.js");
const { summarizeHealth, summarizeOverview } = await import("./fleet.js");
import type { PowerRow } from "./machine-power.js";
import type { AlertChange, SamplerDeps, OpenEventRow } from "./alert-sampler.js";
import type { Principal } from "./auth.js";

const DEV = "00000000-0000-4000-9000-000000000001";
const ORG = "00000000-0000-4000-8000-00000000000a";
const BOOT_A = "6f1d7c2a-4b0e-4c1e-9a55-0d3f5e8b9c11";
const BOOT_B = "11111111-2222-4333-8444-555555555555";
const T0 = Date.parse("2026-12-12T10:00:00Z");

function op(over: Partial<PowerRow> = {}): PowerRow {
  return {
    id: "op-1", organization_id: ORG, device_id: DEV, ssh_target_id: null, ssh_user_id: null, action: "restart",
    requested_by: "user:x", requested_at: new Date(T0), delay_seconds: 5, scheduled_at: new Date(T0 + 5_000),
    previous_boot_id: BOOT_A, previous_boot_time: new Date("2026-12-01T08:00:00Z"), state: "scheduled",
    went_down_at: null, back_at: null, boot_id: null, boot_time: null, error: null, target_name: "web-1",
    ...over,
  };
}

const principal = (role: Principal["role"]): Principal => ({ organizationId: ORG, actor: "user:x", role, global: false, authKind: "session", userId: "u" });

test("the typed name must equal the record's name exactly", () => {
  assert.equal(mp.confirmNameMatches("web-1", "web-1"), true);
  assert.equal(mp.confirmNameMatches("web-1", "  web-1 "), true);
  assert.equal(mp.confirmNameMatches(" Ofis PC ", "Ofis PC"), true);
  assert.equal(mp.confirmNameMatches("web-1", "WEB-1"), false);
  assert.equal(mp.confirmNameMatches("web-1", "web-"), false);
  assert.equal(mp.confirmNameMatches("", ""), false);
  assert.equal(mp.confirmNameMatches(null, "x"), false);
});

test("the request body: action, name and a delay of 0-300 s (default 5)", () => {
  assert.deepEqual(mp.powerBodySchema.parse({ action: "restart", confirmName: "web-1" }), { action: "restart", confirmName: "web-1", delaySeconds: 5 });
  assert.equal(mp.powerBodySchema.parse({ action: "shutdown", confirmName: "x", delaySeconds: 0 }).delaySeconds, 0);
  assert.equal(mp.powerBodySchema.parse({ action: "shutdown", confirmName: "x", delaySeconds: 300 }).delaySeconds, 300);
  for (const bad of [
    { action: "reboot", confirmName: "x" }, { action: "restart" }, { action: "restart", confirmName: "x", delaySeconds: 301 },
    { action: "restart", confirmName: "x", delaySeconds: -1 }, { action: "restart", confirmName: "x", delaySeconds: 2.5 },
    { action: "restart", confirmName: "x", extra: 1 },
  ]) assert.equal(mp.powerBodySchema.safeParse(bad).success, false, JSON.stringify(bad));
});

test("POST checks: name mismatch 422, bad body 400, read-only SSH 403, old agent 422, viewer is not admin", () => {
  const caps = ["fs", "machine-power"];
  const good = { action: "restart", confirmName: "web-1" };
  assert.deepEqual(mp.checkPowerRequest({ body: good, recordName: "web-1", agent: true, capabilities: caps }),
    { ok: true, body: { action: "restart", confirmName: "web-1", delaySeconds: 5 } });
  const mismatch = mp.checkPowerRequest({ body: { ...good, confirmName: "Web-1" }, recordName: "web-1", agent: true, capabilities: caps });
  assert.deepEqual([mismatch.ok, !mismatch.ok && mismatch.status, !mismatch.ok && mismatch.error], [false, 422, "confirm_name_mismatch"]);
  const bad = mp.checkPowerRequest({ body: { action: "x" }, recordName: "web-1", agent: true, capabilities: caps });
  assert.equal(!bad.ok && bad.status, 400);
  const readonly = mp.checkPowerRequest({ body: good, recordName: "web-1", agent: false, preset: "readonly" });
  assert.deepEqual([!readonly.ok && readonly.status, !readonly.ok && readonly.error], [403, "readonly_preset"]);
  assert.equal(mp.checkPowerRequest({ body: good, recordName: "web-1", agent: false, preset: "approval" }).ok, true);
  const old = mp.checkPowerRequest({ body: good, recordName: "web-1", agent: true, capabilities: ["fs"] });
  assert.equal(!old.ok && old.error, "agent_update_required");

  const post = mp.matchPowerRoute("POST", `/api/devices/${DEV}/power`)!;
  assert.deepEqual(post, { deviceId: DEV, targetId: null, posting: true });
  assert.equal(mp.powerRole(post), "admin");
  assert.equal(roleAtLeast(principal("viewer"), mp.powerRole(post)), false, "a viewer gets 403");
  assert.equal(roleAtLeast(principal("operator"), mp.powerRole(post)), false);
  assert.equal(roleAtLeast(principal("admin"), mp.powerRole(post)), true);
  const get = mp.matchPowerRoute("GET", "/api/ssh-targets/ssh-0123456789abcdef01234567/power")!;
  assert.deepEqual(get, { deviceId: null, targetId: "ssh-0123456789abcdef01234567", posting: false });
  assert.equal(roleAtLeast(principal("viewer"), mp.powerRole(get)), true);
  assert.equal(mp.matchPowerRoute("DELETE", `/api/devices/${DEV}/power`), null);
  assert.equal(mp.matchPowerRoute("POST", `/api/devices/${DEV}/powerx`), null);
  assert.equal(centerMayAccess("POST", `/api/devices/${DEV}/power`), true, "the apps' tokens reach it");
  assert.equal(centerMayAccess("GET", "/api/ssh-targets/ssh-0123456789abcdef01234567/power"), true);
});

test("the agent action carries the record's name, signed into the approval; high risk, never automatic", () => {
  const action = mp.powerAction({ action: "restart", confirmName: " web-1 ", delaySeconds: 5 }, "web-1");
  assert.deepEqual(action, { kind: "machine_power", action: "restart", confirmName: "web-1", deviceName: "web-1", delaySeconds: 5 });
  assert.equal(agentActionSchema.safeParse(action).success, true);
  assert.equal(agentActionSchema.safeParse({ ...action, delaySeconds: 301 }).success, false);
  assert.equal(actionRisk("machine_power"), "high");
  assert.equal(fullTrustSkipsApproval("machine_power", "full"), false, "full trust never replaces the approval");
  assert.equal(fullTrustSkipsApproval("service_action", "full"), true);
  assert.ok(!localTools().some((t) => t.name === "machine_power"), "not offered in local stdio mode");
});

test("SSH: machine_power is a change tool bound to its exact arguments", () => {
  assert.ok((SSH_TARGET_TOOLS as readonly string[]).includes("machine_power"));
  assert.ok(SSH_CHANGE_TOOLS.has("machine_power"));
  const n = normalize("machine_power", { action: "shutdown", confirm_name: " db-1 ", delay_seconds: 30 }, "ssh-x");
  assert.deepEqual(n, {
    args: { action: "shutdown", confirm_name: "db-1", delay_seconds: 30 },
    action: { kind: "machine_power", target: "ssh-x", action: "shutdown", confirmName: "db-1", delaySeconds: 30 },
  });
  assert.ok("error" in normalize("machine_power", { action: "shutdown", confirm_name: "" }, "ssh-x"));
  assert.ok("error" in normalize("machine_power", { action: "restart", confirm_name: "db", delay_seconds: 999 }, "ssh-x"));
});

test("boot identity: the id wins, else boot times more than a minute apart", () => {
  assert.deepEqual(mp.bootFrom({ bootId: ` ${BOOT_A} `, bootTime: "2026-12-01T08:00:00Z" }), { bootId: BOOT_A, bootTime: "2026-12-01T08:00:00.000Z" });
  assert.deepEqual(mp.bootFrom({ bootId: "", bootTime: 1_765_530_000 }), { bootId: null, bootTime: "2025-12-12T09:00:00.000Z" });
  assert.deepEqual(mp.bootFrom(null), { bootId: null, bootTime: null });
  assert.equal(mp.bootChanged({ bootId: BOOT_A, bootTime: null }, { bootId: BOOT_B, bootTime: null }), true);
  assert.equal(mp.bootChanged({ bootId: BOOT_A, bootTime: "2026-12-01T08:00:00Z" }, { bootId: BOOT_A, bootTime: "2026-12-12T10:01:00Z" }), false, "the id decides");
  assert.equal(mp.bootChanged({ bootId: null, bootTime: "2026-12-01T08:00:00Z" }, { bootId: null, bootTime: "2026-12-01T08:00:30Z" }), false);
  assert.equal(mp.bootChanged({ bootId: null, bootTime: "2026-12-01T08:00:00Z" }, { bootId: null, bootTime: "2026-12-12T10:01:00Z" }), true);
  assert.equal(mp.bootChanged({ bootId: null, bootTime: null }, { bootId: BOOT_B, bootTime: null }), null);
  // The İzleme numbers carry the boot too (agents and SSH servers).
  assert.deepEqual([summarizeHealth({ bootId: BOOT_A, bootTime: "2026-12-01T08:00:00Z" }).bootId, summarizeHealth({ bootTime: "2026-12-01T08:00:00Z" }).bootTime],
    [BOOT_A, "2026-12-01T08:00:00.000Z"]);
  const o = summarizeOverview({ bootId: BOOT_B, bootTime: 1_765_530_000 }, "2026-12-12T10:00:00Z");
  assert.deepEqual([o.bootId, o.bootTime], [BOOT_B, "2025-12-12T09:00:00.000Z"]);
});

test("state machine: a restart goes down and comes back with a new boot", () => {
  const down = mp.advancePower(op(), { reachable: false, bootId: null, bootTime: null }, T0 + 20_000);
  assert.deepEqual(down, { state: "went_down", wentDownAt: new Date(T0 + 20_000).toISOString() });
  // Still the same boot (the delay has not passed yet): nothing changes.
  assert.equal(mp.advancePower(op(), { reachable: true, bootId: BOOT_A, bootTime: null }, T0 + 2_000), null);
  // Cannot tell (the computer of an SSH server is off): nothing changes.
  assert.equal(mp.advancePower(op(), { reachable: null, bootId: null, bootTime: null }, T0 + 2_000), null);
  const back = mp.advancePower(op({ state: "went_down" }), { reachable: true, bootId: BOOT_B, bootTime: "2026-12-12T10:01:00Z" }, T0 + 90_000)!;
  assert.equal(back.state, "back");
  assert.equal(back.alert, undefined);
  assert.deepEqual(back.boot, { bootId: BOOT_B, bootTime: "2026-12-12T10:01:00Z" });
  // A reboot faster than the watcher: straight from scheduled to back.
  assert.equal(mp.advancePower(op(), { reachable: true, bootId: BOOT_B, bootTime: null }, T0 + 60_000)!.state, "back");
  // Reconnected with the same boot (a network blip): not back.
  assert.equal(mp.advancePower(op({ state: "went_down" }), { reachable: true, bootId: BOOT_A, bootTime: null }, T0 + 60_000), null);
});

test("state machine: a restart not back in 15 minutes times out (alert), and resolves when it returns", () => {
  const late = T0 + 5_000 + mp.RESTART_DEADLINE_MS + 1;
  assert.deepEqual(mp.advancePower(op({ state: "went_down" }), { reachable: false, bootId: null, bootTime: null }, late), { state: "timed_out", alert: "open" });
  assert.deepEqual(mp.advancePower(op(), { reachable: true, bootId: BOOT_A, bootTime: null }, late), { state: "timed_out", alert: "open" });
  assert.equal(mp.advancePower(op({ state: "went_down" }), { reachable: false, bootId: null, bootTime: null }, late - 2), null);
  const back = mp.advancePower(op({ state: "timed_out" }), { reachable: true, bootId: BOOT_B, bootTime: null }, late + 60_000)!;
  assert.deepEqual([back.state, back.alert], ["back", "resolve"]);
  // Not followed after a day.
  assert.equal(mp.advancePower(op({ state: "timed_out" }), { reachable: true, bootId: BOOT_B, bootTime: null }, T0 + mp.POWER_WATCH_MS + 1), null);
});

test("state machine: a shutdown is went_down without an alert; one that never goes down fails", () => {
  const shutdown = op({ action: "shutdown" });
  assert.equal(mp.advancePower(shutdown, { reachable: false, bootId: null, bootTime: null }, T0 + 20_000)!.state, "went_down");
  const late = T0 + 5_000 + mp.RESTART_DEADLINE_MS + 1;
  assert.equal(mp.advancePower({ ...shutdown, state: "went_down" }, { reachable: false, bootId: null, bootTime: null }, late), null, "no alert");
  assert.deepEqual(mp.advancePower(shutdown, { reachable: true, bootId: BOOT_A, bootTime: null }, late), { state: "failed", error: "did_not_go_down" });
  assert.equal(mp.advancePower({ ...shutdown, state: "went_down" }, { reachable: true, bootId: BOOT_B, bootTime: null }, late)!.state, "back", "powered on again");
});

test("cards show the operation while it matters", () => {
  assert.equal(mp.cardPower(undefined, T0), null);
  assert.equal(mp.cardPower(op(), T0 + 1000)!.state, "scheduled");
  assert.equal(mp.cardPower(op(), T0 + 1000)!.deadlineAt, new Date(T0 + 5_000 + mp.RESTART_DEADLINE_MS).toISOString());
  assert.equal(mp.cardPower(op({ action: "shutdown", state: "went_down" }), T0 + 1000)!.deadlineAt, null);
  const back = op({ state: "back", back_at: new Date(T0 + 60_000), boot_time: new Date(T0 + 30_000) });
  assert.equal(mp.cardPower(back, T0 + 120_000)!.bootTime, new Date(T0 + 30_000).toISOString());
  assert.equal(mp.cardPower(back, T0 + 60_000 + mp.POWER_BACK_VISIBLE_MS + 1), null);
  assert.equal(mp.cardPower(op({ state: "failed" }), T0 + 1000), null);
  assert.equal(mp.suppressesOffline(op({ state: "went_down" }), T0 + 60_000), true);
  assert.equal(mp.suppressesOffline(op({ state: "back" }), T0 + 60_000), false);
});

test("the watcher: went_down, then timed_out opens restart_failed (critical) and notifies; back resolves it", async () => {
  let now = T0 + 20_000;
  let row = op();
  let reachable: boolean | null = false;
  let bootId: string | null = null;
  const opened: AlertChange[] = [];
  const resolved: AlertChange[] = [];
  const notified: AlertChange[][] = [];
  const deps = {
    active: async () => (mp.powerWatched(row, now) ? [row] : []),
    observeDevice: async () => ({ reachable, bootId, bootTime: null }),
    observeSsh: async () => ({ reachable: null, bootId: null, bootTime: null }),
    update: async (o: PowerRow, step: import("./machine-power.js").PowerStep) => {
      if (o.state !== row.state) return false;
      row = { ...row, state: step.state, went_down_at: step.wentDownAt ?? row.went_down_at, back_at: step.backAt ?? row.back_at };
      return true;
    },
    alerts: {
      open: async (target: any, t: any) => { const c = { ...target, id: "a1", rule: t.rule, subject: "", severity: t.severity, state: "open", message: t.message, value: null } as AlertChange; opened.push(c); return c; },
      resolve: async (target: any, t: any) => { const c = { ...target, id: "a1", rule: t.rule, subject: "", severity: "critical", state: "resolved", message: "", value: null } as AlertChange; resolved.push(c); return c; },
    },
    notify: async (changes: AlertChange[]) => { notified.push(changes); },
    now: () => now,
  };
  assert.deepEqual(await mp.powerWatchRound(deps), { checked: 1, changed: 1 });
  assert.equal(row.state, "went_down");
  assert.equal(opened.length, 0);
  now = T0 + 5_000 + mp.RESTART_DEADLINE_MS + 1_000;
  await mp.powerWatchRound(deps);
  assert.equal(row.state, "timed_out");
  assert.equal(opened.length, 1);
  assert.deepEqual([opened[0]!.rule, opened[0]!.severity, opened[0]!.deviceId, opened[0]!.name], ["restart_failed", "critical", DEV, "web-1"]);
  assert.equal(notified.length, 1);
  reachable = true; bootId = BOOT_B; now += 60_000;
  await mp.powerWatchRound(deps);
  assert.equal(row.state, "back");
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0]!.rule, "restart_failed");
});

test("the offline alert stays quiet while a planned restart runs, and fires for an unplanned outage", async () => {
  const device = { id: DEV, organization_id: ORG, name: "web-1", platform: "linux", agent_version: "1", capabilities: [], root_capable: false, last_seen_at: null };
  const run = async (planned: boolean) => {
    let online = true;
    const opened: AlertChange[] = [];
    const open: OpenEventRow[] = [];
    const deps: SamplerDeps = {
      lock: async () => ({ release: async () => {} }),
      devices: async () => [device],
      sshTargets: async () => [],
      online: async (ids) => new Set(online ? ids : []),
      agentRequest: async () => ({ cpu: { usagePercent: 1 }, memory: { usedPercent: 1 }, disks: [] }),
      sshCall: async () => ({ ok: false, error: "x" }),
      poweredDown: async () => new Set(planned ? [DEV] : []),
      store: {
        lastOnline: async () => [], overrides: async () => [], openEvents: async () => open, insertSamples: async () => {},
        open: async (target, t) => { const c = { ...target, id: "e", rule: t.rule, subject: t.subject, severity: t.severity, state: "open", message: t.message, value: t.value } as AlertChange; opened.push(c); open.push({ organization_id: ORG, device_id: DEV, ssh_target_id: null, rule: t.rule, subject: "" }); return c; },
        resolve: async () => null,
        escalate: async () => null,
      },
      now: () => Date.now(), log: () => {},
    };
    const state = newSamplerState();
    await sampleRound(deps, state, { deep: false });
    online = false;
    for (let i = 0; i < 4; i++) await sampleRound(deps, state, { deep: false });
    return opened.filter((c) => c.rule === "offline").length;
  };
  assert.equal(await run(true), 0, "planned restart: no offline alert");
  assert.equal(await run(false), 1, "unplanned: offline opens");
});

test("the watcher's interval is at least 5 s (default 30)", () => {
  assert.equal(mp.powerWatchIntervalMs(undefined), 30_000);
  assert.equal(mp.powerWatchIntervalMs("1"), 5_000);
  assert.equal(mp.powerWatchIntervalMs("60"), 60_000);
});
