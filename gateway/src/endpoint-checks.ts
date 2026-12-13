// Endpoint checks (P5b, INF-16 and INF-20's certificate expiry): HTTP, TCP
// and TLS checks of a workspace, on a schedule, with alerts.
//
// A check runs from the gateway (public targets only: endpoint-probe.ts,
// url_fetch's SSRF rules) or from one agent device (the agent's typed,
// read-only endpoint_check; internal addresses allowed there). Results are
// kept 7 days. After every result the check's alerts are evaluated from the
// stored results (so a manual "Şimdi dene", a restart or another gateway
// instance all see the same streak):
//   endpoint_down  critical after N (default 2) failures in a row, resolves on the first success
//   endpoint_slow  warning after N (default 3) successes slower than the threshold (3000 ms), resolves at or below it
//   tls_expiry     warning within the check's tlsWarnDays, critical within 3 days or expired, resolves when renewed
// Workspace rule settings (PUT /api/alert-settings/rules without a device),
// muting one check (POST /api/alert-settings/mutes with endpointCheckId: it
// keeps running and its alerts still open, only push and e-mail stay quiet)
// and pausing a check (its alerts resolve) are the knobs. Alerts are alert_events with
// endpoint_check_id and subject = the check id; push and e-mail go through
// alert-notify.ts like every other alert (content-free push).
//
// The scheduler runs in one gateway instance at a time (a session advisory
// lock per tick), at most 8 checks at once, each check on its own interval
// with a per-check phase so that they spread over the interval.
//
// REST (center tokens allowed):
//   GET    /api/endpoint-checks                    (viewer)
//   GET    /api/endpoint-checks/:id                (viewer)
//   GET    /api/endpoint-checks/:id/results?hours= (viewer; 1-168, newest first, at most 500)
//   POST   /api/endpoint-checks                    (admin)
//   PATCH  /api/endpoint-checks/:id                (admin)
//   DELETE /api/endpoint-checks/:id                (admin)
//   POST   /api/endpoint-checks/:id/run            (admin: run now, stored)
//   POST   /api/endpoint-checks/test               (admin: an unsaved check, not stored)
// MCP: endpoint_checks_list (read-only). Nothing an AI calls creates or changes a check.

import dns from "node:dns";
import net from "node:net";
import { roleAtLeast, type Principal } from "./auth.js";
import {
  ENDPOINT_RULES, effectiveRules, isEndpointRule, type AlertRule, type AlertSeverity, type EndpointRule, type RuleConfig, type RuleOverride,
} from "./alerts.js";
import type { AlertChange } from "./alert-sampler.js";
import {
  CHECK_KINDS, formatHostPort, parseHostPort, targetHost,
  type CheckKind, type ExpectStatus, type HttpOptions, type ProbeResult, type ProbeSpec,
} from "./endpoint-probe.js";
import { hasCapability } from "./fleet.js";
import type { AgentAction } from "./protocol.js";
import { isPublicAddress } from "./public-net.js";

