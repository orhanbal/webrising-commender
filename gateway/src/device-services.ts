// Servisler screen in the apps for an agent device, over REST.
//
// The apps never send people to the web panel (product rule), so every
// desktop and phone app lists a device's systemd services, reads one's
// journal and starts, stops, restarts, enables or disables one through these
// routes. They map onto the agent actions the MCP tools already use: the
// list is service_list, the journal is log_query (source journal, unit), so
// it has the same window, level, limit and masking as that tool. Listing and
// the journal are read-only (viewer). An action is the admin's click in the
// app, so the gateway issues the approval for that one exact action, as for
// the Konteynerler buttons; the agent still refuses the protected services.

import { z } from "zod";
import { journalUnitSchema, SERVICE_ACTIONS, serviceUnitSchema, type AgentAction } from "./protocol.js";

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

const logsQuery = z.object({
  // A service unit; systemd's escapes (\x2d) are allowed for reading.
  unit: journalUnitSchema.refine((unit) => unit.endsWith(".service") && !unit.startsWith("-"), "a .service unit"),
  sinceMinutes: z.coerce.number().int().min(1).max(10080).default(SERVICE_LOG_DEFAULT_MINUTES),
  limit: z.coerce.number().int().min(1).max(1000).default(SERVICE_LOG_DEFAULT_LIMIT),
  level: z.enum(["error", "warning", "info", "debug"]).optional(),
});

const actionBody = z.object({
  unit: z.string().trim().pipe(serviceUnitSchema),
  action: z.enum(SERVICE_ACTIONS),
});

export interface ServiceStep {
  action: AgentAction;
  approve: boolean;
  /** Audit action name, for steps that change something. */
  audit?: string;
  label: string;
}

/** The agent action for a route; throws a ZodError on bad input. */
export function serviceStep(route: ServiceRoute, query: URLSearchParams, body: unknown): ServiceStep {
  if (route.op === "services_list") return { action: { kind: "service_list" }, approve: false, label: "" };
  if (route.op === "services_logs") {
    const q = logsQuery.parse(Object.fromEntries(query));
    return {
      action: { kind: "log_query", source: "journal", unit: q.unit, sinceMinutes: q.sinceMinutes, limit: q.limit,
        ...(q.level ? { level: q.level } : {}) },
      approve: false, label: "",
    };
  }
  const b = actionBody.parse(body);
  return {
    action: { kind: "service_action", unit: b.unit, action: b.action },
    approve: true,
    audit: "app.service_action",
    label: `${b.action} ${b.unit}`,
  };
}

/** A journal read (log_query) with every message masked by `mask` (the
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
