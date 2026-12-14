import test from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
const { sampleRound, newSamplerState, failedServices, containerStates, limiter, sampleIntervalMs, deepSlot } = await import("./alert-sampler.js");
import type { SamplerDeps, SampleRow, AlertChange, OverrideRow, OpenEventRow, SamplerSshTarget } from "./alert-sampler.js";

const ORG_A = "00000000-0000-4000-8000-00000000000a";
const ORG_B = "00000000-0000-4000-8000-00000000000b";

function device(id: string, org: string, platform = "linux") {
  return { id, organization_id: org, name: `dev-${id.slice(-2)}`, platform, agent_version: "1.0.1", capabilities: [], root_capable: false, last_seen_at: null };
}

function health(disk: number, hw?: { gpuTemp?: number; cpuTemp?: number }) {
  return { cpu: { usagePercent: 10 }, memory: { usedPercent: 20 }, disks: [{ mount: "/", totalBytes: 50e9, usedPercent: disk }],
    ...(hw?.gpuTemp !== undefined ? { gpus: [
      { index: 0, name: "RTX", vendor: "nvidia", utilization: 50, memoryUsedMb: 2048, memoryTotalMb: 8192, temperatureC: hw.gpuTemp, powerW: 100 },
      { index: 1, name: "RTX", vendor: "nvidia", utilization: 90, memoryUsedMb: 6144, memoryTotalMb: 8192, temperatureC: 40, powerW: 80 },
    ] } : {}),
    ...(hw?.cpuTemp !== undefined ? { temperatures: { cpuC: hw.cpuTemp } } : {}) };
}

function fake(options: {
  devices?: ReturnType<typeof device>[];
  online?: string[];
  ssh?: SamplerSshTarget[];
  disk?: Record<string, number>;
  hw?: Record<string, { gpuTemp?: number; cpuTemp?: number }>;
  fail?: string[];
  latencyMs?: number;
  overrides?: OverrideRow[];
  locked?: boolean;
  concurrency?: number;
} = {}) {
  const calls: Array<{ id: string; kind: string }> = [];
  const samples: SampleRow[] = [];
  const readAges: Array<number | undefined> = [];
  const opened: AlertChange[] = [];
  const resolved: AlertChange[] = [];
  const escalated: AlertChange[] = [];
  const notified: AlertChange[][] = [];
  const open: OpenEventRow[] = [];
  let active = 0, maxActive = 0, released = 0;
  const deps: SamplerDeps = {
    lock: async () => options.locked ? null : { release: async () => { released++; } },
    devices: async () => options.devices ?? [],
    sshTargets: async () => options.ssh ?? [],
    online: async (ids) => new Set(ids.filter((id) => (options.online ?? ids).includes(id))),
    agentRequest: async (id, action) => {
      calls.push({ id, kind: action.kind });
      active++; maxActive = Math.max(maxActive, active);
      try {
        if (options.latencyMs) await new Promise((r) => setTimeout(r, options.latencyMs));
        if (options.fail?.includes(id)) throw new Error("boom");
        if (action.kind === "health_snapshot") return health(options.disk?.[id] ?? 40, options.hw?.[id]);
        if (action.kind === "service_list") return { items: [{ unit: "a.service", activeState: "failed" }, { unit: "b.service", activeState: "active" }] };
        if (action.kind === "docker_containers_list") return { dockerInstalled: true, daemons: [{ daemon: "system", error: "", containers: [{ name: "web", state: "running", status: "Up 1 hour" }] }] };
        if (action.kind === "server_overview") return { zombies: 3 };
        throw new Error("unexpected " + action.kind);
      } finally {
        active--;
      }
    },
    sshCall: async (target, tool) => {
      calls.push({ id: target.target_id, kind: tool });
      if (tool === "server_overview") return { ok: true, data: { cpuPercent: 5, memTotalKb: 1000, memAvailableKb: 500, disks: [{ mount: "/", sizeKb: 2e6, usedKb: 1.9e6 }], zombies: 30 } };
      if (tool === "service_list") return { ok: true, data: { items: [] } };
      return { ok: false, error: "unsupported" };
    },
    store: {
      lastOnline: async () => [],
      overrides: async () => options.overrides ?? [],
      openEvents: async () => open,
      insertSamples: async (rows, readSecondsAgo) => { samples.push(...rows); readAges.push(readSecondsAgo); },
      open: async (target, t) => {
        const change: AlertChange = { ...target, id: `e${opened.length}`, rule: t.rule, subject: t.subject, severity: t.severity, state: "open", message: t.message, value: t.value };
        opened.push(change);
        open.push({ organization_id: target.organizationId, device_id: target.deviceId, ssh_target_id: target.sshTargetId, rule: t.rule, subject: t.subject });
        return change;
      },
      escalate: async (target, t) => {
        const row = open.find((o) => o.rule === t.rule && o.subject === t.subject && (o.device_id ?? o.ssh_target_id) === (target.deviceId ?? target.sshTargetId));
        if (!row) return null;
        const change: AlertChange = { ...target, id: "x", rule: t.rule, subject: t.subject, severity: "critical", state: "open", message: t.message, value: t.value };
        escalated.push(change);
        return change;
      },
      resolve: async (target, t) => {
        const i = open.findIndex((o) => o.rule === t.rule && o.subject === t.subject && (o.device_id ?? o.ssh_target_id) === (target.deviceId ?? target.sshTargetId));
        if (i < 0) return null;
        open.splice(i, 1);
        const change: AlertChange = { ...target, id: "r", rule: t.rule, subject: t.subject, severity: "critical", state: "resolved", message: "", value: t.value };
        resolved.push(change);
        return change;
      },
    },
    notify: async (changes) => { notified.push(changes); },
    now: () => Date.now(),
    log: () => {},
    concurrency: options.concurrency ?? 16,
  };
  return { deps, calls, samples, readAges, opened, resolved, escalated, notified, open, stats: () => ({ maxActive, released }) };
}

