import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ||= "x".repeat(32);
process.env.APPROVAL_SIGNING_SECRET ||= "y".repeat(32);
const ec = await import("./endpoint-checks.js");
const probe = await import("./endpoint-probe.js");
const { ruleOverrideSchema } = await import("./alerts.js");
const { centerMayAccess } = await import("./center-link.js");
const { agentActionSchema, actionRisk } = await import("./protocol.js");
import type { Principal, Role } from "./auth.js";
import type { CheckInput, CheckRow } from "./endpoint-checks.js";
import type { ProbeResult } from "./endpoint-probe.js";

const ORG = "00000000-0000-4000-8000-00000000000a";
const DEVICE = "44444444-4444-4444-8444-444444444444";
const CHECK = "99999999-9999-4999-8999-999999999999";
const NOW = Date.parse("2026-12-12T12:00:00Z");

// --- validation -------------------------------------------------------------------------

test("a check is validated field by field, with defaults and normalized targets", () => {
  const ok = ec.validateCheck({ name: " API ", kind: "http", target: "https://api.example.com/health" });
  assert.ok(ok.ok);
  assert.deepEqual(ok.value, {
    name: "API", kind: "http", target: "https://api.example.com/health", via: { kind: "gateway" }, intervalSeconds: 300, timeoutMs: 10000,
    enabled: true, tlsWarnDays: 14, http: { method: "GET", expectStatus: "2xx", followRedirects: true },
  });
  const tls = ec.validateCheck({ name: "TLS", kind: "tls", target: "example.com", via: { kind: "device", id: DEVICE.toUpperCase() } });
  assert.ok(tls.ok && tls.value.target === "example.com:443" && tls.value.via.kind === "device" && tls.value.via.id === DEVICE);
  assert.equal(tls.ok && tls.value.http, undefined);
  const v6 = ec.validateCheck({ name: "DB", kind: "tcp", target: "[2001:db8::1]:5432" });
  assert.ok(v6.ok && v6.value.target === "[2001:db8::1]:5432");
  const code = ec.validateCheck({ name: "x", kind: "http", target: "http://a.example/", http: { method: "GET", expectStatus: "204", contains: "ok", followRedirects: false } });
  assert.ok(code.ok && code.value.http?.expectStatus === 204 && code.value.http.contains === "ok");

  const field = (body: unknown) => { const r = ec.validateCheck(body); return r.ok ? null : r.field; };
  assert.equal(field(null), "body");
  assert.equal(field({ kind: "http", target: "https://a.example" }), "name");
  assert.equal(field({ name: "x‮", kind: "http", target: "https://a.example" }), "name");
  assert.equal(field({ name: "x", kind: "icmp", target: "a" }), "kind");
  assert.equal(field({ name: "x", kind: "http", target: "ftp://a.example" }), "target");
  assert.equal(field({ name: "x", kind: "http", target: "https://user:pw@a.example" }), "target");
  assert.equal(field({ name: "x", kind: "tcp", target: "a.example" }), "target");
  assert.equal(field({ name: "x", kind: "tcp", target: "a.example:70000" }), "target");
  assert.equal(field({ name: "x", kind: "tls", target: "a b:443" }), "target");
  assert.equal(field({ name: "x", kind: "tcp", target: "a.example:22", via: { kind: "device", id: "nope" } }), "via");
  assert.equal(field({ name: "x", kind: "tcp", target: "a.example:22", intervalSeconds: 120 }), "intervalSeconds");
  assert.equal(field({ name: "x", kind: "tcp", target: "a.example:22", timeoutMs: 500 }), "timeoutMs");
  assert.equal(field({ name: "x", kind: "tcp", target: "a.example:22", tlsWarnDays: 91 }), "tlsWarnDays");
  assert.equal(field({ name: "x", kind: "tcp", target: "a.example:22", enabled: "yes" }), "enabled");
  assert.equal(field({ name: "x", kind: "http", target: "https://a.example", http: { method: "POST" } }), "http.method");
  assert.equal(field({ name: "x", kind: "http", target: "https://a.example", http: { expectStatus: "5xx" } }), "http.expectStatus");
  assert.equal(field({ name: "x", kind: "http", target: "https://a.example", http: { contains: "x".repeat(201) } }), "http.contains");
  assert.equal(field({ name: "x", kind: "http", target: "https://a.example", http: { method: "HEAD", contains: "ok" } }), "http.contains");
  assert.equal(field({ name: "x", kind: "http", target: "https://a.example", http: { followRedirects: "no" } }), "http.followRedirects");
});

test("PATCH: absent fields keep the stored ones, http fields merge, null clears contains", () => {
  const base = ec.validateCheck({ name: "Site", kind: "http", target: "https://a.example", http: { contains: "Welcome", expectStatus: 200 } });
  assert.ok(base.ok);
  const paused = ec.validateCheck({ enabled: false, http: { contains: null } }, base.value);
  assert.ok(paused.ok);
  assert.deepEqual(paused.value.http, { method: "GET", expectStatus: 200, followRedirects: true });
  assert.equal(paused.value.enabled, false);
  assert.equal(paused.value.name, "Site");
  const tcp = ec.validateCheck({ kind: "tcp", target: "a.example:443" }, base.value);
  assert.ok(tcp.ok && tcp.value.http === undefined);
});

