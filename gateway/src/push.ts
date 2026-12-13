// Phone push for approvals (WECOMMANDER for Android and iOS).
//
// A push carries no operation text: only "an approval request exists" (its
// id and expiry) or "it was decided". The phone then reads the request over
// its own authenticated connection, so Google and Apple never see what the
// AI asked for. Android uses Firebase Cloud Messaging (HTTP v1, a service
// account in FCM_SERVICE_ACCOUNT); nothing else of Firebase is used.

import crypto from "node:crypto";
import { db } from "./db.js";

export type PushProvider = "fcm" | "apns";
export type PushMessage =
  | { type: "approval"; id: string; expiresAt: string }
  | { type: "approval_decided"; id: string; status: string }
  | { type: "test"; id: string }
  // Server-side alerts (alert-notify.ts): only the event id and its new state;
  // the phone reads /api/alerts/:id. A digest says only how many are new.
  | { type: "alert"; id: string; state: "open" | "resolved" }
  | { type: "alert_digest"; id: string; count: number }
  // P6b remediation proposals: only the proposal id and its state; the
  // phone reads /api/remediations/:id (PROPOSED: waits for a decision).
  | { type: "remediation"; id: string; state: string }
  // AI device-removal proposals (device-removal.ts): the proposal id and its
  // state; the phone reads /api/device-removals.
  | { type: "device_removal"; id: string; state: string };

type Query = <T = Record<string, unknown>>(text: string, values?: unknown[]) => Promise<{ rows: T[]; rowCount: number | null }>;

export type PushDeps = {
  query: Query;
  fetch: typeof fetch;
  now: () => number;
  serviceAccount: () => ServiceAccount | null;
};

export type ServiceAccount = { project_id: string; client_email: string; private_key: string; token_uri?: string };

const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const MAX_RECIPIENTS = 50;

/** FCM_SERVICE_ACCOUNT: the service account JSON, as is or base64. */
/** One log line about phone push, for the startup log (never the key itself). */
export function pushStatus(raw = process.env.FCM_SERVICE_ACCOUNT): string {
  if (!raw?.trim()) return "Phone push: off (FCM_SERVICE_ACCOUNT not set)";
  const account = readServiceAccount(raw);
  return account ? `Phone push: FCM on for project ${account.project_id}`
    : "Phone push: off (FCM_SERVICE_ACCOUNT is set but is not a service account JSON, or base64 of one)";
}

export function readServiceAccount(raw = process.env.FCM_SERVICE_ACCOUNT): ServiceAccount | null {
  if (!raw?.trim()) return null;
  try {
    const text = raw.trim().startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
    const parsed = JSON.parse(text) as Partial<ServiceAccount>;
    if (typeof parsed.project_id !== "string" || typeof parsed.client_email !== "string" ||
        typeof parsed.private_key !== "string") return null;
    return parsed as ServiceAccount;
  } catch {
    return null;
  }
}

const defaultDeps: PushDeps = {
  query: (text, values) => db.query(text, values as unknown[]) as never,
  fetch: (...args) => fetch(...args),
  now: () => Date.now(),
  serviceAccount: () => readServiceAccount(),
};

/** A token as FCM and APNs issue them: bounded, no spaces or control text. */
export function validPushToken(token: string) {
  return token.length >= 20 && token.length <= 4096 && /^[A-Za-z0-9:_\-.]+$/.test(token);
}

export async function savePushToken(centerId: string, provider: PushProvider, token: string, deps = defaultDeps) {
  // One phone token per Center; the same token moved to a new sign-in leaves the old one.
  await deps.query("delete from center_push_tokens where token=$1 and center_id<>$2", [token, centerId]);
  await deps.query(
    `insert into center_push_tokens(center_id,provider,token) values($1,$2,$3)
     on conflict (center_id) do update set provider=excluded.provider,token=excluded.token,updated_at=now()`,
    [centerId, provider, token],
  );
}

