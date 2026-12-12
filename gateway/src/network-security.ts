// Ağ ve güvenlik in the apps (P5c, INF-17 and INF-20): a device's or shared
// SSH server's listening ports and firewall, and a short security summary,
// over REST, read-only (viewer).
//
// GET /api/devices/:id/network and /api/ssh-targets/:id/network
//   → {ports: listening_ports | {error}, firewall: firewall_status | {error}}
//     (both read in parallel; one failing becomes {error} in its place).
// GET /api/devices/:id/security and /api/ssh-targets/:id/security
//   → security_summary {checks, generatedAt}, plus tls_certificates from the
//     workspace's endpoint checks (P5b) whose host is the machine's name or
//     hostname, when there are such checks.
//
// The reads are the agent's listening_ports, firewall_status and
// security_summary (Linux, Windows and macOS: crates/agent) and, on SSH
// servers, the same wc-server scripts on the person's computer
// (crates/wc-app-core). An agent that does not report the network-security
// capability answers agent_update_required. Details are masked again here
// and kept short.

import { parseHostPort } from "./endpoint-probe.js";
import { daysLeft, tlsApplies, TLS_CRITICAL_DAYS } from "./endpoint-checks.js";

export const NETWORK_SECURITY_CAPABILITY = "network-security";
/** The agent actions (and MCP tools) of this feature; all read-only. */
export const NETWORK_SECURITY_KINDS = ["listening_ports", "firewall_status", "security_summary"] as const;
export type NetworkSecurityKind = typeof NETWORK_SECURITY_KINDS[number];
export const MAX_DETAIL = 300;

export type NetworkSecurityRoute = {
  scope: "device" | "ssh";
  id: string;
  op: "network" | "security";
};

const DEVICE = /^\/api\/devices\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(network|security)$/i;
const SSH = /^\/api\/ssh-targets\/(ssh-[0-9a-f]{24})\/(network|security)$/;

/** The route for a method and path, or null. Only GET. */
export function matchNetworkSecurityRoute(method: string, pathname: string): NetworkSecurityRoute | null {
  if (method !== "GET") return null;
  const d = DEVICE.exec(pathname);
  if (d) return { scope: "device", id: d[1]!.toLowerCase(), op: d[2]!.toLowerCase() as "network" | "security" };
  const s = SSH.exec(pathname);
  if (s) return { scope: "ssh", id: s[1]!, op: s[2] as "network" | "security" };
  return null;
}

/** A detail cut to MAX_DETAIL characters, on one line. */
export function clipDetail(text: string): string {
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  const chars = [...flat];
  return chars.length > MAX_DETAIL ? chars.slice(0, MAX_DETAIL).join("") + "…" : flat;
}

export type SecurityCheck = { id: string; status: "ok" | "warn" | "critical" | "unknown"; title: string; detail: string };

/** A security_summary with every title and detail masked and cut. */
export function maskSummary(data: unknown, mask: (text: string) => string): unknown {
  if (!data || typeof data !== "object") return data;
  const d = data as Record<string, unknown>;
  if (!Array.isArray(d.checks)) return data;
  return {
    ...d,
    checks: d.checks.map((c) => {
      if (!c || typeof c !== "object") return c;
      const check = c as Record<string, unknown>;
      return {
        ...check,
        ...(typeof check.title === "string" ? { title: clipDetail(mask(check.title)) } : {}),
        ...(typeof check.detail === "string" ? { detail: clipDetail(mask(check.detail)) } : {}),
      };
    }),
  };
}

/** A firewall_status with its free text masked. */
export function maskFirewall(data: unknown, mask: (text: string) => string): unknown {
  if (!data || typeof data !== "object") return data;
  const d = { ...(data as Record<string, unknown>) };
  for (const key of ["summary", "error"]) if (typeof d[key] === "string") d[key] = clipDetail(mask(d[key] as string));
  return d;
}

// ---- tls_certificates --------------------------------------------------------

