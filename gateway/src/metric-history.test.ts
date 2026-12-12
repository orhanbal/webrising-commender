import test from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ??= "unit-test-control-key-0123456789-0123456789";
process.env.APPROVAL_SIGNING_SECRET ??= "unit-test-approval-secret-0123456789-01234";
const mh = await import("./metric-history.js");
const { listedTools } = await import("./mcp.js");
const { centerMayAccess } = await import("./center-link.js");
const { localTools } = await import("./local-tools.js");
const { sampleRound, newSamplerState } = await import("./alert-sampler.js");
import type { AggRow, RawSample } from "./metric-history.js";
import type { Principal } from "./auth.js";
import type { SamplerDeps } from "./alert-sampler.js";

const ORG = "00000000-0000-4000-8000-00000000000a";
const DEV = "00000000-0000-4000-9000-000000000001";
const SSH = "ssh-0123456789abcdef01234567";
const NOW = Date.parse("2026-12-12T12:34:56Z");
const viewer: Principal = { organizationId: ORG, actor: "user:v", role: "viewer", global: false, authKind: "session", userId: "u" };

const sample = (at: number, online: boolean, cpu: number | null, extra: Partial<RawSample> = {}): RawSample =>
  ({ at: new Date(at), online, cpu, mem: cpu === null ? null : cpu / 2, disk: 50, load1: 1, swap: 0, ...extra });

test("range picks the fixed resolution; unknown ranges are refused, none is 24h", () => {
  assert.equal(mh.parseRange(undefined), "24h");
  assert.equal(mh.parseRange(""), "24h");
  assert.equal(mh.parseRange("7d"), "7d");
  assert.equal(mh.parseRange("2d"), null);
  assert.equal(mh.parseRange("1H"), null);
  const steps = Object.fromEntries(mh.METRIC_RANGES.map((r) => [r, [mh.RANGE_PLAN[r].stepSeconds, mh.RANGE_PLAN[r].source]]));
  assert.deepEqual(steps, {
    "1h": [60, "raw"], "6h": [60, "raw"], "24h": [300, "raw"], "7d": [3600, "hourly"],
    "30d": [21600, "hourly"], "90d": [86400, "daily"], "1y": [86400, "daily"],
  });
});

test("buckets are aligned to UTC", () => {
  assert.equal(new Date(mh.binStart(NOW, 300)).toISOString(), "2026-12-12T12:30:00.000Z");
  assert.equal(new Date(mh.binStart(NOW, 3600)).toISOString(), "2026-12-12T12:00:00.000Z");
  assert.equal(new Date(mh.binStart(NOW, 21600)).toISOString(), "2026-12-12T12:00:00.000Z");
  assert.equal(new Date(mh.binStart(NOW - 7 * 3600_000, 21600)).toISOString(), "2026-12-12T00:00:00.000Z");
  assert.equal(new Date(mh.binStart(NOW, 86400)).toISOString(), "2026-12-12T00:00:00.000Z");
});

test("merging: offline samples count only in samples, averages ignore nulls, maxima are max of maxima", () => {
  const t0 = Date.parse("2026-12-12T12:00:00Z");
  const rows = [
    sample(t0, true, 10), sample(t0 + 60_000, true, 30), sample(t0 + 120_000, false, 99), sample(t0 + 180_000, true, null),
  ].map(mh.aggFromSample);
  const [b] = mh.mergeBuckets(rows, 300);
  assert.equal(b!.samples, 4);
  assert.equal(b!.online, 3);
  assert.equal(b!.cpu_avg, 20);
  assert.equal(b!.cpu_max, 30);
  const p = mh.pointFromAgg(b!);
  assert.equal(p.online, 0.75);
  assert.equal(p.cpu, 20);
  assert.equal(p.cpuMax, 30);
  assert.equal(p.gpuTemp, null);
});

