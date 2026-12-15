// Disk cleanup in the apps for an agent device, over REST: the "Çöz" button
// of a full-disk alert.
//
// The apps never send people to the web panel (product rule), so they scan a
// device for what can be safely freed and clean the chosen categories here.
// These map onto the agent actions the MCP tools already use
// (server_cleanup_scan / server_cleanup_run): fixed, re-creatable categories
// on Linux (wc-server) and Windows (crates/agent/src/windows_cleanup.rs).
// The scan is read-only (viewer). A cleanup is the admin's click in the app,
// so the gateway issues the approval for that one exact action, as for the
// Konteynerler and Servisler buttons.

import { z } from "zod";
import type { AgentAction } from "./protocol.js";

export type CleanupRoute = { op: "cleanup_scan" } | { op: "cleanup_run" };

export interface MatchedCleanupRoute {
  deviceId: string;
  route: CleanupRoute;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CLEANUP = new RegExp(`^/api/devices/(${UUID})/cleanup$`, "i");

/** GET scans, POST cleans; null for anything else. */
export function matchCleanupRoute(method: string, pathname: string): MatchedCleanupRoute | null {
  const m = CLEANUP.exec(pathname);
  if (!m) return null;
  const deviceId = m[1]!.toLowerCase();
  if (method === "GET") return { deviceId, route: { op: "cleanup_scan" } };
  if (method === "POST") return { deviceId, route: { op: "cleanup_run" } };
  return null;
}

export function cleanupRole(route: CleanupRoute): "viewer" | "admin" {
  return route.op === "cleanup_run" ? "admin" : "viewer";
}

/** The platforms whose agent can clean (macOS cannot yet). */
export function cleanupSupported(platform: string | null | undefined): boolean {
  const p = String(platform ?? "").trim().toLowerCase();
  return p === "linux" || p === "windows" || p === "win32";
}

const runBody = z.object({
  ids: z.array(z.string().regex(/^[a-z-]{2,40}(@u[0-9]{1,10})?$/)).min(1).max(20),
}).strict();

export interface CleanupStep {
  action: AgentAction;
  approve: boolean;
  audit?: string;
  label: string;
}

/** The agent action for a route; throws a ZodError on bad input. */
export function cleanupStep(route: CleanupRoute, body: unknown): CleanupStep {
  if (route.op === "cleanup_scan") return { action: { kind: "server_cleanup_scan" }, approve: false, label: "" };
  const { ids } = runBody.parse(body);
  const unique = [...new Set(ids)];
  return {
    action: { kind: "server_cleanup_run", ids: unique },
    approve: true,
    audit: "app.cleanup_run",
    label: `cleanup ${unique.join(",")}`,
  };
}
