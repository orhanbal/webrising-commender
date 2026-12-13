// P6b (INF-23, docs/REMEDIATION.md): AI remediation proposals.
//
// An AI client proposes a fix (remediation_propose): a diagnosis, 1-10 typed
// steps from a fixed allowlist of remediation tools with exact, validated
// arguments, and 0-5 read-only verification checks. Nothing runs then. A
// person approves exactly those steps in a WECOMMANDER app (the approve body
// echoes stepsHash), whatever the device's trust level: full trust, the
// command allowlist and autonomous mode never stand in for this approval, and
// an AI/MCP/API-token principal can never give it.
//
//   PROPOSED → APPROVED → RUNNING → VERIFYING → SUCCEEDED | VERIFY_FAILED
//   PROPOSED → REJECTED | EXPIRED | CANCELLED
//   APPROVED | RUNNING → CANCELLED (before the next step starts)
//   RUNNING → FAILED (no step succeeded) | PARTIAL (some did, or one may have run)
//
// Each step runs as one approved operation (operations.ts, P6a) with a
// gateway-issued one-use approval bound to the proposal, the step index and
// the step's arguments (idempotency key remediation:<id>:<index>, request
// hash of the arguments): a step never runs twice. A failed, UNKNOWN or
// INTERRUPTED step stops the run; nothing is retried automatically.

import crypto from "node:crypto";
import { z } from "zod";
import type { Principal } from "./auth.js";
import { roleAtLeast } from "./auth.js";
import { confirmNameMatches, pendingPowerOperation, POWER_CAPABILITY, recordPowerOperation } from "./machine-power.js";
import { hasCapability } from "./fleet.js";
import {
  agentActionSchema, isProtectedService, SERVICE_ACTIONS, serviceUnitSchema, type AgentAction,
} from "./protocol.js";
import { OperationFailed, uuidv7, type OperationRow, type OperationState } from "./operations.js";
import { redactSecrets } from "./security.js";

export type Query = (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;

// ---- states -------------------------------------------------------------------

export const REMEDIATION_STATES = [
  "PROPOSED", "APPROVED", "REJECTED", "EXPIRED", "RUNNING", "VERIFYING",
  "SUCCEEDED", "FAILED", "PARTIAL", "VERIFY_FAILED", "CANCELLED",
] as const;
export type RemediationState = (typeof REMEDIATION_STATES)[number];

export const REMEDIATION_NEXT: Readonly<Record<RemediationState, readonly RemediationState[]>> = {
  PROPOSED: ["APPROVED", "REJECTED", "EXPIRED", "CANCELLED"],
  APPROVED: ["RUNNING", "CANCELLED"],
  RUNNING: ["VERIFYING", "FAILED", "PARTIAL", "CANCELLED"],
  VERIFYING: ["SUCCEEDED", "VERIFY_FAILED"],
  REJECTED: [], EXPIRED: [], SUCCEEDED: [], FAILED: [], PARTIAL: [], VERIFY_FAILED: [], CANCELLED: [],
};
export const OPEN_STATES: readonly RemediationState[] = ["PROPOSED", "APPROVED", "RUNNING", "VERIFYING"];
const FINAL: ReadonlySet<RemediationState> = new Set(["REJECTED", "EXPIRED", "SUCCEEDED", "FAILED", "PARTIAL", "VERIFY_FAILED", "CANCELLED"]);

export function canMove(from: RemediationState, to: RemediationState) {
  return REMEDIATION_NEXT[from].includes(to);
}
function sourcesOf(to: RemediationState): RemediationState[] {
  return REMEDIATION_STATES.filter((from) => canMove(from, to));
}

// ---- limits -------------------------------------------------------------------

export const MAX_STEPS = 10;
export const MAX_CHECKS = 5;
export const MAX_TITLE = 200;
export const MAX_DIAGNOSIS = 4000;
export const MAX_WHY = 500;
export const DEFAULT_WAIT_SECONDS = 30;
export const MAX_WAIT_SECONDS = 600;
export const DEFAULT_EXPIRES_MINUTES = 24 * 60;
export const MAX_EXPIRES_MINUTES = 48 * 60;
/** Open (PROPOSED) proposals per workspace: an AI cannot flood the apps. */
export const MAX_OPEN_PROPOSALS = 20;
/** A scheduled task run step waits this long for the run's result. */
export const SCHEDULED_RUN_WAIT_MS = 10 * 60_000;
/** A RUNNING or VERIFYING proposal not touched this long lost its gateway. */
export const STALE_RUN_MS = 30 * 60_000;

// ---- steps --------------------------------------------------------------------

/** The only tools a remediation step may call. No process_exec, terminal or arbitrary shell. */
export const REMEDIATION_TOOLS = [
  "service_action", "docker_container_action", "server_restart_owner", "server_process_signal",
  "server_cleanup_run", "process_kill", "fs_delete", "scheduled_task_run_now", "machine_power",
] as const;
export type RemediationTool = (typeof REMEDIATION_TOOLS)[number];

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "must be a UUID");
const line = (max: number) => z.string().min(1).max(max).regex(/^[^\r\n\0]+$/, "must be one line");

/** Step arguments: the MCP tools' own (snake_case) arguments, exact and strict. */
export const STEP_ARGS: Record<RemediationTool, z.ZodTypeAny> = {
  service_action: z.object({ unit: serviceUnitSchema, action: z.enum(SERVICE_ACTIONS) }).strict(),
  docker_container_action: z.object({
    container: line(160), daemon: z.string().max(16).optional(), action: z.enum(["start", "stop", "restart"]),
  }).strict(),
  server_restart_owner: z.object({
    owner_kind: z.enum(["container", "service"]), id: z.string().min(1).max(256).regex(/^[A-Za-z0-9@._-]+$/),
  }).strict(),
  server_process_signal: z.object({
    pid: z.number().int().min(2).max(4194304), name: line(64), action: z.enum(["reap", "term", "kill"]),
    confirm_database: z.boolean().optional(),
  }).strict(),
  server_cleanup_run: z.object({ ids: z.array(z.string().regex(/^[a-z-]{2,40}(@u[0-9]{1,10})?$/)).min(1).max(20) }).strict(),
  process_kill: z.object({
    pid: z.number().int().min(2).max(4294967295), expected_start_time: z.number().int().min(0).optional(),
  }).strict(),
  fs_delete: z.object({
    path: line(4096), recursive: z.boolean().optional(),
    expected_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  }).strict(),
  scheduled_task_run_now: z.object({ task_id: uuid }).strict(),
  // Restart only: a remediation never shuts a machine down.
  machine_power: z.object({
    action: z.literal("restart"), confirm_name: line(255), delay_seconds: z.number().int().min(0).max(300).optional(),
  }).strict(),
};

export type Step = { tool: RemediationTool; args: Record<string, unknown>; why: string };
export type Risk = "low" | "medium" | "high";
const RISK_RANK: Record<Risk, number> = { low: 0, medium: 1, high: 2 };