test("merging rollups weights averages by online samples", () => {
  const base = { cpu_max: null, mem_avg: null, mem_max: null, disk_max: null, load1_avg: null, load1_max: null, swap_max: null,
    gpu_temp_max: null, gpu_util_avg: null, gpu_util_max: null, gpu_mem_max: null, cpu_temp_avg: null, cpu_temp_max: null };
  const h = (hour: number, samples: number, online: number, cpu: number | null, max: number | null): AggRow =>
    ({ ...base, t: Date.parse(`2026-12-12T0${hour}:00:00Z`), samples, online, cpu_avg: cpu, cpu_max: max });
  const [six] = mh.mergeBuckets([h(0, 60, 60, 10, 20), h(1, 60, 20, 50, 90), h(2, 60, 0, null, null)], 21600);
  assert.equal(six!.samples, 180);
  assert.equal(six!.online, 80);
  assert.equal(six!.cpu_avg, (10 * 60 + 50 * 20) / 80);
  assert.equal(six!.cpu_max, 90);
  assert.equal(mh.pointFromAgg(six!).online, 0.44);
});

test("values are rounded to 1 decimal; series lists only metrics with a value", () => {
  assert.equal(mh.round1(12.345), 12.3);
  assert.equal(mh.round1(12.35 + 1e-9), 12.4);
  assert.equal(mh.round1(null), null);
  const pts = mh.mergeBuckets([sample(NOW, true, 33.333, { gpu_temp_max: 71.26, swap: null })].map(mh.aggFromSample), 60).map(mh.pointFromAgg);
  assert.equal(pts[0]!.cpu, 33.3);
  assert.equal(pts[0]!.gpuTemp, 71.3);
  assert.deepEqual(mh.seriesOf(pts), ["cpu", "mem", "disk", "load1", "gpuTemp"]);
});

test("buckets without samples are omitted; a gap is two points more than 1.5 steps apart", () => {
  const t0 = Date.parse("2026-12-12T10:00:00Z");
  const rows = [0, 1, 2, 10, 11].map((m) => mh.aggFromSample(sample(t0 + m * 300_000, true, 5)));
  const pts = mh.mergeBuckets(rows, 300).map(mh.pointFromAgg);
  assert.equal(pts.length, 5);
  assert.deepEqual(mh.gapAfter(pts, 300), [2]);
});

/** A fake database: raw samples and rollups in memory, filtered like the SQL. */
function fakeQuery(data: { samples?: RawSample[]; hourly?: Record<string, unknown>[]; daily?: Record<string, unknown>[]; devices?: any[] }) {
  const calls: string[] = [];
  const query = async (text: string, values: unknown[] = []) => {
    calls.push(text);
    if (text.includes("from devices")) {
      const rows = (data.devices ?? []).filter((d) => d.id === values[0] && d.organization_id === values[1]);
      return { rows, rowCount: rows.length };
    }
    const from = (values[2] as Date).getTime();
    const to = (values[3] as Date).getTime();
    if (text.includes("from device_metric_samples")) {
      const rows = (data.samples ?? []).filter((s) => { const t = (s.at as Date).getTime(); return t >= from && t <= to; });
      return { rows, rowCount: rows.length };
    }
    const src = text.includes("'1h'") ? data.hourly ?? [] : data.daily ?? [];
    const rows = src.filter((r) => { const t = (r.bucket as Date).getTime(); return t >= from && t <= to; });
    return { rows, rowCount: rows.length };
  };
  return { query, calls };
}

test("24h: 5-minute buckets of raw samples; 1h: 1-minute points", async () => {
  const samples: RawSample[] = [];
  for (let m = 0; m < 30; m++) samples.push(sample(NOW - m * 60_000, true, m));
  samples.push(sample(NOW - 2 * 86_400_000, true, 1)); // outside every raw range
  const f = fakeQuery({ samples });
  const day = await mh.readMetricHistory(f.query, ORG, { kind: "device", id: DEV, name: "a" }, "24h", NOW);
  assert.equal(day.stepSeconds, 300);
  assert.equal(day.to, new Date(NOW).toISOString());
  assert.equal(day.from, new Date(NOW - 86_400_000).toISOString());
  assert.equal(day.points.length, 6); // 12:05:56-12:34:56: 12:05 … 12:30
  assert.ok(day.points.every((p) => Date.parse(p.t) % 300_000 === 0));
  const hour = await mh.readMetricHistory(f.query, ORG, { kind: "device", id: DEV, name: "a" }, "1h", NOW);
  assert.equal(hour.stepSeconds, 60);
  assert.equal(hour.points.length, 30);
  assert.equal(hour.points.at(-1)!.cpu, 0);
});