type Query = (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
type Reply = { status: number; body: unknown };

export const MAX_CHECKS_PER_WORKSPACE = 50;
export const CHECK_INTERVALS = [60, 300, 900, 3600] as const;
export const DEFAULT_INTERVAL_SECONDS = 300;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_TLS_WARN_DAYS = 14;
/** Critical when the certificate expires within this many days (or expired). */
export const TLS_CRITICAL_DAYS = 3;
export const RESULTS_MAX_HOURS = 168;
export const RESULTS_MAX_ROWS = 500;
export const CHECK_CONCURRENCY = 8;
/** The agent capability (hello) that says endpoint_check is there. */
export const ENDPOINT_CHECK_CAPABILITY = "endpoint-check";

export type Via = { kind: "gateway" } | { kind: "device"; id: string };
export type CheckInput = {
  name: string;
  kind: CheckKind;
  target: string;
  via: Via;
  intervalSeconds: number;
  timeoutMs: number;
  enabled: boolean;
  http?: HttpOptions;
  tlsWarnDays: number;
};
export type EndpointCheck = CheckInput & { id: string; createdAt: string; updatedAt: string };
export type CheckResult = ProbeResult & { checkId?: string; at: string };

export type CheckRow = {
  id: string;
  organization_id: string;
  name: string;
  kind: CheckKind;
  target: string;
  via_device_id: string | null;
  interval_seconds: number;
  timeout_ms: number;
  enabled: boolean;
  http: unknown;
  tls_warn_days: number;
  created_at: unknown;
  updated_at: unknown;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNSAFE = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/;
const UNSAFE_ALL = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g;

const iso = (v: unknown) => {
  if (v === null || v === undefined || v === "") return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

// --- validation ----------------------------------------------------------------------

export type Validated = { ok: true; value: CheckInput } | { ok: false; field: string; message: string };
const invalid = (field: string, message: string): Validated => ({ ok: false, field, message });

function normalizeTarget(kind: CheckKind, raw: string): string | null {
  const text = raw.trim();
  if (!text || text.length > 2048 || UNSAFE.test(text) || /\s/.test(text)) return null;
  if (kind === "http") {
    let url: URL;
    try { url = new URL(text); } catch { return null; }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || !url.hostname) return null;
    return text;
  }
  const hp = parseHostPort(text, kind === "tls" ? 443 : undefined);
  return hp ? formatHostPort(hp.host, hp.port) : null;
}

function normalizeHttp(raw: unknown): { ok: true; value: HttpOptions } | { ok: false; field: string; message: string } {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, field: "http", message: "http must be an object" };
  const h = raw as Record<string, unknown>;
  const method = h.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") return { ok: false, field: "http.method", message: "GET or HEAD" };
  let expect: unknown = h.expectStatus ?? "2xx";
  if (typeof expect === "string" && /^\d{3}$/.test(expect)) expect = Number(expect);
  if (!(expect === "2xx" || expect === "2xx-3xx" || (typeof expect === "number" && Number.isInteger(expect) && expect >= 100 && expect <= 599))) {
    return { ok: false, field: "http.expectStatus", message: "\"2xx\", \"2xx-3xx\" or a status code 100-599" };
  }
  const contains = h.contains;
  if (contains !== undefined && contains !== null && (typeof contains !== "string" || contains.length > 200)) {
    return { ok: false, field: "http.contains", message: "at most 200 characters" };
  }
  if (typeof contains === "string" && contains && method === "HEAD") {
    return { ok: false, field: "http.contains", message: "contains needs method GET" };
  }
  const follow = h.followRedirects ?? true;
  if (typeof follow !== "boolean") return { ok: false, field: "http.followRedirects", message: "true or false" };
  return {
    ok: true,
    value: { method, expectStatus: expect as ExpectStatus, ...(typeof contains === "string" && contains ? { contains } : {}), followRedirects: follow },
  };
}

/** A check from a request body; `base` (PATCH) supplies every absent field. Unknown fields are ignored. */
export function validateCheck(raw: unknown, base?: CheckInput): Validated {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid("body", "a JSON object");
  const r = raw as Record<string, unknown>;
  const pick = (key: keyof CheckInput) => (r[key] !== undefined ? r[key] : base?.[key]);

  const nameRaw = pick("name");
  const name = typeof nameRaw === "string" ? nameRaw.trim() : "";
  if (!name || name.length > 100 || UNSAFE.test(name)) return invalid("name", "1-100 characters");

  const kind = pick("kind");
  if (typeof kind !== "string" || !(CHECK_KINDS as readonly string[]).includes(kind)) return invalid("kind", "http, tcp or tls");
  const checkKind = kind as CheckKind;

  const targetRaw = pick("target");
  const target = typeof targetRaw === "string" ? normalizeTarget(checkKind, targetRaw) : null;
  if (!target) {
    return invalid("target", checkKind === "http" ? "an http(s) URL without credentials" : checkKind === "tcp" ? "host:port" : "host or host:port");
  }

  const viaRaw = pick("via") ?? { kind: "gateway" };
  let via: Via;
  if (!viaRaw || typeof viaRaw !== "object") return invalid("via", "{kind:\"gateway\"} or {kind:\"device\",id}");
  const v = viaRaw as Record<string, unknown>;
  if (v.kind === "gateway") via = { kind: "gateway" };
  else if (v.kind === "device" && typeof v.id === "string" && UUID.test(v.id)) via = { kind: "device", id: v.id.toLowerCase() };
  else return invalid("via", "{kind:\"gateway\"} or {kind:\"device\",id}");

  const intervalSeconds = pick("intervalSeconds") ?? DEFAULT_INTERVAL_SECONDS;
  if (!(CHECK_INTERVALS as readonly unknown[]).includes(intervalSeconds)) return invalid("intervalSeconds", "60, 300, 900 or 3600");

  const timeoutMs = pick("timeoutMs") ?? DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30_000) {
    return invalid("timeoutMs", "1000-30000");
  }

  const enabled = pick("enabled") ?? true;
  if (typeof enabled !== "boolean") return invalid("enabled", "true or false");

  const tlsWarnDays = pick("tlsWarnDays") ?? DEFAULT_TLS_WARN_DAYS;
  if (typeof tlsWarnDays !== "number" || !Number.isInteger(tlsWarnDays) || tlsWarnDays < 1 || tlsWarnDays > 90) {
    return invalid("tlsWarnDays", "1-90");
  }

  const out: CheckInput = { name, kind: checkKind, target, via, intervalSeconds: intervalSeconds as number, timeoutMs, enabled, tlsWarnDays };
  if (checkKind === "http") {
    // PATCH: the given http fields over the stored ones (null clears contains).
    const given = r.http;
    const merged = given && typeof given === "object" && !Array.isArray(given) && base?.http ? { ...base.http, ...(given as object) }
      : given !== undefined ? given : base?.http;
    const http = normalizeHttp(merged);
    if (!http.ok) return invalid(http.field, http.message);
    out.http = http.value;
  }
  return { ok: true, value: out };
}

/** Whether every address of the target is public (the gateway path). A
 *  name that does not resolve now passes: it is checked again at connect time. */
export async function targetIsPublic(kind: CheckKind, target: string,
  resolve: (host: string) => Promise<Array<{ address: string }>> = (host) => dns.promises.lookup(host, { all: true })): Promise<boolean> {
  const host = targetHost(kind, target);
  if (!host) return false;
  if (net.isIP(host)) return isPublicAddress(host);
  const lower = host.toLowerCase().replace(/\.$/, "");
  if (lower === "localhost" || lower.endsWith(".localhost")) return false;
  try {
    const addresses = await Promise.race([
      resolve(host),
      new Promise<null>((done) => setTimeout(() => done(null), 3000).unref()),
    ]);
    if (!addresses || !addresses.length) return true;
    return addresses.every((a) => isPublicAddress(a.address));
  } catch {
    return true;
  }
}

// --- rows and API shapes -------------------------------------------------------------

function httpFromRow(raw: unknown): HttpOptions {
  const parsed = normalizeHttp(raw);
  return parsed.ok ? parsed.value : { method: "GET", expectStatus: "2xx", followRedirects: true };
}

