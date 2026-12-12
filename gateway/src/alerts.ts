// Server-side alerts (P3, INF-12): the rules and the one evaluator.
//
// The gateway samples every device itself (alert-sampler.ts) and feeds each
// sample to AlertEvaluator, which keeps the streaks in memory and answers
// which alert events open or resolve. Everything here is pure: the sampler
// persists the transitions (alert_events) and alert-notify.ts delivers them.
//
// Restart safety: the evaluator is told which events are open in the
// database, so it never opens one twice (there is also a unique partial index
// on open events) and resolves an open event whose condition is gone even
// when it lost its streaks. State rules (services, containers) take their
// first check after a start as the baseline: only a change from it alerts.
//
// No alert triggers any action on a machine: alerts are read and notified,
// nothing else ("Alarmdan tetiklenen hiçbir işlem onaysız çalışmaz").

import { z } from "zod";

export const ALERT_RULES = [
  "disk_full", "cpu_high", "memory_high", "offline", "service_failed", "container_down", "zombies",
  "gpu_temp_high", "cpu_temp_high",
  "endpoint_down", "endpoint_slow", "tls_expiry",
] as const;
export type AlertRule = (typeof ALERT_RULES)[number];
/** Endpoint check rules (P5b, endpoint-checks.ts): workspace settings only,
 *  no per-device or per-server overrides (a check is paused instead). */
export const ENDPOINT_RULES = ["endpoint_down", "endpoint_slow", "tls_expiry"] as const;
export type EndpointRule = (typeof ENDPOINT_RULES)[number];
export function isEndpointRule(rule: string): rule is EndpointRule {
  return (ENDPOINT_RULES as readonly string[]).includes(rule);
}
/** The rules a device or SSH server has (and may override). */
export const TARGET_RULES = ALERT_RULES.filter((r) => !isEndpointRule(r)) as Exclude<AlertRule, EndpointRule>[];
/** Events that no sampled rule raises: restart_failed (machine-power.ts: a
 *  restart from WECOMMANDER not back within 15 minutes, critical). They have
 *  no thresholds or overrides; mutes and notification preferences apply. */
export const EVENT_RULES = ["restart_failed"] as const;
export type AlertEventRule = AlertRule | (typeof EVENT_RULES)[number];
export type AlertSeverity = "warning" | "critical";
export const ALERT_SEVERITIES = ["warning", "critical"] as const;

export type RuleConfig = {
  enabled: boolean;
  /** percent rules: open at value >= threshold; zombies: count; celsius rules: °C. null for state rules. */
  threshold: number | null;
  /** percent and count rules: resolve at value < clearBelow. null for state rules. */
  clearBelow: number | null;
  /** Consecutive samples (one a minute) at or over the threshold before it opens. */
  samples: number;
};

type RuleKind = "percent" | "count" | "state" | "ms" | "celsius";

