// Server-side alerts (P3): REST routes for the apps, and the alerts_list MCP tool.
//
// Every member (viewer and up) reads alerts and may acknowledge one:
// acknowledging only says "someone is on it" and changes nothing on a machine
// (audited). Admins change rules and mutes (audited). A mute names a device,
// an SSH server, one endpoint check or (none of them) the whole workspace. Everyone sets their own
// notification preferences. Everything is scoped to the caller's workspace;
// an SSH server's alerts are visible only to the person whose computer shares
// it (as the SSH server itself is, targets_list).
//
// GET  /api/alerts?state=open|all&since=ISO&limit=   (viewer)
// GET  /api/alerts/:id                                (viewer)
// POST /api/alerts/:id/acknowledge                    (viewer)
// POST /api/alerts/:id/ai-request                     (viewer: hand it to the person's AI over MCP; also acknowledges)
// GET  /api/alert-settings                            (viewer)
// PUT  /api/alert-settings/rules                      (admin)
// POST /api/alert-settings/mutes                      (admin)
// DELETE /api/alert-settings/mutes/:id                (admin)
// PUT  /api/alert-settings/preferences                (self)
// POST /api/alerts/sample-round                       (control API key only: one round now, for tests)

import { z } from "zod";
import { roleAtLeast, type Principal } from "./auth.js";
import {
  ALERT_RULES, ALERT_SEVERITIES, defaultRules, mergeRule, RULE_META, ruleOverrideSchema, TARGET_RULES,
  type AlertRule, type RuleOverride,
} from "./alerts.js";

type Query = (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
type Reply = { status: number; body: unknown };

export type AlertsContext = {
  query: Query;
  /** The user the principal acts for (null for the control API key). */
  userId(principal: Principal): Promise<string | null>;
  audit(principal: Principal, deviceId: string | null, tool: string, risk: string, outcome: string, detail: string): Promise<void>;
  /** One sampling round now (control API only). */
  sampleNow?(options: { deep?: boolean }): Promise<unknown>;
  /** The metric rollup job now, over the last `hours` hours and `days` days (control API only; tests and backfills). */
  rollupNow?(options: { hours?: number; days?: number }): Promise<unknown>;
};

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const alertPath = new RegExp(`^/api/alerts/(${UUID})$`, "i");
const ackPath = new RegExp(`^/api/alerts/(${UUID})/acknowledge$`, "i");
const aiPath = new RegExp(`^/api/alerts/(${UUID})/ai-request$`, "i");
const mutePath = new RegExp(`^/api/alert-settings/mutes/(${UUID})$`, "i");

/** Routes a Management Center (app) token may reach (center-link.ts). */
export function centerMayUseAlerts(method: string, pathname: string) {
  if (method === "GET" && (pathname === "/api/alerts" || pathname === "/api/alert-settings")) return true;
  if (method === "GET" && alertPath.test(pathname)) return true;
  if (method === "POST" && (ackPath.test(pathname) || aiPath.test(pathname))) return true;
  if (method === "PUT" && (pathname === "/api/alert-settings/rules" || pathname === "/api/alert-settings/preferences")) return true;
  if (method === "POST" && pathname === "/api/alert-settings/mutes") return true;
  if (method === "DELETE" && mutePath.test(pathname)) return true;
  return false;
}

export type AlertItem = {
  id: string;
  deviceId: string | null;
  sshTargetId: string | null;
  /** Endpoint check alerts (endpoint_down, endpoint_slow, tls_expiry): the check; subject is its id too. */
  endpointCheckId: string | null;
  targetName: string;
  rule: string;
  subject: string;
  severity: string;
  state: "open" | "acknowledged" | "resolved";
  openedAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  resolvedAt: string | null;
  /** The person handed this alert to their AI (apps' "Yapay zekâma bırak"); the AI finds it with ai_requested. */
  aiRequestedAt: string | null;
  aiRequestedBy: string | null;
  value: number | null;
  message: string;
  updatedAt: string;
};

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

function toItem(r: any): AlertItem {
  return {
    id: r.id,
    deviceId: r.device_id ?? null,
    sshTargetId: r.ssh_target_id ?? null,
    endpointCheckId: r.endpoint_check_id ?? null,
    targetName: r.target_name ?? "",
    rule: r.rule,
    subject: r.subject ?? "",
    severity: r.severity,
    state: r.state,
    openedAt: iso(r.opened_at)!,
    acknowledgedAt: iso(r.acknowledged_at),
    acknowledgedBy: r.acknowledged_by ?? null,
    resolvedAt: iso(r.resolved_at),
    aiRequestedAt: iso(r.ai_requested_at),
    aiRequestedBy: r.ai_requested_by ?? null,
    value: r.value === null || r.value === undefined ? null : Number(r.value),
    message: r.message ?? "",
    updatedAt: iso(r.updated_at)!,
  };
}

// An SSH server's events: only its owner sees them ($2 = that user).
// Endpoint check events: every member, like agent devices.
const SELECT = `
  select e.id,e.device_id,e.ssh_target_id,e.endpoint_check_id,coalesce(d.name,t.name,ec.name,'') as target_name,e.rule,e.subject,e.severity,e.state,
         e.opened_at,e.acknowledged_at,e.acknowledged_by,e.resolved_at,e.ai_requested_at,e.ai_requested_by,e.value,e.message,e.updated_at
    from alert_events e
    left join devices d on d.id=e.device_id and d.organization_id=e.organization_id
    left join connector_targets t on t.organization_id=e.organization_id and t.target_id=e.ssh_target_id
    left join management_centers c on c.id=t.center_id and c.revoked_at is null
    left join endpoint_checks ec on ec.id=e.endpoint_check_id and ec.organization_id=e.organization_id
   where e.organization_id=$1
     and (e.device_id is not null or e.endpoint_check_id is not null or (c.user_id is not null and c.user_id=$2::uuid))`;

export const listQuerySchema = z.object({
  state: z.enum(["open", "all"]).default("open"),
  since: z.string().datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  /** Only alerts the person handed to their AI that are not resolved. */
  ai_requested: z.preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean()).optional(),
});
export type ListQuery = z.infer<typeof listQuerySchema>;