export type TlsCheckRow = {
  name: string;
  kind: string;
  target: string;
  tls_warn_days: number;
  enabled: boolean;
  tls_expires_at: string | Date | null;
};

/** The host an endpoint check reaches (lower case), or null. */
export function endpointHost(kind: string, target: string): string | null {
  const t = target.trim();
  if (kind === "http") {
    try { return new URL(t).hostname.replace(/^\[|\]$/g, "").toLowerCase() || null; } catch { return null; }
  }
  return parseHostPort(t, 443)?.host.toLowerCase() ?? null;
}

/** Whether `host` is this machine: its name or hostname, or a name under it
 *  (web1 matches web1.example.com). */
export function hostMatches(host: string, names: Array<string | null | undefined>): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return names.some((raw) => {
    const n = String(raw ?? "").trim().toLowerCase().replace(/\.$/, "");
    return n.length > 0 && (h === n || h.startsWith(n + "."));
  });
}

/** The tls_certificates check from the endpoint checks whose host is this
 *  machine; null when there are none. Worst wins: expired or within
 *  TLS_CRITICAL_DAYS critical, within the check's warning days warn. */
export function tlsCertificatesCheck(rows: TlsCheckRow[], names: Array<string | null | undefined>, now = Date.now()): SecurityCheck | null {
  const mine = rows.filter((r) => tlsApplies(r.kind as any, r.target) && (() => {
    const host = endpointHost(r.kind, r.target);
    return host !== null && hostMatches(host, names);
  })());
  if (!mine.length) return null;
  const read = mine.filter((r) => r.tls_expires_at)
    .map((r) => {
      const expires = r.tls_expires_at instanceof Date ? r.tls_expires_at.toISOString() : String(r.tls_expires_at);
      const days = daysLeft(expires, now);
      const status: SecurityCheck["status"] = days <= TLS_CRITICAL_DAYS ? "critical" : days <= r.tls_warn_days ? "warn" : "ok";
      return { name: r.name, days, status };
    })
    .sort((a, b) => a.days - b.days);
  if (!read.length) {
    return { id: "tls_certificates", status: "unknown", title: "TLS certificates",
      detail: clipDetail(`No certificate read yet for ${mine.length} endpoint check${mine.length === 1 ? "" : "s"}`) };
  }
  const rank = { ok: 0, unknown: 0, warn: 1, critical: 2 } as const;
  const worst = read.reduce<SecurityCheck["status"]>((w, r) => (rank[r.status] > rank[w] ? r.status : w), "ok");
  const parts = read.slice(0, 5).map((r) => r.days <= 0 ? `${r.name}: expired` : `${r.name}: ${r.days} day${r.days === 1 ? "" : "s"} left`);
  if (read.length > 5) parts.push(`(+${read.length - 5} more)`);
  return { id: "tls_certificates", status: worst, title: "TLS certificates", detail: clipDetail(parts.join("; ")) };
}

/** Endpoint checks with their newest certificate expiry. */
export async function loadTlsRows(query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }>, organizationId: string): Promise<TlsCheckRow[]> {
  const result = await query(
    `select c.name,c.kind,c.target,c.tls_warn_days,c.enabled,r.tls_expires_at
       from endpoint_checks c
       left join lateral (
         select tls_expires_at from endpoint_results
          where check_id=c.id and tls_expires_at is not null
          order by at desc limit 1) r on true
      where c.organization_id=$1 and c.kind in ('http','tls')`,
    [organizationId]);
  return result.rows as TlsCheckRow[];
}

// ---- the route ---------------------------------------------------------------

export type Reply = { status: number; body: unknown };

export type DeviceDeps = {
  /** The device in the principal's workspace, or null. */
  device(): Promise<{ name: string; hostname: string; capabilities: unknown } | null>;
  isOnline(): Promise<boolean>;
  hasCapability(capabilities: unknown, capability: string): boolean;
  request(kind: NetworkSecurityKind): Promise<unknown>;
  tlsRows(): Promise<TlsCheckRow[]>;
  mask(text: string): string;
  redactError(error: unknown): string;
};