test("the gateway path accepts public targets only (literals, localhost and names that resolve inside)", async () => {
  const resolve = async (host: string) => host === "inside.example" ? [{ address: "10.0.0.5" }] : host === "mixed.example"
    ? [{ address: "93.184.216.34" }, { address: "127.0.0.1" }] : host === "down.example" ? Promise.reject(new Error("ENOTFOUND")) : [{ address: "93.184.216.34" }];
  assert.equal(await ec.targetIsPublic("http", "http://127.0.0.1:8080/", resolve), false);
  assert.equal(await ec.targetIsPublic("http", "http://[::1]/", resolve), false);
  assert.equal(await ec.targetIsPublic("http", "http://169.254.169.254/latest/meta-data", resolve), false);
  assert.equal(await ec.targetIsPublic("tcp", "localhost:22", resolve), false);
  assert.equal(await ec.targetIsPublic("tls", "db.localhost:443", resolve), false);
  assert.equal(await ec.targetIsPublic("tcp", "inside.example:5432", resolve), false);
  assert.equal(await ec.targetIsPublic("tls", "mixed.example:443", resolve), false);
  assert.equal(await ec.targetIsPublic("tls", "www.example.com:443", resolve), true);
  assert.equal(await ec.targetIsPublic("tcp", "8.8.8.8:53", resolve), true);
  // Not resolvable now: allowed, it is checked again at connect time.
  assert.equal(await ec.targetIsPublic("tcp", "down.example:22", resolve), true);
});

test("an agent's reply is cleaned before it is stored", () => {
  assert.deepEqual(ec.cleanResult(null), { ok: false, latencyMs: null, error: "agent_error" });
  assert.deepEqual(ec.cleanResult({ ok: true, latencyMs: 12.6, status: 200, tlsExpiresAt: "2027-01-01T00:00:00Z", tlsIssuer: "CN=CA‮", extra: "x" }),
    { ok: true, latencyMs: 13, status: 200, tlsExpiresAt: "2027-01-01T00:00:00.000Z", tlsIssuer: "CN=CA" });
  assert.deepEqual(ec.cleanResult({ ok: false, latencyMs: -1, status: 42, error: "x".repeat(500), tlsExpiresAt: "soon" }),
    { ok: false, latencyMs: null, error: "x".repeat(200) });
  assert.deepEqual(ec.cleanResult({ ok: false }), { ok: false, latencyMs: null, error: "check_failed" });
});

// --- alerts ------------------------------------------------------------------------------

const rules = ec.endpointRules();
const fail: ProbeResult = { ok: false, latencyMs: null, error: "timeout" };
const fast: ProbeResult = { ok: true, latencyMs: 120, status: 200 };
const slow: ProbeResult = { ok: true, latencyMs: 4200, status: 200 };
const check = { name: "API", kind: "http" as const, target: "https://api.example", enabled: true, tlsWarnDays: 14 };
const kinds = (ts: Array<{ kind: string; rule: string }>) => ts.map((t) => `${t.kind}:${t.rule}`);

test("endpoint_down opens after 2 failures in a row and resolves on the first success", () => {
  const none = new Map();
  assert.deepEqual(ec.evaluateEndpoint(check, [fail], rules, none, NOW), []);
  const opened = ec.evaluateEndpoint(check, [fail, fail], rules, none, NOW);
  assert.deepEqual(opened, [{ kind: "open", rule: "endpoint_down", severity: "critical", value: null, message: "Uç nokta erişilemiyor: API" }]);
  const open = new Map([["endpoint_down", "critical"]] as const);
  assert.deepEqual(ec.evaluateEndpoint(check, [fail, fail, fail], rules, new Map(open), NOW), []);
  assert.deepEqual(kinds(ec.evaluateEndpoint(check, [fast, fail, fail], rules, new Map(open), NOW)), ["resolve:endpoint_down"]);
  // Workspace setting: 3 failures, or off.
  const three = ec.endpointRules({ endpoint_down: { samples: 3 } });
  assert.deepEqual(ec.evaluateEndpoint(check, [fail, fail], three, none, NOW), []);
  const off = ec.endpointRules({ endpoint_down: { enabled: false } });
  assert.deepEqual(kinds(ec.evaluateEndpoint(check, [fail, fail], off, new Map(open), NOW)), ["resolve:endpoint_down"]);
});