/**
 * Alerts of the caller's workspace, newest first. state=open: open and
 * acknowledged. With `since` (the previous observedAt) only events changed
 * since then (with a 10 s overlap: dedupe by id); use state=all to see
 * resolutions.
 */
export async function listAlerts(query: Query, organizationId: string, userId: string | null, q: ListQuery) {
  const observed = await query("select now() as now");
  const result = await query(
    `${SELECT}
       and ($3::text='all' or e.state<>'resolved')
       and ($4::timestamptz is null or e.updated_at > $4::timestamptz - interval '10 seconds')
       and ($6::boolean is not true or (e.ai_requested_at is not null and e.state<>'resolved'))
     order by e.opened_at desc
     limit $5`,
    [organizationId, userId, q.state, q.since ?? null, q.limit, q.ai_requested ?? null],
  );
  return { items: result.rows.map(toItem), observedAt: iso(observed.rows[0]?.now ?? new Date())! };
}

export async function getAlert(query: Query, organizationId: string, userId: string | null, id: string): Promise<AlertItem | null> {
  const result = await query(`${SELECT} and e.id=$3`, [organizationId, userId, id]);
  return result.rows[0] ? toItem(result.rows[0]) : null;
}

const muteSchema = z.object({
  deviceId: z.string().uuid().optional(),
  sshTargetId: z.string().regex(/^ssh-[0-9a-f]{24}$/).optional(),
  /** One endpoint check: it keeps running and its alerts open; only push and e-mail stay quiet. */
  endpointCheckId: z.string().uuid().optional(),
  /** 1 minute to 30 days. */
  minutes: z.number().int().min(1).max(43_200),
}).strict().refine((v) => [v.deviceId, v.sshTargetId, v.endpointCheckId].filter(Boolean).length <= 1,
  "one of deviceId, sshTargetId or endpointCheckId, not more");