/** {error} for a failed half of /network. */
const failed = (error: string) => ({ error });

export async function deviceNetworkSecurity(op: "network" | "security", deps: DeviceDeps): Promise<Reply> {
  const device = await deps.device();
  if (!device) return { status: 404, body: { error: "device_not_found" } };
  if (!(await deps.isOnline())) return { status: 409, body: { error: "device_offline" } };
  if (!deps.hasCapability(device.capabilities, NETWORK_SECURITY_CAPABILITY)) {
    return { status: 422, body: { ok: false, error: "agent_update_required",
      message: "Bu cihazın ajanı ağ ve güvenlik bilgisini okuyamayacak kadar eski. Önce ajanı güncelleyin." } };
  }
  const why = (error: unknown) => deps.redactError(error);
  if (op === "network") {
    const [ports, firewall] = await Promise.allSettled([deps.request("listening_ports"), deps.request("firewall_status")]);
    return { status: 200, body: {
      ports: ports.status === "fulfilled" ? ports.value : failed(why(ports.reason)),
      firewall: firewall.status === "fulfilled" ? maskFirewall(firewall.value, deps.mask) : failed(why(firewall.reason)),
    } };
  }
  let summary: unknown;
  try {
    summary = await deps.request("security_summary");
  } catch (error) {
    return { status: 422, body: { ok: false, error: why(error) } };
  }
  return { status: 200, body: await withTls(maskSummary(summary, deps.mask), deps.tlsRows, [device.name, device.hostname]) };
}

async function withTls(summary: unknown, rows: () => Promise<TlsCheckRow[]>, names: Array<string | null | undefined>) {
  if (!summary || typeof summary !== "object" || !Array.isArray((summary as any).checks)) return summary;
  let tls: SecurityCheck | null = null;
  try { tls = tlsCertificatesCheck(await rows(), names); } catch { tls = null; }
  if (!tls) return summary;
  return { ...(summary as object), checks: [...(summary as any).checks, tls] };
}

export type SshOutcome = { data: unknown; isError: boolean };
export type SshDeps = {
  /** The target's name, or null when this principal cannot see it. */
  targetName(): Promise<string | null>;
  call(tool: NetworkSecurityKind): Promise<SshOutcome>;
  tlsRows(): Promise<TlsCheckRow[]>;
  mask(text: string): string;
};

/** HTTP status of an SSH call's error code (the P2c routes' mapping). */
export function sshStatus(code: string): number {
  return code === "target_not_found" ? 404 : code === "forbidden" ? 403 : code === "connector_offline" ? 409 : 422;
}

const TARGET_LEVEL = new Set(["target_not_found", "forbidden", "connector_offline"]);

function sshError(out: SshOutcome): { code: string; message: string } {
  const d = (out.data ?? {}) as { error?: string; message?: string };
  const code = String(d.error ?? "error");
  return { code, message: String(d.message ?? code) };
}

export async function sshNetworkSecurity(op: "network" | "security", deps: SshDeps): Promise<Reply> {
  const fail = (out: SshOutcome): Reply => {
    const e = sshError(out);
    return { status: sshStatus(e.code), body: { ok: false, error: e.message, code: e.code } };
  };
  if (op === "network") {
    const [ports, firewall] = await Promise.all([deps.call("listening_ports"), deps.call("firewall_status")]);
    // The server or the computer is not reachable: one answer for both.
    for (const out of [ports, firewall]) if (out.isError && TARGET_LEVEL.has(sshError(out).code)) return fail(out);
    return { status: 200, body: {
      ports: ports.isError ? failed(sshError(ports).message) : ports.data,
      firewall: firewall.isError ? failed(sshError(firewall).message) : maskFirewall(firewall.data, deps.mask),
    } };
  }
  const out = await deps.call("security_summary");
  if (out.isError) return fail(out);
  const name = await deps.targetName().catch(() => null);
  return { status: 200, body: await withTls(maskSummary(out.data, deps.mask), deps.tlsRows, [name]) };
}