/** How much a step can hurt when it is wrong (the proposal's risk is the highest). */
export function stepRisk(step: Pick<Step, "tool" | "args">): Risk {
  const a = step.args as Record<string, unknown>;
  switch (step.tool) {
    case "server_cleanup_run": return "low";
    case "server_process_signal": return a.action === "reap" ? "low" : a.action === "term" ? "medium" : "high";
    case "service_action": return a.action === "stop" || a.action === "disable" ? "high" : "medium";
    case "docker_container_action": return a.action === "stop" ? "high" : "medium";
    case "server_restart_owner": return "medium";
    case "scheduled_task_run_now": return "medium";
    default: return "high"; // process_kill, fs_delete, machine_power
  }
}
export function proposalRisk(steps: Array<Pick<Step, "tool" | "args">>): Risk {
  return steps.map(stepRisk).reduce<Risk>((max, r) => (RISK_RANK[r] > RISK_RANK[max] ? r : max), "low");
}

/** `container` (ref or ref@u<uid>) and `daemon`, as mcp.ts dockerTarget splits them. */
function dockerTarget(a: Record<string, unknown>): { daemon: string; container: string } {
  const container = String(a.container ?? "").trim().replace(/^\//, "");
  const given = a.daemon === undefined || a.daemon === null || String(a.daemon).trim() === "" ? null : String(a.daemon).trim();
  const at = container.indexOf("@");
  if (at >= 0) {
    const suffix = container.slice(at + 1);
    if (given !== null && given !== suffix) return { daemon: given, container };
    return { daemon: suffix, container: container.slice(0, at) };
  }
  return { daemon: given ?? "system", container };
}

/** The agent action of a step (not for scheduled_task_run_now, which the gateway runs). */
export function stepAction(step: Step, deviceName?: string | null): AgentAction {
  const a = step.args as Record<string, any>;
  switch (step.tool) {
    case "service_action": return { kind: "service_action", unit: String(a.unit), action: a.action };
    case "docker_container_action": return { kind: "docker_container_action", ...dockerTarget(a), action: a.action };
    case "server_restart_owner": return { kind: "server_restart_owner", ownerKind: a.owner_kind, id: String(a.id) };
    case "server_process_signal": return {
      kind: "server_process_signal", pid: a.pid, name: String(a.name), action: a.action,
      ...(a.confirm_database !== undefined ? { confirmDatabase: Boolean(a.confirm_database) } : {}),
    };
    case "server_cleanup_run": return { kind: "server_cleanup_run", ids: (a.ids as unknown[]).map(String) };
    case "process_kill": return {
      kind: "process_kill", pid: a.pid, ...(a.expected_start_time !== undefined ? { expectedStartTime: a.expected_start_time } : {}),
    };
    case "fs_delete": return {
      kind: "fs_delete", path: String(a.path), recursive: Boolean(a.recursive),
      ...(a.expected_sha256 !== undefined ? { expectedSha256: String(a.expected_sha256) } : {}),
    };
    case "machine_power": return {
      kind: "machine_power", action: "restart", confirmName: String(a.confirm_name).trim(),
      delaySeconds: a.delay_seconds ?? 5, ...(deviceName ? { deviceName: String(deviceName).trim() } : {}),
    };
    default: throw new Error(`not an agent step: ${step.tool}`);
  }
}

/** A recursive delete of a root or a top-level folder (/, /home, C:\, C:\Users) is refused. */
export function tooBroadForRecursiveDelete(path: string) {
  const parts = path.replace(/^[A-Za-z]:/, "").split(/[\\/]+/).filter((p) => p && p !== ".");
  return parts.length < 2 || parts.includes("..");
}

// ---- verification checks -------------------------------------------------------

export const CHECK_KINDS = ["service_active", "container_running", "disk_below", "endpoint_ok", "alert_resolved", "metric_below"] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];
export const METRICS = { cpu: "cpu", mem: "mem", load1: "load1", gpuTemp: "gpu_temp_max", cpuTemp: "cpu_temp" } as const;

const CHECK_ARGS: Record<CheckKind, z.ZodTypeAny> = {
  service_active: z.object({ unit: serviceUnitSchema }).strict(),
  container_running: z.object({ container: line(160), daemon: z.string().max(16).optional() }).strict(),
  disk_below: z.object({ mount: line(4096), percent: z.number().min(1).max(100) }).strict(),
  endpoint_ok: z.object({ check_id: uuid }).strict(),
  alert_resolved: z.object({ alert_id: uuid }).strict(),
  metric_below: z.object({
    metric: z.enum(Object.keys(METRICS) as [keyof typeof METRICS, ...Array<keyof typeof METRICS>]),
    value: z.number().finite(), samples: z.number().int().min(1).max(60).optional(),
  }).strict(),
};
const CHECK_EXPECT: Record<CheckKind, readonly string[]> = {
  service_active: ["active", "inactive"],
  container_running: ["running", "stopped"],
  disk_below: ["below"],
  endpoint_ok: ["ok"],
  alert_resolved: ["resolved"],
  metric_below: ["below"],
};

export type Check = { kind: CheckKind; args: Record<string, unknown>; expect: string };

// ---- proposal validation ---------------------------------------------------------

export type ProposalInput = {
  deviceId: string;
  alertId: string | null;
  title: string;
  diagnosis: string;
  steps: Step[];
  verify: Check[];
  waitSeconds: number;
  expiresMinutes: number;
};
export type Invalid = { error: string; message: string; step?: number; check?: number; allowed?: readonly string[] };

