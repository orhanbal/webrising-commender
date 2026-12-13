// Server-side alerts (P3, INF-24 minimum): who hears about an alert event.
//
// When an event opens or resolves ("düzeldi"), the workspace members who can
// see the target are told, by their own preferences (alert_preferences: phone
// push on, e-mail off and every severity by default): every member for an
// agent device, only its owner for an SSH server shared through their own
// computer. Muted targets (alert_mutes: a maintenance window for a device, an
// SSH server, one endpoint check or the whole workspace) are skipped: the
// event still opens and resolves, only its push and e-mail stay quiet.
//
// - At most one notification per event per state change (alert_events
//   .notified_state is claimed in the database first).
// - At most ALERT_NOTIFY_MAX (default 5) per person per 10 minutes; more are
//   coalesced into one "N yeni alarm" digest.
// - A phone push carries only {type:"alert", id, state} or {type:"alert_digest",
//   id, count}: no device name, metric or message (the approval push rule).
//   The phone reads /api/alerts/:id over its own connection.
// - The desktop apps poll GET /api/alerts?since=.

import crypto from "node:crypto";
import { NotifyLimiter, severityAtLeast } from "./alerts.js";
import type { AlertChange } from "./alert-sampler.js";
import type { PushMessage, PushTarget } from "./push.js";

