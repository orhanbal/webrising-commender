// Terminal and Files screens in the apps for an agent device, over REST.
//
// The apps never send people to the web panel (product rule), so every
// desktop and phone app opens a device's shell and folders through these
// routes. They map onto the agent actions the MCP tools already use; what
// differs is who approves: the admin typing in the app is the person, so each
// high-risk step (starting or stopping a shell, a keystroke batch, deleting a
// file) carries an approval the gateway issues for that exact action, as for
// the Süreçler "End" button. The agent scopes terminal sessions to the
// organization and actor, so one person can only read or type into their own
// shells.

import { createHash } from "node:crypto";
import { z } from "zod";
import type { AgentAction } from "./protocol.js";

export type WorkspaceRole = "viewer" | "operator" | "admin";

export type WorkspaceRoute =
  | { op: "terminal_list" }
  | { op: "terminal_start" }
  | { op: "terminal_read"; sessionId: string }
  | { op: "terminal_stop"; sessionId: string }
  | { op: "terminal_input"; sessionId: string }
  | { op: "terminal_resize"; sessionId: string }
  | { op: "files_list" }
  | { op: "files_read" }
  | { op: "files_write" }
  | { op: "files_mkdir" }
  | { op: "files_move" }
  | { op: "files_delete" };

export interface MatchedWorkspaceRoute {
  deviceId: string;
  route: WorkspaceRoute;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const TERMINAL = new RegExp(`^/api/devices/(${UUID})/terminal(?:/(${UUID})(?:/(input|resize))?)?$`, "i");
const FILES = new RegExp(`^/api/devices/(${UUID})/files(?:/(content|mkdir|move|delete))?$`, "i");

/** The route for a method and path, or null when it is not one of these. */
export function matchWorkspaceRoute(method: string, pathname: string): MatchedWorkspaceRoute | null {
  const t = TERMINAL.exec(pathname);
  if (t) {
    const deviceId = t[1]!.toLowerCase();
    const sessionId = t[2]?.toLowerCase();
    const sub = t[3]?.toLowerCase();
    if (!sessionId) {
      if (method === "GET") return { deviceId, route: { op: "terminal_list" } };
      if (method === "POST") return { deviceId, route: { op: "terminal_start" } };
      return null;
    }
    if (!sub) {
      if (method === "GET") return { deviceId, route: { op: "terminal_read", sessionId } };
      if (method === "DELETE") return { deviceId, route: { op: "terminal_stop", sessionId } };
      return null;
    }
    if (method !== "POST") return null;
    return { deviceId, route: sub === "input" ? { op: "terminal_input", sessionId } : { op: "terminal_resize", sessionId } };
  }
  const f = FILES.exec(pathname);
  if (f) {
    const deviceId = f[1]!.toLowerCase();
    const sub = f[2]?.toLowerCase();
    if (!sub) return method === "GET" ? { deviceId, route: { op: "files_list" } } : null;
    if (sub === "content") {
      if (method === "GET") return { deviceId, route: { op: "files_read" } };
      if (method === "PUT") return { deviceId, route: { op: "files_write" } };
      return null;
    }
    if (method !== "POST") return null;
    if (sub === "mkdir") return { deviceId, route: { op: "files_mkdir" } };
    if (sub === "move") return { deviceId, route: { op: "files_move" } };
    return { deviceId, route: { op: "files_delete" } };
  }
  return null;
}

/** The least role each step needs. Typing into or starting a shell and
 * deleting are the admin's (as ending a process is); saving a file, a new
 * folder and a rename are the operator's (as fs_write is over MCP). */
export function workspaceRole(route: WorkspaceRoute): WorkspaceRole {
  switch (route.op) {
    case "terminal_list":
    case "files_list":
    case "files_read":
      return "viewer";
    case "terminal_read":
    case "terminal_resize":
      // Only the actor's own sessions exist for them at the agent; reading
      // the output of a shell they may type into is no more than that.
      return "admin";
    case "files_write":
    case "files_mkdir":
    case "files_move":
      return "operator";
    case "terminal_start":
    case "terminal_stop":
    case "terminal_input":
    case "files_delete":
      return "admin";
  }
}

/** Largest file the Files screen opens; bigger ones are refused by the agent. */
export const FILE_VIEW_MAX_BYTES = 2 * 1024 * 1024;
/** Most bytes one output poll returns. */
export const TERMINAL_READ_MAX_BYTES = 64 * 1024;

const pathSchema = z.string().min(1).max(4096);
const startSchema = z.object({
  cols: z.number().int().min(10).max(500).optional(),
  rows: z.number().int().min(5).max(300).optional(),
  cwd: pathSchema.optional(),
}).strict();
const inputSchema = z.object({ dataBase64: z.string().min(1).max(64 * 1024) }).strict();
const resizeSchema = z.object({
  cols: z.number().int().min(10).max(500),
  rows: z.number().int().min(5).max(300),
}).strict();
const writeSchema = z.object({
  path: pathSchema,
  contentBase64: z.string().max(Math.ceil(FILE_VIEW_MAX_BYTES / 3) * 4),
  expectedSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  createParents: z.boolean().optional(),
}).strict();
const mkdirSchema = z.object({ path: pathSchema }).strict();
const moveSchema = z.object({ source: pathSchema, destination: pathSchema }).strict();
const deleteSchema = z.object({ path: pathSchema, recursive: z.boolean().optional() }).strict();

export interface WorkspaceStep {
  /** The agent action to send. */
  action: AgentAction;
  /** Whether the gateway issues an approval for it (high-risk actions). */
  approve: boolean;
  /** Audit tool name, or null for steps not written to the audit log (reads,
   * polls and keystrokes: the shell's start and stop are its record). */
  audit: string | null;
  /** Short, path-only audit detail. */
  label: string;
}

/**
 * The agent action for a route, built from the query and body. Throws a
 * ZodError for bad input. `files_list` without a path returns null: the
 * caller answers with the device's allowed folders instead.
 */
export function workspaceStep(route: WorkspaceRoute, query: URLSearchParams, body: unknown): WorkspaceStep | null {
  switch (route.op) {
    case "terminal_list":
      return { action: { kind: "terminal_list" }, approve: false, audit: null, label: "" };
    case "terminal_start": {
      const b = startSchema.parse(body ?? {});
      return {
        action: { kind: "terminal_start", cols: b.cols ?? 100, rows: b.rows ?? 30, ...(b.cwd ? { cwd: b.cwd } : {}) },
        approve: true, audit: "app.terminal_start", label: b.cwd ?? "",
      };
    }
    case "terminal_read":
      return { action: { kind: "terminal_read", sessionId: route.sessionId, maxBytes: TERMINAL_READ_MAX_BYTES }, approve: false, audit: null, label: "" };
    case "terminal_stop":
      return { action: { kind: "terminal_stop", sessionId: route.sessionId }, approve: true, audit: "app.terminal_stop", label: route.sessionId };
    case "terminal_input": {
      const b = inputSchema.parse(body);
      return { action: { kind: "terminal_input", sessionId: route.sessionId, dataBase64: b.dataBase64 }, approve: true, audit: null, label: "" };
    }
    case "terminal_resize": {
      const b = resizeSchema.parse(body);
      return { action: { kind: "terminal_resize", sessionId: route.sessionId, cols: b.cols, rows: b.rows }, approve: false, audit: null, label: "" };
    }
    case "files_list": {
      const path = query.get("path");
      if (!path) return null;
      return { action: { kind: "fs_list", path: pathSchema.parse(path) }, approve: false, audit: null, label: "" };
    }
    case "files_read":
      return { action: { kind: "fs_read", path: pathSchema.parse(query.get("path") ?? ""), maxBytes: FILE_VIEW_MAX_BYTES }, approve: false, audit: null, label: "" };
    case "files_write": {
      const b = writeSchema.parse(body);
      return {
        action: {
          kind: "fs_write", path: b.path, contentBase64: b.contentBase64,
          // Saving an opened file (its hash known) keeps an undo snapshot and
          // refuses a file changed since it was opened; a new file has none.
          ...(b.expectedSha256 ? { expectedSha256: b.expectedSha256.toLowerCase(), withUndo: true } : {}),
          ...(b.createParents ? { createParents: true } : {}),
        },
        approve: false, audit: "app.fs_write", label: b.path,
      };
    }
    case "files_mkdir": {
      const b = mkdirSchema.parse(body);
      return { action: { kind: "fs_mkdir", path: b.path, recursive: false }, approve: false, audit: "app.fs_mkdir", label: b.path };
    }
    case "files_move": {
      const b = moveSchema.parse(body);
      return { action: { kind: "fs_move", source: b.source, destination: b.destination }, approve: false, audit: "app.fs_move", label: `${b.source} -> ${b.destination}` };
    }
    case "files_delete": {
      const b = deleteSchema.parse(body);
      return { action: { kind: "fs_delete", path: b.path, recursive: b.recursive ?? false }, approve: true, audit: "app.fs_delete", label: b.path };
    }
  }
}

/** Whether a step's request has a JSON body to read. */
export function workspaceHasBody(route: WorkspaceRoute): boolean {
  return !["terminal_list", "terminal_read", "terminal_stop", "files_list", "files_read"].includes(route.op);
}

/** Audit risk for a step. */
export function workspaceRisk(step: WorkspaceStep): "low" | "medium" | "high" {
  if (step.approve) return "high";
  return step.audit ? "medium" : "low";
}

/** An opened file with its SHA-256, which the app sends back on save so a
 * file changed since it was opened is not overwritten. */
export function withContentSha256(data: unknown): unknown {
  const d = data as { encoding?: unknown; content?: unknown } | null;
  if (!d || typeof d.content !== "string") return data;
  const bytes = d.encoding === "base64" ? Buffer.from(d.content, "base64") : Buffer.from(d.content, "utf8");
  return { ...d, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** A Windows agent reports its allowed folders in verbatim form
 * (`\\?\C:\...`, `\\?\UNC\server\share`); the apps show and send the plain
 * form, which the agent accepts. */
export function plainRoot(root: string): string {
  if (root.startsWith("\\\\?\\UNC\\")) return "\\\\" + root.slice(8);
  if (/^\\\\\?\\[A-Za-z]:/.test(root)) return root.slice(4);
  return root;
}

/** A folder listing with plain paths (see plainRoot), so the apps can
 * compare a folder with the allowed folder it was opened from. */
export function withPlainPaths(data: unknown): unknown {
  const d = data as { path?: unknown; items?: unknown } | null;
  if (!d || typeof d !== "object") return data;
  return {
    ...d,
    ...(typeof d.path === "string" ? { path: plainRoot(d.path) } : {}),
    ...(Array.isArray(d.items) ? {
      items: d.items.map((i: { path?: unknown }) => (i && typeof i.path === "string" ? { ...i, path: plainRoot(i.path) } : i)),
    } : {}),
  };
}