const preferencesSchema = z.object({
  push: z.boolean().optional(),
  email: z.boolean().optional(),
  minSeverity: z.enum(ALERT_SEVERITIES).optional(),
}).strict();

const forbidden = (role: string): Reply => ({ status: 403, body: { error: "forbidden", requiredRole: role } });
const bad = (error: unknown): Reply => ({
  status: 400,
  body: { error: "invalid_request", message: error instanceof z.ZodError ? error.issues.map((i) => i.message).join("; ").slice(0, 300) : "invalid request" },
});

/** Whether this SSH server is one the caller's own computer shares. */
async function sshVisible(query: Query, organizationId: string, userId: string | null, targetId: string) {
  if (!userId) return false;
  const r = await query(
    `select 1 from connector_targets t join management_centers c on c.id=t.center_id and c.revoked_at is null
      where t.organization_id=$1 and t.target_id=$2 and c.user_id=$3::uuid`,
    [organizationId, targetId, userId],
  );
  return Boolean(r.rowCount);
}

async function deviceInOrg(query: Query, organizationId: string, deviceId: string) {
  const r = await query("select 1 from devices where id=$1 and organization_id=$2 and revoked_at is null", [deviceId, organizationId]);
  return Boolean(r.rowCount);
}

async function checkInOrg(query: Query, organizationId: string, checkId: string) {
  const r = await query("select 1 from endpoint_checks where id=$1 and organization_id=$2", [checkId, organizationId]);
  return Boolean(r.rowCount);
}

type OverrideRow = { device_id: string | null; ssh_target_id: string | null; rule: string; enabled: boolean | null;
  threshold: number | null; clear_below: number | null; samples: number | null; updated_by: string; updated_at: string };

const layer = (r: OverrideRow): RuleOverride => ({ enabled: r.enabled, threshold: r.threshold, clearBelow: r.clear_below, samples: r.samples });

function ruleView(rule: AlertRule, config: ReturnType<typeof defaultRules>[AlertRule], source: "default" | "workspace" | "target") {
  return { rule, severity: RULE_META[rule].severity, kind: RULE_META[rule].kind, ...config, source };
}

/** Effective rules for one scope: defaults, then the workspace, then the target. */
function effective(org: Map<string, OverrideRow>, target?: Map<string, OverrideRow>, forTarget = target !== undefined) {
  const base = defaultRules();
  // Endpoint check rules are workspace settings only: a device's or server's list leaves them out.
  return (forTarget ? TARGET_RULES : ALERT_RULES).map((rule) => {
    const o = org.get(rule), t = target?.get(rule);
    const config = mergeRule(mergeRule(base[rule], o ? layer(o) : null), t ? layer(t) : null);
    return ruleView(rule, config, t ? "target" : o ? "workspace" : "default");
  });
}