test("7d: hourly rollups, then the latest rolled-up hour and later ones from raw samples", async () => {
  const hourStart = mh.binStart(NOW, 3600);
  const roll = (h: number, cpu: number) => ({ bucket: new Date(hourStart - h * 3600_000), samples: 60, online_samples: 60, cpu_avg: cpu, cpu_max: cpu });
  // Rolled up until two hours ago (that hour partially); raw samples for the last 2.5 hours.
  const hourly = [roll(5, 10), roll(4, 10), roll(3, 10), roll(2, 999)];
  const samples: RawSample[] = [];
  for (let m = 0; m < 150; m++) samples.push(sample(NOW - m * 60_000, true, 40));
  const f = fakeQuery({ hourly, samples });
  const week = await mh.readMetricHistory(f.query, ORG, { kind: "device", id: DEV, name: "a" }, "7d", NOW);
  assert.equal(week.stepSeconds, 3600);
  assert.deepEqual(week.points.map((p) => p.cpu), [10, 10, 10, 40, 40, 40]);
  assert.equal(week.points.at(-1)!.t, new Date(hourStart).toISOString());
  const month = await mh.readMetricHistory(f.query, ORG, { kind: "device", id: DEV, name: "a" }, "30d", NOW);
  assert.equal(month.stepSeconds, 21600);
  assert.ok(month.points.length >= 1 && month.points.length <= 2);
});

test("90d and 1y read daily rollups only", async () => {
  const day = mh.binStart(NOW, 86400);
  const daily = [{ bucket: new Date(day - 100 * 86_400_000), samples: 1440, online_samples: 1440, disk_max: 70 },
    { bucket: new Date(day), samples: 700, online_samples: 350, disk_max: 72.06 }];
  const f = fakeQuery({ daily });
  const q = await mh.readMetricHistory(f.query, ORG, { kind: "ssh", id: SSH, name: "web" }, "90d", NOW);
  assert.deepEqual(q.points.map((p) => [p.disk, p.online]), [[72.1, 0.5]]);
  assert.deepEqual(q.series, ["disk"]);
  const y = await mh.readMetricHistory(f.query, ORG, { kind: "ssh", id: SSH, name: "web" }, "1y", NOW);
  assert.equal(y.points.length, 2);
  assert.ok(f.calls.every((c) => !c.includes("from device_metric_samples")));
});

test("access: viewer role, unknown range 400, foreign device and unshared SSH server 404", async () => {
  const f = fakeQuery({ devices: [{ id: DEV, organization_id: ORG, name: "pc" }] });
  const env = { query: f.query, sshTargets: async () => [{ target_id: SSH, name: "web" }], now: () => NOW };
  const ok = await mh.metricHistoryFor(viewer, { device_id: DEV }, env);
  assert.equal(ok.status, 200);
  assert.deepEqual((ok.body as any).target, { kind: "device", id: DEV, name: "pc" });
  assert.equal((ok.body as any).range, "24h");
  assert.deepEqual((ok.body as any).points, []);
  assert.deepEqual((ok.body as any).series, []);
  assert.equal(ok.deviceId, DEV);
  const bad = await mh.metricHistoryFor(viewer, { device_id: DEV, range: "2d" }, env);
  assert.equal(bad.status, 400);
  assert.equal((bad.body as any).error, "invalid_range");
  const other = await mh.metricHistoryFor({ ...viewer, organizationId: "00000000-0000-4000-8000-00000000000b" }, { device_id: DEV }, env);
  assert.equal(other.status, 404);
  const ssh = await mh.metricHistoryFor(viewer, { target: SSH, range: "7d" }, env);
  assert.equal(ssh.status, 200);
  assert.equal(ssh.sshTargetId, SSH);
  const unshared = await mh.metricHistoryFor(viewer, { target: SSH }, { ...env, sshTargets: async () => [] });
  assert.equal(unshared.status, 404);
  assert.equal((await mh.metricHistoryFor(viewer, {}, env)).status, 400);
  assert.equal((await mh.metricHistoryFor(viewer, { device_id: DEV, minutes: 5 }, env)).status, 400);
  assert.equal((await mh.metricHistoryFor(viewer, { device_id: DEV, target: SSH }, env)).status, 400);
});