/** Plain text: control characters other than newline and tab removed. */
function plain(value: string) {
  return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

function issues(error: z.ZodError) {
  return error.issues.slice(0, 5).map((i) => `${i.path.length ? i.path.join(".") + ": " : ""}${i.message}`).join("; ").slice(0, 400);
}

/**
 * The MCP arguments of remediation_propose, checked without the database:
 * shapes, the tool allowlist, exact step arguments (and the agent action they
 * make), check kinds. Precise errors name the step or check.
 */
export function validateProposal(raw: unknown): { ok: true; value: ProposalInput } | { ok: false; invalid: Invalid } {
  const bad = (error: string, message: string, extra: Partial<Invalid> = {}) => ({ ok: false as const, invalid: { error, message, ...extra } });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("invalid_arguments", "arguments must be an object");
  const a = raw as Record<string, unknown>;
  const known = new Set(["device_id", "target", "alert_id", "title", "diagnosis", "steps", "verify", "wait_seconds", "expires_minutes"]);
  const unknown = Object.keys(a).filter((k) => !known.has(k));
  if (unknown.length) return bad("invalid_arguments", `unknown argument(s): ${unknown.join(", ").slice(0, 200)}`);
  const deviceId = typeof a.device_id === "string" && a.device_id ? a.device_id : typeof a.target === "string" ? a.target : "";
  if (/^ssh-[0-9a-f]{24}$/.test(deviceId)) {
    return bad("ssh_target_not_supported", "Remediation proposals run on agent devices only for now; on an SSH server, propose each change as its own tool call.");
  }
  if (!uuid.safeParse(deviceId).success) return bad("device_id_required", "device_id (or target) must be an agent device id from targets_list");
  if (a.alert_id !== undefined && a.alert_id !== null && !uuid.safeParse(a.alert_id).success) {
    return bad("invalid_arguments", "alert_id must be an alert id from alerts_list");
  }
  const title = typeof a.title === "string" ? plain(a.title).replace(/\s+/g, " ").trim() : "";
  if (!title || title.length > MAX_TITLE) return bad("invalid_title", `title is required, one line, at most ${MAX_TITLE} characters`);
  const diagnosis = typeof a.diagnosis === "string" ? plain(a.diagnosis).trim() : "";
  if (!diagnosis || diagnosis.length > MAX_DIAGNOSIS) {
    return bad("invalid_diagnosis", `diagnosis is required, plain text, at most ${MAX_DIAGNOSIS} characters`);
  }
  if (!Array.isArray(a.steps) || a.steps.length < 1 || a.steps.length > MAX_STEPS) {
    return bad("invalid_steps", `steps must be a list of 1-${MAX_STEPS} steps {tool, args, why}`);
  }
  const steps: Step[] = [];
  for (const [index, rawStep] of a.steps.entries()) {
    if (!rawStep || typeof rawStep !== "object" || Array.isArray(rawStep)) return bad("invalid_step", "a step is {tool, args, why}", { step: index });
    const s = rawStep as Record<string, unknown>;
    const extra = Object.keys(s).filter((k) => !["tool", "args", "why"].includes(k));
    if (extra.length) return bad("invalid_step", `unknown step field(s): ${extra.join(", ").slice(0, 100)}`, { step: index });
    const tool = String(s.tool ?? "");
    if (!(REMEDIATION_TOOLS as readonly string[]).includes(tool)) {
      return bad("tool_not_allowed", `${tool.slice(0, 60) || "(none)"} is not a remediation tool: commands, terminals and file writes cannot be proposed`,
        { step: index, allowed: REMEDIATION_TOOLS });
    }
    const why = typeof s.why === "string" ? plain(s.why).replace(/\s+/g, " ").trim() : "";
    if (!why || why.length > MAX_WHY) return bad("invalid_step", `why is required, at most ${MAX_WHY} characters`, { step: index });
    const parsed = STEP_ARGS[tool as RemediationTool].safeParse(s.args ?? {});
    if (!parsed.success) return bad("invalid_step_arguments", `${tool}: ${issues(parsed.error)}`, { step: index });
    const step: Step = { tool: tool as RemediationTool, args: parsed.data as Record<string, unknown>, why };
    if (step.tool === "service_action" && isProtectedService(String(step.args.unit))) {
      return bad("protected_service", `${String(step.args.unit)} is never changed from WECOMMANDER`, { step: index });
    }
    if (step.tool === "fs_delete" && step.args.recursive === true && tooBroadForRecursiveDelete(String(step.args.path))) {
      return bad("recursive_delete_too_broad", "a recursive delete of a root or a top-level folder is refused", { step: index });
    }
    if (step.tool === "machine_power" && index !== a.steps.length - 1) {
      return bad("restart_must_be_last", "machine_power (restart) can only be the last step", { step: index });
    }
    if (step.tool !== "scheduled_task_run_now") {
      const action = stepAction(step, step.tool === "machine_power" ? String(step.args.confirm_name) : null);
      const checked = agentActionSchema.safeParse(action);
      if (!checked.success) return bad("invalid_step_arguments", `${tool}: ${issues(checked.error)}`, { step: index });
    }
    steps.push(step);
  }
  const rawVerify = a.verify === undefined ? [] : a.verify;
  if (!Array.isArray(rawVerify) || rawVerify.length > MAX_CHECKS) {
    return bad("invalid_verify", `verify must be a list of 0-${MAX_CHECKS} checks {kind, args, expect?}`);
  }
  const verify: Check[] = [];
  for (const [index, rawCheck] of rawVerify.entries()) {
    if (!rawCheck || typeof rawCheck !== "object" || Array.isArray(rawCheck)) return bad("invalid_check", "a check is {kind, args, expect?}", { check: index });
    const c = rawCheck as Record<string, unknown>;
    const extra = Object.keys(c).filter((k) => !["kind", "args", "expect"].includes(k));
    if (extra.length) return bad("invalid_check", `unknown check field(s): ${extra.join(", ").slice(0, 100)}`, { check: index });
    const kind = String(c.kind ?? "");
    if (!(CHECK_KINDS as readonly string[]).includes(kind)) {
      return bad("invalid_check", `${kind.slice(0, 60) || "(none)"} is not a check kind`, { check: index, allowed: CHECK_KINDS });
    }
    const parsed = CHECK_ARGS[kind as CheckKind].safeParse(c.args ?? {});
    if (!parsed.success) return bad("invalid_check_arguments", `${kind}: ${issues(parsed.error)}`, { check: index });
    const allowed = CHECK_EXPECT[kind as CheckKind];
    const expect = c.expect === undefined || c.expect === null ? allowed[0]! : String(c.expect);
    if (!allowed.includes(expect)) return bad("invalid_check", `${kind}: expect must be ${allowed.join(" or ")}`, { check: index });
    const args = parsed.data as Record<string, unknown>;
    if (kind === "metric_below" && args.samples === undefined) args.samples = 3;
    verify.push({ kind: kind as CheckKind, args, expect });
  }
  const waitSeconds = a.wait_seconds === undefined ? DEFAULT_WAIT_SECONDS : a.wait_seconds;
  if (typeof waitSeconds !== "number" || !Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > MAX_WAIT_SECONDS) {
    return bad("invalid_arguments", `wait_seconds must be 0-${MAX_WAIT_SECONDS}`);
  }
  const expiresMinutes = a.expires_minutes === undefined ? DEFAULT_EXPIRES_MINUTES : a.expires_minutes;
  if (typeof expiresMinutes !== "number" || !Number.isInteger(expiresMinutes) || expiresMinutes < 5 || expiresMinutes > MAX_EXPIRES_MINUTES) {
    return bad("invalid_arguments", `expires_minutes must be 5-${MAX_EXPIRES_MINUTES}`);
  }
  return {
    ok: true,
    value: {
      deviceId: deviceId.toLowerCase(), alertId: typeof a.alert_id === "string" ? a.alert_id.toLowerCase() : null,
      title, diagnosis, steps, verify, waitSeconds, expiresMinutes,
    },
  };
}

// ---- the hash the person approves ------------------------------------------------

/** JSON with object keys sorted at every level (the form stepsHash is taken of). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** sha256 (hex) of the canonical JSON of the steps [{tool, args, why}] as GET returns them. */
export function stepsHash(steps: Array<Pick<Step, "tool" | "args" | "why">>): string {
  const plainSteps = steps.map((s) => ({ tool: s.tool, args: s.args, why: s.why }));
  return crypto.createHash("sha256").update(canonicalJson(plainSteps)).digest("hex");
}

// ---- rows and views ---------------------------------------------------------------

export type StepResult = {
  state: OperationState | "RUNNING_STEP" | "SKIPPED" | "FAILED";
  operationId: string | null;
  error: string | null;
  runId?: string | null;
  startedAt?: string;
  finishedAt?: string | null;
};
export type CheckResult = { ok: boolean; observed: string };

export type ProposalRow = {
  id: string;
  organization_id: string;
  device_id: string | null;
  ssh_target_id: string | null;
  alert_id: string | null;
  created_by: string;
  title: string;
  diagnosis: string;
  risk: Risk;
  steps: Step[];
  verify: Check[];
  wait_seconds: number;
  steps_hash: string;
  state: RemediationState;
  decided_by: string | null;
  decided_at: Date | string | null;
  decision_reason: string | null;
  expires_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  step_results: Array<StepResult | null>;
  verify_results: Array<CheckResult | null>;
  error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  device_name?: string | null;
};

const COLUMNS = `p.id,p.organization_id,p.device_id,p.ssh_target_id,p.alert_id,p.created_by,p.title,p.diagnosis,p.risk,
  p.steps,p.verify,p.wait_seconds,p.steps_hash,p.state,p.decided_by,p.decided_at,p.decision_reason,p.expires_at,
  p.started_at,p.finished_at,p.step_results,p.verify_results,p.error,p.created_at,p.updated_at`;
const iso = (v: Date | string | null | undefined) => (v ? new Date(v).toISOString() : null);

/** A step state the apps show ("RUNNING_STEP" is a step in progress). */
function stepView(step: Step, result: StepResult | null | undefined) {
  return {
    tool: step.tool, args: step.args, why: step.why, risk: stepRisk(step),
    ...(result ? {
      result: {
        state: result.state === "RUNNING_STEP" ? "RUNNING" : result.state,
        operationId: result.operationId ?? null,
        error: result.error ?? null,
        ...(result.runId ? { runId: result.runId } : {}),
      },
    } : {}),
  };
}

/** A PROPOSED row past its expiry reads as EXPIRED before the sweeper writes it. */
function effectiveState(row: ProposalRow, now = Date.now()): RemediationState {
  return row.state === "PROPOSED" && new Date(row.expires_at).getTime() <= now ? "EXPIRED" : row.state;
}

export function listView(row: ProposalRow) {
  return {
    id: row.id,
    deviceId: row.device_id ?? row.ssh_target_id,
    deviceName: row.device_name ?? null,
    targetKind: row.ssh_target_id ? "ssh" as const : "agent" as const,
    alertId: row.alert_id,
    title: row.title,
    risk: row.risk,
    state: effectiveState(row),
    createdBy: row.created_by,
    createdAt: iso(row.created_at)!,
    expiresAt: iso(row.expires_at)!,
    decidedBy: row.decided_by,
    finishedAt: iso(row.finished_at),
  };
}

export function detailView(row: ProposalRow) {
  const steps = Array.isArray(row.steps) ? row.steps : [];
  const results = Array.isArray(row.step_results) ? row.step_results : [];
  const checks = Array.isArray(row.verify) ? row.verify : [];
  const checkResults = Array.isArray(row.verify_results) ? row.verify_results : [];
  return {
    ...listView(row),
    diagnosis: row.diagnosis,
    steps: steps.map((s, i) => stepView(s, results[i])),
    verify: checks.map((c, i) => ({ kind: c.kind, args: c.args, expect: c.expect, ...(checkResults[i] ? { result: checkResults[i] } : {}) })),
    waitSeconds: row.wait_seconds,
    stepsHash: row.steps_hash,
    decidedAt: iso(row.decided_at),
    decisionReason: row.decision_reason,
    startedAt: iso(row.started_at),
    updatedAt: iso(row.updated_at)!,
    error: row.error,
    message: stateMessage(effectiveState(row)),
  };
}

export function stateMessage(state: RemediationState): string {
  switch (state) {
    case "PROPOSED": return "Waiting for the person to approve in the WECOMMANDER app. Nothing has run.";
    case "APPROVED": return "Approved by the person; the steps start now.";
    case "RUNNING": return "The approved steps are running one by one.";
    case "VERIFYING": return "All steps ran; the verification checks run now.";
    case "SUCCEEDED": return "All steps ran and every verification check passed.";
    case "VERIFY_FAILED": return "All steps ran but a verification check did not pass. Nothing is retried; look at the results.";
    case "FAILED": return "A step failed before any step succeeded; the remaining steps did not run. Nothing is retried.";
    case "PARTIAL": return "Some steps ran (or one may have run) before the run stopped; the remaining steps did not run. Check the device; nothing is retried.";
    case "REJECTED": return "The person rejected this proposal. Nothing ran.";
    case "EXPIRED": return "Nobody approved it in time. Nothing ran; propose again if it is still needed.";
    case "CANCELLED": return "Cancelled by the person; no further step runs.";
  }
}

// ---- store --------------------------------------------------------------------

export type ListFilter = { state?: RemediationState; deviceId?: string; limit: number };

export function parseListFilter(params: URLSearchParams): ListFilter | { error: string } {
  const state = params.get("state");
  const deviceId = params.get("deviceId");
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? 50 : Number(rawLimit);
  if (state !== null && !(REMEDIATION_STATES as readonly string[]).includes(state)) return { error: "invalid_state" };
  if (deviceId !== null && !/^([0-9a-f-]{36}|ssh-[0-9a-f]{24})$/i.test(deviceId)) return { error: "invalid_device_id" };
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { error: "invalid_limit" };
  return { limit, ...(state ? { state: state as RemediationState } : {}), ...(deviceId ? { deviceId: deviceId.toLowerCase() } : {}) };
}

const SELECT = `select ${COLUMNS}, coalesce(d.name, t.name) as device_name
   from remediation_proposals p
   left join devices d on d.id=p.device_id and d.organization_id=p.organization_id
   left join connector_targets t on t.target_id=p.ssh_target_id and t.organization_id=p.organization_id`;

export async function listProposals(q: Query, organizationId: string, filter: ListFilter) {
  // An expired PROPOSED row lists as EXPIRED (state filter on the effective state).
  const rows = await q(
    `${SELECT}
      where p.organization_id=$1
        and ($2::text is null
             or ($2='EXPIRED' and (p.state='EXPIRED' or (p.state='PROPOSED' and p.expires_at<=now())))
             or ($2='PROPOSED' and p.state='PROPOSED' and p.expires_at>now())
             or ($2 not in ('EXPIRED','PROPOSED') and p.state=$2))
        and ($3::text is null or p.device_id::text=$3 or p.ssh_target_id=$3)
      order by p.created_at desc, p.id desc
      limit $4`,
    [organizationId, filter.state ?? null, filter.deviceId ?? null, filter.limit],
  );
  return rows.rows as ProposalRow[];
}

export async function pendingCount(q: Query, organizationId: string) {
  const r = await q("select count(*)::int as n from remediation_proposals where organization_id=$1 and state='PROPOSED' and expires_at>now()",
    [organizationId]);
  return Number(r.rows[0]?.n ?? 0);
}

export async function getProposal(q: Query, organizationId: string, id: string): Promise<ProposalRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const rows = await q(`${SELECT} where p.organization_id=$1 and p.id=$2`, [organizationId, id.toLowerCase()]);
  return (rows.rows[0] as ProposalRow | undefined) ?? null;
}

