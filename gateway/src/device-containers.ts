// Konteynerler screen in the apps for an agent device, over REST.
//
// The apps never send people to the web panel (product rule), so every
// desktop and phone app lists a device's Docker containers, reads one's logs
// and starts, stops or restarts one through these routes. They map onto the
// agent actions the MCP tools already use. Listing and logs are read-only
// (viewer; logs are masked as for the MCP tool). An action is the admin's
// click in the app, so the gateway issues the approval for that one exact
// action, as for the Süreçler "End" button; the agent still refuses
// WECOMMANDER's own containers.

import { z } from "zod";
import { dockerContainerSchema, dockerDaemonSchema, dockerSinceSchema, type AgentAction } from "./protocol.js";

export type ContainerRoute = { op: "containers_list" } | { op: "containers_logs" } | { op: "containers_action" };

export interface MatchedContainerRoute {
  deviceId: string;
  route: ContainerRoute;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CONTAINERS = new RegExp(`^/api/devices/(${UUID})/containers(?:/(logs|action))?$`, "i");

/** The route for a method and path, or null when it is not one of these. */
export function matchContainerRoute(method: string, pathname: string): MatchedContainerRoute | null {
  const m = CONTAINERS.exec(pathname);
  if (!m) return null;
  const deviceId = m[1]!.toLowerCase();
  const sub = m[2]?.toLowerCase();
  if (!sub) return method === "GET" ? { deviceId, route: { op: "containers_list" } } : null;
  if (sub === "logs") return method === "GET" ? { deviceId, route: { op: "containers_logs" } } : null;
  return method === "POST" ? { deviceId, route: { op: "containers_action" } } : null;
}

export function containerRole(route: ContainerRoute): "viewer" | "admin" {
  return route.op === "containers_action" ? "admin" : "viewer";
}

export const CONTAINER_LOG_DEFAULT_TAIL = 300;

const logsQuery = z.object({
  daemon: dockerDaemonSchema.default("system"),
  container: dockerContainerSchema,
  tail: z.coerce.number().int().min(1).max(2000).default(CONTAINER_LOG_DEFAULT_TAIL),
  since: dockerSinceSchema.optional(),
});

const actionBody = z.object({
  daemon: dockerDaemonSchema.default("system"),
  container: dockerContainerSchema,
  action: z.enum(["start", "stop", "restart"]),
  name: z.string().max(256).optional(),
});

export interface ContainerStep {
  action: AgentAction;
  approve: boolean;
  /** Audit action name, for steps that change something. */
  audit?: string;
  label: string;
}

/** The agent action for a route; throws a ZodError on bad input. */
export function containerStep(route: ContainerRoute, query: URLSearchParams, body: unknown): ContainerStep {
  if (route.op === "containers_list") {
    const daemon = query.get("daemon");
    return {
      action: { kind: "docker_containers_list", ...(daemon ? { daemon: dockerDaemonSchema.parse(daemon) } : {}) },
      approve: false, label: "",
    };
  }
  if (route.op === "containers_logs") {
    const q = logsQuery.parse(Object.fromEntries(query));
    return {
      action: { kind: "docker_container_logs", daemon: q.daemon, container: q.container, tail: q.tail,
        ...(q.since ? { since: q.since } : {}) },
      approve: false, label: "",
    };
  }
  const b = actionBody.parse(body);
  const who = (b.name ?? "").replace(/^\//, "").slice(0, 80) || b.container.slice(0, 12);
  return {
    action: { kind: "docker_container_action", daemon: b.daemon, container: b.container, action: b.action },
    approve: true,
    audit: "app.docker_action",
    label: `${b.action} ${who}${b.daemon === "system" ? "" : `@${b.daemon}`}`,
  };
}

export type ContainerHealth = "healthy" | "unhealthy" | "starting" | null;

/** Docker's health check result, from its status text ("Up 3 hours (healthy)"). */
export function healthFromStatus(status: unknown): ContainerHealth {
  const s = String(status ?? "").toLowerCase();
  if (s.includes("(unhealthy)")) return "unhealthy";
  if (s.includes("(healthy)")) return "healthy";
  if (s.includes("(health: starting)")) return "starting";
  return null;
}

/** Adds `health` to every container and a `summary` the apps show at the top:
 *  how many run, stopped, are unhealthy or keep restarting. */
export function withContainerHealth(data: unknown): unknown {
  if (!data || typeof data !== "object" || !Array.isArray((data as any).daemons)) return data;
  const summary = { total: 0, running: 0, stopped: 0, unhealthy: 0, restarting: 0 };
  const daemons = (data as any).daemons.map((d: any) => {
    if (!d || typeof d !== "object" || !Array.isArray(d.containers)) return d;
    return {
      ...d,
      containers: d.containers.map((c: any) => {
        if (!c || typeof c !== "object") return c;
        const health = healthFromStatus(c.status);
        const state = String(c.state ?? "");
        summary.total++;
        if (state === "running") summary.running++;
        else if (state === "restarting") summary.restarting++;
        else summary.stopped++;
        if (health === "unhealthy") summary.unhealthy++;
        return { ...c, health };
      }),
    };
  });
  return { ...(data as object), daemons, summary };
}