test("endpoint_slow opens after 3 slow answers and resolves at or below the threshold", () => {
  assert.deepEqual(ec.evaluateEndpoint(check, [slow, slow, fast], rules, new Map(), NOW), []);
  assert.deepEqual(ec.evaluateEndpoint(check, [slow, slow, slow], rules, new Map(), NOW),
    [{ kind: "open", rule: "endpoint_slow", severity: "warning", value: 4200, message: "Uç nokta yavaş: API (4200 ms)" }]);
  const open = new Map([["endpoint_slow", "warning"]] as const);
  // A failure says nothing about speed: the slow alert stays.
  assert.deepEqual(ec.evaluateEndpoint(check, [fail, slow, slow], rules, new Map(open), NOW), []);
  assert.deepEqual(kinds(ec.evaluateEndpoint(check, [fast, slow, slow], rules, new Map(open), NOW)), ["resolve:endpoint_slow"]);
  const lenient = ec.endpointRules({ endpoint_slow: { threshold: 5000 } });
  assert.deepEqual(ec.evaluateEndpoint(check, [slow, slow, slow], lenient, new Map(), NOW), []);
});

test("tls_expiry: warning within tlsWarnDays, critical within 3 days or expired, resolves when renewed", () => {
  const inDays = (d: number): ProbeResult => ({ ...fast, tlsExpiresAt: new Date(NOW + d * 86_400_000 - 60_000).toISOString() });
  assert.deepEqual(ec.evaluateEndpoint(check, [inDays(30)], rules, new Map(), NOW), []);
  assert.deepEqual(ec.evaluateEndpoint(check, [inDays(10)], rules, new Map(), NOW),
    [{ kind: "open", rule: "tls_expiry", severity: "warning", value: 10, message: "TLS sertifikası 10 gün içinde bitiyor: API" }]);
  const warning = new Map([["tls_expiry", "warning"]] as const);
  assert.deepEqual(ec.evaluateEndpoint(check, [inDays(2)], rules, new Map(warning), NOW),
    [{ kind: "update", rule: "tls_expiry", severity: "critical", value: 2, message: "TLS sertifikası 2 gün içinde bitiyor: API" }]);
  const expired = ec.evaluateEndpoint({ ...check, kind: "tls", target: "api.example:443" }, [{ ...fail, error: "tls_expired", tlsExpiresAt: new Date(NOW - 86_400_000).toISOString() }], rules, new Map(), NOW);
  assert.deepEqual(expired.find((t) => t.rule === "tls_expiry"),
    { kind: "open", rule: "tls_expiry", severity: "critical", value: -1, message: "TLS sertifikasının süresi doldu: API" });
  assert.deepEqual(kinds(ec.evaluateEndpoint(check, [inDays(90)], rules, new Map(warning), NOW)), ["resolve:tls_expiry"]);
  // No certificate in the newest result (it could not connect): unchanged.
  assert.deepEqual(ec.evaluateEndpoint(check, [fast], rules, new Map(warning), NOW), []);
  // Plain http and tcp checks have no certificate rule.
  assert.deepEqual(kinds(ec.evaluateEndpoint({ ...check, target: "http://api.example" }, [inDays(1)], rules, new Map(warning), NOW)), ["resolve:tls_expiry"]);
  assert.deepEqual(ec.evaluateEndpoint({ ...check, tlsWarnDays: 7 }, [inDays(10)], rules, new Map(), NOW), []);
});

test("a paused or deleted check resolves all of its alerts", () => {
  const open = new Map([["endpoint_down", "critical"], ["tls_expiry", "warning"]] as const);
  assert.deepEqual(kinds(ec.evaluateEndpoint({ ...check, enabled: false }, [fail, fail], rules, new Map(open), NOW)),
    ["resolve:endpoint_down", "resolve:tls_expiry"]);
});

test("endpoint rules are workspace settings: no device or server override", () => {
  assert.ok(ruleOverrideSchema.safeParse({ rule: "endpoint_slow", threshold: 1500, samples: 2 }).success);
  assert.ok(!ruleOverrideSchema.safeParse({ rule: "endpoint_down", deviceId: DEVICE, enabled: false }).success);
  assert.ok(!ruleOverrideSchema.safeParse({ rule: "endpoint_slow", threshold: 50 }).success);
  assert.ok(!ruleOverrideSchema.safeParse({ rule: "endpoint_slow", clearBelow: 1000 }).success);
});

// --- scheduling and running -----------------------------------------------------------------

test("each check runs once per interval slot, offset by its own phase", () => {
  const interval = 300;
  const phase = ec.phaseMs(CHECK, interval * 1000);
  assert.ok(phase >= 0 && phase < 300_000);
  assert.notEqual(ec.phaseMs("11111111-1111-4111-8111-111111111111", 300_000), phase);
  assert.equal(ec.isDue(CHECK, interval, null, NOW), true);
  const slotStart = Math.floor((NOW - phase) / 300_000) * 300_000 + phase;
  assert.equal(ec.isDue(CHECK, interval, slotStart + 1000, slotStart + 200_000), false);
  assert.equal(ec.isDue(CHECK, interval, slotStart + 1000, slotStart + 300_000), true);
  // Never twice within half an interval (or 30 s), even across a slot boundary.
  assert.equal(ec.isDue(CHECK, interval, slotStart + 299_000, slotStart + 300_500), false);
});