const id = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;

test("a round asks only online devices, writes one sample per target and releases the lock", async () => {
  const f = fake({ devices: [device(id(1), ORG_A), device(id(2), ORG_A), device(id(3), ORG_B)], online: [id(1), id(3)] });
  const r = await sampleRound(f.deps, newSamplerState(), { deep: false });
  assert.equal(r.skipped, false);
  assert.equal(r.devices, 3);
  assert.deepEqual(f.calls.map((c) => c.id).sort(), [id(1), id(3)]);
  assert.equal(f.samples.length, 3);
  const offline = f.samples.find((s) => s.deviceId === id(2))!;
  assert.deepEqual([offline.online, offline.cpu, offline.disk], [false, null, null]);
  const s1 = f.samples.find((s) => s.deviceId === id(1))!;
  assert.deepEqual([s1.organizationId, s1.online, s1.cpu, s1.mem, s1.disk, s1.diskMount], [ORG_A, true, 10, 20, 40, "/"]);
  assert.equal(f.stats().released, 1);
});

test("GPU and CPU temperatures are sampled; gpu_temp_high opens as a warning, becomes critical at 95 °C and resolves below 80", async () => {
  const hw: Record<string, { gpuTemp?: number; cpuTemp?: number }> = { [id(1)]: { gpuTemp: 86, cpuTemp: 70 } };
  const f = fake({ devices: [device(id(1), ORG_A), device(id(2), ORG_A)], hw });
  const state = newSamplerState();
  await sampleRound(f.deps, state, { deep: false });
  const s1 = f.samples.find((s) => s.deviceId === id(1))!;
  assert.deepEqual([s1.gpuTempMax, s1.gpuUtilMax, s1.gpuMemPct, s1.cpuTemp], [86, 90, 75, 70]);
  const s2 = f.samples.find((s) => s.deviceId === id(2))!;
  assert.deepEqual([s2.gpuTempMax, s2.gpuUtilMax, s2.gpuMemPct, s2.cpuTemp], [null, null, null, null], "no GPU: nulls");
  assert.equal(f.opened.length, 0, "3 samples in a row are needed");
  await sampleRound(f.deps, state, { deep: false });
  await sampleRound(f.deps, state, { deep: false });
  assert.deepEqual(f.opened.map((o) => [o.rule, o.severity, o.value, o.message]), [["gpu_temp_high", "warning", 86, "GPU sıcaklığı 86 °C"]]);
  hw[id(1)] = { gpuTemp: 96, cpuTemp: 70 };
  await sampleRound(f.deps, state, { deep: false });
  assert.deepEqual(f.escalated.map((o) => [o.rule, o.severity, o.value, o.message]), [["gpu_temp_high", "critical", 96, "GPU sıcaklığı 96 °C"]]);
  await sampleRound(f.deps, state, { deep: false });
  assert.equal(f.escalated.length, 1, "escalated once");
  hw[id(1)] = { gpuTemp: 82, cpuTemp: 70 };
  await sampleRound(f.deps, state, { deep: false });
  assert.equal(f.resolved.length, 0, "82 °C is not below 80");
  hw[id(1)] = { gpuTemp: 79, cpuTemp: 70 };
  await sampleRound(f.deps, state, { deep: false });
  assert.deepEqual(f.resolved.map((r) => [r.rule, r.value]), [["gpu_temp_high", 79]]);
});

