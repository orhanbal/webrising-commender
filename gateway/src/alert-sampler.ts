// Server-side alerts (P3): the gateway samples every device itself.
//
// Every ALERT_SAMPLE_SECONDS (default 60, at least 30) one gateway instance
// (a session advisory lock on a dedicated connection, held for the round)
// reads the same numbers as the İzleme screen, through the same fleet.ts code
// paths: health_snapshot of every connected agent device, server_overview of
// every SSH server whose computer is online. Offline devices are not
// contacted. Every 5 minutes each target's services (agent devices on
// Linux, Windows and macOS, and SSH servers), Docker containers (Linux
// agents and SSH servers) and zombie count (server_overview: Linux agents;
// SSH servers have it in every round) are read too, spread over the five
// rounds so that no single round carries all of them. One row per target per round
// goes to device_metric_samples (kept 7 days), then AlertEvaluator decides
// which alert events open or resolve. The same instance rolls the samples up
// into hourly and daily buckets (metric-history.ts) at its first round and
// then every 10 minutes.
//
// A failing device never fails the round; the round is bounded by a global
// concurrency limit and per-call timeouts. Nothing here changes a machine.

import { db } from "./db.js";
import { collectFleet, collectSshFleet, hardwareMetrics, type FleetDeviceRow, type FleetItem } from "./fleet.js";
import { healthFromStatus } from "./device-containers.js";
import { servicePlatform } from "./device-services.js";
import { presencePercentages } from "./device-presence.js";
import type { AgentAction } from "./protocol.js";
import {
  AlertEvaluator, effectiveRules, exitCodeFromStatus, openKey, type AlertEventRule, type AlertRule, type AlertSeverity, type ContainerState,
  type DeepSample, type RuleOverride, type Transition,
} from "./alerts.js";

