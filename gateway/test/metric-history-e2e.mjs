// Metric history (P5e, INF-15) end to end: synthetic 1-minute samples over
// 10 days (with a 6-hour gap, an offline hour and a 10-minute hole), the
// rollup job through the control API (twice: idempotent), every range of
// GET /api/devices/:id/metrics and /api/ssh-targets/:id/metrics (resolution,
// alignment, values, gaps, the 7-day chart reaching now from raw samples),
// metric_history over MCP (same JSON, audited), invalid_range, workspace
// isolation (another workspace's token gets 404), the person's own SSH
// servers only, a Center token, retention and a deleted device's rows.
// Starts its own gateway (spare port, sampler off) against DATABASE_URL;
// needs CONTROL_API_KEY and a build (dist).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.METRIC_HISTORY_E2E_PORT || 8796);
const base = `http://127.0.0.1:${port}`;
const controlKey = process.env.CONTROL_API_KEY;
if (!controlKey) throw new Error("CONTROL_API_KEY is required");
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;

const gateway = spawn(process.execPath, [path.join(here, "../dist/index.js")], {
  env: {
    ...process.env, PORT: String(port), HOST: "127.0.0.1", PUBLIC_BASE_URL: base,
    DEPLOYMENT_MODE: "self_hosted", SCHEDULED_TASKS_DISABLED: "true", ALERT_SAMPLER_DISABLED: "true",
  },
  stdio: ["ignore", "ignore", "inherit"],
});
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });

async function http(token, method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: { authorization: "Bearer " + token, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
let rpcId = 0;
async function tool(token, name, args) {
  const r = await (await fetch(base + "/mcp", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  })).json();
  return { isError: r.result?.isError === true, data: JSON.parse(r.result?.content?.[0]?.text ?? "null") };
}

const orgs = [];
const users = [];
try {
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base + "/health/live")).ok) break; } catch {} await sleep(250); }
  await db.connect();
  const suffix = crypto.randomBytes(4).toString("hex");
  const org = async (name) => {
    const id = (await db.query("insert into organizations(name) values($1) returning id", [`${name} ${suffix}`])).rows[0].id;
    orgs.push(id);
    return id;
  };
  const user = async (orgId, role) => {
    const id = (await db.query("insert into users(email,password_hash,email_verified_at) values($1,'x',now()) returning id",
      [`metric-history-${role}-${crypto.randomBytes(3).toString("hex")}-${suffix}@example.test`])).rows[0].id;
    users.push(id);
    await db.query("insert into organization_members(organization_id,user_id,role) values($1,$2,$3)", [orgId, id, role]);
    return id;
  };
  const token = async (orgId, role, userId) => {
    const t = "wrc_" + crypto.randomBytes(30).toString("base64url");
    await db.query("insert into api_tokens(organization_id,name,role,token_hash,created_by) values($1,$2,$3,$4,$5)",
      [orgId, `metric-history ${role}`, role, sha256(t), "user:" + userId]);
    return t;
  };

  const orgA = await org("metric history A");
  const orgB = await org("metric history B");
  const owner = await user(orgA, "owner");
  const colleague = await user(orgA, "viewer");
  const viewer = await token(orgA, "viewer", owner);
  const colleagueToken = await token(orgA, "viewer", colleague);
  const outsider = await token(orgB, "owner", await user(orgB, "owner"));
  const centerToken = "wmc_" + crypto.randomBytes(30).toString("base64url");
  const centerId = (await db.query(
    "insert into management_centers(organization_id,user_id,name,token_hash,platform) values($1,$2,'History PC',$3,'windows') returning id",
    [orgA, owner, sha256(centerToken)])).rows[0].id;
  const deviceId = crypto.randomUUID();
  await db.query("insert into devices(id,organization_id,name,platform,token_hash) values($1,$2,'history-pc','linux',$3)",
    [deviceId, orgA, sha256(crypto.randomBytes(16).toString("hex"))]);
  const sshId = "ssh-" + crypto.randomBytes(12).toString("hex");
  await db.query("insert into connector_targets(organization_id,center_id,host_id,target_id,name,preset,sudo) values($1,$2,'host-h',$3,'web-hist','approval','never')",
    [orgA, centerId, sshId]);

  // Synthetic samples, one a minute for 10 days until a minute ago (UTC): CPU 20 in
  // the first half of every hour and 40 in the second; no samples for 6 hours
  // three days ago and for 10 minutes half an hour ago; offline 5 to 4 hours ago.
  const now = Date.now();
  const gapFrom = now - 3 * DAY - 6 * HOUR, gapTo = now - 3 * DAY;
  const holeFrom = now - 30 * MIN, holeTo = now - 20 * MIN;
  const offFrom = now - 5 * HOUR, offTo = now - 4 * HOUR;
  await db.query(
    `insert into device_metric_samples(organization_id,device_id,online,at,cpu,mem,disk,load1,swap)
     select $1,$2,not (at >= $7 and at < $8), at,
            case when at >= $7 and at < $8 then null when extract(minute from at at time zone 'UTC') < 30 then 20 else 40 end,
            case when at >= $7 and at < $8 then null else 50 end,
            case when at >= $7 and at < $8 then null else 60.04 end,
            case when at >= $7 and at < $8 then null else 1.25 end,
            case when at >= $7 and at < $8 then null else 5 end
       from generate_series($3::timestamptz - interval '10 days', $3::timestamptz - interval '1 minute', interval '1 minute') at
      where not (at >= $4 and at < $5) and not (at >= $6 and at < $9)`,
    [orgA, deviceId, new Date(now), new Date(gapFrom), new Date(gapTo), new Date(holeFrom), new Date(offFrom), new Date(offTo), new Date(holeTo)]);
  // The SSH server: every 5 minutes for 2 days, with a GPU.
  await db.query(
    `insert into device_metric_samples(organization_id,ssh_target_id,online,at,cpu,mem,disk,gpu_temp_max)
     select $1,$2,true,at,10,30,70,71.26
       from generate_series($3::timestamptz - interval '2 days', $3::timestamptz - interval '1 minute', interval '5 minutes') at`,
    [orgA, sshId, new Date(now)]);
  const rawCount = (await db.query("select count(*)::int as n from device_metric_samples where device_id=$1", [deviceId])).rows[0].n;
  console.log(`metric-history-e2e: ${rawCount} device samples over 10 days`);

  // The rollup job (control API only), twice: the same rows.
  assert.equal((await http(viewer, "POST", "/api/alerts/metric-rollup", { hours: 240, days: 11 })).status, 403);
  const first = await http(controlKey, "POST", "/api/alerts/metric-rollup", { hours: 241, days: 11 });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const counts = async () => (await db.query(
    `select resolution, count(*)::int as n, sum(samples)::int as s from device_metric_rollups where organization_id=$1 and device_id=$2
      group by resolution order by resolution`, [orgA, deviceId])).rows;
  const once = await counts();
  const again = await http(controlKey, "POST", "/api/alerts/metric-rollup", { hours: 241, days: 11 });
  assert.equal(again.status, 200);
  assert.deepEqual(await counts(), once, "the rollup is idempotent");
  const hourly = once.find((r) => r.resolution === "1h");
  const daily = once.find((r) => r.resolution === "1d");
  assert.ok(hourly.n >= 230 && hourly.n <= 238, `hourly rows ${hourly.n}`);
  assert.equal(hourly.s, rawCount, "every raw sample is in one hour");
  assert.equal(daily.s, rawCount, "every raw sample is in one day");
  assert.ok(daily.n === 10 || daily.n === 11, `daily rows ${daily.n}`);
  const fullHour = (await db.query(
    `select samples,online_samples,cpu_avg,cpu_max,mem_max,disk_max,load1_avg,swap_max,gpu_temp_max from device_metric_rollups
      where device_id=$1 and resolution='1h' and bucket=date_bin('1 hour',$2::timestamptz,timestamptz '2000-01-01 00:00:00+00')`,
    [deviceId, new Date(now - 2 * DAY)])).rows[0];
  assert.deepEqual({ ...fullHour }, { samples: 60, online_samples: 60, cpu_avg: 30, cpu_max: 40, mem_max: 50, disk_max: 60.04, load1_avg: 1.25, swap_max: 5, gpu_temp_max: null });
  const offHour = (await db.query(
    `select samples,online_samples,cpu_avg from device_metric_rollups
      where device_id=$1 and resolution='1h' and bucket=date_bin('1 hour',$2::timestamptz,timestamptz '2000-01-01 00:00:00+00')`,
    [deviceId, new Date(offFrom + 30 * MIN)])).rows[0];
  assert.ok(offHour.online_samples < offHour.samples, "offline samples count in samples only");
  console.log(`metric-history-e2e: rollup ok (${hourly.n} hourly, ${daily.n} daily rows; idempotent)`);

  // Not rolled up yet: the last two hours exist only as raw samples.
  await db.query("delete from device_metric_rollups where device_id=$1 and resolution='1h' and bucket > $2", [deviceId, new Date(now - 2 * HOUR)]);

  const expected = { "1h": 60, "6h": 60, "24h": 300, "7d": 3600, "30d": 21600, "90d": 86400, "1y": 86400 };
  const gaps = (points, step) => points.slice(1).map((p, i) => [Date.parse(points[i].t), Date.parse(p.t)])
    .filter(([a, b]) => b - a > 1.5 * step * 1000);
  const results = {};
  for (const [range, step] of Object.entries(expected)) {
    const r = await http(viewer, "GET", `/api/devices/${deviceId}/metrics?range=${range}`);
    assert.equal(r.status, 200, `${range}: ${JSON.stringify(r.body)}`);
    const h = r.body;
    results[range] = h;
    assert.deepEqual(h.target, { kind: "device", id: deviceId, name: "history-pc" });
    assert.equal(h.range, range);
    assert.equal(h.stepSeconds, step, range);
    assert.ok(Math.abs(Date.parse(h.to) - Date.now()) < 60_000, `${range} to`);
    assert.ok(h.points.length > 0, `${range} has points`);
    assert.deepEqual(h.series, ["cpu", "mem", "disk", "load1", "swap"], range);
    for (let i = 0; i < h.points.length; i++) {
      const p = h.points[i];
      const t = Date.parse(p.t);
      assert.equal(t % (step * 1000), 0, `${range} bucket ${p.t} aligned`);
      assert.ok(t >= Date.parse(h.from) - step * 1000 && t <= Date.parse(h.to), `${range} ${p.t} inside`);
      if (i) assert.ok(t > Date.parse(h.points[i - 1].t), `${range} ascending`);
      assert.ok(p.online >= 0 && p.online <= 1);
      for (const k of ["gpuTemp", "gpuUtil", "gpuMem", "cpuTemp"]) assert.equal(p[k], null);
      if (p.online === 1) assert.equal(p.disk, 60, `${range} disk rounded to 1 decimal`);
    }
  }
  // 1h: 1-minute points with the 10-minute hole.
  assert.ok(results["1h"].points.length >= 45 && results["1h"].points.length <= 51, `1h points ${results["1h"].points.length}`);
  assert.equal(gaps(results["1h"].points, 60).length, 1, "1h: one gap");
  // 24h: 5-minute buckets; the offline hour is online 0 with no values.
  const offline = results["24h"].points.filter((p) => p.online === 0);
  assert.ok(offline.length >= 10 && offline.length <= 13, `offline buckets ${offline.length}`);
  assert.ok(offline.every((p) => p.cpu === null && p.mem === null));
  // 7d: hourly, the full hours average 30 with peak 40; the gap three days ago; reaches now from raw samples.
  const week = results["7d"].points;
  assert.ok(week.length >= 160 && week.length <= 169, `7d points ${week.length}`);
  assert.equal(gaps(week, 3600).length, 1, "7d: the 6-hour gap");
  assert.ok(week.some((p) => p.cpu === 30 && p.cpuMax === 40 && p.online === 1));
  assert.ok(Date.parse(week.at(-1).t) >= Math.floor(now / HOUR) * HOUR - HOUR, `7d reaches now: ${week.at(-1).t}`);
  // 30d: 6-hour buckets over 10 days; 90d and 1y: one point a day.
  assert.ok(results["30d"].points.length >= 38 && results["30d"].points.length <= 42, `30d points ${results["30d"].points.length}`);
  for (const range of ["90d", "1y"]) {
    assert.ok(results[range].points.length === 10 || results[range].points.length === 11, `${range} points ${results[range].points.length}`);
  }
  assert.ok(results["90d"].points.slice(1, -1).every((p) => p.cpuMax === 40 && p.cpu >= 29 && p.cpu <= 31), "daily averages");
  console.log(`metric-history-e2e: device ranges ok (${Object.entries(results).map(([r, h]) => `${r}:${h.points.length}`).join(" ")})`);

  // Default range, invalid range.
  const dflt = await http(viewer, "GET", `/api/devices/${deviceId}/metrics`);
  assert.equal(dflt.status, 200);
  assert.equal(dflt.body.range, "24h");
  const bad = await http(viewer, "GET", `/api/devices/${deviceId}/metrics?range=2d`);
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, "invalid_range");

  // The SSH server: the owner's token and their computer's Center token; a GPU series.
  const ssh = await http(viewer, "GET", `/api/ssh-targets/${sshId}/metrics?range=7d`);
  assert.equal(ssh.status, 200, JSON.stringify(ssh.body));
  assert.deepEqual(ssh.body.target, { kind: "ssh", id: sshId, name: "web-hist" });
  assert.deepEqual(ssh.body.series, ["cpu", "mem", "disk", "gpuTemp"]);
  assert.ok(ssh.body.points.every((p) => p.gpuTemp === 71.3));
  const viaCenter = await http(centerToken, "GET", `/api/ssh-targets/${sshId}/metrics?range=24h`);
  assert.equal(viaCenter.status, 200);
  assert.ok([287, 288].includes(viaCenter.body.points.length), `24h SSH points ${viaCenter.body.points.length}`);
  const centerDevice = await http(centerToken, "GET", `/api/devices/${deviceId}/metrics?range=90d`);
  assert.equal(centerDevice.status, 200);
  assert.deepEqual(centerDevice.body.points, results["90d"].points);
  // Isolation: another workspace gets 404 for both; a colleague does not see the owner's SSH server.
  assert.equal((await http(outsider, "GET", `/api/devices/${deviceId}/metrics`)).status, 404);
  assert.equal((await http(outsider, "GET", `/api/ssh-targets/${sshId}/metrics`)).status, 404);
  assert.equal((await http(colleagueToken, "GET", `/api/devices/${deviceId}/metrics?range=1h`)).status, 200);
  assert.equal((await http(colleagueToken, "GET", `/api/ssh-targets/${sshId}/metrics`)).status, 404);
  console.log("metric-history-e2e: SSH server, Center token and isolation ok");

  // MCP: the same JSON, audited as a read; isolation and invalid range as tool errors.
  const viaTool = await tool(viewer, "metric_history", { target: deviceId, range: "90d" });
  assert.equal(viaTool.isError, false);
  assert.deepEqual(viaTool.data.points, results["90d"].points);
  const sshTool = await tool(viewer, "metric_history", { target: sshId, range: "1h" });
  assert.equal(sshTool.isError, false);
  assert.equal(sshTool.data.target.kind, "ssh");
  const foreign = await tool(outsider, "metric_history", { device_id: deviceId });
  assert.equal(foreign.isError, true);
  assert.equal(foreign.data.error, "device_not_found");
  const badTool = await tool(viewer, "metric_history", { device_id: deviceId, range: "10y" });
  assert.equal(badTool.isError, true);
  assert.equal(badTool.data.error, "invalid_range");
  const audit = (await db.query("select outcome,detail from audit_logs where organization_id=$1 and tool='metric_history' order by id", [orgA])).rows;
  assert.ok(audit.some((a) => a.outcome === "success" && JSON.parse(a.detail).range === "90d"), JSON.stringify(audit));
  assert.ok(audit.some((a) => a.outcome === "error"));
  console.log("metric-history-e2e: metric_history over MCP ok (same JSON, audited)");

  // Retention: '1h' older than 90 days and '1d' older than 400 days go; raw samples older than 7 days too.
  await db.query(
    `insert into device_metric_rollups(organization_id,device_id,resolution,bucket,samples,online_samples)
     values ($1,$2,'1h',date_bin('1 hour',now() - interval '91 days',timestamptz '2000-01-01 00:00:00+00'),1,1),
            ($1,$2,'1h',date_bin('1 hour',now() - interval '89 days',timestamptz '2000-01-01 00:00:00+00'),1,1),
            ($1,$2,'1d',date_bin('1 day',now() - interval '401 days',timestamptz '2000-01-01 00:00:00+00'),1,1),
            ($1,$2,'1d',date_bin('1 day',now() - interval '399 days',timestamptz '2000-01-01 00:00:00+00'),1,1)`, [orgA, deviceId]);
  const { housekeeping, db: pool } = await import("../dist/db.js");
  try { await housekeeping(); } finally { await pool.end(); }
  const old = (await db.query(
    `select resolution, count(*)::int as n from device_metric_rollups where device_id=$1 and bucket < now() - interval '30 days' group by resolution order by resolution`,
    [deviceId])).rows;
  assert.deepEqual(old, [{ resolution: "1d", n: 1 }, { resolution: "1h", n: 1 }]);
  assert.equal((await db.query("select count(*)::int as n from device_metric_samples where device_id=$1 and at < now() - interval '7 days'", [deviceId])).rows[0].n, 0);
  // Even with the raw samples gone, the long ranges still come from the rollups.
  const month = await http(viewer, "GET", `/api/devices/${deviceId}/metrics?range=30d`);
  assert.ok(month.body.points.length >= 38, `30d after raw cleanup: ${month.body.points.length}`);

  // A deleted device takes its history with it.
  await db.query("delete from devices where id=$1", [deviceId]);
  assert.equal((await db.query("select count(*)::int as n from device_metric_rollups where device_id=$1", [deviceId])).rows[0].n, 0);
  assert.equal((await http(viewer, "GET", `/api/devices/${deviceId}/metrics`)).status, 404);
  console.log("metric-history-e2e: retention and deletion ok");
  console.log("metric history acceptance passed");
} finally {
  for (const id of orgs) await db.query("delete from organizations where id=$1", [id]).catch(() => {});
  for (const id of users) await db.query("delete from users where id=$1", [id]).catch(() => {});
  await db.end().catch(() => {});
  gateway.kill();
}