test("cpu_temp_high follows its per-device override", async () => {
  const overrides: OverrideRow[] = [{ organization_id: ORG_A, device_id: id(1), ssh_target_id: null, rule: "cpu_temp_high", enabled: null, threshold: 60, clear_below: null, samples: 1 }];
  const hw: Record<string, { gpuTemp?: number; cpuTemp?: number }> = { [id(1)]: { cpuTemp: 65 }, [id(2)]: { cpuTemp: 65 } };
  const f = fake({ devices: [device(id(1), ORG_A), device(id(2), ORG_A)], hw, overrides });
  const state = newSamplerState();
  await sampleRound(f.deps, state, { deep: false });
  assert.deepEqual(f.opened.map((o) => [o.deviceId, o.rule, o.severity, o.message]), [[id(1), "cpu_temp_high", "warning", "İşlemci sıcaklığı 65 °C"]]);
  hw[id(1)] = { cpuTemp: 54 };
  await sampleRound(f.deps, state, { deep: false });
  assert.deepEqual(f.resolved.map((r) => r.rule), ["cpu_temp_high"], "resolves below threshold - 5");
});

test("another instance holds the lock: the round is skipped", async () => {
  const f = fake({ devices: [device(id(1), ORG_A)], locked: true });
  const r = await sampleRound(f.deps, newSamplerState());
  assert.equal(r.skipped, true);
  assert.equal(f.calls.length, 0);
  assert.equal(f.samples.length, 0);
});

test("a failing device does not fail the round; it is sampled as online without numbers", async () => {
  const f = fake({ devices: [device(id(1), ORG_A), device(id(2), ORG_A)], fail: [id(1)] });
  const r = await sampleRound(f.deps, newSamplerState(), { deep: true });
  assert.equal(r.skipped, false);
  const failed = f.samples.find((s) => s.deviceId === id(1))!;
  assert.deepEqual([failed.online, failed.cpu], [true, null]);
});

test("overrides apply per target: threshold 1 % opens disk_full in one round, then it resolves", async () => {
  const overrides: OverrideRow[] = [{ organization_id: ORG_A, device_id: id(1), ssh_target_id: null, rule: "disk_full", enabled: null, threshold: 1, clear_below: null, samples: 1 }];
  const f = fake({ devices: [device(id(1), ORG_A), device(id(2), ORG_A)], overrides });
  const state = newSamplerState();
  const r = await sampleRound(f.deps, state, { deep: false });
  assert.equal(r.opened, 1);
  assert.deepEqual([f.opened[0]!.deviceId, f.opened[0]!.rule, f.opened[0]!.name], [id(1), "disk_full", "dev-01"]);
  assert.equal(f.notified[0]!.length, 1);
  overrides[0]!.threshold = 99;
  overrides[0]!.clear_below = 98;
  const r2 = await sampleRound(f.deps, state, { deep: false });
  assert.equal(r2.resolved, 1);
  assert.equal(f.resolved[0]!.rule, "disk_full");
});