async function settings(ctx: AlertsContext, principal: Principal, userId: string | null) {
  const org = principal.organizationId;
  const [devices, ssh, overrides, mutes, prefs, checks] = await Promise.all([
    ctx.query("select id,name from devices where organization_id=$1 and revoked_at is null order by name, created_at", [org]),
    userId ? ctx.query(
      `select t.target_id,t.name from connector_targets t join management_centers c on c.id=t.center_id and c.revoked_at is null
        where t.organization_id=$1 and c.user_id=$2::uuid order by t.name, t.target_id`, [org, userId]) : Promise.resolve({ rows: [], rowCount: 0 }),
    ctx.query("select device_id,ssh_target_id,rule,enabled,threshold,clear_below,samples,updated_by,updated_at from alert_rule_overrides where organization_id=$1", [org]),
    ctx.query("select id,device_id,ssh_target_id,endpoint_check_id,until,created_by from alert_mutes where organization_id=$1 and until>now() order by until", [org]),
    userId ? ctx.query("select push,email,min_severity from alert_preferences where user_id=$1 and organization_id=$2", [userId, org])
      : Promise.resolve({ rows: [], rowCount: 0 }),
    ctx.query("select id,name from endpoint_checks where organization_id=$1", [org]),
  ]);
  const sshIds = new Set(ssh.rows.map((r: any) => r.target_id as string));
  const orgLayer = new Map<string, OverrideRow>();
  const targetLayers = new Map<string, Map<string, OverrideRow>>();
  for (const r of overrides.rows as OverrideRow[]) {
    if (r.ssh_target_id && !sshIds.has(r.ssh_target_id)) continue;
    const key = r.device_id ? `d:${r.device_id}` : r.ssh_target_id ? `s:${r.ssh_target_id}` : null;
    if (!key) { orgLayer.set(r.rule, r); continue; }
    const m = targetLayers.get(key) ?? new Map<string, OverrideRow>();
    m.set(r.rule, r);
    targetLayers.set(key, m);
  }
  const names = new Map<string, string>([
    ...devices.rows.map((d: any): [string, string] => [`d:${d.id}`, d.name]),
    ...ssh.rows.map((t: any): [string, string] => [`s:${t.target_id}`, t.name]),
    ...checks.rows.map((c: any): [string, string] => [`e:${c.id}`, c.name]),
  ]);
  const muteKey = (m: any) => m.device_id ? `d:${m.device_id}` : m.ssh_target_id ? `s:${m.ssh_target_id}`
    : m.endpoint_check_id ? `e:${m.endpoint_check_id}` : null;
  const visibleMutes = mutes.rows.filter((m: any) => !m.ssh_target_id || sshIds.has(m.ssh_target_id));
  const muteOf = (key: string) => visibleMutes.find((m: any) => muteKey(m) === key);
  const orgMute = visibleMutes.find((m: any) => muteKey(m) === null);
  const pref = prefs.rows[0];
  return {
    rules: effective(orgLayer),
    targets: [
      ...devices.rows.map((d: any) => ({ kind: "agent", deviceId: d.id, sshTargetId: null, name: d.name,
        rules: effective(orgLayer, targetLayers.get(`d:${d.id}`), true), mutedUntil: iso(muteOf(`d:${d.id}`)?.until) })),
      ...ssh.rows.map((t: any) => ({ kind: "ssh", deviceId: null, sshTargetId: t.target_id, name: t.name,
        rules: effective(orgLayer, targetLayers.get(`s:${t.target_id}`), true), mutedUntil: iso(muteOf(`s:${t.target_id}`)?.until) })),
    ],
    mutes: visibleMutes.map((m: any) => {
      const key = muteKey(m);
      return {
        id: m.id, deviceId: m.device_id ?? null, sshTargetId: m.ssh_target_id ?? null, endpointCheckId: m.endpoint_check_id ?? null,
        targetName: key ? names.get(key) ?? "" : "",
        until: iso(m.until), createdBy: m.created_by,
      };
    }),
    workspaceMutedUntil: iso(orgMute?.until),
    preferences: { push: pref?.push ?? true, email: pref?.email ?? false, minSeverity: pref?.min_severity ?? "warning" },
    canEdit: roleAtLeast(principal, "admin"),
  };
}