/** Open and recent (24 h) proposals of one target, for incident_context. */
export async function proposalsForTarget(q: Query, organizationId: string, target: { deviceId?: string | null; sshTargetId?: string | null }) {
  const rows = await q(
    `${SELECT}
      where p.organization_id=$1
        and (p.device_id::text=$2 or p.ssh_target_id=$2)
        and (p.state in ('PROPOSED','APPROVED','RUNNING','VERIFYING') or p.updated_at > now() - interval '24 hours')
      order by p.created_at desc limit 10`,
    [organizationId, target.deviceId ?? target.sshTargetId ?? ""],
  );
  return (rows.rows as ProposalRow[]).map(listView);
}

/**
 * Moves a proposal to `to` if the state machine allows it from its current
 * state (and `from`, when given); null when it did not move.
 */
export async function moveProposal(q: Query, id: string, to: RemediationState,
  patch: { from?: RemediationState[]; error?: string | null; decidedBy?: string; reason?: string | null } = {}): Promise<ProposalRow | null> {
  const from = (patch.from ?? sourcesOf(to)).filter((s) => canMove(s, to));
  if (!from.length) return null;
  const final = FINAL.has(to);
  const updated = await q(
    `update remediation_proposals p
        set state=$3,
            updated_at=now(),
            started_at=case when $3='RUNNING' then now() else p.started_at end,
            finished_at=case when $4::boolean then now() else p.finished_at end,
            error=coalesce($5,p.error),
            decided_by=coalesce($6,p.decided_by),
            decided_at=case when $6::text is null then p.decided_at else now() end,
            decision_reason=coalesce($7,p.decision_reason)
      where p.id=$1 and p.state = any($2::text[])
      returning ${COLUMNS.replace(/\bp\./g, "p.")}`,
    [id, from, to, final, patch.error ? String(patch.error).slice(0, 1000) : null, patch.decidedBy ?? null,
      patch.reason ? plain(patch.reason).slice(0, 500) : null],
  );
  return (updated.rows[0] as ProposalRow | undefined) ?? null;
}