test("every 5 minutes each target's services, containers and zombies are read (Linux), services only on Windows and macOS, spread over the rounds", async () => {
  const devices = [device(id(1), ORG_A, "linux"), device(id(2), ORG_A, "windows"), device(id(3), ORG_A, "macos"), device(id(4), ORG_A, "android")];
  const f = fake({ devices });
  const state = newSamplerState();
  const perRound: number[] = [];
  for (let i = 0; i < 5; i++) perRound.push((await sampleRound(f.deps, state)).deepChecked);
  const kinds = (d: string) => f.calls.filter((c) => c.id === d && c.kind !== "health_snapshot").map((c) => c.kind).sort();
  assert.deepEqual(kinds(id(1)), ["docker_containers_list", "server_overview", "service_list"]);
  assert.deepEqual(kinds(id(2)), ["service_list"]);
  assert.deepEqual(kinds(id(3)), ["service_list"]);
  assert.deepEqual(kinds(id(4)), []);
  assert.equal(perRound.reduce((a, b) => a + b, 0), 4, "each device once in five rounds");
  for (const d of devices) assert.equal(deepSlot(d.id), [0, 1, 2, 3, 4].find((r) => perRound[r]! > 0 && deepSlot(d.id) === r));
  f.calls.length = 0;
  await sampleRound(f.deps, state, { deep: false });
  assert.ok(f.calls.every((c) => c.kind === "health_snapshot"), "deep: false skips them");
  f.calls.length = 0;
  await sampleRound(f.deps, state, { deep: true });
  assert.equal(f.calls.filter((c) => c.kind === "service_list").length, 3, "deep: true reads every target");
});

test("SSH servers: overview each round as their owner, services/containers in the 5-minute pass, never contacted while the computer is off", async () => {
  const ssh: SamplerSshTarget[] = [
    { organization_id: ORG_A, user_id: "u1", target_id: "ssh-aaaaaaaaaaaaaaaaaaaaaaaa", name: "web1", center_name: "laptop", online: true },
    { organization_id: ORG_A, user_id: "u2", target_id: "ssh-bbbbbbbbbbbbbbbbbbbbbbbb", name: "web2", center_name: "pc", online: false },
  ];
  const f = fake({ ssh });
  const r = await sampleRound(f.deps, newSamplerState(), { deep: true });
  assert.equal(r.sshTargets, 2);
  assert.deepEqual(f.calls.map((c) => `${c.id}:${c.kind}`).sort(), [
    "ssh-aaaaaaaaaaaaaaaaaaaaaaaa:docker_containers_list", "ssh-aaaaaaaaaaaaaaaaaaaaaaaa:server_overview",
    "ssh-aaaaaaaaaaaaaaaaaaaaaaaa:service_list"]);
  const s = f.samples.find((x) => x.sshTargetId === "ssh-aaaaaaaaaaaaaaaaaaaaaaaa")!;
  assert.equal(s.disk, 95);
  // 30 zombies from the overview: zombies opens; disk 95 needs a second sample.
  assert.deepEqual(f.opened.map((o) => o.rule), ["zombies"]);
  assert.equal(f.samples.find((x) => x.sshTargetId === "ssh-bbbbbbbbbbbbbbbbbbbbbbbb")!.online, false);
});

test("the global concurrency limit holds across workspaces", async () => {
  const devices = Array.from({ length: 40 }, (_, i) => device(id(i), i % 2 ? ORG_A : ORG_B));
  const f = fake({ devices, latencyMs: 20, concurrency: 4 });
  await sampleRound(f.deps, newSamplerState(), { deep: true });
  assert.equal(f.stats().maxActive, 4);
  const lim = limiter(2);
  let active = 0, peak = 0;
  await Promise.all(Array.from({ length: 6 }, () => lim(async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 5)); active--; })));
  assert.equal(peak, 2);
});

