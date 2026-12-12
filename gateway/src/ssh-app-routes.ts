// Konteynerler and Servisler screens in the apps for the person's shared SSH
// servers, over REST. Same shapes as the agent-device routes
// (device-containers.ts, device-services.ts); the call runs on the computer
// that reaches the server (ssh-connector.ts). An action is the admin's click
// in the app, which is the approval of that one action; a server shared
// read-only still refuses every change.

import { containerStep, type ContainerRoute } from "./device-containers.js";
import { serviceStep, type ServiceRoute } from "./device-services.js";
import type { AgentAction } from "./protocol.js";

export type SshAppRoute = ContainerRoute | ServiceRoute;

export interface MatchedSshAppRoute {
  targetId: string;
  route: SshAppRoute;
}

const PATH = /^\/api\/ssh-targets\/(ssh-[0-9a-f]{24})\/(containers|services)(?:\/(logs|action))?$/;

export function matchSshAppRoute(method: string, pathname: string): MatchedSshAppRoute | null {
  const m = PATH.exec(pathname);
  if (!m) return null;
  const targetId = m[1]!;
  const containers = m[2] === "containers";
  const sub = m[3];
  if (!sub) {
    if (method !== "GET") return null;
    return { targetId, route: containers ? { op: "containers_list" } : { op: "services_list" } };
  }
  if (sub === "logs") {
    if (method !== "GET") return null;
    return { targetId, route: containers ? { op: "containers_logs" } : { op: "services_logs" } };
  }
  if (method !== "POST") return null;
  return { targetId, route: containers ? { op: "containers_action" } : { op: "services_action" } };
}

export function sshAppRole(route: SshAppRoute): "viewer" | "admin" {
  return route.op === "containers_action" || route.op === "services_action" ? "admin" : "viewer";
}

export interface SshAppStep {
  tool: string;
  args: Record<string, unknown>;
  /** Audit name for changes. */
  audit?: string;
  label: string;
}

/** The SSH tool call for a route; throws a ZodError on bad input. A
 *  service's journal is service_logs (wc_server's service_journal), with the
 *  device route's query, defaults and limits, in log_query's shape. */
export function sshAppStep(route: SshAppRoute, query: URLSearchParams, body: unknown): SshAppStep {
  if (route.op === "services_logs") {
    const q = serviceStep(route, query, body, { systemdOnly: true }).action as Extract<AgentAction, { kind: "log_query" }>;
    return {
      tool: "service_logs",
      args: { unit: q.unit, since_minutes: q.sinceMinutes, limit: q.limit, ...(q.level ? { level: q.level } : {}) },
      label: "",
    };
  }
  const step = route.op.startsWith("containers")
    ? containerStep(route as ContainerRoute, query, body)
    : serviceStep(route as ServiceRoute, query, body, { systemdOnly: true });
  const { kind, ...args } = step.action as { kind: string } & Record<string, unknown>;
  return {
    tool: kind,
    args,
    ...(step.audit ? { audit: step.audit } : {}),
    label: step.label,
  };
}

