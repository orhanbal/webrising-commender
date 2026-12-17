import test from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ||= "x".repeat(32);
process.env.APPROVAL_SIGNING_SECRET ||= "y".repeat(32);
const { handleAlerts, centerMayUseAlerts } = await import("./alerts-api.js");
const { centerMayAccess } = await import("./center-link.js");
import type { Principal, Role } from "./auth.js";

const ORG_A = "00000000-0000-4000-8000-00000000000a";
const ORG_B = "00000000-0000-4000-8000-00000000000b";
const EVENT_A = "11111111-1111-4111-8111-111111111111";
const EVENT_B = "22222222-2222-4222-8222-222222222222";
const RESOLVED_A = "33333333-3333-4333-8333-333333333333";
const DEVICE_A = "44444444-4444-4444-8444-444444444444";
const CHECK_A = "88888888-8888-4888-8888-888888888888";
const CHECK_MUTE = "99999999-9999-4999-8999-999999999999";

type Event = { id: string; organization_id: string; device_id: string | null; ssh_target_id: string | null; state: string; rule: string; ai_requested_at?: string | null; ai_requested_by?: string | null };

/** An in-memory alert_events table that honours the workspace and id filters the routes send. */
function fakeDb() {
  const events: Event[] = [
    { id: EVENT_A, organization_id: ORG_A, device_id: DEVICE_A, ssh_target_id: null, state: "open", rule: "disk_full" },
    { id: RESOLVED_A, organization_id: ORG_A, device_id: DEVICE_A, ssh_target_id: null, state: "resolved", rule: "cpu_high" },
    { id: EVENT_B, organization_id: ORG_B, device_id: "55555555-5555-4555-8555-555555555555", ssh_target_id: null, state: "open", rule: "offline" },
  ];
  const queries: Array<{ text: string; values: unknown[] }> = [];
  const row = (e: Event) => ({ ai_requested_at: null, ai_requested_by: null, ...e, target_name: "dev", subject: "", severity: "critical", opened_at: "2026-12-12T10:00:00Z",
    acknowledged_at: null, acknowledged_by: null, resolved_at: null, value: 93, message: "disk %93 dolu (/)", updated_at: "2026-12-12T10:00:00Z" });
  const query = async (text: string, values: unknown[] = []) => {
    queries.push({ text, values });
    if (text.includes("select now()")) return { rows: [{ now: "2026-12-12T10:01:00Z" }], rowCount: 1 };
    if (/update alert_events e set state='acknowledged'/.test(text)) {
      const e = events.find((x) => x.id === values[0] && x.organization_id === values[1] && x.state === "open");
      if (!e) return { rows: [], rowCount: 0 };
      e.state = "acknowledged";
      return { rows: [{ id: e.id }], rowCount: 1 };
    }
    if (/update alert_events e set ai_requested_at=now\(\)/.test(text)) {
      const e = events.find((x) => x.id === values[0] && x.organization_id === values[1] && x.state !== "resolved");
      if (!e) return { rows: [], rowCount: 0 };
      e.ai_requested_at = "2026-12-12T10:02:00Z";
      e.ai_requested_by = String(values[2]);
      if (e.state === "open") e.state = "acknowledged";
      return { rows: [{ id: e.id }], rowCount: 1 };
    }
    if (/from alert_events e/.test(text)) {
      let rows = events.filter((e) => e.organization_id === values[0]);
      if (/and e\.id=\$3/.test(text)) rows = rows.filter((e) => e.id === values[2]);
      else if (values[2] !== "all") rows = rows.filter((e) => e.state !== "resolved");
      if (values[5] === true) rows = rows.filter((e) => e.ai_requested_at && e.state !== "resolved");
      return { rows: rows.map(row), rowCount: rows.length };
    }
    if (/from devices where id=\$1 and organization_id=\$2/.test(text)) {
      const ok = values[0] === DEVICE_A && values[1] === ORG_A;
      return { rows: ok ? [{}] : [], rowCount: ok ? 1 : 0 };
    }
    if (/returning push,email,min_severity/.test(text)) return { rows: [{ push: values[2] ?? true, email: values[3] ?? false, min_severity: values[4] ?? "warning" }], rowCount: 1 };
    if (/from endpoint_checks where id=\$1 and organization_id=\$2/.test(text)) {
      const ok = values[0] === CHECK_A && values[1] === ORG_A;
      return { rows: ok ? [{}] : [], rowCount: ok ? 1 : 0 };
    }
    if (/select id,name from endpoint_checks where organization_id=\$1/.test(text)) {
      return values[0] === ORG_A ? { rows: [{ id: CHECK_A, name: "API sağlık" }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (/from alert_mutes where organization_id=\$1 and until>now\(\)/.test(text)) {
      return values[0] === ORG_A ? { rows: [{ id: CHECK_MUTE, device_id: null, ssh_target_id: null, endpoint_check_id: CHECK_A,
        until: "2026-12-12T18:00:00Z", created_by: "admin@example.test" }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (/from alert_mutes where id=\$1 and organization_id=\$2/.test(text)) {
      const ok = values[0] === CHECK_MUTE && values[1] === ORG_A;
      return { rows: ok ? [{ device_id: null, ssh_target_id: null, endpoint_check_id: CHECK_A }] : [], rowCount: ok ? 1 : 0 };
    }
    if (/insert into alert_mutes/.test(text)) return { rows: [{ id: "66666666-6666-4666-8666-666666666666", until: "2026-12-12T11:00:00Z" }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  return { query, queries, events };
}

function principal(role: Role, org = ORG_A, over: Partial<Principal> = {}): Principal {
  return { organizationId: org, actor: `user:${role}`, role, global: false, authKind: "session", userId: "77777777-7777-4777-8777-777777777777", email: `${role}@example.test`, ...over };
}

async function call(method: string, path: string, who: Principal, body: unknown = undefined, db = fakeDb()) {
  const audits: string[] = [];
  const details: string[] = [];
  const reply = await handleAlerts(method, new URL("http://x" + path), who, async () => body, {
    query: db.query,
    userId: async (p) => p.userId ?? null,
    audit: async (_p, _d, tool, _r, outcome, detail) => { audits.push(`${tool}:${outcome}`); details.push(detail); },
    sampleNow: async (options) => ({ ran: true, ...options }),
  });
  return { status: reply?.status, body: reply?.body as any, audits, details, db };
}

test("viewers read alerts of their own workspace only", async () => {
  const list = await call("GET", "/api/alerts", principal("viewer"));
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.items.map((i: any) => i.id), [EVENT_A]);
  assert.equal(list.body.observedAt, "2026-12-12T10:01:00.000Z");
  assert.deepEqual(Object.keys(list.body.items[0]).sort(), ["acknowledgedAt", "acknowledgedBy", "aiRequestedAt", "aiRequestedBy", "deviceId", "endpointCheckId", "id", "message",
    "openedAt", "resolvedAt", "rule", "severity", "sshTargetId", "state", "subject", "targetName", "updatedAt", "value"]);
  const all = await call("GET", "/api/alerts?state=all&limit=10&since=2026-12-12T09:00:00Z", principal("viewer"));
  assert.deepEqual(all.body.items.map((i: any) => i.id).sort(), [EVENT_A, RESOLVED_A]);
  const q = all.db.queries.find((x) => /from alert_events e/.test(x.text))!;
  assert.deepEqual(q.values, [ORG_A, "77777777-7777-4777-8777-777777777777", "all", "2026-12-12T09:00:00Z", 10, null]);
  assert.equal((await call("GET", "/api/alerts?state=bogus", principal("viewer"))).status, 400);
  assert.equal((await call("GET", "/api/alerts?limit=501", principal("viewer"))).status, 400);
  assert.equal((await call("GET", `/api/alerts/${EVENT_A}`, principal("viewer"))).status, 200);
});

test("another workspace cannot read or acknowledge an alert", async () => {
  const other = principal("owner", ORG_B);
  assert.equal((await call("GET", `/api/alerts/${EVENT_A}`, other)).status, 404);
  const ack = await call("POST", `/api/alerts/${EVENT_A}/acknowledge`, other);
  assert.equal(ack.status, 404);
  assert.equal(ack.db.events.find((e) => e.id === EVENT_A)!.state, "open");
  assert.deepEqual(ack.audits, []);
});

test("a viewer may acknowledge (audited, idempotent); a resolved alert answers 409", async () => {
  const db = fakeDb();
  const first = await call("POST", `/api/alerts/${EVENT_A}/acknowledge`, principal("viewer"), undefined, db);
  assert.equal(first.status, 200);
  assert.equal(first.body.state, "acknowledged");
  assert.deepEqual(first.audits, ["alerts.acknowledge:success"]);
  const again = await call("POST", `/api/alerts/${EVENT_A}/acknowledge`, principal("viewer"), undefined, db);
  assert.equal(again.status, 200);
  assert.deepEqual(again.audits, [], "nothing changed, nothing audited");
  const resolved = await call("POST", `/api/alerts/${RESOLVED_A}/acknowledge`, principal("viewer"), undefined, db);
  assert.equal(resolved.status, 409);
  assert.equal(resolved.body.error, "already_resolved");
});

test("handing an alert to the AI marks and acknowledges it (audited); ai_requested lists only those", async () => {
  const db = fakeDb();
  assert.equal((await call("GET", "/api/alerts?ai_requested=true", principal("viewer"), undefined, db)).body.items.length, 0);
  const handed = await call("POST", `/api/alerts/${EVENT_A}/ai-request`, principal("viewer"), undefined, db);
  assert.equal(handed.status, 200);
  assert.equal(handed.body.state, "acknowledged");
  assert.equal(handed.body.aiRequestedAt, "2026-12-12T10:02:00.000Z");
  assert.equal(handed.body.aiRequestedBy, "viewer@example.test");
  assert.deepEqual(handed.audits, ["alerts.ai_request:success"]);
  const listed = await call("GET", "/api/alerts?ai_requested=true", principal("viewer"), undefined, db);
  assert.deepEqual(listed.body.items.map((i: any) => i.id), [EVENT_A]);
  assert.equal((await call("GET", "/api/alerts?ai_requested=maybe", principal("viewer"))).status, 400);
  assert.equal((await call("POST", `/api/alerts/${RESOLVED_A}/ai-request`, principal("viewer"))).status, 409);
  assert.equal((await call("POST", `/api/alerts/${EVENT_A}/ai-request`, principal("owner", ORG_B))).status, 404);
  assert.ok(centerMayUseAlerts("POST", `/api/alerts/${EVENT_A}/ai-request`));
});

test("rules and mutes need admin; preferences are the caller's own; the sample round is control-only", async () => {
  for (const role of ["viewer", "operator"] as const) {
    assert.equal((await call("PUT", "/api/alert-settings/rules", principal(role), { rule: "disk_full", threshold: 80 })).status, 403);
    assert.equal((await call("POST", "/api/alert-settings/mutes", principal(role), { minutes: 60 })).status, 403);
    assert.equal((await call("DELETE", "/api/alert-settings/mutes/66666666-6666-4666-8666-666666666666", principal(role))).status, 403);
  }
  const rule = await call("PUT", "/api/alert-settings/rules", principal("admin"), { deviceId: DEVICE_A, rule: "disk_full", threshold: 1, samples: 1 });
  assert.equal(rule.status, 200);
  assert.deepEqual(rule.body.rule, { rule: "disk_full", severity: "critical", kind: "percent", enabled: true, threshold: 90, clearBelow: 85, samples: 2, source: "default" },
    "the fake stores nothing, so the default comes back; the shape is what matters");
  assert.deepEqual(rule.audits, ["alerts.rule:success"]);
  const insert = rule.db.queries.find((q) => /insert into alert_rule_overrides/.test(q.text))!;
  assert.deepEqual(insert.values.slice(0, 8), [ORG_A, DEVICE_A, null, "disk_full", null, 1, null, 1]);
  assert.equal((await call("PUT", "/api/alert-settings/rules", principal("admin"), { rule: "disk_full", threshold: 101 })).status, 400);
  assert.equal((await call("PUT", "/api/alert-settings/rules", principal("admin"), { deviceId: "55555555-5555-4555-8555-555555555555", rule: "disk_full", threshold: 50 })).status, 404,
    "another workspace's device");
  assert.equal((await call("PUT", "/api/alert-settings/rules", principal("admin"), { sshTargetId: "ssh-aaaaaaaaaaaaaaaaaaaaaaaa", rule: "disk_full", threshold: 50 })).status, 404,
    "an SSH server this person does not share");
  const mute = await call("POST", "/api/alert-settings/mutes", principal("admin"), { deviceId: DEVICE_A, minutes: 60 });
  assert.equal(mute.status, 200);
  assert.equal(mute.body.until, "2026-12-12T11:00:00.000Z");
  assert.equal((await call("POST", "/api/alert-settings/mutes", principal("admin"), { minutes: 0 })).status, 400);
  assert.equal((await call("DELETE", "/api/alert-settings/mutes/66666666-6666-4666-8666-666666666666", principal("admin"))).status, 404);

  const prefs = await call("PUT", "/api/alert-settings/preferences", principal("viewer"), { push: false, minSeverity: "critical" });
  assert.equal(prefs.status, 200);
  assert.deepEqual(prefs.body, { push: false, email: false, minSeverity: "critical" });
  assert.deepEqual(prefs.db.queries.find((q) => /insert into alert_preferences/.test(q.text))!.values.slice(0, 2), ["77777777-7777-4777-8777-777777777777", ORG_A]);
  const { userId: _drop, email: _e, ...base } = principal("owner");
  const control: Principal = { ...base, authKind: "control", actor: "control-api" };
  assert.equal((await call("PUT", "/api/alert-settings/preferences", control, { push: false })).status, 400);
  assert.equal((await call("POST", "/api/alerts/sample-round", principal("owner"))).status, 403);
  const sampled = await call("POST", "/api/alerts/sample-round", control, { deep: true });
  assert.deepEqual(sampled.body, { ran: true, deep: true });
});

test("one endpoint check can be muted and unmuted (admin, audited) and the list names it", async () => {
  for (const role of ["viewer", "operator"] as const) {
    assert.equal((await call("POST", "/api/alert-settings/mutes", principal(role), { endpointCheckId: CHECK_A, minutes: 60 })).status, 403);
    assert.equal((await call("DELETE", `/api/alert-settings/mutes/${CHECK_MUTE}`, principal(role))).status, 403);
  }
  const mute = await call("POST", "/api/alert-settings/mutes", principal("admin"), { endpointCheckId: CHECK_A, minutes: 480 });
  assert.equal(mute.status, 200);
  assert.deepEqual(mute.body, { id: "66666666-6666-4666-8666-666666666666", deviceId: null, sshTargetId: null, endpointCheckId: CHECK_A,
    until: "2026-12-12T11:00:00.000Z" });
  const insert = mute.db.queries.find((q) => /insert into alert_mutes/.test(q.text))!;
  assert.deepEqual(insert.values.slice(0, 5), [ORG_A, null, null, CHECK_A, 480]);
  assert.match(insert.text, /coalesce\(endpoint_check_id::text,''\)/, "one mute per check: a new one replaces it");
  assert.deepEqual(mute.audits, ["alerts.mute:success"]);
  assert.deepEqual(JSON.parse(mute.details[0]!), { minutes: 480, check: CHECK_A });

  const other = await call("POST", "/api/alert-settings/mutes", principal("owner", ORG_B), { endpointCheckId: CHECK_A, minutes: 60 });
  assert.deepEqual([other.status, other.body.error], [404, "check_not_found"], "another workspace's check");
  const both = await call("POST", "/api/alert-settings/mutes", principal("admin"), { endpointCheckId: CHECK_A, deviceId: DEVICE_A, minutes: 60 });
  assert.equal(both.status, 400, "one target at a time");

  const settings = await call("GET", "/api/alert-settings", principal("viewer"));
  assert.deepEqual(settings.body.mutes, [{ id: CHECK_MUTE, deviceId: null, sshTargetId: null, endpointCheckId: CHECK_A, targetName: "API sağlık",
    until: "2026-12-12T18:00:00.000Z", createdBy: "admin@example.test" }]);
  assert.equal(settings.body.workspaceMutedUntil, null, "a check's mute is not the workspace's");

  const unmuted = await call("DELETE", `/api/alert-settings/mutes/${CHECK_MUTE}`, principal("owner"));
  assert.deepEqual([unmuted.status, unmuted.body], [200, { ok: true }]);
  assert.deepEqual(unmuted.audits, ["alerts.unmute:success"]);
  assert.deepEqual(JSON.parse(unmuted.details[0]!), { mute: CHECK_MUTE, check: CHECK_A });
  assert.ok(unmuted.db.queries.some((q) => /delete from alert_mutes where id=\$1/.test(q.text)));
});

test("settings: effective rules for the workspace and per target, mutes and my preferences", async () => {
  const settings = await call("GET", "/api/alert-settings", principal("viewer"));
  assert.equal(settings.status, 200);
  assert.deepEqual(Object.keys(settings.body).sort(), ["canEdit", "mutes", "preferences", "rules", "targets", "workspaceMutedUntil"]);
  assert.equal(settings.body.canEdit, false);
  assert.deepEqual(settings.body.rules.map((r: any) => r.rule), ["disk_full", "cpu_high", "memory_high", "offline", "service_failed", "container_down", "zombies",
    "gpu_temp_high", "cpu_temp_high", "endpoint_down", "endpoint_slow", "tls_expiry"]);
  // Endpoint check rules are workspace settings: a device's or server's list leaves them out.
  for (const t of settings.body.targets) assert.ok(!t.rules.some((r: any) => /^(endpoint_|tls_)/.test(r.rule)), t.name);
  const slow = settings.body.rules.find((r: any) => r.rule === "endpoint_slow");
  assert.deepEqual([slow.kind, slow.threshold, slow.samples, slow.severity], ["ms", 3000, 3, "warning"]);
  assert.deepEqual(settings.body.preferences, { push: true, email: false, minSeverity: "warning" });
});

test("the apps reach the alert routes with their app token", () => {
  for (const [method, path] of [
    ["GET", "/api/alerts"], ["GET", `/api/alerts/${EVENT_A}`], ["POST", `/api/alerts/${EVENT_A}/acknowledge`],
    ["GET", "/api/alert-settings"], ["PUT", "/api/alert-settings/rules"], ["PUT", "/api/alert-settings/preferences"],
    ["POST", "/api/alert-settings/mutes"], ["DELETE", "/api/alert-settings/mutes/66666666-6666-4666-8666-666666666666"],
  ] as const) {
    assert.ok(centerMayUseAlerts(method, path) && centerMayAccess(method, path), `${method} ${path}`);
  }
  assert.ok(!centerMayAccess("POST", "/api/alerts/sample-round"));
  assert.ok(!centerMayAccess("DELETE", `/api/alerts/${EVENT_A}`));
});