export async function createProposal(q: Query, organizationId: string, createdBy: string, input: ProposalInput): Promise<ProposalRow> {
  const id = uuidv7();
  const inserted = await q(
    `insert into remediation_proposals(id,organization_id,device_id,alert_id,created_by,title,diagnosis,risk,steps,verify,
       wait_seconds,steps_hash,state,expires_at)
     values($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,'PROPOSED',now() + ($13::int * interval '1 minute'))
     returning id`,
    [id, organizationId, input.deviceId, input.alertId, createdBy.slice(0, 200), input.title, input.diagnosis,
      proposalRisk(input.steps), JSON.stringify(input.steps), JSON.stringify(input.verify), input.waitSeconds,
      stepsHash(input.steps), input.expiresMinutes],
  );
  return (await getProposal(q, organizationId, inserted.rows[0].id))!;
}

// ---- proposing (MCP) ---------------------------------------------------------------

export type ProposeDeps = {
  query: Query;
  audit(deviceId: string | null, outcome: string, detail: Record<string, unknown>): Promise<void>;
  notify(row: ProposalRow, event: "proposed"): void;
};

/** Who proposed it, as the apps show it: the AI client and the principal. */
export function proposer(principal: Principal) {
  const client = principal.oauthClientName ? redactSecrets(String(principal.oauthClientName)).slice(0, 80) : null;
  return (client ? `${client} (${principal.actor})` : principal.actor).slice(0, 200);
}

/** remediation_propose: creates a PROPOSED row; never runs anything. */
export async function proposeRemediation(principal: Principal, raw: unknown, deps: ProposeDeps): Promise<{ status: number; body: unknown }> {
  if (!roleAtLeast(principal, "operator")) return { status: 403, body: { error: "forbidden", required_role: "operator" } };
  const checked = validateProposal(raw);
  if (!checked.ok) {
    await deps.audit(null, "error", { error: checked.invalid.error, ...(checked.invalid.step !== undefined ? { step: checked.invalid.step } : {}) });
    return { status: 400, body: checked.invalid };
  }
  const input = checked.value;
  const org = principal.organizationId;
  const q = deps.query;
  const device = (await q("select id,name,capabilities from devices where id=$1 and organization_id=$2 and revoked_at is null",
    [input.deviceId, org])).rows[0];
  if (!device) return { status: 404, body: { error: "device_not_found", message: "no such agent device in this workspace" } };
  if (input.alertId) {
    const alert = (await q("select device_id from alert_events where id=$1 and organization_id=$2", [input.alertId, org])).rows[0];
    if (!alert) return { status: 404, body: { error: "alert_not_found" } };
    if (alert.device_id !== input.deviceId) return { status: 400, body: { error: "alert_target_mismatch", message: "the alert is about another target" } };
  }
  for (const [index, step] of input.steps.entries()) {
    if (step.tool === "scheduled_task_run_now") {
      const task = (await q("select device_id from scheduled_tasks where id=$1 and organization_id=$2", [step.args.task_id, org])).rows[0];
      if (!task) return { status: 404, body: { error: "scheduled_task_not_found", step: index } };
      if (task.device_id !== input.deviceId) {
        return { status: 400, body: { error: "scheduled_task_target_mismatch", step: index, message: "the scheduled task runs on another target" } };
      }
    }
    if (step.tool === "machine_power") {
      if (!confirmNameMatches(device.name, String(step.args.confirm_name))) {
        return { status: 400, body: { error: "confirm_name_mismatch", step: index, message: "confirm_name must be exactly the device's name as targets_list shows it" } };
      }
      if (!hasCapability(device.capabilities, POWER_CAPABILITY)) {
        return { status: 400, body: { error: "agent_update_required", step: index, message: "this device's agent cannot restart the machine safely; update it first" } };
      }
    }
  }
  for (const [index, check] of input.verify.entries()) {
    if (check.kind === "endpoint_ok") {
      const found = (await q("select 1 from endpoint_checks where id=$1 and organization_id=$2", [check.args.check_id, org])).rowCount;
      if (!found) return { status: 404, body: { error: "endpoint_check_not_found", check: index } };
    }
    if (check.kind === "alert_resolved") {
      const found = (await q("select 1 from alert_events where id=$1 and organization_id=$2", [check.args.alert_id, org])).rowCount;
      if (!found) return { status: 404, body: { error: "alert_not_found", check: index } };
    }
  }
  if (await pendingCount(q, org) >= MAX_OPEN_PROPOSALS) {
    return { status: 429, body: { error: "too_many_open_proposals", message: `at most ${MAX_OPEN_PROPOSALS} proposals may wait for a decision; ask the person to decide the open ones first` } };
  }
  const row = await createProposal(q, org, proposer(principal), input);
  await deps.audit(input.deviceId, "proposed", { proposalId: row.id, risk: row.risk, steps: row.steps.map((s) => s.tool) });
  deps.notify(row, "proposed");
  return {
    status: 200,
    body: {
      proposal_id: row.id,
      state: row.state,
      risk: row.risk,
      expires_at: iso(row.expires_at),
      approval: "Waiting for the person to approve in the WECOMMANDER app",
      message: "Nothing has run. The person sees the diagnosis and every step in the app and approves or rejects it there, whatever the device's trust level. Use remediation_status with this proposal_id to follow it; do not run the steps yourself.",
    },
  };
}

// ---- deciding (REST, apps only) ---------------------------------------------------

/** Only a person in an app approves a remediation: a browser session or a
 *  signed-in WECOMMANDER app (Center token of a person). Never an MCP/OAuth
 *  client, an API token or the control key. */
export function humanApprover(principal: Principal) {
  return (principal.authKind === "session" || principal.authKind === "center") && Boolean(principal.userId);
}

/** Whether this principal may approve a remediation: the same rule approveProposal
 *  enforces (a person in an app, admin or higher). The list and detail views
 *  carry it as `canApprove`, so the apps hide "Onayla" from everyone else. */
export function canApproveRemediation(principal: Principal) {
  return humanApprover(principal) && roleAtLeast(principal, "admin");
}

