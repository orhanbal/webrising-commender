import test from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ||= "x".repeat(32);
process.env.APPROVAL_SIGNING_SECRET ||= "y".repeat(32);
const fleet = await import("./fleet.js");
const { centerMayAccess } = await import("./center-link.js");

const snapshot = {
  observedAt: "2026-12-10T07:00:00Z",
  uptimeSeconds: 3600,
  processCount: 120,
  cpu: { count: 4, usagePercent: 12.5, loadAverage: { one: 0.5, five: 0.4, fifteen: 0.3 } },
  hostname: "web-1",
  os: "Linux 24.04 Ubuntu",
  memory: { totalBytes: 8e9, availableBytes: 2e9, usedPercent: 75, swapTotalBytes: 2e9, swapUsedBytes: 5e8 },
  disks: [
    { mount: "/boot/efi", totalBytes: 5e8, availableBytes: 1e8, usedPercent: 80 },
    { mount: "/", totalBytes: 1e11, availableBytes: 4e10, usedPercent: 60 },
    { mount: "/data", totalBytes: 1e12, availableBytes: 1e10, usedPercent: 99 },
  ],
  network: [
    { name: "eth0", receivedBytes: 1000, transmittedBytes: 500, receiveErrors: 2, transmitErrors: 1, addresses: ["203.0.113.5", "2001:db8::5"] },
    { name: "lo", receivedBytes: 9e9, transmittedBytes: 9e9 },
    { name: "container/virtual interfaces", interfaceCount: 3, receivedBytes: 7e9, transmittedBytes: 7e9, receiveErrors: 50 },
  ],
};

test("summarizeHealth picks the system disk and real interfaces", () => {
  const h = fleet.summarizeHealth(snapshot);
  assert.equal(h.cpuPercent, 12.5);
  assert.equal(h.memoryPercent, 75);
  assert.equal(h.diskMount, "/");
  assert.equal(h.diskPercent, 60);
  assert.equal(h.networkReceivedBytes, 1000);
  assert.equal(h.networkTransmittedBytes, 500);
  assert.equal(h.load1, 0.5);
  assert.equal(h.load5, 0.4);
  assert.equal(h.load15, 0.3);
  assert.equal(h.cpuCount, 4);
  assert.equal(h.swapPercent, 25);
  assert.equal(h.swapTotalBytes, 2e9);
  assert.equal(h.networkErrors, 3, "container interfaces are not counted");
  assert.deepEqual(h.addresses, ["203.0.113.5", "2001:db8::5"]);
  assert.equal(h.hostname, "web-1");
  assert.equal(h.osVersion, "Linux 24.04 Ubuntu");
  const win = fleet.summarizeHealth({ cpu: { usagePercent: 3, loadAverage: null }, disks: [
    { mount: "D:\\", totalBytes: 2e12, usedPercent: 10 }, { mount: "C:\\", totalBytes: 5e11, usedPercent: 40 }] });
  assert.equal(win.diskMount, "C:\\");
  assert.equal(win.load1, null);
  assert.equal(win.networkReceivedBytes, null);
  assert.equal(win.swapPercent, null);
  assert.equal(win.networkErrors, null);
  const empty = fleet.summarizeHealth(null);
  assert.deepEqual(empty.addresses, []);
  assert.deepEqual(Object.values(empty).filter((v) => v !== null && !Array.isArray(v)), []);
});