export function checkFromRow(row: CheckRow): EndpointCheck {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    target: row.target,
    via: row.via_device_id ? { kind: "device", id: row.via_device_id } : { kind: "gateway" },
    intervalSeconds: Number(row.interval_seconds),
    timeoutMs: Number(row.timeout_ms),
    enabled: Boolean(row.enabled),
    ...(row.kind === "http" ? { http: httpFromRow(row.http) } : {}),
    tlsWarnDays: Number(row.tls_warn_days),
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

export function inputFromRow(row: CheckRow): CheckInput {
  const { id: _id, createdAt: _c, updatedAt: _u, ...input } = checkFromRow(row);
  return input;
}

export function specOf(input: Pick<CheckInput, "kind" | "target" | "timeoutMs" | "http">): ProbeSpec {
  return { kind: input.kind, target: input.target, timeoutMs: input.timeoutMs, ...(input.kind === "http" ? { http: input.http } : {}) };
}

type ResultRow = {
  check_id?: string; at: unknown; ok: boolean; latency_ms: number | null; status: number | null; error: string | null;
  tls_expires_at: unknown; tls_issuer: string | null; tls_subject: string | null;
};

export function resultFromRow(r: ResultRow): CheckResult {
  const out: CheckResult = {
    ...(r.check_id ? { checkId: r.check_id } : {}),
    at: iso(r.at)!,
    ok: Boolean(r.ok),
    latencyMs: r.latency_ms === null || r.latency_ms === undefined ? null : Number(r.latency_ms),
  };
  if (r.status !== null && r.status !== undefined) out.status = Number(r.status);
  if (r.error) out.error = r.error;
  const expires = iso(r.tls_expires_at);
  if (expires) out.tlsExpiresAt = expires;
  if (r.tls_issuer) out.tlsIssuer = r.tls_issuer;
  if (r.tls_subject) out.tlsSubject = r.tls_subject;
  return out;
}

function cleanShort(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(UNSAFE_ALL, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return text || undefined;
}

/** A result as it may be stored: an agent's reply is untrusted, so only the known fields, cut and checked. */
export function cleanResult(data: unknown): ProbeResult {
  const d = data as Record<string, unknown> | null;
  if (!d || typeof d !== "object" || typeof d.ok !== "boolean") return { ok: false, latencyMs: null, error: "agent_error" };
  const latency = typeof d.latencyMs === "number" && Number.isFinite(d.latencyMs) && d.latencyMs >= 0 && d.latencyMs <= 3_600_000
    ? Math.round(d.latencyMs) : null;
  const out: ProbeResult = { ok: d.ok, latencyMs: latency };
  if (typeof d.status === "number" && Number.isInteger(d.status) && d.status >= 100 && d.status <= 999) out.status = d.status;
  const error = cleanShort(d.error, 200);
  if (error) out.error = error;
  const expires = typeof d.tlsExpiresAt === "string" ? iso(d.tlsExpiresAt) : null;
  if (expires) out.tlsExpiresAt = expires;
  const issuer = cleanShort(d.tlsIssuer, 300);
  if (issuer) out.tlsIssuer = issuer;
  const subject = cleanShort(d.tlsSubject, 300);
  if (subject) out.tlsSubject = subject;
  if (!out.ok && !out.error) out.error = "check_failed";
  return out;
}

// --- running one check ------------------------------------------------------------------

export type ProbeEnv = {
  /** The gateway path (endpoint-probe.ts probeFromGateway). */
  gateway(spec: ProbeSpec): Promise<ProbeResult>;
  /** The via device of this workspace (null: revoked or unknown). */
  device(organizationId: string, deviceId: string): Promise<{ capabilities: unknown } | null>;
  isOnline(deviceId: string): Promise<boolean>;
  agentRequest(deviceId: string, action: AgentAction, signal: AbortSignal): Promise<unknown>;
};

/** The agent's action: the check's own `kind` travels as checkKind (kind names the action). */
export function agentAction(spec: ProbeSpec): AgentAction {
  return {
    kind: "endpoint_check", checkKind: spec.kind, target: spec.target, timeoutMs: spec.timeoutMs,
    ...(spec.kind === "http" && spec.http ? { http: spec.http } : {}),
  };
}

export async function runProbe(env: ProbeEnv, organizationId: string, spec: ProbeSpec, via: Via): Promise<ProbeResult> {
  if (via.kind === "gateway") return env.gateway(spec);
  const device = await env.device(organizationId, via.id).catch(() => null);
  if (!device) return { ok: false, latencyMs: null, error: "device_not_found" };
  if (!(await env.isOnline(via.id).catch(() => false))) return { ok: false, latencyMs: null, error: "device_offline" };
  if (!hasCapability(device.capabilities, ENDPOINT_CHECK_CAPABILITY)) return { ok: false, latencyMs: null, error: "agent_update_required" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), spec.timeoutMs + 10_000);
  try {
    return cleanResult(await env.agentRequest(via.id, agentAction(spec), controller.signal));
  } catch (error) {
    if (controller.signal.aborted) return { ok: false, latencyMs: null, error: "timeout" };
    const code = (error as { code?: unknown })?.code;
    return { ok: false, latencyMs: null, error: typeof code === "string" && /^[a-z_]{2,60}$/.test(code) ? code : "agent_error" };
  } finally {
    clearTimeout(timer);
  }
}

// --- alerts ---------------------------------------------------------------------------------

export type EndpointRuleSet = Record<EndpointRule, RuleConfig>;

export function endpointRules(org: Partial<Record<AlertRule, RuleOverride>> = {}): EndpointRuleSet {
  const all = effectiveRules(org);
  return { endpoint_down: all.endpoint_down, endpoint_slow: all.endpoint_slow, tls_expiry: all.tls_expiry };
}

export type EndpointTransition =
  | { kind: "open"; rule: EndpointRule; severity: AlertSeverity; value: number | null; message: string }
  /** The open event's severity changes (tls_expiry: warning ↔ critical); notified again as open. */
  | { kind: "update"; rule: EndpointRule; severity: AlertSeverity; value: number | null; message: string }
  | { kind: "resolve"; rule: EndpointRule; value: number | null };

/** tls_expiry applies to TLS checks and https URLs. */
export function tlsApplies(kind: CheckKind, target: string) {
  return kind === "tls" || (kind === "http" && /^https:/i.test(target.trim()));
}

/** Days until the certificate expires, rounded up (0 or less: expired). */
export function daysLeft(expiresAt: string, now: number) {
  return Math.ceil((Date.parse(expiresAt) - now) / 86_400_000);
}

export function tlsMessage(name: string, days: number) {
  return days <= 0 ? `TLS sertifikasının süresi doldu: ${name}` : `TLS sertifikası ${days} gün içinde bitiyor: ${name}`;
}

/** How many of the newest results the evaluation needs. */
export function resultsNeeded(rules: EndpointRuleSet) {
  return Math.max(1, rules.endpoint_down.samples, rules.endpoint_slow.samples);
}

/**
 * The check's alerts from its newest results (newest first). `open` holds the
 * check's events that are not resolved, with their severity. Pure.
 */
export function evaluateEndpoint(check: Pick<CheckInput, "name" | "kind" | "target" | "enabled" | "tlsWarnDays">, recent: ProbeResult[],
  rules: EndpointRuleSet, open: Map<EndpointRule, AlertSeverity>, now: number): EndpointTransition[] {
  const out: EndpointTransition[] = [];
  const name = check.name;
  const resolve = (rule: EndpointRule, value: number | null = null) => { if (open.has(rule)) out.push({ kind: "resolve", rule, value }); };
  if (!check.enabled) {
    for (const rule of ENDPOINT_RULES) resolve(rule);
    return out;
  }
  const last = recent[0];
  if (!last) return out;

  const down = rules.endpoint_down;
  if (!down.enabled || last.ok) resolve("endpoint_down");
  else if (!open.has("endpoint_down") && recent.length >= down.samples && recent.slice(0, down.samples).every((r) => !r.ok)) {
    out.push({ kind: "open", rule: "endpoint_down", severity: "critical", value: null, message: `Uç nokta erişilemiyor: ${name}` });
  }

  const slow = rules.endpoint_slow;
  const threshold = slow.threshold ?? 3000;
  const isSlow = (r: ProbeResult) => r.ok && r.latencyMs !== null && r.latencyMs > threshold;
  if (!slow.enabled) resolve("endpoint_slow");
  else if (last.ok && last.latencyMs !== null && last.latencyMs <= threshold) resolve("endpoint_slow", last.latencyMs);
  else if (!open.has("endpoint_slow") && recent.length >= slow.samples && recent.slice(0, slow.samples).every(isSlow)) {
    out.push({ kind: "open", rule: "endpoint_slow", severity: "warning", value: last.latencyMs, message: `Uç nokta yavaş: ${name} (${last.latencyMs} ms)` });
  }

  const tlsRule = rules.tls_expiry;
  if (!tlsRule.enabled || !tlsApplies(check.kind, check.target)) resolve("tls_expiry");
  else if (last.tlsExpiresAt && Number.isFinite(Date.parse(last.tlsExpiresAt))) {
    // A result without a certificate (it could not connect) changes nothing here.
    const days = daysLeft(last.tlsExpiresAt, now);
    const severity: AlertSeverity | null = days <= TLS_CRITICAL_DAYS ? "critical" : days <= check.tlsWarnDays ? "warning" : null;
    const current = open.get("tls_expiry");
    if (!severity) resolve("tls_expiry", days);
    else if (!current) out.push({ kind: "open", rule: "tls_expiry", severity, value: days, message: tlsMessage(name, days) });
    else if (current !== severity) out.push({ kind: "update", rule: "tls_expiry", severity, value: days, message: tlsMessage(name, days) });
  }
  return out;
}

// --- storage ------------------------------------------------------------------------------------

export type EndpointStore = {
  /** Enabled checks of every workspace with the time of their newest result. */
  scheduled(): Promise<Array<CheckRow & { last_at: unknown }>>;
  insertResult(check: CheckRow, result: ProbeResult): Promise<CheckResult>;
  recent(checkId: string, n: number): Promise<ProbeResult[]>;
  /** The workspace's rule settings (no device or server). */
  overrides(organizationId: string): Promise<Partial<Record<AlertRule, RuleOverride>>>;
  openEvents(organizationId: string, checkId: string): Promise<Map<EndpointRule, AlertSeverity>>;
  apply(check: CheckRow, t: EndpointTransition): Promise<AlertChange | null>;
};

const CHECK_COLUMNS = "c.id,c.organization_id,c.name,c.kind,c.target,c.via_device_id,c.interval_seconds,c.timeout_ms,c.enabled,c.http,c.tls_warn_days,c.created_at,c.updated_at";

export function pgEndpointStore(query: Query): EndpointStore {
  return {
    async scheduled() {
      return (await query(
        `select ${CHECK_COLUMNS},
                (select r.at from endpoint_results r where r.check_id=c.id order by r.at desc limit 1) as last_at
           from endpoint_checks c where c.enabled order by c.organization_id, c.created_at`,
      )).rows;
    },
    async insertResult(check, r) {
      const row = (await query(
        `insert into endpoint_results(check_id,organization_id,ok,latency_ms,status,error,tls_expires_at,tls_issuer,tls_subject)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9)
         returning check_id,at,ok,latency_ms,status,error,tls_expires_at,tls_issuer,tls_subject`,
        [check.id, check.organization_id, r.ok, r.latencyMs, r.status ?? null, r.error ?? null, r.tlsExpiresAt ?? null,
          r.tlsIssuer ?? null, r.tlsSubject ?? null],
      )).rows[0];
      return resultFromRow(row);
    },
    async recent(checkId, n) {
      return (await query(
        `select at,ok,latency_ms,status,error,tls_expires_at,tls_issuer,tls_subject from endpoint_results
          where check_id=$1 order by at desc limit $2`,
        [checkId, n],
      )).rows.map(resultFromRow);
    },
    async overrides(organizationId) {
      const rows = (await query(
        `select rule,enabled,threshold,clear_below,samples from alert_rule_overrides
          where organization_id=$1 and device_id is null and ssh_target_id is null and rule = any($2::text[])`,
        [organizationId, [...ENDPOINT_RULES]],
      )).rows;
      const out: Partial<Record<AlertRule, RuleOverride>> = {};
      for (const r of rows) out[r.rule as AlertRule] = { enabled: r.enabled, threshold: r.threshold, clearBelow: r.clear_below, samples: r.samples };
      return out;
    },
    async openEvents(organizationId, checkId) {
      const rows = (await query(
        "select rule,severity from alert_events where organization_id=$1 and endpoint_check_id=$2 and state<>'resolved'",
        [organizationId, checkId],
      )).rows;
      return new Map(rows.filter((r) => isEndpointRule(r.rule)).map((r) => [r.rule as EndpointRule, r.severity as AlertSeverity]));
    },
    async apply(check, t) {
      const base = { organizationId: check.organization_id, deviceId: null, sshTargetId: null, endpointCheckId: check.id,
        name: check.name, rule: t.rule, subject: check.id };
      if (t.kind === "open") {
        const row = (await query(
          `insert into alert_events(organization_id,endpoint_check_id,rule,subject,severity,value,message)
           values($1,$2,$3,$4,$5,$6,$7) on conflict do nothing returning id`,
          [check.organization_id, check.id, t.rule, check.id, t.severity, t.value, t.message],
        )).rows[0];
        return row ? { ...base, id: row.id, severity: t.severity, state: "open", message: t.message, value: t.value } : null;
      }
      if (t.kind === "update") {
        const row = (await query(
          `update alert_events set severity=$4, value=$5, message=$6, notified_state=null, updated_at=now()
            where organization_id=$1 and endpoint_check_id=$2 and rule=$3 and state<>'resolved' and severity<>$4
            returning id`,
          [check.organization_id, check.id, t.rule, t.severity, t.value, t.message],
        )).rows[0];
        return row ? { ...base, id: row.id, severity: t.severity, state: "open", message: t.message, value: t.value } : null;
      }
      const row = (await query(
        `update alert_events set state='resolved', resolved_at=now(), updated_at=now()
          where organization_id=$1 and endpoint_check_id=$2 and rule=$3 and state<>'resolved'
          returning id,severity,message,value`,
        [check.organization_id, check.id, t.rule],
      )).rows[0];
      return row ? { ...base, id: row.id, severity: row.severity, state: "resolved", message: row.message, value: row.value ?? null } : null;
    },
  };
}

export type RecordDeps = {
  store: EndpointStore;
  notify?(changes: AlertChange[]): Promise<void>;
  now(): number;
  log(line: string): void;
};

/** The check's alerts from its stored results (after a result, an edit, a pause or a delete). */
export async function settleAlerts(check: CheckRow, deps: RecordDeps, override?: Partial<CheckInput>): Promise<AlertChange[]> {
  const input = { ...inputFromRow(check), ...override };
  const rules = endpointRules(await deps.store.overrides(check.organization_id));
  const [recent, open] = await Promise.all([
    input.enabled ? deps.store.recent(check.id, resultsNeeded(rules)) : Promise.resolve([]),
    deps.store.openEvents(check.organization_id, check.id),
  ]);
  const changes: AlertChange[] = [];
  for (const t of evaluateEndpoint(input, recent, rules, open, deps.now())) {
    try {
      const change = await deps.store.apply(check, t);
      if (change) changes.push(change);
    } catch (error) {
      deps.log(`endpoint checks: could not record ${t.kind} ${t.rule}: ${error instanceof Error ? error.message.slice(0, 120) : "error"}`);
    }
  }
  if (changes.length && deps.notify) await deps.notify(changes).catch(() => undefined);
  return changes;
}

/** Stores one result and evaluates the check's alerts. */
export async function recordResult(check: CheckRow, result: ProbeResult, deps: RecordDeps): Promise<CheckResult> {
  const stored = await deps.store.insertResult(check, result);
  await settleAlerts(check, deps).catch((error) =>
    deps.log(`endpoint checks: alerts of ${check.id} failed: ${error instanceof Error ? error.message.slice(0, 160) : "error"}`));
  return stored;
}

// --- the scheduler ---------------------------------------------------------------------------------

/** A semaphore: at most `n` runs at once. */
export function limiter(n: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function limit<T>(run: () => Promise<T>): Promise<T> {
    if (active >= n) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await run();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

/** Each check's own offset inside its interval, so checks spread out instead of all running at :00. */
export function phaseMs(id: string, intervalMs: number) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % intervalMs;
}

/** Due when no result exists yet, or the check's slot changed since its newest result. */
export function isDue(id: string, intervalSeconds: number, lastAt: number | null, now: number) {
  if (lastAt === null || !Number.isFinite(lastAt)) return true;
  const interval = intervalSeconds * 1000;
  const phase = phaseMs(id, interval);
  const slot = (t: number) => Math.floor((t - phase) / interval);
  return slot(now) > slot(lastAt) && now - lastAt >= Math.min(interval / 2, 30_000);
}

export type SchedulerDeps = RecordDeps & {
  /** The tick's lock; null when another instance holds it (skip the tick). */
  lock(): Promise<{ release(): Promise<void> } | null>;
  run(check: CheckRow): Promise<ProbeResult>;
  concurrency?: number;
};

export type TickResult = { skipped: boolean; checks: number; ran: number; durationMs: number };

export function startEndpointScheduler(deps: SchedulerDeps, tickMs: number | null = 10_000) {
  const limit = limiter(Math.max(1, deps.concurrency ?? CHECK_CONCURRENCY));
  const running = new Set<string>();
  let ticking = false;

  /** Runs one check now and records it (the scheduler, and POST …/run). */
  const runCheck = async (check: CheckRow): Promise<CheckResult> => {
    running.add(check.id);
    try {
      const result = await limit(() => deps.run(check).catch((error): ProbeResult =>
        ({ ok: false, latencyMs: null, error: error instanceof Error ? error.message.slice(0, 60) : "check_failed" })));
      return await recordResult(check, result, deps);
    } finally {
      running.delete(check.id);
    }
  };

  const tick = async (): Promise<TickResult> => {
    const started = deps.now();
    const lock = await deps.lock();
    if (!lock) return { skipped: true, checks: 0, ran: 0, durationMs: 0 };
    try {
      const rows = await deps.store.scheduled();
      const now = deps.now();
      const due = rows.filter((r) => !running.has(r.id) &&
        isDue(r.id, Number(r.interval_seconds), r.last_at ? new Date(r.last_at as string).getTime() : null, now));
      await Promise.all(due.map((row) => runCheck(row).catch((error) =>
        deps.log(`endpoint checks: ${row.id} failed: ${error instanceof Error ? error.message.slice(0, 160) : "error"}`))));
      return { skipped: false, checks: rows.length, ran: due.length, durationMs: deps.now() - started };
    } finally {
      await lock.release().catch(() => undefined);
    }
  };

  const timer = tickMs === null ? null : setInterval(() => {
    if (ticking) return;
    ticking = true;
    void tick().catch((error) => deps.log(`endpoint checks: tick failed: ${error instanceof Error ? error.message.slice(0, 200) : "error"}`))
      .finally(() => { ticking = false; });
  }, tickMs);
  timer?.unref();
  return {
    tick,
    runCheck,
    /** An unsaved check (the editor's "Dene"): the same path, nothing stored. */
    test: (organizationId: string, input: CheckInput, env: ProbeEnv) => limit(() => runProbe(env, organizationId, specOf(input), input.via)),
    stop: () => { if (timer) clearInterval(timer); },
  };
}

/** The tick's lock: a session advisory lock on its own connection. */
export async function pgAdvisoryLock(connect: () => Promise<{ query: (text: string) => Promise<{ rows: any[] }>; release(destroy?: boolean): void }>,
  key = "wecommander:endpoint-checks") {
  const client = await connect();
  const literal = key.replace(/'/g, "");
  try {
    const got = await client.query(`select pg_try_advisory_lock(hashtext('${literal}')) as ok`);
    if (!got.rows[0]?.ok) {
      client.release();
      return null;
    }
  } catch (error) {
    client.release(true);
    throw error;
  }
  return {
    async release() {
      try {
        await client.query(`select pg_advisory_unlock(hashtext('${literal}'))`);
        client.release();
      } catch {
        client.release(true);
      }
    },
  };
}

// --- the list (REST and MCP) ------------------------------------------------------------------------

export type CheckState = "up" | "down" | "unknown" | "paused";
export type CheckListItem = EndpointCheck & {
  last: CheckResult | null;
  state: CheckState;
  uptime24h: number | null;
  openAlert: { id: string; rule: string; severity: string } | null;
  /** Muted until (alert_mutes with this check): no push or e-mail for its alerts until then. */
  mutedUntil: string | null;
  /** That mute (DELETE /api/alert-settings/mutes/:id: "Sessizliği kaldır"). */
  muteId: string | null;
};

const SEVERITY_RANK: Record<string, number> = { critical: 2, warning: 1 };
const RULE_RANK: Record<string, number> = { endpoint_down: 3, tls_expiry: 2, endpoint_slow: 1 };

export async function listChecks(query: Query, organizationId: string, checkId?: string): Promise<CheckListItem[]> {
  const [checks, alerts, mutes] = await Promise.all([
    query(
      `select ${CHECK_COLUMNS},
              l.at as l_at,l.ok as l_ok,l.latency_ms as l_latency_ms,l.status as l_status,l.error as l_error,
              l.tls_expires_at as l_tls_expires_at,l.tls_issuer as l_tls_issuer,l.tls_subject as l_tls_subject,
              u.total as day_total,u.good as day_good
         from endpoint_checks c
         left join lateral (select at,ok,latency_ms,status,error,tls_expires_at,tls_issuer,tls_subject from endpoint_results r
                             where r.check_id=c.id order by r.at desc limit 1) l on true
         left join lateral (select count(*)::int as total, (count(*) filter (where r.ok))::int as good from endpoint_results r
                             where r.check_id=c.id and r.at > now() - interval '24 hours') u on true
        where c.organization_id=$1 and ($2::uuid is null or c.id=$2::uuid)
        order by lower(c.name), c.created_at`,
      [organizationId, checkId ?? null]),
    query(
      `select id,rule,severity,endpoint_check_id from alert_events
        where organization_id=$1 and endpoint_check_id is not null and state<>'resolved' and ($2::uuid is null or endpoint_check_id=$2::uuid)`,
      [organizationId, checkId ?? null]),
    query(
      `select id,endpoint_check_id,until from alert_mutes
        where organization_id=$1 and endpoint_check_id is not null and until>now() and ($2::uuid is null or endpoint_check_id=$2::uuid)`,
      [organizationId, checkId ?? null]),
  ]);
  const muteOf = new Map<string, { id: string; until: string }>(
    mutes.rows.map((m: any): [string, { id: string; until: string }] => [m.endpoint_check_id, { id: m.id, until: new Date(m.until).toISOString() }]));
  const best = new Map<string, { id: string; rule: string; severity: string }>();
  for (const a of alerts.rows) {
    const cur = best.get(a.endpoint_check_id);
    const score = (x: { rule: string; severity: string }) => (SEVERITY_RANK[x.severity] ?? 0) * 10 + (RULE_RANK[x.rule] ?? 0);
    if (!cur || score(a) > score(cur)) best.set(a.endpoint_check_id, { id: a.id, rule: a.rule, severity: a.severity });
  }
  return checks.rows.map((row: any) => {
    const check = checkFromRow(row);
    const last = row.l_at ? resultFromRow({
      check_id: row.id, at: row.l_at, ok: row.l_ok, latency_ms: row.l_latency_ms, status: row.l_status, error: row.l_error,
      tls_expires_at: row.l_tls_expires_at, tls_issuer: row.l_tls_issuer, tls_subject: row.l_tls_subject,
    }) : null;
    const total = Number(row.day_total ?? 0);
    return {
      ...check,
      last,
      state: !check.enabled ? "paused" : !last ? "unknown" : last.ok ? "up" : "down",
      uptime24h: total > 0 ? Math.round((Number(row.day_good ?? 0) / total) * 10_000) / 10_000 : null,
      openAlert: best.get(check.id) ?? null,
      mutedUntil: muteOf.get(check.id)?.until ?? null,
      muteId: muteOf.get(check.id)?.id ?? null,
    } satisfies CheckListItem;
  });
}

// --- REST ------------------------------------------------------------------------------------------------

export type EndpointApiContext = {
  query: Query;
  audit(principal: Principal, tool: string, risk: string, outcome: string, detail: string): Promise<void>;
  publicTarget(kind: CheckKind, target: string): Promise<boolean>;
  /** Runs and stores one check now (the scheduler's path). */
  runCheck(row: CheckRow): Promise<CheckResult>;
  /** Runs an unsaved check; nothing is stored. */
  testCheck(organizationId: string, input: CheckInput): Promise<ProbeResult>;
  /** Re-evaluates a check's alerts (after an edit) or resolves them (paused, deleted). */
  settle(row: CheckRow, override?: Partial<CheckInput>): Promise<unknown>;
  now?(): number;
};

const ID = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
const onePath = new RegExp(`^/api/endpoint-checks/${ID}$`, "i");
const resultsPath = new RegExp(`^/api/endpoint-checks/${ID}/results$`, "i");
const runPath = new RegExp(`^/api/endpoint-checks/${ID}/run$`, "i");

/** Routes a Management Center (app) token may reach (center-link.ts). */
export function centerMayUseEndpointChecks(method: string, pathname: string) {
  if (pathname === "/api/endpoint-checks") return method === "GET" || method === "POST";
  if (pathname === "/api/endpoint-checks/test") return method === "POST";
  if (onePath.test(pathname)) return method === "GET" || method === "PATCH" || method === "DELETE";
  if (resultsPath.test(pathname)) return method === "GET";
  if (runPath.test(pathname)) return method === "POST";
  return false;
}

const forbidden = (role: string): Reply => ({ status: 403, body: { error: "forbidden", requiredRole: role } });
const invalidReply = (field: string, message: string): Reply => ({ status: 400, body: { error: "invalid_check", field, message } });
const notFound: Reply = { status: 404, body: { error: "check_not_found" } };

export async function loadRow(query: Query, organizationId: string, id: string): Promise<CheckRow | null> {
  return (await query(`select ${CHECK_COLUMNS} from endpoint_checks c where c.id=$1 and c.organization_id=$2`, [id, organizationId])).rows[0] ?? null;
}

/** The via device must be one of this workspace's devices; a gateway check must reach a public target. */
async function admissible(ctx: EndpointApiContext, organizationId: string, input: CheckInput): Promise<Reply | null> {
  if (input.via.kind === "device") {
    const found = await ctx.query("select 1 from devices where id=$1 and organization_id=$2 and revoked_at is null", [input.via.id, organizationId]);
    if (!found.rowCount) return invalidReply("via", "not a device of this workspace");
    return null;
  }
  if (!(await ctx.publicTarget(input.kind, input.target))) {
    return { status: 400, body: { error: "target_not_public", field: "target",
      message: "The gateway checks public addresses only; check an internal address from a device (via device)." } };
  }
  return null;
}

async function readCheckBody(readBody: () => Promise<unknown>): Promise<{ ok: true; body: unknown } | { ok: false; reply: Reply }> {
  try {
    return { ok: true, body: await readBody() };
  } catch {
    return { ok: false, reply: invalidReply("body", "invalid JSON") };
  }
}

const auditDetail = (row: { id: string; kind: string }, extra: Record<string, unknown> = {}) => JSON.stringify({ check: row.id, kind: row.kind, ...extra });

/** null when the route is not an endpoint check route. */
export async function handleEndpointChecks(method: string, url: URL, principal: Principal, readBody: () => Promise<unknown>,
  ctx: EndpointApiContext): Promise<Reply | null> {
  const path = url.pathname;
  if (path !== "/api/endpoint-checks" && !path.startsWith("/api/endpoint-checks/")) return null;
  if (!roleAtLeast(principal, "viewer")) return forbidden("viewer");
  const org = principal.organizationId;
  const by = (principal.email || principal.actor).slice(0, 200);

  if (path === "/api/endpoint-checks" && method === "GET") {
    return { status: 200, body: { checks: await listChecks(ctx.query, org) } };
  }

  if (path === "/api/endpoint-checks" && method === "POST") {
    if (!roleAtLeast(principal, "admin")) return forbidden("admin");
    const read = await readCheckBody(readBody);
    if (!read.ok) return read.reply;
    const v = validateCheck(read.body);
    if (!v.ok) return invalidReply(v.field, v.message);
    const refused = await admissible(ctx, org, v.value);
    if (refused) return refused;
    const c = v.value;
    const inserted = await ctx.query(
      `insert into endpoint_checks(organization_id,name,kind,target,via_device_id,interval_seconds,timeout_ms,enabled,http,tls_warn_days,created_by)
       select $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11
        where (select count(*) from endpoint_checks where organization_id=$1) < $12
       returning id`,
      [org, c.name, c.kind, c.target, c.via.kind === "device" ? c.via.id : null, c.intervalSeconds, c.timeoutMs, c.enabled,
        c.http ? JSON.stringify(c.http) : null, c.tlsWarnDays, by, MAX_CHECKS_PER_WORKSPACE],
    );
    if (!inserted.rowCount) return { status: 409, body: { error: "limit_reached", limit: MAX_CHECKS_PER_WORKSPACE } };
    const id = inserted.rows[0].id as string;
    await ctx.audit(principal, "app.endpoint_check_create", "medium", "success", auditDetail({ id, kind: c.kind }, { via: c.via.kind }));
    const [check] = await listChecks(ctx.query, org, id);
    return { status: 200, body: { check } };
  }

  if (path === "/api/endpoint-checks/test" && method === "POST") {
    if (!roleAtLeast(principal, "admin")) return forbidden("admin");
    const read = await readCheckBody(readBody);
    if (!read.ok) return read.reply;
    // An unsaved check: a name is not needed to try it.
    const raw = read.body && typeof read.body === "object" && !Array.isArray(read.body)
      ? { name: "test", ...(read.body as object) } : read.body;
    const v = validateCheck(raw);
    if (!v.ok) return invalidReply(v.field, v.message);
    const refused = await admissible(ctx, org, v.value);
    if (refused) return refused;
    const at = new Date((ctx.now ?? Date.now)()).toISOString();
    const result = await ctx.testCheck(org, v.value);
    await ctx.audit(principal, "app.endpoint_check_test", "low", "success", JSON.stringify({ kind: v.value.kind, via: v.value.via.kind, ok: result.ok }));
    return { status: 200, body: { result: { at, ...result } } };
  }

  const one = onePath.exec(path);
  const results = resultsPath.exec(path);
  const run = runPath.exec(path);
  const id = (one ?? results ?? run)?.[1]?.toLowerCase();
  if (!id) return { status: 404, body: { error: "not_found" } };

  if (results && method === "GET") {
    const hoursRaw = url.searchParams.get("hours");
    const hours = hoursRaw === null || hoursRaw === "" ? 24 : Number(hoursRaw);
    if (!Number.isInteger(hours) || hours < 1 || hours > RESULTS_MAX_HOURS) {
      return { status: 400, body: { error: "invalid_request", field: "hours", message: `hours must be 1-${RESULTS_MAX_HOURS}` } };
    }
    if (!(await loadRow(ctx.query, org, id))) return notFound;
    const rows = (await ctx.query(
      `select check_id,at,ok,latency_ms,status,error,tls_expires_at,tls_issuer,tls_subject from endpoint_results
        where check_id=$1 and organization_id=$2 and at > now() - ($3::int * interval '1 hour')
        order by at desc limit $4`,
      [id, org, hours, RESULTS_MAX_ROWS],
    )).rows;
    return { status: 200, body: { results: rows.map(resultFromRow) } };
  }

  if (one && method === "GET") {
    const [check] = await listChecks(ctx.query, org, id);
    return check ? { status: 200, body: { check } } : notFound;
  }

  if (!roleAtLeast(principal, "admin")) {
    if ((one && (method === "PATCH" || method === "DELETE")) || (run && method === "POST")) return forbidden("admin");
    return { status: 404, body: { error: "not_found" } };
  }

  if (one && method === "PATCH") {
    const row = await loadRow(ctx.query, org, id);
    if (!row) return notFound;
    const read = await readCheckBody(readBody);
    if (!read.ok) return read.reply;
    const before = inputFromRow(row);
    const v = validateCheck(read.body, before);
    if (!v.ok) return invalidReply(v.field, v.message);
    const c = v.value;
    const placeChanged = c.kind !== before.kind || c.target !== before.target || c.via.kind !== before.via.kind ||
      (c.via.kind === "device" && before.via.kind === "device" && c.via.id !== before.via.id);
    if (placeChanged) {
      const refused = await admissible(ctx, org, c);
      if (refused) return refused;
    }
    const updated = (await ctx.query(
      `update endpoint_checks set name=$3,kind=$4,target=$5,via_device_id=$6,interval_seconds=$7,timeout_ms=$8,enabled=$9,http=$10,
              tls_warn_days=$11,updated_at=now()
        where id=$1 and organization_id=$2
        returning ${CHECK_COLUMNS.replace(/c\./g, "")}`,
      [id, org, c.name, c.kind, c.target, c.via.kind === "device" ? c.via.id : null, c.intervalSeconds, c.timeoutMs, c.enabled,
        c.http ? JSON.stringify(c.http) : null, c.tlsWarnDays],
    )).rows[0] as CheckRow | undefined;
    if (!updated) return notFound;
    // Paused: its alerts resolve; otherwise they follow the new settings (a TLS rule that no longer applies resolves).
    await ctx.settle(updated).catch(() => undefined);
    const changed = (Object.keys(c) as Array<keyof CheckInput>).filter((k) => JSON.stringify(c[k]) !== JSON.stringify(before[k]));
    await ctx.audit(principal, "app.endpoint_check_update", "medium", "success", auditDetail(updated, { changed }));
    const [check] = await listChecks(ctx.query, org, id);
    return { status: 200, body: { check } };
  }

  if (one && method === "DELETE") {
    const row = await loadRow(ctx.query, org, id);
    if (!row) return notFound;
    // Its open alerts resolve first (and are notified as resolved); the history stays.
    await ctx.settle(row, { enabled: false }).catch(() => undefined);
    await ctx.query("delete from endpoint_checks where id=$1 and organization_id=$2", [id, org]);
    await ctx.audit(principal, "app.endpoint_check_delete", "medium", "success", auditDetail(row, { name: row.name.slice(0, 100) }));
    return { status: 200, body: { ok: true } };
  }

  if (run && method === "POST") {
    const row = await loadRow(ctx.query, org, id);
    if (!row) return notFound;
    const result = await ctx.runCheck(row);
    await ctx.audit(principal, "app.endpoint_check_run", "low", "success", auditDetail(row, { ok: result.ok }));
    return { status: 200, body: { result } };
  }

  return { status: 404, body: { error: "not_found" } };
}