test("service and container replies are read defensively", () => {
  assert.deepEqual(failedServices({ items: [{ unit: "x.service", activeState: "failed" }, { unit: "y", activeState: "active" }, null] }), ["x.service"]);
  assert.equal(failedServices({}), undefined);
  assert.deepEqual(containerStates({ dockerInstalled: false }), []);
  assert.equal(containerStates({ daemons: [{ daemon: "system", error: "permission denied", containers: [] }] }), undefined, "a daemon that did not answer keeps the old state");
  assert.deepEqual(containerStates({ daemons: [{ daemon: "u1000", error: "", containers: [{ name: "/api", state: "exited", status: "Exited (2) 1 minute ago" }, { name: "db", state: "running", status: "Up 2 hours (unhealthy)" }] }] }), [
    { name: "api@u1000", state: "exited", exitCode: 2, unhealthy: false },
    { name: "db@u1000", state: "running", exitCode: null, unhealthy: true },
  ]);
  assert.equal(sampleIntervalMs("10"), 30_000, "at least 30 s");
  assert.equal(sampleIntervalMs(undefined), 60_000);
  assert.equal(sampleIntervalMs("120"), 120_000);
});


test("samples are stamped with when the round started reading, not when they were stored", async () => {
  // A remediation's metric_below check counts samples after its steps finished:
  // a reading taken before that must not look newer because the round (its
  // 5-minute checks, slow devices) stored it later.
  const f = fake({ devices: [device(id(1), ORG_A)], online: [id(1)], latencyMs: 60 });
  await sampleRound(f.deps, newSamplerState(), { deep: true });
  assert.equal(f.readAges.length, 1);
  const age = f.readAges[0]!;
  assert.ok(age >= 0.1, `the reading is at least the round's duration old (${age} s)`);
  assert.ok(age < 5, `and not more (${age} s)`);
});

test("pre-sign-in presence: a booted device is not offline, resolves an open offline alert and feeds the disk rule", async () => {
  const presence = { presence_at: null as Date | null, presence_booted_at: new Date(), presence_metrics: {
    cpuPercent: 5, memUsedBytes: 1e9, memTotalBytes: 4e9, disks: [{ mount: "C:\\", usedBytes: 97e9, totalBytes: 100e9 }] } };
  const dev = { ...device(id(1), ORG_A, "windows"), ...presence };
  const online = [id(1)];
  const f = fake({ devices: [dev], online });
  f.deps.online = async (ids) => new Set(ids.filter((x) => online.includes(x)));
  const state = newSamplerState();
  await sampleRound(f.deps, state, { deep: false });
  // The agent goes away (the user signed out) and nothing reports: offline after 2 samples.
  online.length = 0;
  await sampleRound(f.deps, state, { deep: false });
  await sampleRound(f.deps, state, { deep: false });
  assert.deepEqual(f.opened.map((o) => o.rule), ["offline"]);
  // The helper reports: "booted" resolves the offline alert like a reconnect.
  dev.presence_at = new Date();
  await sampleRound(f.deps, state, { deep: false });
  assert.deepEqual(f.resolved.map((r) => r.rule), ["offline"]);
  const s = f.samples.at(-1)!;
  assert.deepEqual([s.online, s.cpu, s.mem, s.disk, s.diskMount], [false, 5, 25, 97, "C:\\"], "stored as not connected, with the helper's numbers");
  // Staying booted: no new offline alert; the disk rule (3 samples at >= 90 %) opens on the helper's numbers.
  await sampleRound(f.deps, state, { deep: false });
  await sampleRound(f.deps, state, { deep: false });
  assert.deepEqual(f.opened.map((o) => o.rule), ["offline", "disk_full"]);
  assert.equal(f.calls.filter((c) => c.id === id(1)).length, 1, "a booted device is never contacted");
});

test("pre-sign-in presence: a device that boots and reports before ever connecting raises no offline alert", async () => {
  const dev = { ...device(id(2), ORG_A, "windows"), presence_at: new Date(), presence_booted_at: null, presence_metrics: null };
  const f = fake({ devices: [dev], online: [] });
  const state = newSamplerState();
  for (let i = 0; i < 4; i++) await sampleRound(f.deps, state, { deep: false });
  assert.equal(f.opened.length, 0);
  // A stale report (older than 3 minutes): offline again; the device was "on", so the rule opens.
  dev.presence_at = new Date(Date.now() - 4 * 60_000);
  await sampleRound(f.deps, state, { deep: false });
  await sampleRound(f.deps, state, { deep: false });
  assert.deepEqual(f.opened.map((o) => o.rule), ["offline"]);
});
