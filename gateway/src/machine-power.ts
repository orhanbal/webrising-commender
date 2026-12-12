// Safe machine restart and shutdown (P4, INF-13).
//
// One typed action, machine_power {action: restart|shutdown, confirmName,
// delaySeconds 0-300 (default 5)}, for agent devices and shared SSH servers,
// from the apps (REST, the admin's click is the approval of that one action,
// like the Servisler buttons) and from MCP (a human approval on every call:
// never automatic, not under full trust, not on the allowlist, not in a
// timed period).
//
// confirmName must equal the device's (or SSH server's) name exactly
// (case-sensitive, trimmed): the gateway checks it against its own record,
// signs the device's name into the agent's action (deviceName), and the
// agent checks again against that name or its hostname. The machine answers
// before it goes down (the delay), with its current boot id (Linux) and
// boot time.
//
// Every operation is a power_operations row. A watcher (every 30 s,
// POWER_WATCH_SECONDS) follows it: scheduled → went_down when the device
// disconnects (an SSH server's overview stops answering) → back when it is
// reachable again with another boot id or boot time. A restart that is not
// back 15 minutes after its scheduled time is timed_out and opens a critical
// restart_failed alert (resolved if it comes back later). A shutdown is
// went_down when it disconnects; it opens no alert, and one that never goes
// down is failed. While a planned restart or shutdown runs, the offline rule
// stays quiet for that device (alert-sampler.ts).

import { z } from "zod";
import type { AlertChange, AlertStore, AlertTarget } from "./alert-sampler.js";