export const RULE_META: Record<AlertRule, { severity: AlertSeverity; kind: RuleKind; defaults: RuleConfig; maxSamples: number }> = {
  disk_full: { severity: "critical", kind: "percent", defaults: { enabled: true, threshold: 90, clearBelow: 85, samples: 2 }, maxSamples: 60 },
  cpu_high: { severity: "warning", kind: "percent", defaults: { enabled: true, threshold: 90, clearBelow: 85, samples: 5 }, maxSamples: 60 },
  memory_high: { severity: "warning", kind: "percent", defaults: { enabled: true, threshold: 90, clearBelow: 85, samples: 5 }, maxSamples: 60 },
  offline: { severity: "critical", kind: "state", defaults: { enabled: true, threshold: null, clearBelow: null, samples: 2 }, maxSamples: 60 },
  service_failed: { severity: "warning", kind: "state", defaults: { enabled: true, threshold: null, clearBelow: null, samples: 1 }, maxSamples: 1 },
  container_down: { severity: "warning", kind: "state", defaults: { enabled: true, threshold: null, clearBelow: null, samples: 1 }, maxSamples: 1 },
  zombies: { severity: "warning", kind: "count", defaults: { enabled: true, threshold: 20, clearBelow: 10, samples: 1 }, maxSamples: 1 },
  // Temperatures (P5d, °C): the hottest GPU and the hottest CPU sensor of a
  // sample. gpu_temp_high opens as warning, or critical at TEMP_CRITICAL_C
  // (95 °C, or the threshold when that is higher), and an open warning
  // becomes critical when the streak reaches it.
  gpu_temp_high: { severity: "warning", kind: "celsius", defaults: { enabled: true, threshold: 85, clearBelow: 80, samples: 3 }, maxSamples: 60 },
  cpu_temp_high: { severity: "warning", kind: "celsius", defaults: { enabled: true, threshold: 90, clearBelow: 85, samples: 3 }, maxSamples: 60 },
  // Endpoint checks: consecutive results of one check (at its own interval).
  // endpoint_slow: latency above `threshold` ms; resolves at or below it (no clearBelow).
  // tls_expiry: warning within the check's tlsWarnDays, critical within 3 days or expired.
  endpoint_down: { severity: "critical", kind: "state", defaults: { enabled: true, threshold: null, clearBelow: null, samples: 2 }, maxSamples: 10 },
  endpoint_slow: { severity: "warning", kind: "ms", defaults: { enabled: true, threshold: 3000, clearBelow: null, samples: 3 }, maxSamples: 10 },
  tls_expiry: { severity: "warning", kind: "state", defaults: { enabled: true, threshold: null, clearBelow: null, samples: 1 }, maxSamples: 1 },
};

/** gpu_temp_high is critical at this temperature (or at its threshold when that is higher). */
export const TEMP_CRITICAL_C = 95;

/** zombies also opens when the count grew this much since the previous 5-minute check. */
export const ZOMBIE_GROWTH = 10;

export type RuleOverride = Partial<{ enabled: boolean | null; threshold: number | null; clearBelow: number | null; samples: number | null }>;

/** PUT /api/alert-settings/rules: one rule of the workspace or of one device or SSH server. */
export const ruleOverrideSchema = z.object({
  deviceId: z.string().uuid().optional(),
  sshTargetId: z.string().regex(/^ssh-[0-9a-f]{24}$/).optional(),
  rule: z.enum(ALERT_RULES),
  enabled: z.boolean().optional(),
  threshold: z.number().finite().nullable().optional(),
  clearBelow: z.number().finite().nullable().optional(),
  samples: z.number().int().nullable().optional(),
  /** Removes the override: the rule inherits again (workspace, then the defaults). */
  reset: z.literal(true).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.deviceId && value.sshTargetId) ctx.addIssue({ code: "custom", message: "deviceId or sshTargetId, not both" });
  if (isEndpointRule(value.rule) && (value.deviceId || value.sshTargetId)) {
    ctx.addIssue({ code: "custom", message: `${value.rule} is a workspace rule: no deviceId or sshTargetId (pause a check instead)` });
  }
  const meta = RULE_META[value.rule];
  const range = meta.kind === "percent" ? [1, 100] : meta.kind === "ms" ? [100, 60_000] : meta.kind === "celsius" ? [30, 130] : [1, 100_000];
  if (meta.kind === "ms" && value.clearBelow != null) {
    ctx.addIssue({ code: "custom", path: ["clearBelow"], message: `${value.rule} resolves at or below its threshold: no clearBelow` });
  }
  if (meta.kind === "state") {
    if (value.threshold != null || value.clearBelow != null) {
      ctx.addIssue({ code: "custom", path: ["threshold"], message: `${value.rule} has no threshold` });
    }
  } else {
    if (value.threshold != null && (value.threshold < range[0]! || value.threshold > range[1]!)) {
      ctx.addIssue({ code: "custom", path: ["threshold"], message: `threshold must be ${range[0]}-${range[1]}` });
    }
    if (value.clearBelow != null && (value.clearBelow < 0 || value.clearBelow > range[1]!)) {
      ctx.addIssue({ code: "custom", path: ["clearBelow"], message: `clearBelow must be 0-${range[1]}` });
    }
    if (value.threshold != null && value.clearBelow != null && value.clearBelow > value.threshold) {
      ctx.addIssue({ code: "custom", path: ["clearBelow"], message: "clearBelow must not be above threshold" });
    }
  }
  if (value.samples != null && (value.samples < 1 || value.samples > meta.maxSamples)) {
    ctx.addIssue({ code: "custom", path: ["samples"], message: `samples must be 1-${meta.maxSamples}` });
  }
});
export type RuleOverrideInput = z.infer<typeof ruleOverrideSchema>;

