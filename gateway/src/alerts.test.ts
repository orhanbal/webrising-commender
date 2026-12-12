import test from "node:test";
import assert from "node:assert/strict";
import {
  type DeepSample,
  AlertEvaluator, containerDown, defaultRules, effectiveRules, exitCodeFromStatus, mergeRule, NotifyLimiter, openKey,
  ruleOverrideSchema, severityAtLeast, type MetricSample, type RuleSet, type Transition,
} from "./alerts.js";

const up = (over: Partial<MetricSample> = {}): MetricSample => ({ online: true, cpu: 10, mem: 20, disk: 30, diskMount: "/", ...over });
const down: MetricSample = { online: false, cpu: null, mem: null, disk: null, diskMount: null };

/** Runs samples through one evaluator, keeping "open" like the database would. */
function run(samples: Array<{ s: MetricSample; deep?: DeepSample }>, rules: RuleSet = defaultRules(),
  options: { offlineRule?: boolean; open?: Set<string>; evaluator?: AlertEvaluator } = {}) {
  const ev = options.evaluator ?? new AlertEvaluator();
  const open = options.open ?? new Set<string>();
  const steps: Transition[][] = [];
  for (const { s, deep } of samples) {
    const t = ev.observe("a:dev", s, rules, open, { deep, ...(options.offlineRule === undefined ? {} : { offlineRule: options.offlineRule }) });
    for (const x of t) {
      if (x.kind === "open") open.add(openKey(x.rule, x.subject)); else if (x.kind === "resolve") open.delete(openKey(x.rule, x.subject));
    }
    steps.push(t);
  }
  return { steps, open, ev };
}

test("disk_full opens after 2 samples at 90 % (within 2 minutes) and clears only below 85 %", () => {
  const { steps, open } = run([
    { s: up({ disk: 91 }) },
    { s: up({ disk: 93 }) },
    { s: up({ disk: 95 }) },
    { s: up({ disk: 87 }) },
    { s: up({ disk: 84 }) },
  ]);
  assert.deepEqual(steps[0], []);
  assert.equal(steps[1]!.length, 1);
  const opened = steps[1]![0]!;
  assert.equal(opened.kind, "open");
  assert.equal(opened.rule, "disk_full");
  assert.equal(opened.kind === "open" && opened.severity, "critical");
  assert.equal(opened.kind === "open" && opened.message, "disk %93 dolu (/)");
  assert.deepEqual(steps[2], [], "not opened twice");
  assert.deepEqual(steps[3], [], "87 % is inside the hysteresis band");
  assert.deepEqual(steps[4], [{ kind: "resolve", rule: "disk_full", subject: "", value: 84 }]);
  assert.equal(open.size, 0);
});

test("cpu_high and memory_high need 5 samples in a row; a gap or a dip starts the streak again", () => {
  const hot = up({ cpu: 95, mem: 95 });
  const { steps } = run([
    { s: hot }, { s: hot }, { s: hot }, { s: up({ cpu: 50, mem: 95 }) }, { s: hot }, { s: hot },
  ]);
  assert.deepEqual(steps.flat().map((t) => `${t.kind}:${t.rule}`), ["open:memory_high"]);
  assert.equal(steps.findIndex((t) => t.length > 0), 4, "memory opens at the 5th sample");
  const cpu = run(Array.from({ length: 5 }, () => ({ s: hot })));
  assert.deepEqual(cpu.steps[4]!.map((t) => t.rule).sort(), ["cpu_high", "memory_high"]);
  const cpuEvent = cpu.steps[4]!.find((t) => t.rule === "cpu_high");
  assert.equal(cpuEvent?.kind === "open" && cpuEvent.severity, "warning");
  // An unresponsive sample (no numbers) resets the streak.
  const gap = run([{ s: hot }, { s: hot }, { s: up({ cpu: null, mem: null }) }, { s: hot }, { s: hot }, { s: hot }, { s: hot }]);
  assert.deepEqual(gap.steps.flat(), []);
});