type Query = (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;

export type SamplerDevice = FleetDeviceRow & { organization_id: string };
export type SamplerSshTarget = {
  organization_id: string;
  /** The person whose computer publishes this server (the only one who sees it). */
  user_id: string;
  target_id: string;
  name: string;
  center_name: string;
  /** That computer polled recently. */
  online: boolean;
};

export type SampleRow = {
  organizationId: string;
  deviceId: string | null;
  sshTargetId: string | null;
  online: boolean;
  cpu: number | null;
  mem: number | null;
  disk: number | null;
  diskMount: string | null;
  load1: number | null;
  swap: number | null;
  /** P5d: the hottest GPU (°C), the busiest GPU (%), the fullest GPU memory (%), the hottest CPU sensor (°C). */
  gpuTempMax: number | null;
  gpuUtilMax: number | null;
  gpuMemPct: number | null;
  cpuTemp: number | null;
};

export type AlertTarget = {
  organizationId: string; deviceId: string | null; sshTargetId: string | null; name: string;
  /** Endpoint check alerts only (endpoint-checks.ts): the check, for its mute. */
  endpointCheckId?: string | null;
};

/** An event that opened or resolved in this round (what the notifier sends). */
export type AlertChange = AlertTarget & {
  id: string;
  rule: AlertEventRule;
  subject: string;
  severity: AlertSeverity;
  state: "open" | "resolved";
  message: string;
  value: number | null;
};

export type OverrideRow = {
  organization_id: string; device_id: string | null; ssh_target_id: string | null; rule: string;
  enabled: boolean | null; threshold: number | null; clear_below: number | null; samples: number | null;
};
export type OpenEventRow = { organization_id: string; device_id: string | null; ssh_target_id: string | null; rule: string; subject: string };

export type AlertStore = {
  /** The newest sample of each target from the last 15 minutes (after a restart). */
  lastOnline(): Promise<Array<{ device_id: string | null; ssh_target_id: string | null; online: boolean }>>;
  overrides(): Promise<OverrideRow[]>;
  openEvents(): Promise<OpenEventRow[]>;
  /** `readSecondsAgo`: how long ago the round started reading (the rows are
   *  stamped with that time on the database clock, not with the insert time,
   *  so a remediation's metric_below check never counts a reading taken
   *  before its steps finished). */
  insertSamples(rows: SampleRow[], readSecondsAgo?: number): Promise<void>;
  /** null when an open event already exists (another instance, or a restart). */
  open(target: AlertTarget, t: Extract<Transition, { kind: "open" }>): Promise<AlertChange | null>;
  resolve(target: AlertTarget, t: Extract<Transition, { kind: "resolve" }>): Promise<AlertChange | null>;
  /** An open warning becomes critical; null when it is not open or not a warning any more. */
  escalate(target: AlertTarget, t: Extract<Transition, { kind: "escalate" }>): Promise<AlertChange | null>;
};

/** Between two metric rollups (metric-history.ts rollupMetrics), in the sampler's round. */
export const ROLLUP_INTERVAL_MS = 10 * 60_000;

export type SamplerDeps = {
  /** The round's lock; null when another instance holds it (skip the round). */
  lock(): Promise<{ release(): Promise<void> } | null>;
  devices(): Promise<SamplerDevice[]>;
  sshTargets(): Promise<SamplerSshTarget[]>;
  online(ids: string[]): Promise<Set<string>>;
  rttMs?(id: string): number | null;
  agentRequest(deviceId: string, action: AgentAction, signal: AbortSignal): Promise<unknown>;
  sshCall(target: SamplerSshTarget, tool: string): Promise<{ ok: true; data: unknown } | { ok: false; error: string }>;
  store: AlertStore;
  /** Devices with a planned restart or shutdown under way (machine-power.ts): their offline rule waits. */
  poweredDown?(): Promise<Set<string>>;
  /** Delivers the round's changes (and flushes waiting digests); never throws into the round. */
  notify?(changes: AlertChange[]): Promise<void>;
  now(): number;
  log(line: string): void;
  /** Devices asked at once, over every workspace (default 16). */
  concurrency?: number;
  /** Per-call timeout of the 5-minute checks (default 30 s). */
  deepTimeoutMs?: number;
  /** P5e (metric-history.ts): the metric rollup job, run inside the round's lock at the first round and then every 10 minutes. */
  rollup?(): Promise<unknown>;
  /** Between two rollups (default ROLLUP_INTERVAL_MS, 10 minutes). */
  rollupIntervalMs?: number;
};

export type SamplerState = { evaluator: AlertEvaluator; round: number; seeded: boolean; lastRollupAt: number | null };

export function newSamplerState(): SamplerState {
  return { evaluator: new AlertEvaluator(), round: 0, seeded: false, lastRollupAt: null };
}

export type RoundResult = {
  skipped: boolean;
  devices: number;
  sshTargets: number;
  contacted: number;
  /** Targets whose services, containers and zombies were read this round. */
  deepChecked: number;
  durationMs: number;
  opened: number;
  resolved: number;
};

/** A semaphore: at most `n` runs at once. */
export function limiter(n: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function limit<T>(run: () => Promise<T>): Promise<T> {
    if (active >= n) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await run();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

function withTimeout<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error("timeout")); }, ms);
  });
  return Promise.race([run(controller.signal), timeout]).finally(() => clearTimeout(timer));
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Units in the `failed` state from a service_list reply (systemd, SCM or launchd, same shape). */
export function failedServices(data: unknown): string[] | undefined {
  const items = (data as { items?: unknown })?.items;
  if (!Array.isArray(items)) return undefined;
  return items
    .filter((s: any) => s && typeof s.unit === "string" && s.activeState === "failed")
    .map((s: any) => String(s.unit).slice(0, 255))
    .slice(0, 500);
}