export async function deletePushToken(centerId: string, deps = defaultDeps) {
  await deps.query("delete from center_push_tokens where center_id=$1", [centerId]);
}

let cachedAccess: { email: string; token: string; until: number } | null = null;

function base64url(input: Buffer | string) {
  return Buffer.from(input).toString("base64url");
}

async function fcmAccessToken(account: ServiceAccount, deps: PushDeps) {
  const now = deps.now();
  if (cachedAccess && cachedAccess.email === account.client_email && cachedAccess.until > now + 60_000) {
    return cachedAccess.token;
  }
  const audience = account.token_uri || "https://oauth2.googleapis.com/token";
  const iat = Math.floor(now / 1000);
  const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify({
    iss: account.client_email, scope: FCM_SCOPE, aud: audience, iat, exp: iat + 3600,
  }))}`;
  const signature = crypto.sign("RSA-SHA256", Buffer.from(unsigned), account.private_key);
  const response = await deps.fetch(audience, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${base64url(signature)}`,
    }).toString(),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`fcm_auth_${response.status}`);
  const body = await response.json() as { access_token?: string; expires_in?: number };
  if (!body.access_token) throw new Error("fcm_auth_no_token");
  cachedAccess = { email: account.client_email, token: body.access_token, until: now + (body.expires_in ?? 3600) * 1000 };
  return body.access_token;
}

/** FCM data message: every value a string, high priority so a dozing phone wakes. */
export function fcmBody(token: string, message: PushMessage, now: number) {
  const data: Record<string, string> = { type: message.type, id: message.id };
  let ttlSeconds = 300;
  if (message.type === "approval") {
    data.expiresAt = message.expiresAt;
    ttlSeconds = Math.max(0, Math.min(3600, Math.round((Date.parse(message.expiresAt) - now) / 1000)));
  } else if (message.type === "approval_decided") {
    data.status = message.status;
  } else if (message.type === "alert") {
    data.state = message.state;
  } else if (message.type === "remediation" || message.type === "device_removal") {
    data.state = message.state;
  } else if (message.type === "alert_digest") {
    data.count = String(message.count);
  }
  return { message: { token, data, android: { priority: "HIGH", ttl: `${ttlSeconds}s`, collapse_key: message.id } } };
}

/** FCM's error code from a failed send, for the log: never the token or the key. */
export function fcmErrorCode(text: string) {
  try {
    const body = JSON.parse(text) as { error?: { status?: string; details?: Array<{ errorCode?: string }> } };
    const detail = body.error?.details?.find((item) => typeof item.errorCode === "string")?.errorCode;
    const code = detail || body.error?.status || "";
    return /^[A-Z_]{1,64}$/.test(code) ? code : "UNKNOWN";
  } catch {
    return "UNKNOWN";
  }
}

function log(line: string) {
  process.stderr.write(`push: ${line}\n`);
}