const row = (over: Partial<CheckRow> = {}): CheckRow => ({
  id: CHECK, organization_id: ORG, name: "API", kind: "http", target: "https://api.example/health", via_device_id: null,
  interval_seconds: 60, timeout_ms: 5000, enabled: true, http: { method: "GET", expectStatus: "2xx", followRedirects: true }, tls_warn_days: 14,
  created_at: "2026-12-12T10:00:00Z", updated_at: "2026-12-12T10:00:00Z", ...over,
});

test("the device path: offline, older agents and the agent's own answer", async () => {
  const actions: unknown[] = [];
  const env = (capabilities: unknown, online = true, reply: unknown = { ok: true, latencyMs: 8 }) => ({
    gateway: async () => ({ ok: true, latencyMs: 1 }),
    device: async (_org: string, id: string) => (id === DEVICE ? { capabilities } : null),
    isOnline: async () => online,
    agentRequest: async (_id: string, action: unknown) => { actions.push(action); return reply; },
  });
  const spec = ec.specOf(ec.inputFromRow(row()));
  const via = { kind: "device" as const, id: DEVICE };
  assert.deepEqual(await ec.runProbe(env(["fs"]), ORG, spec, { kind: "device", id: "55555555-5555-4555-8555-555555555555" }),
    { ok: false, latencyMs: null, error: "device_not_found" });
  assert.deepEqual(await ec.runProbe(env(["endpoint-check"], false), ORG, spec, via), { ok: false, latencyMs: null, error: "device_offline" });
  assert.deepEqual(await ec.runProbe(env(["fs", "machine-power"]), ORG, spec, via), { ok: false, latencyMs: null, error: "agent_update_required" });
  assert.deepEqual(await ec.runProbe(env(["endpoint-check"]), ORG, spec, via), { ok: true, latencyMs: 8 });
  assert.deepEqual(actions, [{ kind: "endpoint_check", checkKind: "http", target: "https://api.example/health", timeoutMs: 5000,
    http: { method: "GET", expectStatus: "2xx", followRedirects: true } }]);
  assert.ok(agentActionSchema.safeParse(actions[0]).success);
  assert.equal(actionRisk("endpoint_check"), "low");
  assert.ok(!agentActionSchema.safeParse({ kind: "endpoint_check", checkKind: "icmp", target: "x", timeoutMs: 1000 }).success);
  assert.deepEqual(await ec.runProbe(env(["endpoint-check"]), ORG, spec, { kind: "gateway" }), { ok: true, latencyMs: 1 });
});

/** An in-memory store for the scheduler and the alert path. */
function memoryStore(rows: CheckRow[]) {
  const results = new Map<string, Array<ProbeResult & { at: string }>>();
  const events: Array<{ id: string; check: string; rule: string; severity: string; state: string }> = [];
  let n = 0;
  const store: import("./endpoint-checks.js").EndpointStore = {
    async scheduled() {
      return rows.filter((r) => r.enabled).map((r) => ({ ...r, last_at: results.get(r.id)?.[0]?.at ?? null }));
    },
    async insertResult(c, r) {
      const at = new Date(NOW + n++ * 1000).toISOString();
      results.set(c.id, [{ ...r, at }, ...(results.get(c.id) ?? [])]);
      return { checkId: c.id, at, ...r };
    },
    async recent(id, k) { return (results.get(id) ?? []).slice(0, k); },
    async overrides() { return {}; },
    async openEvents(_org, id) {
      return new Map(events.filter((e) => e.check === id && e.state !== "resolved").map((e) => [e.rule as any, e.severity as any]));
    },
    async apply(c, t) {
      const base = { organizationId: c.organization_id, deviceId: null, sshTargetId: null, name: c.name, rule: t.rule, subject: c.id };
      if (t.kind === "open") {
        const e = { id: `e${events.length}`, check: c.id, rule: t.rule, severity: t.severity, state: "open" };
        events.push(e);
        return { ...base, id: e.id, severity: t.severity, state: "open" as const, message: t.message, value: t.value };
      }
      const e = events.find((x) => x.check === c.id && x.rule === t.rule && x.state !== "resolved");
      if (!e) return null;
      if (t.kind === "update") { e.severity = t.severity; return { ...base, id: e.id, severity: t.severity, state: "open" as const, message: t.message, value: t.value }; }
      e.state = "resolved";
      return { ...base, id: e.id, severity: e.severity as any, state: "resolved" as const, message: "", value: null };
    },
  };
  return { store, results, events };
}