/** Containers from a docker_containers_list reply; undefined when a daemon could not be read. */
export function containerStates(data: unknown): ContainerState[] | undefined {
  const d = data as { dockerInstalled?: unknown; daemons?: unknown };
  if (!d || typeof d !== "object") return undefined;
  if (d.dockerInstalled === false) return [];
  if (!Array.isArray(d.daemons)) return undefined;
  const out: ContainerState[] = [];
  for (const daemon of d.daemons as any[]) {
    if (!daemon || typeof daemon !== "object") continue;
    // A daemon that did not answer: keep the previous state rather than resolve everything.
    if (typeof daemon.error === "string" && daemon.error) return undefined;
    const suffix = daemon.daemon && daemon.daemon !== "system" ? `@${String(daemon.daemon).slice(0, 20)}` : "";
    for (const c of Array.isArray(daemon.containers) ? daemon.containers : []) {
      if (!c || typeof c.name !== "string") continue;
      out.push({
        name: (c.name.replace(/^\//, "").slice(0, 200)) + suffix,
        state: String(c.state ?? ""),
        exitCode: exitCodeFromStatus(c.status),
        unhealthy: healthFromStatus(c.status) === "unhealthy",
      });
    }
  }
  return out;
}

function targetKey(kind: "agent" | "ssh", id: string) {
  return `${kind === "agent" ? "a" : "s"}:${id}`;
}

function sampleFrom(item: FleetItem, organizationId: string): SampleRow {
  const h = item.health;
  if (item.kind === "agent" && item.state === "booted") {
    // On, no one signed in (device-presence.ts): the Windows helper's numbers.
    // `online` stays "agent connected", as everywhere else.
    const p = presencePercentages(item.presence?.metrics ?? null);
    return {
      organizationId, deviceId: item.id, sshTargetId: null, online: false,
      cpu: p.cpu, mem: p.mem, disk: p.disk, diskMount: p.diskMount, load1: null, swap: null,
      ...hardwareMetrics(null),
    };
  }
  return {
    organizationId,
    deviceId: item.kind === "agent" ? item.id : null,
    sshTargetId: item.kind === "ssh" ? item.id : null,
    // Agents: connected. SSH servers: the computer that reaches them is on.
    online: item.online,
    cpu: h?.cpuPercent ?? null,
    mem: h?.memoryPercent ?? null,
    disk: h?.diskPercent ?? null,
    diskMount: h?.diskMount ?? null,
    load1: h?.load1 ?? null,
    swap: h?.swapPercent ?? null,
    ...hardwareMetrics(item.online ? h : null),
  };
}

function groupBy<T>(rows: T[], key: (row: T) => string) {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = out.get(k);
    if (list) list.push(row); else out.set(k, [row]);
  }
  return out;
}

/** The rule overrides as layers: per workspace, and per target key. */
function overrideLayers(rows: OverrideRow[]) {
  const org = new Map<string, Partial<Record<AlertRule, RuleOverride>>>();
  const target = new Map<string, Partial<Record<AlertRule, RuleOverride>>>();
  for (const r of rows) {
    const layer: RuleOverride = { enabled: r.enabled, threshold: r.threshold, clearBelow: r.clear_below, samples: r.samples };
    const key = r.device_id ? targetKey("agent", r.device_id) : r.ssh_target_id ? targetKey("ssh", r.ssh_target_id) : null;
    const map = key ? target : org;
    const k = key ?? r.organization_id;
    const entry = map.get(k) ?? {};
    entry[r.rule as AlertRule] = layer;
    map.set(k, entry);
  }
  return { org, target };
}

/** Which of the five rounds reads this target's services, containers and zombies. */
export function deepSlot(id: string) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % 5;
}

/**
 * One sampling round. The 5-minute checks run for every target once in five
 * rounds, spread over the rounds (deepSlot) so no round carries all of them;
 * `options.deep` forces them for every target (true) or skips them (false).
 */
