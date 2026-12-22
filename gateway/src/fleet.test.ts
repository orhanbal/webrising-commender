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
  assert.deepEqual(empty.gpus, []);
  assert.deepEqual(empty.temperatures, { cpuC: null });
  const { gpus: _g, temperatures: _t, ...rest } = empty;
  assert.deepEqual(Object.values(rest).filter((v) => v !== null && !Array.isArray(v)), []);
});

test("GPUs and temperatures pass through, checked and bounded (P5d)", () => {
  const gpu = { index: 0, name: "NVIDIA GeForce RTX 4090", vendor: "nvidia", utilization: 37, memoryUsedMb: 10240, memoryTotalMb: 24564, temperatureC: 71, powerW: 215.4 };
  const h = fleet.summarizeHealth({ ...snapshot, gpus: [gpu,
    { index: 1, name: "x\u0007y", vendor: "matrox", utilization: 250, memoryUsedMb: null, memoryTotalMb: "8", temperatureC: 900, powerW: -1 },
    { index: -1, name: "bad" }, null, "nope"],
  temperatures: { cpuC: 64.5 } });
  assert.deepEqual(h.gpus, [gpu, { index: 1, name: "xy", vendor: "other", utilization: null, memoryUsedMb: null, memoryTotalMb: null, temperatureC: null, powerW: null }]);
  assert.deepEqual(h.temperatures, { cpuC: 64.5 });
  const many = fleet.summarizeHealth({ gpus: Array.from({ length: 40 }, (_, i) => ({ ...gpu, index: i })) });
  assert.equal(many.gpus.length, fleet.MAX_GPUS);
  assert.deepEqual(fleet.summarizeHealth({ gpus: "x", temperatures: { cpuC: "70" } }).temperatures, { cpuC: null });
  const o = fleet.summarizeOverview({ gpus: [gpu], temperatures: { cpuC: 55 } }, "2026-12-11T10:00:00.000Z");
  assert.deepEqual([o.gpus, o.temperatures], [[gpu], { cpuC: 55 }]);
  assert.deepEqual(fleet.hardwareMetrics(h), { gpuTempMax: 71, gpuUtilMax: 37, gpuMemPct: 41.7, cpuTemp: 64.5 });
  assert.deepEqual(fleet.hardwareMetrics(null), { gpuTempMax: null, gpuUtilMax: null, gpuMemPct: null, cpuTemp: null });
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
  assert.ok(items.every((i) => i.kind === "agent"));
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
  const sid = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  for (const [m, p] of [["POST", `/api/devices/${id}/terminal`], ["GET", `/api/devices/${id}/terminal/${sid}`],
    ["POST", `/api/devices/${id}/terminal/${sid}/input`], ["POST", `/api/devices/${id}/terminal/${sid}/resize`],
    ["DELETE", `/api/devices/${id}/terminal/${sid}`], ["GET", `/api/devices/${id}/files`],
    ["GET", `/api/devices/${id}/files/content`], ["PUT", `/api/devices/${id}/files/content`],
    ["POST", `/api/devices/${id}/files/mkdir`], ["POST", `/api/devices/${id}/files/move`],
    ["POST", `/api/devices/${id}/files/delete`]] as const) {
    assert.equal(centerMayAccess(m, p), true, `Terminal/Files: ${m} ${p}`);
  }
  assert.equal(centerMayAccess("PUT", `/api/devices/${id}/terminal`), false);
  assert.equal(centerMayAccess("GET", `/api/devices/${id}/containers`), true);
  assert.equal(centerMayAccess("GET", `/api/devices/${id}/sandboxes`), true);
  assert.equal(centerMayAccess("POST", `/api/devices/${id}/sandboxes`), true);
  assert.equal(centerMayAccess("GET", `/api/devices/${id}/sandboxes/storage`), true);
  assert.equal(centerMayAccess("POST", `/api/devices/${id}/sandboxes/${id}/reset`), true);
  assert.equal(centerMayAccess("POST", `/api/devices/${id}/sandboxes/${id}/exec`), false);
  assert.equal(centerMayAccess("PUT", `/api/sandboxes/${id}/autonomy`), true);
  assert.equal(centerMayAccess("DELETE", `/api/sandboxes/${id}/autonomy`), false);
  assert.equal(centerMayAccess("GET", `/api/devices/${id}/containers/logs`), true);
  assert.equal(centerMayAccess("POST", `/api/devices/${id}/containers/action`), true);
  assert.equal(centerMayAccess("POST", `/api/devices/${id}/containers`), false);
  assert.equal(centerMayAccess("GET", `/api/devices/${id}/containers/action`), false);
  const sshT = "ssh-0123456789abcdef01234567";
  for (const [m, p] of [["GET", "containers"], ["GET", "containers/logs"], ["POST", "containers/action"],
    ["GET", "services"], ["GET", "services/logs"], ["POST", "services/action"]] as const) {
    assert.equal(centerMayAccess(m, `/api/ssh-targets/${sshT}/${p}`), true, `SSH ${m} ${p}`);
  }
  assert.equal(centerMayAccess("DELETE", `/api/ssh-targets/${sshT}/containers`), false);
  assert.equal(centerMayAccess("GET", `/api/devices/${id}/services`), true);
  assert.equal(centerMayAccess("GET", `/api/devices/${id}/services/logs`), true);
  assert.equal(centerMayAccess("POST", `/api/devices/${id}/services/action`), true);
  assert.equal(centerMayAccess("POST", `/api/devices/${id}/services`), false);
  assert.equal(centerMayAccess("GET", `/api/devices/${id}/services/action`), false);
  assert.equal(centerMayAccess("POST", `/api/devices/${id}/services/logs`), false);
  const ssh = "ssh-0123456789abcdef01234567";
  for (const [m, p] of [["GET", `/api/devices/${id}/command-allowlist`], ["POST", `/api/devices/${id}/command-allowlist`],
    ["DELETE", `/api/devices/${id}/command-allowlist/${sid}`], ["GET", `/api/ssh-targets/${ssh}/command-allowlist`],
    ["POST", `/api/ssh-targets/${ssh}/command-allowlist`], ["DELETE", `/api/ssh-targets/${ssh}/command-allowlist/${sid}`]] as const) {
    assert.equal(centerMayAccess(m, p), true, `allowlist: ${m} ${p}`);
  }
  assert.equal(centerMayAccess("DELETE", `/api/devices/${id}/command-allowlist`), false);
});