/** One layer over another: a null or absent field inherits. A threshold
 *  lowered under the inherited clear level takes clear = threshold - 5 (at
 *  least 0), so "threshold 1 %" alone is a valid override. */
export function mergeRule(base: RuleConfig, override: RuleOverride | null | undefined): RuleConfig {
  if (!override) return base;
  const threshold = override.threshold ?? base.threshold;
  let clearBelow = override.clearBelow ?? base.clearBelow;
  if (threshold !== null && clearBelow !== null && clearBelow > threshold) {
    clearBelow = override.clearBelow != null ? threshold : Math.max(0, threshold - 5);
  }
  return {
    enabled: override.enabled ?? base.enabled,
    threshold,
    clearBelow,
    samples: override.samples ?? base.samples,
  };
}

export type RuleSet = Record<AlertRule, RuleConfig>;

export function defaultRules(): RuleSet {
  return Object.fromEntries(ALERT_RULES.map((r) => [r, { ...RULE_META[r].defaults }])) as RuleSet;
}

/** Defaults, then the workspace's overrides, then the target's. */
export function effectiveRules(org: Partial<Record<AlertRule, RuleOverride>>, target?: Partial<Record<AlertRule, RuleOverride>>): RuleSet {
  const out = defaultRules();
  for (const rule of ALERT_RULES) out[rule] = mergeRule(mergeRule(out[rule], org[rule]), target?.[rule]);
  return out;
}

// ---------------------------------------------------------------------------
// Samples and the evaluator
// ---------------------------------------------------------------------------

export type MetricSample = {
  /** Connected (agent) or reachable through a connected computer (SSH). */
  online: boolean;
  cpu: number | null;
  mem: number | null;
  disk: number | null;
  diskMount: string | null;
  /** The hottest GPU of the sample, °C (absent or null: no GPU, or not read). */
  gpuTemp?: number | null;
  /** The hottest CPU sensor, °C. */
  cpuTemp?: number | null;
};

export type ContainerState = {
  /** Container name; name@u<uid> for a rootless daemon. */
  name: string;
  state: string;
  exitCode: number | null;
  unhealthy: boolean;
};

/** The 5-minute checks; a field is undefined when it was not read this time
 *  (unsupported, or the call failed): then that rule keeps its state. */
export type DeepSample = {
  failedServices?: string[];
  containers?: ContainerState[];
  zombies?: number;
};

export type Transition =
  | { kind: "open"; rule: AlertEventRule; subject: string; severity: AlertSeverity; value: number | null; message: string }
  | { kind: "resolve"; rule: AlertEventRule; subject: string; value: number | null }
  /** An open warning became critical (gpu_temp_high at TEMP_CRITICAL_C). */
  | { kind: "escalate"; rule: AlertEventRule; subject: string; severity: "critical"; value: number | null; message: string };

type TargetState = {
  streak: Partial<Record<AlertRule, number>>;
  /** Seen online since this gateway started (or seeded from the last sample). */
  wasOnline: boolean;
  offlineStreak: number;
  failed?: Set<string>;
  containers?: Map<string, ContainerState>;
  zombies?: number;
  /** Temperature rules this evaluator raised or escalated as critical while open. */
  critical?: Set<AlertRule>;
};

