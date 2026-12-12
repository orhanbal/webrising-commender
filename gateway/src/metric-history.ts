// Metric history (P5e, INF-15): rollups of the 1-minute samples and the
// time-range API behind the apps' "Geçmiş" charts.
//
// Storage: device_metric_samples (raw, every sampling round, kept 7 days)
// and device_metric_rollups ('1h' kept 90 days, '1d' kept 400 days). The
// rollup job runs inside the alert sampler's round (one instance holds its
// lock) at the first round and then every 10 minutes: it recomputes the '1h'
// buckets of the last 3 hours from raw samples and the '1d' buckets (UTC
// days) of the last 2 days from the '1h' rows, so it is idempotent and
// catches late rows. Offline samples count in `samples` only; averages and
// maxima are over online samples and ignore nulls; merged averages are
// weighted by online samples, maxima are the max of the maxima.
//
// REST (viewer; the apps, Center tokens allowed):
//   GET /api/devices/:id/metrics?range=1h|6h|24h|7d|30d|90d|1y   (default 24h)
//   GET /api/ssh-targets/:id/metrics?range=...
// MCP: metric_history {device_id | target, range}; the same JSON.
//
// Resolution by range (fixed): 1h, 6h → 1-minute buckets of raw samples;
// 24h → 5-minute buckets of raw samples; 7d → '1h' rollups, the hours not
// yet rolled up (and the latest, possibly partial one) from raw samples;
// 30d → 6-hour buckets of the same hourly series; 90d, 1y → '1d' rollups.
// Buckets with no samples are omitted: clients draw a gap where two points
// are more than 1.5 × stepSeconds apart. Values are rounded to 1 decimal
// (online, a fraction, to 2).

import { z } from "zod";
import { roleAtLeast, type Principal } from "./auth.js";