test("SSH servers: overview numbers, offline computers and a 30 s cache", async () => {
  fleet.resetFleetCache();
  const h = fleet.summarizeOverview({
    hostname: "db-1", os: "Ubuntu 24.04 LTS", uptimeSecs: 7200, load: [0.5, 0.4, 0.3], cpus: 2, cpuPercent: 31.5,
    memTotalKb: 4_000_000, memAvailableKb: 1_000_000, swapTotalKb: 1_000_000, swapFreeKb: 750_000,
    disks: [{ mount: "/boot", sizeKb: 500_000, usedKb: 400_000, availKb: 100_000 },
      { mount: "/", sizeKb: 100_000_000, usedKb: 40_000_000, availKb: 60_000_000 }],
    processes: 140, zombies: 0,
  }, "2026-12-11T10:00:00.000Z");
  assert.equal(h.cpuPercent, 31.5);
  assert.equal(h.memoryPercent, 75);
  assert.equal(h.memoryTotalBytes, 4_096_000_000);
  assert.equal(h.diskMount, "/");
  assert.equal(h.diskPercent, 40);
  assert.equal(h.swapPercent, 25);
  assert.equal(h.load5, 0.4);
  assert.equal(h.osVersion, "Ubuntu 24.04 LTS");
  assert.equal(h.networkReceivedBytes, null, "no network counters over SSH");
  assert.equal(h.observedAt, "2026-12-11T10:00:00.000Z");
  const empty = fleet.summarizeOverview(null, "x");
  assert.equal(empty.cpuCount, null);
  assert.equal(empty.memoryPercent, null);

  let calls = 0;
  let now = 5_000_000;
  const deps = {
    targets: async () => [
      { target_id: "ssh-a", name: "db", center_name: "Laptop", online: true },
      { target_id: "ssh-b", name: "web", center_name: "Laptop", online: true },
      { target_id: "ssh-c", name: "old", center_name: "Desktop", online: false },
    ],
    overview: async (id: string) => {
      calls++;
      return id === "ssh-a" ? { ok: true as const, data: { cpuPercent: 5 } } : { ok: false as const, error: "ssh_failed" };
    },
    now: () => now,
  };
  const items = await fleet.sshFleetHealth("org:user", deps);
  assert.deepEqual(items.map((i) => [i.kind, i.status, i.via]),
    [["ssh", "online", "Laptop"], ["ssh", "unresponsive", "Laptop"], ["ssh", "offline", "Desktop"]]);
  assert.equal(items[0]!.health!.cpuPercent, 5);
  assert.equal(items[1]!.error, "ssh_failed");
  assert.equal(calls, 2, "no overview for a computer that is offline");
  assert.ok(items.every((i) => i.canEndProcesses === false && i.update === null));
  now += 20_000;
  await fleet.sshFleetHealth("org:user", deps);
  assert.equal(calls, 2, "cached for 30 s");
  await fleet.sshFleetHealth("org:other", deps);
  assert.equal(calls, 4, "per person: SSH servers are personal");
});