test("fleetHealth asks online devices only, reports failures, and caches briefly", async () => {
  fleet.resetFleetCache();
  let calls = 0;
  let now = 1_000_000;
  const deps = {
    devices: async () => [
      { id: "a", name: "A", platform: "linux", agent_version: "1.0.5", capabilities: ["process", "process-kill-start-time"], root_capable: true, last_seen_at: new Date("2026-12-10T07:00:00Z") },
      { id: "b", name: "B", platform: "windows", agent_version: "1.0.5", capabilities: [], root_capable: false },
      { id: "c", name: "C", platform: "macos", agent_version: "1.0.5", capabilities: [], root_capable: false },
    ],
    online: async () => new Set(["a", "b"]),
    rttMs: (id: string) => (id === "a" ? 42 : null),
    snapshot: async (id: string) => {
      calls++;
      if (id === "b") throw new Error("device-offline");
      return snapshot;
    },
    now: () => now,
  };
  const items = await fleet.fleetHealth("org", deps);
  assert.equal(calls, 2);
  assert.equal(items.find((i) => i.id === "a")!.health!.cpuPercent, 12.5);
  assert.equal(items.find((i) => i.id === "b")!.error, "offline");
  assert.equal(items.find((i) => i.id === "c")!.online, false);
  assert.deepEqual(items.map((i) => i.status), ["online", "unresponsive", "offline"]);
  assert.equal(items[0]!.rttMs, 42);
  assert.equal(items[2]!.rttMs, null, "no round trip for an offline device");
  assert.equal(items[0]!.lastSeenAt, "2026-12-10T07:00:00.000Z");
  assert.equal(items[1]!.lastSeenAt, null);
  assert.deepEqual(items.map((i) => i.canEndProcesses), [true, false, false], "only agents that check the start time");
  assert.equal(fleet.hasCapability(null, "process"), false);
  await fleet.fleetHealth("org", deps);
  assert.equal(calls, 2, "served from the cache");
  now += 5_000;
  await fleet.fleetHealth("org", deps);
  assert.equal(calls, 4);
});

test("versions, update routes and the installer command", () => {
  assert.equal(fleet.agentBuild("1.0.2146"), 2146);
  assert.equal(fleet.agentBuild("0.1.2052"), 2052);
  assert.equal(fleet.agentBuild(null), null);
  assert.equal(fleet.releaseBuild("ubuntu-preview-2150"), 2150);
  assert.equal(fleet.releaseBuild("v1"), null);
  assert.equal(fleet.updateAvailable("0.1.2052", 2150), true);
  assert.equal(fleet.updateAvailable("1.0.2150", 2150), false);
  assert.equal(fleet.updateAvailable("1.0.2150", null), null);
  assert.equal(fleet.updateVia({ platform: "linux", capabilities: [], root_capable: true }), "installer");
  assert.equal(fleet.updateVia({ platform: "linux", capabilities: [], root_capable: false }), "needs_root");
  assert.equal(fleet.updateVia({ platform: "linux", capabilities: ["app-managed"], root_capable: true }), "app");
  assert.equal(fleet.updateVia({ platform: "windows", capabilities: null, root_capable: false }), "app");
  const command = fleet.installerCommand("https://wecommander.app/", 1_700_000_000_000);
  assert.match(command, /^systemd-run --quiet --collect --unit=wecommander-agent-update-1700000000 /);
  assert.match(command, /https:\/\/wecommander\.app\/install\/ubuntu\.sh/);
  // A bad base URL never reaches the command line.
  assert.match(fleet.installerCommand("http://evil.example'; rm -rf /", 0), /https:\/\/wecommander\.app\/install/);
  assert.match(fleet.installerCommand("", 0), /https:\/\/wecommander\.app\/install/);
  const action = fleet.installerAction("https://wecommander.app", 0);
  assert.equal(action.kind, "process_exec");
  assert.equal((action as { runAs?: string }).runAs, "root");
});

test("a Center may read the fleet and ask for updates", () => {
  assert.equal(centerMayAccess("GET", "/api/fleet/health"), true);
  assert.equal(centerMayAccess("POST", "/api/devices/73314900-c094-45d9-a488-d169fcca5ae6/update"), true);
  assert.equal(centerMayAccess("POST", "/api/devices/x/update"), false);
  assert.equal(centerMayAccess("DELETE", "/api/devices/73314900-c094-45d9-a488-d169fcca5ae6/update"), false);
  const id = "73314900-c094-45d9-a488-d169fcca5ae6";
  assert.equal(centerMayAccess("GET", `/api/devices/${id}/processes`), true);
  assert.equal(centerMayAccess("POST", `/api/devices/${id}/processes/kill`), true);
  assert.equal(centerMayAccess("POST", `/api/devices/${id}/processes`), false);
  assert.equal(centerMayAccess("GET", `/api/devices/${id}/processes/kill`), false);
  assert.equal(centerMayAccess("POST", "/api/device/request"), false, "no generic device actions");
});