/** null when the route is not an alert route. */
export async function handleAlerts(method: string, url: URL, principal: Principal, readBody: () => Promise<unknown>,
  ctx: AlertsContext): Promise<Reply | null> {
  const path = url.pathname;
  if (!path.startsWith("/api/alerts") && !path.startsWith("/api/alert-settings")) return null;
  const org = principal.organizationId;

  if (method === "POST" && path === "/api/alerts/sample-round") {
    if (principal.authKind !== "control" || !ctx.sampleNow) return forbidden("control");
    let deep = false;
    try { deep = Boolean(((await readBody()) as { deep?: unknown } | null)?.deep); } catch { /* empty body */ }
    return { status: 200, body: await ctx.sampleNow({ deep }) };
  }
  if (method === "POST" && path === "/api/alerts/metric-rollup") {
    if (principal.authKind !== "control" || !ctx.rollupNow) return forbidden("control");
    const body = (await readBody().catch(() => null)) as { hours?: unknown; days?: unknown } | null;
    const bounded = (v: unknown, max: number) => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max ? v : undefined);
    const hours = bounded(body?.hours, 24 * 400);
    const days = bounded(body?.days, 400);
    return { status: 200, body: await ctx.rollupNow({ ...(hours ? { hours } : {}), ...(days ? { days } : {}) }) };
  }

  if (!roleAtLeast(principal, "viewer")) return forbidden("viewer");
  const userId = await ctx.userId(principal);

  if (method === "GET" && path === "/api/alerts") {
    const parsed = listQuerySchema.safeParse(Object.fromEntries(url.searchParams));
    if (!parsed.success) return bad(parsed.error);
    return { status: 200, body: await listAlerts(ctx.query, org, userId, parsed.data) };
  }
  const one = alertPath.exec(path);
  if (method === "GET" && one) {
    const item = await getAlert(ctx.query, org, userId, one[1]!.toLowerCase());
    return item ? { status: 200, body: item } : { status: 404, body: { error: "alert_not_found" } };
  }
  const ack = ackPath.exec(path);
  if (method === "POST" && ack) {
    const id = ack[1]!.toLowerCase();
    const by = (principal.email || principal.actor).slice(0, 200);
    const updated = await ctx.query(
      `update alert_events e set state='acknowledged', acknowledged_at=now(), acknowledged_by=$3, updated_at=now()
        where e.id=$1 and e.organization_id=$2 and e.state='open'
          and (e.device_id is not null or e.endpoint_check_id is not null or exists(
            select 1 from connector_targets t join management_centers c on c.id=t.center_id and c.revoked_at is null
             where t.organization_id=e.organization_id and t.target_id=e.ssh_target_id and c.user_id=$4::uuid))
        returning e.id,e.device_id`,
      [id, org, by, userId],
    );
    const item = await getAlert(ctx.query, org, userId, id);
    if (!item) return { status: 404, body: { error: "alert_not_found" } };
    if (item.state === "resolved") return { status: 409, body: { error: "already_resolved", item } };
    if (updated.rowCount) {
      await ctx.audit(principal, item.deviceId, "alerts.acknowledge", "low", "success",
        JSON.stringify({ alert: id, rule: item.rule, ...(item.sshTargetId ? { target: item.sshTargetId } : {}) }));
    }
    return { status: 200, body: item };
  }

  const ai = aiPath.exec(path);
  if (method === "POST" && ai) {
    const id = ai[1]!.toLowerCase();
    const by = (principal.email || principal.actor).slice(0, 200);
    const updated = await ctx.query(
      `update alert_events e set ai_requested_at=now(), ai_requested_by=$3,
              state=case when e.state='open' then 'acknowledged' else e.state end,
              acknowledged_at=coalesce(e.acknowledged_at, now()), acknowledged_by=coalesce(e.acknowledged_by, $3), updated_at=now()
        where e.id=$1 and e.organization_id=$2 and e.state<>'resolved'
          and (e.device_id is not null or e.endpoint_check_id is not null or exists(
            select 1 from connector_targets t join management_centers c on c.id=t.center_id and c.revoked_at is null
             where t.organization_id=e.organization_id and t.target_id=e.ssh_target_id and c.user_id=$4::uuid))
        returning e.id`,
      [id, org, by, userId],
    );
    const item = await getAlert(ctx.query, org, userId, id);
    if (!item) return { status: 404, body: { error: "alert_not_found" } };
    if (item.state === "resolved") return { status: 409, body: { error: "already_resolved", item } };
    if (updated.rowCount) {
      await ctx.audit(principal, item.deviceId, "alerts.ai_request", "low", "success",
        JSON.stringify({ alert: id, rule: item.rule, ...(item.sshTargetId ? { target: item.sshTargetId } : {}) }));
    }
    return { status: 200, body: item };
  }

  if (method === "GET" && path === "/api/alert-settings") {
    return { status: 200, body: await settings(ctx, principal, userId) };
  }

  if (method === "PUT" && path === "/api/alert-settings/preferences") {
    if (!userId) return { status: 400, body: { error: "user_required", message: "preferences belong to a signed-in person" } };
    let body;
    try { body = preferencesSchema.parse(await readBody()); } catch (error) { return bad(error); }
    const saved = await ctx.query(
      `insert into alert_preferences(user_id,organization_id,push,email,min_severity)
       values($1,$2,coalesce($3,true),coalesce($4,false),coalesce($5,'warning'))
       on conflict (user_id,organization_id) do update set
         push=coalesce($3,alert_preferences.push), email=coalesce($4,alert_preferences.email),
         min_severity=coalesce($5,alert_preferences.min_severity), updated_at=now()
       returning push,email,min_severity`,
      [userId, org, body.push ?? null, body.email ?? null, body.minSeverity ?? null],
    );
    const r = saved.rows[0];
    return { status: 200, body: { push: r.push, email: r.email, minSeverity: r.min_severity } };
  }

  if (method === "PUT" && path === "/api/alert-settings/rules") {
    if (!roleAtLeast(principal, "admin")) return forbidden("admin");
    let body;
    try { body = ruleOverrideSchema.parse(await readBody()); } catch (error) { return bad(error); }
    const deviceId = body.deviceId?.toLowerCase() ?? null;
    const sshTargetId = body.sshTargetId ?? null;
    if (deviceId && !(await deviceInOrg(ctx.query, org, deviceId))) return { status: 404, body: { error: "device_not_found" } };
    if (sshTargetId && !(await sshVisible(ctx.query, org, userId, sshTargetId))) return { status: 404, body: { error: "target_not_found" } };
    const scope = [org, deviceId, sshTargetId, body.rule];
    const where = "organization_id=$1 and device_id is not distinct from $2::uuid and ssh_target_id is not distinct from $3::text and rule=$4";
    if (body.reset) {
      await ctx.query(`delete from alert_rule_overrides where ${where}`, scope);
    } else {
      const existing = (await ctx.query(`select enabled,threshold,clear_below,samples from alert_rule_overrides where ${where}`, scope)).rows[0];
      // Absent fields keep the stored override; null returns that field to inheriting.
      const pick = <K extends "enabled" | "threshold" | "clearBelow" | "samples">(k: K, column: string) =>
        body[k] !== undefined ? body[k] : existing ? existing[column] : null;
      const next = { enabled: pick("enabled", "enabled"), threshold: pick("threshold", "threshold"),
        clearBelow: pick("clearBelow", "clear_below"), samples: pick("samples", "samples") };
      if (next.threshold != null && next.clearBelow != null && next.clearBelow > next.threshold) {
        return { status: 400, body: { error: "invalid_request", message: "clearBelow must not be above threshold" } };
      }
      await ctx.query(
        `insert into alert_rule_overrides(organization_id,device_id,ssh_target_id,rule,enabled,threshold,clear_below,samples,updated_by)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9)
         on conflict (organization_id,(coalesce(device_id::text,'')),(coalesce(ssh_target_id,'')),rule) do update set
           enabled=excluded.enabled, threshold=excluded.threshold, clear_below=excluded.clear_below,
           samples=excluded.samples, updated_by=excluded.updated_by, updated_at=now()`,
        [...scope, next.enabled, next.threshold, next.clearBelow, next.samples, (principal.email || principal.actor).slice(0, 200)],
      );
    }
    await ctx.audit(principal, deviceId, "alerts.rule", "medium", "success", JSON.stringify({
      rule: body.rule, ...(sshTargetId ? { target: sshTargetId } : {}),
      ...(body.reset ? { reset: true } : { enabled: body.enabled, threshold: body.threshold, clearBelow: body.clearBelow, samples: body.samples }),
    }));
    const view = await settings(ctx, principal, userId);
    const target = deviceId ? view.targets.find((t) => t.deviceId === deviceId)
      : sshTargetId ? view.targets.find((t) => t.sshTargetId === sshTargetId) : null;
    const rules = target ? target.rules : view.rules;
    return { status: 200, body: { deviceId, sshTargetId, rule: rules.find((r) => r.rule === body.rule) } };
  }

  if (method === "POST" && path === "/api/alert-settings/mutes") {
    if (!roleAtLeast(principal, "admin")) return forbidden("admin");
    let body;
    try { body = muteSchema.parse(await readBody()); } catch (error) { return bad(error); }
    const deviceId = body.deviceId?.toLowerCase() ?? null;
    const sshTargetId = body.sshTargetId ?? null;
    const endpointCheckId = body.endpointCheckId?.toLowerCase() ?? null;
    if (deviceId && !(await deviceInOrg(ctx.query, org, deviceId))) return { status: 404, body: { error: "device_not_found" } };
    if (sshTargetId && !(await sshVisible(ctx.query, org, userId, sshTargetId))) return { status: 404, body: { error: "target_not_found" } };
    if (endpointCheckId && !(await checkInOrg(ctx.query, org, endpointCheckId))) return { status: 404, body: { error: "check_not_found" } };
    const saved = await ctx.query(
      `insert into alert_mutes(organization_id,device_id,ssh_target_id,endpoint_check_id,until,created_by)
       values($1,$2,$3,$4,now()+($5::int * interval '1 minute'),$6)
       on conflict (organization_id,(coalesce(device_id::text,'')),(coalesce(ssh_target_id,'')),(coalesce(endpoint_check_id::text,''))) do update set
         until=excluded.until, created_by=excluded.created_by, created_at=now()
       returning id,until`,
      [org, deviceId, sshTargetId, endpointCheckId, body.minutes, (principal.email || principal.actor).slice(0, 200)],
    );
    const row = saved.rows[0];
    await ctx.audit(principal, deviceId, "alerts.mute", "medium", "success",
      JSON.stringify({ minutes: body.minutes, ...(sshTargetId ? { target: sshTargetId } : {}), ...(endpointCheckId ? { check: endpointCheckId } : {}),
        ...(!deviceId && !sshTargetId && !endpointCheckId ? { scope: "workspace" } : {}) }));
    return { status: 200, body: { id: row.id, deviceId, sshTargetId, endpointCheckId, until: iso(row.until) } };
  }

  const mute = mutePath.exec(path);
  if (method === "DELETE" && mute) {
    if (!roleAtLeast(principal, "admin")) return forbidden("admin");
    const id = mute[1]!.toLowerCase();
    const found = (await ctx.query("select device_id,ssh_target_id,endpoint_check_id from alert_mutes where id=$1 and organization_id=$2", [id, org])).rows[0];
    if (!found || (found.ssh_target_id && !(await sshVisible(ctx.query, org, userId, found.ssh_target_id)))) {
      return { status: 404, body: { error: "mute_not_found" } };
    }
    await ctx.query("delete from alert_mutes where id=$1 and organization_id=$2", [id, org]);
    await ctx.audit(principal, found.device_id ?? null, "alerts.unmute", "medium", "success",
      JSON.stringify({ mute: id, ...(found.ssh_target_id ? { target: found.ssh_target_id } : {}),
        ...(found.endpoint_check_id ? { check: found.endpoint_check_id } : {}) }));
    return { status: 200, body: { ok: true } };
  }

  return { status: 404, body: { error: "not_found" } };
}
