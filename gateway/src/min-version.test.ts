import assert from "node:assert/strict";
import test from "node:test";
import { enforceMinimumVersion, parseMinVersion, RETRY_AFTER_MS, shouldEnforce, updateRequired } from "./min-version.js";

const min = { build: 2289, macBuild: 708 };
const latest = { build: 2290, macBuild: 708 };
const now = Date.parse("2026-12-20T12:00:00Z");
const windows = { id: "w", platform: "windows", agent_version: "1.0.2157", capabilities: ["app-managed"] };

test("parseMinVersion keeps positive whole numbers only", () => {
  assert.deepEqual(parseMinVersion({ build: 2289, macBuild: 708 }), { build: 2289, macBuild: 708 });
  assert.deepEqual(parseMinVersion({ build: -1, macBuild: "708" }), { build: null, macBuild: null });
  assert.deepEqual(parseMinVersion(null), { build: null, macBuild: null });
});

test("updateRequired compares the agent build with its platform's minimum", () => {
  assert.equal(updateRequired({ platform: "windows", agent_version: "1.0.2157" }, min), true);
  assert.equal(updateRequired({ platform: "linux", agent_version: "1.0.2289" }, min), false);
  assert.equal(updateRequired({ platform: "macos", agent_version: "1.0.705" }, min), true);
  assert.equal(updateRequired({ platform: "darwin", agent_version: "1.0.708" }, min), false);
  // The Store updates its own copies.
  assert.equal(updateRequired({ platform: "windows", agent_version: "1.0.2157", app_store: true }, min), false);
  assert.equal(updateRequired({ platform: "windows", agent_version: "1.0.2157" }, { build: null, macBuild: null }), false);
  assert.equal(updateRequired({ platform: "windows", agent_version: null }, min), false);
});

test("shouldEnforce: online, below the minimum, nothing running, not asked lately", () => {
  assert.equal(shouldEnforce(windows, min, latest, true, now), true);
  assert.equal(shouldEnforce(windows, min, latest, false, now), false, "offline");
  assert.equal(shouldEnforce({ ...windows, update_stage: "downloading" }, min, latest, true, now), false, "running");
  assert.equal(shouldEnforce({ ...windows, update_requested_at: new Date(now - 60_000) }, min, latest, true, now), false, "asked lately");
  assert.equal(shouldEnforce({ ...windows, update_requested_at: new Date(now - RETRY_AFTER_MS - 1) }, min, latest, true, now), true);
  assert.equal(shouldEnforce(windows, min, { build: 2200, macBuild: 708 }, true, now), false, "minimum not published yet");
  assert.equal(shouldEnforce(windows, min, { build: null, macBuild: null }, true, now), false, "latest unknown");
  const linuxNoRoot = { id: "l", platform: "linux", agent_version: "1.0.2100", capabilities: [], root_capable: false };
  assert.equal(shouldEnforce(linuxNoRoot, min, latest, true, now), false, "needs root");
  assert.equal(shouldEnforce({ ...linuxNoRoot, root_capable: true }, min, latest, true, now), true);
});

test("enforceMinimumVersion starts the update on each eligible device", async () => {
  const started: string[] = [];
  const rows = [
    windows,
    { id: "ok", platform: "windows", agent_version: "1.0.2289", capabilities: ["app-managed"] },
    { id: "off", platform: "windows", agent_version: "1.0.2100", capabilities: ["app-managed"] },
    { id: "mac", platform: "macos", agent_version: "1.0.705", capabilities: ["app-managed"] },
  ];
  const count = await enforceMinimumVersion({
    query: async (text) => text.includes("platform_settings") ? { rows: [{ value: min }] } : { rows },
    onlineStatuses: async () => new Set(["w", "ok", "mac"]),
    latest: () => latest,
    start: async (device) => { started.push(device.id); return { status: 200 }; },
    now: () => now,
  }, "update_stage");
  assert.equal(count, 2);
  assert.deepEqual(started, ["w", "mac"]);
});

test("enforceMinimumVersion does nothing without a minimum", async () => {
  let listed = false;
  const count = await enforceMinimumVersion({
    query: async (text) => { if (!text.includes("platform_settings")) listed = true; return { rows: [] }; },
    onlineStatuses: async () => new Set(),
    latest: () => latest,
    start: async () => ({ status: 200 }),
  }, "update_stage");
  assert.equal(count, 0);
  assert.equal(listed, false);
});
