// Konteynerler and Servisler screens in the apps for the person's shared SSH
// servers, over REST. Same shapes as the agent-device routes
// (device-containers.ts, device-services.ts); the call runs on the computer
// that reaches the server (ssh-connector.ts). An action is the admin's click
// in the app, which is the approval of that one action; a server shared
// read-only still refuses every change.

import { containerStep, type ContainerRoute } from "./device-containers.js";
import { serviceStep, type ServiceRoute } from "./device-services.js";
import type { AgentAction } from "./protocol.js";
import { z } from "zod";
import { matchWorkspaceRoute, TERMINAL_READ_MAX_BYTES, workspaceStep, type WorkspaceRoute } from "./device-workspace.js";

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


// ---- Terminal and Files (P1f) ----------------------------------------------
//
// The same routes, bodies and answers as an agent device's Terminal and Files
// screens (device-workspace.ts), under /api/ssh-targets/:id. Input is checked
// by workspaceStep (the device's schemas), then mapped onto the SSH tools.
// Files over SFTP are capped at MAX_REMOTE_READ (1 MiB). The terminal_* tools
// are app-only (ssh-connector.ts SSH_APP_ONLY_TOOLS): the shell runs as the
// SSH user on the person's computer, which keeps it open between calls.

const SSH_WORKSPACE = /^\/api\/ssh-targets\/(ssh-[0-9a-f]{24})(\/(?:terminal|files)(?:\/.*)?)$/;
/** Largest file opened or saved over SFTP (ssh-connector.ts MAX_REMOTE_READ/WRITE). */
export const SSH_FILE_MAX_BYTES = 1024 * 1024;

export interface MatchedSshWorkspaceRoute {
  targetId: string;
  route: WorkspaceRoute;
}

/** The Terminal or Files route of an SSH target (no terminal list: the
 *  apps keep their own session id). */
export function matchSshWorkspaceRoute(method: string, pathname: string): MatchedSshWorkspaceRoute | null {
  const m = SSH_WORKSPACE.exec(pathname);
  if (!m) return null;
  // The device matcher on the same tail (a placeholder device id).
  const matched = matchWorkspaceRoute(method, `/api/devices/00000000-0000-0000-0000-000000000000${m[2]}`);
  if (!matched || matched.route.op === "terminal_list") return null;
  return { targetId: m[1]!, route: matched.route };
}

export interface SshWorkspaceStep {
  tool: string;
  args: Record<string, unknown>;
  /** Audit name for shell start/stop and file changes; null for reads,
   *  polls, keystrokes and resizes (not written to the audit log). */
  audit: string | null;
  label: string;
}

/** Most an output poll waits on the computer for new output. */
export const SSH_TERMINAL_WAIT_MS = 1500;

/** The SSH tool call for a route; throws a ZodError on bad input. Files with
 *  no path returns null: the caller answers with the start folders. */
export function sshWorkspaceStep(route: WorkspaceRoute, query: URLSearchParams, body: unknown): SshWorkspaceStep | null {
  const step = workspaceStep(route, query, body);
  if (!step) return null;
  const a = step.action as Record<string, any>;
  const base = { audit: step.audit, label: step.label };
  switch (a.kind) {
    case "terminal_start":
      return { ...base, tool: "terminal_start", args: { cols: a.cols, rows: a.rows, ...(a.cwd ? { cwd: a.cwd } : {}) } };
    case "terminal_read":
      return { ...base, tool: "terminal_read", args: { session_id: a.sessionId, max_bytes: TERMINAL_READ_MAX_BYTES, wait_ms: SSH_TERMINAL_WAIT_MS } };
    case "terminal_input":
      return { ...base, tool: "terminal_input", args: { session_id: a.sessionId, data_base64: a.dataBase64 } };
    case "terminal_resize":
      return { ...base, tool: "terminal_resize", args: { session_id: a.sessionId, cols: a.cols, rows: a.rows } };
    case "terminal_stop":
      return { ...base, tool: "terminal_stop", args: { session_id: a.sessionId } };
    case "fs_list":
      return { ...base, tool: "fs_list", args: { path: a.path } };
    case "fs_read":
      return { ...base, tool: "fs_read", args: { path: a.path, max_bytes: SSH_FILE_MAX_BYTES } };
    case "fs_write":
      return {
        ...base, tool: "fs_write",
        args: {
          path: a.path, content_base64: a.contentBase64, create_parents: a.createParents === true,
          ...(a.expectedSha256 ? { expected_sha256: a.expectedSha256 } : {}),
        },
      };
    case "fs_mkdir":
      return { ...base, tool: "fs_mkdir", args: { path: a.path, recursive: false } };
    case "fs_move":
      return { ...base, tool: "fs_move", args: { source: a.source, destination: a.destination } };
    case "fs_delete":
      return { ...base, tool: "fs_delete", args: { path: a.path, recursive: a.recursive === true } };
    default:
      throw new z.ZodError([{ code: "custom", message: "unsupported route", path: [], input: a.kind }]);
  }
}

/** An SFTP folder listing in the agent's shape: entries → items, kind dir →
 *  type directory (a link or anything else is "other"). */
export function withSshListing(data: unknown): unknown {
  const d = data as { path?: unknown; entries?: unknown; truncated?: unknown } | null;
  if (!d || typeof d !== "object" || !Array.isArray(d.entries)) return data;
  const { entries, ...rest } = d;
  return {
    ...rest,
    items: (entries as Array<Record<string, unknown>>).map((e) => {
      const { kind, ...item } = e ?? {};
      return { ...item, type: kind === "dir" ? "directory" : kind === "file" ? "file" : "other" };
    }),
  };
}

/** Start folders of an SSH target: the SSH user's home, then /. */
export function sshRoots(home: unknown): string[] {
  const h = typeof home === "string" && home.startsWith("/") ? home : null;
  return h && h !== "/" ? [h, "/"] : ["/"];
}

/** HTTP status and body for a refused or failed SSH workspace call. The
 *  contract codes go in `error`; other failures carry the computer's
 *  sentence there (like the device routes), so "terminal session not found"
 *  reads as a closed session in the apps. */
export function sshWorkspaceError(data: { error?: string; message?: string } | null | undefined): { status: number; body: Record<string, unknown> } {
  const code = String(data?.error ?? "error");
  const message = String(data?.message ?? "");
  const status: Record<string, number> = {
    target_not_found: 404, forbidden: 403, readonly_preset: 403, connector_offline: 409, file_too_large: 413,
  };
  if (status[code]) return { status: status[code]!, body: { ok: false, error: code, code, message } };
  return { status: 422, body: { ok: false, error: message || code, code, message } };
}