test("offline opens after 2 missed samples of a device that was online, and resolves when it is back", () => {
  const { steps } = run([{ s: up() }, { s: down }, { s: down }, { s: down }, { s: up() }]);
  assert.deepEqual(steps[1], []);
  assert.deepEqual(steps[2]!.map((t) => `${t.kind}:${t.rule}`), ["open:offline"]);
  assert.equal(steps[2]![0]!.kind === "open" && steps[2]![0]!.severity, "critical");
  assert.deepEqual(steps[3], []);
  assert.deepEqual(steps[4], [{ kind: "resolve", rule: "offline", subject: "", value: null }]);
  // A device never seen online (since start, and not seeded) does not alert.
  assert.deepEqual(run([{ s: down }, { s: down }, { s: down }]).steps.flat(), []);
  // Seeded after a restart: its last stored sample was online.
  const ev = new AlertEvaluator();
  ev.seedOnline("a:dev", true);
  assert.equal(run([{ s: down }, { s: down }], defaultRules(), { evaluator: ev }).steps[1]![0]!.rule, "offline");
  // SSH servers: offline means the person's computer is off; never an alert, and a stale one resolves.
  const ssh = run([{ s: up() }, { s: down }, { s: down }, { s: down }], defaultRules(), { offlineRule: false });
  assert.deepEqual(ssh.steps.flat(), []);
  const stale = run([{ s: down }], defaultRules(), { offlineRule: false, open: new Set([openKey("offline")]) });
  assert.deepEqual(stale.steps[0]!.map((t) => t.kind), ["resolve"]);
});

test("after a restart an open event is not opened again, and resolves without its streak", () => {
  const open = new Set([openKey("disk_full")]);
  const again = run([{ s: up({ disk: 95 }) }, { s: up({ disk: 95 }) }, { s: up({ disk: 95 }) }], defaultRules(), { open });
  assert.deepEqual(again.steps.flat(), []);
  const cleared = run([{ s: up({ disk: 40 }) }], defaultRules(), { open: new Set([openKey("disk_full")]) });
  assert.deepEqual(cleared.steps[0], [{ kind: "resolve", rule: "disk_full", subject: "", value: 40 }]);
});

test("service_failed: only units that newly fail after the baseline, one event per unit; resolves when fixed or gone", () => {
  const { steps } = run([
    { s: up(), deep: { failedServices: ["old.service"] } },
    { s: up(), deep: { failedServices: ["old.service", "nginx.service"] } },
    { s: up() },
    { s: up(), deep: { failedServices: ["old.service", "nginx.service", "php.service"] } },
    { s: up(), deep: { failedServices: ["old.service", "php.service"] } },
    { s: up(), deep: { failedServices: [] } },
  ]);
  assert.deepEqual(steps[0], [], "the first check is the baseline");
  assert.deepEqual(steps[1]!.map((t) => `${t.kind}:${t.subject}`), ["open:nginx.service"]);
  assert.equal(steps[1]![0]!.kind === "open" && steps[1]![0]!.message, "servis başarısız: nginx.service");
  assert.deepEqual(steps[2], [], "no 5-minute data: state kept");
  assert.deepEqual(steps[3]!.map((t) => `${t.kind}:${t.subject}`), ["open:php.service"]);
  assert.deepEqual(steps[4]!.map((t) => `${t.kind}:${t.subject}`), ["resolve:nginx.service"]);
  assert.deepEqual(steps[5]!.map((t) => `${t.kind}:${t.subject}`), ["resolve:php.service"]);
});

test("container_down: newly unhealthy, restarting or exited non-zero after running; clean stop or recovery resolves", () => {
  const c = (name: string, state: string, exitCode: number | null = null, unhealthy = false) => ({ name, state, exitCode, unhealthy });
  const { steps } = run([
    { s: up(), deep: { containers: [c("web", "running"), c("db", "running"), c("job", "exited", 1), c("cache", "running")] } },
    { s: up(), deep: { containers: [c("web", "exited", 137), c("db", "running", null, true), c("job", "exited", 1), c("cache", "exited", 0)] } },
    { s: up(), deep: { containers: [c("web", "running"), c("db", "running", null, true), c("job", "exited", 1)] } },
    { s: up(), deep: { containers: [c("web", "running"), c("db", "running")] } },
    { s: up(), deep: { containers: [c("web", "restarting")] } },
  ]);
  assert.deepEqual(steps[0], [], "baseline: job was already exited");
  assert.deepEqual(steps[1]!.map((t) => `${t.kind}:${t.subject}`).sort(), ["open:db", "open:web"], "a clean exit 0 does not alert");
  const web = steps[1]!.find((t) => t.subject === "web")!;
  assert.equal(web.kind === "open" && web.message, "konteyner durdu: web (çıkış 137)");
  const db = steps[1]!.find((t) => t.subject === "db")!;
  assert.equal(db.kind === "open" && db.message, "konteyner sağlıksız: db");
  assert.deepEqual(steps[2]!.map((t) => `${t.kind}:${t.subject}`), ["resolve:web"]);
  assert.deepEqual(steps[3]!.map((t) => `${t.kind}:${t.subject}`), ["resolve:db"]);
  assert.deepEqual(steps[4]!.map((t) => `${t.kind}:${t.subject}`), ["open:web"], "a running container that starts restarting");
  assert.equal(exitCodeFromStatus("Exited (137) 2 minutes ago"), 137);
  assert.equal(exitCodeFromStatus("Up 3 hours (healthy)"), null);
  assert.equal(containerDown({ name: "x", state: "exited", exitCode: 0, unhealthy: false }), false);
});