/** "sent", or why not ("fcm_404_UNREGISTERED", "fcm_auth_403", ...). */
async function sendFcm(account: ServiceAccount, centerId: string, token: string, message: PushMessage, deps: PushDeps) {
  let access: string;
  try {
    access = await fcmAccessToken(account, deps);
  } catch (error) {
    const reason = error instanceof Error && /^fcm_auth/.test(error.message) ? error.message : "fcm_auth_failed";
    log(`${reason} (check the service account in FCM_SERVICE_ACCOUNT)`);
    return reason;
  }
  const response = await deps.fetch(
    `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
      body: JSON.stringify(fcmBody(token, message, deps.now())),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (response.ok) return "sent";
  const text = await response.text().catch(() => "");
  const reason = `fcm_${response.status}_${fcmErrorCode(text)}`;
  log(`${message.type} to center ${centerId.slice(0, 8)} failed: ${reason}`);
  // The app was removed or signed out on the phone: forget the token.
  if (response.status === 404 || /UNREGISTERED|INVALID_ARGUMENT.*registration/i.test(text)) {
    await deps.query("delete from center_push_tokens where center_id=$1 and token=$2", [centerId, token]);
  }
  return reason;
}

/**
 * Phones that may decide this request: admins and owners of the workspace,
 * or, for a server shared from one computer (Hybrid Access), only its owner.
 */
async function recipients(organizationId: string, requestId: string, deps: PushDeps) {
  const result = await deps.query<{ center_id: string; provider: PushProvider; token: string }>(
    `select t.center_id,t.provider,t.token
       from center_push_tokens t
       join management_centers c on c.id=t.center_id and c.revoked_at is null
       join organization_members m on m.user_id=c.user_id and m.organization_id=c.organization_id
        and m.role in ('admin','owner')
       join users u on u.id=c.user_id and u.disabled_at is null
       left join approval_requests r on r.id=$2 and r.organization_id=$1
       left join management_centers owner on owner.id=r.center_id
      where c.organization_id=$1
        and (owner.user_id is null or owner.user_id=c.user_id)
      order by t.updated_at desc
      limit ${MAX_RECIPIENTS}`,
    [organizationId, requestId],
  );
  return result.rows;
}

/** Best effort: never throws, never delays the caller's answer to the AI. */
export async function pushApproval(organizationId: string, message: PushMessage, deps = defaultDeps) {
  try {
    const account = deps.serviceAccount();
    if (!account) return 0;
    let sent = 0;
    const targets = await recipients(organizationId, message.id, deps);
    for (const target of targets) {
      if (target.provider !== "fcm") continue; // APNs: with the App Store stage.
      const result = await sendFcm(account, target.center_id, target.token, message, deps).catch(() => "fcm_error");
      if (result === "sent") sent++;
    }
    if (message.type === "approval") log(`approval ${message.id.slice(0, 8)}: ${targets.length} phone(s), ${sent} sent`);
    return sent;
  } catch (error) {
    log(`approval ${message.id.slice(0, 8)} failed: ${error instanceof Error ? error.message.slice(0, 120) : "error"}`);
    return 0;
  }
}

export type PushTarget = { center_id: string; provider: PushProvider; token: string };

/** Sends one message to the given phones (alerts choose their own recipients). Best effort. */
export async function pushToTargets(targets: PushTarget[], message: PushMessage, deps = defaultDeps) {
  try {
    const account = deps.serviceAccount();
    if (!account) return 0;
    let sent = 0;
    for (const target of targets.slice(0, MAX_RECIPIENTS)) {
      if (target.provider !== "fcm") continue; // APNs: with the App Store stage.
      const result = await sendFcm(account, target.center_id, target.token, message, deps).catch(() => "fcm_error");
      if (result === "sent") sent++;
    }
    return sent;
  } catch {
    return 0;
  }
}

/** The phone's "Send a test notification": "sent", or the reason it could not be. */
export async function pushTest(centerId: string, deps = defaultDeps) {
  const account = deps.serviceAccount();
  if (!account) return "push_off";
  const result = await deps.query<{ provider: PushProvider; token: string }>(
    "select provider,token from center_push_tokens where center_id=$1", [centerId],
  );
  const target = result.rows[0];
  if (!target) return "no_token";
  if (target.provider !== "fcm") return "apns_not_yet";
  return sendFcm(account, centerId, target.token, { type: "test", id: crypto.randomUUID() }, deps)
    .catch(() => "fcm_error");
}

export function pushNewApproval(organizationId: string, id: string, expiresAt: Date | string) {
  void pushApproval(organizationId, { type: "approval", id, expiresAt: new Date(expiresAt).toISOString() });
}

export function pushApprovalDecided(organizationId: string, id: string, status: string) {
  void pushApproval(organizationId, { type: "approval_decided", id, status });
}

/** Tests only. */
export function resetPushCache() {
  cachedAccess = null;
}
