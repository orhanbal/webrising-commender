import test from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ||= "x".repeat(32);
process.env.APPROVAL_SIGNING_SECRET ||= "y".repeat(32);
const u = await import("./device-update.js");
const live = await import("./live-activity.js");
const { centerMayAccess } = await import("./center-link.js");

const now = Date.parse("2026-12-10T10:00:00Z");
const row = (stage: string | null, startedAgoMs: number, extra: Record<string, unknown> = {}) => ({
  update_stage: stage, update_percent: null, update_message: null,
  update_started_at: new Date(now - startedAgoMs), update_progress_at: null,
  update_from_version: "1.0.2146", agent_version: "1.0.2150", ...extra,
});

test("update progress: stages, percents, timeouts and the finished window", () => {
  assert.equal(u.updateProgress(row(null, 0), now), null);
  assert.equal(u.updateProgress(row("starting", 10_000), now)!.percent, 5);
  assert.equal(u.updateProgress(row("installing", 10_000, { update_percent: 30 }), now)!.percent, 30);
  assert.equal(u.updateProgress(row("restarting", 10_000), now)!.percent, 85);
  const waiting = u.updateProgress(row("waiting_app", 60_000), now)!;
  assert.equal(waiting.stage, "waiting_app");
  const stale = u.updateProgress(row("waiting_app", 4 * 60_000), now)!;
  assert.deepEqual([stale.stage, stale.message], ["failed", "app_not_responding"]);
  const slow = u.updateProgress(row("installing", 16 * 60_000), now)!;
  assert.deepEqual([slow.stage, slow.message], ["failed", "timeout"]);
  const done = u.updateProgress(row("done", 5 * 60_000, { update_progress_at: new Date(now - 60_000) }), now)!;
  assert.deepEqual([done.stage, done.percent, done.fromVersion, done.toVersion], ["done", 100, "1.0.2146", "1.0.2150"]);
  assert.equal(u.updateProgress(row("done", 60 * 60_000, { update_progress_at: new Date(now - 40 * 60_000) }), now), null);
  // A finished update shows only briefly; a failed one stays longer.
  assert.equal(u.updateProgress(row("done", 10 * 60_000, { update_progress_at: new Date(now - 3 * 60_000) }), now), null);
  assert.equal(u.updateProgress(row("failed", 10 * 60_000, { update_progress_at: new Date(now - 3 * 60_000) }), now)?.stage, "failed");
  assert.equal(u.updateRunning(row("installing", 10_000), now), true);
  assert.equal(u.updateRunning(row("waiting_app", 4 * 60_000), now), false);
  assert.equal(u.updateRunning(row("done", 10_000), now), false);
});

test("app progress reports stay inside their stage's band", () => {
  assert.deepEqual(u.appReport({ stage: "downloading", percent: 50 }), { stage: "downloading", percent: 35, message: null });
  assert.deepEqual(u.appReport({ stage: "installing", percent: 100 }), { stage: "installing", percent: 85, message: null });
  assert.equal(u.appReport({ stage: "restarting" })!.percent, 85);
  assert.equal(u.appReport({ stage: "failed", message: "disk\nfull" })!.message, "disk full");
  assert.equal(u.appReport({ stage: "done" }), null, "only the agent's reconnect finishes an update");
  assert.equal(u.appReport({ stage: "anything" }), null);
});

test("Canlı Akış: lines in order, cursor, long poll wakes up, restart resets the cursor", async () => {
  live.resetLive();
  const base = { callId: "c1", deviceId: "d1", tool: "fs_read", outcome: null, risk: "low", durationMs: null, actor: "a", via: null };
  const first = live.publishLive("org", { ...base, kind: "start", summary: "C:\\Users\\x\nsecond line" });
  assert.equal(first.summary, "C:\\Users\\x second line");
  const read = await live.readLive("org", 0);
  assert.equal(read.items.length, 1);
  assert.equal(read.last, first.seq);
  assert.equal(typeof read.bootId, "string");
  const waiting = live.readLive("org", read.last, 200, 2_000);
  setTimeout(() => live.publishLive("org", { ...base, kind: "done", outcome: "success", summary: "", durationMs: 12 }), 20);
  const woke = await waiting;
  assert.equal(woke.items.length, 1);
  assert.equal(woke.items[0]!.kind, "done");
  assert.equal((await live.readLive("other-org", 0)).items.length, 0, "accounts never see each other's lines");
  assert.equal((await live.readLive("org", 10 ** 9)).items.length, 2, "a cursor from an earlier gateway starts over");
  for (let i = 0; i < 5; i++) live.publishLive("org", { ...base, kind: "start", summary: String(i) });
  const capped = await live.readLive("org", 0, 3);
  assert.equal(capped.items.length, 3);
  assert.equal(capped.last, capped.items[2]!.seq, "a capped reply's cursor is its last line, never past unread lines");
  assert.equal(live.summarizeArgs({ command: "ls -la" }), "ls -la");
  assert.equal(live.summarizeArgs({ paths: ["/a", "/b"] }), "/a, /b");
  assert.equal(live.summarizeDetail(JSON.stringify({ error: "denied" })), "denied");
  assert.equal(live.summarizeDetail("x".repeat(400)).length, 240);
});