test("a tick runs the due checks under the lock, at most 8 at once, and alerts follow the results", async () => {
  const checks = Array.from({ length: 12 }, (_, i) => row({ id: `9999999${i.toString(16)}-9999-4999-8999-999999999999`.slice(-36), name: `c${i}` }));
  checks.push(row({ id: "88888888-8888-4888-8888-888888888888", enabled: false }));
  const mem = memoryStore(checks);
  let active = 0, peak = 0, locked = 0, released = 0;
  const outcomes: ProbeResult[] = [fail];
  const notified: string[] = [];
  const scheduler = ec.startEndpointScheduler({
    store: mem.store,
    lock: async () => { locked++; return { release: async () => { released++; } } },
    run: async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 10)); active--; return outcomes[0]!; },
    notify: async (changes) => { for (const c of changes) notified.push(`${c.state}:${c.rule}:${c.name}`); },
    now: () => NOW,
    log: () => undefined,
  }, null);
  const first = await scheduler.tick();
  assert.deepEqual([first.skipped, first.checks, first.ran], [false, 12, 12]);
  assert.ok(peak <= 8 && peak >= 2, `peak ${peak}`);
  assert.deepEqual([locked, released], [1, 1]);
  assert.equal(notified.length, 0, "one failure opens nothing");
  // Within the same slot nothing is due again.
  assert.equal((await scheduler.tick()).ran, 0);
  // Run now (POST …/run): the second failure opens endpoint_down.
  const result = await scheduler.runCheck(checks[0]!);
  assert.equal(result.ok, false);
  assert.deepEqual(notified, ["open:endpoint_down:c0"]);
  outcomes[0] = fast;
  await scheduler.runCheck(checks[0]!);
  assert.deepEqual(notified, ["open:endpoint_down:c0", "resolved:endpoint_down:c0"]);
  // Another instance holds the lock: the tick is skipped.
  const skipped = ec.startEndpointScheduler({ store: mem.store, lock: async () => null, run: async () => fast, now: () => NOW, log: () => undefined }, null);
  assert.equal((await skipped.tick()).skipped, true);
});

// --- REST ------------------------------------------------------------------------------------------

function principal(role: Role): Principal {
  return { organizationId: ORG, actor: `user:${role}`, role, global: false, authKind: "session", userId: "77777777-7777-4777-8777-777777777777", email: `${role}@example.test` };
}