test("REST routes: GET only, Center tokens allowed; ?range= passes through", () => {
  assert.deepEqual(mh.matchMetricsRoute("GET", `/api/devices/${DEV}/metrics`), { args: { device_id: DEV } });
  assert.deepEqual(mh.matchMetricsRoute("GET", `/api/ssh-targets/${SSH}/metrics`), { args: { target: SSH } });
  assert.equal(mh.matchMetricsRoute("POST", `/api/devices/${DEV}/metrics`), null);
  assert.equal(mh.matchMetricsRoute("GET", `/api/devices/${DEV}/metrics/x`), null);
  assert.ok(centerMayAccess("GET", `/api/devices/${DEV}/metrics`));
  assert.ok(centerMayAccess("GET", `/api/ssh-targets/${SSH}/metrics`));
  assert.ok(!centerMayAccess("DELETE", `/api/devices/${DEV}/metrics`));
  const args = mh.metricsRouteArgs({ args: { device_id: DEV } }, new URLSearchParams("range=30d"));
  assert.deepEqual(args, { device_id: DEV, range: "30d" });
  assert.deepEqual(mh.parseHistoryArgs(args), { kind: "device", id: DEV, range: "30d" });
});

test("metric_history is a read-only MCP tool taking device_id or target and range; not in local mode", () => {
  const tool = listedTools().find((t) => t.name === "metric_history")!;
  assert.ok(tool);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.destructiveHint, false);
  const schema = tool.inputSchema as any;
  assert.deepEqual(schema.required, []);
  assert.deepEqual(Object.keys(schema.properties).sort(), ["device_id", "range", "target"]);
  assert.deepEqual(schema.properties.range.enum, [...mh.METRIC_RANGES]);
  assert.ok(listedTools("read_only").some((t) => t.name === "metric_history"));
  assert.ok(!localTools().some((t) => t.name === "metric_history"));
});

test("the sampler runs the rollup at its first round and then every 10 minutes, inside the lock", async () => {
  let now = NOW;
  let rollups = 0;
  let locked = false;
  const deps: SamplerDeps = {
    lock: async () => { locked = true; return { release: async () => { locked = false; } }; },
    devices: async () => [], sshTargets: async () => [], online: async () => new Set(),
    agentRequest: async () => ({}), sshCall: async () => ({ ok: false, error: "x" }),
    store: { lastOnline: async () => [], overrides: async () => [], openEvents: async () => [], insertSamples: async () => {},
      open: async () => null, resolve: async () => null, escalate: async () => null },
    rollup: async () => { assert.ok(locked); rollups++; },
    now: () => now, log: () => {},
  };
  const state = newSamplerState();
  await sampleRound(deps, state);
  assert.equal(rollups, 1);
  now += 5 * 60_000;
  await sampleRound(deps, state);
  assert.equal(rollups, 1);
  now += 5 * 60_000;
  await sampleRound(deps, state);
  assert.equal(rollups, 2);
  // A failing rollup never fails the round.
  now += 10 * 60_000;
  const r = await sampleRound({ ...deps, rollup: async () => { throw new Error("db down"); } }, state);
  assert.equal(r.skipped, false);
});