test("zombies: 20 or more, or 10 more than the previous check; clears below 10", () => {
  const { steps } = run([
    { s: up(), deep: { zombies: 2 } },
    { s: up(), deep: { zombies: 13 } },
    { s: up(), deep: { zombies: 12 } },
    { s: up(), deep: { zombies: 4 } },
    { s: up(), deep: { zombies: 25 } },
  ]);
  assert.deepEqual(steps[0], []);
  assert.deepEqual(steps[1]!.map((t) => `${t.kind}:${t.rule}`), ["open:zombies"], "+11 since the last check");
  assert.deepEqual(steps[2], []);
  assert.deepEqual(steps[3]!.map((t) => t.kind), ["resolve"]);
  assert.deepEqual(steps[4]!.map((t) => t.kind), ["open"]);
});

test("overrides: workspace then target; a disabled rule resolves its open event; threshold alone keeps a valid clear level", () => {
  const rules = effectiveRules({ disk_full: { threshold: 80 } }, { disk_full: { threshold: 1, samples: 1 }, cpu_high: { enabled: false } });
  assert.deepEqual(rules.disk_full, { enabled: true, threshold: 1, clearBelow: 0, samples: 1 });
  assert.equal(rules.cpu_high.enabled, false);
  assert.deepEqual(effectiveRules({ disk_full: { threshold: 80 } }).disk_full, { enabled: true, threshold: 80, clearBelow: 75, samples: 2 });
  assert.deepEqual(mergeRule(defaultRules().disk_full, { threshold: null, clearBelow: null }), defaultRules().disk_full, "null inherits");

  const forced = run([{ s: up({ disk: 30 }) }], rules);
  assert.deepEqual(forced.steps[0]!.map((t) => `${t.kind}:${t.rule}`), ["open:disk_full"]);
  const off = run([{ s: up({ cpu: 99 }) }], rules, { open: new Set([openKey("cpu_high"), openKey("disk_full")]) });
  assert.deepEqual(off.steps[0]!.map((t) => `${t.kind}:${t.rule}`), ["resolve:cpu_high"]);
});

test("gpu_temp_high: 3 samples at 85 °C open a warning, 95 °C escalates once, below 80 resolves; no GPU keeps it open", () => {
  const { steps, open } = run([
    { s: up({ gpuTemp: 86 }) },
    { s: up({ gpuTemp: 88 }) },
    { s: up({ gpuTemp: 87 }) },
    { s: up({ gpuTemp: 96 }) },
    { s: up({ gpuTemp: 97 }) },
    { s: up({ gpuTemp: null }) },
    { s: up({ gpuTemp: 81 }) },
    { s: up({ gpuTemp: 79.5 }) },
  ]);
  assert.deepEqual(steps[0], []);
  assert.deepEqual(steps[1], []);
  assert.deepEqual(steps[2], [{ kind: "open", rule: "gpu_temp_high", subject: "", severity: "warning", value: 87, message: "GPU sıcaklığı 87 °C" }]);
  assert.deepEqual(steps[3], [{ kind: "escalate", rule: "gpu_temp_high", subject: "", severity: "critical", value: 96, message: "GPU sıcaklığı 96 °C" }]);
  assert.deepEqual(steps[4], [], "escalated once");
  assert.deepEqual(steps[5], [], "no reading: stays open");
  assert.deepEqual(steps[6], [], "81 °C is inside the hysteresis band");
  assert.deepEqual(steps[7], [{ kind: "resolve", rule: "gpu_temp_high", subject: "", value: 79.5 }]);
  assert.equal(open.size, 0);
  // Already at 95 °C when the streak completes: opens critical; a threshold over 95 moves the critical level.
  const hot = run([{ s: up({ gpuTemp: 99 }) }, { s: up({ gpuTemp: 99 }) }, { s: up({ gpuTemp: 99 }) }]);
  assert.equal(hot.steps[2]![0]!.kind === "open" && hot.steps[2]![0]!.severity, "critical");
  const high = effectiveRules({}, { gpu_temp_high: { threshold: 100, samples: 1 } });
  const t = run([{ s: up({ gpuTemp: 101 }) }], high).steps[0]![0]!;
  assert.equal(t.kind === "open" && t.severity, "critical");
  assert.equal(high.gpu_temp_high.clearBelow, 80, "clear level inherited");
});