function fakeApi(count = 0) {
  const audits: string[] = [];
  const inserted: unknown[][] = [];
  const settled: string[] = [];
  const stored = row();
  const query = async (text: string, values: unknown[] = []) => {
    if (/insert into endpoint_checks/.test(text)) {
      inserted.push(values);
      return count < Number(values[11]) ? { rows: [{ id: CHECK }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (/from devices where id=\$1/.test(text)) return values[0] === DEVICE ? { rows: [{}], rowCount: 1 } : { rows: [], rowCount: 0 };
    if (/from endpoint_checks c\s+left join lateral/.test(text)) {
      return { rows: [{ ...stored, l_at: "2026-12-12T11:59:00Z", l_ok: false, l_latency_ms: null, l_status: null, l_error: "timeout",
        l_tls_expires_at: null, l_tls_issuer: null, l_tls_subject: null, day_total: 4, day_good: 3 }], rowCount: 1 };
    }
    if (/from alert_events/.test(text)) return { rows: [{ id: "e1", rule: "endpoint_down", severity: "critical", endpoint_check_id: CHECK }], rowCount: 1 };
    if (/from alert_mutes/.test(text)) return { rows: [{ id: "66666666-6666-4666-8666-666666666666", endpoint_check_id: CHECK, until: "2026-12-12T20:00:00Z" }], rowCount: 1 };
    if (/from endpoint_checks c where c\.id=\$1/.test(text)) return values[0] === CHECK ? { rows: [stored], rowCount: 1 } : { rows: [], rowCount: 0 };
    if (/update endpoint_checks set/.test(text)) return { rows: [{ ...stored, enabled: values[8] }], rowCount: 1 };
    if (/from endpoint_results/.test(text)) return { rows: [{ check_id: CHECK, at: "2026-12-12T11:59:00Z", ok: true, latency_ms: 50, status: 200, error: null, tls_expires_at: null, tls_issuer: null, tls_subject: null }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const ctx = {
    query,
    audit: async (_p: Principal, tool: string, _r: string, outcome: string, detail: string) => { audits.push(`${tool}:${outcome}:${detail}`); },
    publicTarget: async (_k: string, target: string) => !/127\.0\.0\.1|localhost/.test(target),
    runCheck: async () => ({ checkId: CHECK, at: "2026-12-12T12:00:00.000Z", ok: true, latencyMs: 42, status: 200 }),
    testCheck: async (_o: string, input: CheckInput) => ({ ok: true, latencyMs: 7, status: input.kind === "http" ? 200 : undefined } as ProbeResult),
    settle: async (r: CheckRow, o?: Partial<CheckInput>) => { settled.push(`${r.id}:${o?.enabled ?? r.enabled}`); },
    now: () => NOW,
  };
  return { ctx, audits, inserted, settled };
}

async function call(method: string, path: string, who: Principal, body?: unknown, api = fakeApi()) {
  const reply = await ec.handleEndpointChecks(method, new URL(`http://gw${path}`), who, async () => body, api.ctx);
  return { ...reply!, api };
}

test("REST: members read the list with last result, state, uptime and open alert; viewers change nothing", async () => {
  const list = await call("GET", "/api/endpoint-checks", principal("viewer"));
  assert.equal(list.status, 200);
  const [item] = (list.body as any).checks;
  assert.deepEqual(Object.keys(item).sort(), ["createdAt", "enabled", "http", "id", "intervalSeconds", "kind", "last", "muteId", "mutedUntil", "name", "openAlert",
    "state", "target", "timeoutMs", "tlsWarnDays", "updatedAt", "uptime24h", "via"]);
  assert.deepEqual(item.via, { kind: "gateway" });
  assert.deepEqual(item.last, { checkId: CHECK, at: "2026-12-12T11:59:00.000Z", ok: false, latencyMs: null, error: "timeout" });
  assert.equal(item.state, "down");
  assert.equal(item.uptime24h, 0.75);
  assert.deepEqual(item.openAlert, { id: "e1", rule: "endpoint_down", severity: "critical" });
  assert.equal(item.mutedUntil, "2026-12-12T20:00:00.000Z", "a muted check says until when");
  assert.equal(item.muteId, "66666666-6666-4666-8666-666666666666", "and which mute to remove");
  for (const [method, path] of [["POST", "/api/endpoint-checks"], ["PATCH", `/api/endpoint-checks/${CHECK}`], ["DELETE", `/api/endpoint-checks/${CHECK}`],
    ["POST", `/api/endpoint-checks/${CHECK}/run`], ["POST", "/api/endpoint-checks/test"]] as const) {
    const r = await call(method, path, principal("viewer"), { name: "x", kind: "tcp", target: "a.example:22" });
    assert.equal(r.status, 403, `${method} ${path}`);
    assert.deepEqual(r.body, { error: "forbidden", requiredRole: "admin" });
  }
  const results = await call("GET", `/api/endpoint-checks/${CHECK}/results?hours=168`, principal("viewer"));
  assert.deepEqual(results.body, { results: [{ checkId: CHECK, at: "2026-12-12T11:59:00.000Z", ok: true, latencyMs: 50, status: 200 }] });
  assert.equal((await call("GET", `/api/endpoint-checks/${CHECK}/results?hours=169`, principal("viewer"))).status, 400);
  assert.equal((await call("GET", "/api/endpoint-checks/11111111-1111-4111-8111-111111111111/results", principal("viewer"))).status, 404);
});

test("REST: admins create (validated, public targets from the gateway, at most 50), change, run, try and delete; all audited", async () => {
  const body = { name: "API", kind: "http", target: "https://api.example/health", via: { kind: "gateway" }, intervalSeconds: 60 };
  const created = await call("POST", "/api/endpoint-checks", principal("admin"), body);
  assert.equal(created.status, 200);
  assert.equal((created.body as any).check.id, CHECK);
  assert.match(created.api.audits[0]!, /^app\.endpoint_check_create:success:\{"check":"9999/);
  const bad = await call("POST", "/api/endpoint-checks", principal("admin"), { ...body, timeoutMs: 31_000 });
  assert.deepEqual([bad.status, (bad.body as any).error, (bad.body as any).field], [400, "invalid_check", "timeoutMs"]);
  const priv = await call("POST", "/api/endpoint-checks", principal("owner"), { ...body, target: "http://127.0.0.1:8080/" });
  assert.deepEqual([priv.status, (priv.body as any).error], [400, "target_not_public"]);
  // The same internal target from a device is fine; an unknown device is not.
  assert.equal((await call("POST", "/api/endpoint-checks", principal("owner"), { ...body, target: "http://127.0.0.1:8080/", via: { kind: "device", id: DEVICE } })).status, 200);
  const unknown = await call("POST", "/api/endpoint-checks", principal("owner"), { ...body, via: { kind: "device", id: CHECK } });
  assert.deepEqual([unknown.status, (unknown.body as any).field], [400, "via"]);
  const full = await call("POST", "/api/endpoint-checks", principal("admin"), body, fakeApi(50));
  assert.deepEqual([full.status, full.body], [409, { error: "limit_reached", limit: 50 }]);

  const patched = await call("PATCH", `/api/endpoint-checks/${CHECK}`, principal("admin"), { enabled: false });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.api.settled, [`${CHECK}:false`]);
  assert.match(patched.api.audits[0]!, /app\.endpoint_check_update:success:.*"changed":\["enabled"\]/);
  const movedPrivate = await call("PATCH", `/api/endpoint-checks/${CHECK}`, principal("admin"), { target: "https://localhost/" });
  assert.equal((movedPrivate.body as any).error, "target_not_public");

  const ran = await call("POST", `/api/endpoint-checks/${CHECK}/run`, principal("admin"));
  assert.deepEqual(ran.body, { result: { checkId: CHECK, at: "2026-12-12T12:00:00.000Z", ok: true, latencyMs: 42, status: 200 } });
  assert.match(ran.api.audits[0]!, /^app\.endpoint_check_run:success:/);
  const tried = await call("POST", "/api/endpoint-checks/test", principal("admin"), { kind: "tcp", target: "a.example:22" });
  assert.deepEqual(tried.body, { result: { at: "2026-12-12T12:00:00.000Z", ok: true, latencyMs: 7, status: undefined } });
  assert.equal((await call("POST", "/api/endpoint-checks/test", principal("admin"), { kind: "tcp", target: "localhost:22" })).status, 400);

  const deleted = await call("DELETE", `/api/endpoint-checks/${CHECK}`, principal("admin"));
  assert.deepEqual(deleted.body, { ok: true });
  assert.deepEqual(deleted.api.settled, [`${CHECK}:false`], "its alerts resolve first");
  assert.match(deleted.api.audits[0]!, /^app\.endpoint_check_delete:success:/);
  assert.equal((await call("DELETE", "/api/endpoint-checks/11111111-1111-4111-8111-111111111111", principal("admin"))).status, 404);
});

test("the apps reach the endpoint routes with their app token", () => {
  for (const [method, p] of [["GET", "/api/endpoint-checks"], ["POST", "/api/endpoint-checks"], ["POST", "/api/endpoint-checks/test"],
    ["GET", `/api/endpoint-checks/${CHECK}`], ["PATCH", `/api/endpoint-checks/${CHECK}`], ["DELETE", `/api/endpoint-checks/${CHECK}`],
    ["GET", `/api/endpoint-checks/${CHECK}/results`], ["POST", `/api/endpoint-checks/${CHECK}/run`]] as const) {
    assert.ok(centerMayAccess(method, p), `${method} ${p}`);
  }
  assert.ok(!centerMayAccess("PUT", `/api/endpoint-checks/${CHECK}`));
});

// --- the gateway probes (real sockets on this machine) ---------------------------------------------------

/** A lookup that answers 127.0.0.1 for every name: stands in for a public DNS answer in tests. */
const toLoopback: net.LookupFunction = ((_host: string, options: dns.LookupOptions, cb: any) =>
  options.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4)) as net.LookupFunction;

function listen(server: net.Server) {
  return new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
}

function selfSigned(days: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wc-endpoint-test-"));
  const key = path.join(dir, "key.pem"), cert = path.join(dir, "cert.pem");
  const r = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", String(days),
    "-subj", "/CN=public.test/O=WECOMMANDER Test", "-addext", "subjectAltName=DNS:public.test", "-keyout", key, "-out", cert], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const out = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

test("gateway probes refuse private targets: literals, localhost and names that resolve inside (also after a redirect)", async () => {
  const server = http.createServer((_q, s) => s.end("ok"));
  const port = await listen(server);
  try {
    for (const spec of [
      { kind: "http" as const, target: `http://127.0.0.1:${port}/`, timeoutMs: 2000, http: { method: "GET" as const, expectStatus: "2xx" as const, followRedirects: true } },
      { kind: "http" as const, target: `http://localhost:${port}/`, timeoutMs: 2000, http: { method: "GET" as const, expectStatus: "2xx" as const, followRedirects: true } },
      { kind: "tcp" as const, target: `127.0.0.1:${port}`, timeoutMs: 2000 },
      { kind: "tcp" as const, target: `localhost:${port}`, timeoutMs: 2000 },
      { kind: "tls" as const, target: `[::1]:${port}`, timeoutMs: 2000 },
      { kind: "tls" as const, target: `localhost:${port}`, timeoutMs: 2000 },
    ]) {
      const r = await probe.probeFromGateway(spec);
      assert.deepEqual([r.ok, r.error], [false, "target_not_public"], spec.target);
    }
  } finally {
    server.close();
  }
  // A public-looking name that redirects to an internal address.
  const redirect = http.createServer((_q, s) => { s.writeHead(302, { location: "http://10.1.2.3/admin" }); s.end(); });
  const rport = await listen(redirect);
  try {
    const r = await probe.probeHttp(`http://public.test:${rport}/`, { method: "GET", expectStatus: "2xx", followRedirects: true }, 2000, { lookup: toLoopback });
    assert.deepEqual([r.ok, r.status, r.error], [false, 302, "target_not_public"]);
    const notFollowed = await probe.probeHttp(`http://public.test:${rport}/`, { method: "GET", expectStatus: "2xx-3xx", followRedirects: false }, 2000, { lookup: toLoopback });
    assert.deepEqual([notFollowed.ok, notFollowed.status], [true, 302]);
  } finally {
    redirect.close();
  }
});

test("gateway probes succeed against a public target (injected resolver): HTTP status, contains, redirects, TCP and timeouts", async () => {
  const server = http.createServer((q, s) => {
    if (q.url === "/old") { s.writeHead(301, { location: "/health" }); s.end(); return; }
    if (q.url === "/missing") { s.writeHead(404); s.end("nope"); return; }
    if (q.url === "/slow") { setTimeout(() => s.end("late"), 1500); return; }
    s.writeHead(200, { "content-type": "text/plain" });
    s.end(q.method === "HEAD" ? undefined : "x".repeat(2 * 1024 * 1024) + "status: healthy");
  });
  const port = await listen(server);
  const deps = { lookup: toLoopback };
  const get = { method: "GET" as const, expectStatus: "2xx" as const, followRedirects: true };
  try {
    const ok = await probe.probeHttp(`http://public.test:${port}/old`, get, 3000, deps);
    assert.deepEqual([ok.ok, ok.status, ok.error], [true, 200, undefined]);
    assert.ok(typeof ok.latencyMs === "number" && ok.latencyMs >= 0);
    // Only the first 1 MiB is read: text past it does not match.
    const beyond = await probe.probeHttp(`http://public.test:${port}/`, { ...get, contains: "healthy" }, 3000, deps);
    assert.deepEqual([beyond.ok, beyond.error], [false, "content_mismatch"]);
    const found = await probe.probeHttp(`http://public.test:${port}/`, { ...get, contains: "xxxx" }, 3000, deps);
    assert.equal(found.ok, true);
    const head = await probe.probeHttp(`http://public.test:${port}/`, { ...get, method: "HEAD" }, 3000, deps);
    assert.deepEqual([head.ok, head.status], [true, 200]);
    const missing = await probe.probeHttp(`http://public.test:${port}/missing`, get, 3000, deps);
    assert.deepEqual([missing.ok, missing.status, missing.error], [false, 404, "unexpected_status"]);
    const exact = await probe.probeHttp(`http://public.test:${port}/missing`, { ...get, expectStatus: 404 }, 3000, deps);
    assert.equal(exact.ok, true);
    const late = await probe.probeHttp(`http://public.test:${port}/slow`, get, 1000, deps);
    assert.deepEqual([late.ok, late.error], [false, "timeout"]);
    const tcp = await probe.probeFromGateway({ kind: "tcp", target: `public.test:${port}`, timeoutMs: 2000 }, deps);
    assert.equal(tcp.ok, true);
  } finally {
    server.close();
  }
  const closed = net.createServer();
  const cport = await listen(closed);
  closed.close();
  const refused = await probe.probeFromGateway({ kind: "tcp", target: `public.test:${cport}`, timeoutMs: 2000 }, deps);
  assert.deepEqual([refused.ok, refused.error], [false, "connection_refused"]);
});

test("gateway TLS probes: a trusted certificate's expiry, issuer and subject; an untrusted one fails as tls_untrusted with its expiry", async (t) => {
  const pair = selfSigned(10);
  if (!pair) { t.skip("openssl not available"); return; }
  const server = https.createServer({ key: pair.key, cert: pair.cert }, (_q, s) => s.end("secure ok"));
  const port = await listen(server);
  try {
    const untrusted = await probe.probeFromGateway({ kind: "tls", target: `public.test:${port}`, timeoutMs: 3000 }, { lookup: toLoopback });
    assert.equal(untrusted.ok, false);
    assert.equal(untrusted.error, "tls_untrusted");
    const days = (Date.parse(untrusted.tlsExpiresAt!) - Date.now()) / 86_400_000;
    assert.ok(days > 9 && days <= 10.01, `expires in ${days} days`);
    assert.equal(untrusted.tlsSubject, "CN=public.test, O=WECOMMANDER Test");
    assert.equal(untrusted.tlsIssuer, "CN=public.test, O=WECOMMANDER Test");
    const trusted = await probe.probeFromGateway({ kind: "tls", target: `public.test:${port}`, timeoutMs: 3000 }, { lookup: toLoopback, ca: pair.cert });
    assert.deepEqual([trusted.ok, trusted.error, trusted.tlsExpiresAt], [true, undefined, untrusted.tlsExpiresAt]);
    // An https URL: the same certificate; untrusted means nothing was requested.
    const get = { method: "GET" as const, expectStatus: "2xx" as const, followRedirects: true, contains: "secure" };
    const page = await probe.probeHttp(`https://public.test:${port}/`, get, 3000, { lookup: toLoopback, ca: pair.cert });
    assert.deepEqual([page.ok, page.status, page.tlsExpiresAt], [true, 200, untrusted.tlsExpiresAt]);
    const refused = await probe.probeHttp(`https://public.test:${port}/`, get, 3000, { lookup: toLoopback });
    assert.deepEqual([refused.ok, refused.error, refused.tlsExpiresAt], [false, "tls_untrusted", untrusted.tlsExpiresAt]);
    // The certificate is for public.test only.
    const wrongName = await probe.probeFromGateway({ kind: "tls", target: `other.test:${port}`, timeoutMs: 3000 }, { lookup: toLoopback, ca: pair.cert });
    assert.deepEqual([wrongName.ok, wrongName.error], [false, "tls_name_mismatch"]);
  } finally {
    server.close();
  }
});

test("targets parse as host:port, [v6]:port or a bare host with the default port", () => {
  assert.deepEqual(probe.parseHostPort("db.internal:5432"), { host: "db.internal", port: 5432 });
  assert.deepEqual(probe.parseHostPort("[fe80::1]:22"), { host: "fe80::1", port: 22 });
  assert.deepEqual(probe.parseHostPort("example.com", 443), { host: "example.com", port: 443 });
  assert.equal(probe.parseHostPort("example.com"), null);
  assert.equal(probe.parseHostPort("exa mple.com:1"), null);
  assert.equal(probe.parseHostPort("-bad.example:1"), null);
  assert.equal(probe.parseHostPort("a.example:0"), null);
  assert.equal(probe.statusMatches(302, "2xx-3xx"), true);
  assert.equal(probe.statusMatches(302, "2xx"), false);
});