export function openKey(rule: string, subject = "") {
  return `${rule}\u0000${subject}`;
}

const PERCENT_RULES = [
  ["disk_full", "disk"], ["cpu_high", "cpu"], ["memory_high", "mem"],
] as const;

const TEMP_RULES = [
  ["gpu_temp_high", "gpuTemp"], ["cpu_temp_high", "cpuTemp"],
] as const;

/** The level at which a temperature rule is critical (null: it never is). */
export function criticalAt(rule: AlertRule, config: RuleConfig): number | null {
  if (rule !== "gpu_temp_high") return null;
  return Math.max(TEMP_CRITICAL_C, config.threshold ?? TEMP_CRITICAL_C);
}

function pct(value: number) {
  return Math.round(value);
}

export function alertMessage(rule: AlertRule, subject: string, value: number | null, extra?: { diskMount?: string | null; exitCode?: number | null; unhealthy?: boolean }) {
  switch (rule) {
    case "disk_full": return `disk %${pct(value ?? 0)} dolu${extra?.diskMount ? ` (${extra.diskMount})` : ""}`;
    case "cpu_high": return `CPU %${pct(value ?? 0)}`;
    case "memory_high": return `bellek %${pct(value ?? 0)} dolu`;
    case "offline": return "çevrimdışı";
    case "service_failed": return `servis başarısız: ${subject}`;
    case "container_down": return extra?.unhealthy ? `konteyner sağlıksız: ${subject}`
      : `konteyner durdu: ${subject}${extra?.exitCode != null ? ` (çıkış ${extra.exitCode})` : ""}`;
    case "zombies": return `zombi süreç: ${value ?? 0}`;
    case "gpu_temp_high": return `GPU sıcaklığı ${Math.round(value ?? 0)} °C`;
    case "cpu_temp_high": return `İşlemci sıcaklığı ${Math.round(value ?? 0)} °C`;
    // Endpoint checks: the subject is the check id; endpoint-checks.ts writes the text with the check's name.
    case "endpoint_down": return `Uç nokta erişilemiyor: ${subject}`;
    case "endpoint_slow": return `Uç nokta yavaş: ${subject} (${Math.round(value ?? 0)} ms)`;
    case "tls_expiry": return `TLS sertifikası ${Math.round(value ?? 0)} gün içinde bitiyor: ${subject}`;
  }
}

/** Down: unhealthy, restarting, or exited/dead with a non-zero code. */
export function containerDown(c: ContainerState) {
  if (c.unhealthy || c.state === "restarting") return true;
  return (c.state === "exited" || c.state === "dead") && c.exitCode !== 0;
}

/** Docker's status words: "Exited (137) 2 minutes ago" → 137. */
export function exitCodeFromStatus(status: unknown): number | null {
  const m = /^\s*exited\s*\((-?\d+)\)/i.exec(String(status ?? ""));
  return m ? Number(m[1]) : null;
}

export class AlertEvaluator {
  private targets = new Map<string, TargetState>();

  private state(key: string): TargetState {
    let s = this.targets.get(key);
    if (!s) {
      s = { streak: {}, wasOnline: false, offlineStreak: 0 };
      this.targets.set(key, s);
    }
    return s;
  }

  /** Whether this target has state yet (the sampler seeds a cold one). */
  known(key: string) {
    return this.targets.has(key);
  }

  /** After a restart: the target's last stored sample said it was online. */
  seedOnline(key: string, online: boolean) {
    this.state(key).wasOnline = online;
  }

  /** Forget targets that no longer exist (revoked devices, removed SSH servers). */
  retain(keys: Set<string>) {
    for (const key of this.targets.keys()) if (!keys.has(key)) this.targets.delete(key);
  }

