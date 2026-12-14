import test from "node:test";
import assert from "node:assert/strict";
import {
  deviceState, hashPresenceKey, newPresenceKey, parsePresenceAuthorization, parsePresenceReport, presenceFields,
  presenceKeyMatches, presencePercentages, PRESENCE_FRESH_MS, PRESENCE_MAX_DISKS,
} from "./device-presence.js";

const now = Date.parse("2026-12-14T12:00:00Z");
const DEVICE = "6f1c2e4a-1b2c-4d3e-8f90-0123456789ab";

test("presence key: 32 random bytes as base64url; only its SHA-256 is kept and compared", () => {
  const a = newPresenceKey();
  const b = newPresenceKey();
  assert.match(a.key, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a.key, b.key);
  assert.equal(a.hash, hashPresenceKey(a.key));
  assert.match(a.hash, /^[0-9a-f]{64}$/);
  assert.equal(presenceKeyMatches(a.key, a.hash), true);
  assert.equal(presenceKeyMatches(b.key, a.hash), false, "a rotated (other) key no longer matches");
  assert.equal(presenceKeyMatches(a.key, null), false);
  assert.equal(presenceKeyMatches(a.key, "zz"), false);
});

test("Authorization: Presence <deviceId>.<key>", () => {
  const { key } = newPresenceKey();
  assert.deepEqual(parsePresenceAuthorization(`Presence ${DEVICE}.${key}`), { deviceId: DEVICE, key });
  assert.deepEqual(parsePresenceAuthorization(`Presence ${DEVICE.toUpperCase()}.${key}`), { deviceId: DEVICE, key });
  assert.equal(parsePresenceAuthorization(`Bearer ${DEVICE}.${key}`), null);
  assert.equal(parsePresenceAuthorization(`Presence not-a-uuid.${key}`), null);
  assert.equal(parsePresenceAuthorization(`Presence ${DEVICE}.short`), null);
  assert.equal(parsePresenceAuthorization(`Presence ${DEVICE}`), null);
  assert.equal(parsePresenceAuthorization(undefined), null);
  assert.equal(parsePresenceAuthorization("Presence " + "a".repeat(500)), null);
});

const good = {
  bootedAt: "2026-12-14T11:54:00Z",
  cpuPercent: 12.5,
  memUsedBytes: 4e9,
  memTotalBytes: 16e9,
  disks: [{ mount: "C:\\", usedBytes: 200e9, totalBytes: 500e9 }, { mount: "D:\\", usedBytes: 900e9, totalBytes: 1000e9 }],
};

test("report body: validated strictly and bounded", () => {
  const r = parsePresenceReport(good, now)!;
  assert.equal(r.bootedAt?.toISOString(), "2026-12-14T11:54:00.000Z");
  assert.deepEqual(r.metrics, { cpuPercent: 12.5, memUsedBytes: 4e9, memTotalBytes: 16e9, disks: good.disks });
  assert.deepEqual(parsePresenceReport({}, now), { bootedAt: null, metrics: { cpuPercent: null, memUsedBytes: null, memTotalBytes: null, disks: [] } });
  const bad: unknown[] = [
    null, [], "x",
    { ...good, extra: 1 },
    { ...good, cpuPercent: 101 },
    { ...good, cpuPercent: -1 },
    { ...good, cpuPercent: "5" },
    { ...good, memUsedBytes: 1.5 },
    { ...good, memUsedBytes: 17e9 },
    { ...good, bootedAt: "yesterday" },
    { ...good, bootedAt: "1990-01-01T00:00:00Z" },
    { ...good, bootedAt: "2026-12-16T00:00:00Z" },
    { ...good, disks: [{ mount: "", usedBytes: 0, totalBytes: 0 }] },
    { ...good, disks: [{ mount: "C:\\", usedBytes: 2, totalBytes: 1 }] },
    { ...good, disks: [{ mount: "C:\\", usedBytes: 1, totalBytes: 2, label: "x" }] },
    { ...good, disks: [{ mount: "a\nb", usedBytes: 1, totalBytes: 2 }] },
    { ...good, disks: [{ mount: "x".repeat(261), usedBytes: 1, totalBytes: 2 }] },
    { ...good, disks: Array.from({ length: PRESENCE_MAX_DISKS + 1 }, (_, i) => ({ mount: `m${i}`, usedBytes: 1, totalBytes: 2 })) },
  ];
  for (const body of bad) assert.equal(parsePresenceReport(body, now), null, JSON.stringify(body)?.slice(0, 80));
  assert.ok(parsePresenceReport({ ...good, disks: Array.from({ length: PRESENCE_MAX_DISKS }, (_, i) => ({ mount: `m${i}`, usedBytes: 1, totalBytes: 2 })) }, now));
});

test("state: online when connected, booted within 3 minutes of a report, else offline", () => {
  assert.equal(deviceState(true, null, now), "online");
  assert.equal(deviceState(true, new Date(now - 10_000), now), "online", "connected wins");
  assert.equal(deviceState(false, new Date(now - 10_000), now), "booted");
  assert.equal(deviceState(false, new Date(now - PRESENCE_FRESH_MS), now), "booted");
  assert.equal(deviceState(false, new Date(now - PRESENCE_FRESH_MS - 1), now), "offline");
  assert.equal(deviceState(false, null, now), "offline");
  assert.equal(deviceState(false, new Date(now + 60 * 60_000), now), "offline", "a time far in the future is not trusted");
});

test("listing fields: presence only while booted", () => {
  const row = { presence_at: new Date(now - 30_000), presence_booted_at: new Date(now - 60 * 60_000), presence_metrics: good };
  assert.deepEqual(presenceFields(false, row, now), {
    state: "booted",
    presence: {
      at: new Date(now - 30_000).toISOString(),
      bootedAt: new Date(now - 60 * 60_000).toISOString(),
      metrics: { cpuPercent: 12.5, memUsedBytes: 4e9, memTotalBytes: 16e9, disks: good.disks },
    },
  });
  assert.deepEqual(presenceFields(true, row, now), { state: "online", presence: null });
  assert.deepEqual(presenceFields(false, row, now + PRESENCE_FRESH_MS), { state: "offline", presence: null });
  assert.deepEqual(presenceFields(false, {}, now), { state: "offline", presence: null });
  // Bad stored metrics are dropped, not passed on.
  assert.equal(presenceFields(false, { ...row, presence_metrics: { cpuPercent: "x" } }, now).presence?.metrics, null);
});

test("alert numbers: CPU, memory % and the fullest disk", () => {
  assert.deepEqual(presencePercentages(parsePresenceReport(good, now)!.metrics), { cpu: 12.5, mem: 25, disk: 90, diskMount: "D:\\" });
  assert.deepEqual(presencePercentages(null), { cpu: null, mem: null, disk: null, diskMount: null });
  assert.deepEqual(presencePercentages({ cpuPercent: null, memUsedBytes: 1, memTotalBytes: 0, disks: [{ mount: "C:\\", usedBytes: 0, totalBytes: 0 }] }),
    { cpu: null, mem: null, disk: null, diskMount: null });
});