test("cpu_temp_high: 3 samples at 90 °C, warning only, resolves below 85; offline or disabled", () => {
  const { steps } = run([
    { s: up({ cpuTemp: 91 }) }, { s: up({ cpuTemp: 92 }) }, { s: up({ cpuTemp: 99 }) }, { s: up({ cpuTemp: 86 }) }, { s: up({ cpuTemp: 84 }) },
  ]);
  assert.deepEqual(steps[2], [{ kind: "open", rule: "cpu_temp_high", subject: "", severity: "warning", value: 99, message: "İşlemci sıcaklığı 99 °C" }]);
  assert.deepEqual(steps[3], []);
  assert.deepEqual(steps[4], [{ kind: "resolve", rule: "cpu_temp_high", subject: "", value: 84 }]);
  const off = run([{ s: up({ cpuTemp: 99 }) }], effectiveRules({ cpu_temp_high: { enabled: false } }), { open: new Set([openKey("cpu_temp_high")]) });
  assert.deepEqual(off.steps[0], [{ kind: "resolve", rule: "cpu_temp_high", subject: "", value: null }]);
  // Older agents send nothing: no temperature transitions.
  assert.deepEqual(run([{ s: up() }, { s: up() }, { s: up() }]).steps.flat(), []);
});

test("override validation: ranges per rule kind", () => {
  const ok = (v: object) => ruleOverrideSchema.safeParse(v).success;
  assert.ok(ok({ rule: "disk_full", threshold: 1, samples: 1 }));
  assert.ok(ok({ rule: "disk_full", deviceId: "8b0a4f8e-4f0c-4d7b-9a51-0d2b3c4e5f60", enabled: false }));
  assert.ok(ok({ rule: "offline", samples: 10 }));
  assert.ok(ok({ rule: "zombies", threshold: 500, clearBelow: 100 }));
  assert.ok(ok({ rule: "cpu_high", reset: true }));
  assert.ok(!ok({ rule: "disk_full", threshold: 0 }));
  assert.ok(!ok({ rule: "disk_full", threshold: 101 }));
  assert.ok(!ok({ rule: "disk_full", threshold: 80, clearBelow: 90 }));
  assert.ok(!ok({ rule: "cpu_high", samples: 0 }));
  assert.ok(!ok({ rule: "cpu_high", samples: 61 }));
  assert.ok(!ok({ rule: "service_failed", threshold: 5 }));
  assert.ok(!ok({ rule: "service_failed", samples: 2 }));
  assert.ok(!ok({ rule: "nope" }));
  assert.ok(ok({ rule: "gpu_temp_high", deviceId: "8b0a4f8e-4f0c-4d7b-9a51-0d2b3c4e5f60", threshold: 80, samples: 5 }));
  assert.ok(ok({ rule: "cpu_temp_high", sshTargetId: "ssh-0123456789abcdef01234567", threshold: 100, clearBelow: 95 }));
  assert.ok(!ok({ rule: "gpu_temp_high", threshold: 20 }));
  assert.ok(!ok({ rule: "gpu_temp_high", threshold: 131 }));
  assert.ok(!ok({ rule: "cpu_temp_high", samples: 61 }));
  assert.ok(!ok({ rule: "disk_full", deviceId: "8b0a4f8e-4f0c-4d7b-9a51-0d2b3c4e5f60", sshTargetId: "ssh-0123456789abcdef01234567" }));
  assert.ok(!ok({ rule: "disk_full", extra: 1 }));
});

test("notification limit: 5 per person per 10 minutes, the rest as one digest, waiting ones flushed later", () => {
  const limit = new NotifyLimiter(5, 10 * 60_000);
  const t0 = 1_000_000;
  assert.deepEqual(limit.plan("u", 3, t0), { individual: 3, digest: 0 });
  assert.deepEqual(limit.plan("u", 4, t0 + 1000), { individual: 0, digest: 4 }, "over the limit: one digest");
  assert.deepEqual(limit.plan("u", 1, t0 + 2000), { individual: 1, digest: 0 });
  assert.deepEqual(limit.plan("u", 2, t0 + 3000), { individual: 0, digest: 0 }, "no room: waits");
  assert.deepEqual(limit.plan("u", 1, t0 + 4000), { individual: 0, digest: 0 });
  assert.deepEqual(limit.flush(t0 + 5000), [], "still no room");
  assert.deepEqual(limit.flush(t0 + 10 * 60_000 + 1), [{ key: "u", digest: 3 }]);
  assert.deepEqual(limit.plan("other", 5, t0), { individual: 5, digest: 0 }, "per person");
  assert.ok(severityAtLeast("critical", "critical") && severityAtLeast("warning", "warning") && !severityAtLeast("warning", "critical"));
});