  /**
   * One sample of one target. `open` holds the openKey()s of its events that
   * are not resolved in the database. `offlineRule` is false for SSH servers:
   * their "online" is the person's computer, not the server.
   */
  observe(key: string, sample: MetricSample, rules: RuleSet, open: Set<string>,
    options: { deep?: DeepSample | undefined; offlineRule?: boolean } = {}): Transition[] {
    const s = this.state(key);
    const out: Transition[] = [];
    const isOpen = (rule: AlertRule, subject = "") => open.has(openKey(rule, subject));
    const resolve = (rule: AlertRule, subject = "", value: number | null = null) => out.push({ kind: "resolve", rule, subject, value });
    const raise = (rule: AlertRule, subject: string, value: number | null, extra?: Parameters<typeof alertMessage>[3]) =>
      out.push({ kind: "open", rule, subject, severity: RULE_META[rule].severity, value, message: alertMessage(rule, subject, value, extra) });

    // offline: a target that was online and missed `samples` samples in a row.
    const offline = rules.offline;
    if (sample.online) {
      s.offlineStreak = 0;
      s.wasOnline = true;
      if (isOpen("offline")) resolve("offline");
    } else {
      s.offlineStreak++;
      if (options.offlineRule === false || !offline.enabled) {
        if (isOpen("offline")) resolve("offline");
      } else if (s.wasOnline && s.offlineStreak >= offline.samples && !isOpen("offline")) {
        raise("offline", "", null);
      }
    }

    for (const [rule, field] of PERCENT_RULES) {
      const config = rules[rule];
      const value = sample.online ? sample[field] : null;
      if (!config.enabled || config.threshold === null) {
        s.streak[rule] = 0;
        if (isOpen(rule)) resolve(rule);
        continue;
      }
      if (value === null || !Number.isFinite(value)) {
        // No number this time: the streak starts again; an open event stays open.
        s.streak[rule] = 0;
        continue;
      }
      if (value >= config.threshold) {
        const n = (s.streak[rule] ?? 0) + 1;
        s.streak[rule] = n;
        if (n >= config.samples && !isOpen(rule)) raise(rule, "", value, { diskMount: sample.diskMount });
        continue;
      }
      s.streak[rule] = 0;
      if (isOpen(rule) && value < (config.clearBelow ?? config.threshold)) resolve(rule, "", value);
    }

    // Temperatures: like the percent rules, with a critical level for GPUs.
    const critical = s.critical ?? (s.critical = new Set());
    for (const [rule, field] of TEMP_RULES) {
      const config = rules[rule];
      const raw = sample.online ? sample[field] : null;
      const value = raw === undefined ? null : raw;
      if (!config.enabled || config.threshold === null) {
        s.streak[rule] = 0;
        critical.delete(rule);
        if (isOpen(rule)) resolve(rule);
        continue;
      }
      if (value === null || !Number.isFinite(value)) {
        s.streak[rule] = 0;
        continue;
      }
      const hot = criticalAt(rule, config);
      if (value >= config.threshold) {
        const n = (s.streak[rule] ?? 0) + 1;
        s.streak[rule] = n;
        if (n < config.samples) continue;
        const isCritical = hot !== null && value >= hot;
        if (!isOpen(rule)) {
          out.push({ kind: "open", rule, subject: "", severity: isCritical ? "critical" : RULE_META[rule].severity, value,
            message: alertMessage(rule, "", value) });
          if (isCritical) critical.add(rule); else critical.delete(rule);
        } else if (isCritical && !critical.has(rule)) {
          // The store only changes a warning (after a restart this may find it critical already).
          out.push({ kind: "escalate", rule, subject: "", severity: "critical", value, message: alertMessage(rule, "", value) });
          critical.add(rule);
        }
        continue;
      }
      s.streak[rule] = 0;
      if (isOpen(rule) && value < (config.clearBelow ?? config.threshold)) {
        resolve(rule, "", value);
        critical.delete(rule);
      }
    }

    const deep = options.deep;
    const openSubjects = (rule: AlertRule) => [...open].filter((k) => k.startsWith(rule + "\u0000")).map((k) => k.slice(rule.length + 1));

    if (deep?.failedServices) {
      const now = new Set(deep.failedServices);
      const config = rules.service_failed;
      for (const unit of openSubjects("service_failed")) if (!now.has(unit) || !config.enabled) resolve("service_failed", unit);
      // The first check after a start is the baseline: only units that fail later alert.
      if (config.enabled && s.failed) {
        for (const unit of now) if (!s.failed.has(unit) && !isOpen("service_failed", unit)) raise("service_failed", unit, null);
      }
      s.failed = now;
    }

    if (deep?.containers) {
      const now = new Map(deep.containers.map((c) => [c.name, c]));
      const config = rules.container_down;
      for (const name of openSubjects("container_down")) {
        const c = now.get(name);
        if (!c || !containerDown(c) || !config.enabled) resolve("container_down", name);
      }
      if (config.enabled && s.containers) {
        for (const c of now.values()) {
          const prev = s.containers.get(c.name);
          if (prev && prev.state === "running" && !containerDown(prev) && containerDown(c) && !isOpen("container_down", c.name)) {
            raise("container_down", c.name, c.exitCode, { exitCode: c.exitCode, unhealthy: c.unhealthy });
          }
        }
      }
      s.containers = now;
    }

    if (deep?.zombies !== undefined && Number.isFinite(deep.zombies)) {
      const z = deep.zombies;
      const config = rules.zombies;
      if (!config.enabled) {
        if (isOpen("zombies")) resolve("zombies", "", z);
      } else if (isOpen("zombies")) {
        if (z < (config.clearBelow ?? config.threshold ?? 0)) resolve("zombies", "", z);
      } else if ((config.threshold !== null && z >= config.threshold) || (s.zombies !== undefined && z - s.zombies >= ZOMBIE_GROWTH)) {
        raise("zombies", "", z);
      }
      s.zombies = z;
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Notification rate limit
// ---------------------------------------------------------------------------

/**
 * At most `max` notifications per person per window (10 minutes). When more
 * are due, they are coalesced into one "N yeni alarm" digest; when none may
 * go now, they wait and the next flush sends them as one digest.
 */
export class NotifyLimiter {
  private sent = new Map<string, number[]>();
  private waiting = new Map<string, number>();
  constructor(private max = 5, private windowMs = 10 * 60_000) {}

  private room(key: string, now: number) {
    const recent = (this.sent.get(key) ?? []).filter((t) => now - t < this.windowMs);
    this.sent.set(key, recent);
    return Math.max(0, this.max - recent.length);
  }

  private record(key: string, now: number, n: number) {
    const list = this.sent.get(key) ?? [];
    for (let i = 0; i < n; i++) list.push(now);
    this.sent.set(key, list);
  }

  /** `count` notifications are due for `key` now: how many go one by one, and the size of a digest (0: none). */
  plan(key: string, count: number, now: number): { individual: number; digest: number } {
    if (count <= 0) return { individual: 0, digest: 0 };
    const room = this.room(key, now);
    const waiting = this.waiting.get(key) ?? 0;
    if (waiting === 0 && count <= room) {
      this.record(key, now, count);
      return { individual: count, digest: 0 };
    }
    if (room >= 1) {
      this.waiting.delete(key);
      this.record(key, now, 1);
      return { individual: 0, digest: count + waiting };
    }
    this.waiting.set(key, waiting + count);
    return { individual: 0, digest: 0 };
  }

  /** Digests that may go now for notifications that had to wait. */
  flush(now: number): Array<{ key: string; digest: number }> {
    const out: Array<{ key: string; digest: number }> = [];
    for (const [key, waiting] of this.waiting) {
      if (this.room(key, now) < 1) continue;
      this.waiting.delete(key);
      this.record(key, now, 1);
      out.push({ key, digest: waiting });
    }
    for (const [key, list] of this.sent) if (!list.some((t) => now - t < this.windowMs) && !this.waiting.has(key)) this.sent.delete(key);
    return out;
  }
}

export function severityAtLeast(severity: string, min: string) {
  return min !== "critical" || severity === "critical";
}