type Query = (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;

export const POWER_ACTIONS = ["restart", "shutdown"] as const;
export type PowerAction = (typeof POWER_ACTIONS)[number];
export const POWER_DEFAULT_DELAY = 5;
export const POWER_MAX_DELAY = 300;
/** A restart must be back within this long after its scheduled time. */
export const RESTART_DEADLINE_MS = 15 * 60_000;
/** Operations are followed (and keep the offline rule quiet) at most this long. */
export const POWER_WATCH_MS = 24 * 60 * 60_000;
/** "Geri geldi" stays on the card this long. */
export const POWER_BACK_VISIBLE_MS = 60 * 60_000;
/** Boot times closer than this are the same boot (Windows derives it from the uptime). */
export const BOOT_TIME_TOLERANCE_MS = 60_000;
/** The agent capability that says it supports machine_power and reports bootId/bootTime. */
export const POWER_CAPABILITY = "machine-power";

/** Actions (and tools) that need a human approval on every call, whatever
 *  the device's or SSH server's trust: full trust and the allowlist never
 *  stand in for it. The apps' click is that approval (REST, admin). */
export const NEVER_AUTO_APPROVED: ReadonlySet<string> = new Set(["machine_power"]);

export type PowerState = "scheduled" | "went_down" | "back" | "failed" | "timed_out";

const nameText = z.string().max(300);

/** POST /api/devices/:id/power and /api/ssh-targets/:id/power. */
export const powerBodySchema = z.object({
  action: z.enum(POWER_ACTIONS),
  confirmName: nameText,
  delaySeconds: z.number().int().min(0).max(POWER_MAX_DELAY).default(POWER_DEFAULT_DELAY),
}).strict();
export type PowerBody = z.infer<typeof powerBodySchema>;

/** MCP arguments (snake_case). */
export const powerToolSchema = z.object({
  action: z.enum(POWER_ACTIONS),
  confirm_name: nameText,
  delay_seconds: z.number().int().min(0).max(POWER_MAX_DELAY).default(POWER_DEFAULT_DELAY),
});

/** The typed name is the record's name: exact, case-sensitive, surrounding spaces ignored. */
export function confirmNameMatches(recordName: string | null | undefined, typed: string | null | undefined): boolean {
  const expected = String(recordName ?? "").trim();
  const given = String(typed ?? "").trim();
  return expected.length > 0 && given === expected && !/[\r\n\0]/.test(given);
}

export const NAME_MISMATCH_MESSAGE =
  "The typed name does not match this machine's name exactly (case-sensitive). Nothing was sent.";

/** The agent action; deviceName is the gateway's record, signed into the approval. */
export function powerAction(body: { action: PowerAction; confirmName: string; delaySeconds: number }, deviceName: string) {
  return {
    kind: "machine_power" as const,
    action: body.action,
    confirmName: body.confirmName.trim(),
    deviceName: deviceName.trim(),
    delaySeconds: body.delaySeconds,
  };
}

// ---------------------------------------------------------------------------
// REST: routes and the checks before anything is sent
// ---------------------------------------------------------------------------

export type PowerRoute = { deviceId: string | null; targetId: string | null; posting: boolean };

const DEVICE_POWER = /^\/api\/devices\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/power$/i;
const SSH_POWER = /^\/api\/ssh-targets\/(ssh-[0-9a-f]{24})\/power$/;

/** GET (the latest operation) or POST (restart / shut down) of a device or SSH server. */
export function matchPowerRoute(method: string, pathname: string): PowerRoute | null {
  if (method !== "GET" && method !== "POST") return null;
  const device = DEVICE_POWER.exec(pathname);
  const ssh = device ? null : SSH_POWER.exec(pathname);
  if (!device && !ssh) return null;
  return { deviceId: device ? device[1]!.toLowerCase() : null, targetId: ssh ? ssh[1]! : null, posting: method === "POST" };
}

/** Reading the state is for every member; restarting is the admin's. */
export function powerRole(route: PowerRoute): "viewer" | "admin" {
  return route.posting ? "admin" : "viewer";
}

export type PowerCheck = { ok: true; body: PowerBody } | { ok: false; status: number; error: string; message?: string };

/** The checks of a POST before anything reaches the machine: the body, the
 *  typed name against the record, a read-only SSH server, an agent too old. */
export function checkPowerRequest(input: { body: unknown; recordName: string; preset?: string | null; capabilities?: unknown; agent: boolean }): PowerCheck {
  const parsed = powerBodySchema.safeParse(input.body);
  if (!parsed.success) return { ok: false, status: 400, error: "invalid_request" };
  if (!confirmNameMatches(input.recordName, parsed.data.confirmName)) {
    return { ok: false, status: 422, error: "confirm_name_mismatch", message: NAME_MISMATCH_MESSAGE };
  }
  if (!input.agent && input.preset === "readonly") {
    return { ok: false, status: 403, error: "readonly_preset",
      message: "This server is shared read-only: it cannot be restarted or shut down from WECOMMANDER." };
  }
  if (input.agent) {
    const caps = Array.isArray(input.capabilities) ? input.capabilities : [];
    if (!caps.includes(POWER_CAPABILITY)) {
      return { ok: false, status: 422, error: "agent_update_required",
        message: "Bu cihazın ajanı yeniden başlatma ve kapatmayı güvenle yapamayacak kadar eski. Önce ajanı güncelleyin." };
    }
  }
  return { ok: true, body: parsed.data };
}

// ---------------------------------------------------------------------------
// Boot identity
// ---------------------------------------------------------------------------

export type Boot = { bootId: string | null; bootTime: string | null };

function isoFrom(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Unix seconds (wc-server) or milliseconds.
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  return null;
}

function bootIdFrom(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 64) : null;
}

/** The boot from a machine_power answer, a health_snapshot or a server_overview. */
export function bootFrom(data: unknown): Boot {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  return { bootId: bootIdFrom(d.bootId), bootTime: isoFrom(d.bootTime) };
}

