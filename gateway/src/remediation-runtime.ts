// P6b: what remediation proposals need from the running gateway: the
// database, audit entries, and notifications (phone push + admin mail).

import { db } from "./db.js";
import { enqueueMail, mailConfigured } from "./mail.js";
import { pushApproval } from "./push.js";
import { remediationMail, type ProposalRow } from "./remediation.js";

export const remediationQuery = (text: string, values?: unknown[]) => db.query(text, values as unknown[]);

/** An audit entry of the remediation worker (actor system; the proposal names who approved). */
export async function auditRemediation(row: Pick<ProposalRow, "id" | "organization_id" | "device_id" | "risk">,
  tool: string, outcome: string, detail: Record<string, unknown>) {
  await db.query(
    "insert into audit_logs(organization_id,actor,device_id,tool,risk,outcome,detail) values($1,'system',$2,$3,$4,$5,$6)",
    [row.organization_id, row.device_id, tool, row.risk, outcome, JSON.stringify(detail)],
  ).catch(() => undefined);
}

/** Best effort, never throws: push (id and state only) to the admins' phones and a mail to them. */
export function notifyRemediation(row: ProposalRow, event: "proposed" | "succeeded" | "failed") {
  void pushApproval(row.organization_id, { type: "remediation", id: row.id, state: row.state });
  void (async () => {
    if (!mailConfigured()) return;
    const base = (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
    if (!/^https?:\/\//.test(base)) return;
    const named = row.device_name ? row : {
      ...row,
      device_name: row.device_id
        ? (await db.query<{ name: string }>("select name from devices where id=$1", [row.device_id])).rows[0]?.name ?? null
        : null,
    };
    const recipients = await db.query<{ email: string }>(
      `select u.email from organization_members m join users u on u.id=m.user_id
        where m.organization_id=$1 and m.role in ('admin','owner')
          and u.disabled_at is null and u.email_verified_at is not null
        order by m.role desc, u.email limit 10`,
      [row.organization_id],
    );
    const mail = remediationMail(named, event, base);
    for (const { email } of recipients.rows) await enqueueMail({ to: email, ...mail });
  })().catch(() => undefined);
}

/** Other phones update their Öneriler list after a decision (push carries only id and state). */
export function pushRemediationState(row: Pick<ProposalRow, "id" | "organization_id" | "state">) {
  void pushApproval(row.organization_id, { type: "remediation", id: row.id, state: row.state });
}

/** AI device-removal proposals (device-removal.ts): best effort push (id and state only) to the admins' phones. */
export function pushDeviceRemoval(row: { id: string; organization_id: string; state: string }) {
  void pushApproval(row.organization_id, { type: "device_removal", id: row.id, state: row.state });
}
