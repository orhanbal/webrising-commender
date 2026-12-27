import { centerMayUseAlerts } from "./alerts-api.js";
import { centerMayUseEndpointChecks } from "./endpoint-checks.js";
import { matchIncidentRoute } from "./incident-context.js";
import { matchMetricsRoute } from "./metric-history.js";
import { matchSshAppRoute, matchSshWorkspaceRoute } from "./ssh-app-routes.js";
import { matchContainerRoute } from "./device-containers.js";
import { matchSandboxInstallRoute, matchSandboxRoute } from "./sandboxes.js";
import { matchServiceRoute } from "./device-services.js";
import { matchCleanupRoute } from "./device-cleanup.js";
import { matchNetworkSecurityRoute } from "./network-security.js";
import { matchWorkspaceRoute } from "./device-workspace.js";
import crypto from "node:crypto";
import { db } from "./db.js";
import { newCenterToken, type Principal } from "./auth.js";
import { randomToken, sha256 } from "./security.js";
import { centerMayUseScheduledTasks } from "./scheduled-tasks-api.js";

// Management Center sign-in. The tray app starts a request and opens
// /connect-center in the browser; the signed-in admin approves it there; the
// tray app, which alone holds the request secret, redeems it once for a
// revocable center token. No password ever reaches the tray app.

const centerLinkTtlMinutes = 10;

export type CenterPlatform = "macos" | "windows" | "linux" | "android" | "ios";
export const CENTER_PLATFORMS = ["macos", "windows", "linux", "android", "ios"] as const;

export async function createCenterLink(name: string, platform: CenterPlatform | null = null) {
  const secret = randomToken(32);
  const id = crypto.randomUUID();
  await db.query(
    `insert into center_link_requests(id,secret_hash,name,platform,expires_at)
       values($1,$2,$3,$4,now()+interval '10 minutes')`,
    [id, sha256(secret), name, platform],
  );
  return { requestId: id, requestSecret: secret, expiresInSeconds: centerLinkTtlMinutes * 60 };
}