export async function sampleRound(deps: SamplerDeps, state: SamplerState, options: { deep?: boolean } = {}): Promise<RoundResult> {
  const started = deps.now();
  const lock = await deps.lock();
  if (!lock) {
    return { skipped: true, devices: 0, sshTargets: 0, contacted: 0, deepChecked: 0, durationMs: deps.now() - started, opened: 0, resolved: 0 };
  }
  try {
    const slot = state.round % 5;
    const dueDeep = (id: string) => options.deep ?? deepSlot(id) === slot;
    let deepChecked = 0;
    const limit = limiter(Math.max(1, deps.concurrency ?? 16));
    const deepTimeout = deps.deepTimeoutMs ?? 30_000;
    const [devices, sshTargets, overrides, openRows, poweredDown] = await Promise.all([
      deps.devices(), deps.sshTargets(), deps.store.overrides(), deps.store.openEvents(),
      deps.poweredDown ? deps.poweredDown().catch(() => new Set<string>()) : Promise.resolve(new Set<string>()),
    ]);
    const online = await deps.online(devices.map((d) => d.id));

    if (!state.seeded) {
      // After a restart: who was online a moment ago, so a device that went
      // away during the restart still raises "offline".
      for (const row of await deps.store.lastOnline().catch(() => [])) {
        const key = row.device_id ? targetKey("agent", row.device_id) : row.ssh_target_id ? targetKey("ssh", row.ssh_target_id) : null;
        if (key && !state.evaluator.known(key)) state.evaluator.seedOnline(key, row.online);
      }
      state.seeded = true;
    }

    let contacted = 0;
    const deepByKey = new Map<string, DeepSample>();
    const zombiesBySsh = new Map<string, number>();

    // Before the first reading: every sample is stamped with this time.
    const readStarted = deps.now();
    // Agent devices: the İzleme code path, per workspace, under the global limit.
    const agentItems = (await Promise.all([...groupBy(devices, (d) => d.organization_id)].map(async ([org, rows]) => {
      const items = await collectFleet(org, {
        devices: async () => rows,
        online: async () => online,
        ...(deps.rttMs ? { rttMs: deps.rttMs } : {}),
        snapshot: (id, signal) => { contacted++; return deps.agentRequest(id, { kind: "health_snapshot", top: 1 }, signal); },
        now: deps.now,
        limit,
      });
      return items.map((item) => ({ org, item, row: rows.find((r) => r.id === item.id)! }));
    }))).flat();

    // SSH servers: per person (only that person sees them), the same code path.
    const sshItems = (await Promise.all([...groupBy(sshTargets, (t) => `${t.organization_id}:${t.user_id}`)].map(async ([, rows]) => {
      const byId = new Map(rows.map((t) => [t.target_id, t]));
      const items = await collectSshFleet({
        targets: async () => rows.map((t) => ({ target_id: t.target_id, name: t.name, center_name: t.center_name, online: t.online })),
        overview: async (targetId) => {
          contacted++;
          const reply = await withTimeout(deepTimeout, () => deps.sshCall(byId.get(targetId)!, "server_overview"))
            .catch((e) => ({ ok: false as const, error: e instanceof Error ? e.message : "error" }));
          if (reply.ok) {
            const z = num((reply.data as { zombies?: unknown })?.zombies);
            if (z !== null) zombiesBySsh.set(targetId, z);
          }
          return reply;
        },
        now: deps.now,
        limit,
      });
      return items.map((item) => ({ org: rows[0]!.organization_id, item, target: byId.get(item.id)! }));
    }))).flat();

    {
      const jobs: Array<Promise<void>> = [];
      const deepOf = (key: string) => {
        let d = deepByKey.get(key);
        if (!d) { d = {}; deepByKey.set(key, d); }
        return d;
      };
      const agentCall = (deviceId: string, action: AgentAction) =>
        limit(() => withTimeout(deepTimeout, (signal) => deps.agentRequest(deviceId, action, signal)));
      for (const { item, row } of agentItems) {
        if (item.status !== "online" || !dueDeep(item.id)) continue;
        deepChecked++;
        const platform = servicePlatform(row.platform);
        const key = targetKey("agent", item.id);
        if (platform) {
          jobs.push(agentCall(item.id, { kind: "service_list" })
            .then((data) => { const f = failedServices(data); if (f) deepOf(key).failedServices = f; }, () => undefined));
        }
        if (platform === "linux") {
          jobs.push(agentCall(item.id, { kind: "docker_containers_list" })
            .then((data) => { const c = containerStates(data); if (c) deepOf(key).containers = c; }, () => undefined));
          jobs.push(agentCall(item.id, { kind: "server_overview" })
            .then((data) => { const z = num((data as { zombies?: unknown })?.zombies); if (z !== null) deepOf(key).zombies = z; }, () => undefined));
        }
      }
      for (const { item, target } of sshItems) {
        if (item.status !== "online" || !dueDeep(item.id)) continue;
        deepChecked++;
        const key = targetKey("ssh", item.id);
        const sshCall = (tool: string) => limit(() => withTimeout(deepTimeout, () => deps.sshCall(target, tool)));
        jobs.push(sshCall("service_list").then((r) => {
          if (r.ok) { const f = failedServices(r.data); if (f) deepOf(key).failedServices = f; }
        }, () => undefined));
        jobs.push(sshCall("docker_containers_list").then((r) => {
          if (r.ok) { const c = containerStates(r.data); if (c) deepOf(key).containers = c; }
        }, () => undefined));
        const z = zombiesBySsh.get(item.id);
        if (z !== undefined) deepOf(key).zombies = z;
      }
      await Promise.all(jobs);
    }

    const samples = [
      ...agentItems.map(({ org, item }) => sampleFrom(item, org)),
      ...sshItems.map(({ org, item }) => sampleFrom(item, org)),
    ];
    if (samples.length) await deps.store.insertSamples(samples, Math.max(0, deps.now() - readStarted) / 1000);

    // Evaluate: defaults, then workspace, then target overrides.
    const layers = overrideLayers(overrides);
    const openByKey = new Map<string, Set<string>>();
    for (const r of openRows) {
      const key = r.device_id ? targetKey("agent", r.device_id) : r.ssh_target_id ? targetKey("ssh", r.ssh_target_id) : null;
      if (!key) continue;
      const set = openByKey.get(key) ?? new Set<string>();
      set.add(openKey(r.rule, r.subject));
      openByKey.set(key, set);
    }
    const changes: AlertChange[] = [];
    const keys = new Set<string>();
    const evaluate = async (kind: "agent" | "ssh", org: string, item: FleetItem, sample: SampleRow) => {
      const key = targetKey(kind, item.id);
      keys.add(key);
      const rules = effectiveRules(layers.org.get(org) ?? {}, layers.target.get(key));
      // A device that is on but where no one has signed in ("booted") is not
      // offline: no offline alert opens, and an open one resolves as on a
      // reconnect. Its CPU, memory and disk rules read the helper's report.
      const booted = kind === "agent" && item.state === "booted";
      const transitions = state.evaluator.observe(key, {
        online: sample.online || booted,
        cpu: sample.cpu, mem: sample.mem, disk: sample.disk, diskMount: sample.diskMount,
        gpuTemp: sample.gpuTempMax, cpuTemp: sample.cpuTemp,
      }, rules, openByKey.get(key) ?? new Set(), {
        deep: deepByKey.get(key),
        // SSH servers: "online" is the person's computer. A device being
        // restarted or shut down from WECOMMANDER is not "offline" either.
        offlineRule: kind === "agent" && !poweredDown.has(item.id),
      });
      const target: AlertTarget = { organizationId: org, deviceId: sample.deviceId, sshTargetId: sample.sshTargetId, name: item.name };
      for (const t of transitions) {
        try {
          const change = t.kind === "open" ? await deps.store.open(target, t)
            : t.kind === "escalate" ? await deps.store.escalate(target, t)
            : await deps.store.resolve(target, t);
          if (change) changes.push(change);
        } catch (error) {
          deps.log(`alerts: could not record ${t.kind} ${t.rule}: ${error instanceof Error ? error.message.slice(0, 120) : "error"}`);
        }
      }
    };
    for (let i = 0; i < agentItems.length; i++) await evaluate("agent", agentItems[i]!.org, agentItems[i]!.item, samples[i]!);
    for (let i = 0; i < sshItems.length; i++) await evaluate("ssh", sshItems[i]!.org, sshItems[i]!.item, samples[agentItems.length + i]!);
    state.evaluator.retain(keys);
    state.round++;

    if (deps.notify) await deps.notify(changes).catch(() => undefined);
    // P5e: metric rollups, by the instance that holds the round's lock.
    if (deps.rollup && (state.lastRollupAt === null || deps.now() - state.lastRollupAt >= (deps.rollupIntervalMs ?? ROLLUP_INTERVAL_MS))) {
      state.lastRollupAt = deps.now();
      try {
        await deps.rollup();
      } catch (error) {
        deps.log(`alerts: metric rollup failed: ${error instanceof Error ? error.message.slice(0, 200) : "error"}`);
      }
    }
    const result: RoundResult = {
      skipped: false,
      devices: devices.length,
      sshTargets: sshTargets.length,
      contacted,
      deepChecked,
      durationMs: deps.now() - started,
      opened: changes.filter((c) => c.state === "open").length,
      resolved: changes.filter((c) => c.state === "resolved").length,
    };
    deps.log(`alerts: round ${state.round} ${result.devices} device(s), ${result.sshTargets} SSH server(s), ` +
      `${contacted} asked, ${deepChecked} with 5-min checks, ${result.opened} opened, ${result.resolved} resolved in ${result.durationMs} ms`);
    return result;
  } finally {
    await lock.release().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// The database side
// ---------------------------------------------------------------------------

export function pgAlertStore(query: Query): AlertStore {
  const changeOf = (target: AlertTarget, row: any, state: "open" | "resolved", rule: AlertEventRule, subject: string, severity: AlertSeverity,
    message: string, value: number | null): AlertChange => ({ ...target, id: row.id, rule, subject, severity, state, message, value });
  return {
    async lastOnline() {
      return (await query(
        `select distinct on (coalesce(device_id::text, ssh_target_id)) device_id, ssh_target_id, online
           from device_metric_samples where at > now() - interval '15 minutes'
          order by coalesce(device_id::text, ssh_target_id), at desc`,
      )).rows;
    },
    async overrides() {
      return (await query(
        "select organization_id,device_id,ssh_target_id,rule,enabled,threshold,clear_below,samples from alert_rule_overrides",
      )).rows;
    },
    async openEvents() {
      return (await query(
        "select organization_id,device_id,ssh_target_id,rule,subject from alert_events where state<>'resolved'",
      )).rows;
    },
    async insertSamples(rows, readSecondsAgo = 0) {
      await query(
        `insert into device_metric_samples(organization_id,device_id,ssh_target_id,online,cpu,mem,disk,disk_mount,load1,swap,
           gpu_temp_max,gpu_util_max,gpu_mem_pct,cpu_temp,at)
         select u.*, now() - make_interval(secs => $15::float8)
           from unnest($1::uuid[],$2::uuid[],$3::text[],$4::boolean[],$5::float8[],$6::float8[],$7::float8[],$8::text[],$9::float8[],$10::float8[],
           $11::float8[],$12::float8[],$13::float8[],$14::float8[]) as u`,
        [rows.map((r) => r.organizationId), rows.map((r) => r.deviceId), rows.map((r) => r.sshTargetId), rows.map((r) => r.online),
          rows.map((r) => r.cpu), rows.map((r) => r.mem), rows.map((r) => r.disk), rows.map((r) => r.diskMount),
          rows.map((r) => r.load1), rows.map((r) => r.swap),
          rows.map((r) => r.gpuTempMax), rows.map((r) => r.gpuUtilMax), rows.map((r) => r.gpuMemPct), rows.map((r) => r.cpuTemp),
          Number.isFinite(readSecondsAgo) ? Math.min(Math.max(readSecondsAgo, 0), 3600) : 0],
      );
    },
    async open(target, t) {
      const result = await query(
        `insert into alert_events(organization_id,device_id,ssh_target_id,rule,subject,severity,value,message)
         values($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing returning id`,
        [target.organizationId, target.deviceId, target.sshTargetId, t.rule, t.subject, t.severity, t.value, t.message],
      );
      const row = result.rows[0];
      return row ? changeOf(target, row, "open", t.rule, t.subject, t.severity, t.message, t.value) : null;
    },
    async resolve(target, t) {
      const result = await query(
        `update alert_events set state='resolved', resolved_at=now(), updated_at=now()
          where organization_id=$1 and device_id is not distinct from $2::uuid and ssh_target_id is not distinct from $3::text
            and rule=$4 and subject=$5 and state<>'resolved'
          returning id,severity,message,value`,
        [target.organizationId, target.deviceId, target.sshTargetId, t.rule, t.subject],
      );
      const row = result.rows[0];
      return row ? changeOf(target, row, "resolved", t.rule, t.subject, row.severity, row.message, row.value ?? null) : null;
    },
    async escalate(target, t) {
      const result = await query(
        `update alert_events set severity='critical', value=$6, message=$7, updated_at=now()
          where organization_id=$1 and device_id is not distinct from $2::uuid and ssh_target_id is not distinct from $3::text
            and rule=$4 and subject=$5 and state<>'resolved' and severity='warning'
          returning id`,
        [target.organizationId, target.deviceId, target.sshTargetId, t.rule, t.subject, t.value, t.message],
      );
      const row = result.rows[0];
      return row ? changeOf(target, row, "open", t.rule, t.subject, "critical", t.message, t.value) : null;
    },
  };
}

/** The round's lock: a session advisory lock on its own connection. */
export async function pgSamplerLock() {
  const client = await db.connect();
  try {
    const got = await client.query<{ ok: boolean }>("select pg_try_advisory_lock(hashtext('wecommander:alert-sampler')) as ok");
    if (!got.rows[0]?.ok) {
      client.release();
      return null;
    }
  } catch (error) {
    client.release(true);
    throw error;
  }
  return {
    async release() {
      try {
        await client.query("select pg_advisory_unlock(hashtext('wecommander:alert-sampler'))");
        client.release();
      } catch {
        // Dropping the connection releases a session lock.
        client.release(true);
      }
    },
  };
}

export function sampleIntervalMs(raw = process.env.ALERT_SAMPLE_SECONDS) {
  const seconds = Number(raw || 60);
  return Math.max(30, Number.isFinite(seconds) ? seconds : 60) * 1000;
}

/** The timer (none with intervalMs null: ALERT_SAMPLER_DISABLED), and a way to run one round now (the control API, for tests). */
export function startAlertSampler(deps: SamplerDeps, intervalMs: number | null = sampleIntervalMs()) {
  const state = newSamplerState();
  let chain: Promise<unknown> = Promise.resolve();
  let running = false;
  const run = (options: { deep?: boolean } = {}) => {
    const next = chain.then(async () => {
      running = true;
      try {
        return await sampleRound(deps, state, options);
      } finally {
        running = false;
      }
    });
    chain = next.catch(() => undefined);
    return next;
  };
  const timer = intervalMs === null ? null : setInterval(() => {
    if (running) return;
    void run().catch((error) => deps.log(`alerts: round failed: ${error instanceof Error ? error.message.slice(0, 200) : "error"}`));
  }, intervalMs);
  timer?.unref();
  return { runNow: run, stop: () => { if (timer) clearInterval(timer); }, state };
}
