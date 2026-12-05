// The context of one MCP request (docs/marketplace/MARKETPLACE_RELEASE_V1_PLAN.md):
// - the connection profile (read_only / managed / trusted) of an OAuth
//   connection, a ceiling on top of the devices' own AI permissions (MR-01/02);
// - per-token rate limits: tool calls, high-risk tool calls and new approval
//   requests per minute (MR-04);
// - which connection made the call, for the audit log (MR-10).
// It travels with the request through AsyncLocalStorage, so every path
// (agent devices, SSH targets, scheduled tasks, edit_block) sees the same rules
// without each one being passed the principal.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Principal } from "./auth.js";
import { FixedWindowRateLimiter } from "./rate-limit.js";

export type ConnectionProfile = "read_only" | "managed" | "trusted";
export const CONNECTION_PROFILES: readonly ConnectionProfile[] = ["read_only", "managed", "trusted"];

export type CallContext = {
  /** Rate-limit key: one OAuth connection, API token or session. */
  key: string;
  /** Written to audit_logs.via; null for calls outside an OAuth connection. */
  via: string | null;
  profile: ConnectionProfile;
  /** Rate limits apply to OAuth connections (AI apps from directories), not to the owner's own API tokens or sessions. */
  limited: boolean;
};

/** Owner decision of 25 November 2026: per OAuth connection and minute. Limits are per gateway node. */
export const LIMITS = { calls: 120, highRisk: 20, approvals: 10, windowMs: 60_000 } as const;

export type LimitKind = "calls" | "high_risk" | "approvals";

export class RateLimited extends Error {
  constructor(readonly kind: LimitKind, readonly retryAfterSeconds: number) {
    super("rate_limited");
  }
}

const store = new AsyncLocalStorage<CallContext>();
let calls = new FixedWindowRateLimiter();
let highRisk = new FixedWindowRateLimiter();
let approvals = new FixedWindowRateLimiter();

/** Tests only: start from empty counters. */
export function resetLimits() {
  calls = new FixedWindowRateLimiter();
  highRisk = new FixedWindowRateLimiter();
  approvals = new FixedWindowRateLimiter();
}

/** Calls that do not come through an OAuth connection (API tokens, browser, desktop app) keep the devices' own rules. */
export function profileOf(principal: Principal): ConnectionProfile {
  return principal.authKind === "oauth" ? principal.connectionProfile ?? "managed" : "trusted";
}

export function contextFor(principal: Principal): CallContext {
  const profile = profileOf(principal);
  const key = principal.oauthSessionId
    ? `oauth:${principal.oauthSessionId}`
    : `${principal.authKind}:${principal.actor}:${principal.sessionId ?? principal.centerId ?? ""}`;
  const via = principal.oauthSessionId
    ? `oauth:${principal.oauthSessionId}:${(principal.oauthClientKind ?? "other").slice(0, 32)}:${profile}`
    : null;
  return { key, via, profile, limited: principal.authKind === "oauth" };
}

export function runInCallContext<T>(context: CallContext, fn: () => Promise<T>): Promise<T> {
  return store.run(context, fn);
}

export function currentCall(): CallContext | null {
  return store.getStore() ?? null;
}

/** Counts one tool call (and one high-risk call); the error says which limit was hit. */
export function takeCallBudget(context: CallContext, isHighRisk: boolean): RateLimited | null {
  if (!context.limited) return null;
  const all = calls.hit(context.key, LIMITS.calls, LIMITS.windowMs);
  if (!all.allowed) return new RateLimited("calls", all.retryAfterSeconds);
  if (isHighRisk) {
    const high = highRisk.hit(context.key, LIMITS.highRisk, LIMITS.windowMs);
    if (!high.allowed) return new RateLimited("high_risk", high.retryAfterSeconds);
  }
  return null;
}

/**
 * Before a new approval request is stored (not when an identical pending one
 * is reused): throws RateLimited past the limit, so no request and no e-mail.
 * Outside an MCP call (REST, scheduled runner) there is no limit here.
 */
export function takeApprovalBudget() {
  const context = currentCall();
  if (!context?.limited) return;
  const hit = approvals.hit(context.key, LIMITS.approvals, LIMITS.windowMs);
  if (!hit.allowed) throw new RateLimited("approvals", hit.retryAfterSeconds);
}

/** In a managed connection every change needs a per-call human approval (no full trust, allowlist or autonomy). */
export function managedCall(): boolean {
  return currentCall()?.profile === "managed";
}

export function rateLimitedResult(error: RateLimited) {
  const what = error.kind === "approvals"
    ? `${LIMITS.approvals} new approval requests`
    : error.kind === "high_risk" ? `${LIMITS.highRisk} high-risk tool calls` : `${LIMITS.calls} tool calls`;
  return {
    error: "rate_limited",
    limit: error.kind,
    retry_after_seconds: error.retryAfterSeconds,
    message: `This WECOMMANDER connection reached its limit of ${what} per minute. Nothing was sent to the device. Wait ${error.retryAfterSeconds} s, then retry.`,
  };
}

function publicBase() {
  return String(process.env.PUBLIC_BASE_URL || "https://wecommander.app").replace(/\/+$/, "");
}

/** Where a person approves a pending request (MR-07: every approval_required says it). */
export function approvalUrl() {
  return publicBase() + "/approvals";
}

export function forbiddenByProfileResult(tool: string) {
  return {
    error: "forbidden_by_profile",
    tool,
    profile: "read_only",
    manage_url: publicBase() + "/connections",
    message: `This connection is read-only, so it cannot change anything. Tell the user they can change the connection's profile at ${publicBase()}/connections (Connected AI apps).`,
  };
}
