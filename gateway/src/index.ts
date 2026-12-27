import zlib from "node:zlib";
import { announcePages, indexNowKey, shouldAnnounce } from "./indexnow.js";
import { publishToRegistry, registryAuthRecord, REGISTRY_LISTING_VERSION, SERVER_JSON_PATH, serverJsonText } from "./mcp-registry.js";
import { contentPagePaths, llmsFullTxt, llmsTxt, pageByPath, pageJsonLd, pageNav, renderPageHtml, robotsTxt, sitemapXml } from "./site-content.js";
import { notifyAutonomy, notifyPermissionChange, notifyTrustChange } from "./approval-notify.js";
import { MAX_ALLOWLIST_ENTRIES, normalizePattern } from "./command-allowlist.js";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import type { SecureVersion } from "node:tls";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { attach as attachShare, createShare, endShare, listShares } from "./terminal-share.js";
import { z } from "zod";
import type { PoolClient } from "pg";
import { consumeApproval } from "./approvals.js";
import {
  findByIdempotencyKey, getOperationWithName, listOperations, OperationFailed, operationView, parseListFilter,
  reconcileOperations, requestHash, stateMessage, validIdempotencyKey, withIdempotencyKey,
} from "./operations.js";
import { replayOperation } from "./device-router.js";
import { authenticateRequest, newApiToken, roleAtLeast, verifyBrowserCsrf, type Principal, type Role } from "./auth.js";
import {
  authCookies,
  browserSessionSeconds,
  clearAuthCookies,
  hashPassword,
  newBrowserSessionMaterial,
  normalizeEmail,
  verifyPassword,
} from "./browser-auth.js";
import {
  allocationDecision,
  applyNormalizedBillingEvent,
  billingSnapshot,
  deploymentMode,
  monthlyToolCallLimit,
  sandboxLimit,
  scheduledTaskLimit,
  upsertBillingPlan,
  upsertSubscription,
  type AllocationResource,
} from "./billing.js";
import { auditRetentionDays, db, housekeeping, migrate, ready } from "./db.js";
import { getPublicPlans, publicPaddleConfig, createPaddleCheckout, createPaddlePortal, consumePaddleWebhook, syncPlanCatalog } from "./paddle.js";
import { downloadLocation, downloadQrSvg, getDownloads, parseDownloadPlatform, peekMacosBuild, peekReleaseTag } from "./downloads.js";
import { fleetHealth, hasCapability, sshFleetHealth, installerAction, releaseBuild, updateAvailable, updateVia } from "./fleet.js";
import {
  appReport, UPDATE_COLUMNS, updateProgress, updateRunning, publishUpdateLine, storeUpdateAvailable,
  offlineTooLong, updateWaitsForDevice,
} from "./device-update.js";
import { parseMachineKey, supersededBy } from "./device-identity.js";
import {
  newPresenceKey, parsePresenceAuthorization, parsePresenceReport, presenceFields, presenceKeyMatches,
  PRESENCE_COLUMNS, PRESENCE_INTERVAL_SEC, PRESENCE_MIN_INTERVAL_MS,
} from "./device-presence.js";
import { readLive } from "./live-activity.js";
import { scrubUserPaths } from "./scrub.js";
import { appErrorFingerprint, recordAppErrorKind } from "./app-error-alerts.js";
import { audienceSize, emailAudienceSchema, emailSchema, listEmails, saveEmail, sendEmail, sendTestEmail, setMarketingConsent, validUnsubscribe } from "./marketing-email.js";
import { campaignResults, campaignSchema, listCampaigns, nextMessage, PLATFORMS, recordResponse, responseSchema, saveCampaign } from "./marketing.js";
import { installRoute } from "./install-scripts.js";
import { createDeviceLink, getDeviceLinkStatus, approveDeviceLink } from "./device-link.js";
import { CENTER_PLATFORMS, createCenterLink, getCenterLinkStatus, approveCenterLink, centerLinkName, centerMayAccess } from "./center-link.js";
import { deletePushToken, pushApprovalDecided, pushStatus, pushTest, pushToTargets, savePushToken, validPushToken } from "./push.js";
import { DeviceRouter } from "./device-router.js";
import { reconcileRemoteSearchStops, recoverInterruptedSearches, setSearchPersistence } from "./search-sessions.js";
import { PgSearchPersistence } from "./search-persistence.js";
import { RelayCancellationRegistry } from "./relay-cancellation.js";
import { enqueueMail, mailConfigured, publicSignupSetting, startMailWorker } from "./mail.js";
import { handleMcp, redactDockerLogs } from "./mcp.js";
import { currentCall } from "./mcp-call-context.js";
import { claimCalls, CONNECTOR_ONLINE_SECONDS, finishCall, listSshTargets, parseResult, parseTargets, publishTargets, SSH_PERMISSION_COLUMNS, sshTargetCall } from "./ssh-connector.js";
import { handleOAuthHttp, oauthChallenge } from "./oauth.js";
import { authenticateOAuthAccessToken } from "./oauth-tokens.js";
import { actionRisk, parseAgentAction, type AgentAction } from "./protocol.js";
import { containerRole, containerStep, matchContainerRoute, withContainerHealth } from "./device-containers.js";
import { maskJournal, matchServiceRoute, serviceRole, serviceStep } from "./device-services.js";
import { cleanupRole, cleanupStep, cleanupSupported, matchCleanupRoute } from "./device-cleanup.js";
import { deviceNetworkSecurity, loadTlsRows, matchNetworkSecurityRoute, sshNetworkSecurity } from "./network-security.js";
import { matchSshAppRoute, matchSshWorkspaceRoute, sshAppRole, sshAppStep, sshRoots, sshWorkspaceError, sshWorkspaceStep, withSshListing } from "./ssh-app-routes.js";
import { matchWorkspaceRoute, plainRoot, withContentSha256, withPlainPaths, workspaceHasBody, workspaceRisk, workspaceRole, workspaceStep } from "./device-workspace.js";
import { FixedWindowRateLimiter } from "./rate-limit.js";
import { connectionsRoute } from "./connections.js";
import { attributeSignup, consolePartnersRoute, handlePartnerLink, normalizeCode, partnerRoute, publicProgram, viaFromCookie, type RouteResult } from "./affiliates.js";
import { noteSignIn } from "./user-origin.js";
import { ENFORCE_INTERVAL_MS, MIN_VERSION_KEY, enforceMinimumVersion, parseMinVersion, readMinVersion, updateRequired } from "./min-version.js";
import { flushCounters, growthConsoleRoute, handleBeacon, recordCenterSeen, recordInstallFetch, recordRequest, recordServerPageView, startGrowthTimers } from "./growth.js";
import {activePlatformIncidents} from "./platform-incidents.js";
import { AgentHub } from "./relay.js";
import {
  assignRelayForDevice,
  currentNodeId,
  currentNodeIsRelay,
  regionalRelayEnabled,
  startRelayHeartbeat,
  verifyRelayRequest,
} from "./relay-cluster.js";
import { deviceApprovalKeyForAgent, issueApproval, randomToken, redact, redactSecrets, sha256 } from "./security.js";
import { runMail, ScheduledTaskStore } from "./scheduled-tasks.js";
import { ScheduledTaskRunner } from "./scheduled-task-runner.js";
import { handleScheduledTasks, type ScheduledTasksContext } from "./scheduled-tasks-api.js";
import { listSandboxRecords, matchSandboxInstallRoute, matchSandboxRoute, sandboxInstallAction, sandboxInstallPlatform, sandboxInstallProgress, recordSandboxResult, SANDBOX_CAPABILITY, sandboxPrecheck, sandboxRouteAction, sandboxRouteRole, setSandboxAutonomy, withAutonomy } from "./sandboxes.js";
import { pgAlertStore, pgSamplerLock, startAlertSampler } from "./alert-sampler.js";
import { notifyAlertChanges, notifyMax } from "./alert-notify.js";
import {
  bootFrom, cardPower, checkPowerRequest, latestPowerByTarget, latestPowerOperation, matchPowerRoute, pendingPowerOperation,
  pgPowerStore, powerAction, poweredDownDevices, powerRole, powerView, recordPowerOperation, startPowerWatch,
  type PowerObservation,
} from "./machine-power.js";
import type { AlertChange } from "./alert-sampler.js";
import {
  handleEndpointChecks, loadRow as loadEndpointRow, pgAdvisoryLock, pgEndpointStore, runProbe, settleAlerts, startEndpointScheduler, targetIsPublic,
  inputFromRow, specOf, type ProbeEnv,
} from "./endpoint-checks.js";
import { probeFromGateway } from "./endpoint-probe.js";
import { handleAlerts } from "./alerts-api.js";
import { incidentContextFor, incidentRouteArgs, matchIncidentRoute } from "./incident-context.js";
import { matchMetricsRoute, metricHistoryFor, metricsRouteArgs, rollupMetrics } from "./metric-history.js";
import { NotifyLimiter } from "./alerts.js";
import {
  approveProposal, canApproveRemediation, cancelProposal, detailView as remediationDetail, getProposal, humanApprover, listProposals,
  listView as remediationListItem, parseListFilter as parseRemediationFilter, pendingCount as remediationPendingCount,
  rejectProposal, RemediationWorker, SCHEDULED_RUN_WAIT_MS,
} from "./remediation.js";
import { auditRemediation, notifyRemediation, pushDeviceRemoval, pushRemediationState, remediationQuery } from "./remediation-runtime.js";
import {
  approveRemoval, getRemoval, listRemovals, pendingRemovals, rejectRemoval, removalView, settleRemovedDevice,
} from "./device-removal.js";
import { principalUserId } from "./ssh-connector.js";

const host = process.env.HOST || "0.0.0.0";
const port = Number(process.env.PORT || 8787);
const publicBaseUrlInput = String(
  process.env.PUBLIC_BASE_URL || `http://localhost:${port}`,
).trim();
const parsedPublicBaseUrl = new URL(publicBaseUrlInput);
if (
  !["http:", "https:"].includes(parsedPublicBaseUrl.protocol) ||
  parsedPublicBaseUrl.username ||
  parsedPublicBaseUrl.password ||
  parsedPublicBaseUrl.pathname !== "/" ||
  parsedPublicBaseUrl.search ||
  parsedPublicBaseUrl.hash
) {
  throw new Error("PUBLIC_BASE_URL must be an http(s) origin without credentials, path, query or fragment");
}
const publicBaseUrl = parsedPublicBaseUrl.origin;
const tlsCertFile = String(process.env.TLS_CERT_FILE || "").trim();
const tlsKeyFile = String(process.env.TLS_KEY_FILE || "").trim();
const tlsMinVersionRaw = String(process.env.TLS_MIN_VERSION || "TLSv1.2").trim();
const bodyLimit = 2 * 1024 * 1024;

if (Boolean(tlsCertFile) !== Boolean(tlsKeyFile)) {
  throw new Error("TLS_CERT_FILE and TLS_KEY_FILE must be configured together");
}
if (!["TLSv1.2", "TLSv1.3"].includes(tlsMinVersionRaw)) {
  throw new Error("TLS_MIN_VERSION must be TLSv1.2 or TLSv1.3");
}
const nativeTlsEnabled = Boolean(tlsCertFile && tlsKeyFile);
// Exact source commit baked in at image build time (Issue #30 release audit).
const buildCommit = /^[0-9a-f]{40}$/.test(process.env.WECOMMANDER_BUILD_COMMIT || "") ? process.env.WECOMMANDER_BUILD_COMMIT! : "unknown";
if (nativeTlsEnabled && parsedPublicBaseUrl.protocol !== "https:") {
  throw new Error("PUBLIC_BASE_URL must use https:// when native TLS is enabled");
}

async function nativeTlsOptions() {
  if (!nativeTlsEnabled) return null;
  const [cert, key] = await Promise.all([
    fs.readFile(tlsCertFile),
    fs.readFile(tlsKeyFile),
  ]);
  return {
    cert,
    key,
    minVersion: tlsMinVersionRaw as SecureVersion,
    honorCipherOrder: true,
  };
}

const tlsOptions = await nativeTlsOptions();
const hub = new AgentHub(currentNodeId());
const relayCancellation = new RelayCancellationRegistry();
const deviceRouter = new DeviceRouter(hub);
// Separate buckets: a waiting installer polls /api/device-link/poll every 3 s
// (up to 200 calls in its 600 s TTL). Sharing one bucket with start/enroll made
// enrollment fail with 429 after about a minute of waiting for approval.
const deviceLinkStartRateLimit = new FixedWindowRateLimiter();
const deviceLinkPollRateLimit = new FixedWindowRateLimiter();
const centerLinkStartRateLimit = new FixedWindowRateLimiter();
const errorReportRateLimit = new FixedWindowRateLimiter();

const centerLinkPollRateLimit = new FixedWindowRateLimiter();
const connectorClaimRateLimit = new FixedWindowRateLimiter();
const enrollRateLimit = new FixedWindowRateLimiter();
const agentRouteRateLimit = new FixedWindowRateLimiter();
const presenceKeyRateLimit = new FixedWindowRateLimiter();
const presenceIpRateLimit = new FixedWindowRateLimiter();
const pairingRateLimit = new FixedWindowRateLimiter();
const checkoutRateLimit = new FixedWindowRateLimiter();
const billingSupportRateLimit = new FixedWindowRateLimiter();
const marketingResponseLimit = new FixedWindowRateLimiter();
const pushTestLimit = new FixedWindowRateLimiter();
const consoleMutationAccountLimit = new FixedWindowRateLimiter();
const consoleMutationIpLimit = new FixedWindowRateLimiter();
const loginIpRateLimit = new FixedWindowRateLimiter();
const loginAccountRateLimit = new FixedWindowRateLimiter();
const invitationPreviewRateLimit = new FixedWindowRateLimiter();
const invitationAcceptIpRateLimit = new FixedWindowRateLimiter();
const invitationAcceptTokenRateLimit = new FixedWindowRateLimiter();
const signupIpRateLimit = new FixedWindowRateLimiter();
const signupEmailRateLimit = new FixedWindowRateLimiter();
const signupVerifyIpRateLimit = new FixedWindowRateLimiter();
const signupVerifyTokenRateLimit = new FixedWindowRateLimiter();
const resetIpRateLimit = new FixedWindowRateLimiter();
const resetEmailRateLimit = new FixedWindowRateLimiter();
const resetConfirmIpRateLimit = new FixedWindowRateLimiter();
const resetTokenRateLimit = new FixedWindowRateLimiter();
const unsubscribeRateLimit = new FixedWindowRateLimiter();
// The plan a workspace is on now: its subscription's plan while that is
// active or trialing and not past its period end, otherwise Free (the same
// rule as billing.ts). Reads `s` = organization_subscriptions.
const EFFECTIVE_PLAN_SQL = `coalesce(case when s.status in ('active','trialing')
    and (s.current_period_end is null or s.current_period_end>now()) then s.plan_key end,'free')`;
// A person's plan for the console user list: the best one among their
// workspaces (a paid one first, then a workspace they own). Reads `u`.
const USER_PLAN_SQL = `select ${EFFECTIVE_PLAN_SQL} as plan_key,bp.name as plan_name,
    s.status as subscription_status,s.current_period_end as period_end,s.cancel_at_period_end
  from organization_members m
  left join organization_subscriptions s on s.organization_id=m.organization_id
  left join billing_plans bp on bp.key=${EFFECTIVE_PLAN_SQL}
  where m.user_id=u.id
  order by (${EFFECTIVE_PLAN_SQL}<>'free') desc,(m.role='owner') desc,m.created_at asc
  limit 1`;
const trustProxyHeaders = /^(1|true|yes)$/i.test(String(process.env.TRUST_PROXY_HEADERS || ""));

await migrate();
await syncPlanCatalog();
const searchPersistence = new PgSearchPersistence(db);
await searchPersistence.activate();
setSearchPersistence(searchPersistence);
// A stop issued through another Gateway must reach the owning native scanner.
// One bounded DB query per second, only while local scans are in flight.
let searchStopPollActive = false;
const searchStopPollTimer = setInterval(() => {
  if (searchStopPollActive) return;
  searchStopPollActive = true;
  void reconcileRemoteSearchStops().catch(() => {
    // A transient DB outage cannot authorize a search or expose results;
    // the existing native timeout remains the final cancellation bound.
  }).finally(() => { searchStopPollActive = false; });
}, 1_000);
searchStopPollTimer.unref();
// Bounded recovery after stale 15-second Gateway lease; retry when the Agent
// reconnects rather than marking an offline device's scan completed.
let recoveryPollActive = false;
const recoveryPollTimer = setInterval(() => {
  if (recoveryPollActive) return;
  recoveryPollActive = true;
  void recoverInterruptedSearches(deviceRouter).catch(() => {
    // DB/relay unavailability must never bypass tenant or native ownership.
  }).finally(() => { recoveryPollActive = false; });
}, 5_000);
recoveryPollTimer.unref();
await housekeeping();
startMailWorker();

// B03 (operations.ts): operations whose answer was lost are asked about —
// at start (rows a previous process left), when an agent says hello, and
// every 30 s. Never re-runs anything and never gives an approval back unless
// NOT_EXECUTED_PROVEN.
const operationReconcileDeps = {
  query: (text: string, values?: unknown[]) => db.query(text, values as unknown[]),
  onlineIds: () => hub.onlineIds(),
  inflight: () => hub.inflightOperationIds(),
  status: (deviceId: string, operationId: string) => hub.operationStatus(deviceId, operationId),
  requestTimeoutMs: hub.timeoutMs,
};
let operationReconcileActive = false;
async function reconcileOperationsNow(deviceId?: string) {
  if (!deviceId && operationReconcileActive) return;
  if (!deviceId) operationReconcileActive = true;
  try {
    await reconcileOperations(operationReconcileDeps, deviceId);
  } catch (error) {
    process.stderr.write(`operation reconciliation failed: ${redact(error instanceof Error ? error.message : error)}\n`);
  } finally {
    if (!deviceId) operationReconcileActive = false;
  }
}
hub.onReady = (deviceId) => { void reconcileOperationsNow(deviceId); };
await reconcileOperationsNow();
const operationReconcileTimer = setInterval(() => { void reconcileOperationsNow(); },
  Math.max(1_000, Number(process.env.OPERATIONS_RECONCILE_INTERVAL_MS || 30_000)));
operationReconcileTimer.unref();

// WECOMMANDER scheduled tasks: every gateway instance runs the scheduler;
// due tasks are claimed in the database, so each run happens once.
const scheduledTaskStore = new ScheduledTaskStore(db);
const scheduledTaskRunner = new ScheduledTaskRunner({
  store: scheduledTaskStore,
  devices: deviceRouter,
  instanceId: `${currentNodeId()}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`,
  // The owner's creation of the task approves its runs: a one-use approval for
  // this exact command, issued by the gateway (no per-run approval request).
  issueToken: (deviceId, action) => issueApproval(deviceId, action, 120).token,
  notify: async (task, run) => {
    if (!mailConfigured()) return;
    const recipients = await scheduledTaskStore.notifyRecipients(task);
    const mail = runMail(task, run, publicBaseUrl);
    for (const to of recipients) await enqueueMail({ to, ...mail });
  },
});
const scheduledTaskRunLimit = new FixedWindowRateLimiter();
/** What the scheduled-task routes need, for the REST API and the MCP tools alike. */
function scheduledTasksContext(principal: Principal): ScheduledTasksContext {
  return {
    store: scheduledTaskStore,
    runner: scheduledTaskRunner,
    taskLimit: async (organizationId) => {
      const snapshot = await billingSnapshot(organizationId);
      return { limit: scheduledTaskLimit(snapshot), entitled: snapshot.entitled };
    },
    audit: (who, deviceId, tool, risk, outcome, detail) =>
      auditForOrganization(who, who.organizationId, deviceId, tool, risk, outcome, detail),
    allow: (key, limit, windowMs) =>
      scheduledTaskRunLimit.hit(`${principal.organizationId}:${key}`, limit, windowMs).allowed,
  };
}
if (process.env.SCHEDULED_TASKS_DISABLED !== "true") {
  scheduledTaskRunner.start(Math.max(1_000, Number(process.env.SCHEDULED_TASKS_INTERVAL_MS || 30_000)));
}

// Server-side alerts (P3, alert-sampler.ts): one instance per round samples
// every device and SSH server, evaluates the rules and notifies.
const alertQuery = (text: string, values?: unknown[]) => db.query(text, values as unknown[]);
const alertPushLimiter = new NotifyLimiter(notifyMax());
const alertMailLimiter = new NotifyLimiter(notifyMax());
const notifyAlerts = (changes: AlertChange[]) => notifyAlertChanges(changes, {
  query: alertQuery,
  push: (targets, message) => pushToTargets(targets, message),
  mail: (payload) => enqueueMail(payload),
  mailConfigured,
  now: () => Date.now(),
  pushLimiter: alertPushLimiter,
  mailLimiter: alertMailLimiter,
}).then(() => undefined, (error) => {
  process.stderr.write(`alerts: notify failed: ${redact(error instanceof Error ? error.message : error)}\n`);
});
const alertSampler = startAlertSampler({
  lock: pgSamplerLock,
  devices: async () => (await db.query(
    `select id,organization_id,name,platform,agent_version,capabilities,root_capable,last_seen_at,${UPDATE_COLUMNS},
            ${PRESENCE_COLUMNS}
       from devices where revoked_at is null order by organization_id, name, created_at`,
  )).rows,
  sshTargets: async () => (await db.query(
    `select t.organization_id,c.user_id,t.target_id,t.name,c.name as center_name,
            coalesce(c.connector_seen_at > now() - ($1::int * interval '1 second'), false) as online
       from connector_targets t
       join management_centers c on c.id=t.center_id and c.revoked_at is null
       join users u on u.id=c.user_id and u.disabled_at is null
      order by t.organization_id, c.user_id, t.name`,
    [CONNECTOR_ONLINE_SECONDS],
  )).rows,
  online: (ids) => deviceRouter.onlineStatuses(ids),
  rttMs: (id) => deviceRouter.rttMs(id),
  agentRequest: (deviceId, action, signal) => deviceRouter.request(deviceId, action, undefined, signal),
  // Read-only tools on the person's SSH servers, as that person (the İzleme
  // screen reads the same overview); not an AI call, so nothing is audited.
  sshCall: async (target, tool) => {
    const principal: Principal = {
      organizationId: target.organization_id, actor: "system:alerts", role: "viewer", global: false,
      authKind: "session", userId: target.user_id,
    };
    const out = await sshTargetCall(principal, tool, {}, target.target_id, async () => {});
    if (!out.isError) return { ok: true, data: out.data };
    const data = out.data as { error?: string; message?: string };
    return { ok: false, error: String(data?.error ?? data?.message ?? "error") };
  },
  store: pgAlertStore(alertQuery),
  poweredDown: () => poweredDownDevices(alertQuery),
  notify: (changes) => notifyAlerts(changes),
  // Metric history (P5e): hourly and daily rollups, in this instance's round.
  rollup: () => rollupMetrics(alertQuery),
  now: () => Date.now(),
  log: (line) => process.stderr.write(line + "\n"),
}, process.env.ALERT_SAMPLER_DISABLED === "true" ? null : undefined);

// Machine restart / shutdown (P4, machine-power.ts): every 30 s, follow each
// planned restart or shutdown until the machine went down and came back with
// a new boot; a restart not back within 15 minutes opens restart_failed.
const powerStore = pgPowerStore(alertQuery);
const powerWatch = startPowerWatch({
  ...powerStore,
  observeDevice: async (deviceId): Promise<PowerObservation> => {
    if (!(await deviceRouter.isOnline(deviceId))) return { reachable: false, bootId: null, bootTime: null };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const data = await deviceRouter.request(deviceId, { kind: "health_snapshot", top: 1 }, undefined, controller.signal);
      return { reachable: true, ...bootFrom(data) };
    } catch {
      return { reachable: null, bootId: null, bootTime: null };
    } finally {
      clearTimeout(timer);
    }
  },
  // Through the computer of the person who asked (the server is shared by
  // that person only); the computer being off tells nothing about the server.
  observeSsh: async (op): Promise<PowerObservation> => {
    if (!op.ssh_target_id || !op.ssh_user_id) return { reachable: null, bootId: null, bootTime: null };
    const principal: Principal = {
      organizationId: op.organization_id, actor: "system:power", role: "viewer", global: false,
      authKind: "session", userId: op.ssh_user_id,
    };
    const out = await sshTargetCall(principal, "server_overview", {}, op.ssh_target_id, async () => {});
    if (!out.isError) return { reachable: true, ...bootFrom(out.data) };
    const code = String((out.data as { error?: string })?.error ?? "");
    if (code === "connector_offline" || code === "target_not_found" || code === "forbidden") {
      return { reachable: null, bootId: null, bootTime: null };
    }
    return { reachable: false, bootId: null, bootTime: null };
  },
  alerts: pgAlertStore(alertQuery),
  notify: (changes) => notifyAlerts(changes),
  now: () => Date.now(),
  log: (line) => process.stderr.write(line + "\n"),
}, process.env.POWER_WATCH_DISABLED === "true" ? null : undefined);

// Endpoint checks (P5b, endpoint-checks.ts): HTTP, TCP and TLS checks of each
// workspace on their own intervals, from the gateway (public targets only) or
// from an agent device; one instance per tick, at most 8 at once. Disabled
// with the alert sampler (ALERT_SAMPLER_DISABLED, the CI integration job).
const endpointProbeEnv: ProbeEnv = {
  gateway: (spec) => probeFromGateway(spec),
  device: async (organizationId, deviceId) => (await db.query(
    "select capabilities from devices where id=$1 and organization_id=$2 and revoked_at is null", [deviceId, organizationId],
  )).rows[0] ?? null,
  isOnline: (deviceId) => deviceRouter.isOnline(deviceId),
  agentRequest: (deviceId, action, signal) => deviceRouter.request(deviceId, action, undefined, signal),
};
const endpointStore = pgEndpointStore(alertQuery);
const endpointRecordDeps = {
  store: endpointStore,
  notify: (changes: AlertChange[]) => notifyAlerts(changes),
  now: () => Date.now(),
  log: (line: string) => process.stderr.write(line + "\n"),
};
const endpointScheduler = startEndpointScheduler({
  ...endpointRecordDeps,
  lock: () => pgAdvisoryLock(() => db.connect()),
  run: (row) => { const input = inputFromRow(row); return runProbe(endpointProbeEnv, row.organization_id, specOf(input), input.via); },
}, process.env.ALERT_SAMPLER_DISABLED === "true" ? null : 10_000);

// P6b remediation proposals (remediation.ts): approved ones run here, step by
// step, each as one approved operation; nothing is retried automatically.
const remediationWorker = new RemediationWorker({
  query: remediationQuery,
  // The person's approval of the proposal is the human approval of exactly
  // this step: a one-use token for this action, bound by the idempotency key.
  runOperation: (deviceId, action, options) => deviceRouter.requestOperation(deviceId, action,
    issueApproval(deviceId, action, 60).token, {
      organizationId: options.organizationId,
      requestedBy: options.requestedBy,
      undoScope: { organizationId: options.organizationId, actor: options.requestedBy },
      idempotencyKey: options.idempotencyKey,
      requestHash: options.requestHash,
    }),
  read: (deviceId, action) => deviceRouter.request(deviceId, action),
  runScheduledTask: async (organizationId, taskId, deviceId) => {
    const task = await scheduledTaskStore.get(organizationId, taskId);
    if (!task) return { state: "FAILED", operationId: null, error: "scheduled_task_not_found" };
    if (task.device_id !== deviceId) return { state: "FAILED", operationId: null, error: "scheduled_task_target_mismatch" };
    const run = await scheduledTaskRunner.runNow(task);
    const deadline = Date.now() + SCHEDULED_RUN_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const current = await scheduledTaskStore.getRun(run.id);
      if (current?.finished_at) {
        return current.status === "succeeded"
          ? { state: "SUCCEEDED", operationId: null, error: null, runId: run.id }
          : { state: "FAILED", operationId: null, error: current.error ?? current.status, runId: run.id };
      }
    }
    return { state: "UNKNOWN", operationId: null, error: "the scheduled task run did not finish within 10 minutes", runId: run.id };
  },
  probeEndpoint: async (organizationId, checkId) => {
    const row = await loadEndpointRow(alertQuery, organizationId, checkId);
    if (!row) return null;
    const result = await endpointScheduler.runCheck(row);
    return { ok: result.ok, error: result.error ?? null };
  },
  audit: (row, tool, outcome, detail) => auditRemediation(row, tool, outcome, detail),
  notify: (row, event) => notifyRemediation(row, event),
  log: (line) => process.stderr.write(line + "\n"),
});
if (process.env.REMEDIATION_WORKER_DISABLED !== "true") {
  remediationWorker.start(Math.max(1_000, Number(process.env.REMEDIATION_SWEEP_INTERVAL_MS || 15_000)));
}

// Autonomous mode / time-limited full trust: when it expires, record it,
// return the device to standard and tell the admins (instead of only
// treating it as standard at decision time).
async function expireFullTrust() {
  const expired = await db.query<{ id: string; organization_id: string; name: string }>(
    `update devices set trust_level='standard', trust_full_until=null
      where trust_level='full' and trust_full_until is not null and trust_full_until<=now()
      returning id, organization_id, name`,
  );
  const byOrg = new Map<string, string[]>();
  for (const row of expired.rows) {
    await db.query(
      "insert into audit_logs(organization_id,actor,device_id,tool,risk,outcome,detail) values($1,'system',$2,'device.trust_level','high','expired',$3)",
      [row.organization_id, row.id, JSON.stringify({ level: "standard", reason: "full_trust_expired" })],
    );
    byOrg.set(row.organization_id, [...(byOrg.get(row.organization_id) ?? []), row.name]);
  }
  for (const [org, names] of byOrg) await notifyAutonomy(org, "expired", names, "system", null).catch(() => undefined);
  // SSH targets (Hybrid Access): the same expiry, audited per target.
  const sshExpired = await db.query<{ organization_id: string; target_id: string; name: string }>(
    `update connector_targets set trust_level='standard', trust_full_until=null
      where trust_level='full' and trust_full_until is not null and trust_full_until<=now()
      returning organization_id, target_id, name`,
  );
  for (const row of sshExpired.rows) {
    await db.query(
      "insert into audit_logs(organization_id,actor,device_id,tool,risk,outcome,detail) values($1,'system',null,'ssh_target.trust_level','high','expired',$2)",
      [row.organization_id, JSON.stringify({ target: row.target_id, targetLabel: row.name, level: "standard", reason: "full_trust_expired" })],
    );
  }
  return (expired.rowCount ?? 0) + (sshExpired.rowCount ?? 0);
}
const trustExpiryTimer = setInterval(() => {
  void expireFullTrust().catch((error) => {
    process.stderr.write(`trust expiry failed: ${redact(error instanceof Error ? error.message : error)}\n`);
  });
}, Number(process.env.TRUST_EXPIRY_INTERVAL_MS || 60_000));
trustExpiryTimer.unref();

const housekeepingTimer = setInterval(() => {
  void housekeeping().catch((error) => {
    process.stderr.write(`housekeeping failed: ${redact(error instanceof Error ? error.message : error)}\n`);
  });
}, 60 * 60 * 1000);
housekeepingTimer.unref();
// En düşük sürüm (min-version.ts): every few minutes, devices below the
// minimum the platform admin set get the usual remote update.
const enforceMinimumNow = () => {
  void enforceMinimumVersion({
    query: (text, values) => db.query(text, values),
    onlineStatuses: (ids) => deviceRouter.onlineStatuses(ids),
    latest: () => ({ build: releaseBuild(peekReleaseTag()), macBuild: peekMacosBuild() }),
    start: async (device) => {
      // Claim the device first, so two gateway nodes never both start it:
      // not asked in the last 6 hours, or not since the minimum was last changed.
      const claimed = await db.query(
        `update devices set update_requested_at=now()
          where id=$1 and (update_requested_at is null or update_requested_at < now() - interval '6 hours'
            or update_requested_at < (select updated_at from platform_settings where key=$2))
          returning id`, [device.id, MIN_VERSION_KEY]);
      if (!claimed.rowCount) return { status: 409 };
      const actor = "system:min-version";
      return startAgentUpdate(device, device.organization_id, actor, (outcome, detail) => db.query(
        "insert into audit_logs(organization_id,actor,device_id,tool,risk,outcome,detail) values($1,$2,$3,'device.update','high',$4,$5)",
        [device.organization_id, actor, device.id, outcome, JSON.stringify({ reason: "minimum_version", detail })]));
    },
  }, UPDATE_COLUMNS).then((started) => {
    if (started) process.stderr.write(`minimum version: started ${started} update(s)\n`);
  }).catch((error) => {
    process.stderr.write(`minimum version check failed: ${redact(error instanceof Error ? error.message : error)}\n`);
  });
};
const minVersionTimer = setInterval(enforceMinimumNow, ENFORCE_INTERVAL_MS);
minVersionTimer.unref();
const stopGrowthTimers = startGrowthTimers((line) => process.stderr.write(line + "\n"));

function securityHeaders() {
  return {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    ...(publicBaseUrl.startsWith("https://")
      ? { "strict-transport-security": "max-age=31536000" }
      : {}),
  };
}

/** B03: what a REST caller is told about an approved operation that did not succeed. */
function operationFields(error: unknown) {
  if (!(error instanceof OperationFailed)) return {};
  const state = error.operationState;
  return { operationId: error.operationId, operationState: state, ...(state === "FAILED" ? {} : { message: stateMessage(state) }) };
}

/** JSON or CSV (attachment) result of a module route. */
function sendRoute(res: ServerResponse, result: RouteResult) {
  if (!("csv" in result)) return json(res, result.status, result.body);
  const body = Buffer.from("\ufeff" + result.csv.text, "utf8");
  res.writeHead(result.status, {
    ...securityHeaders(),
    "content-type": "text/csv; charset=utf-8",
    "content-length": body.length,
    "content-disposition": `attachment; filename="${result.csv.filename.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
    "cache-control": "no-store",
  });
  res.end(body);
}

function json(res: ServerResponse, status: number, value: unknown) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...securityHeaders(),
  });
  res.end(body);
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of req) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    total += chunk.length;
    if (total > bodyLimit) throw Object.assign(new Error("body-too-large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage) {
  const body = await readBody(req);
  if (body.length === 0) return {};
  return JSON.parse(body.toString("utf8"));
}

async function authenticateDeviceRequest(req: IncomingMessage) {
  const deviceId = String(req.headers["x-device-id"] || "");
  const authorization = req.headers.authorization || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!deviceId || !token) return null;

  const result = await db.query<{
    id: string;
    organization_id: string;
    token_hash: string;
    assigned_relay_id: string | null;
  }>(
    `select id,organization_id,token_hash,assigned_relay_id
       from devices
      where id=$1
        and revoked_at is null
      limit 1`,
    [deviceId],
  );
  const row = result.rows[0];
  if (!row || row.token_hash !== sha256(token)) return null;
  return {
    deviceId: row.id,
    organizationId: row.organization_id,
    assignedRelayId: row.assigned_relay_id,
  };
}

function queryLimit(url: URL, fallback = 100, max = 200) {
  const value = Number(url.searchParams.get("limit") || fallback);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value)));
}

function remoteKey(req: IncomingMessage) {
  if (trustProxyHeaders) {
    const forwarded = req.headers["x-forwarded-for"];
    const value = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    const client = value?.split(",")[0]?.trim();
    if (client) return client;
  }
  return req.socket.remoteAddress || "unknown";
}

async function auditForOrganization(
  principal: Principal,
  organizationId: string,
  deviceId: string | null,
  tool: string,
  risk: string,
  outcome: string,
  detail = "",
) {
  if (principal.authKind === "center" && principal.centerId) {
    // Record which Management Center (tray app) made the change.
    const via = { center: principal.centerName, centerId: principal.centerId };
    try {
      const parsed = detail ? JSON.parse(detail) : {};
      detail = JSON.stringify(parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? { ...parsed, via } : { detail: parsed, via });
    } catch {
      detail = JSON.stringify({ detail, via });
    }
  }
  // MSAG-17 / MSAG-22 F-7: changes made over MCP (scheduled tasks) name the connection.
  await db.query(
    "insert into audit_logs(organization_id,actor,device_id,tool,risk,outcome,detail,via) values($1,$2,$3,$4,$5,$6,$7,$8)",
    [organizationId, principal.actor, deviceId, tool, risk, outcome, detail, currentCall()?.via ?? null],
  );
}

/** What the person on a Linux machine runs once so an admin may turn on
 *  "run as root" for it (scripts/install-linux.sh). */
const ROOT_INSTALL_COMMAND = "curl -fsSL https://wecommander.app/install.sh | sh -s -- --allow-root";

/** The signed-in user's current password, for changes that widen what an AI
 *  may do (full trust, run as root, safety net off). */
/** Who may change AI permissions: an admin in a browser session, or in the
 *  signed-in desktop app (Management Center). Never an MCP client or API key. */
function canChangePermissions(principal: Principal) {
  return (principal.authKind === "session" || principal.authKind === "center") && Boolean(principal.userId);
}

/** Who may change a command allowlist: a browser session, or the signed-in
 *  desktop/phone app (Management Center). Adding and removing need no
 *  password (owner decision, 13 Dec 2026): the person is already signed in
 *  and every change is audited. Never an AI client or API key. Raising trust
 *  still needs the password (trustRaiseNeedsPassword). */
function allowlistChangeAllowed(principal: Principal) {
  if (principal.authKind === "session" && principal.userId) return "ok";
  if (principal.authKind === "center" && principal.userId) return "ok";
  return "browser_session_required";
}

const TRUST_ORDER = { strict: 0, standard: 1, full: 2 } as const;

/** Widening trust needs the current password. "full" always does; from the
 *  desktop app every raise does (strict → standard too), because the app's
 *  stored token alone must never be enough to give AI more room. */
function trustRaiseNeedsPassword(principal: Principal, from: keyof typeof TRUST_ORDER, to: keyof typeof TRUST_ORDER) {
  return to === "full" || (principal.authKind === "center" && TRUST_ORDER[to] > TRUST_ORDER[from]);
}

async function reauthenticated(userId: string, password: string | undefined) {
  if (!password) return false;
  const me = await db.query<{ password_hash: string }>(
    "select password_hash from users where id=$1 and disabled_at is null", [userId]);
  return Boolean(me.rows[0] && (await verifyPassword(password, me.rows[0].password_hash)));
}

/** The signed-in user's own SSH targets (Hybrid Access), with their AI
 *  permissions, for the web panel: never an address or credential (host_id
 *  is the app's own opaque id; the routes use it, the list leaves it out). */
async function ownSshTargets(principal: Principal) {
  if (!principal.userId) return [];
  const rows = await db.query<{
    target_id: string; center_id: string; host_id: string; name: string; preset: string; sudo: string;
    center_name: string; online: boolean; trust: string; trust_full_until: Date | null; run_as: string;
    safety_net: boolean; safety_net_allow_power: boolean;
  }>(
    `select t.target_id,t.center_id,t.host_id,t.name,t.preset,t.sudo,c.name as center_name,
            coalesce(c.connector_seen_at > now() - ($3::int * interval '1 second'), false) as online,
            ${SSH_PERMISSION_COLUMNS}
       from connector_targets t
       join management_centers c on c.id=t.center_id and c.revoked_at is null
      where t.organization_id=$1 and c.user_id=$2
      order by c.name, t.name, t.target_id`,
    [principal.organizationId, principal.userId, CONNECTOR_ONLINE_SECONDS],
  );
  return rows.rows.map((r) => ({ ...r, root_capable: r.sudo === "sudoers", trust_level: r.trust }));
}

/**
 * The one revoke path (POST /api/devices/:id/revoke, an approved AI device
 * removal): marks the record revoked, drops its connection, settles open
 * removal proposals and writes `device.revoke`. Null when there is no such device.
 */
async function revokeDevice(principal: Principal, deviceId: string, detail: Record<string, unknown> | null) {
  const revoked = await db.query(
    "update devices set revoked_at=coalesce(revoked_at,now()) where id=$1 and organization_id=$2 returning id,revoked_at",
    [deviceId, principal.organizationId],
  );
  if (!revoked.rowCount) return null;
  await deviceRouter.disconnect(deviceId);
  await settleRemovedDevice(remediationQuery, principal.organizationId, deviceId, principal.actor).catch(() => undefined);
  await auditControl(principal, deviceId, "device.revoke", "high", "success", detail ? JSON.stringify(detail) : "");
  return revoked.rows[0] as { id: string; revoked_at: Date };
}

/**
 * Starts a remote agent update on one device: asks the app on that computer
 * ("app"), or runs the official Linux installer ("installer"). Used by the
 * Güncelle button (the admin's click is the approval) and by the minimum
 * version rule (min-version.ts), which the platform admin set.
 */
async function startAgentUpdate(
  device: Record<string, any>,
  orgId: string,
  actor: string,
  audit: (outcome: string, detail: string) => Promise<unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const deviceId = String(device.id);
  const via = updateVia(device as any);
  if (via === "needs_root") {
    await audit("denied", "needs_root");
    return { status: 409, body: { error: "needs_root", via } };
  }
  if (updateRunning(device as any)) return { status: 409, body: { error: "update_running", via, update: updateProgress(device as any) } };
  const begin = (stage: "waiting_app" | "starting") => db.query(
    `update devices set update_requested_at=now(), update_stage=$2, update_percent=5, update_message=null,
            update_started_at=now(), update_progress_at=now(), update_from_version=agent_version
      where id=$1`,
    [deviceId, stage],
  );
  const setStage = (stage: string, percent: number | null, message: string | null) => db.query(
    `update devices set update_stage=$2, update_percent=$3, update_message=$4, update_progress_at=now()
      where id=$1 and update_stage in ('starting','installing')`,
    [deviceId, stage, percent, message],
  );
  const line = (stage: string, detail: string | null = null, percent: number | null = null) =>
    publishUpdateLine(orgId, device as any, stage, { actor, detail, percent });
  if (via === "app") {
    await begin("waiting_app");
    line("waiting_app");
    await audit("success", "requested_from_app");
    return { status: 200, body: { ok: true, status: "requested", via } };
  }
  if (!(await deviceRouter.isOnline(deviceId))) return { status: 409, body: { error: "device_offline", via } };
  await begin("starting");
  line("starting");
  try {
    const action = installerAction(process.env.PUBLIC_BASE_URL || "", Date.now());
    await deviceRouter.request(deviceId, action, issueApproval(deviceId, action, 60).token,
      undefined, undefined, undefined, undefined,
      { organizationId: orgId, actor });
    await setStage("installing", 30, null);
    line("installing", null, 30);
    await audit("success", "installer_started");
    return { status: 200, body: { ok: true, status: "started", via } };
  } catch (error) {
    const detail = redact(error instanceof Error ? error.message : error);
    await setStage("failed", null, detail.slice(0, 200));
    line("failed", detail.slice(0, 200));
    await audit("error", detail);
    return { status: 422, body: { ok: false, error: detail, via, ...operationFields(error) } };
  }
}

async function auditControl(
  principal: Principal,
  deviceId: string | null,
  tool: string,
  risk: string,
  outcome: string,
  detail = "",
) {
  await auditForOrganization(
    principal,
    principal.organizationId,
    deviceId,
    tool,
    risk,
    outcome,
    detail,
  );
}

function requireRole(principal: Principal, role: Role, res: ServerResponse) {
  if (roleAtLeast(principal, role)) return true;
  json(res, 403, { error: "forbidden", requiredRole: role });
  return false;
}

async function requireCapacity(
  organizationId: string,
  resource: AllocationResource,
  res: ServerResponse,
  queryable: typeof db | PoolClient = db,
) {
  const decision = await allocationDecision(organizationId, resource, queryable);
  if (decision.allowed) return true;
  json(res, decision.reason === "billing_required" ? 402 : 409, {
    error: decision.reason,
    resource: decision.resource,
    used: decision.used,
    limit: decision.limit,
  });
  return false;
}

async function servePublicHtml(
  res: ServerResponse,
  fileName: "index.html" | "app.html",
  notFoundError: string,
) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, `../public/${fileName}`),
    path.resolve(here, `../../public/${fileName}`),
  ];
  for (const candidate of candidates) {
    try {
      const body = await fs.readFile(candidate);
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": body.length,
        ...securityHeaders(),
        "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      });
      res.end(body);
      return;
    } catch {}
  }
  json(res, 404, { error: notFoundError });
}

const brandSvgNames = new Set([
  "wecommander-white.svg",
  "wecommander-black.svg",
  "wecommander-favicon.svg",
]);

async function serveBrandSvg(res: ServerResponse, fileName: string) {
  if (!brandSvgNames.has(fileName)) {
    return void json(res, 404, { error: "asset_not_found" });
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../public/assets", fileName),
    path.resolve(here, "../../public/assets", fileName),
  ];
  for (const filePath of candidates) {
    try {
      const svg = await fs.readFile(filePath);
      res.writeHead(200, {
        ...securityHeaders(),
        "content-type": "image/svg+xml; charset=utf-8",
        "content-length": svg.length,
        "cache-control": "public, max-age=3600",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      });
      res.end(svg);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return void json(res, 404, { error: "asset_not_found" });
}


const modernPages = new Set([
  "/", "/features", "/how-it-works", "/login", "/register", "/forgot-password", "/verify",
  "/reset-password", "/pricing", "/checkout", "/install", "/console", "/console/users", "/console/organizations", "/console/devices", "/console/operations", "/console/landing", "/console/billing", "/console/system", "/console/brand", "/console/legal", "/console/marketing", "/console/email", "/unsubscribe", "/dashboard", "/account", "/billing",
  "/devices", "/terminal", "/files", "/tasks", "/scheduled-tasks", "/mcp", "/usage", "/approvals", "/team", "/audit", "/invite",
  "/reset-password", "/pricing", "/checkout", "/install", "/console", "/console/users", "/console/organizations", "/console/devices", "/console/operations", "/console/landing", "/console/billing", "/console/system", "/console/brand", "/console/legal", "/console/marketing", "/console/email", "/console/growth", "/console/growth/traffic", "/console/growth/crawlers", "/console/growth/connections", "/console/growth/downloads", "/console/growth/usage", "/console/growth/feedback", "/console/growth/directories", "/unsubscribe", "/dashboard", "/account", "/billing",
  "/devices", "/terminal", "/files", "/tasks", "/mcp", "/usage", "/approvals", "/team", "/audit", "/invite",
  "/privacy", "/terms", "/refund", "/changelog",
  "/partner", "/partners", "/console/partners", "/connections",
  "/operations", "/proposals", "/sandboxes", "/download",
  "/monitoring", "/alerts", "/endpoints",
  ...contentPagePaths,
]);
/** Last-modified date for the sitemap: the day this gateway build started. */
const buildDate = new Date().toISOString().slice(0, 10);
const modernExtensions: Record<string,string> = {
  ".js":"text/javascript; charset=utf-8",
  ".css":"text/css; charset=utf-8",
  ".svg":"image/svg+xml",
  ".png":"image/png", ".webp":"image/webp", ".woff2":"font/woff2",
};
function htmlEscape(value:string) {
  return value.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")
    .replace(/"/g,"&quot;").replace(/'/g,"&#39;");
}
// Compressed copies of the built app's files, made once per file and encoding.
const compressedModern=new Map<string,Buffer>();
function negotiateEncoding(acceptEncoding:string|string[]|undefined):"br"|"gzip"|null{
  const value=Array.isArray(acceptEncoding)?acceptEncoding.join(","):acceptEncoding||"";
  if(/\bbr\b/.test(value))return "br";
  if(/\bgzip\b/.test(value))return "gzip";
  return null;
}
function compressBody(body:Buffer,encoding:"br"|"gzip"){
  return encoding==="br"
    ? zlib.brotliCompressSync(body,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:9}})
    : zlib.gzipSync(body,{level:9});
}

type PageMeta={title:string;description:string;path?:string;jsonLd?:string;bodyHtml?:string;noindex?:boolean};

async function serveModernFile(res: ServerResponse, fileName:string, isIndex=false, seo?:PageMeta, acceptEncoding?:string|string[]) {
  const here=path.dirname(fileURLToPath(import.meta.url));
  for(const root of [path.resolve(here,"../public/modern"),path.resolve(here,"../../public/modern")]){
    const target=path.resolve(root,fileName);
    if(!isIndex && !target.startsWith(root+path.sep)) continue;
    const type=isIndex?"text/html; charset=utf-8":modernExtensions[path.extname(target)];
    if(!type)break;
    try{
      let body:Buffer=await fs.readFile(target);
      if(isIndex && seo && (seo.title || seo.description)) {
        let html=body.toString("utf8");
        if(seo.title)html=html.replace(/<title>[^<]*<\/title>/i,"<title>"+htmlEscape(seo.title)+"</title>");
        if(seo.description)html=html.replace(/<meta name="description" content="[^"]*"\s*\/?\s*>/i,
          '<meta name="description" content="'+htmlEscape(seo.description)+'">');
        const canonical=htmlEscape(publicBaseUrl.replace(/\/$/,"")+(seo.path||"/"));
        const safeTitle=htmlEscape(seo.title||"WECOMMANDER");
        const safeDescription=htmlEscape(seo.description||"Remote MCP and AI workspace");
        html=html.replace("</head>",'<link rel="canonical" href="'+canonical+'">'+
          '<meta property="og:type" content="website">'+
          '<meta property="og:title" content="'+safeTitle+'">'+
          '<meta property="og:description" content="'+safeDescription+'">'+
          '<meta property="og:url" content="'+canonical+'">'+
          '<meta property="og:site_name" content="WECOMMANDER">'+
          '<meta name="twitter:card" content="summary">'+
          '<meta name="twitter:title" content="'+safeTitle+'">'+
          '<meta name="twitter:description" content="'+safeDescription+'">'+
          (seo.noindex?'<meta name="robots" content="noindex,nofollow">':hreflangLinks(canonical))+
          (seo.jsonLd?'<script type="application/ld+json">'+seo.jsonLd+'</script>':'')+
          '<link rel="alternate" type="text/plain" title="LLM summary" href="/llms.txt"></head>');
        // Readable without JavaScript (search engines, AI crawlers); React
        // replaces it when the app starts.
        if(seo.bodyHtml)html=html.replace('<div id="root"></div>','<div id="root">'+seo.bodyHtml+'</div>');
        body=Buffer.from(html);
      }
      // Built assets carry a content hash in their name: cache them for a year.
      const hashed=!isIndex && /^assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(fileName);
      const encoding=/^(text\/|application\/(javascript|json)|image\/svg)/.test(type)&&body.length>1024?negotiateEncoding(acceptEncoding):null;
      if(encoding){
        const key=target+"|"+encoding;
        const cached=!isIndex?compressedModern.get(key):undefined;
        const packed=cached??compressBody(body,encoding);
        if(!isIndex&&!cached)compressedModern.set(key,packed);
        body=packed;
      }
      res.writeHead(200,{
        ...securityHeaders(),
        "content-type":type,
        "content-length":body.length,
        ...(encoding?{"content-encoding":encoding}:{}),
        "vary":"Accept-Encoding",
        "cache-control":isIndex?"no-store":hashed?"public, max-age=31536000, immutable":"public, max-age=3600",
        "content-security-policy":
          "default-src 'self'; script-src 'self' https://cdn.paddle.com; "+
          "style-src 'self' 'unsafe-inline' https://cdn.paddle.com; "+
          "img-src 'self' data: blob: https:; font-src 'self' data:; "+
          "connect-src 'self' https://*.paddle.com wss:; "+
          "frame-src https://*.paddle.com; "+
          "base-uri 'self'; form-action 'self' https://*.paddle.com; frame-ancestors 'none'",
      });
      res.end(body);
      return true;
    }catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error}
  }
  return false;
}
async function serveLanding(res: ServerResponse) {
  return servePublicHtml(res, "index.html", "landing-not-found");
}

async function serveConsole(res: ServerResponse) {
  return servePublicHtml(res, "app.html", "console-not-found");
}

// Versions a client may send in MCP-Protocol-Version after initialize. Without
// the header the 2025-03-26 behaviour is assumed, which this server also serves.
const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26"]);

function wantsEventStream(req: IncomingMessage) {
  const accept = String(req.headers.accept || "").toLowerCase();
  return accept.includes("text/event-stream") && !accept.includes("text/html");
}

// B03: an app's REST call may carry an Idempotency-Key header; the approved
// operation it starts is bound to it (operations.ts, DeviceRouter.request).
const requestHandler = (req: IncomingMessage, res: ServerResponse) => {
  const header = req.headers["idempotency-key"];
  const key = validIdempotencyKey(Array.isArray(header) ? header[0] : header);
  return withIdempotencyKey(key, () => handleRequest(req, res));
};

const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
  try {
    const url = new URL(req.url || "/", publicBaseUrl);
    recordRequest(req.method || "GET", url.pathname, req.headers);
    if (await handleOAuthHttp(req, res, url, publicBaseUrl)) return;

    if (req.method === "GET" && url.pathname.startsWith("/assets/")) {
      const name = url.pathname.slice("/assets/".length);
      if (brandSvgNames.has(name)) return void (await serveBrandSvg(res, name));
    }
    if (req.method === "GET" && url.pathname === "/favicon.ico") {
      res.writeHead(302, { location: "/api/public/brand/favicon", ...securityHeaders() });
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/modern/assets/")) {
      if (await serveModernFile(res,url.pathname.slice("/modern/".length),false,undefined,req.headers["accept-encoding"])) return;
      return void json(res,404,{error:"asset_not_found"});
    }
    // Browser navigation to /mcp (Accept: text/html) serves the dashboard page;
    // every other /mcp request is MCP transport and is authenticated below.
    // Public page text for the web app's content pages (same source as the
    // pre-rendered HTML and llms.txt).
    if (req.method === "GET" && url.pathname === "/api/public/pages") {
      const page = pageByPath.get(url.searchParams.get("path") || "");
      if (!page) return void json(res, 404, { error: "page_not_found" });
      // Documentation pages (/docs/<slug>) have their own sidebar from `nav`.
      const related = contentPagePaths.filter((p) => p !== page.path && !pageByPath.get(p)!.docGroup)
        .map((p) => ({ path: p, heading: pageByPath.get(p)!.heading }));
      res.setHeader("cache-control", "public, max-age=300");
      return void json(res, 200, { page, related, nav: pageNav() });
    }
    // MCP Registry domain proof (HTTP authentication): our Ed25519 public key.
    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/.well-known/mcp-registry-auth") {
      const body = Buffer.from(registryAuthRecord(process.env.APPROVAL_SIGNING_SECRET || ""), "utf8");
      res.writeHead(200, { ...securityHeaders(), "content-type": "text/plain; charset=utf-8", "content-length": body.length, "cache-control": "public, max-age=3600" });
      return void res.end(req.method === "HEAD" ? undefined : body);
    }
    // The MCP Registry listing (server.json) at a stable public URL.
    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === SERVER_JSON_PATH) {
      const body = Buffer.from(serverJsonText(publicBaseUrl.replace(/\/$/, "")), "utf8");
      res.writeHead(200, { ...securityHeaders(), "content-type": "application/json; charset=utf-8", "content-length": body.length,
        "cache-control": "public, max-age=3600", "access-control-allow-origin": "*", "content-security-policy": "default-src 'none'; frame-ancestors 'none'" });
      return void res.end(req.method === "HEAD" ? undefined : body);
    }
    // IndexNow ownership proof: the key file Bing fetches after an announcement.
    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === `/${indexNowKey(publicBaseUrl.replace(/\/$/, ""))}.txt`) {
      const body = Buffer.from(indexNowKey(publicBaseUrl.replace(/\/$/, "")), "utf8");
      res.writeHead(200, { ...securityHeaders(), "content-type": "text/plain; charset=utf-8", "content-length": body.length, "cache-control": "public, max-age=86400" });
      return void res.end(req.method === "HEAD" ? undefined : body);
    }
    // Discovery files for search engines and AI assistants.
    if ((req.method === "GET" || req.method === "HEAD") &&
        ["/robots.txt", "/sitemap.xml", "/llms.txt", "/llms-full.txt"].includes(url.pathname)) {
      const origin = publicBaseUrl.replace(/\/$/, "");
      const text = url.pathname === "/robots.txt" ? robotsTxt(origin)
        : url.pathname === "/sitemap.xml" ? sitemapXml(origin, buildDate)
        : url.pathname === "/llms.txt" ? llmsTxt(origin) : llmsFullTxt(origin);
      const body = Buffer.from(text, "utf8");
      res.writeHead(200, {
        ...securityHeaders(),
        "content-type": url.pathname === "/sitemap.xml" ? "application/xml; charset=utf-8" : "text/plain; charset=utf-8",
        "content-length": body.length,
        "cache-control": "public, max-age=3600",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      });
      return void res.end(req.method === "HEAD" ? undefined : body);
    }
    if (req.method === "GET" && modernPages.has(url.pathname) && !(url.pathname === "/mcp" && wantsEventStream(req))) {
      const origin=publicBaseUrl.replace(/\/$/,"");
      const publicPage=pageByPath.get(url.pathname);
      let seo:PageMeta=publicPage
        ? {title:publicPage.title,description:publicPage.description,path:publicPage.path,
           jsonLd:pageJsonLd(publicPage,origin),bodyHtml:renderPageHtml(publicPage)}
        : {title:"WECOMMANDER",description:"Remote MCP and AI workspace",path:url.pathname,noindex:true};
      if(url.pathname==="/") {
        try{
          const result=await db.query<{seo_title:string;seo_description:string}>(
            "select seo_title,seo_description from site_content_revisions where locale='en' and state='published' limit 1");
          if(result.rows[0])seo={...seo,
            title:result.rows[0].seo_title||seo.title,
            description:result.rows[0].seo_description||seo.description,
          };
        }catch { /* Public landing retains safe default metadata if the CMS is unavailable. */ }
      }
      recordServerPageView(url.pathname, url.search, req.headers, new URL(publicBaseUrl).hostname);
      // Partner link (?via=code): count the click and remember the partner (first touch wins).
      if (url.searchParams.has("via") && !url.pathname.startsWith("/console")) {
        try {
          const cookie = await handlePartnerLink(url.search, req.headers.cookie, publicBaseUrl.startsWith("https://"));
          if (cookie) res.setHeader("Set-Cookie", cookie);
        } catch { /* attribution is best effort; the page always renders */ }
      }
      if (await serveModernFile(res,"index.html",true,seo,req.headers["accept-encoding"])) return;
      if (url.pathname === "/") return void (await serveLanding(res));
      return void json(res,503,{error:"modern_frontend_not_built"});
    }
    if ((req.method === "GET" || req.method === "HEAD") && (url.pathname === "/install.sh" || url.pathname === "/install.ps1" || url.pathname.startsWith("/install/"))) {
      const body = await installRoute(url.pathname, publicBaseUrl);
      if (body === "missing") return void json(res, 503, { error: "installer_missing" });
      if (body) {
        if (req.method === "GET") recordInstallFetch(url.pathname);
        const download = url.pathname.endsWith(".cmd");
        res.writeHead(200, {
          "content-type": download ? "application/octet-stream" : "text/plain; charset=utf-8",
          "content-length": body.length,
          ...securityHeaders(),
          "cache-control": "public, max-age=300",
          "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
          ...(download ? { "content-disposition": `attachment; filename="${path.basename(url.pathname)}"` } : {}),
        });
        return void res.end(req.method === "HEAD" ? undefined : body);
      }
    }
    if (req.method === "GET" && (url.pathname === "/connect-device" || url.pathname === "/connect-center")) {
      const here = path.dirname(fileURLToPath(import.meta.url));
      const page = url.pathname === "/connect-center" ? "connect-center.html" : "connect-device.html";
      const candidates = [
        path.resolve(here, "../public/" + page),
        path.resolve(here, "../../public/" + page),
      ];
      for (const candidate of candidates) {
        try {
          const body = await fs.readFile(candidate);
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "content-length": body.length,
            ...securityHeaders(),
            "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
          });
          return void res.end(body);
        } catch { /* continue to next packaged path */ }
      }
      return void json(res, 503, { error: "device_approval_page_missing" });
    }
    if (req.method === "GET" && url.pathname === "/legacy") return void (await serveLanding(res));
    if (req.method === "GET" && (url.pathname === "/app" || url.pathname === "/app/")) {
      if (await serveModernFile(res,"index.html",true,undefined,req.headers["accept-encoding"])) return;
      return void (await serveConsole(res));
    }
    if (req.method === "GET" && (url.pathname === "/advanced" || url.pathname === "/advanced/")) {
      // The legacy console is retired (v1.1 item 5e): every function lives in
      // the React dashboard. Old links (e-mails, bookmarks) land on the page
      // that replaced them.
      const view = url.searchParams.get("view") || "";
      const target = ({ approvals: "/approvals", devices: "/devices", audit: "/audit", access: "/team", members: "/team", billing: "/billing", usage: "/usage", tokens: "/mcp", mcp: "/mcp", terminal: "/terminal", files: "/files", tasks: "/tasks" } as Record<string, string>)[view] || "/dashboard";
      res.writeHead(302, { location: target, ...securityHeaders() });
      return void res.end();
    }
    if (req.method === "GET" && url.pathname === "/health/live") return void json(res, 200, { status: "ok", service: "commender-gateway" });
    if (req.method === "GET" && url.pathname === "/health") {
      const databaseReady = await ready();
      return void json(res, databaseReady ? 200 : 503, {
        status: databaseReady ? "ok" : "error",
        database: databaseReady ? "ok" : "error",
        transport: nativeTlsEnabled ? "https" : "http",
        build: { commit: buildCommit },
      });
    }

    // Cookieless page-view beacon from the web app (route changes). Always 204;
    // nothing identifying is stored (see growth.ts).
    if (req.method === "POST" && url.pathname === "/api/t") {
      let raw = "";
      try { const body = await readBody(req); raw = body.length <= 2048 ? body.toString("utf8") : ""; } catch { raw = ""; }
      handleBeacon(raw, req.headers, remoteKey(req), new URL(publicBaseUrl).hostname);
      res.writeHead(204, securityHeaders());
      return void res.end();
    }
    if (req.method === "GET" && url.pathname === "/api/public/downloads") {
      return void json(res,200,await getDownloads());
    }
    // Short addresses to type on a phone or scan: the newest verified package
    // of each platform (/download/android|windows|macos|linux).
    const shortDownload = req.method === "GET" ? /^\/download\/([a-z]+)$/.exec(url.pathname) : null;
    const shortPlatform = shortDownload ? parseDownloadPlatform(shortDownload[1] ?? "") : null;
    if (shortPlatform) {
      res.writeHead(302, { ...securityHeaders(), "location": downloadLocation(await getDownloads(), shortPlatform), "cache-control": "no-store" });
      return void res.end();
    }
    // The QR code of such a short address, shown by the apps' download screens.
    const qrDownload = req.method === "GET" ? /^\/api\/public\/download-qr\/([a-z]+)\.svg$/.exec(url.pathname) : null;
    if (qrDownload) {
      const platform = parseDownloadPlatform(qrDownload[1] ?? "");
      if (!platform) return void json(res, 404, { error: "unknown_platform" });
      res.writeHead(200, { ...securityHeaders(), "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=3600",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'" });
      return void res.end(downloadQrSvg(publicBaseUrl, platform).svg);
    }
    if (req.method === "GET" && url.pathname === "/api/public/partner-program") {
      return void json(res,200,{program:publicProgram()});
    }
    if (req.method === "GET" && url.pathname === "/api/public/plans") {
      return void json(res,200,{mode:deploymentMode,plans:await getPublicPlans(),paddle:publicPaddleConfig()});
    }
    if (req.method === "POST" && url.pathname === "/webhooks/paddle") {
      const raw=await readBody(req);
      const signature=Array.isArray(req.headers["paddle-signature"])?
        String(req.headers["paddle-signature"][0]||""):String(req.headers["paddle-signature"]||"");
      return void json(res,200,await consumePaddleWebhook(raw,signature));
    }
    if (req.method === "GET" && url.pathname.startsWith("/api/public/brand/")) {
      const kind=url.pathname.slice("/api/public/brand/".length);
      const fallbacks:Record<string,string>={logo_light:"wecommander-white.svg",logo_dark:"wecommander-black.svg",favicon:"wecommander-favicon.svg"};
      if(!Object.hasOwn(fallbacks,kind))return void json(res,404,{error:"not_found"});
      const asset=await db.query<{content_type:string;content:Buffer}>(
        "select content_type,content from platform_brand_assets where kind=$1",[kind]);
      if(!asset.rows[0]){res.writeHead(302,{location:"/assets/"+fallbacks[kind],...securityHeaders(),"cache-control":"no-store"});res.end();return;}
      res.writeHead(200,{...securityHeaders(),"content-type":asset.rows[0].content_type,"content-length":asset.rows[0].content.length,"cache-control":"no-store","x-content-type-options":"nosniff"});
      res.end(asset.rows[0].content);return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/api/public/media/")) {
      const id=z.string().uuid().parse(url.pathname.slice("/api/public/media/".length));
      const result=await db.query<{content_type:string;content:Buffer}>(
        `select m.content_type,m.content from site_media_assets m where m.id=$1::uuid
          and exists (
            select 1 from site_content_revisions r
            cross join lateral jsonb_each_text(r.overrides) entry
            where r.state='published' and entry.key like 'media:feature:%'
              and entry.value=$1::text
          )`,[id]);
      if(!result.rows[0])return void json(res,404,{error:"not_found"});
      res.writeHead(200,{...securityHeaders(),"content-type":result.rows[0].content_type,
        "content-length":result.rows[0].content.length,"cache-control":"no-store",
        "x-content-type-options":"nosniff"});
      res.end(result.rows[0].content);return;
    }
    if (req.method === "GET" && url.pathname === "/api/public/legal") {
      const page=z.enum(["privacy","terms","refund"]).parse(url.searchParams.get("page"));
      const locale=url.searchParams.get("locale")==="tr"?"tr":"en";
      const result=await db.query(
        "select id,page,locale,title,body from legal_page_revisions where page=$1 and locale=$2 and state='published' limit 1",
        [page,locale],
      );
      return void json(res,200,{item:result.rows[0]||null});
    }
    if (req.method === "GET" && url.pathname === "/api/public/site-content") {
      const locale = url.searchParams.get("locale")==="tr"?"tr":"en";
      const published = await db.query(
        "select id,hero_title,hero_subtitle,overrides,seo_title,seo_description from site_content_revisions where locale=$1 and state='published' limit 1",
        [locale],
      );
      return void json(res,200,{item:published.rows[0]||null});
    }
    if (req.method === "GET" && url.pathname === "/api/public/config") {
      return void json(res, 200, {
        deploymentMode,
        signupEnabled:
          deploymentMode === "saas" &&
          (await publicSignupSetting()).enabled &&
          mailConfigured(),
        passwordResetEnabled: mailConfigured(),
        regionalRelayEnabled: regionalRelayEnabled(),
      });
    }

    if (
      req.method === "POST" &&
      (url.pathname === "/internal/relay/request" ||
        url.pathname === "/internal/relay/operation-status" ||
        url.pathname === "/internal/relay/cancel" ||
        url.pathname === "/internal/relay/disconnect" ||
        url.pathname === "/internal/relay/search-control")
    ) {
      if (!currentNodeIsRelay() || !currentNodeId()) {
        return void json(res, 404, { error: "relay_endpoint_unavailable" });
      }

      const rawBody = await readBody(req);
      if (!verifyRelayRequest(req.method, url.pathname, req.headers, rawBody)) {
        return void json(res, 401, { error: "invalid_relay_signature" });
      }

      const parsed = rawBody.length
        ? JSON.parse(rawBody.toString("utf8"))
        : {};

      if (url.pathname === "/internal/relay/cancel") {
        const body = z.object({
          requestId: z.string().uuid(),
          deviceId: z.string().uuid(),
        }).parse(parsed);
        return void json(res, 200, {
          ok: true,
          cancelled: relayCancellation.cancel(body.requestId, body.deviceId),
        });
      }

      if (url.pathname === "/internal/relay/search-control") {
        const body = z.object({
          deviceId: z.string().uuid(),
          searchSessionId: z.string().uuid(),
          paused: z.boolean(),
        }).strict().parse(parsed);
        const ownedDevice = await db.query(
          `select 1 from devices
            where id=$1 and connected_relay_id=$2 and revoked_at is null limit 1`,
          [body.deviceId, currentNodeId()],
        );
        if (!ownedDevice.rowCount) return void json(res, 409, { ok: false, accepted: false });
        const accepted = await hub.controlSearch(
          body.deviceId, body.searchSessionId, body.paused,
        );
        return void json(res, 200, { ok: true, accepted });
      }

      // B03: operation_status to a device connected to this relay.
      if (url.pathname === "/internal/relay/operation-status") {
        const body = z.object({ deviceId: z.string().uuid(), operationId: z.string().uuid() }).strict().parse(parsed);
        const owned = await db.query(
          "select 1 from devices where id=$1 and connected_relay_id=$2 and revoked_at is null limit 1",
          [body.deviceId, currentNodeId()],
        );
        if (!owned.rowCount || !hub.isOnline(body.deviceId)) return void json(res, 409, { ok: false, error: "device-offline" });
        try {
          return void json(res, 200, { ok: true, status: await hub.operationStatus(body.deviceId, body.operationId) });
        } catch (error) {
          return void json(res, 502, { ok: false, error: redact(error instanceof Error ? error.message : error) });
        }
      }

      if (url.pathname === "/internal/relay/request") {
        const body = z.object({
          deviceId: z.string().uuid(),
          requestId: z.string().uuid().optional(),
          searchSessionId: z.string().uuid().optional(),
          startPaused: z.boolean().optional(),
          streamProgress: z.boolean().optional(),
          action: z.unknown(),
          approvalToken: z.string().nullable().optional(),
          undoScope: z.object({ organizationId: z.string().min(1).max(256), actor: z.string().min(1).max(256) }).strict().optional(),
          operationId: z.string().uuid().optional(),
        }).parse(parsed);
        const action = parseAgentAction(body.action);
        const streamProgress = body.streamProgress === true;
        if (streamProgress && (!body.requestId || !body.searchSessionId ||
            (action.kind !== "fs_search" && action.kind !== "text_search"))) {
          return void json(res, 400, { ok: false, error: "invalid_search_stream" });
        }
        const controller = body.requestId
          ? relayCancellation.register(body.requestId, body.deviceId)
          : undefined;
        try {
          const device = await db.query(
            `select 1
               from devices
              where id=$1
                and connected_relay_id=$2
                and revoked_at is null
              limit 1`,
            [body.deviceId, currentNodeId()],
          );
          if (!device.rowCount || !hub.isOnline(body.deviceId)) {
            return void json(res, 409, { ok: false, error: "device-offline", phase: "not_sent" });
          }
          // Only signed, device-bound native searches may open an NDJSON stream.
          // Each progress frame is already bounded by AgentHub. Backpressure
          // aborts the native worker instead of buffering unbounded output.
          const writeFrame = (frame: unknown) => {
            if (res.destroyed || res.writableEnded) return;
            if (res.writableLength > 2 * 1024 * 1024) {
              if (body.requestId) relayCancellation.cancel(body.requestId, body.deviceId);
              return;
            }
            res.write(JSON.stringify(frame) + "\n");
          };
          const onDisconnect = () => {
            if (!res.writableEnded && body.requestId) {
              relayCancellation.cancel(body.requestId, body.deviceId);
            }
          };
          if (streamProgress) {
            res.writeHead(200, {
              "content-type": "application/x-ndjson; charset=utf-8",
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            });
            res.once("close", onDisconnect);
            res.flushHeaders();
          }
          try {
            const data = await hub.request(
              body.deviceId,
              action,
              body.approvalToken,
              controller?.signal,
              streamProgress ? progress => writeFrame({ type: "progress", data: progress }) : undefined,
              body.searchSessionId,
              body.startPaused,
              body.undoScope,
              body.operationId,
            );
            if (streamProgress) {
              writeFrame({ type: "result", ok: true, data });
              res.end();
              return;
            }
            return void json(res, 200, { ok: true, data });
          } finally {
            if (streamProgress) res.off("close", onDisconnect);
          }
        } catch (error) {
          if (streamProgress && res.headersSent) {
            // Never expose device paths, internal relay URLs or SQL details.
            if (!res.destroyed) {
              res.end(JSON.stringify({ type: "result", ok: false, error: "relay_request_failed" }) + "\n");
            }
            return;
          }
          const phase = (error as { phase?: unknown } | null)?.phase;
          return void json(res, 502, {
            ok: false,
            error: redact(error instanceof Error ? error.message : error),
            ...(phase === "not_sent" || phase === "agent" ? { phase } : {}),
          });
        } finally {
          if (body.requestId) relayCancellation.release(body.requestId, body.deviceId);
        }
      }

      const body = z.object({
        deviceId: z.string().uuid(),
      }).parse(parsed);
      const device = await db.query(
        `select 1
           from devices
          where id=$1
            and connected_relay_id=$2
          limit 1`,
        [body.deviceId, currentNodeId()],
      );
      if (!device.rowCount) {
        return void json(res, 200, { ok: true, disconnected: false });
      }
      return void json(res, 200, {
        ok: true,
        disconnected: hub.disconnect(body.deviceId),
      });
    }

    // Pre-sign-in presence (device-presence.ts): the agent asks for the key
    // its Windows helper service reports with. Calling again rotates it.
    if (req.method === "POST" && url.pathname === "/api/agent/presence-key") {
      const deviceId = String(req.headers["x-device-id"] || "");
      const authorization = req.headers.authorization || "";
      const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
      if (!/^[0-9a-f-]{36}$/i.test(deviceId) || !token) return void json(res, 401, { error: "unauthorized" });
      const found = await db.query<{ id: string; organization_id: string; token_hash: string; revoked: boolean }>(
        "select id,organization_id,token_hash,revoked_at is not null as revoked from devices where id=$1 limit 1",
        [deviceId],
      );
      const row = found.rows[0];
      if (!row || row.token_hash !== sha256(token)) return void json(res, 401, { error: "unauthorized" });
      if (row.revoked) return void json(res, 403, { error: "device_revoked" });
      const rate = presenceKeyRateLimit.hit(row.id, 20, 60 * 60_000);
      if (!rate.allowed) {
        res.setHeader("Retry-After", String(rate.retryAfterSeconds));
        return void json(res, 429, { error: "rate_limited" });
      }
      const { key, hash } = newPresenceKey();
      const updated = await db.query(
        "update devices set presence_key_hash=$2 where id=$1 and revoked_at is null",
        [row.id, hash],
      );
      if (!updated.rowCount) return void json(res, 403, { error: "device_revoked" });
      // Never the key itself.
      await db.query(
        "insert into audit_logs(organization_id,actor,device_id,tool,risk,outcome,detail) values($1,'agent',$2,'device.presence_key','low','success',$3)",
        [row.organization_id, row.id, JSON.stringify({ rotated: true })],
      );
      return void json(res, 200, { key });
    }

    // Pre-sign-in presence: the helper service reports that the machine is on.
    // No user auth: `Authorization: Presence <deviceId>.<key>`. It only stores
    // the report and never routes anything.
    if (req.method === "POST" && url.pathname === "/api/device-presence") {
      const ipRate = presenceIpRateLimit.hit(remoteKey(req), 600, 60_000);
      if (!ipRate.allowed) {
        res.setHeader("Retry-After", String(ipRate.retryAfterSeconds));
        return void json(res, 429, { error: "rate_limited" });
      }
      const auth = parsePresenceAuthorization(req.headers.authorization);
      if (!auth) return void json(res, 401, { error: "unauthorized" });
      let raw: unknown;
      try {
        raw = await readJson(req);
      } catch (error) {
        if (error instanceof SyntaxError) return void json(res, 400, { error: "invalid_request" });
        throw error;
      }
      const found = await db.query<{ presence_key_hash: string | null; revoked: boolean }>(
        "select presence_key_hash,revoked_at is not null as revoked from devices where id=$1 limit 1",
        [auth.deviceId],
      );
      const row = found.rows[0];
      if (!presenceKeyMatches(auth.key, row?.presence_key_hash) || !row || row.revoked) {
        return void json(res, 401, { error: "unauthorized" });
      }
      const now = Date.now();
      const report = parsePresenceReport(raw, now);
      if (!report) return void json(res, 400, { error: "invalid_request" });
      // One accepted report per device per 15 s, on the gateway's clock (the
      // same clock that later decides "booted"), across instances.
      const stored = await db.query(
        `update devices set presence_at=$2, presence_booted_at=$3, presence_metrics=$4::jsonb
          where id=$1 and revoked_at is null and presence_key_hash=$5
            and (presence_at is null or presence_at <= $6 or presence_at > $2)`,
        [auth.deviceId, new Date(now), report.bootedAt, JSON.stringify(report.metrics), row.presence_key_hash,
          new Date(now - PRESENCE_MIN_INTERVAL_MS)],
      );
      if (!stored.rowCount) {
        res.setHeader("Retry-After", String(Math.ceil(PRESENCE_MIN_INTERVAL_MS / 1000)));
        return void json(res, 429, { error: "rate_limited" });
      }
      return void json(res, 200, { ok: true, intervalSec: PRESENCE_INTERVAL_SEC });
    }

    if (req.method === "POST" && url.pathname === "/api/agent/route") {
      const device = await authenticateDeviceRequest(req);
      if (!device) return void json(res, 401, { error: "unauthorized" });

      const routeRate = agentRouteRateLimit.hit(
        `${remoteKey(req)}:${device.deviceId}`,
        120,
        5 * 60_000,
      );
      if (!routeRate.allowed) {
        res.setHeader("Retry-After", String(routeRate.retryAfterSeconds));
        return void json(res, 429, { error: "rate_limited" });
      }

      if (!regionalRelayEnabled()) {
        return void json(res, 200, {
          deviceId: device.deviceId,
          gatewayWsUrl:
            publicBaseUrl.replace(/^http:/, "ws:").replace(/^https:/, "wss:") +
            "/agent",
          relayId: null,
          region: null,
        });
      }

      const routeHint = z.object({
        failedGatewayWsUrl: z.string().max(2048).optional(),
      }).parse(await readJson(req));
      const client = await db.connect();
      try {
        await client.query("begin");
        const relay = await assignRelayForDevice(device.deviceId, client, routeHint.failedGatewayWsUrl);
        if (!relay) {
          await client.query("rollback");
          return void json(res, 503, { error: "relay_unavailable" });
        }
        await client.query("commit");
        return void json(res, 200, {
          deviceId: device.deviceId,
          gatewayWsUrl: relay.publicWsUrl,
          relayId: relay.id,
          region: relay.region,
        });
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    }

    if (req.method === "POST" && url.pathname === "/api/auth/login") {
      const body = z.object({
        email: z.string().trim().email().max(320),
        password: z.string().min(12).max(256),
        organizationId: z.string().uuid().optional(),
      }).parse(await readJson(req));
      const email = normalizeEmail(body.email);
      const ip = remoteKey(req);
      const ipRate = loginIpRateLimit.hit(ip, 60, 10 * 60_000);
      const accountRate = loginAccountRateLimit.hit(`${ip}:${sha256(email)}`, 12, 10 * 60_000);
      if (!ipRate.allowed || !accountRate.allowed) {
        res.setHeader(
          "Retry-After",
          String(Math.max(ipRate.retryAfterSeconds, accountRate.retryAfterSeconds)),
        );
        return void json(res, 429, { error: "rate_limited" });
      }

      const account = await db.query<{
        user_id: string;
        email: string;
        password_hash: string;
        organization_id: string;
        role: Role;
      }>(
        `select u.id as user_id,u.email,u.password_hash,m.organization_id,m.role
           from users u
           join organization_members m on m.user_id=u.id
          where lower(u.email)=lower($1)
            and u.disabled_at is null
            and u.email_verified_at is not null
            and ($2::uuid is null or m.organization_id=$2)
          order by case m.role when 'owner' then 40 when 'admin' then 30 when 'operator' then 20 else 10 end desc,
                   m.created_at asc
          limit 1`,
        [email, body.organizationId ?? null],
      );

      const row = account.rows[0];
      if (!row) {
        await hashPassword(body.password);
        return void json(res, 401, { error: "invalid_credentials" });
      }
      if (!(await verifyPassword(body.password, row.password_hash))) {
        return void json(res, 401, { error: "invalid_credentials" });
      }

      const material = newBrowserSessionMaterial();
      const maxAge = browserSessionSeconds();
      const created = await db.query<{ id: string }>(
        `insert into browser_sessions(user_id,organization_id,token_hash,csrf_hash,expires_at)
         values($1,$2,$3,$4,now()+($5::int * interval '1 second'))
         returning id`,
        [row.user_id, row.organization_id, material.sessionHash, material.csrfHash, maxAge],
      );
      await noteSignIn(db, row.user_id, req, trustProxyHeaders);
      await db.query(
        "insert into audit_logs(organization_id,actor,device_id,tool,risk,outcome,detail) values($1,$2,null,'auth.login','low','success','browser session created')",
        [row.organization_id, `user:${row.user_id}`],
      );

      res.setHeader(
        "Set-Cookie",
        authCookies(material.sessionToken, material.csrfToken, maxAge, publicBaseUrl.startsWith("https://")),
      );
      return void json(res, 200, {
        userId: row.user_id,
        email: row.email,
        organizationId: row.organization_id,
        role: row.role,
        authKind: "session",
        sessionId: created.rows[0]!.id,
        csrfToken: material.csrfToken,
        expiresInSeconds: maxAge,
      });
    }

    // Marketing mail: unsubscribe from the link in the mail (the /unsubscribe
    // page posts here) or with the mail client's one-click button (RFC 8058).
    if (req.method === "POST" && url.pathname === "/api/unsubscribe") {
      const rate = unsubscribeRateLimit.hit(remoteKey(req), 60, 60 * 60_000);
      if (!rate.allowed) {
        res.setHeader("Retry-After", String(rate.retryAfterSeconds));
        return void json(res, 429, { error: "rate_limited" });
      }
      const userId = url.searchParams.get("u") ?? "";
      const digest = url.searchParams.get("t") ?? "";
      if (!z.string().uuid().safeParse(userId).success || !validUnsubscribe(userId, digest)) {
        return void json(res, 400, { error: "invalid_unsubscribe_link" });
      }
      if (await setMarketingConsent(userId, false)) {
        await db.query(
          `insert into audit_logs(organization_id,actor,device_id,tool,risk,outcome,detail)
           select m.organization_id,$1,null,'marketing.unsubscribe','low','success','{}'
             from organization_members m where m.user_id=$2 order by m.created_at limit 1`,
          [`user:${userId}`, userId],
        );
      }
      return void json(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/auth/signup") {
      if (deploymentMode !== "saas" || !(await publicSignupSetting()).enabled) {
        return void json(res, 404, { error: "signup_disabled" });
      }
      if (!mailConfigured()) {
        return void json(res, 503, { error: "mail_not_configured" });
      }

      const body = z.object({
        email: z.string().trim().email().max(320),
        password: z.string().min(12).max(256),
        // Optional: the sign-up form no longer asks; renamed later in settings.
        workspaceName: z.string().trim().min(2).max(120).optional(),
        // The unticked-by-default "send me product news" box.
        marketingOptIn: z.boolean().optional(),
        // Optional partner code typed into the form; otherwise the partner link cookie.
        partnerCode: z.string().trim().max(40).optional(),
      }).parse(await readJson(req));
      const affiliateCode = normalizeCode(body.partnerCode) ?? viaFromCookie(req.headers.cookie);
      const email = normalizeEmail(body.email);
      const localPart = (email.split("@")[0] ?? "").replace(/[^\p{L}\p{N}._-]+/gu, " ").trim().slice(0, 60);
      const workspaceName = body.workspaceName ?? (localPart.length >= 2 ? localPart : "My Workspace");
      const ip = remoteKey(req);
      const ipRate = signupIpRateLimit.hit(ip, 30, 60 * 60_000);
      const emailRate = signupEmailRateLimit.hit(sha256(email), 6, 60 * 60_000);
      if (!ipRate.allowed || !emailRate.allowed) {
        res.setHeader(
          "Retry-After",
          String(Math.max(ipRate.retryAfterSeconds, emailRate.retryAfterSeconds)),
        );
        return void json(res, 429, { error: "rate_limited" });
      }

      const passwordHash = await hashPassword(body.password);
      const existing = await db.query(
        "select 1 from users where lower(email)=lower($1) limit 1",
        [email],
      );
      if (existing.rowCount) {
        return void json(res, 202, { ok: true });
      }

      const token = "wrsv_" + randomToken(32);
      const ttlHoursRaw = Number(process.env.SIGNUP_VERIFY_TTL_HOURS ?? 24);
      const ttlHours = Number.isFinite(ttlHoursRaw)
        ? Math.min(168, Math.max(1, Math.floor(ttlHoursRaw)))
        : 24;
      const verifyUrl = `${publicBaseUrl}/verify#verify=${encodeURIComponent(token)}`;

      const client = await db.connect();
      try {
        await client.query("begin");
        await client.query(
          `insert into pending_signups(
             email,password_hash,workspace_name,token_hash,expires_at,updated_at,marketing_opt_in,affiliate_code
           )
           values($1,$2,$3,$4,now()+($5::int*interval '1 hour'),now(),$6,$7)
           on conflict ((lower(email)))
           do update set
             password_hash=excluded.password_hash,
             workspace_name=excluded.workspace_name,
             token_hash=excluded.token_hash,
             expires_at=excluded.expires_at,
             marketing_opt_in=excluded.marketing_opt_in,
             affiliate_code=coalesce(pending_signups.affiliate_code,excluded.affiliate_code),
             consumed_at=null,
             updated_at=now()`,
          [email, passwordHash, workspaceName, sha256(token), ttlHours, body.marketingOptIn === true, affiliateCode],
        );
        await enqueueMail(
          {
            to: email,
            subject: "Verify your WECOMMANDER account",
            text:
              `Verify your WECOMMANDER account by opening this link:\n\n${verifyUrl}\n\n` +
              `This link expires in ${ttlHours} hour(s). If you did not request this account, ignore this message.`,
          },
          client,
        );
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }

      return void json(res, 202, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/auth/signup/verify") {
      const body = z.object({
        token: z.string().min(40).max(200),
        password: z.string().min(12).max(256),
      }).parse(await readJson(req));
      const verifyIp = remoteKey(req);
      const ipRate = signupVerifyIpRateLimit.hit(verifyIp, 60, 15 * 60_000);
      const tokenRate = signupVerifyTokenRateLimit.hit(
        `${verifyIp}:${sha256(body.token)}`,
        15,
        15 * 60_000,
      );
      if (!ipRate.allowed || !tokenRate.allowed) {
        res.setHeader(
          "Retry-After",
          String(Math.max(ipRate.retryAfterSeconds, tokenRate.retryAfterSeconds)),
        );
        return void json(res, 429, { error: "rate_limited" });
      }
      if (!body.token.startsWith("wrsv_")) {
        return void json(res, 400, { error: "invalid_or_expired_verification" });
      }

      const material = newBrowserSessionMaterial();
      const maxAge = browserSessionSeconds();
      const client = await db.connect();
      let response:
        | {
            userId: string;
            email: string;
            organizationId: string;
            role: "owner";
            sessionId: string;
          }
        | null = null;
      try {
        await client.query("begin");
        const pending = await client.query<{
          id: string;
          email: string;
          password_hash: string;
          workspace_name: string;
          marketing_opt_in: boolean;
          affiliate_code: string | null;
        }>(
          `select id,email,password_hash,workspace_name,marketing_opt_in,affiliate_code
             from pending_signups
            where token_hash=$1
              and consumed_at is null
              and expires_at>now()
            for update`,
          [sha256(body.token)],
        );
        const item = pending.rows[0];
        if (!item) {
          await client.query("rollback");
          return void json(res, 400, { error: "invalid_or_expired_verification" });
        }
        if (!(await verifyPassword(body.password, item.password_hash))) {
          await client.query("rollback");
          return void json(res, 401, { error: "invalid_credentials" });
        }

        const exists = await client.query(
          "select 1 from users where lower(email)=lower($1) limit 1",
          [item.email],
        );
        if (exists.rowCount) {
          await client.query("update pending_signups set consumed_at=now() where id=$1", [item.id]);
          await client.query("commit");
          return void json(res, 409, { error: "account_already_exists" });
        }

        const user = await client.query<{ id: string; email: string }>(
          `insert into users(email,password_hash,email_verified_at,marketing_opt_in,marketing_opt_in_at)
           values($1,$2,now(),$3,case when $3 then now() end)
           returning id,email`,
          [item.email, item.password_hash, item.marketing_opt_in === true],
        );
        const organization = await client.query<{ id: string; name: string }>(
          "insert into organizations(name) values($1) returning id,name",
          [item.workspace_name],
        );
        await client.query(
          "insert into organization_members(organization_id,user_id,role) values($1,$2,'owner')",
          [organization.rows[0]!.id, user.rows[0]!.id],
        );
        const session = await client.query<{ id: string }>(
          `insert into browser_sessions(
             user_id,organization_id,token_hash,csrf_hash,expires_at
           )
           values($1,$2,$3,$4,now()+($5::int*interval '1 second'))
           returning id`,
          [
            user.rows[0]!.id,
            organization.rows[0]!.id,
            material.sessionHash,
            material.csrfHash,
            maxAge,
          ],
        );
        await client.query(
          "update pending_signups set consumed_at=now() where id=$1",
          [item.id],
        );
        if (item.affiliate_code) {
          await attributeSignup((text, values) => client.query(text, values as unknown[]), {
            organizationId: organization.rows[0]!.id, email: user.rows[0]!.email, code: item.affiliate_code, source: "link",
          });
        }
        await client.query(
          `insert into audit_logs(
             organization_id,actor,device_id,tool,risk,outcome,detail
           )
           values($1,$2,null,'auth.signup.verify','low','success',$3)`,
          [
            organization.rows[0]!.id,
            `user:${user.rows[0]!.id}`,
            JSON.stringify({ email: user.rows[0]!.email }),
          ],
        );
        await noteSignIn(client, user.rows[0]!.id, req, trustProxyHeaders);
        await client.query("commit");
        response = {
          userId: user.rows[0]!.id,
          email: user.rows[0]!.email,
          organizationId: organization.rows[0]!.id,
          role: "owner",
          sessionId: session.rows[0]!.id,
        };
      } catch (error: any) {
        await client.query("rollback");
        if (error?.code === "23505") {
          return void json(res, 409, { error: "account_already_exists" });
        }
        throw error;
      } finally {
        client.release();
      }

      res.setHeader(
        "Set-Cookie",
        authCookies(
          material.sessionToken,
          material.csrfToken,
          maxAge,
          publicBaseUrl.startsWith("https://"),
        ),
      );
      return void json(res, 200, {
        ...response,
        authKind: "session",
        csrfToken: material.csrfToken,
        expiresInSeconds: maxAge,
      });
    }

    if (req.method === "POST" && url.pathname === "/api/auth/password-reset/request") {
      if (!mailConfigured()) {
        return void json(res, 503, { error: "mail_not_configured" });
      }
      const body = z.object({
        email: z.string().trim().email().max(320),
      }).parse(await readJson(req));
      const email = normalizeEmail(body.email);
      const ipRate = resetIpRateLimit.hit(remoteKey(req), 30, 60 * 60_000);
      const emailRate = resetEmailRateLimit.hit(sha256(email), 6, 60 * 60_000);
      if (!ipRate.allowed || !emailRate.allowed) {
        res.setHeader(
          "Retry-After",
          String(Math.max(ipRate.retryAfterSeconds, emailRate.retryAfterSeconds)),
        );
        return void json(res, 429, { error: "rate_limited" });
      }

      const user = await db.query<{ id: string; email: string }>(
        `select id,email
           from users
          where lower(email)=lower($1)
            and disabled_at is null
            and email_verified_at is not null
          limit 1`,
        [email],
      );

      if (user.rows[0]) {
        const token = "wrrp_" + randomToken(32);
        const ttlMinutesRaw = Number(process.env.PASSWORD_RESET_TTL_MINUTES ?? 60);
        const ttlMinutes = Number.isFinite(ttlMinutesRaw)
          ? Math.min(1440, Math.max(10, Math.floor(ttlMinutesRaw)))
          : 60;
        const resetUrl = `${publicBaseUrl}/reset-password#reset=${encodeURIComponent(token)}`;

        const client = await db.connect();
        try {
          await client.query("begin");
          await client.query(
            `update auth_tokens
                set consumed_at=coalesce(consumed_at,now())
              where user_id=$1
                and purpose='password_reset'
                and consumed_at is null`,
            [user.rows[0].id],
          );
          await client.query(
            `insert into auth_tokens(user_id,purpose,token_hash,expires_at)
             values($1,'password_reset',$2,now()+($3::int*interval '1 minute'))`,
            [user.rows[0].id, sha256(token), ttlMinutes],
          );
          await enqueueMail(
            {
              to: user.rows[0].email,
              subject: "Reset your WECOMMANDER password",
              text:
                `Reset your WECOMMANDER password by opening this link:\n\n${resetUrl}\n\n` +
                `This link expires in ${ttlMinutes} minute(s). If you did not request a reset, ignore this message.`,
            },
            client,
          );
          await client.query("commit");
        } catch (error) {
          await client.query("rollback");
          throw error;
        } finally {
          client.release();
        }
      }

      return void json(res, 202, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/auth/password-reset/confirm") {
      const body = z.object({
        token: z.string().min(40).max(200),
        newPassword: z.string().min(12).max(256),
      }).parse(await readJson(req));
      const resetIp = remoteKey(req);
      const ipRate = resetConfirmIpRateLimit.hit(resetIp, 30, 15 * 60_000);
      const tokenRate = resetTokenRateLimit.hit(
        `${resetIp}:${sha256(body.token)}`,
        12,
        15 * 60_000,
      );
      if (!ipRate.allowed || !tokenRate.allowed) {
        res.setHeader(
          "Retry-After",
          String(Math.max(ipRate.retryAfterSeconds, tokenRate.retryAfterSeconds)),
        );
        return void json(res, 429, { error: "rate_limited" });
      }
      if (!body.token.startsWith("wrrp_")) {
        return void json(res, 400, { error: "invalid_or_expired_reset" });
      }

      const passwordHash = await hashPassword(body.newPassword);
      const client = await db.connect();
      try {
        await client.query("begin");
        const reset = await client.query<{ id: string; user_id: string }>(
          `select id,user_id
             from auth_tokens
            where token_hash=$1
              and purpose='password_reset'
              and consumed_at is null
              and expires_at>now()
            for update`,
          [sha256(body.token)],
        );
        const item = reset.rows[0];
        if (!item) {
          await client.query("rollback");
          return void json(res, 400, { error: "invalid_or_expired_reset" });
        }

        const user = await client.query(
          `select id
             from users
            where id=$1
              and disabled_at is null
              and email_verified_at is not null
            for update`,
          [item.user_id],
        );
        if (!user.rowCount) {
          await client.query("rollback");
          return void json(res, 400, { error: "invalid_or_expired_reset" });
        }

        await client.query("update users set password_hash=$2 where id=$1", [
          item.user_id,
          passwordHash,
        ]);
        // MSAG-22 F-6: a new password also disconnects the person's AI apps.
        await client.query("update oauth_sessions set revoked_at=now() where user_id=$1 and revoked_at is null", [item.user_id]);
        await client.query(
          `update auth_tokens
              set consumed_at=coalesce(consumed_at,now())
            where user_id=$1
              and purpose='password_reset'
              and consumed_at is null`,
          [item.user_id],
        );
        await client.query(
          `update browser_sessions
              set revoked_at=coalesce(revoked_at,now())
            where user_id=$1
              and revoked_at is null`,
          [item.user_id],
        );
        await client.query(
          `insert into audit_logs(
             organization_id,actor,device_id,tool,risk,outcome,detail
           )
           select organization_id,$2,null,'auth.password_reset','high','success','password reset completed'
             from organization_members
            where user_id=$1`,
          [item.user_id, `user:${item.user_id}`],
        );
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }

      return void json(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/invitations/preview") {
      const previewRate = invitationPreviewRateLimit.hit(remoteKey(req), 120, 10 * 60_000);
      if (!previewRate.allowed) {
        res.setHeader("Retry-After", String(previewRate.retryAfterSeconds));
        return void json(res, 429, { error: "rate_limited" });
      }
      const body = z.object({ token: z.string().min(40).max(200) }).parse(await readJson(req));
      const token = body.token;
      if (!token.startsWith("wrci_")) {
        return void json(res, 404, { error: "invalid_or_expired_invitation" });
      }
      const result = await db.query<{
        id: string;
        email: string;
        role: Role;
        organization_id: string;
        organization_name: string;
        expires_at: string;
        existing_user: boolean;
      }>(
        `select i.id,i.email,i.role,i.organization_id,o.name as organization_name,i.expires_at,
                exists(select 1 from users u where lower(u.email)=lower(i.email) and u.disabled_at is null) as existing_user
           from invitations i
           join organizations o on o.id=i.organization_id
          where i.token_hash=$1
            and i.revoked_at is null
            and i.accepted_at is null
            and i.expires_at>now()
          limit 1`,
        [sha256(token)],
      );
      const item = result.rows[0];
      if (!item) return void json(res, 404, { error: "invalid_or_expired_invitation" });
      return void json(res, 200, {
        item: {
          id: item.id,
          email: item.email,
          role: item.role,
          organizationId: item.organization_id,
          organizationName: item.organization_name,
          expiresAt: item.expires_at,
          existingUser: item.existing_user,
        },
      });
    }

    if (req.method === "POST" && url.pathname === "/api/invitations/accept") {
      const body = z.object({
        token: z.string().min(40).max(200),
        password: z.string().min(12).max(256),
      }).parse(await readJson(req));
      const ip = remoteKey(req);
      const ipRate = invitationAcceptIpRateLimit.hit(ip, 60, 15 * 60_000);
      const tokenRate = invitationAcceptTokenRateLimit.hit(
        `${ip}:${sha256(body.token)}`,
        10,
        15 * 60_000,
      );
      if (!ipRate.allowed || !tokenRate.allowed) {
        res.setHeader(
          "Retry-After",
          String(Math.max(ipRate.retryAfterSeconds, tokenRate.retryAfterSeconds)),
        );
        return void json(res, 429, { error: "rate_limited" });
      }

      const client = await db.connect();
      let acceptedUserId = "";
      let acceptedEmail = "";
      let acceptedOrganizationId = "";
      let acceptedRole: Role = "viewer";
      try {
        await client.query("begin");
        const invitation = await client.query<{
          id: string;
          organization_id: string;
          email: string;
          role: Role;
        }>(
          `select id,organization_id,email,role
             from invitations
            where token_hash=$1
              and revoked_at is null
              and accepted_at is null
              and expires_at>now()
            for update`,
          [sha256(body.token)],
        );
        const invite = invitation.rows[0];
        if (!invite) {
          await client.query("rollback");
          return void json(res, 400, { error: "invalid_or_expired_invitation" });
        }

        await client.query("select id from organizations where id=$1 for update", [
          invite.organization_id,
        ]);

        let existing = await client.query<{ id: string; email: string; password_hash: string }>(
          "select id,email,password_hash from users where lower(email)=lower($1) and disabled_at is null for update",
          [invite.email],
        );
        let userId: string;
        let email: string;
        if (!existing.rows[0]) {
          const passwordHash = await hashPassword(body.password);
          const created = await client.query<{ id: string; email: string }>(
            "insert into users(email,password_hash,email_verified_at) values($1,$2,now()) on conflict do nothing returning id,email",
            [normalizeEmail(invite.email), passwordHash],
          );
          if (created.rows[0]) {
            userId = created.rows[0].id;
            email = created.rows[0].email;
          } else {
            existing = await client.query<{ id: string; email: string; password_hash: string }>(
              "select id,email,password_hash from users where lower(email)=lower($1) and disabled_at is null for update",
              [invite.email],
            );
            if (!existing.rows[0] || !(await verifyPassword(body.password, existing.rows[0].password_hash))) {
              await client.query("rollback");
              return void json(res, 401, { error: "invalid_credentials" });
            }
            userId = existing.rows[0].id;
            email = existing.rows[0].email;
          }
        } else {
          if (!(await verifyPassword(body.password, existing.rows[0].password_hash))) {
            await client.query("rollback");
            return void json(res, 401, { error: "invalid_credentials" });
          }
          userId = existing.rows[0].id;
          email = existing.rows[0].email;
        }

        const currentMembership = await client.query<{ role: Role }>(
          "select role from organization_members where organization_id=$1 and user_id=$2",
          [invite.organization_id, userId],
        );
        if (currentMembership.rows[0]) {
          acceptedRole = currentMembership.rows[0].role;
        } else {
          if (!(await requireCapacity(invite.organization_id, "member_accept", res, client))) {
            await client.query("rollback");
            return;
          }
          await client.query(
            "insert into organization_members(organization_id,user_id,role) values($1,$2,$3)",
            [invite.organization_id, userId, invite.role],
          );
          acceptedRole = invite.role;
        }

        await client.query("update invitations set accepted_at=now() where id=$1", [invite.id]);
        await noteSignIn(client, userId, req, trustProxyHeaders);
        await client.query("commit");
        acceptedUserId = userId;
        acceptedEmail = email;
        acceptedOrganizationId = invite.organization_id;
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }

      const material = newBrowserSessionMaterial();
      const maxAge = browserSessionSeconds();
      const session = await db.query<{ id: string }>(
        `insert into browser_sessions(user_id,organization_id,token_hash,csrf_hash,expires_at)
         values($1,$2,$3,$4,now()+($5::int * interval '1 second'))
         returning id`,
        [
          acceptedUserId,
          acceptedOrganizationId,
          material.sessionHash,
          material.csrfHash,
          maxAge,
        ],
      );
      await db.query(
        "insert into audit_logs(organization_id,actor,device_id,tool,risk,outcome,detail) values($1,$2,null,'invitation.accept','low','success',$3)",
        [
          acceptedOrganizationId,
          `user:${acceptedUserId}`,
          JSON.stringify({ email: acceptedEmail, role: acceptedRole }),
        ],
      );
      res.setHeader(
        "Set-Cookie",
        authCookies(material.sessionToken, material.csrfToken, maxAge, publicBaseUrl.startsWith("https://")),
      );
      return void json(res, 200, {
        ok: true,
        userId: acceptedUserId,
        email: acceptedEmail,
        organizationId: acceptedOrganizationId,
        role: acceptedRole,
        authKind: "session",
        sessionId: session.rows[0]!.id,
        csrfToken: material.csrfToken,
        expiresInSeconds: maxAge,
      });
    }

    if (req.method === "POST" && url.pathname === "/api/device-link/start") {
      const limit = deviceLinkStartRateLimit.hit(remoteKey(req), 12, 10 * 60_000);
      if (!limit.allowed) {
        res.setHeader("Retry-After", String(limit.retryAfterSeconds));
        return void json(res, 429, { error: "rate_limited" });
      }
      return void json(res, 201, await createDeviceLink());
    }
    if (req.method === "POST" && url.pathname === "/api/device-link/poll") {
      const limit = deviceLinkPollRateLimit.hit(remoteKey(req), 600, 10 * 60_000);
      if (!limit.allowed) {
        res.setHeader("Retry-After", String(limit.retryAfterSeconds));
        return void json(res, 429, { error: "rate_limited" });
      }
      const body = z.object({
        requestId: z.string().uuid(),
        requestSecret: z.string().min(20).max(200),
      }).parse(await readJson(req));
      return void json(res, 200, await getDeviceLinkStatus(body.requestId, body.requestSecret));
    }

    // Management Center (tray app) sign-in: same shape as the device link.
    if (req.method === "POST" && url.pathname === "/api/center-link/start") {
      const limit = centerLinkStartRateLimit.hit(remoteKey(req), 12, 10 * 60_000);
      if (!limit.allowed) {
        res.setHeader("Retry-After", String(limit.retryAfterSeconds));
        return void json(res, 429, { error: "rate_limited" });
      }
      const body = z.object({
        name: z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f<>]+$/),
        platform: z.enum(CENTER_PLATFORMS).optional(),
      }).parse(await readJson(req));
      const created = await createCenterLink(body.name, body.platform ?? null);
      return void json(res, 201, {
        ...created,
        approveUrl: `${publicBaseUrl}/connect-center?requestId=${created.requestId}`,
      });
    }
    if (req.method === "POST" && url.pathname === "/api/center-link/poll") {
      const limit = centerLinkPollRateLimit.hit(remoteKey(req), 600, 10 * 60_000);
      if (!limit.allowed) {
        res.setHeader("Retry-After", String(limit.retryAfterSeconds));
        return void json(res, 429, { error: "rate_limited" });
      }
      const body = z.object({
        requestId: z.string().uuid(),
        requestSecret: z.string().min(20).max(200),
      }).parse(await readJson(req));
      return void json(res, 200, await getCenterLinkStatus(body.requestId, body.requestSecret));
    }

    if (req.method === "POST" && url.pathname === "/api/agent/enroll") {
      const rate = enrollRateLimit.hit(remoteKey(req), 20, 10 * 60_000);
      if (!rate.allowed) {
        res.setHeader("Retry-After", String(rate.retryAfterSeconds));
        return void json(res, 429, { error: "rate_limited" });
      }

      const body = z.object({
        pairingCode: z.string().min(20).max(200),
        name: z.string().trim().min(1).max(120).nullish(),
        hostname: z.string().max(255).default(""),
        platform: z.string().max(100).default(""),
        // Salted SHA-256 of the OS machine id (docs/DEVICE_IDENTITY.md); a hint, never proof.
        machineKey: z.unknown().optional(),
      }).parse(await readJson(req));
      const machineKey = parseMachineKey(body.machineKey);

      const client = await db.connect();
      let replacedDeviceId: string | null = null;
      try {
        await client.query("begin");
        const pairing = await client.query<{ id: string; organization_id: string }>(
          "select id,organization_id from pairing_codes where code_hash=$1 and used_at is null and expires_at>now() for update",
          [sha256(body.pairingCode)],
        );
        const code = pairing.rows[0];
        if (!code) {
          await client.query("rollback");
          return void json(res, 400, { error: "invalid_or_expired_pairing_code" });
        }

        await client.query("select id from organizations where id=$1 for update", [
          code.organization_id,
        ]);

        // One machine, one record: the same machine enrolling again into the
        // SAME account (after a reinstall, or with a missing agent.json) gets
        // its existing record back with new credentials, so its trust,
        // run_as, allowlists, alerts, monitors and history stay. The pairing
        // code is the human approval, as for any enrollment; the key is
        // only ever matched within the code's own organization.
        const existing = machineKey && body.platform
          ? await client.query<{ id: string; hostname: string; name: string }>(
            `select id,hostname,name from devices
              where organization_id=$1 and machine_key=$2 and platform=$3 and revoked_at is null
              order by created_at desc limit 1
              for update`,
            [code.organization_id, machineKey, body.platform],
          )
          : null;
        // A record whose agent is connected right now is another live agent
        // (a second install on the same machine), never one to take over.
        const candidate = existing?.rows[0];
        const previous = candidate && !(await deviceRouter.isOnline(candidate.id).catch(() => true))
          ? candidate : undefined;
        const deviceId = previous?.id ?? crypto.randomUUID();
        const token = randomToken(32);
        if (previous) {
          // The old token stops working at once; the name chosen in the apps stays.
          await client.query(
            `update devices set token_hash=$2, hostname=$3, machine_key=$4
              where id=$1`,
            [deviceId, sha256(token), body.hostname, machineKey],
          );
          await client.query(
            "insert into audit_logs(organization_id,actor,device_id,tool,risk,outcome,detail) values($1,'system',$2,'device.re_enroll','high','success',$3)",
            [code.organization_id, deviceId, JSON.stringify({
              reason: "same_machine_key", platform: body.platform,
              hostname: body.hostname, previousHostname: previous.hostname,
            })],
          );
          replacedDeviceId = deviceId;
        } else {
          if (!(await requireCapacity(code.organization_id, "device", res, client))) {
            await client.query("rollback");
            return;
          }
          await client.query(
            "insert into devices(id,organization_id,name,hostname,platform,token_hash,machine_key) values($1,$2,$3,$4,$5,$6,$7)",
            [deviceId, code.organization_id, body.name || body.hostname || "Unnamed device", body.hostname, body.platform,
              sha256(token), machineKey],
          );
        }

        let wsUrl =
          publicBaseUrl.replace(/^http:/, "ws:").replace(/^https:/, "wss:") +
          "/agent";
        let relayId: string | null = null;
        let relayRegion: string | null = null;
        if (regionalRelayEnabled()) {
          const relay = await assignRelayForDevice(deviceId, client);
          if (!relay) {
            await client.query("rollback");
            return void json(res, 503, { error: "relay_unavailable" });
          }
          wsUrl = relay.publicWsUrl;
          relayId = relay.id;
          relayRegion = relay.region;
        }

        await client.query("update pairing_codes set used_at=now() where id=$1", [code.id]);
        await client.query("commit");
        // An agent still connected with the replaced token is dropped; it
        // cannot connect again with that token.
        if (replacedDeviceId) await deviceRouter.disconnect(replacedDeviceId).catch(() => false);

        return void json(res, 201, {
          deviceId,
          ...(replacedDeviceId ? { replaced: true } : {}),
          deviceToken: token,
          approvalKey: deviceApprovalKeyForAgent(deviceId),
          gatewayWsUrl: wsUrl,
          relayId,
          relayRegion,
        });
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    }

    let principal: Principal | null = null;
    if (url.pathname.startsWith("/api/") || url.pathname === "/mcp") {
      principal = await authenticateRequest(req.headers.authorization, req.headers.cookie);
      if (!principal && url.pathname === "/mcp" && process.env.MCP_OAUTH_ENABLED === "true") {
        const supplied = req.headers.authorization?.startsWith("Bearer wrco_") ? req.headers.authorization.slice(7) : "";
        if (supplied) {
          principal = await authenticateOAuthAccessToken(supplied, publicBaseUrl + "/mcp")
            ?? await authenticateOAuthAccessToken(supplied, publicBaseUrl);
        }
      }
      if (!principal) {
        if (url.pathname === "/mcp" && process.env.MCP_OAUTH_ENABLED === "true") {
          res.setHeader("WWW-Authenticate", oauthChallenge(publicBaseUrl));
        }
        return void json(res, 401, { error: "unauthorized" });
      }

      const method = req.method || "GET";
      if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
        const csrfHeader = Array.isArray(req.headers["x-csrf-token"])
          ? req.headers["x-csrf-token"][0]
          : req.headers["x-csrf-token"];
        if (!verifyBrowserCsrf(principal, csrfHeader)) {
          return void json(res, 403, { error: "csrf_required" });
        }
      }
      if (principal.authKind === "center" && !centerMayAccess(method, url.pathname)) {
        return void json(res, 403, { error: "center_scope" });
      }
    }

    if (url.pathname.startsWith("/api/console/")) {
      if (!principal || principal.authKind !== "session" || !principal.userId) {
        return void json(res, 403, { error: "platform_admin_session_required" });
      }
      const access = await db.query(
        `select 1 from platform_administrators p
           join users u on u.id=p.user_id
          where p.user_id=$1 and p.revoked_at is null and u.disabled_at is null
          limit 1`, [principal.userId],
      );
      if (!access.rowCount) return void json(res, 403, { error: "platform_admin_required" });
      if (req.method !== "GET" && req.method !== "HEAD") {
        const accountGuard=consoleMutationAccountLimit.hit(principal.userId,30,10*60_000);
        const ipGuard=consoleMutationIpLimit.hit(remoteKey(req),120,10*60_000);
        if(!accountGuard.allowed||!ipGuard.allowed){
          res.setHeader("Retry-After",String(Math.max(accountGuard.retryAfterSeconds,ipGuard.retryAfterSeconds)));
          return void json(res,429,{error:"rate_limited"});
        }
      }
      if (req.method === "GET" && url.pathname === "/api/console/me") {
        return void json(res, 200, {
          email: principal.email,
          platformRole: "super_admin",
          userId: principal.userId,
        });
      }
      if (url.pathname === "/api/console/partners" || url.pathname.startsWith("/api/console/partners/")) {
        const partners = await consolePartnersRoute(req.method || "GET", url, () => readJson(req), principal.userId, undefined, publicBaseUrl.replace(/\/$/, ""));
        if (partners) return void sendRoute(res, partners);
        return void json(res, 404, { error: "not_found" });
      }
      if (url.pathname.startsWith("/api/console/growth/")) {
        const growth = await growthConsoleRoute(req.method || "GET", url, () => readJson(req), principal.userId, publicBaseUrl.replace(/\/$/, ""));
        if (growth) return void json(res, growth.status, growth.body);
        return void json(res, 404, { error: "not_found" });
      }
      if (req.method === "GET" && url.pathname === "/api/console/overview") {
        const metrics = await db.query<{
          users: string; organizations: string; devices: string; active_devices: string;
        }>(`select
          (select count(*) from users)::text as users,
          (select count(*) from organizations)::text as organizations,
          (select count(*) from devices where revoked_at is null)::text as devices,
          (select count(*) from devices where revoked_at is null and last_seen_at > now() - interval '2 minutes')::text as active_devices`);
        return void json(res, 200, {
          users: Number(metrics.rows[0]?.users || 0),
          organizations: Number(metrics.rows[0]?.organizations || 0),
          devices: Number(metrics.rows[0]?.devices || 0),
          activeDevices: Number(metrics.rows[0]?.active_devices || 0),
        });
      }
      if (req.method === "POST" && url.pathname === "/api/console/users/set-disabled") {
        const payload=z.object({userId:z.string().uuid(),disabled:z.boolean(),currentPassword:z.string().min(12).max(256)}).parse(await readJson(req));
        if (payload.userId===principal.userId) return void json(res,403,{error:"cannot_modify_own_admin_account"});
        const owner=await db.query<{password_hash:string}>("select password_hash from users where id=$1 and disabled_at is null",[principal.userId]);
        if(!owner.rows[0]||!(await verifyPassword(payload.currentPassword,owner.rows[0].password_hash)))
          return void json(res,403,{error:"reauthentication_failed"});
        const client=await db.connect();
        try {
          await client.query("begin");
          const user=await client.query("select id from users where id=$1 for update",[payload.userId]);
          if(!user.rowCount){await client.query("rollback");return void json(res,404,{error:"user_not_found"});}
          const platform=await client.query("select 1 from platform_administrators where user_id=$1 and revoked_at is null",[payload.userId]);
          if(platform.rowCount){await client.query("rollback");return void json(res,403,{error:"cannot_modify_platform_admin"});}
          await client.query("update users set disabled_at=$2 where id=$1",[payload.userId,payload.disabled?new Date():null]);
          if(payload.disabled)await client.query("update browser_sessions set revoked_at=coalesce(revoked_at,now()) where user_id=$1 and revoked_at is null",[payload.userId]);
          await client.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,$2,$3)",
             [principal.userId,payload.disabled?"user.disable":"user.enable","user:"+payload.userId]);
          await client.query("commit");
        }catch(error){await client.query("rollback");throw error}finally{client.release()}
        return void json(res,200,{ok:true});
      }
      if (req.method === "GET" && url.pathname === "/api/console/users/detail") {
        const userId=z.string().uuid().parse(url.searchParams.get("userId"));
        const user=await db.query<{
          id:string;email:string;created_at:string;last_login_at:string|null;
          disabled:boolean;verified:boolean;platform_administrator:boolean;
          active_sessions:number;revoked_sessions:number;
        }>(`select u.id,u.email,u.created_at,u.last_login_at,
                   (u.disabled_at is not null) as disabled,
                   (u.email_verified_at is not null) as verified,
                   exists(select 1 from platform_administrators p
                          where p.user_id=u.id and p.revoked_at is null) as platform_administrator,
                   (select count(*)::int from browser_sessions s
                     where s.user_id=u.id and s.revoked_at is null and s.expires_at>now()) as active_sessions,
                   (select count(*)::int from browser_sessions s
                     where s.user_id=u.id and s.revoked_at is not null) as revoked_sessions,
                   u.signup_country,u.last_country,u.language,u.marketing_opt_in,
                   pl.plan_key,pl.plan_name,pl.subscription_status,pl.period_end,pl.cancel_at_period_end
            from users u left join lateral (${USER_PLAN_SQL}) pl on true where u.id=$1`,[userId]);
        if(!user.rows[0])return void json(res,404,{error:"user_not_found"});
        const organizations=await db.query(
          `select o.id,o.name,m.role,m.created_at,
                  s.plan_key as subscription_plan,s.status as subscription_status,s.current_period_end,s.cancel_at_period_end,
                  ${EFFECTIVE_PLAN_SQL} as plan_key,
                  (select count(*)::int from devices d where d.organization_id=o.id and d.revoked_at is null) as device_count,
                  (select count(*)::int from organization_members x where x.organization_id=o.id) as member_count
            from organization_members m join organizations o on o.id=m.organization_id
            left join organization_subscriptions s on s.organization_id=o.id
            where m.user_id=$1 order by m.created_at asc,o.id asc limit 100`,
          [userId],
        );
        return void json(res,200,{user:user.rows[0],organizations:organizations.rows});
      }
      if (req.method === "GET" && url.pathname === "/api/console/users/sessions") {
        const userId=z.string().uuid().parse(url.searchParams.get("userId"));
        const sessions=await db.query(
          `select s.id,s.organization_id,o.name as organization_name,s.created_at,s.last_seen_at,s.expires_at,s.revoked_at
            from browser_sessions s join organizations o on o.id=s.organization_id
            where s.user_id=$1 order by s.created_at desc limit 100`,[userId]);
        return void json(res,200,{items:sessions.rows});
      }
      if (req.method === "POST" && url.pathname === "/api/console/users/sessions/revoke") {
        const payload=z.object({sessionId:z.string().uuid(),currentPassword:z.string().min(12).max(256)}).parse(await readJson(req));
        const operator=await db.query<{password_hash:string}>(
          "select password_hash from users where id=$1 and disabled_at is null",[principal.userId]);
        if(!operator.rows[0]||!(await verifyPassword(payload.currentPassword,operator.rows[0].password_hash)))
          return void json(res,403,{error:"reauthentication_failed"});
        const client=await db.connect();
        try{
          await client.query("begin");
          const session=await client.query<{user_id:string}>(
            "select user_id from browser_sessions where id=$1 for update",[payload.sessionId]);
          if(!session.rows[0]){await client.query("rollback");return void json(res,404,{error:"session_not_found"});}
          if(session.rows[0].user_id===principal.userId){await client.query("rollback");return void json(res,403,{error:"cannot_revoke_own_session_here"});}
          const platform=await client.query(
            "select 1 from platform_administrators where user_id=$1 and revoked_at is null",[session.rows[0].user_id]);
          if(platform.rowCount){await client.query("rollback");return void json(res,403,{error:"platform_admin_protected"});}
          await client.query(
            "update browser_sessions set revoked_at=coalesce(revoked_at,now()) where id=$1",[payload.sessionId]);
          await client.query(
            "insert into platform_admin_audit(actor_user_id,action,detail) values($1,'session.revoke',$2)",
            [principal.userId,"session:"+payload.sessionId],
          );
          await client.query("commit");
        }catch(error){await client.query("rollback");throw error}finally{client.release()}
        return void json(res,200,{ok:true});
      }
      if (req.method === "GET" && url.pathname === "/api/console/users") {
        const limit = Math.min(100,Math.max(1,Number(url.searchParams.get("limit")||25)||25));
        const offset = Math.min(100000,Math.max(0,Number(url.searchParams.get("offset")||0)||0));
        const search = (url.searchParams.get("q")||"").trim().slice(0,160);
        const [records,total]=await Promise.all([
          db.query(
            `select u.id,u.email,u.created_at,u.last_login_at,
                (u.disabled_at is not null) as disabled,
                (u.email_verified_at is not null) as verified,
                u.signup_country,u.last_country,u.language,u.marketing_opt_in,
                (select count(*)::int from organization_members m where m.user_id=u.id) as workspace_count,
                (select count(*)::int from devices d
                   where d.revoked_at is null
                     and d.organization_id in (select m.organization_id from organization_members m where m.user_id=u.id)) as device_count,
                (select coalesce(array_agg(distinct d.platform order by d.platform),'{}') from devices d
                   where d.revoked_at is null and d.platform is not null
                     and d.organization_id in (select m.organization_id from organization_members m where m.user_id=u.id)) as platforms,
                pl.plan_key,pl.plan_name,pl.subscription_status,pl.period_end,pl.cancel_at_period_end
             from users u
             left join lateral (${USER_PLAN_SQL}) pl on true
             where ($1::text='' or u.email ilike '%'||$1||'%' or u.last_country=upper($1) or u.signup_country=upper($1))
             order by u.created_at desc,u.id desc limit $2 offset $3`,
            [search,limit,offset],
          ),
          db.query<{total:number}>(
            "select count(*)::int as total from users where ($1::text='' or email ilike '%'||$1||'%' or last_country=upper($1) or signup_country=upper($1))",[search]),
        ]);
        return void json(res,200,{items:records.rows,total:total.rows[0]?.total??0,limit,offset});
      }
      if (req.method === "POST" && url.pathname === "/api/console/organizations/quotas") {
        const limit=z.number().int().min(0).max(1000000).nullable().optional();
        const payload=z.object({organizationId:z.string().uuid(),maxDevices:limit,maxMembers:limit,maxApiTokens:limit,currentPassword:z.string().min(12).max(256)}).parse(await readJson(req));
        const adminPassword=await db.query<{password_hash:string}>("select password_hash from users where id=$1 and disabled_at is null",[principal.userId]);
        if(!adminPassword.rows[0]||!(await verifyPassword(payload.currentPassword,adminPassword.rows[0].password_hash)))return void json(res,403,{error:"reauthentication_failed"});
        const limits:Record<string,number|null>={};
        for(const key of ["maxDevices","maxMembers","maxApiTokens"] as const)if(Object.hasOwn(payload,key)&&payload[key]!==undefined)limits[key]=payload[key]!;
        const client=await db.connect();
        try{
          await client.query("begin");
          const org=await client.query("select 1 from organizations where id=$1 for update",[payload.organizationId]);
          if(!org.rowCount){await client.query("rollback");return void json(res,404,{error:"organization_not_found"});}
          await client.query(`insert into organization_quota_overrides(organization_id,limits,updated_by)
            values($1,$2::jsonb,$3) on conflict(organization_id)
            do update set limits=excluded.limits,updated_by=excluded.updated_by,updated_at=now()`,
            [payload.organizationId,JSON.stringify(limits),principal.userId]);
          await client.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'organization.quota_override',$2)",
            [principal.userId,"organization:"+payload.organizationId]);
          await client.query("commit");
        }catch(error){await client.query("rollback");throw error}finally{client.release()}
        return void json(res,200,{ok:true});
      }
      if (req.method === "GET" && url.pathname === "/api/console/organizations/members") {
        const organizationId=z.string().uuid().parse(url.searchParams.get("organizationId"));
        const organization=await db.query("select 1 from organizations where id=$1",[organizationId]);
        if(!organization.rowCount)return void json(res,404,{error:"organization_not_found"});
        const members=await db.query(
          `select m.user_id,u.email,m.role,m.created_at,(u.disabled_at is not null) as disabled
             from organization_members m join users u on u.id=m.user_id
            where m.organization_id=$1 order by m.created_at asc limit 250`,
          [organizationId],
        );
        return void json(res,200,{items:members.rows});
      }
      if (req.method === "POST" && url.pathname === "/api/console/organizations/members/role") {
        const payload=z.object({
          organizationId:z.string().uuid(),userId:z.string().uuid(),
          role:z.enum(["viewer","operator","admin"]),
          currentPassword:z.string().min(12).max(256),
        }).parse(await readJson(req));
        if(payload.userId===principal.userId)return void json(res,403,{error:"cannot_modify_self"});
        const operator=await db.query<{password_hash:string}>(
          "select password_hash from users where id=$1 and disabled_at is null",[principal.userId]);
        if(!operator.rows[0]||!(await verifyPassword(payload.currentPassword,operator.rows[0].password_hash)))
          return void json(res,403,{error:"reauthentication_failed"});
        const client=await db.connect();
        try{
          await client.query("begin");
          const organization=await client.query("select id from organizations where id=$1 for update",[payload.organizationId]);
          if(!organization.rowCount){await client.query("rollback");return void json(res,404,{error:"organization_not_found"});}
          const member=await client.query<{role:Role}>(
            "select role from organization_members where organization_id=$1 and user_id=$2 for update",
            [payload.organizationId,payload.userId]);
          if(!member.rows[0]){await client.query("rollback");return void json(res,404,{error:"membership_not_found"});}
          if(member.rows[0].role==="owner"){await client.query("rollback");return void json(res,403,{error:"owner_role_protected"});}
          const platform=await client.query(
            "select 1 from platform_administrators where user_id=$1 and revoked_at is null",[payload.userId]);
          if(platform.rowCount){await client.query("rollback");return void json(res,403,{error:"platform_admin_protected"});}
          await client.query(
            "update organization_members set role=$3 where organization_id=$1 and user_id=$2",
            [payload.organizationId,payload.userId,payload.role],
          );
          await client.query(
            "insert into platform_admin_audit(actor_user_id,action,detail) values($1,'membership.role_change',$2)",
            [principal.userId,"organization:"+payload.organizationId+" user:"+payload.userId+" role:"+payload.role],
          );
          await client.query("commit");
        }catch(error){await client.query("rollback");throw error}finally{client.release()}
        return void json(res,200,{ok:true});
      }
      // Owner recovery for a workspace whose owners lost access. Adds the
      // owner role to an existing, verified, enabled member; never demotes
      // current owners, never targets the acting administrator or another
      // platform administrator (support must not grant itself device access).
      if (req.method === "POST" && url.pathname === "/api/console/organizations/owner-recovery") {
        const payload=z.object({
          organizationId:z.string().uuid(),userId:z.string().uuid(),
          reason:z.string().trim().min(10).max(500),
          currentPassword:z.string().min(12).max(256),
        }).strict().parse(await readJson(req));
        if(payload.userId===principal.userId)return void json(res,403,{error:"cannot_modify_self"});
        const operator=await db.query<{password_hash:string}>(
          "select password_hash from users where id=$1 and disabled_at is null",[principal.userId]);
        if(!operator.rows[0]||!(await verifyPassword(payload.currentPassword,operator.rows[0].password_hash)))
          return void json(res,403,{error:"reauthentication_failed"});
        const client=await db.connect();
        let previousRole: Role | null = null;
        try{
          await client.query("begin");
          const organization=await client.query("select id from organizations where id=$1 for update",[payload.organizationId]);
          if(!organization.rowCount){await client.query("rollback");return void json(res,404,{error:"organization_not_found"});}
          const member=await client.query<{role:Role;verified:boolean;disabled:boolean}>(
            `select m.role,u.email_verified_at is not null as verified,u.disabled_at is not null as disabled
               from organization_members m join users u on u.id=m.user_id
              where m.organization_id=$1 and m.user_id=$2 for update of m`,
            [payload.organizationId,payload.userId]);
          const target=member.rows[0];
          if(!target){await client.query("rollback");return void json(res,404,{error:"membership_not_found"});}
          if(target.role==="owner"){await client.query("rollback");return void json(res,409,{error:"already_owner"});}
          if(!target.verified||target.disabled){await client.query("rollback");return void json(res,409,{error:"target_account_not_eligible"});}
          const platform=await client.query(
            "select 1 from platform_administrators where user_id=$1 and revoked_at is null",[payload.userId]);
          if(platform.rowCount){await client.query("rollback");return void json(res,403,{error:"platform_admin_protected"});}
          previousRole=target.role;
          await client.query(
            "update organization_members set role='owner' where organization_id=$1 and user_id=$2",
            [payload.organizationId,payload.userId]);
          await client.query(
            "insert into platform_admin_audit(actor_user_id,action,detail) values($1,'organization.owner_recovery',$2)",
            [principal.userId,JSON.stringify({organizationId:payload.organizationId,userId:payload.userId,from:previousRole,reason:payload.reason})]);
          await client.query("commit");
        }catch(error){await client.query("rollback");throw error}finally{client.release()}
        return void json(res,200,{ok:true,organizationId:payload.organizationId,userId:payload.userId,from:previousRole,to:"owner"});
      }
      if (req.method === "GET" && url.pathname === "/api/console/organizations") {
        const search=(url.searchParams.get("q")||"").trim().slice(0,160);
        const limit=Math.min(100,Math.max(1,Number(url.searchParams.get("limit")||25)||25));
        const offset=Math.min(100000,Math.max(0,Number(url.searchParams.get("offset")||0)||0));
        const [records,total]=await Promise.all([
          db.query(
            `select o.id,o.name,o.created_at,count(distinct m.user_id)::int as members,
                count(distinct d.id)::int as devices,coalesce(q.limits,'{}'::jsonb) as quota_overrides
             from organizations o
             left join organization_quota_overrides q on q.organization_id=o.id
             left join organization_members m on m.organization_id=o.id
             left join devices d on d.organization_id=o.id and d.revoked_at is null
             where ($1::text='' or o.name ilike '%'||$1||'%')
             group by o.id,q.limits order by o.created_at desc,o.id desc limit $2 offset $3`,
            [search,limit,offset],
          ),
          db.query<{total:number}>(
            "select count(*)::int as total from organizations where ($1::text='' or name ilike '%'||$1||'%')",[search]),
        ]);
        return void json(res,200,{items:records.rows,total:total.rows[0]?.total??0,limit,offset});
      }
      if (req.method === "GET" && url.pathname === "/api/console/devices") {
        const search=(url.searchParams.get("q")||"").trim().slice(0,160);
        const status=z.enum(["all","active","revoked"]).parse(url.searchParams.get("status")||"all");
        const limit=z.coerce.number().int().min(1).max(100).parse(url.searchParams.get("limit")||"25");
        const offset=z.coerce.number().int().min(0).max(100000).parse(url.searchParams.get("offset")||"0");
        const filters=`from devices d join organizations o on o.id=d.organization_id
          where ($1::text='' or d.name ilike '%'||$1||'%' or d.platform ilike '%'||$1||'%' or o.name ilike '%'||$1||'%')
            and ($2::text='all' or ($2='active' and d.revoked_at is null) or ($2='revoked' and d.revoked_at is not null))`;
        const [records,total]=await Promise.all([
          db.query(`select d.id,d.name,d.platform,d.agent_version,d.last_seen_at,
                   d.revoked_at,o.name as organization_name ${filters}
                   order by d.created_at desc,d.id desc limit $3 offset $4`,[search,status,limit,offset]),
          db.query<{total:number}>(`select count(*)::int as total ${filters}`,[search,status]),
        ]);
        return void json(res,200,{items:records.rows,total:total.rows[0]?.total??0,limit,offset});
      }
      if (req.method === "GET" && url.pathname === "/api/console/audit") {
        const q=(url.searchParams.get("q")||"").trim().slice(0,160);
        const source=z.enum(["all","tenant","platform"]).parse(url.searchParams.get("source")||"all");
        const risk=z.enum(["all","low","medium","high","critical"]).parse(url.searchParams.get("risk")||"all");
        const limit=z.coerce.number().int().min(1).max(100).parse(url.searchParams.get("limit")||"25");
        const offset=z.coerce.number().int().min(0).max(100000).parse(url.searchParams.get("offset")||"0");
        // Unite tenant and platform audit entries without exposing their private detail fields.
        const union=`select 'tenant:'||a.id::text as item_id,a.tool,a.outcome,a.risk,a.created_at,
                       coalesce(o.name,'Deleted organization') as organization_name,'tenant'::text as source
                     from audit_logs a left join organizations o on o.id=a.organization_id
                     union all
                     select 'platform:'||p.id::text as item_id,p.action as tool,'success'::text as outcome,
                       'high'::text as risk,p.created_at,
                       'WECOMMANDER Platform'::text as organization_name,'platform'::text as source
                     from platform_admin_audit p`;
        const filtered=`from (${union}) combined
          where ($1::text='' or tool ilike '%'||$1||'%' or organization_name ilike '%'||$1||'%')
            and ($2::text='all' or source=$2)
            and ($3::text='all' or risk=$3)`;
        const [page,total]=await Promise.all([
          db.query(`select item_id,tool,outcome,risk,created_at,organization_name,source ${filtered}
                    order by created_at desc,item_id desc limit $4 offset $5`,
                   [q,source,risk,limit,offset]),
          db.query<{total:number}>(`select count(*)::int as total ${filtered}`,[q,source,risk]),
        ]);
        return void json(res,200,{items:page.rows,total:total.rows[0]?.total??0,limit,offset});
      }
      if (req.method === "POST" && url.pathname === "/api/console/plans/limits") {
        const payload=z.object({
          key:z.string().min(1).max(100),
          maxDevices:z.number().int().min(0).nullable(),
          maxMembers:z.number().int().min(0).nullable(),
          maxApiTokens:z.number().int().min(0).nullable(),
          // Monthly MCP tool calls; null = unlimited, omitted = unchanged.
          monthlyToolCalls:z.number().int().min(0).max(100_000_000).nullable().optional(),
          currentPassword:z.string().min(12).max(256),
        }).parse(await readJson(req));
        const passwordRow=await db.query<{password_hash:string}>("select password_hash from users where id=$1 and disabled_at is null",[principal.userId]);
        if(!passwordRow.rows[0]||!(await verifyPassword(payload.currentPassword,passwordRow.rows[0].password_hash)))
          return void json(res,403,{error:"reauthentication_failed"});
        const client=await db.connect();
        try {
          await client.query("begin");
          const plan=await client.query("select key from billing_plans where key=$1 for update",[payload.key]);
          if(!plan.rowCount){await client.query("rollback");return void json(res,404,{error:"plan_not_found"});}
          await client.query(`update billing_plans set max_devices=$2,max_members=$3,max_api_tokens=$4,updated_at=now() where key=$1`,
             [payload.key,payload.maxDevices,payload.maxMembers,payload.maxApiTokens]);
          if(payload.monthlyToolCalls!==undefined)
            await client.query("update billing_plans set metadata=metadata||jsonb_build_object('monthlyToolCalls',$2::int) where key=$1",
               [payload.key,payload.monthlyToolCalls]);
          await client.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'billing.plan_limits',$2)",
             [principal.userId,"plan:"+payload.key]);
          await client.query("commit");
        }catch(error){await client.query("rollback");throw error}finally{client.release()}
        return void json(res,200,{ok:true});
      }
      if (req.method === "GET" && url.pathname === "/api/console/billing/requests") {
        const items=await db.query(
          `select r.id,r.type,r.message,r.status,r.resolution_note,r.created_at,r.reviewed_at,
              o.name as organization,u.email as requested_by_email
           from billing_support_requests r
           join organizations o on o.id=r.organization_id
           join users u on u.id=r.requested_by
           order by case when r.status='pending' then 0 when r.status='in_review' then 1 else 2 end,
                    r.created_at desc limit 200`);
        return void json(res,200,{items:items.rows});
      }
      if (req.method === "POST" && url.pathname === "/api/console/billing/requests/review") {
        const body=z.object({
          id:z.string().uuid(),status:z.enum(["in_review","closed"]),
          note:z.string().trim().min(10).max(2000),
          currentPassword:z.string().min(12).max(256),
        }).parse(await readJson(req));
        const operator=await db.query<{password_hash:string}>(
          "select password_hash from users where id=$1 and disabled_at is null",[principal.userId]);
        if(!operator.rows[0]||!(await verifyPassword(body.currentPassword,operator.rows[0].password_hash)))
          return void json(res,403,{error:"reauthentication_failed"});
        const client=await db.connect();
        try{
          await client.query("begin");
          const request=await client.query<{status:string,type:string}>(
            "select status,type from billing_support_requests where id=$1 for update",[body.id]);
          if(!request.rows[0]){await client.query("rollback");return void json(res,404,{error:"request_not_found"});}
          if(request.rows[0].status==="closed"){await client.query("rollback");return void json(res,409,{error:"request_already_closed"});}
          await client.query(
            `update billing_support_requests set status=$2,resolution_note=$3,reviewed_by=$4,
                  reviewed_at=now(),updated_at=now() where id=$1`,
            [body.id,body.status,body.note,principal.userId]);
          await client.query(
            "insert into platform_admin_audit(actor_user_id,action,detail) values($1,'billing.support_request_review',$2)",
            [principal.userId,"request:"+body.id+" status:"+body.status],
          );
          await client.query("commit");
        }catch(error){await client.query("rollback");throw error}finally{client.release()}
        return void json(res,200,{ok:true,providerActionPerformed:false});
      }
      if (req.method === "GET" && url.pathname === "/api/console/billing") {
        const plans=await db.query(`select key,name,max_devices,max_members,max_api_tokens,active,
            (metadata ? 'monthlyToolCalls') as has_tool_call_limit,(metadata->>'monthlyToolCalls')::int as monthly_tool_calls
           from billing_plans order by name`);
        const subscriptions=await db.query(
          `select o.name as organization,s.plan_key,s.status,s.provider,s.current_period_end,s.cancel_at_period_end
           from organization_subscriptions s join organizations o on o.id=s.organization_id
           order by o.name limit 100`);
        return void json(res,200,{plans:plans.rows,subscriptions:subscriptions.rows});
      }
      if (req.method === "GET" && url.pathname.startsWith("/api/console/media/")) {
        const id=z.string().uuid().parse(url.pathname.slice("/api/console/media/".length));
        const asset=await db.query<{content_type:string;content:Buffer}>(
          "select content_type,content from site_media_assets where id=$1",[id]);
        if(!asset.rows[0])return void json(res,404,{error:"not_found"});
        res.writeHead(200,{...securityHeaders(),"content-type":asset.rows[0].content_type,
          "content-length":asset.rows[0].content.length,
          "cache-control":"private,no-store","x-content-type-options":"nosniff"});
        res.end(asset.rows[0].content);return;
      }
      if (req.method === "GET" && url.pathname === "/api/console/media") {
        const rows=await db.query(
          "select id,alt_text,content_type,octet_length(content)::int as bytes,created_at from site_media_assets order by created_at desc limit 100",
        );
        return void json(res,200,{items:rows.rows});
      }
      if (req.method === "POST" && url.pathname === "/api/console/media/upload") {
        const payload=z.object({
          alt:z.string().trim().min(1).max(180),
          mime:z.enum(["image/png","image/webp"]),
          base64:z.string().min(32).max(750000).regex(/^[A-Za-z0-9+/]+={0,2}$/),
          currentPassword:z.string().min(12).max(256),
        }).parse(await readJson(req));
        const operator=await db.query<{password_hash:string}>(
          "select password_hash from users where id=$1 and disabled_at is null",[principal.userId]);
        if(!operator.rows[0]||!(await verifyPassword(payload.currentPassword,operator.rows[0].password_hash)))
          return void json(res,403,{error:"reauthentication_failed"});
        const bytes=Buffer.from(payload.base64,"base64");
        if(bytes.length>500000)return void json(res,413,{error:"asset_too_large"});
        const png=bytes.length>24&&bytes.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex"));
        const webp=bytes.length>16&&bytes.toString("ascii",0,4)==="RIFF"&&bytes.toString("ascii",8,12)==="WEBP";
        if(!(payload.mime==="image/png"?png:webp))return void json(res,400,{error:"invalid_image_header"});
        const client=await db.connect();
        try{
          await client.query("begin");
          const created=await client.query<{id:string}>(
            "insert into site_media_assets(alt_text,content_type,content,uploaded_by) values($1,$2,$3,$4) returning id",
            [payload.alt,payload.mime,bytes,principal.userId]);
          await client.query(
            "insert into platform_admin_audit(actor_user_id,action,detail) values($1,'cms.media_upload',$2)",
            [principal.userId,"media:"+created.rows[0]!.id]);
          await client.query("commit");
          return void json(res,201,{id:created.rows[0]!.id});
        }catch(error){await client.query("rollback");throw error}finally{client.release()}
      }
      if (req.method === "POST" && url.pathname === "/api/console/brand/upload") {
        const payload=z.object({
          kind:z.enum(["logo_light","logo_dark","favicon"]),
          mime:z.enum(["image/png","image/webp"]),
          base64:z.string().min(32).max(750000).regex(/^[A-Za-z0-9+/]+={0,2}$/),
          currentPassword:z.string().min(12).max(256),
        }).parse(await readJson(req));
        const verify=await db.query<{password_hash:string}>("select password_hash from users where id=$1 and disabled_at is null",[principal.userId]);
        if(!verify.rows[0]||!(await verifyPassword(payload.currentPassword,verify.rows[0].password_hash)))
          return void json(res,403,{error:"reauthentication_failed"});
        const bytes=Buffer.from(payload.base64,"base64");
        if(bytes.length>500000)return void json(res,413,{error:"asset_too_large"});
        const png=bytes.length>24&&bytes.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex"));
        const webp=bytes.length>16&&bytes.toString("ascii",0,4)==="RIFF"&&bytes.toString("ascii",8,12)==="WEBP";
        if(!(payload.mime==="image/png"?png:webp))return void json(res,400,{error:"invalid_image_header"});
        const client=await db.connect();
        try{
          await client.query("begin");
          await client.query(`insert into platform_brand_assets(kind,content_type,content,uploaded_by)
            values($1,$2,$3,$4) on conflict(kind)
            do update set content_type=excluded.content_type,content=excluded.content,uploaded_by=excluded.uploaded_by,updated_at=now()`,
            [payload.kind,payload.mime,bytes,principal.userId]);
          await client.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'brand.update',$2)",[principal.userId,payload.kind]);
          await client.query("commit");
        }catch(error){await client.query("rollback");throw error}finally{client.release()}
        return void json(res,200,{ok:true});
      }
      if (req.method === "GET" && url.pathname === "/api/console/incidents") {
        return void json(res,200,{items:await activePlatformIncidents()});
      }
      if (req.method === "POST" && url.pathname === "/api/console/incidents/acknowledge") {
        const payload=z.object({
          fingerprint:z.string().min(3).max(240),
          currentPassword:z.string().min(12).max(256),
        }).parse(await readJson(req));
        const operator=await db.query<{password_hash:string}>(
          "select password_hash from users where id=$1 and disabled_at is null",[principal.userId]);
        if(!operator.rows[0]||!(await verifyPassword(payload.currentPassword,operator.rows[0].password_hash)))
          return void json(res,403,{error:"reauthentication_failed"});
        const active=await activePlatformIncidents();
        if(!active.some(entry=>entry.fingerprint===payload.fingerprint))
          return void json(res,409,{error:"incident_not_active"});
        const client=await db.connect();
        try{
          await client.query("begin");
          await client.query(`insert into platform_incident_acknowledgements(fingerprint,acknowledged_by)
             values($1,$2) on conflict(fingerprint)
             do update set acknowledged_by=excluded.acknowledged_by,acknowledged_at=now()`,
            [payload.fingerprint,principal.userId]);
          await client.query(
            "insert into platform_admin_audit(actor_user_id,action,detail) values($1,'incident.acknowledge',$2)",
            [principal.userId,payload.fingerprint],
          );
          await client.query("commit");
        }catch(error){await client.query("rollback");throw error}finally{client.release()}
        return void json(res,200,{ok:true,conditionResolved:false});
      }
      if (req.method === "GET" && url.pathname === "/api/console/system") {
        const counts=await db.query(
          `select count(*) filter (where sent_at is null and failed_at is null)::int as pending,
             count(*) filter (where sent_at is not null)::int as delivered,
             count(*) filter (where failed_at is not null)::int as failed from mail_outbox`);
        const operations=await db.query(
          `select
            (select count(*)::int from relay_nodes) as relay_nodes,
            (select count(*)::int from relay_nodes where enabled and not drain and last_seen_at>now()-interval '2 minutes') as healthy_relays,
            (select count(*)::int from browser_sessions where revoked_at is null and expires_at>now()) as active_sessions,
            (select count(*)::int from approval_requests where status='pending') as pending_approvals`);
        const signup=await publicSignupSetting();
        return void json(res,200,{
          mailConfigured:mailConfigured(),
          signupEnabled:deploymentMode==="saas"&&signup.enabled&&mailConfigured(),
          signupSetting:signup,
          deploymentMode,mailQueue:counts.rows[0],
          database:"connected",operations:operations.rows[0],checkedAt:new Date().toISOString(),
        });
      }
      if (req.method === "POST" && url.pathname === "/api/console/settings/public-signup") {
        const payload=z.object({enabled:z.boolean(),currentPassword:z.string().min(12).max(256)}).parse(await readJson(req));
        const passwordRow=await db.query<{password_hash:string}>("select password_hash from users where id=$1 and disabled_at is null",[principal.userId]);
        if(!passwordRow.rows[0]||!(await verifyPassword(payload.currentPassword,passwordRow.rows[0].password_hash)))
          return void json(res,403,{error:"reauthentication_failed"});
        await db.query(
          `insert into platform_settings(key,value,updated_by,updated_at) values('public_signup',to_jsonb($1::boolean),$2,now())
           on conflict (key) do update set value=excluded.value,updated_by=excluded.updated_by,updated_at=now()`,
          [payload.enabled,principal.userId]);
        await db.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'platform.public_signup',$2)",
          [principal.userId,payload.enabled?"enabled":"disabled"]);
        return void json(res,200,{ok:true,signupSetting:await publicSignupSetting(),mailConfigured:mailConfigured()});
      }
      if (req.method === "GET" && url.pathname === "/api/console/settings/min-version") {
        const min = await readMinVersion((text, values) => db.query(text, values));
        const stats = await db.query<{ platform: string | null; agent_version: string | null; app_store: boolean | null; online: boolean }>(
          `select platform,agent_version,app_store,(last_seen_at > now() - interval '15 minutes') as online
             from devices where revoked_at is null`);
        const below = stats.rows.filter((row) => updateRequired(row, min));
        return void json(res, 200, {
          ...min,
          latest: { build: releaseBuild(peekReleaseTag()), macBuild: peekMacosBuild() },
          devicesBelow: below.length,
          devicesBelowOnline: below.filter((row) => row.online).length,
          storeCopies: stats.rows.filter((row) => row.app_store).length,
        });
      }
      if (req.method === "POST" && url.pathname === "/api/console/settings/min-version") {
        const build = z.number().int().min(1).max(10_000_000).nullable();
        const payload = z.object({ build, macBuild: build, currentPassword: z.string().min(12).max(256) }).parse(await readJson(req));
        const passwordRow = await db.query<{ password_hash: string }>("select password_hash from users where id=$1 and disabled_at is null", [principal.userId]);
        if (!passwordRow.rows[0] || !(await verifyPassword(payload.currentPassword, passwordRow.rows[0].password_hash)))
          return void json(res, 403, { error: "reauthentication_failed" });
        const latest = { build: releaseBuild(peekReleaseTag()), macBuild: peekMacosBuild() };
        if (payload.build !== null && latest.build !== null && payload.build > latest.build)
          return void json(res, 422, { error: "above_latest", latest });
        if (payload.macBuild !== null && latest.macBuild !== null && payload.macBuild > latest.macBuild)
          return void json(res, 422, { error: "above_latest", latest });
        const value = { build: payload.build, macBuild: payload.macBuild };
        await db.query(
          `insert into platform_settings(key,value,updated_by,updated_at) values($1,$2::jsonb,$3,now())
           on conflict (key) do update set value=excluded.value,updated_by=excluded.updated_by,updated_at=now()`,
          [MIN_VERSION_KEY, JSON.stringify(value), principal.userId]);
        await db.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'platform.min_version',$2)",
          [principal.userId, JSON.stringify(value)]);
        // Saving starts the round at once instead of within five minutes.
        enforceMinimumNow();
        return void json(res, 200, { ok: true, ...value });
      }
      // ---- marketing: in-app messages and surveys ----
      if (req.method === "GET" && url.pathname === "/api/console/marketing/campaigns") {
        return void json(res,200,{items:await listCampaigns()});
      }
      if (req.method === "GET" && url.pathname === "/api/console/marketing/results") {
        const id=z.string().uuid().parse(url.searchParams.get("id"));
        const results=await campaignResults(id);
        return results?void json(res,200,results):void json(res,404,{error:"not_found"});
      }
      if (req.method === "POST" && url.pathname === "/api/console/marketing/campaigns") {
        const body=campaignSchema.parse(await readJson(req));
        const id=await saveCampaign(body,principal.userId);
        if(!id) return void json(res,404,{error:"not_found"});
        await db.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'marketing.save',$2)",[principal.userId,id+":"+body.kind]);
        return void json(res,body.id?200:201,{id});
      }
      if (req.method === "POST" && url.pathname === "/api/console/marketing/status") {
        const body=z.object({id:z.string().uuid(),status:z.enum(["draft","active","ended"])}).parse(await readJson(req));
        const r=await db.query("update marketing_campaigns set status=$2,updated_at=now() where id=$1",[body.id,body.status]);
        if(!r.rowCount) return void json(res,404,{error:"not_found"});
        await db.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'marketing.status',$2)",[principal.userId,body.id+":"+body.status]);
        return void json(res,200,{ok:true});
      }
      if (req.method === "POST" && url.pathname === "/api/console/marketing/delete") {
        const body=z.object({id:z.string().uuid()}).parse(await readJson(req));
        await db.query("delete from marketing_campaigns where id=$1",[body.id]);
        await db.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'marketing.delete',$2)",[principal.userId,body.id]);
        return void json(res,200,{ok:true});
      }
      // ---- marketing: email campaigns (opted-in people only) ----
      if (req.method === "GET" && url.pathname === "/api/console/marketing/emails") {
        return void json(res,200,{...await listEmails(),mailConfigured:mailConfigured()});
      }
      if (req.method === "GET" && url.pathname === "/api/console/marketing/emails/audience") {
        // A read: the editor asks while the administrator types (not a console change).
        const days=(name:string)=>{const v=url.searchParams.get(name);return v===null||v===""?null:Number(v)};
        const audience=emailAudienceSchema.parse({
          plans:(url.searchParams.get("plans")??"").split(",").map(x=>x.trim()).filter(Boolean),
          minDays:days("minDays"),maxDays:days("maxDays"),
        });
        return void json(res,200,{count:await audienceSize(audience)});
      }
      if (req.method === "POST" && url.pathname === "/api/console/marketing/emails") {
        const body=emailSchema.parse(await readJson(req));
        const id=await saveEmail(body,principal.userId);
        if(!id) return void json(res,404,{error:"not_found"});
        await db.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'marketing.email.save',$2)",[principal.userId,id]);
        return void json(res,body.id?200:201,{id});
      }
      if (req.method === "POST" && url.pathname === "/api/console/marketing/emails/test") {
        const body=z.object({id:z.string().uuid()}).parse(await readJson(req));
        if(!mailConfigured()) return void json(res,503,{error:"mail_not_configured"});
        if(!principal.email) return void json(res,400,{error:"email_required"});
        if(!(await sendTestEmail(body.id,principal.userId,principal.email,publicBaseUrl))) return void json(res,404,{error:"not_found"});
        await db.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'marketing.email.test',$2)",[principal.userId,body.id]);
        return void json(res,200,{ok:true,to:principal.email});
      }
      if (req.method === "POST" && url.pathname === "/api/console/marketing/emails/send") {
        const body=z.object({id:z.string().uuid(),currentPassword:z.string().min(12).max(256)}).parse(await readJson(req));
        if(!mailConfigured()) return void json(res,503,{error:"mail_not_configured"});
        const passwordRow=await db.query<{password_hash:string}>("select password_hash from users where id=$1 and disabled_at is null",[principal.userId]);
        if(!passwordRow.rows[0]||!(await verifyPassword(body.currentPassword,passwordRow.rows[0].password_hash)))
          return void json(res,403,{error:"reauthentication_failed"});
        const result=await sendEmail(body.id,publicBaseUrl);
        if(!result) return void json(res,404,{error:"not_found"});
        await db.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'marketing.email.send',$2)",[principal.userId,body.id+":"+result.queued]);
        return void json(res,200,result);
      }
      if (req.method === "POST" && url.pathname === "/api/console/marketing/emails/delete") {
        const body=z.object({id:z.string().uuid()}).parse(await readJson(req));
        const r=await db.query("delete from marketing_emails where id=$1 and status='draft'",[body.id]);
        if(!r.rowCount) return void json(res,409,{error:"only_drafts_can_be_deleted"});
        await db.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'marketing.email.delete',$2)",[principal.userId,body.id]);
        return void json(res,200,{ok:true});
      }
      if (req.method === "GET" && url.pathname === "/api/console/legal") {
        const page=z.enum(["privacy","terms","refund"]).parse(url.searchParams.get("page"));
        const locale=url.searchParams.get("locale")==="tr"?"tr":"en";
        const result=await db.query(
          "select id,page,locale,title,body,state,created_at from legal_page_revisions where page=$1 and locale=$2 order by id desc limit 30",
          [page,locale],
        );
        return void json(res,200,{items:result.rows});
      }
      if (req.method === "POST" && url.pathname === "/api/console/legal") {
        const body=z.object({
          page:z.enum(["privacy","terms","refund"]),locale:z.enum(["en","tr"]),
          title:z.string().trim().min(1).max(160),body:z.string().trim().min(20).max(30000),
        }).parse(await readJson(req));
        const result=await db.query(
          "insert into legal_page_revisions(page,locale,title,body,created_by) values($1,$2,$3,$4,$5) returning id",
          [body.page,body.locale,body.title,body.body,principal.userId],
        );
        await db.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'legal.draft',$2)",
          [principal.userId,body.page+":"+body.locale+":"+result.rows[0].id]);
        return void json(res,201,{id:result.rows[0].id});
      }
      if (req.method === "POST" && url.pathname === "/api/console/legal/publish") {
        const payload=z.object({
          id:z.union([z.number().int().positive().safe(),z.string().regex(/^[1-9][0-9]*$/).max(20)]),
          currentPassword:z.string().min(12).max(256),
        }).parse(await readJson(req));
        const publisher=await db.query<{password_hash:string}>(
          "select password_hash from users where id=$1 and disabled_at is null",[principal.userId]);
        if(!publisher.rows[0]||!(await verifyPassword(payload.currentPassword,publisher.rows[0].password_hash)))
          return void json(res,403,{error:"reauthentication_failed"});
        const client=await db.connect();
        try{
          await client.query("begin");
          await client.query("select pg_advisory_xact_lock(hashtext('wecommander:legal:publish'))");
          const selected=await client.query<{page:string;locale:string}>(
            "select page,locale from legal_page_revisions where id=$1 for update",[payload.id]);
          if(!selected.rows[0]){await client.query("rollback");return void json(res,404,{error:"revision_not_found"});}
          await client.query(
            "update legal_page_revisions set state='draft' where page=$1 and locale=$2 and state='published'",
            [selected.rows[0].page,selected.rows[0].locale]);
          await client.query("update legal_page_revisions set state='published' where id=$1",[payload.id]);
          await client.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'legal.publish',$2)",
            [principal.userId,selected.rows[0].page+":"+selected.rows[0].locale+":"+payload.id]);
          await client.query("commit");
        }catch(error){await client.query("rollback");throw error}finally{client.release()}
        return void json(res,200,{ok:true});
      }
      if (req.method === "GET" && url.pathname === "/api/console/site-content") {
        const locale = url.searchParams.get("locale")==="tr"?"tr":"en";
        const revisions=await db.query(
          "select id,locale,hero_title,hero_subtitle,overrides,seo_title,seo_description,state,created_at from site_content_revisions where locale=$1 order by created_at desc,id desc limit 30",[locale]);
        return void json(res,200,{items:revisions.rows});
      }
      if (req.method === "POST" && url.pathname === "/api/console/site-content") {
        const payload=z.object({
          locale:z.enum(["en","tr"]),heroTitle:z.string().trim().min(1).max(160),
          heroSubtitle:z.string().trim().min(1).max(500),
          overrides:z.record(z.string().max(300),z.string().max(800)).refine(data=>Object.keys(data).length<=150).default({}),
          seoTitle:z.string().trim().max(70).default(''),seoDescription:z.string().trim().max(170).default(''),
        }).parse(await readJson(req));
        // Only immutable uploaded media identifiers may be referenced from a CMS revision.
        const mediaReferences=Object.entries(payload.overrides)
          .filter(([key])=>key.startsWith("media:"));
        for(const [key,value] of mediaReferences){
          if(!/^media:feature:[0-5]$/.test(key)||!z.string().uuid().safeParse(value).success)
            return void json(res,400,{error:"invalid_media_reference"});
        }
        if(mediaReferences.length){
          const ids=Array.from(new Set(mediaReferences.map(([,value])=>value)));
          const available=await db.query<{n:number}>(
            "select count(*)::int as n from site_media_assets where id=any($1::uuid[])",[ids]);
          if(available.rows[0]?.n!==ids.length)return void json(res,400,{error:"media_not_found"});
        }
        const saved=await db.query(
          "insert into site_content_revisions(locale,hero_title,hero_subtitle,overrides,seo_title,seo_description,created_by) values($1,$2,$3,$4::jsonb,$5,$6,$7) returning id",
          [payload.locale,payload.heroTitle,payload.heroSubtitle,JSON.stringify(payload.overrides),payload.seoTitle,payload.seoDescription,principal.userId],
        );
        await db.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'cms.draft',$2)",
          [principal.userId,"revision:"+saved.rows[0].id]);
        return void json(res,201,{id:saved.rows[0].id});
      }
      if (req.method === "POST" && url.pathname === "/api/console/site-content/publish") {
        const payload=z.object({id:z.union([z.number().int().positive().safe(),z.string().regex(/^[1-9][0-9]*$/).max(20)]),currentPassword:z.string().min(12).max(256)}).parse(await readJson(req));
        const publisher=await db.query<{password_hash:string}>(
          "select password_hash from users where id=$1 and disabled_at is null",[principal.userId]);
        if(!publisher.rows[0]||!(await verifyPassword(payload.currentPassword,publisher.rows[0].password_hash)))
          return void json(res,403,{error:"reauthentication_failed"});
        const client=await db.connect();
        try {
          await client.query("begin");
          await client.query("select pg_advisory_xact_lock(hashtext('wecommander:cms:publish'))");
          const revision=await client.query<{locale:string}>("select locale from site_content_revisions where id=$1 for update",[payload.id]);
          if(!revision.rows[0]){await client.query("rollback");return void json(res,404,{error:"revision_not_found"});}
          await client.query("update site_content_revisions set state='draft' where locale=$1 and state='published'",[revision.rows[0].locale]);
          await client.query("update site_content_revisions set state='published' where id=$1",[payload.id]);
          await client.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'cms.publish',$2)",
            [principal.userId,"revision:"+payload.id]);
          await client.query("commit");
        } catch(error) {await client.query("rollback");throw error;} finally{client.release();}
        return void json(res,200,{ok:true});
      }
      return void json(res, 404, { error: "not_found" });
    }

    if (req.method === "GET" && url.pathname === "/api/auth/me") {
      return void json(res, 200, {
        organizationId: principal!.organizationId,
        actor: principal!.actor,
        role: principal!.role,
        global: principal!.global,
        authKind: principal!.authKind,
        userId: principal!.userId ?? null,
        email: principal!.email ?? null,
      });
    }

    if (url.pathname === "/api/account/marketing" && (req.method === "GET" || req.method === "POST")) {
      if (!principal!.userId) return void json(res, 400, { error: "user_required" });
      if (req.method === "POST") {
        const body = z.object({ optIn: z.boolean() }).parse(await readJson(req));
        if (await setMarketingConsent(principal!.userId, body.optIn)) {
          await auditControl(principal!, null, body.optIn ? "marketing.opt_in" : "marketing.opt_out", "low", "success");
        }
      }
      const row = await db.query<{ marketing_opt_in: boolean }>("select marketing_opt_in from users where id=$1", [principal!.userId]);
      return void json(res, 200, { optIn: row.rows[0]?.marketing_opt_in === true });
    }

    if (req.method === "POST" && url.pathname === "/api/auth/logout") {
      if (principal!.authKind === "session" && principal!.sessionId) {
        await db.query("update browser_sessions set revoked_at=coalesce(revoked_at,now()) where id=$1", [
          principal!.sessionId,
        ]);
        await auditControl(principal!, null, "auth.logout", "low", "success");
      }
      res.setHeader("Set-Cookie", clearAuthCookies(publicBaseUrl.startsWith("https://")));
      return void json(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/auth/change-password") {
      if (principal!.authKind !== "session" || !principal!.userId || !principal!.sessionId) {
        return void json(res, 400, { error: "browser_session_required" });
      }
      const body = z.object({
        currentPassword: z.string().min(12).max(256),
        newPassword: z.string().min(12).max(256),
      }).parse(await readJson(req));
      if (body.currentPassword === body.newPassword) {
        return void json(res, 400, { error: "new_password_must_differ" });
      }

      const current = await db.query<{ password_hash: string }>(
        "select password_hash from users where id=$1 and disabled_at is null",
        [principal!.userId],
      );
      if (!current.rows[0] || !(await verifyPassword(body.currentPassword, current.rows[0].password_hash))) {
        return void json(res, 401, { error: "invalid_credentials" });
      }
      const passwordHash = await hashPassword(body.newPassword);
      await db.query("update users set password_hash=$2 where id=$1", [principal!.userId, passwordHash]);
      // MSAG-22 F-6: changing the password disconnects the person's AI apps too.
      await db.query("update oauth_sessions set revoked_at=now() where user_id=$1 and revoked_at is null", [principal!.userId]);
      await db.query(
        "update browser_sessions set revoked_at=coalesce(revoked_at,now()) where user_id=$1 and id<>$2 and revoked_at is null",
        [principal!.userId, principal!.sessionId],
      );
      await db.query(
        "update auth_tokens set consumed_at=coalesce(consumed_at,now()) where user_id=$1 and purpose='password_reset' and consumed_at is null",
        [principal!.userId],
      );
      await auditControl(principal!, null, "auth.change_password", "high", "success");
      return void json(res, 200, { ok: true });
    }

    if (req.method === "GET" && url.pathname === "/api/auth/organizations") {
      if (principal!.authKind !== "session" || !principal!.userId) {
        return void json(res, 400, { error: "browser_session_required" });
      }
      const memberships = await db.query(
        `select o.id,o.name,o.relay_region,m.role,m.created_at
           from organization_members m
           join organizations o on o.id=m.organization_id
          where m.user_id=$1
          order by m.created_at asc`,
        [principal!.userId],
      );
      return void json(res, 200, { items: memberships.rows });
    }

    if (req.method === "POST" && url.pathname === "/api/auth/organizations") {
      if (principal!.authKind !== "session" || !principal!.userId || !principal!.sessionId) {
        return void json(res, 400, { error: "browser_session_required" });
      }
      const body = z.object({ name: z.string().trim().min(2).max(120) }).parse(await readJson(req));
      const client = await db.connect();
      try {
        await client.query("begin");
        const created = await client.query<{ id: string; name: string; created_at: string }>(
          "insert into organizations(name) values($1) returning id,name,created_at",
          [body.name],
        );
        await client.query(
          "insert into organization_members(organization_id,user_id,role) values($1,$2,'owner')",
          [created.rows[0]!.id, principal!.userId],
        );
        await client.query(
          "update browser_sessions set organization_id=$2 where id=$1",
          [principal!.sessionId, created.rows[0]!.id],
        );
        await client.query("commit");
        await db.query(
          "insert into audit_logs(organization_id,actor,device_id,tool,risk,outcome,detail) values($1,$2,null,'organization.create','high','success',$3)",
          [created.rows[0]!.id, principal!.actor, JSON.stringify({ name: body.name })],
        );
        return void json(res, 201, { item: { ...created.rows[0], role: "owner" } });
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    }

    if (req.method === "POST" && url.pathname === "/api/auth/switch-organization") {
      if (principal!.authKind !== "session" || !principal!.userId || !principal!.sessionId) {
        return void json(res, 400, { error: "browser_session_required" });
      }
      const body = z.object({ organizationId: z.string().uuid() }).parse(await readJson(req));
      const membership = await db.query<{ role: Role }>(
        "select role from organization_members where organization_id=$1 and user_id=$2",
        [body.organizationId, principal!.userId],
      );
      if (!membership.rows[0]) return void json(res, 403, { error: "membership_required" });
      await db.query("update browser_sessions set organization_id=$2 where id=$1", [
        principal!.sessionId,
        body.organizationId,
      ]);
      return void json(res, 200, {
        ok: true,
        organizationId: body.organizationId,
        role: membership.rows[0].role,
      });
    }

    if (req.method === "GET" && url.pathname === "/api/organization") {
      if (!requireRole(principal!, "viewer", res)) return;
      const result = await db.query(
        "select id,name,relay_region,created_at from organizations where id=$1",
        [principal!.organizationId],
      );
      if (!result.rows[0]) return void json(res, 404, { error: "organization_not_found" });
      return void json(res, 200, { item: result.rows[0] });
    }

    if (req.method === "PATCH" && url.pathname === "/api/organization") {
      if (!requireRole(principal!, "owner", res)) return;
      const body = z.object({ name: z.string().trim().min(2).max(120) }).parse(await readJson(req));
      const updated = await db.query(
        "update organizations set name=$2 where id=$1 returning id,name,created_at",
        [principal!.organizationId, body.name],
      );
      if (!updated.rows[0]) return void json(res, 404, { error: "organization_not_found" });
      await auditControl(
        principal!,
        null,
        "organization.rename",
        "high",
        "success",
        JSON.stringify({ name: body.name }),
      );
      return void json(res, 200, { item: updated.rows[0] });
    }

    if (req.method === "GET" && url.pathname === "/api/relay-regions") {
      if (!requireRole(principal!, "viewer", res)) return;
      if (!regionalRelayEnabled()) {
        return void json(res, 200, { enabled: false, items: [] });
      }
      const regions = await db.query<{ region: string; nodes: string }>(
        `select region,count(*)::text as nodes
           from relay_nodes
          where enabled
            and not drain
            and last_seen_at>now()-interval '45 seconds'
          group by region
          order by region asc`,
      );
      return void json(res, 200, {
        enabled: true,
        items: regions.rows.map((row) => ({
          region: row.region,
          nodes: Number(row.nodes),
        })),
      });
    }

    if (req.method === "PATCH" && url.pathname === "/api/organization/relay-region") {
      if (!requireRole(principal!, "owner", res)) return;
      const body = z.object({
        region: z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^[a-z0-9][a-z0-9._-]{0,79}$/)
          .nullable(),
      }).parse(await readJson(req));

      const region = body.region?.toLowerCase() ?? null;
      if (region !== null) {
        if (!regionalRelayEnabled()) {
          return void json(res, 409, { error: "regional_relay_disabled" });
        }
        const available = await db.query(
          `select 1
             from relay_nodes
            where region=$1
              and enabled
              and not drain
              and last_seen_at>now()-interval '45 seconds'
            limit 1`,
          [region],
        );
        if (!available.rowCount) {
          return void json(res, 409, { error: "relay_region_unavailable" });
        }
      }

      const updated = await db.query(
        `update organizations
            set relay_region=$2
          where id=$1
          returning id,name,relay_region,created_at`,
        [principal!.organizationId, region],
      );
      if (!updated.rows[0]) return void json(res, 404, { error: "organization_not_found" });

      await auditControl(
        principal!,
        null,
        "organization.relay_region",
        "high",
        "success",
        JSON.stringify({ relayRegion: region }),
      );
      return void json(res, 200, { item: updated.rows[0] });
    }

    if (req.method === "GET" && url.pathname === "/api/organizations") {
      if (!principal!.global) return void json(res, 403, { error: "global_control_required" });
      const result = await db.query("select id,name,created_at from organizations order by created_at asc");
      return void json(res, 200, { items: result.rows });
    }

    if (req.method === "POST" && url.pathname === "/api/organizations") {
      if (!principal!.global) return void json(res, 403, { error: "global_control_required" });
      const body = z.object({ name: z.string().trim().min(2).max(120) }).parse(await readJson(req));
      const created = await db.query(
        "insert into organizations(name) values($1) returning id,name,created_at",
        [body.name],
      );
      return void json(res, 201, { item: created.rows[0] });
    }

    // Connected AI apps: list, profile, disconnect (connections.ts; browser session only).
    if (url.pathname === "/api/connections" || url.pathname.startsWith("/api/connections/")) {
      const connections = await connectionsRoute(req.method || "GET", url, () => readJson(req), principal!);
      if (connections) return void json(res, connections.status, connections.body);
      return void json(res, 404, { error: "not_found" });
    }
    // Partner program: the signed-in person's own partner account (browser session only).
    if (url.pathname === "/api/partner" || url.pathname.startsWith("/api/partner/")) {
      if (principal!.authKind !== "session" || !principal!.userId || !principal!.email) {
        return void json(res, 403, { error: "browser_session_required" });
      }
      const partner = await partnerRoute(req.method || "GET", url, () => readJson(req),
        { userId: principal!.userId, email: principal!.email }, publicBaseUrl.replace(/\/$/, ""));
      if (partner) return void sendRoute(res, partner);
      return void json(res, 404, { error: "not_found" });
    }
    if (req.method === "POST" && url.pathname === "/api/billing/paddle/checkout") {
      if (!requireRole(principal!,"owner",res)) return;
      const limit=checkoutRateLimit.hit(principal!.organizationId,8,15*60_000);
      if(!limit.allowed){
        res.setHeader("Retry-After",String(limit.retryAfterSeconds));
        return void json(res,429,{error:"rate_limited"});
      }
      const body=z.object({planKey:z.string().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/)}).parse(await readJson(req));
      return void json(res,201,await createPaddleCheckout(principal!.organizationId,body.planKey));
    }
    if (req.method === "POST" && url.pathname === "/api/billing/paddle/portal") {
      if (!requireRole(principal!,"owner",res)) return;
      return void json(res,200,await createPaddlePortal(principal!.organizationId));
    }
    if (req.method === "GET" && url.pathname === "/api/billing/support-requests") {
      if (!requireRole(principal!,"owner",res)) return;
      const items=await db.query(
        `select id,type,message,status,resolution_note,created_at,reviewed_at
           from billing_support_requests where organization_id=$1
          order by created_at desc limit 50`,
        [principal!.organizationId],
      );
      return void json(res,200,{items:items.rows});
    }
    if (req.method === "POST" && url.pathname === "/api/billing/support-requests") {
      if(!requireRole(principal!,"owner",res))return;
      if(principal!.authKind!=="session"||!principal!.userId)
        return void json(res,403,{error:"browser_owner_session_required"});
      const rate=billingSupportRateLimit.hit(principal!.organizationId,5,60*60_000);
      if(!rate.allowed){
        res.setHeader("Retry-After",String(rate.retryAfterSeconds));
        return void json(res,429,{error:"rate_limited"});
      }
      const body=z.object({type:z.enum(["cancellation","refund"]),message:z.string().trim().min(5).max(2000)}).parse(await readJson(req));
      const subscription=await db.query(
        "select 1 from organization_subscriptions where organization_id=$1 and provider='paddle'",
        [principal!.organizationId],
      );
      if(!subscription.rowCount)return void json(res,409,{error:"paddle_subscription_required"});
      const saved=await db.query(
        `insert into billing_support_requests(organization_id,requested_by,type,message)
         values($1,$2,$3,$4) on conflict do nothing returning id,status,created_at`,
        [principal!.organizationId,principal!.userId,body.type,body.message],
      );
      if(!saved.rows[0])return void json(res,409,{error:"request_already_open"});
      return void json(res,201,{item:saved.rows[0]});
    }
    if (req.method === "GET" && url.pathname === "/api/billing") {
      if (!requireRole(principal!, "viewer", res)) return;
      return void json(res, 200, await billingSnapshot(principal!.organizationId));
    }

    if (req.method === "GET" && url.pathname === "/api/usage") {
      if (!requireRole(principal!, "viewer", res)) return;
      const organizationId = principal!.organizationId;
      const [snapshot, current, history, reset, daily, topTools] = await Promise.all([
        billingSnapshot(organizationId),
        db.query<{ month_calls: string; days_elapsed: string }>(
          `select
             count(*) filter (
               where created_at >= date_trunc('month',now())
                 and (tool not like '%.%' or tool like 'direct.%')
             )::text as month_calls,
             greatest(1,extract(day from now()))::text as days_elapsed
             from audit_logs
            where organization_id=$1`,
          [organizationId],
        ),
        db.query<{ month: string; calls: string }>(
          `with months as (
             select generate_series(
               date_trunc('month',now()) - interval '5 months',
               date_trunc('month',now()),
               interval '1 month'
             ) as month
           ),
           counts as (
             select date_trunc('month',created_at) as month,count(*)::bigint as calls
               from audit_logs
              where organization_id=$1
                and created_at >= date_trunc('month',now()) - interval '5 months'
                and (tool not like '%.%' or tool like 'direct.%')
              group by 1
           )
           select to_char(months.month,'YYYY-MM') as month,
                  coalesce(counts.calls,0)::text as calls
             from months
             left join counts using(month)
            order by months.month asc`,
          [organizationId],
        ),
        db.query<{ reset_at: string }>(
          "select (date_trunc('month',now()) + interval '1 month')::timestamptz::text as reset_at",
        ),
        db.query<{ day: string; calls: string }>(
          `with days as (
             select generate_series(
               date_trunc('day',now()) - interval '6 days',
               date_trunc('day',now()), interval '1 day'
             ) as day
           ),
           counts as (
             select date_trunc('day',created_at) as day,count(*)::bigint as calls
               from audit_logs
              where organization_id=$1
                and created_at >= date_trunc('day',now()) - interval '6 days'
                and (tool not like '%.%' or tool like 'direct.%')
              group by 1
           )
           select to_char(days.day,'YYYY-MM-DD') as day,
                  coalesce(counts.calls,0)::text as calls
             from days left join counts using(day)
            order by days.day asc`,
          [organizationId],
        ),
        db.query<{ tool: string; calls: string }>(
          `select tool,count(*)::text as calls
             from audit_logs
            where organization_id=$1
              and created_at >= date_trunc('month',now())
              and (tool not like '%.%' or tool like 'direct.%')
            group by tool order by count(*) desc, tool asc limit 25`,
          [organizationId],
        ),
      ]);

      const monthCalls = Number(current.rows[0]?.month_calls ?? 0);
      const daysElapsed = Math.max(1, Number(current.rows[0]?.days_elapsed ?? 1));
      const limit = monthlyToolCallLimit(snapshot);

      return void json(res, 200, {
        monthCalls,
        dailyAverage: Math.round(monthCalls / daysElapsed),
        limit,
        resetAt: reset.rows[0]?.reset_at ?? null,
        months: history.rows.map((row) => ({
          month: row.month,
          calls: Number(row.calls ?? 0),
        })),
        daily: daily.rows.map((row) => ({
          day: row.day,
          calls: Number(row.calls ?? 0),
        })),
        topTools: topTools.rows.map((row) => ({
          tool: row.tool,
          calls: Number(row.calls ?? 0),
        })),
      });
    }

    if (req.method === "GET" && url.pathname === "/api/admin/relays") {
      if (!principal!.global) return void json(res, 403, { error: "global_control_required" });
      const result = await db.query<{
        id: string;
        region: string;
        public_ws_url: string;
        internal_base_url: string;
        max_devices: number;
        enabled: boolean;
        drain: boolean;
        last_seen_at: string;
        assigned_count: string;
        connected_count: string;
      }>(
        `select r.id,
                r.region,
                r.public_ws_url,
                r.internal_base_url,
                r.max_devices,
                r.enabled,
                r.drain,
                r.last_seen_at,
                count(d.id) filter (
                  where d.assigned_relay_id=r.id and d.revoked_at is null
                )::text as assigned_count,
                count(d.id) filter (
                  where d.connected_relay_id=r.id
                    and d.revoked_at is null
                    and d.relay_last_seen_at>now()-interval '45 seconds'
                )::text as connected_count
           from relay_nodes r
           left join devices d
             on d.assigned_relay_id=r.id or d.connected_relay_id=r.id
          group by r.id
          order by r.region asc,r.id asc`,
      );
      return void json(res, 200, {
        enabled: regionalRelayEnabled(),
        items: result.rows.map((row) => ({
          ...row,
          healthy: row.enabled && new Date(row.last_seen_at).getTime() > Date.now() - 45_000,
          assigned_count: Number(row.assigned_count),
          connected_count: Number(row.connected_count),
        })),
      });
    }

    const relayAdminMatch = url.pathname.match(
      /^\/api\/admin\/relays\/([^/]+)$/,
    );
    if (req.method === "PATCH" && relayAdminMatch) {
      if (!principal!.global) return void json(res, 403, { error: "global_control_required" });
      const relayId = decodeURIComponent(relayAdminMatch[1]!);
      const body = z.object({
        enabled: z.boolean().optional(),
        drain: z.boolean().optional(),
        maxDevices: z.number().int().min(1).max(1_000_000).optional(),
      }).refine(
        (value) =>
          value.enabled !== undefined ||
          value.drain !== undefined ||
          value.maxDevices !== undefined,
        { message: "at_least_one_relay_setting_required" },
      ).parse(await readJson(req));

      const updated = await db.query(
        `update relay_nodes
            set enabled=coalesce($2,enabled),
                drain=coalesce($3,drain),
                max_devices=coalesce($4,max_devices),
                updated_at=now()
          where id=$1
          returning id,region,max_devices,enabled,drain,last_seen_at,updated_at`,
        [relayId, body.enabled ?? null, body.drain ?? null, body.maxDevices ?? null],
      );
      if (!updated.rows[0]) return void json(res, 404, { error: "relay_not_found" });

      await auditControl(
        principal!,
        null,
        "relay.update",
        "high",
        "success",
        JSON.stringify({
          relayId,
          enabled: body.enabled,
          drain: body.drain,
          maxDevices: body.maxDevices,
        }),
      );
      return void json(res, 200, { item: updated.rows[0] });
    }

    if (req.method === "GET" && url.pathname === "/api/admin/mail/outbox") {
      if (!principal!.global) return void json(res, 403, { error: "global_control_required" });
      const requestedLimit = Number(url.searchParams.get("limit") || 100);
      const limit = Number.isFinite(requestedLimit)
        ? Math.min(500, Math.max(1, Math.floor(requestedLimit)))
        : 100;
      const result = await db.query(
        `select id::text,attempts,next_attempt_at,sent_at,failed_at,last_error,created_at
           from mail_outbox
          order by created_at desc
          limit $1`,
        [limit],
      );
      const counts = await db.query<{
        pending: string;
        sent: string;
        failed: string;
      }>(
        `select
           count(*) filter (where sent_at is null and failed_at is null)::text as pending,
           count(*) filter (where sent_at is not null)::text as sent,
           count(*) filter (where failed_at is not null)::text as failed
         from mail_outbox`,
      );
      return void json(res, 200, {
        configured: mailConfigured(),
        counts: {
          pending: Number(counts.rows[0]?.pending || 0),
          sent: Number(counts.rows[0]?.sent || 0),
          failed: Number(counts.rows[0]?.failed || 0),
        },
        items: result.rows,
      });
    }

    const mailRetryMatch = url.pathname.match(
      /^\/api\/admin\/mail\/outbox\/(\d+)\/retry$/,
    );
    if (req.method === "POST" && mailRetryMatch) {
      if (!principal!.global) return void json(res, 403, { error: "global_control_required" });
      const updated = await db.query(
        `update mail_outbox
            set failed_at=null,
                attempts=0,
                next_attempt_at=now(),
                locked_at=null,
                locked_by=null,
                last_error=null
          where id=$1::bigint
            and sent_at is null
          returning id::text,attempts,next_attempt_at,failed_at`,
        [mailRetryMatch[1]],
      );
      if (!updated.rows[0]) return void json(res, 404, { error: "mail_outbox_item_not_found" });
      return void json(res, 200, { ok: true, item: updated.rows[0] });
    }

    if (req.method === "GET" && url.pathname === "/api/admin/billing/plans") {
      if (!principal!.global) return void json(res, 403, { error: "global_control_required" });
      const result = await db.query(
        `select key,name,max_devices,max_members,max_api_tokens,metadata,active,created_at,updated_at
           from billing_plans
          order by created_at asc,key asc`,
      );
      return void json(res, 200, { mode: deploymentMode, items: result.rows });
    }

    if (req.method === "POST" && url.pathname === "/api/admin/billing/plans") {
      if (!principal!.global) return void json(res, 403, { error: "global_control_required" });
      const body = z.object({
        key: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/),
        name: z.string().trim().min(2).max(120),
        maxDevices: z.number().int().min(0).max(1_000_000).nullable().default(null),
        maxMembers: z.number().int().min(0).max(1_000_000).nullable().default(null),
        maxApiTokens: z.number().int().min(0).max(1_000_000).nullable().default(null),
        metadata: z.record(z.string(), z.unknown()).default({}),
        active: z.boolean().default(true),
      }).parse(await readJson(req));
      const item = await upsertBillingPlan(body);
      await auditControl(
        principal!,
        null,
        "billing.plan.upsert",
        "high",
        "success",
        JSON.stringify({
          key: body.key,
          maxDevices: body.maxDevices,
          maxMembers: body.maxMembers,
          maxApiTokens: body.maxApiTokens,
          active: body.active,
        }),
      );
      return void json(res, 200, { item });
    }

    const adminBillingMatch = url.pathname.match(
      /^\/api\/admin\/organizations\/([0-9a-f-]{36})\/billing$/i,
    );
    if (req.method === "GET" && adminBillingMatch) {
      if (!principal!.global) return void json(res, 403, { error: "global_control_required" });
      const organizationId = adminBillingMatch[1]!;
      const exists = await db.query("select 1 from organizations where id=$1", [organizationId]);
      if (!exists.rowCount) return void json(res, 404, { error: "organization_not_found" });
      return void json(res, 200, await billingSnapshot(organizationId));
    }

    const subscriptionMatch = url.pathname.match(
      /^\/api\/admin\/organizations\/([0-9a-f-]{36})\/subscription$/i,
    );
    if (req.method === "PUT" && subscriptionMatch) {
      if (!principal!.global) return void json(res, 403, { error: "global_control_required" });
      const organizationId = subscriptionMatch[1]!;
      const body = z.object({
        planKey: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/),
        status: z.enum(["trialing", "active", "past_due", "paused", "canceled"]),
        currentPeriodEnd: z.string().datetime({ offset: true }).nullable().optional(),
        cancelAtPeriodEnd: z.boolean().default(false),
      }).parse(await readJson(req));

      const client = await db.connect();
      try {
        await client.query("begin");
        const organization = await client.query(
          "select id from organizations where id=$1 for update",
          [organizationId],
        );
        if (!organization.rowCount) {
          await client.query("rollback");
          return void json(res, 404, { error: "organization_not_found" });
        }
        const item = await upsertSubscription(
          {
            organizationId,
            planKey: body.planKey,
            status: body.status,
            provider: null,
            externalCustomerId: null,
            externalSubscriptionId: null,
            currentPeriodEnd: body.currentPeriodEnd ?? null,
            cancelAtPeriodEnd: body.cancelAtPeriodEnd,
            providerEventAt: null,
            providerEventId: null,
          },
          client,
        );
        await client.query("commit");
        await auditForOrganization(
          principal!,
          organizationId,
          null,
          "billing.subscription.upsert",
          "high",
          "success",
          JSON.stringify({ planKey: body.planKey, status: body.status, provider: null }),
        );
        return void json(res, 200, { item });
      } catch (error) {
        try {
          await client.query("rollback");
        } catch {}
        throw error;
      } finally {
        client.release();
      }
    }

    if (req.method === "POST" && url.pathname === "/api/admin/billing/events") {
      if (!principal!.global) return void json(res, 403, { error: "global_control_required" });
      const body = z.object({
        provider: z.string().trim().min(1).max(80).transform((value) => value.toLowerCase()),
        eventId: z.string().trim().min(1).max(255),
        eventType: z.string().trim().min(1).max(120),
        occurredAt: z.string().datetime({ offset: true }),
        organizationId: z.string().uuid(),
        subscription: z.object({
          planKey: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/),
          status: z.enum(["trialing", "active", "past_due", "canceled"]),
          externalCustomerId: z.string().trim().min(1).max(255).nullable().optional(),
          externalSubscriptionId: z.string().trim().min(1).max(255).nullable().optional(),
          currentPeriodEnd: z.string().datetime({ offset: true }).nullable().optional(),
          cancelAtPeriodEnd: z.boolean().default(false),
        }),
      }).parse(await readJson(req));
      const result = await applyNormalizedBillingEvent({
        provider: body.provider,
        eventId: body.eventId,
        eventType: body.eventType,
        occurredAt: body.occurredAt,
        organizationId: body.organizationId,
        subscription: {
          planKey: body.subscription.planKey,
          status: body.subscription.status,
          externalCustomerId: body.subscription.externalCustomerId ?? null,
          externalSubscriptionId: body.subscription.externalSubscriptionId ?? null,
          currentPeriodEnd: body.subscription.currentPeriodEnd ?? null,
          cancelAtPeriodEnd: body.subscription.cancelAtPeriodEnd,
        },
      });
      if (result.applied) {
        await auditForOrganization(
          principal!,
          body.organizationId,
          null,
          "billing.event.apply",
          "high",
          "success",
          JSON.stringify({
            provider: body.provider,
            eventId: body.eventId,
            eventType: body.eventType,
            occurredAt: body.occurredAt,
            planKey: body.subscription.planKey,
            status: body.subscription.status,
          }),
        );
      } else if (result.stale || result.providerMismatch || result.orderConflict) {
        const reason = result.orderConflict
          ? "order_conflict"
          : result.stale
            ? "stale"
            : "provider_mismatch";
        await auditForOrganization(
          principal!,
          body.organizationId,
          null,
          "billing.event.ignore",
          "high",
          "denied",
          JSON.stringify({
            provider: body.provider,
            eventId: body.eventId,
            eventType: body.eventType,
            occurredAt: body.occurredAt,
            reason,
          }),
        );
      }
      return void json(res, result.orderConflict ? 409 : 200, {
        ...result,
        ...(result.orderConflict ? { error: "billing_event_order_conflict" } : {}),
      });
    }

    if (req.method === "GET" && (url.pathname === "/api/users" || url.pathname === "/api/members")) {
      if (!requireRole(principal!, "admin", res)) return;
      const result = await db.query(
        `select u.id,u.email,u.email_verified_at,u.disabled_at,u.last_login_at,u.created_at,m.role,m.created_at as member_since
           from organization_members m
           join users u on u.id=m.user_id
          where m.organization_id=$1
          order by u.created_at asc`,
        [principal!.organizationId],
      );
      return void json(res, 200, { items: result.rows });
    }

    if (req.method === "POST" && url.pathname === "/api/users") {
      if (!requireRole(principal!, "admin", res)) return;
      const body = z.object({
        email: z.string().trim().email().max(320),
        password: z.string().min(12).max(256),
        role: z.enum(["viewer", "operator", "admin", "owner"]).default("operator"),
        organizationId: z.string().uuid().optional(),
      }).parse(await readJson(req));

      if (!roleAtLeast(principal!, body.role)) {
        return void json(res, 403, { error: "cannot_grant_role", requestedRole: body.role });
      }
      if (
        body.organizationId &&
        !principal!.global &&
        body.organizationId !== principal!.organizationId
      ) {
        return void json(res, 403, { error: "forbidden" });
      }

      const organizationId = body.organizationId ?? principal!.organizationId;
      const org = await db.query("select 1 from organizations where id=$1", [organizationId]);
      if (!org.rowCount) return void json(res, 404, { error: "organization_not_found" });

      const email = normalizeEmail(body.email);
      const passwordHash = await hashPassword(body.password);
      const client = await db.connect();
      try {
        await client.query("begin");
        const lockedOrganization = await client.query(
          "select id from organizations where id=$1 for update",
          [organizationId],
        );
        if (!lockedOrganization.rowCount) {
          await client.query("rollback");
          return void json(res, 404, { error: "organization_not_found" });
        }
        if (!(await requireCapacity(organizationId, "member", res, client))) {
          await client.query("rollback");
          return;
        }
        const created = await client.query<{ id: string; email: string; created_at: string }>(
          "insert into users(email,password_hash,email_verified_at) values($1,$2,now()) returning id,email,created_at",
          [email, passwordHash],
        );
        await client.query(
          "insert into organization_members(organization_id,user_id,role) values($1,$2,$3)",
          [organizationId, created.rows[0]!.id, body.role],
        );
        await client.query("commit");
        await db.query(
          "insert into audit_logs(organization_id,actor,device_id,tool,risk,outcome,detail) values($1,$2,null,'user.create','high','success',$3)",
          [
            organizationId,
            principal!.actor,
            JSON.stringify({ userId: created.rows[0]!.id, email, role: body.role }),
          ],
        );
        return void json(res, 201, {
          item: { ...created.rows[0], role: body.role, organizationId },
        });
      } catch (error: any) {
        await client.query("rollback");
        if (error?.code === "23505") return void json(res, 409, { error: "user_already_exists" });
        throw error;
      } finally {
        client.release();
      }
    }

    if (req.method === "POST" && url.pathname === "/api/members") {
      if (!requireRole(principal!, "admin", res)) return;
      const body = z.object({
        email: z.string().trim().email().max(320),
        role: z.enum(["viewer", "operator", "admin", "owner"]).default("operator"),
        organizationId: z.string().uuid().optional(),
      }).parse(await readJson(req));

      if (!roleAtLeast(principal!, body.role)) {
        return void json(res, 403, { error: "cannot_grant_role", requestedRole: body.role });
      }
      if (
        body.organizationId &&
        !principal!.global &&
        body.organizationId !== principal!.organizationId
      ) {
        return void json(res, 403, { error: "forbidden" });
      }

      const organizationId = body.organizationId ?? principal!.organizationId;
      const email = normalizeEmail(body.email);
      const client = await db.connect();
      try {
        await client.query("begin");
        const organization = await client.query(
          "select id from organizations where id=$1 for update",
          [organizationId],
        );
        if (!organization.rowCount) {
          await client.query("rollback");
          return void json(res, 404, { error: "organization_not_found" });
        }

        const user = await client.query<{ id: string; email: string }>(
          "select id,email from users where lower(email)=lower($1) and disabled_at is null",
          [email],
        );
        if (!user.rows[0]) {
          await client.query("rollback");
          return void json(res, 404, { error: "user_not_found" });
        }

        const currentMembership = await client.query<{ role: Role }>(
          "select role from organization_members where organization_id=$1 and user_id=$2",
          [organizationId, user.rows[0].id],
        );
        if (currentMembership.rows[0]) {
          await client.query("rollback");
          if (!roleAtLeast(principal!, currentMembership.rows[0].role)) {
            return void json(res, 403, {
              error: "cannot_manage_higher_role",
              targetRole: currentMembership.rows[0].role,
            });
          }
          return void json(res, 409, {
            error: "member_already_exists",
            currentRole: currentMembership.rows[0].role,
          });
        }

        if (!(await requireCapacity(organizationId, "member", res, client))) {
          await client.query("rollback");
          return;
        }

        const membership = await client.query(
          `insert into organization_members(organization_id,user_id,role)
           values($1,$2,$3)
           on conflict do nothing
           returning organization_id,user_id,role,created_at`,
          [organizationId, user.rows[0].id, body.role],
        );
        if (!membership.rows[0]) {
          await client.query("rollback");
          return void json(res, 409, { error: "member_already_exists" });
        }

        await client.query("commit");
        await auditForOrganization(
          principal!,
          organizationId,
          null,
          "member.create",
          "high",
          "success",
          JSON.stringify({ userId: user.rows[0].id, email, role: body.role }),
        );
        return void json(res, 200, { item: membership.rows[0] });
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    }

    if (req.method === "GET" && url.pathname === "/api/invitations") {
      if (!requireRole(principal!, "admin", res)) return;
      const result = await db.query(
        `select id,email,role,expires_at,accepted_at,revoked_at,created_at,created_by,
                case
                  when accepted_at is not null then 'accepted'
                  when revoked_at is not null then 'revoked'
                  when expires_at<=now() then 'expired'
                  else 'pending'
                end as status
           from invitations
          where organization_id=$1
          order by created_at desc
          limit 200`,
        [principal!.organizationId],
      );
      return void json(res, 200, { items: result.rows });
    }

    if (req.method === "POST" && url.pathname === "/api/invitations") {
      if (!requireRole(principal!, "admin", res)) return;
      const body = z.object({
        email: z.string().trim().email().max(320),
        role: z.enum(["viewer", "operator", "admin", "owner"]).default("operator"),
        ttlHours: z.number().int().min(1).max(168).default(72),
      }).parse(await readJson(req));
      if (!roleAtLeast(principal!, body.role)) {
        return void json(res, 403, { error: "cannot_grant_role", requestedRole: body.role });
      }

      const organizationId = principal!.organizationId;
      const email = normalizeEmail(body.email);
      const token = "wrci_" + randomToken(32);
      const client = await db.connect();
      try {
        await client.query("begin");
        await client.query("select id from organizations where id=$1 for update", [organizationId]);

        const existingMember = await client.query(
          `select 1
             from organization_members m
             join users u on u.id=m.user_id
            where m.organization_id=$1 and lower(u.email)=lower($2)`,
          [organizationId, email],
        );
        if (existingMember.rowCount) {
          await client.query("rollback");
          return void json(res, 409, { error: "already_member" });
        }

        await client.query(
          `update invitations
              set revoked_at=now()
            where organization_id=$1
              and lower(email)=lower($2)
              and accepted_at is null
              and revoked_at is null`,
          [organizationId, email],
        );

        if (!(await requireCapacity(organizationId, "member", res, client))) {
          await client.query("rollback");
          return;
        }

        const created = await client.query(
          `insert into invitations(organization_id,email,role,token_hash,created_by,expires_at)
           values($1,$2,$3,$4,$5,now()+($6::int * interval '1 hour'))
           returning id,email,role,expires_at,created_at`,
          [
            organizationId,
            email,
            body.role,
            sha256(token),
            principal!.actor,
            body.ttlHours,
          ],
        );
        await client.query("commit");
        await auditControl(
          principal!,
          null,
          "invitation.create",
          "medium",
          "success",
          JSON.stringify({ invitationId: created.rows[0]!.id, email, role: body.role }),
        );
        return void json(res, 201, {
          item: created.rows[0],
          inviteToken: token,
          inviteUrl: `${publicBaseUrl}/invite#token=${encodeURIComponent(token)}`,
        });
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    }

    const invitationRevokeMatch = url.pathname.match(/^\/api\/invitations\/([0-9a-f-]{36})\/revoke$/i);
    if (req.method === "POST" && invitationRevokeMatch) {
      if (!requireRole(principal!, "admin", res)) return;
      const invitationId = invitationRevokeMatch[1]!;
      const target = await db.query<{ role: Role; accepted_at: string | null; revoked_at: string | null }>(
        "select role,accepted_at,revoked_at from invitations where id=$1 and organization_id=$2",
        [invitationId, principal!.organizationId],
      );
      const item = target.rows[0];
      if (!item) return void json(res, 404, { error: "invitation_not_found" });
      if (!roleAtLeast(principal!, item.role)) {
        return void json(res, 403, { error: "cannot_manage_higher_role", targetRole: item.role });
      }
      if (item.accepted_at) return void json(res, 409, { error: "invitation_already_accepted" });
      const revoked = await db.query(
        "update invitations set revoked_at=coalesce(revoked_at,now()) where id=$1 and organization_id=$2 returning id,revoked_at",
        [invitationId, principal!.organizationId],
      );
      await auditControl(
        principal!,
        null,
        "invitation.revoke",
        "medium",
        "success",
        JSON.stringify({ invitationId }),
      );
      return void json(res, 200, { ok: true, item: revoked.rows[0] });
    }

    const memberMatch = url.pathname.match(/^\/api\/members\/([0-9a-f-]{36})$/i);
    if (memberMatch && (req.method === "PATCH" || req.method === "DELETE")) {
      if (!requireRole(principal!, "admin", res)) return;
      const userId = memberMatch[1]!;
      const nextRole = req.method === "PATCH"
        ? z.object({ role: z.enum(["viewer", "operator", "admin", "owner"]) }).parse(await readJson(req)).role
        : null;
      if (nextRole && !roleAtLeast(principal!, nextRole)) {
        return void json(res, 403, { error: "cannot_grant_role", requestedRole: nextRole });
      }

      const client = await db.connect();
      let auditDetail: Record<string, unknown> | null = null;
      try {
        await client.query("begin");
        const lockedMembers = await client.query<{ user_id: string; role: Role; email: string }>(
          `select m.user_id,m.role,u.email
             from organization_members m
             join users u on u.id=m.user_id
            where m.organization_id=$1
            order by m.user_id
            for update of m`,
          [principal!.organizationId],
        );
        const member = lockedMembers.rows.find((row) => row.user_id === userId);
        if (!member) {
          await client.query("rollback");
          return void json(res, 404, { error: "member_not_found" });
        }
        if (!roleAtLeast(principal!, member.role)) {
          await client.query("rollback");
          return void json(res, 403, { error: "cannot_manage_higher_role", targetRole: member.role });
        }

        const ownerCount = lockedMembers.rows.filter((row) => row.role === "owner").length;
        if (
          member.role === "owner" &&
          ownerCount <= 1 &&
          (req.method === "DELETE" || nextRole !== "owner")
        ) {
          await client.query("rollback");
          return void json(res, 409, { error: "last_owner_required" });
        }

        if (req.method === "PATCH") {
          const updated = await client.query(
            `update organization_members
                set role=$3
              where organization_id=$1 and user_id=$2
              returning organization_id,user_id,role,created_at`,
            [principal!.organizationId, userId, nextRole],
          );
          await client.query("commit");
          auditDetail = { userId, email: member.email, from: member.role, to: nextRole };
          await auditControl(
            principal!,
            null,
            "member.role_update",
            "high",
            "success",
            JSON.stringify(auditDetail),
          );
          return void json(res, 200, { item: updated.rows[0] });
        }

        await client.query(
          "delete from organization_members where organization_id=$1 and user_id=$2",
          [principal!.organizationId, userId],
        );
        await client.query(
          "update browser_sessions set revoked_at=coalesce(revoked_at,now()) where organization_id=$1 and user_id=$2 and revoked_at is null",
          [principal!.organizationId, userId],
        );
        await client.query("commit");
        auditDetail = { userId, email: member.email, role: member.role };
        await auditControl(
          principal!,
          null,
          "member.remove",
          "high",
          "success",
          JSON.stringify(auditDetail),
        );
        return void json(res, 200, { ok: true });
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    }

    if (req.method === "GET" && url.pathname === "/api/tokens") {
      if (!requireRole(principal!, "admin", res)) return;
      const result = await db.query(
        "select id,name,role,last_used_at,revoked_at,created_at from api_tokens where organization_id=$1 order by created_at desc",
        [principal!.organizationId],
      );
      return void json(res, 200, { items: result.rows });
    }

    if (req.method === "POST" && url.pathname === "/api/tokens") {
      if (!requireRole(principal!, "admin", res)) return;
      const body = z.object({
        name: z.string().trim().min(2).max(120),
        role: z.enum(["viewer","operator","admin","owner"]).default("operator"),
        organizationId: z.string().uuid().optional(),
      }).parse(await readJson(req));

      if (
        body.organizationId &&
        !principal!.global &&
        body.organizationId !== principal!.organizationId
      ) {
        return void json(res, 403, { error: "forbidden" });
      }
      if (!roleAtLeast(principal!, body.role)) {
        return void json(res, 403, {
          error: "cannot_grant_role",
          requestedRole: body.role,
        });
      }

      const organizationId = body.organizationId ?? principal!.organizationId;
      const rawToken = newApiToken();
      const client = await db.connect();
      try {
        await client.query("begin");
        const organization = await client.query(
          "select id from organizations where id=$1 for update",
          [organizationId],
        );
        if (!organization.rowCount) {
          await client.query("rollback");
          return void json(res, 404, { error: "organization_not_found" });
        }
        if (!(await requireCapacity(organizationId, "api_token", res, client))) {
          await client.query("rollback");
          return;
        }

        const created = await client.query(
          "insert into api_tokens(organization_id,name,role,token_hash,created_by) values($1,$2,$3,$4,$5) returning id,name,role,created_at",
          [organizationId, body.name, body.role, sha256(rawToken), principal!.actor],
        );
        await client.query("commit");
        await auditForOrganization(
          principal!,
          organizationId,
          null,
          "token.create",
          "medium",
          "success",
          JSON.stringify({
            tokenId: created.rows[0].id,
            name: body.name,
            role: body.role,
          }),
        );
        return void json(res, 201, { item: created.rows[0], token: rawToken });
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    }

    const tokenRevokeMatch = url.pathname.match(/^\/api\/tokens\/([0-9a-f-]{36})\/revoke$/i);
    if (req.method === "POST" && tokenRevokeMatch) {
      if (!requireRole(principal!, "admin", res)) return;
      const tokenId = tokenRevokeMatch[1]!;
      const target = await db.query<{ role: Role }>(
        "select role from api_tokens where id=$1 and organization_id=$2",
        [tokenId, principal!.organizationId],
      );
      const targetToken = target.rows[0];
      if (!targetToken) return void json(res, 404, { error: "token_not_found" });
      if (!roleAtLeast(principal!, targetToken.role)) {
        return void json(res, 403, {
          error: "cannot_manage_higher_role",
          targetRole: targetToken.role,
        });
      }

      const revoked = await db.query(
        "update api_tokens set revoked_at=coalesce(revoked_at,now()) where id=$1 and organization_id=$2 returning id,role,revoked_at",
        [tokenId, principal!.organizationId],
      );
      await auditControl(
        principal!,
        null,
        "token.revoke",
        "high",
        "success",
        JSON.stringify({ tokenId, role: targetToken.role }),
      );
      return void json(res, 200, { ok: true, item: revoked.rows[0] });
    }

    if (req.method === "GET" && url.pathname === "/api/center-link/info") {
      if (principal!.authKind !== "session") return void json(res, 403, { error: "browser_session_required" });
      const requestId = z.string().uuid().parse(url.searchParams.get("requestId"));
      const name = await centerLinkName(requestId);
      if (!name) return void json(res, 404, { error: "invalid_or_expired_request" });
      return void json(res, 200, { name });
    }
    if (req.method === "POST" && url.pathname === "/api/center-link/approve") {
      const limit = pairingRateLimit.hit(remoteKey(req), 15, 10 * 60_000);
      if (!limit.allowed) return void json(res, 429, { error: "rate_limited" });
      const body = z.object({
        requestId: z.string().uuid(),
        organizationId: z.string().uuid(),
      }).parse(await readJson(req));
      const result = await approveCenterLink(body.requestId, principal!, body.organizationId);
      return void json(res, result.status, result);
    }
    // Marketing messages for the signed-in person (web dashboard or an app).
    if (url.pathname === "/api/messages" || url.pathname === "/api/messages/respond") {
      if (!principal || (principal.authKind !== "center" && principal.authKind !== "session") || !principal.userId) {
        return void json(res, 403, { error: "user_required" });
      }
      if (req.method === "GET" && url.pathname === "/api/messages") {
        const platform = z.enum(PLATFORMS).catch("web").parse(url.searchParams.get("platform"));
        const message = await nextMessage(principal.userId, principal.organizationId ?? null, platform);
        return void json(res, 200, { message });
      }
      if (req.method === "POST" && url.pathname === "/api/messages/respond") {
        const limit = marketingResponseLimit.hit(principal.userId, 60, 60 * 60_000);
        if (!limit.allowed) return void json(res, 429, { error: "rate_limited" });
        const result = await recordResponse(principal.userId, responseSchema.parse(await readJson(req)));
        return void json(res, result.ok ? 200 : 400, result);
      }
      return void json(res, 405, { error: "method_not_allowed" });
    }
    // Mobile: "Send a test notification" in the phone's settings.
    if (url.pathname === "/api/center/push/test" && req.method === "POST") {
      if (principal!.authKind !== "center" || !principal!.centerId) return void json(res, 403, { error: "center_token_required" });
      const limit = pushTestLimit.hit(principal!.centerId, 10, 10 * 60_000);
      if (!limit.allowed) return void json(res, 429, { error: "rate_limited" });
      const result = await pushTest(principal!.centerId);
      return void json(res, 200, { ok: result === "sent", result });
    }
    // Mobile: the phone's push token, so approvals reach it while the app sleeps.
    if (url.pathname === "/api/center/push" && (req.method === "PUT" || req.method === "DELETE")) {
      if (principal!.authKind !== "center" || !principal!.centerId) return void json(res, 403, { error: "center_token_required" });
      if (req.method === "DELETE") {
        await deletePushToken(principal!.centerId);
        return void json(res, 200, { ok: true });
      }
      const body = z.object({
        provider: z.enum(["fcm", "apns"]),
        token: z.string().refine(validPushToken, "invalid_push_token"),
      }).parse(await readJson(req));
      await savePushToken(principal!.centerId, body.provider, body.token);
      process.stderr.write(`push: ${body.provider} token saved for center ${principal!.centerId.slice(0, 8)}\n`);
      return void json(res, 200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/api/center/me") {
      if (principal!.authKind !== "center") return void json(res, 403, { error: "center_token_required" });
      // Centers linked before platforms were recorded report theirs here.
      const platform = z.enum(CENTER_PLATFORMS).safeParse(url.searchParams.get("platform"));
      if (platform.success) {
        await db.query(
          "update management_centers set platform=$2 where id=$1 and platform is distinct from $2",
          [principal!.centerId, platform.data],
        );
      }
      if (principal!.centerId) {
        await recordCenterSeen(principal!.centerId, platform.success ? platform.data : null,
          url.searchParams.get("version"), url.searchParams.get("lang")).catch(() => undefined);
      }
      const org = await db.query<{ name: string }>("select name from organizations where id=$1", [principal!.organizationId]);
      return void json(res, 200, {
        centerId: principal!.centerId, name: principal!.centerName, email: principal!.email,
        role: principal!.role, organizationName: org.rows[0]?.name ?? null,
      });
    }
    if (req.method === "POST" && url.pathname === "/api/center/pairing-code") {
      // "Ajani kur" in a signed-in Management Center: a one-time code the
      // installer on the same computer redeems, so the owner signs in once.
      // Same rules as /api/pairing (operator, device capacity), tighter limit,
      // shorter life, audited.
      if (principal!.authKind !== "center") return void json(res, 403, { error: "center_token_required" });
      if (!requireRole(principal!, "operator", res)) return;
      const rate = pairingRateLimit.hit("center:" + principal!.centerId, 5, 60 * 60_000);
      if (!rate.allowed) {
        res.setHeader("Retry-After", String(rate.retryAfterSeconds));
        return void json(res, 429, { error: "rate_limited" });
      }
      const orgId = principal!.organizationId;
      if (!(await requireCapacity(orgId, "device", res))) return;
      await db.query("delete from pairing_codes where expires_at < now() or used_at is not null");
      const code = randomToken(24);
      await db.query(
        "insert into pairing_codes(organization_id,code_hash,expires_at) values($1,$2,now()+interval '5 minutes')",
        [orgId, sha256(code)],
      );
      await auditControl(principal!, null, "center.pairing_code", "medium", "success", "{}");
      return void json(res, 201, { pairingCode: code, expiresInSeconds: 300 });
    }
    if (url.pathname === "/api/center/errors" && req.method === "POST") {
      // S3: an app reports an error it hit. Bounded and rate limited; the
      // user's folder name is removed from paths before it is stored.
      if (principal!.authKind !== "center") return void json(res, 403, { error: "center_token_required" });
      const limit = errorReportRateLimit.hit(principal!.centerId ?? principal!.organizationId, 30, 60 * 60_000);
      if (!limit.allowed) return void json(res, 202, { ok: true, dropped: true });
      const body = z.object({
        platform: z.enum(["windows", "macos", "linux", "android", "ios"]),
        build: z.string().max(40),
        message: z.string().max(2000),
        detail: z.string().max(20000),
      }).parse(await readJson(req));
      const fingerprint = appErrorFingerprint(body);
      await db.query(
        `insert into app_error_reports(organization_id,center_id,platform,build,message,detail,fingerprint) values($1,$2,$3,$4,$5,$6,$7)`,
        [principal!.organizationId, principal!.centerId ?? null, body.platform, scrubUserPaths(body.build),
          scrubUserPaths(body.message).slice(0, 500), scrubUserPaths(body.detail).slice(0, 8000), fingerprint],
      );
      // A kind never seen before e-mails the platform super admins (rate limited).
      try { await recordAppErrorKind({ ...body, fingerprint }); }
      catch (error) { process.stderr.write(`app error alert failed: ${redact(error instanceof Error ? error.message : error)}\n`); }
      await db.query(
        `delete from app_error_reports where organization_id=$1 and id not in
           (select id from app_error_reports where organization_id=$1 order by created_at desc limit 500)`,
        [principal!.organizationId],
      );
      return void json(res, 202, { ok: true });
    }
    if (url.pathname === "/api/center/library" && (req.method === "GET" || req.method === "PUT")) {
      // A20 sync: the envelope is encrypted by the app with a key derived
      // from the user's sync passphrase; the server only stores it. A write
      // names the revision it was based on, so a concurrent write from
      // another computer is answered with 409 and the newer envelope.
      if (principal!.authKind !== "center") return void json(res, 403, { error: "center_token_required" });
      if (!principal!.userId) return void json(res, 403, { error: "user_required" });
      if (req.method === "GET") {
        const row = await db.query<{ revision: string; envelope: string }>(
          "select revision,envelope from library_sync where user_id=$1", [principal!.userId],
        );
        const r = row.rows[0];
        return void json(res, 200, { revision: r ? Number(r.revision) : 0, envelope: r?.envelope ?? null });
      }
      const body = z.object({
        baseRevision: z.number().int().min(0),
        envelope: z.string().min(16).max(1_900_000),
      }).parse(await readJson(req));
      try {
        const parsed = JSON.parse(body.envelope) as { format?: unknown };
        if (parsed?.format !== "wecommander-sync") return void json(res, 400, { error: "invalid_envelope" });
      } catch {
        return void json(res, 400, { error: "invalid_envelope" });
      }
      const written = body.baseRevision === 0
        ? await db.query<{ revision: string }>(
          `insert into library_sync(user_id,organization_id,revision,envelope) values($1,$2,1,$3)
           on conflict (user_id) do nothing returning revision`,
          [principal!.userId, principal!.organizationId, body.envelope],
        )
        : await db.query<{ revision: string }>(
          `update library_sync set envelope=$3,revision=revision+1,updated_at=now(),organization_id=$4
            where user_id=$1 and revision=$2 returning revision`,
          [principal!.userId, body.baseRevision, body.envelope, principal!.organizationId],
        );
      if (!written.rowCount) {
        const now = await db.query<{ revision: string; envelope: string }>(
          "select revision,envelope from library_sync where user_id=$1", [principal!.userId],
        );
        const r = now.rows[0];
        return void json(res, 409, { error: "conflict", revision: r ? Number(r.revision) : 0, envelope: r?.envelope ?? null });
      }
      return void json(res, 200, { revision: Number(written.rows[0]!.revision) });
    }
    if (url.pathname === "/api/center/shares" || url.pathname.startsWith("/api/center/shares/")) {
      // A27: shared terminals of this workspace.
      if (principal!.authKind !== "center") return void json(res, 403, { error: "center_token_required" });
      if (req.method === "GET" && url.pathname === "/api/center/shares") {
        return void json(res, 200, { items: listShares(principal!.organizationId) });
      }
      if (req.method === "POST" && url.pathname === "/api/center/shares") {
        if (!requireRole(principal!, "operator", res)) return;
        const body = z.object({ title: z.string().min(1).max(120) }).parse(await readJson(req));
        const id = createShare(principal!.organizationId, principal!.centerId!, principal!.email ?? "", body.title);
        if (!id) return void json(res, 429, { error: "too_many_shares" });
        await auditControl(principal!, null, "terminal.share", "medium", "success", JSON.stringify({ title: body.title }));
        return void json(res, 201, { id });
      }
      const end = url.pathname.match(/^\/api\/center\/shares\/([0-9a-f-]{36})$/i);
      if (req.method === "DELETE" && end) {
        return void json(res, endShare(principal!.organizationId, principal!.centerId!, end[1]!) ? 200 : 404, {});
      }
    }
    if (url.pathname === "/api/center/team" || url.pathname.startsWith("/api/center/team/")) {
      if (principal!.authKind !== "center") return void json(res, 403, { error: "center_token_required" });
      // A22 team library. Members see it; operators and above change it.
      // Membership is checked on every call (removed members lose access at
      // once; their apps' keys go with the membership).
      const orgId = principal!.organizationId;
      const member = await db.query<{ role: string }>(
        "select role from organization_members where organization_id=$1 and user_id=$2",
        [orgId, principal!.userId],
      );
      if (!member.rowCount) return void json(res, 403, { error: "not_a_member" });
      await db.query(
        `delete from team_member_keys k where k.organization_id=$1
          and not exists(select 1 from organization_members m where m.organization_id=k.organization_id and m.user_id=k.user_id)`,
        [orgId],
      );
      if (req.method === "GET" && url.pathname === "/api/center/team") {
        const [org, keys, lib, mine] = await Promise.all([
          db.query<{ name: string }>("select name from organizations where id=$1", [orgId]),
          db.query<{ center_id: string; email: string; role: string; public_key: string; has_key: boolean; center_name: string }>(
            `select k.center_id,u.email,m.role,k.public_key,(k.wrapped_key is not null) as has_key,c.name as center_name
               from team_member_keys k
               join users u on u.id=k.user_id
               join organization_members m on m.organization_id=k.organization_id and m.user_id=k.user_id
               join management_centers c on c.id=k.center_id and c.revoked_at is null
              where k.organization_id=$1 order by u.email,c.name`,
            [orgId],
          ),
          db.query<{ revision: string; envelope: string }>("select revision,envelope from team_library where organization_id=$1", [orgId]),
          db.query<{ wrapped_key: string | null }>("select wrapped_key from team_member_keys where center_id=$1", [principal!.centerId]),
        ]);
        return void json(res, 200, {
          organizationName: org.rows[0]?.name ?? null,
          role: member.rows[0]!.role,
          myWrappedKey: mine.rows[0]?.wrapped_key ?? null,
          members: keys.rows.map(k => ({
            centerId: k.center_id, email: k.email, role: k.role, centerName: k.center_name,
            publicKey: k.public_key, hasKey: k.has_key,
          })),
          revision: lib.rows[0] ? Number(lib.rows[0].revision) : 0,
          envelope: lib.rows[0]?.envelope ?? null,
        });
      }
      if (req.method === "PUT" && url.pathname === "/api/center/team/key") {
        // This app's public key; a new key drops the old wrapped team key.
        const body = z.object({ publicKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/) }).parse(await readJson(req));
        await db.query(
          `insert into team_member_keys(center_id,organization_id,user_id,public_key) values($1,$2,$3,$4)
           on conflict (center_id) do update set public_key=excluded.public_key,
             wrapped_key=case when team_member_keys.public_key=excluded.public_key then team_member_keys.wrapped_key end,
             organization_id=excluded.organization_id,user_id=excluded.user_id,updated_at=now()`,
          [principal!.centerId, orgId, principal!.userId, body.publicKey],
        );
        return void json(res, 200, { ok: true });
      }
      if (req.method === "PUT" && url.pathname === "/api/center/team/wrapped-key") {
        // Gives the team key (wrapped for that app's public key) to another
        // app in this team. Only an app that has the team key may do it,
        // except for the very first key of a team (its creator wraps it for
        // itself).
        if (!requireRole(principal!, "operator", res)) return;
        const body = z.object({
          centerId: z.string().uuid(),
          wrappedKey: z.string().min(40).max(400),
        }).parse(await readJson(req));
        const anyKey = await db.query("select 1 from team_member_keys where organization_id=$1 and wrapped_key is not null", [orgId]);
        const mine = await db.query<{ wrapped_key: string | null }>("select wrapped_key from team_member_keys where center_id=$1", [principal!.centerId]);
        const bootstrap = !anyKey.rowCount && body.centerId === principal!.centerId;
        if (!bootstrap && !mine.rows[0]?.wrapped_key) return void json(res, 403, { error: "no_team_key" });
        const updated = await db.query(
          "update team_member_keys set wrapped_key=$3,updated_at=now() where center_id=$1 and organization_id=$2",
          [body.centerId, orgId, body.wrappedKey],
        );
        if (!updated.rowCount) return void json(res, 404, { error: "not_found" });
        await auditControl(principal!, null, "team.key_shared", "medium", "success", JSON.stringify({ centerId: body.centerId }));
        return void json(res, 200, { ok: true });
      }
      if (req.method === "PUT" && url.pathname === "/api/center/team/library") {
        if (!requireRole(principal!, "operator", res)) return;
        const body = z.object({
          baseRevision: z.number().int().min(0),
          envelope: z.string().min(16).max(1_900_000),
        }).parse(await readJson(req));
        try {
          if ((JSON.parse(body.envelope) as { format?: unknown })?.format !== "wecommander-sync") {
            return void json(res, 400, { error: "invalid_envelope" });
          }
        } catch {
          return void json(res, 400, { error: "invalid_envelope" });
        }
        const written = body.baseRevision === 0
          ? await db.query<{ revision: string }>(
            `insert into team_library(organization_id,revision,envelope) values($1,1,$2)
             on conflict (organization_id) do nothing returning revision`,
            [orgId, body.envelope],
          )
          : await db.query<{ revision: string }>(
            `update team_library set envelope=$3,revision=revision+1,updated_at=now()
              where organization_id=$1 and revision=$2 returning revision`,
            [orgId, body.baseRevision, body.envelope],
          );
        if (!written.rowCount) {
          const now = await db.query<{ revision: string; envelope: string }>(
            "select revision,envelope from team_library where organization_id=$1", [orgId],
          );
          const r = now.rows[0];
          return void json(res, 409, { error: "conflict", revision: r ? Number(r.revision) : 0, envelope: r?.envelope ?? null });
        }
        return void json(res, 200, { revision: Number(written.rows[0]!.revision) });
      }
    }
    if (req.method === "POST" && url.pathname === "/api/center/disconnect") {
      if (principal!.authKind !== "center") return void json(res, 403, { error: "center_token_required" });
      await db.query("update management_centers set revoked_at=coalesce(revoked_at,now()) where id=$1", [principal!.centerId]);
      await auditControl(principal!, null, "center.disconnect", "medium", "success", "{}");
      return void json(res, 200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/api/centers") {
      if (!requireRole(principal!, "admin", res)) return;
      const centers = await db.query(
        `select c.id,c.name,u.email,c.created_at,c.last_seen_at,c.revoked_at
           from management_centers c join users u on u.id=c.user_id
          where c.organization_id=$1 order by c.revoked_at nulls first, c.created_at desc limit 100`,
        [principal!.organizationId]);
      return void json(res, 200, { items: centers.rows });
    }
    const centerRevokeMatch = url.pathname.match(/^\/api\/centers\/([0-9a-f-]{36})\/revoke$/i);
    if (req.method === "POST" && centerRevokeMatch) {
      if (!requireRole(principal!, "admin", res)) return;
      if (principal!.authKind !== "session") return void json(res, 403, { error: "browser_session_required" });
      const revoked = await db.query(
        `update management_centers set revoked_at=coalesce(revoked_at,now())
          where id=$1 and organization_id=$2 returning id,name`,
        [centerRevokeMatch[1], principal!.organizationId]);
      if (!revoked.rowCount) return void json(res, 404, { error: "center_not_found" });
      await auditControl(principal!, null, "center.revoke", "high", "success",
        JSON.stringify({ centerId: centerRevokeMatch[1], name: revoked.rows[0].name }));
      return void json(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/device-link/approve") {
      const limit = pairingRateLimit.hit(remoteKey(req), 15, 10 * 60_000);
      if (!limit.allowed) return void json(res, 429, { error: "rate_limited" });
      const body = z.object({
        requestId: z.string().uuid(),
        organizationId: z.string().uuid(),
      }).parse(await readJson(req));
      const result = await approveDeviceLink(body.requestId, principal!, body.organizationId);
      return void json(res, result.status, result);
    }

    if (req.method === "POST" && url.pathname === "/api/pairing") {
      if (!requireRole(principal!, "operator", res)) return;
      const rate = pairingRateLimit.hit(remoteKey(req), 30, 60_000);
      if (!rate.allowed) {
        res.setHeader("Retry-After", String(rate.retryAfterSeconds));
        return void json(res, 429, { error: "rate_limited" });
      }

      const orgId = principal!.organizationId;
      if (!(await requireCapacity(orgId, "device", res))) return;
      await db.query("delete from pairing_codes where expires_at < now() or used_at is not null");
      const code = randomToken(24);
      await db.query(
        "insert into pairing_codes(organization_id,code_hash,expires_at) values($1,$2,now()+interval '10 minutes')",
        [orgId, sha256(code)],
      );
      return void json(res, 201, { pairingCode: code, expiresInSeconds: 600 });
    }

    // Hybrid Access H3: this computer as the connector for its shared SSH hosts.
    if (url.pathname.startsWith("/api/center/connector/")) {
      if (principal!.authKind !== "center" || !principal!.centerId) return void json(res, 403, { error: "center_token_required" });
      const orgId = principal!.organizationId;
      const centerId = principal!.centerId;
      if (req.method === "PUT" && url.pathname === "/api/center/connector/targets") {
        const targets = parseTargets(await readJson(req));
        if (!targets) return void json(res, 400, { error: "invalid_targets" });
        const published = await publishTargets(orgId, centerId, targets);
        return void json(res, 200, { items: published });
      }
      if (req.method === "GET" && url.pathname === "/api/center/connector/claim") {
        const rate = connectorClaimRateLimit.hit("center:" + centerId, 600, 60_000);
        if (!rate.allowed) return void json(res, 429, { error: "rate_limited" });
        const wait = Math.min(15_000, Math.max(0, Number(url.searchParams.get("waitMs") || 0) || 0));
        return void json(res, 200, { items: await claimCalls(orgId, centerId, wait) });
      }
      const resultMatch = url.pathname.match(/^\/api\/center\/connector\/calls\/([0-9a-f-]{36})\/result$/i);
      if (req.method === "POST" && resultMatch) {
        const result = parseResult(await readJson(req));
        if (!result) return void json(res, 400, { error: "invalid_result" });
        if (!(await finishCall(orgId, centerId, resultMatch[1]!, result))) return void json(res, 404, { error: "call_not_found" });
        return void json(res, 200, { ok: true });
      }
      return void json(res, 404, { error: "not_found" });
    }

    if (url.pathname.startsWith("/api/scheduled-tasks") || url.pathname.startsWith("/api/center/scheduled-runs")) {
      const reply = await handleScheduledTasks(req.method || "GET", url, principal!, () => readJson(req),
        scheduledTasksContext(principal!));
      if (reply) return void json(res, reply.status, reply.body);
    }

    if (req.method === "GET" && url.pathname === "/api/devices") {
      if (!requireRole(principal!, "viewer", res)) return;
      const orgId = principal!.organizationId;
      const result = await db.query(
        `select id,name,hostname,platform,agent_version,capabilities,last_seen_at,
                assigned_relay_id,connected_relay_id,relay_last_seen_at,
                created_at,revoked_at,
                case when trust_level='full' and trust_full_until is not null and trust_full_until<=now()
                     then 'standard' else trust_level end as trust_level,
                trust_full_until,run_as,root_capable,safety_net,safety_net_allow_power,
                capabilities ? 'agent-root' as agent_root,
                update_requested_at,${UPDATE_COLUMNS},
                app_store,store_update_available,store_checked_at,operation_journal,machine_key,
                ${PRESENCE_COLUMNS}
           from devices
          where organization_id=$1
          order by created_at desc`,
        [orgId],
      );
      const online = await deviceRouter.onlineStatuses(result.rows.map((row) => row.id));
      const latest = releaseBuild(peekReleaseTag());
      const latestMac = peekMacosBuild();
      const minVersion = await readMinVersion((text, values) => db.query(text, values)).catch(() => parseMinVersion(null));
      const now = Date.now();
      // An old record of a re-enrolled machine (docs/DEVICE_IDENTITY.md); computed, nothing is deleted.
      const superseded = supersededBy(result.rows, online, now);
      return void json(res, 200, {
        items: result.rows.map(({ update_stage: _s, update_percent: _p, update_message: _m, update_started_at: _a,
          update_progress_at: _g, update_from_version: _f,
          app_store: appStore, store_update_available: storeUpdate, store_checked_at: storeChecked,
          operation_journal: operationJournal, machine_key: _machineKey,
          presence_at: presenceAt, presence_booted_at: presenceBootedAt, presence_metrics: presenceMetrics, ...row }) => {
          const stored = { ...row, update_stage: _s, update_percent: _p, update_message: _m,
            update_started_at: _a, update_progress_at: _g, update_from_version: _f };
          const offlineLong = offlineTooLong(online.has(row.id), row.last_seen_at, now);
          const update = updateProgress(stored, now, offlineLong);
          const running = update !== null && update.stage !== "done" && update.stage !== "failed";
          return {
            ...row,
            online: online.has(row.id),
            // "booted": on, no one signed in (a fresh report from the Windows helper).
            ...presenceFields(online.has(row.id), row.revoked_at ? {} : {
              presence_at: presenceAt, presence_booted_at: presenceBootedAt, presence_metrics: presenceMetrics,
            }, now),
            supersededBy: superseded.get(row.id) ?? null,
            // "Çevrimdışı — güncelleme bağlanınca yapılacak" instead of a progress bar.
            updateOffline: updateWaitsForDevice(stored, offlineLong, now),
            // Mac apps and their agent number their own builds (macos-preview-N).
            update_available: appStore
              ? storeUpdateAvailable(storeUpdate, storeChecked)
              : updateAvailable(row.agent_version, row.platform === "macos" ? latestMac : latest),
            app_store: appStore === true,
            // Below the minimum version the platform admin set (min-version.ts):
            // newer apps install it without waiting for the computer to be idle.
            update_required: updateRequired({ platform: row.platform, agent_version: row.agent_version, app_store: appStore }, minVersion),
            update_via: updateVia(row),
            // Older apps show "waiting" while this is set: only while an update runs.
            update_requested_at: running ? row.update_requested_at : null,
            update,
            // P6b: "ok" | "corrupt" (absent: an older agent).
            ...(operationJournal === "ok" || operationJournal === "corrupt" ? { operationJournal } : {}),
          };
        }),
        latestAgentBuild: latest,
        latestMacBuild: latestMac,
      });
    }

    // İzleme: live health of every device in the account (the apps poll it while the screen is open).
    if (req.method === "GET" && url.pathname === "/api/fleet/health") {
      if (!requireRole(principal!, "viewer", res)) return;
      const items = await fleetHealth(principal!.organizationId, {
        devices: async (organizationId) => (await db.query(
          `select id,name,hostname,platform,agent_version,capabilities,root_capable,last_seen_at,created_at,machine_key,
                  operation_journal,${UPDATE_COLUMNS},${PRESENCE_COLUMNS}
             from devices where organization_id=$1 and revoked_at is null order by name, created_at`,
          [organizationId],
        )).rows,
        online: (ids) => deviceRouter.onlineStatuses(ids),
        rttMs: (id) => deviceRouter.rttMs(id),
        snapshot: (deviceId, signal) => deviceRouter.request(deviceId, { kind: "health_snapshot", top: 1 }, undefined, signal),
        now: () => Date.now(),
      });
      // The person's own SSH servers, shared through their computers. Polling
      // is not an AI call: nothing is audited, and only the read-only
      // overview runs.
      const ssh = await sshFleetHealth(`${principal!.organizationId}:${principal!.actor}`, {
        targets: () => listSshTargets(principal!),
        overview: async (targetId) => {
          const out = await sshTargetCall(principal!, "server_overview", {}, targetId, async () => {});
          if (!out.isError) return { ok: true, data: out.data };
          const data = out.data as { error?: string; message?: string };
          return { ok: false, error: String(data?.error ?? data?.message ?? "error") };
        },
        now: () => Date.now(),
      }).catch(() => []);
      // The latest restart or shutdown from WECOMMANDER, while it matters
      // (Yeniden başlatılıyor… / Geri geldi / Dönmedi / Kapatıldı).
      const power = await latestPowerByTarget(alertQuery, principal!.organizationId).catch(() => new Map());
      const now = Date.now();
      return void json(res, 200, {
        items: [...items, ...ssh].map((item) => ({ ...item, powerOperation: cardPower(power.get(item.id), now) })),
        observedAt: new Date().toISOString(),
      });
    }

    // Ayrıntılar (incident-context.ts): the read-only evidence bundle of an
    // alert, a device or a shared SSH server; the same JSON as incident_context.
    const incident = matchIncidentRoute(req.method ?? "", url.pathname);
    if (incident) {
      const reply = await incidentContextFor(principal!, incidentRouteArgs(incident, url.searchParams), {
        query: alertQuery,
        router: deviceRouter,
        userId: (p) => principalUserId(p),
        sshTargets: (p) => listSshTargets(p),
        sshCall: (p) => (tool, args, targetId) => sshTargetCall(p, tool, args, targetId, async () => {}),
      });
      return void json(res, reply.status, reply.body);
    }

    // Geçmiş (metric-history.ts): a device's or SSH server's metric history
    // over a range; the same JSON as metric_history.
    const metrics = matchMetricsRoute(req.method ?? "", url.pathname);
    if (metrics) {
      const reply = await metricHistoryFor(principal!, metricsRouteArgs(metrics, url.searchParams), {
        query: alertQuery,
        sshTargets: (p) => listSshTargets(p),
      });
      return void json(res, reply.status, reply.body);
    }

    // Uç noktalar (endpoint-checks.ts): HTTP, TCP and TLS checks; viewer reads, admin changes.
    if (url.pathname === "/api/endpoint-checks" || url.pathname.startsWith("/api/endpoint-checks/")) {
      const reply = await handleEndpointChecks(req.method || "GET", url, principal!, () => readJson(req), {
        query: alertQuery,
        audit: (p, tool, risk, outcome, detail) => auditControl(p, null, tool, risk, outcome, detail),
        publicTarget: (kind, target) => targetIsPublic(kind, target),
        runCheck: (row) => endpointScheduler.runCheck(row),
        testCheck: (organizationId, input) => endpointScheduler.test(organizationId, input, endpointProbeEnv),
        settle: (row, override) => settleAlerts(row, endpointRecordDeps, override),
      });
      if (reply) return void json(res, reply.status, reply.body);
    }

    // Server-side alerts (alerts-api.ts): list, acknowledge, rules, mutes, preferences.
    if (url.pathname.startsWith("/api/alerts") || url.pathname.startsWith("/api/alert-settings")) {
      const reply = await handleAlerts(req.method || "GET", url, principal!, () => readJson(req), {
        query: alertQuery,
        userId: (p) => principalUserId(p),
        audit: (p, deviceId, tool, risk, outcome, detail) => auditControl(p, deviceId, tool, risk, outcome, detail),
        sampleNow: (options) => alertSampler.runNow(options),
        rollupNow: (options) => rollupMetrics(alertQuery, options),
      });
      if (reply) return void json(res, reply.status, reply.body);
    }

    // Remote agent update from the apps (see fleet.ts for the two routes).
    const updateMatch = /^\/api\/devices\/([0-9a-f-]{36})\/update$/i.exec(url.pathname);
    if (req.method === "POST" && updateMatch) {
      if (!requireRole(principal!, "admin", res)) return;
      const deviceId = updateMatch[1]!.toLowerCase();
      const found = await db.query(
        `select id,name,platform,agent_version,capabilities,root_capable,${UPDATE_COLUMNS} from devices
          where id=$1 and organization_id=$2 and revoked_at is null`,
        [deviceId, principal!.organizationId],
      );
      const device = found.rows[0];
      if (!device) return void json(res, 404, { error: "device_not_found" });
      const reply = await startAgentUpdate(device, principal!.organizationId, principal!.actor,
        (outcome, detail) => auditControl(principal!, deviceId, "device.update", "high", outcome, detail));
      return void json(res, reply.status, reply.body);
    }

    // Süreçler screen in the apps: the device's processes, and ending one.
    // Listing is read-only (viewer). Ending one is the admin's click in the
    // app, which is the approval of that one exact action (as for the update
    // button); the expected start time refuses a PID reused since the list.
    const processesMatch = /^\/api\/devices\/([0-9a-f-]{36})\/processes(\/kill)?$/i.exec(url.pathname);
    if (processesMatch && ((req.method === "GET" && !processesMatch[2]) || (req.method === "POST" && processesMatch[2]))) {
      const killing = Boolean(processesMatch[2]);
      if (!requireRole(principal!, killing ? "admin" : "viewer", res)) return;
      const deviceId = processesMatch[1]!.toLowerCase();
      const found = await db.query<{ capabilities: unknown }>(
        "select capabilities from devices where id=$1 and organization_id=$2 and revoked_at is null",
        [deviceId, principal!.organizationId]);
      if (!found.rowCount) return void json(res, 404, { error: "device_not_found" });
      if (!(await deviceRouter.isOnline(deviceId))) return void json(res, 409, { error: "device_offline" });
      // An older agent ignores the start time and would end whatever now has
      // that PID; such a device has to update its agent first.
      if (killing && !hasCapability(found.rows[0]!.capabilities, "process-kill-start-time")) {
        return void json(res, 422, { ok: false, error: "agent_update_required",
          message: "Bu cihazın ajanı süreç sonlandırmayı güvenle yapamayacak kadar eski. Önce ajanı güncelleyin." });
      }
      const context = { organizationId: principal!.organizationId, actor: principal!.actor };
      if (!killing) {
        try {
          const data = await deviceRouter.request(deviceId, { kind: "process_list" },
            undefined, undefined, undefined, undefined, undefined, context);
          return void json(res, 200, { ...(data as object), observedAt: new Date().toISOString() });
        } catch (error) {
          return void json(res, 422, { ok: false, error: redact(error instanceof Error ? error.message : error) });
        }
      }
      const body = z.object({
        pid: z.number().int().min(2),
        startTime: z.number().int().positive(),
        name: z.string().max(256).optional(),
      }).parse(await readJson(req));
      const action: AgentAction = { kind: "process_kill", pid: body.pid, expectedStartTime: body.startTime };
      const label = `${(body.name ?? "").slice(0, 80)} (pid ${body.pid})`.trim();
      try {
        const data = await deviceRouter.request(deviceId, action, issueApproval(deviceId, action, 60).token,
          undefined, undefined, undefined, undefined, context);
        await auditControl(principal!, deviceId, "app.process_kill", "high", "success", label);
        return void json(res, 200, { ok: true, data });
      } catch (error) {
        const detail = redact(error instanceof Error ? error.message : error);
        await auditControl(principal!, deviceId, "app.process_kill", "high", "error", `${label}: ${detail}`);
        return void json(res, 422, { ok: false, error: detail, ...operationFields(error) });
      }
    }

    // Terminal and Files screens in the apps (device-workspace.ts). The admin
    // working in the app is the person approving each high-risk step.
    const workspace = matchWorkspaceRoute(req.method ?? "", url.pathname);
    if (workspace) {
      if (!requireRole(principal!, workspaceRole(workspace.route), res)) return;
      const { deviceId, route } = workspace;
      const found = await db.query("select 1 from devices where id=$1 and organization_id=$2 and revoked_at is null",
        [deviceId, principal!.organizationId]);
      if (!found.rowCount) return void json(res, 404, { error: "device_not_found" });
      let step;
      try {
        step = workspaceStep(route, url.searchParams, workspaceHasBody(route) ? await readJson(req) : undefined);
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError) return void json(res, 400, { error: "invalid_request" });
        throw error;
      }
      if (!(await deviceRouter.isOnline(deviceId))) return void json(res, 409, { error: "device_offline" });
      const context = { organizationId: principal!.organizationId, actor: principal!.actor };
      const send = (action: AgentAction, token?: string) =>
        deviceRouter.request(deviceId, action, token, undefined, undefined, undefined, undefined, context);
      try {
        if (!step) {
          // Files with no folder chosen yet: the device's allowed folders.
          const policy = await send({ kind: "policy_info" }) as { allowedRoots?: unknown; fileWrites?: unknown };
          return void json(res, 200, {
            path: null, roots: Array.isArray(policy.allowedRoots) ? policy.allowedRoots.map((r) => plainRoot(String(r))) : [],
            fileWrites: policy.fileWrites === "enabled",
          });
        }
        const data = await send(step.action, step.approve ? issueApproval(deviceId, step.action, 60).token : undefined);
        if (step.audit) await auditControl(principal!, deviceId, step.audit, workspaceRisk(step), "success", step.label);
        return void json(res, 200, route.op === "files_read" ? withContentSha256(data) : route.op === "files_list" ? withPlainPaths(data) : data);
      } catch (error) {
        const detail = redact(error instanceof Error ? error.message : error);
        if (step?.audit) await auditControl(principal!, deviceId, step.audit, workspaceRisk(step), "error", `${step.label}: ${detail}`);
        return void json(res, 422, { ok: false, error: detail, ...operationFields(error) });
      }
    }

    // Konteynerler screen in the apps (device-containers.ts): the device's
    // Docker containers, one's logs (masked), and start/stop/restart, where
    // the admin's click is the approval of that one exact action.
    const containers = matchContainerRoute(req.method ?? "", url.pathname);
    if (containers) {
      if (!requireRole(principal!, containerRole(containers.route), res)) return;
      const { deviceId, route } = containers;
      const found = await db.query("select 1 from devices where id=$1 and organization_id=$2 and revoked_at is null",
        [deviceId, principal!.organizationId]);
      if (!found.rowCount) return void json(res, 404, { error: "device_not_found" });
      let step;
      try {
        step = containerStep(route, url.searchParams, route.op === "containers_action" ? await readJson(req) : undefined);
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError) return void json(res, 400, { error: "invalid_request" });
        throw error;
      }
      if (!(await deviceRouter.isOnline(deviceId))) return void json(res, 409, { error: "device_offline" });
      const context = { organizationId: principal!.organizationId, actor: principal!.actor };
      try {
        const data = await deviceRouter.request(deviceId, step.action,
          step.approve ? issueApproval(deviceId, step.action, 60).token : undefined,
          undefined, undefined, undefined, undefined, context);
        if (step.audit) await auditControl(principal!, deviceId, step.audit, "high", "success", step.label);
        if (route.op === "containers_list") {
          return void json(res, 200, { ...(withContainerHealth(data) as object), observedAt: new Date().toISOString() });
        }
        return void json(res, 200, route.op === "containers_logs" ? redactDockerLogs(data) : { ok: true, data });
      } catch (error) {
        const detail = redact(error instanceof Error ? error.message : error);
        if (step.audit) await auditControl(principal!, deviceId, step.audit, "high", "error", `${step.label}: ${detail}`);
        return void json(res, 422, { ok: false, error: detail, ...operationFields(error) });
      }
    }

    // "Bu cihazda kur" (sandboxes.ts): an admin's click starts the fixed
    // sandbox installer on a Windows or macOS device as a background task
    // and is the approval of that one task; the apps then poll its state.
    const sandboxInstall = matchSandboxInstallRoute(req.method ?? "", url.pathname);
    if (sandboxInstall) {
      if (!requireRole(principal!, "admin", res)) return;
      const { deviceId, taskId } = sandboxInstall;
      const found = await db.query<{ platform: string | null; capabilities: unknown }>(
        "select platform,capabilities from devices where id=$1 and organization_id=$2 and revoked_at is null", [deviceId, principal!.organizationId]);
      if (!found.rowCount) return void json(res, 404, { error: "device_not_found" });
      if (!(await deviceRouter.isOnline(deviceId))) return void json(res, 409, { error: "device_offline" });
      const context = { organizationId: principal!.organizationId, actor: principal!.actor };
      if (taskId) {
        try {
          const data = await deviceRouter.request(deviceId, { kind: "task_status", taskId }, undefined,
            undefined, undefined, undefined, undefined, context);
          const progress = sandboxInstallProgress(data);
          return void json(res, 200, { ...progress, output: redactSecrets(progress.output),
            enabled: hasCapability(found.rows[0]!.capabilities, SANDBOX_CAPABILITY) });
        } catch (error) {
          return void json(res, 422, { error: redact(error instanceof Error ? error.message : error) });
        }
      }
      const platform = sandboxInstallPlatform(found.rows[0]!.platform);
      if (!platform) return void json(res, 409, { error: "install_not_supported" });
      if (hasCapability(found.rows[0]!.capabilities, SANDBOX_CAPABILITY)) return void json(res, 409, { error: "already_enabled" });
      const action = sandboxInstallAction(platform, publicBaseUrl);
      try {
        const data = await deviceRouter.request(deviceId, action, issueApproval(deviceId, action, 60).token,
          undefined, undefined, undefined, undefined, context) as { taskId?: string };
        await auditControl(principal!, deviceId, "sandbox.install", "high", "success", platform);
        return void json(res, 202, { taskId: data?.taskId, startedAt: new Date().toISOString() });
      } catch (error) {
        const detail = redact(error instanceof Error ? error.message : error);
        await auditControl(principal!, deviceId, "sandbox.install", "high", "error", `${platform}: ${detail}`);
        return void json(res, 422, { error: detail });
      }
    }

    // Test ortamları screen in the apps (sandboxes.ts): list, disks, create,
    // start, stop, reset and delete; the person's click is the approval of
    // that one action. Plan limits and the workspace's records as for MCP.
    const sandboxRoute = matchSandboxRoute(req.method ?? "", url.pathname);
    if (sandboxRoute) {
      if (!requireRole(principal!, sandboxRouteRole(sandboxRoute.route), res)) return;
      const { deviceId, route } = sandboxRoute;
      const orgId = principal!.organizationId;
      const q = (t: string, v?: unknown[]) => db.query(t, v as unknown[]);
      const found = await db.query<{ capabilities: unknown }>(
        "select capabilities from devices where id=$1 and organization_id=$2 and revoked_at is null", [deviceId, orgId]);
      if (!found.rowCount) return void json(res, 404, { error: "device_not_found" });
      const limits = sandboxLimit(await billingSnapshot(orgId));
      const enabled = hasCapability(found.rows[0]!.capabilities, SANDBOX_CAPABILITY);
      if (route.op === "list" && !enabled) {
        const items = await listSandboxRecords(q, orgId, deviceId);
        const used = (await listSandboxRecords(q, orgId)).length;
        return void json(res, 200, { enabled: false, items, limits: { ...limits, used } });
      }
      if (!enabled) return void json(res, 409, { error: "sandbox_not_enabled" });
      let action: AgentAction;
      try {
        action = sandboxRouteAction(route, route.op === "create" ? await readJson(req) : undefined);
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError) return void json(res, 400, { error: "invalid_request" });
        throw error;
      }
      const pre = await sandboxPrecheck(q, orgId, deviceId, action, async () => limits);
      if ("refused" in pre) return void json(res, pre.refused.error === "sandbox_not_found" ? 404 : 409, pre.refused);
      if (!(await deviceRouter.isOnline(deviceId))) return void json(res, 409, { error: "device_offline" });
      const context = { organizationId: orgId, actor: principal!.actor };
      const risky = actionRisk(action.kind) === "high";
      const label = JSON.stringify(route.op === "create" ? { op: "create", name: (action as { name: string }).name, image: (action as { image: string }).image }
        : { op: route.op, ...("sandboxId" in route ? { sandboxId: route.sandboxId } : {}) });
      try {
        let data = await deviceRouter.request(deviceId, action, risky ? issueApproval(deviceId, action, 60).token : undefined,
          undefined, undefined, undefined, undefined, context);
        await recordSandboxResult(q, orgId, deviceId, principal!.actor, action, data);
        data = await withAutonomy(q, orgId, deviceId, action, data);
        if (route.op !== "list" && route.op !== "storage") await auditControl(principal!, deviceId, "sandbox." + route.op, actionRisk(action.kind), "success", label);
        if (route.op === "list") {
          const used = (await listSandboxRecords(q, orgId)).length;
          return void json(res, 200, { enabled: true, ...(data as object), limits: { ...limits, used }, observedAt: new Date().toISOString() });
        }
        return void json(res, 200, route.op === "storage" ? data : { ok: true, data });
      } catch (error) {
        const detail = redact(error instanceof Error ? error.message : error);
        if (route.op !== "list" && route.op !== "storage") await auditControl(principal!, deviceId, "sandbox." + route.op, actionRisk(action.kind), "error", `${label}: ${detail}`);
        return void json(res, 422, { ok: false, error: detail });
      }
    }

    // Servisler screen in the apps (device-services.ts): the device's
    // services (systemd, Windows SCM or launchd), one's logs (log_query by
    // the device's platform, masked), and start/stop/restart/enable/disable,
    // where the admin's click is the approval of that one exact action.
    const services = matchServiceRoute(req.method ?? "", url.pathname);
    if (services) {
      if (!requireRole(principal!, serviceRole(services.route), res)) return;
      const { deviceId, route } = services;
      const found = await db.query<{ platform: string | null }>(
        "select platform from devices where id=$1 and organization_id=$2 and revoked_at is null",
        [deviceId, principal!.organizationId]);
      if (!found.rowCount) return void json(res, 404, { error: "device_not_found" });
      let step;
      try {
        step = serviceStep(route, url.searchParams, route.op === "services_action" ? await readJson(req) : undefined,
          { platform: found.rows[0]!.platform });
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError) return void json(res, 400, { error: "invalid_request" });
        throw error;
      }
      if (!(await deviceRouter.isOnline(deviceId))) return void json(res, 409, { error: "device_offline" });
      const context = { organizationId: principal!.organizationId, actor: principal!.actor };
      try {
        const data = await deviceRouter.request(deviceId, step.action,
          step.approve ? issueApproval(deviceId, step.action, 60).token : undefined,
          undefined, undefined, undefined, undefined, context);
        if (step.audit) await auditControl(principal!, deviceId, step.audit, "high", "success", step.label);
        if (route.op === "services_list") {
          return void json(res, 200, { ...(data as object), observedAt: new Date().toISOString() });
        }
        return void json(res, 200, route.op === "services_logs" ? maskJournal(data, redactSecrets) : { ok: true, data });
      } catch (error) {
        const detail = redact(error instanceof Error ? error.message : error);
        if (step.audit) await auditControl(principal!, deviceId, step.audit, "high", "error", `${step.label}: ${detail}`);
        return void json(res, 422, { ok: false, error: detail, ...operationFields(error) });
      }
    }

    // Disk cleanup in the apps (device-cleanup.ts): the "Çöz" of a full-disk
    // alert scans the device and cleans the chosen categories; the admin's
    // click is the approval of that one exact cleanup.
    const cleanup = matchCleanupRoute(req.method ?? "", url.pathname);
    if (cleanup) {
      if (!requireRole(principal!, cleanupRole(cleanup.route), res)) return;
      const { deviceId, route } = cleanup;
      const found = await db.query<{ platform: string | null }>(
        "select platform from devices where id=$1 and organization_id=$2 and revoked_at is null",
        [deviceId, principal!.organizationId]);
      if (!found.rowCount) return void json(res, 404, { error: "device_not_found" });
      if (!cleanupSupported(found.rows[0]!.platform)) return void json(res, 422, { ok: false, error: "cleanup_unsupported" });
      let step;
      try {
        step = cleanupStep(route, route.op === "cleanup_run" ? await readJson(req) : undefined);
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError) return void json(res, 400, { error: "invalid_request" });
        throw error;
      }
      if (!(await deviceRouter.isOnline(deviceId))) return void json(res, 409, { error: "device_offline" });
      const context = { organizationId: principal!.organizationId, actor: principal!.actor };
      try {
        const data = await deviceRouter.request(deviceId, step.action,
          step.approve ? issueApproval(deviceId, step.action, 60).token : undefined,
          undefined, undefined, undefined, undefined, context);
        if (step.audit) await auditControl(principal!, deviceId, step.audit, "high", "success", step.label);
        return void json(res, 200, route.op === "cleanup_scan" ? data : { ok: true, data });
      } catch (error) {
        const detail = redact(error instanceof Error ? error.message : error);
        if (step.audit) await auditControl(principal!, deviceId, step.audit, "high", "error", `${step.label}: ${detail}`);
        return void json(res, 422, { ok: false, error: detail, ...operationFields(error) });
      }
    }

    // The same Konteynerler and Servisler screens for the person's shared SSH
    // servers (ssh-app-routes.ts): run on the computer that reaches the server;
    // the admin's click is the approval of that one action.
    const sshApp = matchSshAppRoute(req.method ?? "", url.pathname);
    if (sshApp) {
      if (!requireRole(principal!, sshAppRole(sshApp.route), res)) return;
      const { targetId, route } = sshApp;
      let step;
      try {
        step = sshAppStep(route, url.searchParams, route.op.endsWith("_action") ? await readJson(req) : undefined);
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError) return void json(res, 400, { error: "invalid_request" });
        throw error;
      }
      const audited = step.audit;
      const out = await sshTargetCall(principal!, step.tool, step.args, targetId,
        audited ? (_tool, risk, outcome, detail) =>
          auditControl(principal!, null, audited, risk, outcome, JSON.stringify({ ...detail, label: step.label }))
          : async () => {},
        { appApproved: Boolean(audited) });
      if (out.isError) {
        const data = (out.data ?? {}) as { error?: string; message?: string };
        const code = String(data.error ?? "error");
        const status = code === "target_not_found" ? 404 : code === "forbidden" ? 403 : code === "connector_offline" ? 409 : 422;
        return void json(res, status, { ok: false, error: data.message ?? code, code });
      }
      if (route.op === "containers_list") {
        return void json(res, 200, { ...(withContainerHealth(out.data) as object), observedAt: new Date().toISOString() });
      }
      if (route.op === "services_list") return void json(res, 200, { ...(out.data as object), observedAt: new Date().toISOString() });
      if (route.op === "containers_logs") return void json(res, 200, redactDockerLogs(out.data));
      if (route.op === "services_logs") return void json(res, 200, maskJournal(out.data, redactSecrets));
      return void json(res, 200, { ok: true, data: out.data });
    }

    // Ağ ve güvenlik in the apps (P5c, network-security.ts): listening ports
    // and the firewall, and the security summary (with tls_certificates from
    // the endpoint checks), of a device or a shared SSH server. Read-only.
    const netSec = matchNetworkSecurityRoute(req.method ?? "", url.pathname);
    if (netSec) {
      if (!requireRole(principal!, "viewer", res)) return;
      const orgId = principal!.organizationId;
      const tlsRows = () => loadTlsRows((t, v) => db.query(t, v as unknown[]), orgId);
      let reply;
      if (netSec.scope === "device") {
        const context = { organizationId: orgId, actor: principal!.actor };
        reply = await deviceNetworkSecurity(netSec.op, {
          device: async () => (await db.query<{ name: string; hostname: string; capabilities: unknown }>(
            "select name,hostname,capabilities from devices where id=$1 and organization_id=$2 and revoked_at is null",
            [netSec.id, orgId])).rows[0] ?? null,
          isOnline: () => deviceRouter.isOnline(netSec.id),
          hasCapability,
          request: (kind) => deviceRouter.request(netSec.id, { kind }, undefined, undefined, undefined, undefined, undefined, context),
          tlsRows,
          mask: redactSecrets,
          redactError: (error) => redact(error instanceof Error ? error.message : error),
        });
      } else {
        reply = await sshNetworkSecurity(netSec.op, {
          targetName: async () => (await listSshTargets(principal!)).find((t) => t.target_id === netSec.id)?.name ?? null,
          call: (tool) => sshTargetCall(principal!, tool, {}, netSec.id, async () => {}),
          tlsRows,
          mask: redactSecrets,
        });
      }
      return void json(res, reply.status, reply.body);
    }

    // Terminal and Files screens for the person's shared SSH servers (P1f,
    // ssh-app-routes.ts): the device routes' bodies and answers, run on the
    // computer that reaches the server as the SSH user (never as root). The
    // admin's click is the approval; a server shared read-only refuses
    // changes and the terminal. Reads, polls, keystrokes and resizes are not
    // audited; shell start/stop and file changes are (app.terminal_*, app.fs_*).
    const sshWorkspace = matchSshWorkspaceRoute(req.method ?? "", url.pathname);
    if (sshWorkspace) {
      if (!requireRole(principal!, workspaceRole(sshWorkspace.route), res)) return;
      const { targetId, route } = sshWorkspace;
      let step;
      try {
        step = sshWorkspaceStep(route, url.searchParams, workspaceHasBody(route) ? await readJson(req) : undefined);
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError) return void json(res, 400, { error: "invalid_request" });
        throw error;
      }
      const call = (tool: string, args: Record<string, unknown>, audited: string | null, label: string) =>
        sshTargetCall(principal!, tool, args, targetId,
          audited ? (_tool, risk, outcome, detail) =>
            auditControl(principal!, null, audited, risk, outcome, JSON.stringify({ ...detail, label }))
            : async () => {},
          { appApproved: true, app: true });
      const fail = (data: unknown) => {
        const out = sshWorkspaceError(data as { error?: string; message?: string });
        return void json(res, out.status, out.body);
      };
      if (!step) {
        // Files with no folder chosen yet: the SSH user's home and /.
        const target = (await listSshTargets(principal!)).find((t) => t.target_id === targetId);
        if (!target) return void json(res, 404, { ok: false, error: "target_not_found", code: "target_not_found" });
        const home = await call("fs_stat", { path: "~" }, null, "");
        if (home.isError) return fail(home.data);
        return void json(res, 200, {
          path: null, roots: sshRoots((home.data as { path?: unknown } | null)?.path), fileWrites: target.preset !== "readonly",
        });
      }
      const out = await call(step.tool, step.args, step.audit, step.label);
      if (out.isError) return fail(out.data);
      if (route.op === "files_read") return void json(res, 200, withContentSha256(out.data));
      if (route.op === "files_list") return void json(res, 200, withSshListing(out.data));
      return void json(res, 200, out.data);
    }

    // Restart / shut down (P4, machine-power.ts). GET: the latest operation
    // (viewer). POST: the admin's click in the app, after typing the
    // machine's exact name, is the approval of that one action.
    if (req.method === "POST" && url.pathname === "/api/power/watch-round") {
      if (principal!.authKind !== "control") return void json(res, 403, { error: "forbidden", requiredRole: "control" });
      return void json(res, 200, await powerWatch.runNow());
    }
    const power = matchPowerRoute(req.method ?? "", url.pathname);
    if (power) {
      if (!requireRole(principal!, powerRole(power), res)) return;
      const orgId = principal!.organizationId;
      const { deviceId, targetId } = power;
      let name = "";
      let device: { name: string; capabilities: unknown } | undefined;
      let target: Awaited<ReturnType<typeof listSshTargets>>[number] | undefined;
      if (deviceId) {
        device = (await db.query<{ name: string; capabilities: unknown }>(
          "select name,capabilities from devices where id=$1 and organization_id=$2 and revoked_at is null",
          [deviceId, orgId])).rows[0];
        if (!device) return void json(res, 404, { error: "device_not_found" });
        name = device.name;
      } else {
        target = (await listSshTargets(principal!)).find((t) => t.target_id === targetId);
        if (!target) return void json(res, 404, { error: "target_not_found" });
        name = target.name;
      }
      const scope = deviceId ? { organizationId: orgId, deviceId } : { organizationId: orgId, sshTargetId: targetId };
      if (!power.posting) {
        const latest = await latestPowerOperation(alertQuery, scope);
        return void json(res, 200, { operation: latest ? powerView(latest) : null });
      }
      let raw: unknown;
      try {
        raw = await readJson(req);
      } catch (error) {
        if (error instanceof SyntaxError) return void json(res, 400, { error: "invalid_request" });
        throw error;
      }
      const checked = checkPowerRequest({ body: raw, recordName: name, agent: Boolean(deviceId),
        preset: target?.preset ?? null, capabilities: device?.capabilities });
      const label = checked.ok ? `${checked.body.action} ${name.slice(0, 80)} (${checked.body.delaySeconds} s)` : name.slice(0, 80);
      const audited = (outcome: string, detail: Record<string, unknown> = {}) =>
        auditControl(principal!, deviceId, "app.machine_power", "high", outcome,
          JSON.stringify({ ...(targetId ? { target: targetId } : {}), label, ...detail }));
      if (!checked.ok) {
        if (checked.status !== 400) await audited("denied", { reason: checked.error });
        return void json(res, checked.status, { ok: false, error: checked.error, ...(checked.message ? { message: checked.message } : {}) });
      }
      const body = checked.body;
      if (await pendingPowerOperation(alertQuery, scope)) {
        return void json(res, 409, { ok: false, error: "power_pending" });
      }
      if (deviceId) {
        if (!(await deviceRouter.isOnline(deviceId))) return void json(res, 409, { ok: false, error: "device_offline" });
        const action = powerAction(body, name);
        try {
          const data = await deviceRouter.request(deviceId, action, issueApproval(deviceId, action, 60).token,
            undefined, undefined, undefined, undefined, { organizationId: orgId, actor: principal!.actor });
          const op = await recordPowerOperation(alertQuery, scope, {
            action: body.action, requestedBy: principal!.actor, delaySeconds: body.delaySeconds, result: data,
          });
          await audited("success", { operation: op.id, dryRun: (data as { dryRun?: unknown })?.dryRun === true });
          return void json(res, 200, { ok: true, operation: powerView(op), data });
        } catch (error) {
          const detail = redact(error instanceof Error ? error.message : error);
          await audited("error", { error: detail.slice(0, 200) });
          return void json(res, 422, { ok: false, error: detail, ...operationFields(error) });
        }
      }
      // SSH: through the computer that reaches the server; the call records the operation.
      const out = await sshTargetCall(principal!, "machine_power",
        { action: body.action, confirm_name: body.confirmName, delay_seconds: body.delaySeconds }, targetId!,
        (_tool, _risk, outcome, detail) => audited(outcome, detail as Record<string, unknown>),
        { appApproved: true });
      if (out.isError) {
        const data = (out.data ?? {}) as { error?: string; message?: string };
        const code = String(data.error ?? "error");
        const status = code === "target_not_found" ? 404 : code === "forbidden" || code === "readonly_preset" ? 403
          : code === "connector_offline" || code === "power_pending" ? 409 : 422;
        return void json(res, status, { ok: false, error: code, code, ...(data.message ? { message: data.message } : {}) });
      }
      const latest = await latestPowerOperation(alertQuery, scope);
      return void json(res, 200, { ok: true, operation: latest ? powerView(latest) : null, data: out.data });
    }

    // P6b: "İşlem günlüğü bozuk" → "Günlüğü sıfırla". A person's click in an
    // app (browser session or signed-in app, operator+) is the approval of
    // this one fixed action; never an MCP/OAuth client or an API token, never
    // automatic. The agent refuses it while its journal is intact, moves the
    // corrupt file aside and starts a fresh one (the nonce journal is kept).
    const journalResetMatch = /^\/api\/devices\/([0-9a-f-]{36})\/operation-journal\/reset$/i.exec(url.pathname);
    if (req.method === "POST" && journalResetMatch) {
      if (!requireRole(principal!, "operator", res)) return;
      const deviceId = journalResetMatch[1]!.toLowerCase();
      if (!humanApprover(principal!)) {
        await auditControl(principal!, null, "app.operation_journal_reset", "high", "denied",
          JSON.stringify({ reason: "human_approval_required", authKind: principal!.authKind }));
        return void json(res, 403, { ok: false, error: "human_approval_required" });
      }
      const found = await db.query<{ capabilities: unknown; operation_journal: string | null }>(
        "select capabilities,operation_journal from devices where id=$1 and organization_id=$2 and revoked_at is null",
        [deviceId, principal!.organizationId]);
      const device = found.rows[0];
      if (!device) return void json(res, 404, { ok: false, error: "device_not_found" });
      if (!hasCapability(device.capabilities, "operation-journal-reset")) {
        return void json(res, 409, { ok: false, error: "agent_update_required" });
      }
      if (!(await deviceRouter.isOnline(deviceId))) return void json(res, 409, { ok: false, error: "device_offline" });
      const action: AgentAction = { kind: "operation_journal_reset" };
      try {
        const data = await deviceRouter.request(deviceId, action, issueApproval(deviceId, action, 60).token,
          undefined, undefined, undefined, undefined, { organizationId: principal!.organizationId, actor: principal!.actor });
        await db.query("update devices set operation_journal='ok' where id=$1", [deviceId]);
        const moved = (data as { movedTo?: unknown })?.movedTo;
        await auditControl(principal!, deviceId, "app.operation_journal_reset", "high", "success",
          JSON.stringify({ movedTo: typeof moved === "string" ? moved.slice(0, 200) : null }));
        return void json(res, 200, { ok: true, operationJournal: "ok", movedTo: typeof moved === "string" ? moved : null });
      } catch (error) {
        const detail = redact(error instanceof Error ? error.message : error);
        const intact = /not corrupt/i.test(detail);
        if (intact) await db.query("update devices set operation_journal='ok' where id=$1", [deviceId]);
        await auditControl(principal!, deviceId, "app.operation_journal_reset", "high", intact ? "denied" : "error",
          JSON.stringify({ error: detail.slice(0, 200) }));
        return void json(res, intact ? 409 : 422, { ok: false, error: intact ? "journal_not_corrupt" : detail });
      }
    }

    // The desktop app on that computer says how it was installed (Microsoft Store or
    // not) and, for a Store copy, whether the Store has an update for it.
    const appInfoMatch = /^\/api\/devices\/([0-9a-f-]{36})\/app-info$/i.exec(url.pathname);
    if (req.method === "POST" && appInfoMatch) {
      if (!requireRole(principal!, "viewer", res)) return;
      const body = z.object({ store: z.boolean(), storeUpdateAvailable: z.boolean().nullable().optional() })
        .parse(await readJson(req));
      const updated = await db.query(
        `update devices set app_store=$3, store_update_available=$4,
                store_checked_at=case when $3 then now() else null end
          where id=$1 and organization_id=$2 and revoked_at is null`,
        [appInfoMatch[1]!.toLowerCase(), principal!.organizationId, body.store,
          body.store ? body.storeUpdateAvailable ?? null : null],
      );
      return void json(res, 200, { ok: true, recorded: (updated.rowCount ?? 0) > 0 });
    }

    // The desktop app on that computer reports how its own update is going.
    const progressMatch = /^\/api\/devices\/([0-9a-f-]{36})\/update-progress$/i.exec(url.pathname);
    if (req.method === "POST" && progressMatch) {
      if (!requireRole(principal!, "viewer", res)) return;
      const report = appReport(z.object({
        stage: z.string().max(40), percent: z.number().optional(), message: z.string().max(500).optional(),
      }).parse(await readJson(req)));
      if (!report) return void json(res, 400, { error: "invalid_stage" });
      const updated = await db.query<{ id: string; name: string | null; previous: string | null }>(
        `with previous as (select update_stage from devices where id=$1)
         update devices set update_stage=$3, update_percent=$4, update_message=$5, update_progress_at=now()
          where id=$1 and organization_id=$2 and revoked_at is null
            and update_stage in ('waiting_app','downloading','installing','restarting')
          returning id, name, (select update_stage from previous) as previous`,
        [progressMatch[1]!.toLowerCase(), principal!.organizationId, report.stage, report.percent, report.message],
      );
      const changed = updated.rows[0];
      // Canlı Akış: one line per new stage (not per percent).
      if (changed && changed.previous !== report.stage) {
        publishUpdateLine(principal!.organizationId, changed, report.stage,
          { actor: principal!.actor, detail: report.stage === "failed" ? report.message : null, percent: report.percent });
      }
      return void json(res, 200, { ok: true, recorded: (updated.rowCount ?? 0) > 0 });
    }

    // Canlı Akış: what the AI is doing right now, line by line (long poll; live-activity.ts).
    if (req.method === "GET" && url.pathname === "/api/live/activity") {
      if (!requireRole(principal!, "admin", res)) return;
      const after = Math.max(0, Math.floor(Number(url.searchParams.get("after") ?? 0)) || 0);
      const waitMs = url.searchParams.get("wait") === "1" ? 25_000 : 0;
      const result = await readLive(principal!.organizationId, after, 200, waitMs);
      return void json(res, 200, result);
    }

    // Sandboxes (sandboxes.ts): the workspace's records for the apps, and a
    // person's choice of a sandbox's autonomy. Only an admin in an app (a
    // browser or app session, never an API token or MCP) may let AI run
    // commands inside a sandbox without a per-call approval.
    if (req.method === "GET" && url.pathname === "/api/sandboxes") {
      if (!requireRole(principal!, "viewer", res)) return;
      const deviceId = url.searchParams.get("deviceId") || undefined;
      if (deviceId && !/^[0-9a-f-]{36}$/i.test(deviceId)) return void json(res, 400, { error: "invalid_device_id" });
      const items = await listSandboxRecords((t, v) => db.query(t, v as unknown[]), principal!.organizationId, deviceId);
      const limits = sandboxLimit(await billingSnapshot(principal!.organizationId));
      return void json(res, 200, { items, limits: { count: limits.count, diskGb: limits.diskGb, used: items.length } });
    }
    const sandboxAutonomyMatch = url.pathname.match(/^\/api\/sandboxes\/([0-9a-f-]{36})\/autonomy$/i);
    if (req.method === "PUT" && sandboxAutonomyMatch) {
      if (!requireRole(principal!, "admin", res)) return;
      if (!canChangePermissions(principal!)) return void json(res, 403, { error: "browser_session_required" });
      const body = z.object({ autonomy: z.enum(["ask", "inside_sandbox"]) }).parse(await readJson(req));
      const item = await setSandboxAutonomy((t, v) => db.query(t, v as unknown[]), principal!.organizationId, sandboxAutonomyMatch[1]!, body.autonomy);
      if (!item) return void json(res, 404, { error: "sandbox_not_found" });
      await auditControl(principal!, item.device_id, "sandbox.autonomy", "high", "success",
        JSON.stringify({ sandboxId: item.id, autonomy: item.autonomy }));
      return void json(res, 200, { item });
    }

    // Per-device trust level. Only an admin browser session may change it;
    // "full" (no per-call approval) also needs the current password, can be
    // time-limited and e-mails every admin/owner.
    const trustMatch = url.pathname.match(/^\/api\/devices\/([0-9a-f-]{36})\/trust$/i);
    if (req.method === "PUT" && trustMatch) {
      if (!requireRole(principal!, "admin", res)) return;
      if (!canChangePermissions(principal!)) {
        return void json(res, 403, { error: "browser_session_required" });
      }
      const body = z.object({
        level: z.enum(["strict", "standard", "full"]),
        minutes: z.number().int().min(5).max(7 * 24 * 60).optional(),
        currentPassword: z.string().min(1).max(256).optional(),
      }).parse(await readJson(req));
      const currentTrust = await db.query<{ trust_level: keyof typeof TRUST_ORDER }>(
        `select case when trust_level='full' and trust_full_until is not null and trust_full_until<=now()
                     then 'standard' else trust_level end as trust_level
           from devices where id=$1 and organization_id=$2 and revoked_at is null`,
        [trustMatch[1], principal!.organizationId]);
      if (!currentTrust.rowCount) return void json(res, 404, { error: "device_not_found" });
      if (trustRaiseNeedsPassword(principal!, currentTrust.rows[0]!.trust_level, body.level)
        && !(await reauthenticated(principal!.userId!, body.currentPassword))) {
        return void json(res, 403, { error: "reauthentication_failed" });
      }
      const updated = await db.query<{ name: string; trust_level: string; trust_full_until: Date | null; run_as: "user" | "root" }>(
        `update devices set trust_level=$3,
                trust_full_until=case when $3='full' and $4::int is not null then now()+($4::int*interval '1 minute') else null end
          where id=$1 and organization_id=$2 and revoked_at is null
          returning name,trust_level,trust_full_until,run_as`,
        [trustMatch[1], principal!.organizationId, body.level, body.minutes ?? null],
      );
      if (!updated.rowCount) return void json(res, 404, { error: "device_not_found" });
      const item = updated.rows[0]!;
      await auditControl(principal!, trustMatch[1]!, "device.trust_level", "high", "success",
        JSON.stringify({ level: item.trust_level, until: item.trust_full_until, runAs: item.run_as }));
      if (item.trust_level === "full") {
        notifyTrustChange(principal!.organizationId, item.name, principal!.email || principal!.actor, item.trust_full_until, item.run_as)
          .catch(() => undefined);
      }
      return void json(res, 200, { item });
    }

    // Run as root (docs/AI_PERMISSIONS.md). Two keys: the machine owner
    // allows root on the machine (install-linux.sh --allow-root, reported as
    // root_capable) and an admin turns it on here, in a browser session with
    // the current password, like full trust. Switching back to user needs
    // no password.
    const runAsMatch = url.pathname.match(/^\/api\/devices\/([0-9a-f-]{36})\/run-as$/i);
    if (req.method === "PUT" && runAsMatch) {
      if (!requireRole(principal!, "admin", res)) return;
      if (!canChangePermissions(principal!)) {
        return void json(res, 403, { error: "browser_session_required" });
      }
      const body = z.object({
        runAs: z.enum(["user", "root"]),
        currentPassword: z.string().min(1).max(256).optional(),
      }).parse(await readJson(req));
      if (body.runAs === "root" && !(await reauthenticated(principal!.userId!, body.currentPassword))) {
        return void json(res, 403, { error: "reauthentication_failed" });
      }
      const current = await db.query<{ root_capable: boolean }>(
        "select root_capable from devices where id=$1 and organization_id=$2 and revoked_at is null",
        [runAsMatch[1], principal!.organizationId]);
      if (!current.rowCount) return void json(res, 404, { error: "device_not_found" });
      if (body.runAs === "root" && !current.rows[0]!.root_capable) {
        await auditControl(principal!, runAsMatch[1]!, "device.run_as", "high", "denied",
          JSON.stringify({ runAs: "root", reason: "device_not_root_capable" }));
        return void json(res, 409, {
          error: "device_not_root_capable",
          message: "This device's agent does not allow root. The person on that machine must first run: " + ROOT_INSTALL_COMMAND,
          installCommand: ROOT_INSTALL_COMMAND,
        });
      }
      const updated = await db.query<{ name: string; run_as: "user" | "root"; previous: string }>(
        `with previous as (select run_as from devices where id=$1 and organization_id=$2)
         update devices set run_as=$3
          where id=$1 and organization_id=$2 and revoked_at is null and ($3='user' or root_capable)
          returning name,run_as,(select run_as from previous) as previous`,
        [runAsMatch[1], principal!.organizationId, body.runAs]);
      if (!updated.rowCount) return void json(res, 409, { error: "device_not_root_capable", installCommand: ROOT_INSTALL_COMMAND });
      const item = updated.rows[0]!;
      await auditControl(principal!, runAsMatch[1]!, "device.run_as", "high", "success",
        JSON.stringify({ runAs: item.run_as, previous: item.previous }));
      if (item.previous !== item.run_as) {
        notifyPermissionChange(principal!.organizationId, item.name, principal!.email || principal!.actor, { runAs: item.run_as })
          .catch(() => undefined);
      }
      return void json(res, 200, { item: { run_as: item.run_as } });
    }

    // Safety net: a short hard-deny list (safety-net.ts), on by default.
    // Weakening it (off, or allowing shutdown/reboot) needs an admin browser
    // session and the current password; it is audited and mailed.
    const safetyMatch = url.pathname.match(/^\/api\/devices\/([0-9a-f-]{36})\/safety-net$/i);
    if (req.method === "PUT" && safetyMatch) {
      if (!requireRole(principal!, "admin", res)) return;
      if (!canChangePermissions(principal!)) {
        return void json(res, 403, { error: "browser_session_required" });
      }
      const body = z.object({
        enabled: z.boolean(),
        allowPower: z.boolean().optional(),
        currentPassword: z.string().min(1).max(256).optional(),
      }).parse(await readJson(req));
      const current = await db.query<{ safety_net: boolean; safety_net_allow_power: boolean }>(
        "select safety_net,safety_net_allow_power from devices where id=$1 and organization_id=$2 and revoked_at is null",
        [safetyMatch[1], principal!.organizationId]);
      if (!current.rowCount) return void json(res, 404, { error: "device_not_found" });
      const before = current.rows[0]!;
      const allowPower = body.allowPower ?? before.safety_net_allow_power;
      const weakens = (!body.enabled && before.safety_net) || (allowPower && !before.safety_net_allow_power);
      if (weakens && !(await reauthenticated(principal!.userId!, body.currentPassword))) {
        return void json(res, 403, { error: "reauthentication_failed" });
      }
      const updated = await db.query<{ name: string; safety_net: boolean; safety_net_allow_power: boolean }>(
        `update devices set safety_net=$3, safety_net_allow_power=$4
          where id=$1 and organization_id=$2 and revoked_at is null
          returning name,safety_net,safety_net_allow_power`,
        [safetyMatch[1], principal!.organizationId, body.enabled, allowPower]);
      if (!updated.rowCount) return void json(res, 404, { error: "device_not_found" });
      const item = updated.rows[0]!;
      await auditControl(principal!, safetyMatch[1]!, "device.safety_net", "high", "success",
        JSON.stringify({ enabled: item.safety_net, allowPower: item.safety_net_allow_power,
          previous: { enabled: before.safety_net, allowPower: before.safety_net_allow_power } }));
      const change: { safetyNet?: boolean; allowPower?: boolean } = {};
      if (item.safety_net !== before.safety_net) change.safetyNet = item.safety_net;
      if (item.safety_net_allow_power && !before.safety_net_allow_power) change.allowPower = true;
      if (Object.keys(change).length) {
        notifyPermissionChange(principal!.organizationId, item.name, principal!.email || principal!.actor, change)
          .catch(() => undefined);
      }
      return void json(res, 200, { item: { safety_net: item.safety_net, safety_net_allow_power: item.safety_net_allow_power } });
    }

    // AI permissions of SSH targets (Hybrid Access; docs/AI_PERMISSIONS.md):
    // the same trust / run as / safety net / allowlist as agent devices, with
    // the same rules (admin browser session, current password to widen,
    // audit, e-mail to admins). SSH targets are personal: only the owner of
    // the computer they go through sees or changes them. run_as root needs
    // the computer's own sudo setting for that host (two keys).
    if (url.pathname === "/api/ssh-targets" && req.method === "GET") {
      if (!requireRole(principal!, "viewer", res)) return;
      const items = (await ownSshTargets(principal!)).map(({ host_id: _host, ...rest }) => rest);
      return void json(res, 200, { items });
    }
    const sshTargetMatch = url.pathname.match(/^\/api\/ssh-targets\/(ssh-[0-9a-f]{24})\/(trust|run-as|safety-net|command-allowlist)(?:\/([0-9a-f-]{36}))?$/);
    if (sshTargetMatch) {
      if (!requireRole(principal!, "admin", res)) return;
      const targetId = sshTargetMatch[1]!;
      const what = sshTargetMatch[2]!;
      const entryId = sshTargetMatch[3];
      // Changes: a browser session, or the signed-in desktop app for trust,
      // run as and the safety net (widening always needs the password there).
      // The command allowlist: a browser session or the signed-in app, no
      // password needed (currentPassword from older apps is ignored). Never an
      // AI client or API key.
      if (req.method !== "GET" && !canChangePermissions(principal!)) {
        return void json(res, 403, { error: "browser_session_required" });
      }
      const target = (await ownSshTargets(principal!)).find((t) => t.target_id === targetId);
      if (!target) return void json(res, 404, { error: "target_not_found" });
      const userId = principal!.userId ?? "";
      const label = `${target.name} (SSH · ${target.center_name})`;
      const where = { target: target.target_id, targetLabel: target.name, centerId: target.center_id };
      const key = [principal!.organizationId, target.center_id, target.host_id];
      if (what === "command-allowlist" && req.method === "GET" && !entryId) {
        const rows = await db.query(
          `select id,pattern,created_by,created_at from connector_target_command_allowlist
            where organization_id=$1 and center_id=$2 and host_id=$3 order by created_at`, key);
        return void json(res, 200, { items: rows.rows });
      }
      if (what === "command-allowlist") {
        if (req.method === "DELETE") {
          const allowed = allowlistChangeAllowed(principal!);
          if (allowed !== "ok") return void json(res, 403, { error: allowed });
        }
        if (req.method === "POST" && !entryId) {
          const body = z.object({ pattern: z.string().max(512), currentPassword: z.string().max(256).optional() })
            .parse(await readJson(req));
          const allowed = allowlistChangeAllowed(principal!);
          if (allowed !== "ok") return void json(res, 403, { error: allowed });
          const pattern = normalizePattern(body.pattern);
          if (!pattern) return void json(res, 400, { error: "pattern_not_allowed" });
          const count = await db.query<{ n: number }>(
            "select count(*)::int as n from connector_target_command_allowlist where center_id=$1 and host_id=$2",
            [target.center_id, target.host_id]);
          if ((count.rows[0]?.n ?? 0) >= MAX_ALLOWLIST_ENTRIES) return void json(res, 409, { error: "allowlist_full" });
          const inserted = await db.query(
            `insert into connector_target_command_allowlist(organization_id,center_id,host_id,pattern,created_by)
             values($1,$2,$3,$4,$5) on conflict(center_id,host_id,pattern) do nothing
             returning id,pattern,created_by,created_at`,
            [...key, pattern, principal!.actor]);
          if (!inserted.rowCount) return void json(res, 409, { error: "pattern_exists" });
          await auditControl(principal!, null, "ssh_command_allowlist.add", "high", "success", JSON.stringify({ ...where, pattern }));
          return void json(res, 201, { item: inserted.rows[0] });
        }
        if (req.method === "DELETE" && entryId) {
          const removed = await db.query<{ pattern: string }>(
            `delete from connector_target_command_allowlist
              where id=$4 and organization_id=$1 and center_id=$2 and host_id=$3 returning pattern`,
            [...key, entryId]);
          if (!removed.rowCount) return void json(res, 404, { error: "allowlist_entry_not_found" });
          await auditControl(principal!, null, "ssh_command_allowlist.remove", "high", "success",
            JSON.stringify({ ...where, pattern: removed.rows[0]!.pattern }));
          return void json(res, 200, { ok: true });
        }
        return void json(res, 405, { error: "method_not_allowed" });
      }
      if (req.method !== "PUT" || entryId) return void json(res, 405, { error: "method_not_allowed" });
      if (what === "trust") {
        const body = z.object({
          level: z.enum(["strict", "standard", "full"]),
          minutes: z.number().int().min(5).max(7 * 24 * 60).optional(),
          currentPassword: z.string().min(1).max(256).optional(),
        }).parse(await readJson(req));
        const fromLevel = (target.trust_level ?? "strict") as keyof typeof TRUST_ORDER;
        if (trustRaiseNeedsPassword(principal!, fromLevel, body.level) && !(await reauthenticated(userId, body.currentPassword))) {
          return void json(res, 403, { error: "reauthentication_failed" });
        }
        const updated = await db.query<{ trust_level: string; trust_full_until: Date | null; run_as: "user" | "root" }>(
          `update connector_targets set trust_level=$4,updated_at=now(),
                  trust_full_until=case when $4='full' and $5::int is not null then now()+($5::int*interval '1 minute') else null end
            where organization_id=$1 and center_id=$2 and host_id=$3
            returning trust_level,trust_full_until,run_as`,
          [...key, body.level, body.minutes ?? null]);
        if (!updated.rowCount) return void json(res, 404, { error: "target_not_found" });
        const item = updated.rows[0]!;
        await auditControl(principal!, null, "ssh_target.trust_level", "high", "success",
          JSON.stringify({ ...where, level: item.trust_level, until: item.trust_full_until, runAs: item.run_as }));
        if (item.trust_level === "full") {
          notifyTrustChange(principal!.organizationId, label, principal!.email || principal!.actor, item.trust_full_until, item.run_as)
            .catch(() => undefined);
        }
        return void json(res, 200, { item });
      }
      if (what === "run-as") {
        const body = z.object({
          runAs: z.enum(["user", "root"]),
          currentPassword: z.string().min(1).max(256).optional(),
        }).parse(await readJson(req));
        if (body.runAs === "root" && !(await reauthenticated(userId, body.currentPassword))) {
          return void json(res, 403, { error: "reauthentication_failed" });
        }
        if (body.runAs === "root" && target.sudo !== "sudoers") {
          await auditControl(principal!, null, "ssh_target.run_as", "high", "denied",
            JSON.stringify({ ...where, runAs: "root", reason: "target_not_root_capable" }));
          return void json(res, 409, {
            error: "target_not_root_capable",
            message: "The computer that reaches this server does not allow sudo for AI on it. On that computer: WECOMMANDER → this server → AI access → sudo: allowed (sudoers), then try again.",
          });
        }
        const updated = await db.query<{ run_as: "user" | "root"; previous: string }>(
          `with previous as (select run_as from connector_targets where organization_id=$1 and center_id=$2 and host_id=$3)
           update connector_targets set run_as=$4,updated_at=now()
            where organization_id=$1 and center_id=$2 and host_id=$3 and ($4='user' or sudo='sudoers')
            returning run_as,(select run_as from previous) as previous`,
          [...key, body.runAs]);
        if (!updated.rowCount) return void json(res, 409, { error: "target_not_root_capable" });
        const item = updated.rows[0]!;
        await auditControl(principal!, null, "ssh_target.run_as", "high", "success",
          JSON.stringify({ ...where, runAs: item.run_as, previous: item.previous }));
        if (item.previous !== item.run_as) {
          notifyPermissionChange(principal!.organizationId, label, principal!.email || principal!.actor, { runAs: item.run_as })
            .catch(() => undefined);
        }
        return void json(res, 200, { item: { run_as: item.run_as } });
      }
      // safety-net
      const body = z.object({
        enabled: z.boolean(),
        allowPower: z.boolean().optional(),
        currentPassword: z.string().min(1).max(256).optional(),
      }).parse(await readJson(req));
      const before = { safety_net: target.safety_net !== false, safety_net_allow_power: target.safety_net_allow_power === true };
      const allowPower = body.allowPower ?? before.safety_net_allow_power;
      const weakens = (!body.enabled && before.safety_net) || (allowPower && !before.safety_net_allow_power);
      if (weakens && !(await reauthenticated(userId, body.currentPassword))) {
        return void json(res, 403, { error: "reauthentication_failed" });
      }
      const updated = await db.query<{ safety_net: boolean; safety_net_allow_power: boolean }>(
        `update connector_targets set safety_net=$4,safety_net_allow_power=$5,updated_at=now()
          where organization_id=$1 and center_id=$2 and host_id=$3
          returning safety_net,safety_net_allow_power`,
        [...key, body.enabled, allowPower]);
      if (!updated.rowCount) return void json(res, 404, { error: "target_not_found" });
      const item = updated.rows[0]!;
      await auditControl(principal!, null, "ssh_target.safety_net", "high", "success",
        JSON.stringify({ ...where, enabled: item.safety_net, allowPower: item.safety_net_allow_power,
          previous: { enabled: before.safety_net, allowPower: before.safety_net_allow_power } }));
      const change: { safetyNet?: boolean; allowPower?: boolean } = {};
      if (item.safety_net !== before.safety_net) change.safetyNet = item.safety_net;
      if (item.safety_net_allow_power && !before.safety_net_allow_power) change.allowPower = true;
      if (Object.keys(change).length) {
        notifyPermissionChange(principal!.organizationId, label, principal!.email || principal!.actor, change)
          .catch(() => undefined);
      }
      return void json(res, 200, { item });
    }

    // Autonomous mode: full trust for all (or the listed) devices at once,
    // for a time or indefinitely, and a one-click stop. Same rules as the
    // per-device route: admin browser session only (never an API token, so
    // no AI client can switch its own approvals off); enabling needs the
    // current password and mails every admin/owner; stopping needs neither.
    if (url.pathname === "/api/trust/autonomy" && (req.method === "GET" || req.method === "POST")) {
      if (!requireRole(principal!, "admin", res)) return;
      if (req.method === "GET") {
        const active = await db.query(
          `select id,name,trust_full_until from devices
            where organization_id=$1 and revoked_at is null and trust_level='full'
              and (trust_full_until is null or trust_full_until>now()) order by name`,
          [principal!.organizationId]);
        return void json(res, 200, { items: active.rows });
      }
      // Browser session or the user's Management Center; never an API token.
      if ((principal!.authKind !== "session" && principal!.authKind !== "center") || !principal!.userId) {
        return void json(res, 403, { error: "browser_session_required" });
      }
      const body = z.object({
        enable: z.boolean(),
        minutes: z.number().int().min(5).max(30 * 24 * 60).nullable().optional(),
        deviceIds: z.array(z.string().uuid()).min(1).max(500).optional(),
        currentPassword: z.string().min(1).max(256).optional(),
      }).parse(await readJson(req));
      if (body.enable) {
        const me = await db.query<{ password_hash: string }>(
          "select password_hash from users where id=$1 and disabled_at is null", [principal!.userId]);
        if (!body.currentPassword || !me.rows[0] || !(await verifyPassword(body.currentPassword, me.rows[0].password_hash))) {
          return void json(res, 403, { error: "reauthentication_failed" });
        }
      }
      const changed = await db.query<{ id: string; name: string; trust_level: string; trust_full_until: Date | null }>(
        body.enable
          ? `update devices set trust_level='full',
                    trust_full_until=case when $3::int is not null then now()+($3::int*interval '1 minute') else null end
              where organization_id=$1 and revoked_at is null and ($2::uuid[] is null or id=any($2::uuid[]))
              returning id,name,trust_level,trust_full_until`
          : `update devices set trust_level='standard', trust_full_until=null
              where organization_id=$1 and revoked_at is null and trust_level='full'
                and ($2::uuid[] is null or id=any($2::uuid[]))
              returning id,name,trust_level,trust_full_until`,
        body.enable
          ? [principal!.organizationId, body.deviceIds ?? null, body.minutes ?? null]
          : [principal!.organizationId, body.deviceIds ?? null],
      );
      for (const item of changed.rows) {
        await auditControl(principal!, item.id, "device.trust_level", "high", "success",
          JSON.stringify({ level: item.trust_level, until: item.trust_full_until, autonomy: body.enable ? "start" : "stop" }));
      }
      if (body.enable && changed.rows.length) {
        notifyAutonomy(principal!.organizationId, "started", changed.rows.map((r) => r.name),
          principal!.email || principal!.actor, changed.rows[0]!.trust_full_until).catch(() => undefined);
      }
      return void json(res, 200, { items: changed.rows });
    }

    const disconnectMatch = url.pathname.match(/^\/api\/devices\/([0-9a-f-]{36})\/disconnect$/i);
    if (req.method === "POST" && disconnectMatch) {
      if (!requireRole(principal!, "operator", res)) return;
      const deviceId = disconnectMatch[1]!;
      const orgId = principal!.organizationId;
      const exists = await db.query(
        "select 1 from devices where id=$1 and organization_id=$2 and revoked_at is null",
        [deviceId, orgId],
      );
      if (!exists.rowCount) return void json(res, 404, { error: "device_not_found" });
      const disconnected = await deviceRouter.disconnect(deviceId);
      return void json(res, 200, { ok: true, disconnected });
    }

    const deviceMatch = url.pathname.match(/^\/api\/devices\/([0-9a-f-]{36})$/i);
    if (req.method === "PATCH" && deviceMatch) {
      if (!requireRole(principal!, "admin", res)) return;
      const deviceId = deviceMatch[1]!;
      const body = z.object({ name: z.string().trim().min(1).max(120) }).parse(await readJson(req));
      const orgId = principal!.organizationId;
      const updated = await db.query(
        "update devices set name=$3 where id=$1 and organization_id=$2 and revoked_at is null returning id,name",
        [deviceId, orgId, body.name],
      );
      if (!updated.rowCount) return void json(res, 404, { error: "device_not_found" });
      await auditControl(principal!, deviceId, "device.rename", "medium", "success", JSON.stringify({ name: body.name }));
      return void json(res, 200, { item: updated.rows[0] });
    }

    // Permanently delete an already revoked device (admin browser session).
    // Audit history is kept; approvals and allowlist entries cascade.
    const deleteMatch = url.pathname.match(/^\/api\/devices\/([0-9a-f-]{36})$/i);
    if (req.method === "DELETE" && deleteMatch) {
      if (!requireRole(principal!, "admin", res)) return;
      if (principal!.authKind !== "session") return void json(res, 403, { error: "browser_session_required" });
      const removed = await db.query(
        "delete from devices where id=$1 and organization_id=$2 and revoked_at is not null returning name",
        [deleteMatch[1], principal!.organizationId],
      );
      if (!removed.rowCount) {
        const exists = await db.query("select revoked_at from devices where id=$1 and organization_id=$2",
          [deleteMatch[1], principal!.organizationId]);
        return void json(res, exists.rowCount ? 409 : 404, { error: exists.rowCount ? "revoke_before_delete" : "device_not_found" });
      }
      await auditControl(principal!, null, "device.delete", "high", "success",
        JSON.stringify({ deviceId: deleteMatch[1], name: removed.rows[0].name }));
      return void json(res, 200, { ok: true });
    }

    const revokeMatch = url.pathname.match(/^\/api\/devices\/([0-9a-f-]{36})\/revoke$/i);
    if (req.method === "POST" && revokeMatch) {
      if (!requireRole(principal!, "admin", res)) return;
      const deviceId = revokeMatch[1]!;
      // From an app (center token) only a record that is not connected: the
      // apps offer it for an old record of a re-enrolled machine. The web
      // dashboard (browser session) and API tokens may revoke any device.
      if (principal!.authKind === "center" && (await deviceRouter.isOnline(deviceId))) {
        return void json(res, 409, { error: "device_online" });
      }
      const revoked = await revokeDevice(principal!, deviceId,
        principal!.authKind === "center" ? { via: "app" } : null);
      if (!revoked) return void json(res, 404, { error: "device_not_found" });
      return void json(res, 200, { ok: true, item: revoked });
    }

    // Per-device allowlist of routine commands that skip per-call approval.
    // Reading needs admin; changing it needs an admin browser session or the
    // signed-in app (no password), so an AI client or automation token can
    // never widen its own permissions.
    const allowlistMatchRoute = url.pathname.match(
      /^\/api\/devices\/([0-9a-f-]{36})\/command-allowlist(?:\/([0-9a-f-]{36}))?$/i,
    );
    if (allowlistMatchRoute) {
      if (!requireRole(principal!, "admin", res)) return;
      const deviceId = allowlistMatchRoute[1]!;
      const entryId = allowlistMatchRoute[2];
      const device = await db.query(
        "select 1 from devices where id=$1 and organization_id=$2 and revoked_at is null",
        [deviceId, principal!.organizationId],
      );
      if (!device.rowCount) return void json(res, 404, { error: "device_not_found" });
      if (req.method !== "GET" && !canChangePermissions(principal!)) {
        return void json(res, 403, { error: "browser_session_required" });
      }
      if (req.method === "GET" && !entryId) {
        const rows = await db.query(
          "select id,pattern,created_by,created_at from device_command_allowlist where organization_id=$1 and device_id=$2 order by created_at",
          [principal!.organizationId, deviceId],
        );
        return void json(res, 200, { items: rows.rows });
      }
      if (req.method === "DELETE") {
        const allowed = allowlistChangeAllowed(principal!);
        if (allowed !== "ok") return void json(res, 403, { error: allowed });
      }
      if (req.method === "POST" && !entryId) {
        const body = z.object({ pattern: z.string().max(512), currentPassword: z.string().max(256).optional() })
          .parse(await readJson(req));
        const allowed = allowlistChangeAllowed(principal!);
        if (allowed !== "ok") return void json(res, 403, { error: allowed });
        const pattern = normalizePattern(body.pattern);
        if (!pattern) return void json(res, 400, { error: "pattern_not_allowed" });
        const count = await db.query<{ n: number }>(
          "select count(*)::int as n from device_command_allowlist where device_id=$1", [deviceId],
        );
        if ((count.rows[0]?.n ?? 0) >= MAX_ALLOWLIST_ENTRIES) {
          return void json(res, 409, { error: "allowlist_full" });
        }
        const inserted = await db.query(
          `insert into device_command_allowlist(organization_id,device_id,pattern,created_by)
           values($1,$2,$3,$4) on conflict(device_id,pattern) do nothing
           returning id,pattern,created_by,created_at`,
          [principal!.organizationId, deviceId, pattern, principal!.actor],
        );
        if (!inserted.rowCount) return void json(res, 409, { error: "pattern_exists" });
        await auditControl(principal!, deviceId, "command_allowlist.add", "high", "success", JSON.stringify({ pattern }));
        return void json(res, 201, { item: inserted.rows[0] });
      }
      if (req.method === "DELETE" && entryId) {
        const removed = await db.query(
          "delete from device_command_allowlist where id=$1 and device_id=$2 and organization_id=$3 returning pattern",
          [entryId, deviceId, principal!.organizationId],
        );
        if (!removed.rowCount) return void json(res, 404, { error: "allowlist_entry_not_found" });
        await auditControl(principal!, deviceId, "command_allowlist.remove", "high", "success",
          JSON.stringify({ pattern: removed.rows[0].pattern }));
        return void json(res, 200, { ok: true });
      }
      return void json(res, 405, { error: "method_not_allowed" });
    }

    if (req.method === "GET" && url.pathname === "/api/approval-requests") {
      if (!requireRole(principal!, "admin", res)) return;
      const parsedStatus = z
        .enum(["pending", "approved", "denied", "consumed", "expired"])
        .safeParse(url.searchParams.get("status") || "pending");
      if (!parsedStatus.success) {
        return void json(res, 400, { error: "invalid_status" });
      }
      const limit = queryLimit(url, 100, 200);
      // SSH target requests (Hybrid Access H3) are personal: only the owner of
      // the computer sees them. device_id is '' for them (older apps expect a string).
      const result = await db.query(
        `select r.id,coalesce(r.device_id::text,'') as device_id,r.requested_by,r.action_kind,r.action,r.status,r.expires_at,
                r.decided_by,r.decided_at,r.consumed_at,r.created_at,
                case when r.center_id is null then 'agent' else 'ssh' end as target_kind,r.target_id,r.target_label
           from approval_requests r
           left join management_centers c on c.id=r.center_id
          where r.organization_id=$1 and r.status=$2
            and ($2<>'pending' or r.expires_at>now())
            and (r.center_id is null or c.user_id is not distinct from $4::uuid)
          order by r.created_at desc
          limit $3`,
        [principal!.organizationId, parsedStatus.data, limit, principal!.userId ?? null],
      );
      return void json(res, 200, { items: result.rows });
    }

    // One request's outcome, so a Management Center can tell its user that a
    // request it showed was decided elsewhere (another center or the panel).
    const approvalItemMatch = url.pathname.match(/^\/api\/approval-requests\/([0-9a-f-]{36})$/i);
    if (req.method === "GET" && approvalItemMatch) {
      if (!requireRole(principal!, "admin", res)) return;
      const found = await db.query<{
        id: string; device_id: string; action_kind: string; status: string; expires_at: Date;
        decided_at: Date | null; decided_by: string | null; decided_center_id: string | null;
        center_name: string | null; center_platform: string | null;
      }>(
        `select r.id,coalesce(r.device_id::text,'') as device_id,r.action_kind,r.status,r.expires_at,r.decided_at,r.decided_by,
                r.decided_center_id,c.name as center_name,c.platform as center_platform
           from approval_requests r
           left join management_centers c on c.id=r.decided_center_id
           left join management_centers owner on owner.id=r.center_id
          where r.id=$1 and r.organization_id=$2
            and (r.center_id is null or owner.user_id is not distinct from $3::uuid)`,
        [approvalItemMatch[1], principal!.organizationId, principal!.userId ?? null],
      );
      const row = found.rows[0];
      if (!row) return void json(res, 404, { error: "approval_request_not_found" });
      const expired = row.status === "expired" ||
        (row.status === "pending" && new Date(row.expires_at).getTime() <= Date.now());
      const decidedVia = !row.decided_by ? null : row.decided_center_id
        ? {
            kind: "center",
            name: row.center_name,
            platform: row.center_platform,
            self: principal!.authKind === "center" && principal!.centerId === row.decided_center_id,
          }
        : { kind: "panel", name: null, platform: null, self: false };
      return void json(res, 200, {
        item: {
          id: row.id,
          device_id: row.device_id,
          action_kind: row.action_kind,
          status: expired ? "expired" : row.status,
          decided_at: row.decided_at,
          decided_via: decidedVia,
        },
      });
    }

    const approvalDecisionMatch = url.pathname.match(
      /^\/api\/approval-requests\/([0-9a-f-]{36})\/(approve|deny)$/i,
    );
    if (req.method === "POST" && approvalDecisionMatch) {
      if (!requireRole(principal!, "admin", res)) return;
      const requestId = approvalDecisionMatch[1]!;
      const decision = approvalDecisionMatch[2]!.toLowerCase() as "approve" | "deny";
      const nextStatus = decision === "approve" ? "approved" : "denied";
      // An SSH target's request (Hybrid Access H3) is decided only by the owner
      // of the computer that holds the server's credentials.
      const owned = await db.query<{ owner: string | null }>(
        `select c.user_id::text as owner from approval_requests r
           join management_centers c on c.id=r.center_id
          where r.id=$1 and r.organization_id=$2`,
        [requestId, principal!.organizationId],
      );
      if (owned.rowCount && owned.rows[0]!.owner !== (principal!.userId ?? null)) {
        return void json(res, 403, { error: "approval_owner_only", message: "only the owner of this computer can decide its server operations" });
      }

      const updated = await db.query(
        `update approval_requests
            set status=$3,
                decided_by=$4,
                decided_at=now(),
                decided_center_id=$5,
                action=case
                  when $3='denied'
                    then jsonb_build_object('kind',action_kind,'redacted',true)
                  else action
                end
          where id=$1
            and organization_id=$2
            and status='pending'
            and expires_at>now()
          returning id,coalesce(device_id::text,'') as device_id,requested_by,action_kind,action,status,expires_at,
                    decided_by,decided_at,created_at,target_id,target_label`,
        [requestId, principal!.organizationId, nextStatus, principal!.actor,
         principal!.authKind === "center" ? principal!.centerId ?? null : null],
      );

      const item = updated.rows[0];
      if (!item) {
        const exists = await db.query(
          "select status,expires_at from approval_requests where id=$1 and organization_id=$2",
          [requestId, principal!.organizationId],
        );
        if (!exists.rowCount) {
          return void json(res, 404, { error: "approval_request_not_found" });
        }
        const current = exists.rows[0] as { status: string; expires_at: Date | string };
        const expired = current.status === "expired" ||
          (current.status === "pending" && new Date(current.expires_at).getTime() <= Date.now());
        return void json(res, 409, {
          error: expired ? "approval_request_expired" : "approval_request_not_pending",
          item: exists.rows[0],
        });
      }

      await auditControl(
        principal!,
        item.device_id || null,
        `approval_request.${decision}`,
        "high",
        "success",
        JSON.stringify({
          approvalRequestId: requestId,
          action: item.action_kind,
          requestedBy: item.requested_by,
          ...(item.target_id ? { target: item.target_id, targetLabel: item.target_label } : {}),
        }),
      );
      // Other phones close their notification for this request.
      pushApprovalDecided(principal!.organizationId, requestId, nextStatus);
      return void json(res, 200, { ok: true, item });
    }

    if (req.method === "POST" && url.pathname === "/api/approvals") {
      if (!requireRole(principal!, "admin", res)) return;
      const body = z.object({
        deviceId: z.string().uuid(),
        action: z.unknown(),
        ttlSeconds: z.number().int().min(15).max(600).optional(),
      }).parse(await readJson(req));
      const approvalAction = parseAgentAction(body.action);
      const orgId = principal!.organizationId;
      // P6b: only a person's click in an app resets an operation journal.
      if (approvalAction.kind === "operation_journal_reset") return void json(res, 400, { error: "app_action_only" });
      const exists = await db.query("select 1 from devices where id=$1 and organization_id=$2 and revoked_at is null", [body.deviceId, orgId]);
      if (!exists.rowCount) return void json(res, 404, { error: "device_not_found" });

      let approvalRisk;
      try {
        approvalRisk = actionRisk(approvalAction.kind);
      } catch {
        return void json(res, 400, { error: "invalid_action" });
      }
      if (approvalRisk !== "high") {
        return void json(res, 400, { error: "approval_not_required" });
      }

      const { token, claim } = issueApproval(body.deviceId, approvalAction, body.ttlSeconds);
      await db.query(
        "insert into approvals(organization_id,device_id,action,nonce,expires_at) values($1,$2,$3,$4,to_timestamp($5))",
        [orgId, body.deviceId, approvalAction.kind, claim.nonce, claim.exp],
      );
      await auditControl(
        principal!,
        body.deviceId,
        "approval.issue",
        "high",
        "success",
        JSON.stringify({ action: approvalAction.kind }),
      );
      return void json(res, 201, { approvalToken: token, expiresAt: new Date(claim.exp * 1000).toISOString() });
    }

    if (req.method === "POST" && url.pathname === "/api/device/request") {
      const body = z.object({
        deviceId: z.string().uuid(),
        action: z.unknown(),
        approvalToken: z.string().optional(),
      }).parse(await readJson(req));
      const action = parseAgentAction(body.action);
      // P6b: only a person's click in an app resets an operation journal.
      if (action.kind === "operation_journal_reset") return void json(res, 400, { error: "app_action_only" });

      const orgId = principal!.organizationId;
      const exists = await db.query(
        "select 1 from devices where id=$1 and organization_id=$2 and revoked_at is null",
        [body.deviceId, orgId],
      );
      if (!exists.rowCount) return void json(res, 404, { error: "device_not_found" });

      let risk;
      try {
        risk = actionRisk(action.kind);
      } catch {
        return void json(res, 400, { error: "invalid_action" });
      }

      const neededRole = risk === "low" ? "viewer" : "operator";
      if (!requireRole(principal!, neededRole, res)) return;

      // B03: the same Idempotency-Key again returns that operation (its result
      // or its state) before the one-use approval is looked at; nothing is sent.
      const idempotencyHeader = req.headers["idempotency-key"];
      const idempotencyKey = risk === "high"
        ? validIdempotencyKey(Array.isArray(idempotencyHeader) ? idempotencyHeader[0] : idempotencyHeader) : null;
      if (idempotencyKey) {
        const existing = await findByIdempotencyKey((t, v) => db.query(t, v as unknown[]), orgId, `rest:${idempotencyKey}`);
        if (existing) {
          try {
            const replay = replayOperation(existing, requestHash([principal!.actor, body.deviceId, action]));
            return void json(res, 200, { ok: true, data: replay.data, operationId: existing.id, replayed: true });
          } catch (error) {
            const detail = redact(error instanceof Error ? error.message : error);
            return void json(res, error instanceof OperationFailed ? 422 : 409,
              { ok: false, error: detail, replayed: true, ...operationFields(error) });
          }
        }
      }
      if (risk === "high" && !(await consumeApproval(body.approvalToken, body.deviceId, action))) {
        await auditControl(principal!, body.deviceId, `direct.${action.kind}`, risk, "denied", "missing_or_invalid_approval");
        return void json(res, 403, { error: "approval_required", action: action.kind });
      }
      try {
        const data = await deviceRouter.request(body.deviceId, action, body.approvalToken,
          undefined, undefined, undefined, undefined,
          { organizationId: principal!.organizationId, actor: principal!.actor });
        await auditControl(principal!, body.deviceId, `direct.${action.kind}`, risk, "success", redact({ kind: action.kind }));
        return void json(res, 200, { ok: true, data });
      } catch (error) {
        const detail = redact(error instanceof Error ? error.message : error);
        await auditControl(principal!, body.deviceId, `direct.${action.kind}`, risk, "error", detail);
        // 422, not 502: the device answered (or was unreachable) and the
        // reason is in the body. Proxies such as Cloudflare replace 502/504
        // bodies with their own page, which hid messages like "path is
        // outside configured allowed roots" behind a bare "HTTP 502".
        return void json(res, 422, { ok: false, error: detail, ...operationFields(error) });
      }
    }

    // B03: approved operations and their delivery state (operations.ts). The
    // apps' İşlemler list; viewer reads, results only for operators and up.
    if (req.method === "GET" && url.pathname === "/api/operations") {
      if (!requireRole(principal!, "viewer", res)) return;
      const filter = parseListFilter(url.searchParams);
      if ("error" in filter) return void json(res, 400, { error: filter.error });
      const rows = await listOperations((t, v) => db.query(t, v as unknown[]), principal!.organizationId, filter);
      return void json(res, 200, { items: rows.map((row) => operationView(row, false)), observedAt: new Date().toISOString() });
    }
    const operationMatch = /^\/api\/operations\/([0-9a-f-]{36})$/i.exec(url.pathname);
    if (req.method === "GET" && operationMatch) {
      if (!requireRole(principal!, "viewer", res)) return;
      const row = await getOperationWithName((t, v) => db.query(t, v as unknown[]), principal!.organizationId,
        operationMatch[1]!.toLowerCase());
      if (!row) return void json(res, 404, { error: "operation_not_found" });
      return void json(res, 200, {
        item: { ...operationView(row, roleAtLeast(principal!, "operator")), message: stateMessage(row.state) },
      });
    }

    // P6b remediation proposals (remediation.ts): the apps' Öneriler list and
    // detail (viewer, with canApprove), and the person's decision (approve:
    // human principals only, admin+, echoing stepsHash; reject and cancel
    // operator+; never an MCP/OAuth/API-token client).
    if (req.method === "GET" && url.pathname === "/api/remediations") {
      if (!requireRole(principal!, "viewer", res)) return;
      const filter = parseRemediationFilter(url.searchParams);
      if ("error" in filter) return void json(res, 400, { error: filter.error });
      const orgId = principal!.organizationId;
      const rows = await listProposals(remediationQuery, orgId, filter);
      return void json(res, 200, {
        items: rows.map(remediationListItem),
        pendingCount: await remediationPendingCount(remediationQuery, orgId),
        // Whether this person may approve (admin, in an app: the approve route's rule); the apps hide "Onayla" otherwise.
        canApprove: canApproveRemediation(principal!),
        observedAt: new Date().toISOString(),
      });
    }
    const remediationMatch = /^\/api\/remediations\/([0-9a-f-]{36})(?:\/(approve|reject|cancel))?$/i.exec(url.pathname);
    if (remediationMatch && req.method === "GET" && !remediationMatch[2]) {
      if (!requireRole(principal!, "viewer", res)) return;
      const row = await getProposal(remediationQuery, principal!.organizationId, remediationMatch[1]!);
      if (!row) return void json(res, 404, { error: "remediation_not_found" });
      return void json(res, 200, { item: remediationDetail(row), canApprove: canApproveRemediation(principal!) });
    }
    if (remediationMatch && req.method === "POST" && remediationMatch[2]) {
      const id = remediationMatch[1]!.toLowerCase();
      const op = remediationMatch[2]!.toLowerCase() as "approve" | "reject" | "cancel";
      let body: unknown = {};
      try {
        body = op === "cancel" ? {} : await readJson(req);
      } catch {
        return void json(res, 400, { error: "invalid_request" });
      }
      const out = op === "approve" ? await approveProposal(remediationQuery, principal!, id, body)
        : op === "reject" ? await rejectProposal(remediationQuery, principal!, id, body)
        : await cancelProposal(remediationQuery, principal!, id);
      const deviceId = out.row?.device_id ?? null;
      if (out.status === 200 && out.row) {
        await auditControl(principal!, deviceId, `remediation.${op}`, out.row.risk, "success",
          JSON.stringify({ proposalId: id, state: out.row.state, ...(op === "approve" ? { stepsHash: out.row.steps_hash } : {}) }));
        pushRemediationState(out.row);
        if (op === "approve") remediationWorker.kick(id);
      } else if (out.status === 403 || out.status === 409) {
        await auditControl(principal!, null, `remediation.${op}`, "high", "denied",
          JSON.stringify({ proposalId: id, error: (out.body as { error?: string })?.error ?? "denied",
            ...(out.status === 403 && !humanApprover(principal!) ? { authKind: principal!.authKind } : {}) }));
      }
      return void json(res, out.status, out.body);
    }

    // AI device-removal proposals (device-removal.ts): the apps' Öneriler list
    // (viewer) and the decision. Approve: an admin person in an app (never an
    // MCP/OAuth client or API token); the device must still be offline.
    if (req.method === "GET" && url.pathname === "/api/device-removals") {
      if (!requireRole(principal!, "viewer", res)) return;
      const orgId = principal!.organizationId;
      const rows = await listRemovals(remediationQuery, orgId);
      const online = await deviceRouter.onlineStatuses([...new Set(rows.map((r) => r.device_id))]);
      return void json(res, 200, {
        items: rows.map((row) => removalView(row, online.has(row.device_id))),
        pendingCount: await pendingRemovals(remediationQuery, orgId),
        // Whether this person may approve (admin, in an app); the apps hide "Onayla ve kaldır" otherwise.
        canApprove: humanApprover(principal!) && roleAtLeast(principal!, "admin"),
        observedAt: new Date().toISOString(),
      });
    }
    const removalMatch = /^\/api\/device-removals\/([0-9a-f-]{36})(?:\/(approve|reject))?$/i.exec(url.pathname);
    if (removalMatch && req.method === "GET" && !removalMatch[2]) {
      if (!requireRole(principal!, "viewer", res)) return;
      const row = await getRemoval(remediationQuery, principal!.organizationId, removalMatch[1]!);
      if (!row) return void json(res, 404, { error: "removal_not_found" });
      return void json(res, 200, { item: removalView(row, await deviceRouter.isOnline(row.device_id)) });
    }
    if (removalMatch && req.method === "POST" && removalMatch[2]) {
      const id = removalMatch[1]!.toLowerCase();
      const op = removalMatch[2]!.toLowerCase() as "approve" | "reject";
      let body: unknown = {};
      try {
        body = await readJson(req);
      } catch {
        return void json(res, 400, { error: "invalid_request" });
      }
      const out = op === "approve"
        ? await approveRemoval(principal!, id, {
          query: remediationQuery,
          isOnline: (deviceId) => deviceRouter.isOnline(deviceId),
          revoke: async (p, deviceId, detail) => Boolean(await revokeDevice(p, deviceId, detail)),
        })
        : await rejectRemoval(principal!, id, body, remediationQuery);
      if (out.status === 200 && out.row) {
        await auditControl(principal!, out.row.device_id, `device_removal.${op}`, "high", "success",
          JSON.stringify({ proposalId: id, state: out.row.state }));
        pushDeviceRemoval(out.row);
      } else if (out.status === 403 || out.status === 409) {
        await auditControl(principal!, null, `device_removal.${op}`, "high", "denied",
          JSON.stringify({ proposalId: id, error: (out.body as { error?: string })?.error ?? "denied",
            ...(out.status === 403 && !humanApprover(principal!) ? { authKind: principal!.authKind } : {}) }));
      }
      return void json(res, out.status, out.body);
    }

    // Viewer-safe activity feed: do not expose audit detail, actor or risk metadata.
    if (req.method === "GET" && url.pathname === "/api/activity") {
      if (!requireRole(principal!, "viewer", res)) return;
      const limit = queryLimit(url, 6, 30);
      const recent = await db.query(
        `select a.tool,a.outcome,a.created_at,a.device_id,d.name as device_name
           from audit_logs a
           left join devices d on d.id=a.device_id and d.organization_id=a.organization_id
          where a.organization_id=$1
          order by a.created_at desc limit $2`,
        [principal!.organizationId, limit],
      );
      return void json(res, 200, { items: recent.rows });
    }

    if (req.method === "GET" && url.pathname === "/api/audit") {
      if (!requireRole(principal!, "admin", res)) return;
      const limit = queryLimit(url, 100, 200);
      const result = await db.query(
        "select id,actor,device_id,tool,risk,outcome,detail,via,created_at from audit_logs where organization_id=$1 order by created_at desc limit $2",
        [principal!.organizationId, limit],
      );
      return void json(res, 200, { items: result.rows });
    }

    // Desktop apps' local log: every audit row after the last one the app wrote, oldest first,
    // so a computer that was off fills its gap from what the server still keeps.
    if (req.method === "GET" && url.pathname === "/api/audit/feed") {
      if (!requireRole(principal!, "admin", res)) return;
      const after = z.coerce.number().int().min(0).catch(0).parse(url.searchParams.get("after") ?? 0);
      const limit = queryLimit(url, 500, 1000);
      const result = await db.query(
        `select a.id::text as id,a.actor,a.device_id,d.name as device_name,a.tool,a.risk,a.outcome,a.detail,a.via,a.created_at
           from audit_logs a
           left join devices d on d.id=a.device_id and d.organization_id=a.organization_id
          where a.organization_id=$1 and a.id>$2
          order by a.id asc limit $3`,
        [principal!.organizationId, after, limit],
      );
      return void json(res, 200, {
        items: result.rows, more: result.rows.length === limit, retentionDays: auditRetentionDays(),
        organizationId: principal!.organizationId,
      });
    }

    if (url.pathname === "/mcp" && req.method !== "POST") {
      // MCP Streamable HTTP (2025-06-18): no server-initiated SSE stream and no
      // session to terminate, so GET/DELETE (and any other method) get 405.
      // Reached only after authentication, so unauthenticated clients still
      // receive the 401 + WWW-Authenticate resource-metadata challenge first.
      res.writeHead(405, { allow: "POST", ...securityHeaders() });
      res.end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/mcp") {
      const protocolHeader = req.headers["mcp-protocol-version"];
      if (protocolHeader !== undefined && !SUPPORTED_MCP_PROTOCOL_VERSIONS.has(String(protocolHeader))) {
        return void json(res, 400, { error: "unsupported_mcp_protocol_version" });
      }
      const payload = await readJson(req);
      if (Array.isArray(payload)) {
        const results = (await Promise.all(payload.map((item) => handleMcp(item, deviceRouter, principal!, { scheduledTasks: scheduledTasksContext(principal!) })))).filter(Boolean);
        return void json(res, 200, results);
      }
      const result = await handleMcp(payload, deviceRouter, principal!, { scheduledTasks: scheduledTasksContext(principal!) });
      if (result === null) {
        res.writeHead(202);
        res.end();
        return;
      }
      return void json(res, 200, result);
    }

    json(res, 404, { error: "not_found" });
  } catch (error) {
    const status = typeof (error as any)?.status === "number" ? (error as any).status : error instanceof z.ZodError ? 400 : 500;
    json(res, status, { error: status === 500 ? "internal_error" : redact(error instanceof Error ? error.message : error) });
  }
};

const server = tlsOptions
  ? https.createServer(tlsOptions, requestHandler)
  : http.createServer(requestHandler);

const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

server.on("upgrade", async (req, socket, head) => {
  try {
    const url = new URL(req.url || "/", publicBaseUrl);
    if (url.pathname === "/center/share") {
      // A27: an app joins a shared terminal (as its host or as a guest).
      const principal = await authenticateRequest(req.headers.authorization, undefined);
      const id = url.searchParams.get("id") || "";
      const role = url.searchParams.get("role");
      if (!principal || principal.authKind !== "center" || !principal.centerId || !/^[0-9a-f-]{36}$/i.test(id) ||
          (role !== "host" && role !== "guest")) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        attachShare(ws, id, role, { organizationId: principal.organizationId, centerId: principal.centerId!, email: principal.email ?? "" });
      });
      return;
    }
    if (url.pathname !== "/agent") {
      socket.destroy();
      return;
    }

    const device = await authenticateDeviceRequest(req);
    if (!device) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    if (regionalRelayEnabled()) {
      const relayId = currentNodeId();
      if (!currentNodeIsRelay() || !relayId || device.assignedRelayId !== relayId) {
        socket.write("HTTP/1.1 409 Conflict\r\n\r\n");
        socket.destroy();
        return;
      }

      const relay = await db.query(
        `select 1
           from relay_nodes
          where id=$1
            and enabled
            and not drain
            and last_seen_at>now()-interval '45 seconds'
          limit 1`,
        [relayId],
      );
      if (!relay.rowCount) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
        socket.destroy();
        return;
      }
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      void hub.register(device.deviceId, ws);
    });
  } catch {
    socket.destroy();
  }
});

server.listen(port, host, () => {
  startRelayHeartbeat();
  // A new build may have changed the public pages: tell Bing & co. (once, in the background).
  const origin = publicBaseUrl.replace(/\/$/, "");
  if (shouldAnnounce(origin)) setTimeout(() => { void announcePages(origin); }, 30_000).unref();
  // The MCP Registry listing, once per listing version.
  if (shouldAnnounce(origin) && process.env.MCP_REGISTRY_DISABLED !== "true") setTimeout(() => { void listInMcpRegistry(origin); }, 45_000).unref();
  process.stdout.write(
    `WECOMMANDER gateway listening on ${nativeTlsEnabled ? "https" : "http"}://${host}:${port}\n`,
  );
  process.stdout.write(`${pushStatus()}\n`);
});

/** The same page in each interface language (the app reads ?lang=); English is the default. */
function hreflangLinks(canonical: string) {
  const join = (lang: string) => canonical + (canonical.includes("?") ? "&" : "?") + "lang=" + lang;
  return ["en", "tr", "de", "pt-BR", "es", "fr"].map((lang) => '<link rel="alternate" hreflang="' + lang + '" href="' + join(lang) + '">').join("")
    + '<link rel="alternate" hreflang="x-default" href="' + canonical + '">';
}

async function listInMcpRegistry(origin: string) {
  try {
    const done = await db.query<{ value: unknown }>("select value from platform_settings where key='mcp_registry_version'");
    if (done.rows[0]?.value === REGISTRY_LISTING_VERSION) return;
    const result = await publishToRegistry(origin, process.env.APPROVAL_SIGNING_SECRET || "");
    process.stdout.write(`MCP Registry: ${result.ok ? "listed" : "not listed"} ${REGISTRY_LISTING_VERSION} (${result.status} ${result.detail})\n`);
    // Already listed at this version (a restart after it was published) counts as done too.
    if (result.ok || /already exists|duplicate|cannot publish duplicate/i.test(result.detail))
      await db.query(
        `insert into platform_settings(key,value,updated_at) values('mcp_registry_version',to_jsonb($1::text),now())
         on conflict (key) do update set value=excluded.value, updated_at=now()`, [REGISTRY_LISTING_VERSION]);
  } catch (error) {
    process.stdout.write(`MCP Registry: skipped (${error instanceof Error ? error.message : String(error)})\n`);
  }
}

async function shutdown() {
  server.close();
  for (const client of wss.clients) client.close(1001, "shutdown");
  clearInterval(searchStopPollTimer);
  clearInterval(recoveryPollTimer);
  alertSampler.stop();
  powerWatch.stop();
  scheduledTaskRunner.stop();
  stopGrowthTimers();
  await flushCounters().catch(() => undefined);
  await searchPersistence.deactivate();
  await db.end();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
