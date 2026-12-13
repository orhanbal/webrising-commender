import test from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ||= "x".repeat(32);
process.env.APPROVAL_SIGNING_SECRET ||= "y".repeat(32);
const { notifyAlertChanges, alertMail, notifyMax } = await import("./alert-notify.js");
const { NotifyLimiter } = await import("./alerts.js");
const push = await import("./push.js");
import type { AlertChange } from "./alert-sampler.js";
import type { PushMessage, PushTarget } from "./push.js";

const ORG = "00000000-0000-4000-8000-00000000000a";

function change(n: number, over: Partial<AlertChange> = {}): AlertChange {
  return {
    id: `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`, organizationId: ORG, deviceId: "dev-1", sshTargetId: null,
    name: "prod-db-01", rule: "disk_full", subject: "", severity: "critical", state: "open", message: "disk %93 dolu (/)", value: 93, ...over,
  };
}

type Member = { user_id: string; email: string; verified: boolean; push: boolean; email_on: boolean; min_severity: string };

type MuteRow = { device_id: string | null; ssh_target_id: string | null; endpoint_check_id: string | null };

function deps(options: { members?: Member[]; muted?: boolean; mutes?: MuteRow[]; claimed?: Set<string>; mail?: boolean; max?: number } = {}) {
  const pushes: Array<{ targets: PushTarget[]; message: PushMessage }> = [];
  const mails: Array<{ to: string; subject: string; text: string }> = [];
  const queries: Array<{ text: string; values: unknown[] }> = [];
  const claimed = options.claimed ?? new Set<string>();
  const members = options.members ?? [{ user_id: "u1", email: "a@example.test", verified: true, push: true, email_on: false, min_severity: "warning" }];
  return {
    pushes, mails, queries,
    deps: {
      query: async (text: string, values: unknown[] = []) => {
        queries.push({ text, values });
        if (/update alert_events set notified_state/.test(text)) {
          const key = `${values[0]}:${values[1]}`;
          if (claimed.has(key)) return { rows: [], rowCount: 0 };
          claimed.add(key);
          return { rows: [{ id: values[0] }], rowCount: 1 };
        }
        if (/from alert_mutes/.test(text) && options.mutes) {
          // The notifier's mute condition: the workspace (no target), or this device, server or check.
          const hit = options.mutes.some((m) => (!m.device_id && !m.ssh_target_id && !m.endpoint_check_id) ||
            (m.device_id !== null && m.device_id === values[1]) || (m.ssh_target_id !== null && m.ssh_target_id === values[2]) ||
            (m.endpoint_check_id !== null && m.endpoint_check_id === values[3]));
          return { rows: hit ? [{}] : [], rowCount: hit ? 1 : 0 };
        }
        if (/from alert_mutes/.test(text)) return { rows: options.muted ? [{}] : [], rowCount: options.muted ? 1 : 0 };
        if (/from organization_members m\s+join users u/.test(text)) return { rows: members, rowCount: members.length };
        if (/from center_push_tokens/.test(text)) return { rows: [{ center_id: `c-${values[1]}`, provider: "fcm", token: "t".repeat(40) }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
      push: async (targets: PushTarget[], message: PushMessage) => { pushes.push({ targets, message }); return targets.length; },
      mail: async (payload: { to: string; subject: string; text: string }) => { mails.push(payload); },
      mailConfigured: () => options.mail ?? true,
      now: () => 1_000_000,
      pushLimiter: new NotifyLimiter(options.max ?? 5),
      mailLimiter: new NotifyLimiter(options.max ?? 5),
    },
  };
}

test("an alert push carries only the event id and its state: no device name, metric or message", async () => {
  const d = deps();
  await notifyAlertChanges([change(1)], d.deps);
  assert.equal(d.pushes.length, 1);
  assert.deepEqual(d.pushes[0]!.message, { type: "alert", id: change(1).id, state: "open" });
  const body = push.fcmBody("t".repeat(40), d.pushes[0]!.message, 0);
  assert.deepEqual(body.message.data, { type: "alert", id: change(1).id, state: "open" });
  const text = JSON.stringify(body);
  for (const secret of ["prod-db-01", "93", "disk", "dolu"]) assert.ok(!text.includes(secret), `push leaks ${secret}`);
  const digest = push.fcmBody("t".repeat(40), { type: "alert_digest", id: "d1", count: 7 }, 0);
  assert.deepEqual(digest.message.data, { type: "alert_digest", id: "d1", count: "7" });
});

test("one notification per event per state change", async () => {
  const d = deps();
  await notifyAlertChanges([change(1)], d.deps);
  await notifyAlertChanges([change(1)], d.deps);
  assert.equal(d.pushes.length, 1, "the same open is not sent twice");
  await notifyAlertChanges([change(1, { state: "resolved" })], d.deps);
  assert.equal(d.pushes.length, 2, "the recovery is sent once");
  assert.deepEqual(d.pushes[1]!.message, { type: "alert", id: change(1).id, state: "resolved" });
});

test("more than 5 for one person in 10 minutes are coalesced into one digest", async () => {
  const d = deps();
  await notifyAlertChanges([1, 2, 3, 4, 5, 6, 7].map((n) => change(n)), d.deps);
  assert.equal(d.pushes.length, 1);
  assert.deepEqual({ ...d.pushes[0]!.message, id: "x" }, { type: "alert_digest", id: "x", count: 7 });
  const few = deps();
  await notifyAlertChanges([1, 2].map((n) => change(n)), few.deps);
  assert.deepEqual(few.pushes.map((p) => p.message.type), ["alert", "alert"]);
  assert.equal(notifyMax("3"), 3);
  assert.equal(notifyMax("0"), 5);
});

test("muted targets, push off and min severity are respected; e-mail only when chosen and verified", async () => {
  const muted = deps({ muted: true });
  await notifyAlertChanges([change(1)], muted.deps);
  assert.equal(muted.pushes.length + muted.mails.length, 0);
  assert.ok(muted.queries.some((q) => /update alert_events set notified_state/.test(q.text)), "a muted change is still claimed");

  const members: Member[] = [
    { user_id: "u1", email: "a@example.test", verified: true, push: false, email_on: true, min_severity: "warning" },
    { user_id: "u2", email: "b@example.test", verified: true, push: true, email_on: false, min_severity: "critical" },
    { user_id: "u3", email: "c@example.test", verified: false, push: false, email_on: true, min_severity: "warning" },
  ];
  const d = deps({ members });
  await notifyAlertChanges([change(1, { severity: "warning", rule: "cpu_high", message: "CPU %95" })], d.deps);
  assert.equal(d.pushes.length, 0, "u2 wants only critical; u1 has push off");
  assert.deepEqual(d.mails.map((m) => m.to), ["a@example.test"], "u3's address is not verified");
  assert.match(d.mails[0]!.subject, /prod-db-01/);
  const noMail = deps({ members, mail: false });
  await notifyAlertChanges([change(2, { severity: "warning" })], noMail.deps);
  assert.equal(noMail.mails.length, 0);
});

test("SSH server events go only to the server's owner (the recipient query is scoped by the target)", async () => {
  const d = deps();
  await notifyAlertChanges([change(1, { deviceId: null, sshTargetId: "ssh-aaaaaaaaaaaaaaaaaaaaaaaa" })], d.deps);
  const q = d.queries.find((x) => /from organization_members m/.test(x.text))!;
  assert.deepEqual(q.values, [ORG, "ssh-aaaaaaaaaaaaaaaaaaaaaaaa"]);
  assert.match(q.text, /m\.user_id=\(\s*select c\.user_id from connector_targets/);
  const dev = deps();
  await notifyAlertChanges([change(2)], dev.deps);
  assert.deepEqual(dev.queries.find((x) => /from organization_members m/.test(x.text))!.values, [ORG, null]);
});

test("mails are Turkish then English and never link to the website", () => {
  const open = alertMail(change(1));
  assert.match(open.subject, /^WECOMMANDER alarm \(kritik\): prod-db-01/);
  assert.match(open.text, /uygulamasını açın/);
  assert.match(open.text, /Open the WECOMMANDER app/);
  assert.ok(!/https?:\/\//.test(open.text));
  const resolved = alertMail(change(1, { state: "resolved" }));
  assert.match(resolved.subject, /düzeldi/);
});

test("a muted endpoint check sends no push or e-mail; other checks, devices and the workspace query are unaffected", async () => {
  const CHECK = "88888888-8888-4888-8888-888888888888";
  const OTHER = "99999999-9999-4999-8999-999999999999";
  const endpoint = (n: number, check: string) => change(n, { deviceId: null, endpointCheckId: check, rule: "endpoint_down", subject: check,
    name: "API", message: "erişilemiyor" });
  const members: Member[] = [{ user_id: "u1", email: "a@example.test", verified: true, push: true, email_on: true, min_severity: "warning" }];
  const d = deps({ members, mutes: [{ device_id: null, ssh_target_id: null, endpoint_check_id: CHECK }] });
  await notifyAlertChanges([endpoint(1, CHECK), endpoint(2, OTHER), change(3)], d.deps);
  assert.deepEqual(d.pushes.map((p) => (p.message as { id: string }).id), [endpoint(2, OTHER).id, change(3).id]);
  assert.equal(d.mails.length, 2);
  assert.ok(d.queries.some((q) => /update alert_events set notified_state/.test(q.text) && q.values[0] === endpoint(1, CHECK).id),
    "the muted check's alert is still claimed: it opened, only its notification stays quiet");
  const mq = d.queries.find((q) => /from alert_mutes/.test(q.text))!;
  assert.match(mq.text, /device_id is null and ssh_target_id is null and endpoint_check_id is null/, "a check's mute is not a workspace mute");
  assert.deepEqual(mq.values, [ORG, null, null, CHECK]);
});