/** true: another boot; false: the same; null: cannot tell. */
export function bootChanged(before: Boot, now: Boot): boolean | null {
  if (before.bootId && now.bootId) return before.bootId !== now.bootId;
  if (before.bootTime && now.bootTime) {
    return Math.abs(Date.parse(before.bootTime) - Date.parse(now.bootTime)) > BOOT_TIME_TOLERANCE_MS;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Operations and their state machine
// ---------------------------------------------------------------------------

export type PowerRow = {
  id: string;
  organization_id: string;
  device_id: string | null;
  ssh_target_id: string | null;
  ssh_user_id: string | null;
  action: PowerAction;
  requested_by: string;
  requested_at: Date | string;
  delay_seconds: number;
  scheduled_at: Date | string;
  previous_boot_id: string | null;
  previous_boot_time: Date | string | null;
  state: PowerState;
  went_down_at: Date | string | null;
  back_at: Date | string | null;
  boot_id: string | null;
  boot_time: Date | string | null;
  error: string | null;
  /** Joined: the device's or SSH server's name. */
  target_name?: string | null;
};

const ms = (value: Date | string | null | undefined) => (value ? new Date(value).getTime() : NaN);

/** What the watcher saw: reachable true (answered), false (down), null (cannot tell: the computer of an SSH server is off). */
export type PowerObservation = { reachable: boolean | null } & Boot;

export type PowerStep = {
  state: PowerState;
  wentDownAt?: string;
  backAt?: string;
  boot?: Boot;
  error?: string;
  alert?: "open" | "resolve";
};

/** Whether the watcher still follows this operation. */
export function powerWatched(op: Pick<PowerRow, "state" | "requested_at">, now: number): boolean {
  if (!["scheduled", "went_down", "timed_out"].includes(op.state)) return false;
  return now - ms(op.requested_at) < POWER_WATCH_MS;
}

/** The next state of one operation, or null when nothing changes. */
export function advancePower(op: PowerRow, obs: PowerObservation, now: number): PowerStep | null {
  if (!powerWatched(op, now)) return null;
  const at = new Date(now).toISOString();
  const before: Boot = { bootId: op.previous_boot_id, bootTime: isoFrom(op.previous_boot_time) };
  if (obs.reachable === true) {
    const changed = bootChanged(before, obs);
    // Another boot; or it went down and answers again where the boots cannot be compared.
    if (changed === true || (changed === null && op.state === "went_down")) {
      return {
        state: "back", backAt: at, boot: { bootId: obs.bootId, bootTime: obs.bootTime },
        ...(op.state === "timed_out" ? { alert: "resolve" as const } : {}),
      };
    }
  }
  if (obs.reachable === false && op.state === "scheduled") {
    return { state: "went_down", wentDownAt: at };
  }
  const late = now > ms(op.scheduled_at) + RESTART_DEADLINE_MS;
  if (late && op.action === "restart" && (op.state === "scheduled" || op.state === "went_down")) {
    return { state: "timed_out", alert: "open" };
  }
  if (late && op.action === "shutdown" && op.state === "scheduled") {
    return { state: "failed", error: "did_not_go_down" };
  }
  return null;
}

/** The offline rule stays quiet for a device with a planned restart or shutdown under way. */
export function suppressesOffline(op: Pick<PowerRow, "state" | "requested_at">, now: number): boolean {
  return powerWatched(op, now);
}

export type PowerView = {
  id: string;
  action: PowerAction;
  state: PowerState;
  requestedAt: string | null;
  requestedBy: string;
  delaySeconds: number;
  scheduledAt: string | null;
  /** A restart that is not back by then is timed_out. */
  deadlineAt: string | null;
  wentDownAt: string | null;
  backAt: string | null;
  /** The boot it came back with (bootTime is when that boot started). */
  bootTime: string | null;
  bootId: string | null;
  previousBootTime: string | null;
  error: string | null;
};

export function powerView(op: PowerRow): PowerView {
  return {
    id: op.id,
    action: op.action,
    state: op.state,
    requestedAt: isoFrom(op.requested_at),
    requestedBy: op.requested_by,
    delaySeconds: op.delay_seconds,
    scheduledAt: isoFrom(op.scheduled_at),
    deadlineAt: op.action === "restart" && isoFrom(op.scheduled_at)
      ? new Date(ms(op.scheduled_at) + RESTART_DEADLINE_MS).toISOString() : null,
    wentDownAt: isoFrom(op.went_down_at),
    backAt: isoFrom(op.back_at),
    bootTime: isoFrom(op.boot_time),
    bootId: op.boot_id,
    previousBootTime: isoFrom(op.previous_boot_time),
    error: op.error,
  };
}

/** The operation a fleet card shows: under way, timed out (24 h), or back within the hour. */
export function cardPower(op: PowerRow | undefined, now: number): PowerView | null {
  if (!op) return null;
  if (powerWatched(op, now)) return powerView(op);
  if (op.state === "back" && now - ms(op.back_at) < POWER_BACK_VISIBLE_MS) return powerView(op);
  return null;
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

const COLUMNS = `p.id,p.organization_id,p.device_id,p.ssh_target_id,p.ssh_user_id,p.action,p.requested_by,p.requested_at,
  p.delay_seconds,p.scheduled_at,p.previous_boot_id,p.previous_boot_time,p.state,p.went_down_at,p.back_at,p.boot_id,
  p.boot_time,p.error`;

export type PowerTarget = { organizationId: string; deviceId?: string | null; sshTargetId?: string | null; sshUserId?: string | null };

/** Records an operation the machine accepted (state scheduled). */
export async function recordPowerOperation(query: Query, target: PowerTarget,
  op: { action: PowerAction; requestedBy: string; delaySeconds: number; result: unknown }): Promise<PowerRow> {
  const boot = bootFrom(op.result);
  const r = (op.result && typeof op.result === "object" ? op.result : {}) as Record<string, unknown>;
  const scheduled = isoFrom(r.scheduledAt) ?? new Date(Date.now() + op.delaySeconds * 1000).toISOString();
  const inserted = await query(
    `insert into power_operations(organization_id,device_id,ssh_target_id,ssh_user_id,action,requested_by,delay_seconds,
       scheduled_at,previous_boot_id,previous_boot_time)
     values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
    [target.organizationId, target.deviceId ?? null, target.sshTargetId ?? null, target.sshUserId ?? null, op.action,
      op.requestedBy.slice(0, 200), op.delaySeconds, scheduled, boot.bootId, boot.bootTime],
  );
  return inserted.rows[0] as PowerRow;
}

/** The newest operation of one device or SSH server. */
export async function latestPowerOperation(query: Query, target: PowerTarget): Promise<PowerRow | null> {
  const rows = await query(
    target.deviceId
      ? `select ${COLUMNS} from power_operations p where p.organization_id=$1 and p.device_id=$2::uuid order by p.requested_at desc limit 1`
      : `select ${COLUMNS} from power_operations p where p.organization_id=$1 and p.ssh_target_id=$2 order by p.requested_at desc limit 1`,
    [target.organizationId, target.deviceId ?? target.sshTargetId ?? null],
  );
  return (rows.rows[0] as PowerRow | undefined) ?? null;
}

/** An operation of this target still waiting for the machine to go down or come back (refuses a second one). */
export async function pendingPowerOperation(query: Query, target: PowerTarget, now = Date.now()): Promise<PowerRow | null> {
  const latest = await latestPowerOperation(query, target);
  return latest && (latest.state === "scheduled" || latest.state === "went_down") && powerWatched(latest, now) ? latest : null;
}

/** The newest operation of every device and SSH server of a workspace (last 24 h), by id. */
export async function latestPowerByTarget(query: Query, organizationId: string): Promise<Map<string, PowerRow>> {
  const rows = await query(
    `select distinct on (coalesce(p.device_id::text, p.ssh_target_id)) ${COLUMNS}
       from power_operations p
      where p.organization_id=$1 and p.requested_at > now() - interval '24 hours'
      order by coalesce(p.device_id::text, p.ssh_target_id), p.requested_at desc`,
    [organizationId],
  );
  const out = new Map<string, PowerRow>();
  for (const row of rows.rows as PowerRow[]) out.set(row.device_id ?? row.ssh_target_id ?? "", row);
  return out;
}

/** Devices whose offline alert waits: a planned restart or shutdown under way. */
export async function poweredDownDevices(query: Query, now = Date.now()): Promise<Set<string>> {
  const rows = await query(
    `select distinct on (p.device_id) p.device_id,p.state,p.requested_at
       from power_operations p
      where p.device_id is not null and p.requested_at > now() - interval '24 hours'
      order by p.device_id, p.requested_at desc`,
  );
  return new Set((rows.rows as Array<{ device_id: string; state: PowerState; requested_at: Date }>)
    .filter((r) => suppressesOffline(r, now)).map((r) => r.device_id));
}

// ---------------------------------------------------------------------------
// The watcher
// ---------------------------------------------------------------------------

export type PowerWatchDeps = {
  /** Operations still followed (scheduled, went_down, timed_out; last 24 h), with target_name. */
  active(): Promise<PowerRow[]>;
  observeDevice(deviceId: string): Promise<PowerObservation>;
  observeSsh(op: PowerRow): Promise<PowerObservation>;
  /** Applies a step if the row is still in `from`; false when another instance moved it. */
  update(op: PowerRow, step: PowerStep): Promise<boolean>;
  alerts: Pick<AlertStore, "open" | "resolve">;
  notify?(changes: AlertChange[]): Promise<void>;
  now(): number;
  log?(line: string): void;
};

export const RESTART_FAILED_MESSAGE = "yeniden başlatıldı, 15 dakika içinde geri gelmedi";

/** One round over every followed operation. */
export async function powerWatchRound(deps: PowerWatchDeps): Promise<{ checked: number; changed: number }> {
  const ops = await deps.active();
  const changes: AlertChange[] = [];
  let changed = 0;
  await Promise.all(ops.map(async (op) => {
    let obs: PowerObservation;
    try {
      obs = op.device_id ? await deps.observeDevice(op.device_id) : await deps.observeSsh(op);
    } catch {
      obs = { reachable: null, bootId: null, bootTime: null };
    }
    const step = advancePower(op, obs, deps.now());
    if (!step) return;
    try {
      if (!(await deps.update(op, step))) return;
      changed++;
      if (!step.alert) return;
      const target: AlertTarget = {
        organizationId: op.organization_id, deviceId: op.device_id, sshTargetId: op.ssh_target_id,
        name: op.target_name ?? "",
      };
      const change = step.alert === "open"
        ? await deps.alerts.open(target, { kind: "open", rule: "restart_failed", subject: "", severity: "critical", value: null, message: RESTART_FAILED_MESSAGE })
        : await deps.alerts.resolve(target, { kind: "resolve", rule: "restart_failed", subject: "", value: null });
      if (change) changes.push(change);
    } catch (error) {
      deps.log?.(`power: could not record ${step.state}: ${error instanceof Error ? error.message.slice(0, 120) : "error"}`);
    }
  }));
  if (changes.length && deps.notify) await deps.notify(changes).catch(() => undefined);
  return { checked: ops.length, changed };
}

/** The watcher's database half. */
export function pgPowerStore(query: Query): Pick<PowerWatchDeps, "active" | "update"> {
  return {
    async active() {
      return (await query(
        `select ${COLUMNS}, coalesce(d.name, t.name, '') as target_name
           from power_operations p
           left join devices d on d.id=p.device_id
           left join lateral (select ct.name from connector_targets ct where ct.target_id=p.ssh_target_id
                               and ct.organization_id=p.organization_id limit 1) t on true
          where p.state in ('scheduled','went_down','timed_out') and p.requested_at > now() - interval '24 hours'`,
      )).rows as PowerRow[];
    },
    async update(op, step) {
      const result = await query(
        `update power_operations set state=$3,
                went_down_at=coalesce($4::timestamptz, went_down_at),
                back_at=coalesce($5::timestamptz, back_at),
                boot_id=coalesce($6, boot_id), boot_time=coalesce($7::timestamptz, boot_time),
                error=coalesce($8, error), updated_at=now()
          where id=$1 and state=$2`,
        [op.id, op.state, step.state, step.wentDownAt ?? null, step.backAt ?? null,
          step.boot?.bootId ?? null, step.boot?.bootTime ?? null, step.error ?? null],
      );
      return (result.rowCount ?? 0) > 0;
    },
  };
}

export function powerWatchIntervalMs(raw = process.env.POWER_WATCH_SECONDS) {
  const seconds = Number(raw || 30);
  return Math.max(5, Number.isFinite(seconds) ? seconds : 30) * 1000;
}

/** The timer (none with intervalMs null) and a way to run one round now (the control API, for tests). */
export function startPowerWatch(deps: PowerWatchDeps, intervalMs: number | null = powerWatchIntervalMs()) {
  let chain: Promise<unknown> = Promise.resolve();
  let running = false;
  const run = () => {
    const next = chain.then(async () => {
      running = true;
      try {
        return await powerWatchRound(deps);
      } finally {
        running = false;
      }
    });
    chain = next.catch(() => undefined);
    return next;
  };
  const timer = intervalMs === null ? null : setInterval(() => {
    if (running) return;
    void run().catch((error) => deps.log?.(`power: round failed: ${error instanceof Error ? error.message.slice(0, 200) : "error"}`));
  }, intervalMs);
  timer?.unref();
  return { runNow: run, stop: () => { if (timer) clearInterval(timer); } };
}