type Query = (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;

export const METRIC_RANGES = ["1h", "6h", "24h", "7d", "30d", "90d", "1y"] as const;
export type MetricRange = typeof METRIC_RANGES[number];
export const METRIC_DEFAULT_RANGE: MetricRange = "24h";
type Source = "raw" | "hourly" | "daily";
export const RANGE_PLAN: Record<MetricRange, { seconds: number; stepSeconds: number; source: Source }> = {
  "1h": { seconds: 3_600, stepSeconds: 60, source: "raw" },
  "6h": { seconds: 6 * 3_600, stepSeconds: 60, source: "raw" },
  "24h": { seconds: 86_400, stepSeconds: 300, source: "raw" },
  "7d": { seconds: 7 * 86_400, stepSeconds: 3_600, source: "hourly" },
  "30d": { seconds: 30 * 86_400, stepSeconds: 6 * 3_600, source: "hourly" },
  "90d": { seconds: 90 * 86_400, stepSeconds: 86_400, source: "daily" },
  "1y": { seconds: 365 * 86_400, stepSeconds: 86_400, source: "daily" },
};
/** The rollup job's default windows (it runs every 10 minutes in the sampler's round: alert-sampler.ts ROLLUP_INTERVAL_MS). */
export const ROLLUP_HOURS = 3;
export const ROLLUP_DAYS = 2;
/** Series in the order the apps draw them. */
export const SERIES = ["cpu", "mem", "disk", "load1", "swap", "gpuTemp", "gpuUtil", "gpuMem", "cpuTemp"] as const;
export type SeriesName = typeof SERIES[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SSH_ID = /^ssh-[0-9a-f]{24}$/;
/** Buckets are aligned to UTC (the epoch and date_bin's origin are both midnight UTC). */
const SQL_ORIGIN = "timestamptz '2000-01-01 00:00:00+00'";

export function parseRange(value: unknown): MetricRange | null {
  if (value === undefined || value === null || value === "") return METRIC_DEFAULT_RANGE;
  return typeof value === "string" && (METRIC_RANGES as readonly string[]).includes(value) ? value as MetricRange : null;
}

/** The start (ms) of the UTC-aligned bucket of `stepSeconds` that holds `ms`. */
export function binStart(ms: number, stepSeconds: number): number {
  const step = stepSeconds * 1000;
  return Math.floor(ms / step) * step;
}

export const round1 = (v: number | null) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const round2 = (v: number) => Math.round(v * 100) / 100;

// --- aggregation ----------------------------------------------------------------------

/** One bucket in the rollup table's shape (raw samples become one each). */
export type AggRow = {
  t: number;
  samples: number;
  online: number;
  cpu_avg: number | null; cpu_max: number | null;
  mem_avg: number | null; mem_max: number | null;
  disk_max: number | null;
  load1_avg: number | null; load1_max: number | null;
  swap_max: number | null;
  gpu_temp_max: number | null;
  gpu_util_avg: number | null; gpu_util_max: number | null;
  gpu_mem_max: number | null;
  cpu_temp_avg: number | null; cpu_temp_max: number | null;
};
const AVG_FIELDS = ["cpu_avg", "mem_avg", "load1_avg", "gpu_util_avg", "cpu_temp_avg"] as const;
const MAX_FIELDS = ["cpu_max", "mem_max", "disk_max", "load1_max", "swap_max", "gpu_temp_max", "gpu_util_max", "gpu_mem_max", "cpu_temp_max"] as const;

const numOrNull = (v: unknown) => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};
const ms = (v: unknown) => (v instanceof Date ? v.getTime() : Date.parse(String(v)));

export type RawSample = { at: unknown; online: boolean; cpu: unknown; mem: unknown; disk: unknown; load1: unknown; swap: unknown;
  gpu_temp_max?: unknown; gpu_util_max?: unknown; gpu_mem_pct?: unknown; cpu_temp?: unknown };

/** A raw sample as a one-sample bucket; an offline sample carries no metrics. */
export function aggFromSample(s: RawSample): AggRow {
  const on = s.online === true;
  const v = (x: unknown) => (on ? numOrNull(x) : null);
  const cpu = v(s.cpu), mem = v(s.mem), load1 = v(s.load1), gpuUtil = v(s.gpu_util_max), cpuTemp = v(s.cpu_temp);
  return {
    t: ms(s.at), samples: 1, online: on ? 1 : 0,
    cpu_avg: cpu, cpu_max: cpu, mem_avg: mem, mem_max: mem, disk_max: v(s.disk), load1_avg: load1, load1_max: load1,
    swap_max: v(s.swap), gpu_temp_max: v(s.gpu_temp_max), gpu_util_avg: gpuUtil, gpu_util_max: gpuUtil,
    gpu_mem_max: v(s.gpu_mem_pct), cpu_temp_avg: cpuTemp, cpu_temp_max: cpuTemp,
  };
}

/** A rollup row (bucket, samples, online_samples and the metric columns). */
export function aggFromRollup(r: Record<string, unknown>): AggRow {
  const out = { t: ms(r.bucket), samples: Number(r.samples) || 0, online: Number(r.online_samples) || 0 } as AggRow;
  for (const f of AVG_FIELDS) out[f] = numOrNull(r[f]);
  for (const f of MAX_FIELDS) out[f] = numOrNull(r[f]);
  return out;
}

/** Merges rows into UTC buckets of `stepSeconds`: samples add up, averages
 *  are weighted by online samples (rows without the value left out), maxima
 *  are the max of the maxima. Sorted by bucket; empty buckets do not exist. */
export function mergeBuckets(rows: AggRow[], stepSeconds: number): AggRow[] {
  type Acc = { row: AggRow; sums: Record<string, number>; weights: Record<string, number> };
  const byBucket = new Map<number, Acc>();
  for (const r of rows) {
    if (!Number.isFinite(r.t)) continue;
    const t = binStart(r.t, stepSeconds);
    let acc = byBucket.get(t);
    if (!acc) {
      const row = { t, samples: 0, online: 0 } as AggRow;
      for (const f of AVG_FIELDS) row[f] = null;
      for (const f of MAX_FIELDS) row[f] = null;
      acc = { row, sums: {}, weights: {} };
      byBucket.set(t, acc);
    }
    acc.row.samples += r.samples;
    acc.row.online += r.online;
    for (const f of AVG_FIELDS) {
      const value = r[f];
      if (value === null) continue;
      // A row with a value but no online sample (should not happen) still counts once.
      const w = r.online > 0 ? r.online : 1;
      acc.sums[f] = (acc.sums[f] ?? 0) + value * w;
      acc.weights[f] = (acc.weights[f] ?? 0) + w;
    }
    for (const f of MAX_FIELDS) {
      const value = r[f];
      if (value === null) continue;
      const cur = acc.row[f];
      acc.row[f] = cur === null ? value : Math.max(cur, value);
    }
  }
  const out: AggRow[] = [];
  for (const acc of byBucket.values()) {
    for (const f of AVG_FIELDS) acc.row[f] = acc.weights[f] ? acc.sums[f]! / acc.weights[f]! : null;
    if (acc.row.samples > 0) out.push(acc.row);
  }
  return out.sort((a, b) => a.t - b.t);
}

export type MetricPoint = {
  t: string; online: number;
  cpu: number | null; cpuMax: number | null; mem: number | null; memMax: number | null; disk: number | null;
  load1: number | null; swap: number | null; gpuTemp: number | null; gpuUtil: number | null; gpuMem: number | null; cpuTemp: number | null;
};

export function pointFromAgg(r: AggRow): MetricPoint {
  return {
    t: new Date(r.t).toISOString(),
    online: r.samples > 0 ? round2(r.online / r.samples) : 0,
    cpu: round1(r.cpu_avg), cpuMax: round1(r.cpu_max), mem: round1(r.mem_avg), memMax: round1(r.mem_max),
    disk: round1(r.disk_max), load1: round1(r.load1_avg), swap: round1(r.swap_max), gpuTemp: round1(r.gpu_temp_max),
    gpuUtil: round1(r.gpu_util_avg), gpuMem: round1(r.gpu_mem_max), cpuTemp: round1(r.cpu_temp_avg),
  };
}

/** The series that have at least one value, in SERIES order. */
export function seriesOf(points: MetricPoint[]): SeriesName[] {
  return SERIES.filter((s) => points.some((p) => p[s] !== null));
}

/** Where a client breaks the line: between two points more than 1.5 steps apart. */
export function gapAfter(points: Array<{ t: string }>, stepSeconds: number): number[] {
  const out: number[] = [];
  for (let i = 1; i < points.length; i++) {
    if (Date.parse(points[i]!.t) - Date.parse(points[i - 1]!.t) > 1.5 * stepSeconds * 1000) out.push(i - 1);
  }
  return out;
}

// --- reading ---------------------------------------------------------------------------

export type HistoryTarget = { kind: "device" | "ssh"; id: string; name: string };
export type MetricHistory = {
  target: HistoryTarget; range: MetricRange; stepSeconds: number; from: string; to: string;
  points: MetricPoint[]; series: SeriesName[];
};

const SAMPLE_COLUMNS = "at,online,cpu,mem,disk,load1,swap,gpu_temp_max,gpu_util_max,gpu_mem_pct,cpu_temp";
const ROLLUP_COLUMNS = "bucket,samples,online_samples,cpu_avg,cpu_max,mem_avg,mem_max,disk_max,load1_avg,load1_max,swap_max," +
  "gpu_temp_max,gpu_util_avg,gpu_util_max,gpu_mem_max,cpu_temp_avg,cpu_temp_max";

function scopeOf(target: HistoryTarget) {
  return target.kind === "device" ? "device_id=$2::uuid" : "ssh_target_id=$2::text";
}

/** The history of one target the caller may see (resolved by the caller). */
export async function readMetricHistory(query: Query, organizationId: string, target: HistoryTarget, range: MetricRange, now: number): Promise<MetricHistory> {
  const plan = RANGE_PLAN[range];
  const fromMs = now - plan.seconds * 1000;
  const from = new Date(fromMs);
  const to = new Date(now);
  const scope = scopeOf(target);
  const params = [organizationId, target.id];
  let rows: AggRow[];
  if (plan.source === "raw") {
    const raw = (await query(
      `select ${SAMPLE_COLUMNS} from device_metric_samples
        where organization_id=$1 and ${scope} and at >= $3 and at <= $4 order by at`,
      [...params, from, to])).rows as RawSample[];
    rows = raw.map(aggFromSample);
  } else if (plan.source === "hourly") {
    // '1h' rollups up to the latest rolled-up hour; that hour and the later ones from raw samples.
    const start = new Date(binStart(fromMs, plan.stepSeconds));
    const hours = (await query(
      `select ${ROLLUP_COLUMNS} from device_metric_rollups
        where organization_id=$1 and ${scope} and resolution='1h' and bucket >= $3 and bucket <= $4 order by bucket`,
      [...params, start, to])).rows.map(aggFromRollup);
    const tail = hours.length ? hours[hours.length - 1]!.t : start.getTime();
    const raw = (await query(
      `select ${SAMPLE_COLUMNS} from device_metric_samples
        where organization_id=$1 and ${scope} and at >= $3 and at <= $4 order by at`,
      [...params, new Date(tail), to])).rows as RawSample[];
    rows = [...hours.filter((h) => h.t < tail), ...mergeBuckets(raw.map(aggFromSample), 3_600)];
  } else {
    const start = new Date(binStart(fromMs, plan.stepSeconds));
    rows = (await query(
      `select ${ROLLUP_COLUMNS} from device_metric_rollups
        where organization_id=$1 and ${scope} and resolution='1d' and bucket >= $3 and bucket <= $4 order by bucket`,
      [...params, start, to])).rows.map(aggFromRollup);
  }
  const points = mergeBuckets(rows, plan.stepSeconds).map(pointFromAgg);
  return { target, range, stepSeconds: plan.stepSeconds, from: from.toISOString(), to: to.toISOString(), points, series: seriesOf(points) };
}

// --- rollups ---------------------------------------------------------------------------

const ROLLUP_INSERT = "insert into device_metric_rollups(organization_id,device_id,ssh_target_id,resolution,bucket,samples,online_samples," +
  "cpu_avg,cpu_max,mem_avg,mem_max,disk_max,load1_avg,load1_max,swap_max,gpu_temp_max,gpu_util_avg,gpu_util_max,gpu_mem_max,cpu_temp_avg,cpu_temp_max)";
const ROLLUP_UPDATE = "do update set samples=excluded.samples,online_samples=excluded.online_samples," +
  ["cpu_avg", "cpu_max", "mem_avg", "mem_max", "disk_max", "load1_avg", "load1_max", "swap_max", "gpu_temp_max", "gpu_util_avg",
    "gpu_util_max", "gpu_mem_max", "cpu_temp_avg", "cpu_temp_max"].map((c) => `${c}=excluded.${c}`).join(",");
const CONFLICT = {
  device: "on conflict (device_id,resolution,bucket) where device_id is not null",
  ssh: "on conflict (organization_id,ssh_target_id,resolution,bucket) where ssh_target_id is not null",
};
const KIND_WHERE = { device: "device_id is not null", ssh: "ssh_target_id is not null" };

/** '1h' from raw samples: online samples only, nulls ignored. */
function hourlySql(kind: "device" | "ssh") {
  const on = (expr: string) => `${expr} filter (where online)`;
  return `${ROLLUP_INSERT}
    select organization_id,device_id,ssh_target_id,'1h',date_bin('1 hour',at,${SQL_ORIGIN}) as b,count(*),count(*) filter (where online),
      ${on("avg(cpu)")},${on("max(cpu)")},${on("avg(mem)")},${on("max(mem)")},${on("max(disk)")},${on("avg(load1)")},${on("max(load1)")},
      ${on("max(swap)")},${on("max(gpu_temp_max)")},${on("avg(gpu_util_max)")},${on("max(gpu_util_max)")},${on("max(gpu_mem_pct)")},
      ${on("avg(cpu_temp)")},${on("max(cpu_temp)")}
      from device_metric_samples
     where ${KIND_WHERE[kind]} and at >= date_bin('1 hour',$1::timestamptz,${SQL_ORIGIN}) - ($2::int - 1) * interval '1 hour'
     group by organization_id,device_id,ssh_target_id,b
    ${CONFLICT[kind]} ${ROLLUP_UPDATE}`;
}

/** '1d' (UTC days) from '1h' rows: averages weighted by online samples, max of maxima. */
function dailySql(kind: "device" | "ssh") {
  const avg = (c: string) => `sum(${c}*online_samples)/nullif(sum(online_samples) filter (where ${c} is not null),0)`;
  return `${ROLLUP_INSERT}
    select organization_id,device_id,ssh_target_id,'1d',date_bin('1 day',bucket,${SQL_ORIGIN}) as d,sum(samples),sum(online_samples),
      ${avg("cpu_avg")},max(cpu_max),${avg("mem_avg")},max(mem_max),max(disk_max),${avg("load1_avg")},max(load1_max),max(swap_max),
      max(gpu_temp_max),${avg("gpu_util_avg")},max(gpu_util_max),max(gpu_mem_max),${avg("cpu_temp_avg")},max(cpu_temp_max)
      from device_metric_rollups
     where resolution='1h' and ${KIND_WHERE[kind]}
       and bucket >= date_bin('1 day',$1::timestamptz,${SQL_ORIGIN}) - ($2::int - 1) * interval '1 day'
     group by organization_id,device_id,ssh_target_id,d
    ${CONFLICT[kind]} ${ROLLUP_UPDATE}`;
}

export type RollupResult = { hourly: number; daily: number; durationMs: number };

/** Recomputes the '1h' buckets of the last `hours` hours (the current one
 *  included) and the '1d' buckets of the last `days` UTC days. Idempotent. */
export async function rollupMetrics(query: Query, options: { now?: number; hours?: number; days?: number } = {}): Promise<RollupResult> {
  const started = Date.now();
  const now = new Date(options.now ?? Date.now());
  const hours = Math.max(1, Math.floor(options.hours ?? ROLLUP_HOURS));
  const days = Math.max(1, Math.floor(options.days ?? ROLLUP_DAYS));
  let hourly = 0;
  let daily = 0;
  for (const kind of ["device", "ssh"] as const) hourly += (await query(hourlySql(kind), [now, hours])).rowCount ?? 0;
  for (const kind of ["device", "ssh"] as const) daily += (await query(dailySql(kind), [now, days])).rowCount ?? 0;
  return { hourly, daily, durationMs: Date.now() - started };
}

// --- arguments, access, routes -------------------------------------------------------------

export type HistoryArgs = { kind: "device" | "ssh"; id: string; range: MetricRange };
export type ArgsError = { error: "invalid_arguments" | "invalid_range"; message: string };

const argsSchema = z.object({
  device_id: z.string().max(100).optional(),
  target: z.string().max(100).optional(),
  range: z.string().max(10).optional(),
}).strict();

/** metric_history's arguments: device_id or target (the same id twice is fine), range (default 24h). */
export function parseHistoryArgs(raw: unknown): HistoryArgs | ArgsError {
  const parsed = argsSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    return { error: "invalid_arguments", message: parsed.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; ").slice(0, 300) };
  }
  const device = parsed.data.device_id?.trim() || undefined;
  const target = parsed.data.target?.trim() || undefined;
  if (device && target && device !== target) return { error: "invalid_arguments", message: "give device_id or target, not two different ones" };
  const where = device ?? target;
  if (!where) return { error: "invalid_arguments", message: "give device_id or target (a target_id from targets_list)" };
  const range = parseRange(parsed.data.range);
  if (!range) return { error: "invalid_range", message: `range must be one of ${METRIC_RANGES.join(", ")}` };
  if (SSH_ID.test(where)) return { kind: "ssh", id: where, range };
  if (UUID.test(where)) return { kind: "device", id: where.toLowerCase(), range };
  return { error: "invalid_arguments", message: "device_id or target must be a target_id from targets_list" };
}

export type HistoryEnv = {
  query: Query;
  /** The caller's own SSH servers (listSshTargets): only these are visible. */
  sshTargets(principal: Principal): Promise<Array<{ target_id: string; name: string }>>;
  now?: (() => number) | undefined;
};
export type HistoryReply = { status: number; body: unknown; deviceId: string | null; sshTargetId: string | null };

/** The history for a principal: viewer role, the workspace's own device or the person's own SSH server. */
export async function metricHistoryFor(principal: Principal, raw: unknown, env: HistoryEnv): Promise<HistoryReply> {
  const none = { deviceId: null, sshTargetId: null };
  if (!roleAtLeast(principal, "viewer")) return { status: 403, body: { error: "forbidden", required_role: "viewer" }, ...none };
  const args = parseHistoryArgs(raw);
  if ("error" in args) return { status: 400, body: args.error === "invalid_range" ? { error: "invalid_range", message: args.message } : args, ...none };
  const org = principal.organizationId;
  let target: HistoryTarget;
  if (args.kind === "device") {
    const row = (await env.query(
      "select id,name from devices where id=$1 and organization_id=$2 and revoked_at is null", [args.id, org])).rows[0];
    if (!row) return { status: 404, body: { error: "device_not_found" }, ...none };
    target = { kind: "device", id: row.id, name: row.name ?? "" };
  } else {
    const row = (await env.sshTargets(principal)).find((t) => t.target_id === args.id);
    if (!row) return { status: 404, body: { error: "target_not_found" }, ...none };
    target = { kind: "ssh", id: row.target_id, name: row.name ?? "" };
  }
  const body = await readMetricHistory(env.query, org, target, args.range, (env.now ?? Date.now)());
  return { status: 200, body, deviceId: target.kind === "device" ? target.id : null, sshTargetId: target.kind === "ssh" ? target.id : null };
}

export type MetricsRoute = { args: Record<string, string> };

/** GET /api/devices/:id/metrics, /api/ssh-targets/:id/metrics. */
export function matchMetricsRoute(method: string, pathname: string): MetricsRoute | null {
  if (method !== "GET") return null;
  let m = /^\/api\/devices\/([0-9a-f-]{36})\/metrics$/i.exec(pathname);
  if (m) return { args: { device_id: m[1]!.toLowerCase() } };
  m = /^\/api\/ssh-targets\/(ssh-[0-9a-f]{24})\/metrics$/.exec(pathname);
  if (m) return { args: { target: m[1]! } };
  return null;
}

/** The route's arguments plus ?range= (other parameters are refused). */
export function metricsRouteArgs(route: MetricsRoute, search: URLSearchParams): Record<string, unknown> {
  const out: Record<string, unknown> = { ...route.args };
  for (const [key, value] of search) out[key] = value;
  return out;
}
