// AI device-removal proposals (device-removal.ts): who may propose which
// device, dedupe, and who may approve (an admin person in an app only, the
// device still offline).
import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ??= "unit-test-control-key-0123456789-0123456789";
process.env.APPROVAL_SIGNING_SECRET ??= "unit-test-approval-secret-0123456789-01234";
const m = await import("./device-removal.js");
import type { Principal } from "./auth.js";
import type { RemovalRow } from "./device-removal.js";

const ORG = "00000000-0000-4000-8000-00000000000a";
const OLD = "00000000-0000-4000-9000-000000000001";
const NEW = "00000000-0000-4000-9000-000000000002";
const LIVE = "00000000-0000-4000-9000-000000000003";
const RECENT = "00000000-0000-4000-9000-000000000004";
const GONE = "00000000-0000-4000-9000-000000000005";
const NOW = Date.parse("2026-12-13T12:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000);

const principal = (authKind: Principal["authKind"], role: Principal["role"] = "owner", extra: Partial<Principal> = {}): Principal =>
  ({ organizationId: ORG, actor: `${authKind}:${role}`, role, global: false, authKind, ...extra });

/** A small in-memory stand-in for the two tables, keyed on the SQL the module sends. */
function fakeDb() {
  const devices = [
    { id: OLD, name: "ORHAN-PC", hostname: "orhan-pc", platform: "windows", created_at: ago(60 * 24 * 30), last_seen_at: ago(60 * 24 * 3), revoked_at: null, machine_key: null },
    { id: NEW, name: "ORHAN-PC", hostname: "ORHAN-PC", platform: "windows", created_at: ago(60 * 24), last_seen_at: ago(1), revoked_at: null, machine_key: null },
    { id: LIVE, name: "server", hostname: "server", platform: "linux", created_at: ago(1000), last_seen_at: ago(0), revoked_at: null, machine_key: null },
    { id: RECENT, name: "laptop", hostname: "laptop", platform: "macos", created_at: ago(1000), last_seen_at: ago(3), revoked_at: null, machine_key: null },
    { id: GONE, name: "gone", hostname: "gone", platform: "linux", created_at: ago(1000), last_seen_at: ago(60 * 24 * 40), revoked_at: ago(10), machine_key: null },
  ];
  const proposals: RemovalRow[] = [];
  const view = (p: RemovalRow) => {
    const d = devices.find((x) => x.id === p.device_id)!;
    return { ...p, device_name: d.name, device_hostname: d.hostname, device_platform: d.platform, device_last_seen_at: d.last_seen_at, device_revoked_at: d.revoked_at };
  };
  const live = (p: RemovalRow) => p.state === "PROPOSED" && new Date(p.expires_at).getTime() > Date.now();
  const query = async (text: string, values: unknown[] = []) => {
    const sql = text.replace(/\s+/g, " ");
    if (sql.startsWith("select id,name,hostname,platform,created_at")) return { rows: devices, rowCount: devices.length };
    if (sql.includes("set state='EXPIRED'")) return { rows: [], rowCount: 0 };
    if (sql.includes("count(*)")) return { rows: [{ n: proposals.filter(live).length }], rowCount: 1 };
    if (sql.startsWith("insert into device_removal_proposals")) {
      if (proposals.some((p) => p.device_id === values[2] && p.state === "PROPOSED")) return { rows: [], rowCount: 0 };
      proposals.push({ id: values[0] as string, organization_id: values[1] as string, device_id: values[2] as string, created_by: values[3] as string,
        reason: values[4] as string, state: "PROPOSED", decided_by: null, decided_at: null, decision_reason: null,
        expires_at: new Date(Date.now() + 7 * 86400_000), created_at: new Date(), updated_at: new Date() });
      return { rows: [{ id: values[0] }], rowCount: 1 };
    }
    if (sql.includes("from device_removal_proposals p") && sql.includes("p.id=$2")) {
      const rows = proposals.filter((p) => p.id === values[1]).map(view);
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("from device_removal_proposals p") && sql.includes("p.device_id=$2")) {
      const rows = proposals.filter((p) => p.device_id === values[1] && live(p)).map(view);
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("set state='REMOVED'") || sql.includes("set state='REJECTED'")) {
      const p = proposals.find((x) => x.id === values[0] && live(x));
      if (!p) return { rows: [], rowCount: 0 };
      p.state = sql.includes("REMOVED") ? "REMOVED" : "REJECTED";
      p.decided_by = values[2] as string;
      return { rows: [{ id: p.id }], rowCount: 1 };
    }
    if (sql.includes("set state='PROPOSED'")) {
      const p = proposals.find((x) => x.id === values[0]);
      if (p) p.state = "PROPOSED";
      return { rows: [], rowCount: p ? 1 : 0 };
    }
    throw new Error("unexpected SQL: " + sql.slice(0, 120));
  };
  return { devices, proposals, query };
}

function deps(db: ReturnType<typeof fakeDb>, online = new Set([NEW, LIVE])) {
  const audits: Array<[string | null, string, Record<string, unknown>]> = [];
  const pushed: RemovalRow[] = [];
  return {
    audits, pushed, online,
    propose: {
      query: db.query,
      isOnline: async (id: string) => online.has(id),
      onlineStatuses: async (ids: string[]) => new Set(ids.filter((id) => online.has(id))),
      audit: async (deviceId: string | null, outcome: string, detail: Record<string, unknown>) => { audits.push([deviceId, outcome, detail]); },
      notify: (row: RemovalRow) => { pushed.push(row); },
      now: () => NOW,
    },
  };
}

test("arguments: deviceId (or device_id / target) and a plain reason", () => {
  assert.deepEqual(m.parseProposeArgs({ deviceId: OLD.toUpperCase(), reason: " old record\u0007 " }), { ok: true, deviceId: OLD, reason: "old record" });
  assert.equal((m.parseProposeArgs({ device_id: OLD, reason: "x" }) as { ok: boolean }).ok, true);
  assert.equal((m.parseProposeArgs({ target: OLD, reason: "x" }) as { ok: boolean }).ok, true);
  assert.equal((m.parseProposeArgs({ deviceId: "nope", reason: "x" }) as { ok: boolean }).ok, false);
  assert.equal((m.parseProposeArgs({ deviceId: OLD, reason: "" }) as { ok: boolean }).ok, false);
  assert.equal((m.parseProposeArgs({ deviceId: OLD, reason: "x".repeat(1001) }) as { ok: boolean }).ok, false);
});

test("blocker: connected never, offline only after 10 minutes or as an old record", () => {
  assert.equal(m.removalBlocker({ last_seen_at: ago(60) }, true, false, NOW)?.error, "device_online");
  assert.equal(m.removalBlocker({ last_seen_at: ago(60) }, true, true, NOW)?.error, "device_online");
  assert.equal(m.removalBlocker({ last_seen_at: ago(5) }, false, false, NOW)?.error, "device_recently_seen");
  assert.equal(m.removalBlocker({ last_seen_at: ago(5) }, false, true, NOW), null);
  assert.equal(m.removalBlocker({ last_seen_at: ago(11) }, false, false, NOW), null);
  assert.equal(m.removalBlocker({ last_seen_at: null }, false, false, NOW), null);
  assert.equal(m.removalBlocker({ revoked_at: ago(1), last_seen_at: ago(60) }, false, false, NOW)?.error, "device_revoked");
});

test("propose: refuses online, recently seen, revoked and unknown devices; viewers cannot propose", async () => {
  const db = fakeDb();
  const d = deps(db);
  const ai = principal("oauth", "operator");
  for (const [id, status, error] of [[LIVE, 409, "device_online"], [NEW, 409, "device_online"], [RECENT, 409, "device_recently_seen"],
    [GONE, 409, "device_revoked"], ["00000000-0000-4000-9000-0000000000ff", 404, "device_not_found"]] as const) {
    const out = await m.proposeRemoval(ai, { deviceId: id, reason: "stale" }, d.propose);
    assert.equal(out.status, status, id);
    assert.equal((out.body as { error: string }).error, error, id);
  }
  assert.equal(db.proposals.length, 0);
  assert.equal((await m.proposeRemoval(principal("oauth", "viewer"), { deviceId: OLD, reason: "x" }, d.propose)).status, 403);
  assert.ok(d.audits.some(([id, outcome]) => id === LIVE && outcome === "denied"));
});

test("propose: an old record becomes one PROPOSED row, pushed and audited; proposing again returns it", async () => {
  const db = fakeDb();
  const d = deps(db);
  const ai = principal("oauth", "operator", { oauthClientName: "Claude" });
  const first = await m.proposeRemoval(ai, { deviceId: OLD, reason: "Old record of ORHAN-PC" }, d.propose);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const body = first.body as { proposal_id: string; state: string; deduplicated?: boolean };
  assert.equal(body.state, "PROPOSED");
  assert.equal(body.deduplicated, undefined);
  assert.equal(db.proposals.length, 1);
  assert.equal(db.proposals[0]!.created_by, "Claude (oauth:operator)");
  assert.ok(Math.abs(new Date(db.proposals[0]!.expires_at).getTime() - Date.now() - 7 * 86400_000) < 60_000, "expires after 7 days");
  assert.equal(d.pushed.length, 1);
  assert.deepEqual(d.audits.at(-1)?.slice(0, 2), [OLD, "proposed"]);
  assert.equal((d.audits.at(-1)?.[2] as { superseded: boolean }).superseded, true);
  const again = await m.proposeRemoval(ai, { deviceId: OLD, reason: "again" }, d.propose);
  assert.equal((again.body as { proposal_id: string }).proposal_id, body.proposal_id);
  assert.equal((again.body as { deduplicated: boolean }).deduplicated, true);
  assert.equal(db.proposals.length, 1);
  assert.equal(d.pushed.length, 1, "no second push");
});

test("approve: only an admin person in an app; re-checks that the device is offline; then revokes", async () => {
  const db = fakeDb();
  const d = deps(db);
  const proposed = await m.proposeRemoval(principal("oauth", "operator"), { deviceId: OLD, reason: "stale" }, d.propose);
  const id = (proposed.body as { proposal_id: string }).proposal_id;
  const revoked: string[] = [];
  const decide = { query: db.query, isOnline: async (x: string) => d.online.has(x),
    revoke: async (_p: Principal, deviceId: string) => { revoked.push(deviceId); return true; } };
  for (const p of [principal("token", "owner"), principal("oauth", "owner"), principal("control", "owner"), principal("center", "owner")]) {
    const out = await m.approveRemoval(p, id, decide);
    assert.equal(out.status, 403, p.authKind);
    assert.equal((out.body as { error: string }).error, "human_approval_required");
  }
  const operator = await m.approveRemoval(principal("center", "operator", { userId: "u" }), id, decide);
  assert.equal(operator.status, 403);
  assert.equal((operator.body as { error: string }).error, "forbidden");
  // The device came back: nothing is removed and the proposal still waits.
  d.online.add(OLD);
  const back = await m.approveRemoval(principal("center", "admin", { userId: "u" }), id, decide);
  assert.equal(back.status, 409);
  assert.equal((back.body as { error: string }).error, "device_online");
  assert.equal(db.proposals[0]!.state, "PROPOSED");
  assert.deepEqual(revoked, []);
  d.online.delete(OLD);
  const ok = await m.approveRemoval(principal("session", "admin", { userId: "u" }), id, decide);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(revoked, [OLD]);
  assert.equal(db.proposals[0]!.state, "REMOVED");
  const twice = await m.approveRemoval(principal("session", "admin", { userId: "u" }), id, decide);
  assert.equal(twice.status, 409);
});

test("approve: a failed revoke leaves the proposal pending", async () => {
  const db = fakeDb();
  const d = deps(db);
  const id = ((await m.proposeRemoval(principal("oauth", "operator"), { deviceId: OLD, reason: "stale" }, d.propose)).body as { proposal_id: string }).proposal_id;
  const out = await m.approveRemoval(principal("center", "owner", { userId: "u" }), id,
    { query: db.query, isOnline: async () => false, revoke: async () => false });
  assert.equal(out.status, 404);
  assert.equal(db.proposals[0]!.state, "PROPOSED");
});

test("reject: an operator person in an app, never an AI or token", async () => {
  const db = fakeDb();
  const d = deps(db);
  const id = ((await m.proposeRemoval(principal("oauth", "operator"), { deviceId: OLD, reason: "stale" }, d.propose)).body as { proposal_id: string }).proposal_id;
  assert.equal((await m.rejectRemoval(principal("token", "owner"), id, {}, db.query)).status, 403);
  assert.equal((await m.rejectRemoval(principal("center", "viewer", { userId: "u" }), id, {}, db.query)).status, 403);
  assert.equal((await m.rejectRemoval(principal("center", "operator", { userId: "u" }), id, { extra: 1 }, db.query)).status, 400);
  const out = await m.rejectRemoval(principal("center", "operator", { userId: "u" }), id, { reason: "still used" }, db.query);
  assert.equal(out.status, 200);
  assert.equal(db.proposals[0]!.state, "REJECTED");
});

test("state: an expired PROPOSED row reads as EXPIRED; every state has a message", () => {
  assert.equal(m.effectiveState({ state: "PROPOSED", expires_at: new Date(Date.now() - 1) }), "EXPIRED");
  assert.equal(m.effectiveState({ state: "PROPOSED", expires_at: new Date(Date.now() + 60_000) }), "PROPOSED");
  for (const state of m.REMOVAL_STATES) assert.ok(m.stateMessage(state).length > 10);
});
