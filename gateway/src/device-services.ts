// Servisler screen in the apps for an agent device, over REST.
//
// The apps never send people to the web panel (product rule), so every
// desktop and phone app lists a device's services, reads one's logs and
// starts, stops, restarts, enables or disables one through these routes.
// Linux devices answer with systemd, Windows devices with the Service
// Control Manager and macOS devices with launchd's system domain, in the
// same shapes (crates/agent/src/windows_services.rs, macos_services.rs).
// They map onto the agent actions the MCP tools already use: the list is
// service_list, the logs are log_query with the unit: source journal on
// Linux, eventlog (System and Application event logs) on Windows and
// unifiedlog (the unified log) on macOS, chosen by the device's platform
// (`serviceLogSource`), so they have the same window, level, limit and
// masking as that tool.
// Listing and the logs are read-only (viewer). An action is the admin's
// click in the app, so the gateway issues the approval for that one exact
// action, as for the Konteynerler buttons; the agent still refuses the
// protected services. SSH targets are Linux: they take systemd units only
// (`systemdOnly`, ssh-app-routes.ts).

import { z } from "zod";
import { isWindowsServiceName, journalUnitSchema, SERVICE_ACTIONS, serviceUnitSchema, systemdServiceUnitSchema, type AgentAction } from "./protocol.js";

export type ServiceRoute = { op: "services_list" } | { op: "services_logs" } | { op: "services_action" };

export interface MatchedServiceRoute {
  deviceId: string;
  route: ServiceRoute;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SERVICES = new RegExp(`^/api/devices/(${UUID})/services(?:/(logs|action))?$`, "i");

/** The route for a method and path, or null when it is not one of these. */
export function matchServiceRoute(method: string, pathname: string): MatchedServiceRoute | null {
  const m = SERVICES.exec(pathname);
  if (!m) return null;
  const deviceId = m[1]!.toLowerCase();
  const sub = m[2]?.toLowerCase();
  if (!sub) return method === "GET" ? { deviceId, route: { op: "services_list" } } : null;
  if (sub === "logs") return method === "GET" ? { deviceId, route: { op: "services_logs" } } : null;
  return method === "POST" ? { deviceId, route: { op: "services_action" } } : null;
}

export function serviceRole(route: ServiceRoute): "viewer" | "admin" {
  return route.op === "services_action" ? "admin" : "viewer";
}

export const SERVICE_LOG_DEFAULT_MINUTES = 60;
export const SERVICE_LOG_DEFAULT_LIMIT = 200;

/** A systemd unit whose journal may be read; systemd's escapes (\x2d) are
 *  allowed for reading. */
function isJournalService(unit: string): boolean {
  return journalUnitSchema.safeParse(unit).success && unit.endsWith(".service") && !unit.startsWith("-");
}

const logsQuery = (systemdOnly: boolean) => z.object({
  // A systemd service unit, or (agent devices) a Windows service name or a
  // launchd label.
  unit: z.string().refine((unit) => isJournalService(unit) || (!systemdOnly && isWindowsServiceName(unit)),
    systemdOnly ? "a .service unit" : "a .service unit, a Windows service name or a launchd label"),
  sinceMinutes: z.coerce.number().int().min(1).max(10080).default(SERVICE_LOG_DEFAULT_MINUTES),
  limit: z.coerce.number().int().min(1).max(1000).default(SERVICE_LOG_DEFAULT_LIMIT),
  level: z.enum(["error", "warning", "info", "debug"]).optional(),
});

const actionBody = (systemdOnly: boolean) => z.object({
  unit: z.string().trim().pipe(systemdOnly ? systemdServiceUnitSchema : serviceUnitSchema),
  action: z.enum(SERVICE_ACTIONS),
});

export type ServiceLogSource = "journal" | "eventlog" | "unifiedlog";

/** A device's platform (devices.platform, the agent's OS name) as the
 *  services see it; null when unknown. */
export function servicePlatform(platform: string | null | undefined): "linux" | "windows" | "macos" | null {
  const p = String(platform ?? "").trim().toLowerCase();
  if (p === "macos" || p === "darwin" || p === "mac" || p === "osx") return "macos";
  if (p === "windows" || p === "win32") return "windows";
  if (p === "linux") return "linux";
  return null;
}

/** The log_query source for a service: by the device's platform (journal
 *  on Linux, eventlog on Windows, unifiedlog on macOS); when the platform is
 *  unknown, by the name: journal for a systemd unit, else eventlog. A macOS
 *  label (org.nginx.nginx) looks like a Windows name, so the platform
 *  decides wherever it is known. */
export function serviceLogSource(unit: string, platform?: string | null): ServiceLogSource {
  switch (servicePlatform(platform)) {
    case "macos": return "unifiedlog";
    case "windows": return "eventlog";
    case "linux": return "journal";
    default: return unit.endsWith(".service") ? "journal" : "eventlog";
  }
}

export interface ServiceStep {
  action: AgentAction;
  approve: boolean;
  /** Audit action name, for steps that change something. */
  audit?: string;
  label: string;
}

/** The agent action for a route; throws a ZodError on bad input.
 *  `systemdOnly` (SSH targets) accepts systemd units only; `platform` (the
 *  device's) picks the log source. */
export function serviceStep(route: ServiceRoute, query: URLSearchParams, body: unknown,
  { systemdOnly = false, platform }: { systemdOnly?: boolean; platform?: string | null } = {}): ServiceStep {
  if (route.op === "services_list") return { action: { kind: "service_list" }, approve: false, label: "" };
  if (route.op === "services_logs") {
    const q = logsQuery(systemdOnly).parse(Object.fromEntries(query));
    return {
      action: { kind: "log_query", source: systemdOnly ? "journal" : serviceLogSource(q.unit, platform), unit: q.unit, sinceMinutes: q.sinceMinutes, limit: q.limit,
        ...(q.level ? { level: q.level } : {}) },
      approve: false, label: "",
    };
  }
  const b = actionBody(systemdOnly).parse(body);
  return {
    action: { kind: "service_action", unit: b.unit, action: b.action },
    approve: true,
    audit: "app.service_action",
    label: `${b.action} ${b.unit}`,
  };
}

/** A journal, Event Log or unified log read (log_query) with every message masked by `mask` (the
 *  gateway's secret patterns, security.ts), on top of the agent's own
 *  masking: the app shows these lines as they are. */
export function maskJournal(data: unknown, mask: (text: string) => string): unknown {
  if (!data || typeof data !== "object") return data;
  const d = data as Record<string, unknown>;
  const out: Record<string, unknown> = { ...d };
  if (Array.isArray(d.entries)) {
    out.entries = d.entries.map((e) => e && typeof e === "object" && typeof (e as any).message === "string"
      ? { ...(e as object), message: mask((e as any).message) } : e);
  }
  if (Array.isArray(d.repeated)) {
    out.repeated = d.repeated.map((r) => r && typeof r === "object" && typeof (r as any).sample === "string"
      ? { ...(r as object), sample: mask((r as any).sample) } : r);
  }
  return out;
}