export const approveBodySchema = z.object({ stepsHash: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
export const rejectBodySchema = z.object({ reason: z.string().max(500).optional() }).strict();

export type DecideResult = { status: number; body: unknown; row?: ProposalRow };

export async function approveProposal(q: Query, principal: Principal, id: string, body: unknown): Promise<DecideResult> {
  if (!humanApprover(principal)) {
    return { status: 403, body: { error: "human_approval_required", message: "a remediation is approved only by a person in a WECOMMANDER app" } };
  }
  // The same role as approving any other approval request (admin); reject and
  // cancel stay operator, since they only narrow what runs.
  if (!roleAtLeast(principal, "admin")) return { status: 403, body: { error: "forbidden", requiredRole: "admin" } };
  const parsed = approveBodySchema.safeParse(body ?? {});
  if (!parsed.success) return { status: 400, body: { error: "invalid_request", message: "body must be {stepsHash} from GET /api/remediations/:id" } };
  const row = await getProposal(q, principal.organizationId, id);
  if (!row) return { status: 404, body: { error: "remediation_not_found" } };
  const expired = await settleExpiry(q, row);
  if (expired) return { status: 409, body: { error: "remediation_expired", state: "EXPIRED" } };
  if (row.state !== "PROPOSED") return { status: 409, body: { error: "remediation_not_pending", state: row.state } };
  if (parsed.data.stepsHash !== row.steps_hash) {
    return { status: 409, body: { error: "steps_hash_mismatch", message: "the steps are not the ones shown; reload the proposal" } };
  }
  const updated = await q(
    `update remediation_proposals set state='APPROVED', decided_by=$3, decided_at=now(), updated_at=now()
      where id=$1 and organization_id=$2 and state='PROPOSED' and expires_at>now() and steps_hash=$4
      returning id`,
    [row.id, principal.organizationId, principal.actor, parsed.data.stepsHash],
  );
  if (!updated.rowCount) {
    const now = await getProposal(q, principal.organizationId, id);
    if (now && effectiveState(now) === "EXPIRED") return { status: 409, body: { error: "remediation_expired", state: "EXPIRED" } };
    return { status: 409, body: { error: "remediation_not_pending", state: now?.state ?? null } };
  }
  const after = (await getProposal(q, principal.organizationId, id))!;
  return { status: 200, body: { ok: true, item: detailView(after) }, row: after };
}

export async function rejectProposal(q: Query, principal: Principal, id: string, body: unknown): Promise<DecideResult> {
  if (!humanApprover(principal)) {
    return { status: 403, body: { error: "human_approval_required", message: "a remediation is decided only by a person in a WECOMMANDER app" } };
  }
  if (!roleAtLeast(principal, "operator")) return { status: 403, body: { error: "forbidden", requiredRole: "operator" } };
  const parsed = rejectBodySchema.safeParse(body ?? {});
  if (!parsed.success) return { status: 400, body: { error: "invalid_request", message: "body is {reason?} (at most 500 characters)" } };
  const row = await getProposal(q, principal.organizationId, id);
  if (!row) return { status: 404, body: { error: "remediation_not_found" } };
  if (await settleExpiry(q, row)) return { status: 409, body: { error: "remediation_expired", state: "EXPIRED" } };
  const moved = await moveProposal(q, row.id, "REJECTED", { from: ["PROPOSED"], decidedBy: principal.actor, reason: parsed.data.reason ?? null });
  if (!moved) return { status: 409, body: { error: "remediation_not_pending", state: row.state } };
  const after = (await getProposal(q, principal.organizationId, id))!;
  return { status: 200, body: { ok: true, item: detailView(after) }, row: after };
}

/** Cancel: stops a proposal before its next step (only narrows, any operator). */
export async function cancelProposal(q: Query, principal: Principal, id: string): Promise<DecideResult> {
  if (!roleAtLeast(principal, "operator")) return { status: 403, body: { error: "forbidden", requiredRole: "operator" } };
  const row = await getProposal(q, principal.organizationId, id);
  if (!row) return { status: 404, body: { error: "remediation_not_found" } };
  if (await settleExpiry(q, row)) return { status: 409, body: { error: "remediation_expired", state: "EXPIRED" } };
  const moved = await moveProposal(q, row.id, "CANCELLED", { from: ["PROPOSED", "APPROVED", "RUNNING"],
    error: row.state === "RUNNING" ? "cancelled by the person; no further step runs" : null,
    ...(row.state === "PROPOSED" ? { decidedBy: principal.actor } : {}) });
  if (!moved) return { status: 409, body: { error: "remediation_not_cancellable", state: row.state } };
  const after = (await getProposal(q, principal.organizationId, id))!;
  return { status: 200, body: { ok: true, item: detailView(after) }, row: after };
}

/** Writes EXPIRED for a PROPOSED row past its expiry; true when it is expired. */
async function settleExpiry(q: Query, row: ProposalRow) {
  if (row.state === "EXPIRED") return true;
  if (row.state !== "PROPOSED" || new Date(row.expires_at).getTime() > Date.now()) return false;
  await q("update remediation_proposals set state='EXPIRED', finished_at=now(), updated_at=now() where id=$1 and state='PROPOSED' and expires_at<=now()",
    [row.id]);
  return true;
}

// ---- running (the gateway worker) ---------------------------------------------------

export type StepOutcome = { state: StepResult["state"]; operationId: string | null; error: string | null; runId?: string | null };

export type WorkerDeps = {
  query: Query;
  /** One approved operation (DeviceRouter.requestOperation with a gateway-issued token). */
  runOperation(deviceId: string, action: AgentAction, options: {
    organizationId: string; requestedBy: string; idempotencyKey: string; requestHash: string; summary?: string;
  }): Promise<{ operation: OperationRow; data: unknown; replayed: boolean }>;
  /** A read-only agent request (verification). */
  read(deviceId: string, action: AgentAction): Promise<unknown>;
  /** Runs a scheduled task once and waits for its run (SCHEDULED_RUN_WAIT_MS). */
  runScheduledTask(organizationId: string, taskId: string, deviceId: string, requestedBy: string): Promise<StepOutcome>;
  /** Probes an endpoint check now and stores the result. */
  probeEndpoint(organizationId: string, checkId: string): Promise<{ ok: boolean; error?: string | null } | null>;
  audit(row: ProposalRow, tool: string, outcome: string, detail: Record<string, unknown>): Promise<void>;
  notify(row: ProposalRow, event: "succeeded" | "failed"): void;
  sleep?(ms: number): Promise<void>;
  log?(line: string): void;
};

const UNCERTAIN: ReadonlySet<string> = new Set(["UNKNOWN", "INTERRUPTED", "ACCEPTED", "RUNNING", "DISPATCHED", "APPROVED"]);

export class RemediationWorker {
  private readonly active = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  constructor(private readonly deps: WorkerDeps) {}

  /** Proposals this gateway process is running now. */
  running() { return new Set(this.active); }

  /** Starts an APPROVED proposal (claim is atomic: one gateway runs it). */
  kick(id: string) {
    if (this.active.has(id)) return;
    this.active.add(id);
    void this.run(id)
      .catch((error) => this.deps.log?.(`remediation ${id.slice(0, 8)}: ${error instanceof Error ? error.message.slice(0, 200) : "error"}`))
      .finally(() => this.active.delete(id));
  }

  start(intervalMs = 15_000) {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.sweep().catch(() => undefined); }, intervalMs);
    this.timer.unref();
    void this.sweep().catch(() => undefined);
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** Expires old proposals, starts approved ones left by a restart, settles runs whose gateway stopped. */
  async sweep() {
    const q = this.deps.query;
    const expired = await q(
      `update remediation_proposals set state='EXPIRED', finished_at=now(), updated_at=now()
        where state='PROPOSED' and expires_at<=now() returning ${COLUMNS.replace(/p\./g, "")}`);
    for (const row of expired.rows as ProposalRow[]) await this.deps.audit(row, "remediation.expire", "expired", { proposalId: row.id });
    const approved = await q("select id from remediation_proposals where state='APPROVED' order by decided_at limit 20");
    for (const row of approved.rows) this.kick(row.id);
    const stale = await q(
      `select id,state,step_results from remediation_proposals
        where state in ('RUNNING','VERIFYING') and updated_at < now() - ($1::int * interval '1 millisecond') limit 50`,
      [STALE_RUN_MS]);
    for (const row of stale.rows as Array<Pick<ProposalRow, "id" | "state" | "step_results">>) {
      if (this.active.has(row.id)) continue;
      const results = (row.step_results ?? []).filter(Boolean) as StepResult[];
      const to: RemediationState = row.state === "VERIFYING" ? "VERIFY_FAILED"
        : results.some((r) => r.state === "SUCCEEDED" || UNCERTAIN.has(r.state) || r.state === "RUNNING_STEP") ? "PARTIAL" : "FAILED";
      const moved = await moveProposal(q, row.id, to, { from: [row.state], error: "the gateway stopped during the run; nothing is retried" });
      if (moved) {
        await this.deps.audit(moved, "remediation.state", to.toLowerCase(), { proposalId: moved.id, reason: "gateway_stopped" });
        this.deps.notify(moved, "failed");
      }
    }
  }

  private async setStep(id: string, index: number, result: StepResult) {
    await this.deps.query(
      `update remediation_proposals
          set step_results=jsonb_set(
                case when jsonb_array_length(step_results) > $2 then step_results
                     else step_results || (select coalesce(jsonb_agg('null'::jsonb), '[]'::jsonb)
                                             from generate_series(1, $2 + 1 - jsonb_array_length(step_results))) end,
                array[$2::text], $3::jsonb),
              updated_at=now()
        where id=$1`,
      [id, index, JSON.stringify(result)]);
  }

  private async stateOf(id: string): Promise<RemediationState | null> {
    return (await this.deps.query("select state from remediation_proposals where id=$1", [id])).rows[0]?.state ?? null;
  }

  async run(id: string) {
    const q = this.deps.query;
    const claimed = await q(
      `update remediation_proposals set state='RUNNING', started_at=now(), updated_at=now()
        where id=$1 and state='APPROVED' returning id,organization_id`, [id]);
    if (!claimed.rowCount) return;
    const row = (await getProposal(q, claimed.rows[0].organization_id, id))!;
    await this.deps.audit(row, "remediation.state", "running", { proposalId: id, decidedBy: row.decided_by });
    const steps = row.steps;
    let succeeded = 0;
    for (const [index, step] of steps.entries()) {
      // Cancelled (or settled elsewhere) before this step: no further step runs.
      if (await this.stateOf(id) !== "RUNNING") {
        await this.skipFrom(id, index, steps.length);
        return;
      }
      const startedAt = new Date().toISOString();
      await this.setStep(id, index, { state: "RUNNING_STEP", operationId: null, error: null, startedAt });
      const outcome = await this.runStep(row, index, step);
      await this.setStep(id, index, { ...outcome, startedAt, finishedAt: new Date().toISOString() });
      await this.deps.audit(row, `remediation.step.${step.tool}`, outcome.state === "SUCCEEDED" ? "success" : "error", {
        proposalId: id, step: index, state: outcome.state, ...(outcome.operationId ? { operationId: outcome.operationId } : {}),
        ...(outcome.runId ? { runId: outcome.runId } : {}), ...(outcome.error ? { error: redactSecrets(outcome.error).slice(0, 200) } : {}),
      });
      if (outcome.state !== "SUCCEEDED") {
        await this.skipFrom(id, index + 1, steps.length);
        const to: RemediationState = succeeded > 0 || UNCERTAIN.has(outcome.state) ? "PARTIAL" : "FAILED";
        const moved = await moveProposal(q, id, to, { from: ["RUNNING"],
          error: `step ${index + 1} (${step.tool}) ended ${outcome.state}${outcome.error ? `: ${redactSecrets(outcome.error).slice(0, 300)}` : ""}` });
        if (moved) {
          await this.deps.audit(moved, "remediation.state", to.toLowerCase(), { proposalId: id, step: index });
          this.deps.notify(moved, "failed");
        }
        return;
      }
      succeeded++;
    }
    const verifying = await moveProposal(q, id, "VERIFYING", { from: ["RUNNING"] });
    if (!verifying) return; // cancelled after the last step: nothing more runs
    await this.deps.audit(verifying, "remediation.state", "verifying", { proposalId: id });
    const results: CheckResult[] = [];
    if (row.verify.length) {
      // When the steps finished, on the database clock (the VERIFYING move
      // stamped updated_at=now()): metric samples are stamped on the same
      // clock with the time they were read, so metric_below only counts
      // readings taken after the last step, however long the wait ran.
      const stepsDoneAt = verifying.updated_at ? new Date(verifying.updated_at) : new Date();
      await (this.deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))))(row.wait_seconds * 1000);
      for (const [index, check] of row.verify.entries()) {
        const result = await this.runCheck(row, check, stepsDoneAt).catch((error): CheckResult =>
          ({ ok: false, observed: `check failed: ${error instanceof Error ? redactSecrets(error.message).slice(0, 200) : "error"}` }));
        results.push(result);
        await q("update remediation_proposals set verify_results=$2::jsonb, updated_at=now() where id=$1",
          [id, JSON.stringify([...results, ...row.verify.slice(index + 1).map(() => null)])]);
      }
    }
    const to: RemediationState = results.every((r) => r.ok) ? "SUCCEEDED" : "VERIFY_FAILED";
    const done = await moveProposal(q, id, to, { from: ["VERIFYING"],
      ...(to === "VERIFY_FAILED" ? { error: "a verification check did not pass" } : {}) });
    if (done) {
      await this.deps.audit(done, "remediation.state", to.toLowerCase(), { proposalId: id, checks: results.length });
      this.deps.notify(done, to === "SUCCEEDED" ? "succeeded" : "failed");
    }
  }

  private async skipFrom(id: string, from: number, count: number) {
    for (let i = from; i < count; i++) await this.setStep(id, i, { state: "SKIPPED", operationId: null, error: null });
  }

  /** One step as one approved operation; the remediation approval is its human approval. */
  async runStep(row: ProposalRow, index: number, step: Step): Promise<StepOutcome> {
    const deviceId = row.device_id;
    if (!deviceId) return { state: "FAILED", operationId: null, error: "the proposal has no agent device" };
    const requestedBy = `remediation ${row.id.slice(0, 8)} (approved by ${row.decided_by ?? "?"})`.slice(0, 200);
    if (step.tool === "scheduled_task_run_now") {
      return this.deps.runScheduledTask(row.organization_id, String(step.args.task_id), deviceId, requestedBy)
        .catch((error) => ({ state: "FAILED" as const, operationId: null, error: error instanceof Error ? error.message : "scheduled_task_failed" }));
    }
    const q = this.deps.query;
    const device = (await q("select name,capabilities from devices where id=$1 and organization_id=$2 and revoked_at is null",
      [deviceId, row.organization_id])).rows[0];
    if (!device) return { state: "FAILED", operationId: null, error: "device_not_found" };
    let action: AgentAction;
    try {
      action = stepAction(step, step.tool === "machine_power" ? device.name : null);
      agentActionSchema.parse(action);
    } catch {
      return { state: "FAILED", operationId: null, error: "invalid_step_arguments" };
    }
    if (action.kind === "machine_power") {
      if (!confirmNameMatches(device.name, action.confirmName)) return { state: "FAILED", operationId: null, error: "confirm_name_mismatch" };
      if (!hasCapability(device.capabilities, POWER_CAPABILITY)) return { state: "FAILED", operationId: null, error: "agent_update_required" };
      if (await pendingPowerOperation(q, { organizationId: row.organization_id, deviceId })) {
        return { state: "FAILED", operationId: null, error: "power_pending" };
      }
    }
    try {
      // Bound to the proposal, the step index and the step's arguments: the
      // same step can never run a second time (a replay returns its operation).
      const done = await this.deps.runOperation(deviceId, action, {
        organizationId: row.organization_id,
        requestedBy,
        idempotencyKey: `remediation:${row.id}:${index}`,
        requestHash: crypto.createHash("sha256").update(canonicalJson([row.id, index, step.tool, step.args])).digest("hex"),
      });
      if (action.kind === "machine_power" && !done.replayed) {
        await recordPowerOperation(q, { organizationId: row.organization_id, deviceId }, {
          action: "restart", requestedBy, delaySeconds: action.delaySeconds ?? 5, result: done.data,
        }).catch(() => undefined);
      }
      return { state: done.operation.state === "SUCCEEDED" ? "SUCCEEDED" : done.operation.state, operationId: done.operation.id, error: null };
    } catch (error) {
      if (error instanceof OperationFailed) {
        return { state: error.operationState, operationId: error.operationId, error: error.message };
      }
      return { state: "FAILED", operationId: null, error: error instanceof Error ? error.message : "step_failed" };
    }
  }

  /** One read-only verification check. */
  async runCheck(row: ProposalRow, check: Check, stepsDoneAt: Date): Promise<CheckResult> {
    const a = check.args as Record<string, any>;
    const q = this.deps.query;
    const deviceId = row.device_id!;
    switch (check.kind) {
      case "service_active": {
        const data = await this.deps.read(deviceId, { kind: "service_list" }) as { items?: Array<Record<string, unknown>> };
        const unit = String(a.unit);
        const item = (data?.items ?? []).find((s) => s.unit === unit || s.name === unit);
        if (!item) return { ok: false, observed: `${unit} not found` };
        const state = String(item.activeState ?? "unknown");
        const ok = check.expect === "inactive" ? state === "inactive" || state === "failed" : state === "active";
        return { ok, observed: `activeState ${state}` };
      }
      case "container_running": {
        const want = String(a.container).replace(/^\//, "");
        const ref = want.includes("@") ? want.slice(0, want.indexOf("@")) : want;
        const data = await this.deps.read(deviceId, { kind: "docker_containers_list" }) as { daemons?: Array<{ daemon?: string; containers?: Array<Record<string, unknown>> }> };
        const daemon = dockerTarget(a).daemon;
        const containers = (data?.daemons ?? []).filter((d) => !d.daemon || d.daemon === daemon).flatMap((d) => d.containers ?? []);
        const found = containers.find((c) => c.name === ref || (typeof c.id === "string" && ref.length >= 12 && c.id.startsWith(ref)));
        if (!found) return { ok: check.expect === "stopped", observed: "container not found" };
        const state = String(found.state ?? "unknown");
        return { ok: check.expect === "stopped" ? state !== "running" : state === "running", observed: `state ${state}` };
      }
      case "disk_below": {
        const data = await this.deps.read(deviceId, { kind: "health_snapshot", top: 1 }) as { disks?: Array<{ mount?: string; usedPercent?: number }> };
        const disk = (data?.disks ?? []).find((d) => d.mount === a.mount);
        if (!disk || typeof disk.usedPercent !== "number") return { ok: false, observed: `${String(a.mount).slice(0, 200)} not found` };
        return { ok: disk.usedPercent < Number(a.percent), observed: `${disk.usedPercent}% used` };
      }
      case "endpoint_ok": {
        const result = await this.deps.probeEndpoint(row.organization_id, String(a.check_id));
        if (!result) return { ok: false, observed: "endpoint check not found" };
        return { ok: result.ok, observed: result.ok ? "ok" : `failed: ${String(result.error ?? "check_failed").slice(0, 120)}` };
      }
      case "alert_resolved": {
        const alert = (await q("select state from alert_events where id=$1 and organization_id=$2", [a.alert_id, row.organization_id])).rows[0];
        if (!alert) return { ok: false, observed: "alert not found" };
        return { ok: alert.state === "resolved", observed: `alert ${alert.state}` };
      }
      case "metric_below": {
        const column = METRICS[a.metric as keyof typeof METRICS];
        const samples = Number(a.samples ?? 3);
        const rows = (await q(
          `select ${column} as v from device_metric_samples
            where organization_id=$1 and device_id=$2 and online and at > $3 and ${column} is not null
            order by at desc limit $4`,
          [row.organization_id, deviceId, stepsDoneAt, samples])).rows as Array<{ v: number }>;
        if (rows.length < samples) return { ok: false, observed: `only ${rows.length} of ${samples} samples since the steps ran` };
        const values = rows.map((r) => Number(r.v));
        const max = Math.max(...values);
        return { ok: values.every((v) => v < Number(a.value)), observed: `max ${Math.round(max * 10) / 10} over ${values.length} samples` };
      }
    }
  }
}