test("Canlı Akış: remote update steps become event lines", async () => {
  live.resetLive();
  u.publishUpdateLine("org", { id: "d1", name: "venture" }, "waiting_app", { actor: "owner" });
  u.publishUpdateLine("org", { id: "d1", name: "venture" }, "downloading", { percent: 34 });
  u.publishUpdateLine("org", { id: "d1", name: null }, "done", { from: "1.0.2146", to: "1.0.2153" });
  u.publishUpdateLine("org", { id: "d1", name: "venture" }, "failed", { detail: "timeout" });
  const { items } = await live.readLive("org", 0);
  assert.deepEqual(items.map((l) => [l.kind, l.tool, l.outcome]), [
    ["event", "agent_update", "waiting_app"], ["event", "agent_update", "downloading"],
    ["event", "agent_update", "success"], ["event", "agent_update", "error"],
  ]);
  assert.match(items[1]!.summary, /venture: yeni sürüm indiriliyor · %34/);
  assert.match(items[2]!.summary, /^d1: güncellendi \(1\.0\.2146 → 1\.0\.2153\)$/);
  assert.match(items[3]!.summary, /başarısız · timeout/);
});

test("a Center may report update progress and read the live feed", () => {
  assert.equal(centerMayAccess("POST", "/api/devices/73314900-c094-45d9-a488-d169fcca5ae6/update-progress"), true);
  assert.equal(centerMayAccess("GET", "/api/live/activity"), true);
});

test("Microsoft Store copies: the Store's answer, while fresh", () => {
  assert.equal(u.storeUpdateAvailable(true, new Date(now - 60_000), now), true);
  assert.equal(u.storeUpdateAvailable(false, new Date(now - 60_000), now), false);
  assert.equal(u.storeUpdateAvailable(true, new Date(now - 25 * 60 * 60_000), now), null, "an old check is unknown");
  assert.equal(u.storeUpdateAvailable(null, new Date(now), now), null);
  assert.equal(u.storeUpdateAvailable(true, null, now), null);
  assert.equal(centerMayAccess("POST", "/api/devices/0f0e0d0c-0b0a-0908-0706-050403020100/app-info"), true);
  assert.equal(centerMayAccess("GET", "/api/devices/0f0e0d0c-0b0a-0908-0706-050403020100/app-info"), false);
});

test("update progress: a device offline for more than 10 minutes shows no running stage", () => {
  const seen = (agoMs: number) => new Date(now - agoMs);
  assert.equal(u.offlineTooLong(true, null, now), false);
  assert.equal(u.offlineTooLong(false, seen(5 * 60_000), now), false);
  assert.equal(u.offlineTooLong(false, seen(11 * 60_000), now), true);
  assert.equal(u.offlineTooLong(false, null, now), true);
  // The old record that showed "waiting for the app" forever.
  assert.equal(u.updateProgress(row("waiting_app", 60_000), now, true), null);
  assert.equal(u.updateProgress(row("downloading", 60_000), now, true), null);
  assert.equal(u.updateProgress(row("waiting_app", 60_000), now, false)!.stage, "waiting_app");
  // A finished or failed update is still reported.
  assert.equal(u.updateProgress(row("done", 30_000, { update_progress_at: new Date(now - 30_000) }), now, true)!.stage, "done");
  // "Çevrimdışı — güncelleme bağlanınca yapılacak": a request from the last day waits for the device.
  assert.equal(u.updateWaitsForDevice(row("waiting_app", 60 * 60_000), true, now), true);
  assert.equal(u.updateWaitsForDevice(row("waiting_app", 60 * 60_000), false, now), false);
  assert.equal(u.updateWaitsForDevice(row("waiting_app", 2 * 24 * 60 * 60_000), true, now), false);
  assert.equal(u.updateWaitsForDevice(row("installing", 60_000), true, now), false);
});