type Query = (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;

export type MailPayload = { to: string; subject: string; text: string };

export type NotifyDeps = {
  query: Query;
  push(targets: PushTarget[], message: PushMessage): Promise<number>;
  mail(payload: MailPayload): Promise<unknown>;
  mailConfigured(): boolean;
  now(): number;
  pushLimiter: NotifyLimiter;
  mailLimiter: NotifyLimiter;
};

export function notifyMax(raw = process.env.ALERT_NOTIFY_MAX) {
  const n = Number(raw || 5);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : 5;
}

type Recipient = { user_id: string; email: string | null; verified: boolean; push: boolean; email_on: boolean; min_severity: string };

async function recipients(change: AlertChange, deps: NotifyDeps): Promise<Recipient[]> {
  return (await deps.query(
    `select u.id as user_id, u.email, u.email_verified_at is not null as verified,
            coalesce(p.push,true) as push, coalesce(p.email,false) as email_on,
            coalesce(p.min_severity,'warning') as min_severity
       from organization_members m
       join users u on u.id=m.user_id and u.disabled_at is null
       left join alert_preferences p on p.user_id=m.user_id and p.organization_id=m.organization_id
      where m.organization_id=$1
        and ($2::text is null or m.user_id=(
          select c.user_id from connector_targets t join management_centers c on c.id=t.center_id and c.revoked_at is null
           where t.organization_id=$1 and t.target_id=$2))
      order by u.id
      limit 200`,
    [change.organizationId, change.sshTargetId],
  )).rows;
}

async function muted(change: AlertChange, deps: NotifyDeps) {
  const result = await deps.query(
    `select 1 from alert_mutes
      where organization_id=$1 and until>now()
        and ((device_id is null and ssh_target_id is null and endpoint_check_id is null)
             or device_id=$2::uuid or ssh_target_id=$3::text or endpoint_check_id=$4::uuid)
      limit 1`,
    [change.organizationId, change.deviceId, change.sshTargetId, change.endpointCheckId ?? null],
  );
  return Boolean(result.rowCount);
}

/** One notification per event per state: true when this call may send it. */
async function claim(change: AlertChange, deps: NotifyDeps) {
  const result = await deps.query(
    `update alert_events set notified_state=$2, last_notified_at=now()
      where id=$1 and notified_state is distinct from $2 returning id`,
    [change.id, change.state],
  );
  return Boolean(result.rowCount);
}

async function phones(organizationId: string, userId: string, deps: NotifyDeps): Promise<PushTarget[]> {
  return (await deps.query(
    `select t.center_id,t.provider,t.token from center_push_tokens t
       join management_centers c on c.id=t.center_id and c.revoked_at is null
      where c.organization_id=$1 and c.user_id=$2
      order by t.updated_at desc limit 20`,
    [organizationId, userId],
  )).rows;
}

const RULE_EN: Record<string, string> = {
  disk_full: "disk full", cpu_high: "high CPU", memory_high: "high memory", offline: "offline",
  service_failed: "service failed", container_down: "container down", zombies: "zombie processes",
  gpu_temp_high: "GPU temperature high", cpu_temp_high: "CPU temperature high",
  restart_failed: "did not come back within 15 minutes of a restart",
  endpoint_down: "endpoint not reachable", endpoint_slow: "endpoint slow", tls_expiry: "TLS certificate expiring",
};

/** The mail of one event (Turkish, then English); no link to the website: the apps show it. */
export function alertMail(change: AlertChange) {
  const name = change.name.replace(/[\r\n\t]+/g, " ").slice(0, 120);
  const what = change.message.replace(/[\r\n\t]+/g, " ").slice(0, 200);
  const resolved = change.state === "resolved";
  // Endpoint checks: the subject is the check's id, the name already says which.
  const subject = change.rule.startsWith("endpoint_") || change.rule === "tls_expiry" ? "" : change.subject;
  const level = change.severity === "critical" ? "kritik" : "uyarı";
  return {
    subject: (resolved ? `WECOMMANDER: düzeldi · ${name} · ${what}` : `WECOMMANDER alarm (${level}): ${name} · ${what}`).slice(0, 160),
    text:
      (resolved
        ? `"${name}" için alarm düzeldi: ${what}.\n\n`
        : `"${name}" için ${level} düzeyinde bir alarm açıldı: ${what}.\n\n`) +
      `Alarmları görmek ve onaylamak için WECOMMANDER uygulamasını açın.\n` +
      `Bu e-postaları uygulamadaki alarm bildirim tercihlerinden kapatabilirsiniz.\n\n---\n` +
      (resolved
        ? `The alert for "${name}" resolved: ${RULE_EN[change.rule] ?? change.rule}${subject ? ` (${subject})` : ""}.\n`
        : `A ${change.severity} alert opened for "${name}": ${RULE_EN[change.rule] ?? change.rule}${subject ? ` (${subject})` : ""}.\n`) +
      `Open the WECOMMANDER app to see and acknowledge it. Turn these e-mails off in the app's alert notification preferences.`,
  };
}

export function digestMail(count: number) {
  return {
    subject: `WECOMMANDER: ${count} yeni alarm`,
    text: `${count} yeni alarm var. Görmek için WECOMMANDER uygulamasını açın.\n\n---\n${count} new alerts. Open the WECOMMANDER app to see them.`,
  };
}

type Due = { organizationId: string; userId: string; email: string | null; changes: AlertChange[]; mail: AlertChange[] };

/**
 * Delivers one round's changes, then the digests that had to wait. Best
 * effort: a failure is logged by the caller and never stops the sampler.
 */
export async function notifyAlertChanges(changes: AlertChange[], deps: NotifyDeps) {
  const due = new Map<string, Due>();
  let pushes = 0;
  let mails = 0;
  for (const change of changes) {
    if (!(await claim(change, deps))) continue;
    if (await muted(change, deps)) continue;
    for (const r of await recipients(change, deps)) {
      if (!severityAtLeast(change.severity, r.min_severity)) continue;
      const key = `${change.organizationId}:${r.user_id}`;
      const entry = due.get(key) ?? { organizationId: change.organizationId, userId: r.user_id, email: r.email, changes: [], mail: [] };
      if (r.push) entry.changes.push(change);
      if (r.email_on && r.verified && r.email && deps.mailConfigured()) entry.mail.push(change);
      due.set(key, entry);
    }
  }
  const now = deps.now();
  for (const [key, entry] of due) {
    if (entry.changes.length) {
      const plan = deps.pushLimiter.plan(key, entry.changes.length, now);
      if (plan.individual || plan.digest) {
        const targets = await phones(entry.organizationId, entry.userId, deps);
        if (targets.length) {
          for (const change of entry.changes.slice(0, plan.individual)) {
            pushes += await deps.push(targets, { type: "alert", id: change.id, state: change.state });
          }
          if (plan.digest) pushes += await deps.push(targets, { type: "alert_digest", id: crypto.randomUUID(), count: plan.digest });
        }
      }
    }
    if (entry.mail.length && entry.email) {
      const plan = deps.mailLimiter.plan(key, entry.mail.length, now);
      for (const change of entry.mail.slice(0, plan.individual)) {
        await deps.mail({ to: entry.email, ...alertMail(change) });
        mails++;
      }
      if (plan.digest) {
        await deps.mail({ to: entry.email, ...digestMail(plan.digest) });
        mails++;
      }
    }
  }
  // Notifications that waited for room in the window go now as one digest each.
  for (const { key, digest } of deps.pushLimiter.flush(now)) {
    const [organizationId, userId] = key.split(":");
    const targets = await phones(organizationId!, userId!, deps);
    if (targets.length) pushes += await deps.push(targets, { type: "alert_digest", id: crypto.randomUUID(), count: digest });
  }
  for (const { key, digest } of deps.mailLimiter.flush(now)) {
    const [organizationId, userId] = key.split(":");
    const row = (await deps.query(
      `select u.email from users u join organization_members m on m.user_id=u.id and m.organization_id=$1
        where u.id=$2 and u.disabled_at is null and u.email_verified_at is not null`,
      [organizationId, userId],
    )).rows[0];
    if (row?.email) {
      await deps.mail({ to: row.email, ...digestMail(digest) });
      mails++;
    }
  }
  return { pushes, mails };
}