// ---- notifications -----------------------------------------------------------------

/** The mail an admin gets (no step arguments: the app shows them after sign-in). */
export function remediationMail(row: ProposalRow, event: "proposed" | "succeeded" | "failed", base: string) {
  const device = row.device_name || row.device_id || row.ssh_target_id || "?";
  const title = row.title.replace(/[\r\n\t]+/g, " ").slice(0, 120);
  const link = `${base.replace(/\/+$/, "")}/approvals`;
  if (event === "proposed") {
    return {
      subject: `WECOMMANDER: yapay zekâ düzeltme önerisi onay bekliyor · ${device}`.slice(0, 160),
      text: `Bir yapay zekâ istemcisi bir düzeltme önerdi ve onayınızı bekliyor. Onaylanmadan hiçbir adım çalışmaz.\n\n` +
        `Cihaz: ${device}\nÖneri: ${title}\nRisk: ${row.risk}\nAdım sayısı: ${row.steps.length}\n` +
        `Son geçerlilik: ${new Date(row.expires_at).toISOString().replace("T", " ").slice(0, 16)} UTC\n\n` +
        `Adımları WECOMMANDER uygulamasında (Öneriler) inceleyip onaylayın ya da reddedin.\n\n` +
        `---\nAn AI client proposed a remediation on ${device}; nothing runs until a person approves it in the WECOMMANDER app. ${link}`,
    };
  }
  const state = row.state;
  return {
    subject: `WECOMMANDER: düzeltme ${state === "SUCCEEDED" ? "tamamlandı" : "tamamlanamadı"} (${state}) · ${device}`.slice(0, 160),
    text: `Onaylanan düzeltme sona erdi: ${state}.\n\nCihaz: ${device}\nÖneri: ${title}\n` +
      (row.error ? `Ayrıntı: ${redactSecrets(row.error).replace(/[\r\n]+/g, " ").slice(0, 300)}\n` : "") +
      `\nSonuçlar WECOMMANDER uygulamasında (Öneriler). Hiçbir adım kendiliğinden yeniden denenmez.\n\n` +
      `---\nThe approved remediation on ${device} ended ${state}. Nothing is retried automatically.`,
  };
}