export async function getCenterLinkStatus(id: string, secret: string) {
  const client = await db.connect();
  try {
    await client.query("begin");
    const result = await client.query<{
      name: string; platform: string | null; approved_at: Date | null; approved_by: string | null;
      consumed_at: Date | null; expires_at: Date; organization_id: string | null;
    }>(
      `select name,platform,approved_at,approved_by,consumed_at,expires_at,organization_id
         from center_link_requests where id=$1 and secret_hash=$2 for update`,
      [id, sha256(secret)],
    );
    const item = result.rows[0];
    if (!item || item.expires_at.getTime() <= Date.now()) {
      await client.query("rollback");
      return { status: "expired" as const };
    }
    if (item.consumed_at) {
      await client.query("rollback");
      return { status: "consumed" as const };
    }
    if (!item.approved_at || !item.organization_id || !item.approved_by) {
      await client.query("commit");
      return { status: "pending" as const };
    }
    const token = newCenterToken();
    const center = await client.query<{ id: string }>(
      `insert into management_centers(organization_id,user_id,name,platform,token_hash)
       values($1,$2,$3,$4,$5) returning id`,
      [item.organization_id, item.approved_by, item.name, item.platform, sha256(token)],
    );
    await client.query("update center_link_requests set consumed_at=now() where id=$1", [id]);
    await client.query(
      `insert into audit_logs(organization_id,actor,tool,risk,outcome,detail)
        values($1,$2,'center.connect','high','success',$3)`,
      [item.organization_id, `user:${item.approved_by}`,
       JSON.stringify({ centerId: center.rows[0]!.id, name: item.name })],
    );
    await client.query("commit");
    return { status: "approved" as const, centerId: center.rows[0]!.id, centerToken: token, name: item.name };
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

/** Approve from a browser session; the approver must be admin or owner there. */
export async function approveCenterLink(id: string, principal: Principal, organizationId: string) {
  if (principal.authKind !== "session" || !principal.userId) {
    return { status: 403, error: "browser_session_required" };
  }
  const membership = await db.query(
    `select 1 from organization_members m join users u on u.id=m.user_id
     where m.user_id=$1 and m.organization_id=$2
       and m.role in ('admin','owner') and u.disabled_at is null limit 1`,
    [principal.userId, organizationId],
  );
  if (!membership.rowCount) return { status: 403, error: "admin_role_required" };
  const result = await db.query<{ name: string }>(
    `update center_link_requests
        set approved_at=now(),approved_by=$2,organization_id=$3
      where id=$1 and approved_at is null and consumed_at is null and expires_at>now()
      returning name`,
    [id, principal.userId, organizationId],
  );
  if (!result.rowCount) return { status: 409, error: "invalid_or_expired_request" };
  return { status: 200, ok: true, name: result.rows[0]!.name };
}

/** Name shown to the approver, so they can see which computer asks. */
export async function centerLinkName(id: string) {
  const result = await db.query<{ name: string }>(
    "select name from center_link_requests where id=$1 and approved_at is null and expires_at>now()",
    [id],
  );
  return result.rows[0]?.name ?? null;
}

/**
 * What a center token may reach. Everything else answers 403, including /mcp:
 * the tray app manages approvals, it never runs device tools.
 */
export function centerMayAccess(method: string, pathname: string) {
  if (method === "GET" && (pathname === "/api/center/me" || pathname === "/api/devices" ||
      pathname === "/api/approval-requests" || pathname === "/api/trust/autonomy")) return true;
  if (method === "GET" && /^\/api\/approval-requests\/[0-9a-f-]{36}$/i.test(pathname)) return true;
  // B03: approved operations and their delivery state (the apps' İşlemler list).
  if (method === "GET" && (pathname === "/api/operations" || /^\/api\/operations\/[0-9a-f-]{36}$/i.test(pathname))) return true;
  if (method === "POST" && (pathname === "/api/trust/autonomy" || pathname === "/api/center/disconnect")) return true;
  // P6b: Öneriler (AI remediation proposals): read, approve (stepsHash), reject, cancel;
  // and "Günlüğü sıfırla" for a corrupt operation journal.
  if (method === "GET" && (pathname === "/api/remediations" || /^\/api\/remediations\/[0-9a-f-]{36}$/i.test(pathname))) return true;
  if (method === "POST" && /^\/api\/remediations\/[0-9a-f-]{36}\/(approve|reject|cancel)$/i.test(pathname)) return true;
  if (method === "POST" && /^\/api\/devices\/[0-9a-f-]{36}\/operation-journal\/reset$/i.test(pathname)) return true;
  // AI device-removal proposals (device-removal.ts): read, approve (admin), reject.
  if (method === "GET" && (pathname === "/api/device-removals" || /^\/api\/device-removals\/[0-9a-f-]{36}$/i.test(pathname))) return true;
  if (method === "POST" && /^\/api\/device-removals\/[0-9a-f-]{36}\/(approve|reject)$/i.test(pathname)) return true;
  // Mobile: the phone registers (PUT) or forgets (DELETE) its push token.
  if ((method === "PUT" || method === "DELETE") && pathname === "/api/center/push") return true;
  // Desktop apps: the local log copies the audit trail into a folder the user chose.
  if (method === "GET" && pathname === "/api/audit/feed") return true;
  // İzleme screen and the remote agent update button.
  if (method === "GET" && pathname === "/api/fleet/health") return true;
  if (method === "POST" && /^\/api\/devices\/[0-9a-f-]{36}\/update$/i.test(pathname)) return true;
  // "Eski kaydı kaldır": an old record of a re-enrolled machine (admin; the
  // revoke route refuses a connected device for an app, docs/DEVICE_IDENTITY.md).
  if (method === "POST" && /^\/api\/devices\/[0-9a-f-]{36}\/revoke$/i.test(pathname)) return true;
  // The app reports its own update's progress; Canlı Akış (live AI activity).
  if (method === "POST" && /^\/api\/devices\/[0-9a-f-]{36}\/update-progress$/i.test(pathname)) return true;
  if (method === "GET" && pathname === "/api/live/activity") return true;
  // The app says whether it came from the Microsoft Store and if the Store has an update.
  if (method === "POST" && /^\/api\/devices\/[0-9a-f-]{36}\/app-info$/i.test(pathname)) return true;
  // Süreçler screen: list a device's processes and end one (admin; audited).
  if (method === "GET" && /^\/api\/devices\/[0-9a-f-]{36}\/processes$/i.test(pathname)) return true;
  if (method === "POST" && /^\/api\/devices\/[0-9a-f-]{36}\/processes\/kill$/i.test(pathname)) return true;
  // Settings → "Send a test notification".
  if (method === "POST" && pathname === "/api/center/push/test") return true;
  // A signed-in Center installs the agent on its own computer without a
  // second browser sign-in (one-time code, see /api/center/pairing-code).
  if (method === "POST" && pathname === "/api/center/pairing-code") return true;
  // S3: the app reports its own errors.
  if (method === "POST" && pathname === "/api/center/errors") return true;
  // A20: the app's encrypted host library (sync between the user's computers).
  if ((method === "GET" || method === "PUT") && pathname === "/api/center/library") return true;
  // A27: shared terminals.
  if ((method === "GET" || method === "POST") && pathname === "/api/center/shares") return true;
  if (method === "DELETE" && /^\/api\/center\/shares\/[0-9a-f-]{36}$/i.test(pathname)) return true;
  // A22: the team's encrypted library and its key exchange.
  if (method === "GET" && pathname === "/api/center/team") return true;
  if (method === "PUT" && (pathname === "/api/center/team/key" || pathname === "/api/center/team/wrapped-key" ||
      pathname === "/api/center/team/library")) return true;
  if (method === "POST" && /^\/api\/approval-requests\/[0-9a-f-]{36}\/(approve|deny)$/i.test(pathname)) return true;
  // Hybrid Access H3: the app publishes its shared SSH hosts and runs remote AI calls for them.
  if (method === "PUT" && pathname === "/api/center/connector/targets") return true;
  if (method === "GET" && pathname === "/api/center/connector/claim") return true;
  if (method === "POST" && /^\/api\/center\/connector\/calls\/[0-9a-f-]{36}\/result$/i.test(pathname)) return true;
  // AI permissions from the app (docs/AI_PERMISSIONS.md): trust, run as and the
  // safety net of the user's devices and own SSH targets, and their command
  // allowlists. The handlers ask for the current password on every widening
  // from a Center (adding an allowed command included).
  if (method === "GET" && pathname === "/api/ssh-targets") return true;
  if (method === "PUT" && /^\/api\/devices\/[0-9a-f-]{36}\/(trust|run-as|safety-net)$/i.test(pathname)) return true;
  if (method === "PUT" && /^\/api\/ssh-targets\/ssh-[0-9a-f]{24}\/(trust|run-as|safety-net)$/.test(pathname)) return true;
  if (/^\/api\/devices\/[0-9a-f-]{36}\/command-allowlist$/i.test(pathname) && (method === "GET" || method === "POST")) return true;
  if (method === "DELETE" && /^\/api\/devices\/[0-9a-f-]{36}\/command-allowlist\/[0-9a-f-]{36}$/i.test(pathname)) return true;
  if (/^\/api\/ssh-targets\/ssh-[0-9a-f]{24}\/command-allowlist$/.test(pathname) && (method === "GET" || method === "POST")) return true;
  if (method === "DELETE" && /^\/api\/ssh-targets\/ssh-[0-9a-f]{24}\/command-allowlist\/[0-9a-f-]{36}$/i.test(pathname)) return true;
  // Terminal and Files screens (device-workspace.ts; roles and approvals there).
  if (matchWorkspaceRoute(method, pathname)) return true;
  if (matchContainerRoute(method, pathname)) return true;
  // Test ortamları screen: list, disks, create, start, stop, reset, delete,
  // and the per-sandbox autonomy switch (roles are checked by each route).
  if (matchSandboxRoute(method, pathname) || matchSandboxInstallRoute(method, pathname)) return true;
  if (method === "PUT" && /^\/api\/sandboxes\/[0-9a-f-]{36}\/autonomy$/i.test(pathname)) return true;
  if (matchSshAppRoute(method, pathname)) return true;
  if (matchSshWorkspaceRoute(method, pathname)) return true;
  // Servisler screen (device-services.ts; viewer reads, admin actions).
  if (matchServiceRoute(method, pathname)) return true;
  // Disk cleanup, the "Çöz" of a full-disk alert (device-cleanup.ts; viewer scans, admin cleans).
  if (matchCleanupRoute(method, pathname)) return true;
  // Ağ ve güvenlik: listening ports, firewall and security summary (network-security.ts; viewer, read-only).
  if (matchNetworkSecurityRoute(method, pathname)) return true;
  // Yeniden başlat / Kapat (machine-power.ts; viewer reads the state, admin acts).
  if ((method === "GET" || method === "POST") &&
      (/^\/api\/devices\/[0-9a-f-]{36}\/power$/i.test(pathname) || /^\/api\/ssh-targets\/ssh-[0-9a-f]{24}\/power$/.test(pathname))) return true;
  // WECOMMANDER scheduled tasks: managed from the app, SSH runs claimed and reported by it.
  if (centerMayUseScheduledTasks(method, pathname)) return true;
  // Ayrıntılar: an alert's, device's or SSH server's incident context (read-only, viewer).
  if (matchIncidentRoute(method, pathname)) return true;
  // Geçmiş: a device's or SSH server's metric history (read-only, viewer).
  if (matchMetricsRoute(method, pathname)) return true;
  // Server-side alerts: the list (polled with ?since=), acknowledge, rules, mutes and preferences.
  if (centerMayUseAlerts(method, pathname)) return true;
  // Uç noktalar: endpoint checks (viewer reads; admins add, change, delete, run and try).
  if (centerMayUseEndpointChecks(method, pathname)) return true;
  return false;
}
