// MSAG-20: the retention periods the privacy policy states are the ones the
// code's housekeeping enforces (db.ts), in both built-in languages.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dbSource = fs.readFileSync(path.join(here, "db.ts"), "utf8");
const legal = fs.readFileSync(path.join(here, "../ui/src/pages/Legal.tsx"), "utf8");
const tr = legal.slice(legal.indexOf("const PRIVACY_DEFAULT"), legal.indexOf("},en:{", legal.indexOf("const PRIVACY_DEFAULT")));
const en = legal.slice(legal.indexOf("},en:{", legal.indexOf("const PRIVACY_DEFAULT")));

function interval(sql: RegExp) {
  const m = dbSource.match(sql);
  assert.ok(m, `housekeeping rule not found: ${sql}`);
  return Number(m[1]);
}

test("the policy's retention periods match the housekeeping", () => {
  const audit = Number(dbSource.match(/AUDIT_RETENTION_DAYS \?\? (\d+)/)?.[1]);
  const approvals = interval(/delete from approval_requests where created_at < now\(\) - interval '(\d+) days'/);
  const runs = interval(/delete from scheduled_task_runs where created_at < now\(\) - interval '(\d+) days'/);
  const mail = interval(/delete from mail_outbox where sent_at < now\(\) - interval '(\d+) days'/);
  const clients = interval(/delete from oauth_clients c where c\.created_at < now\(\) - interval '(\d+) days'/);
  const sessions = Number(fs.readFileSync(path.join(here, "oauth.ts"), "utf8")
    .match(/insert into oauth_sessions[\s\S]{0,400}?now\(\)\+interval '(\d+) days'/)?.[1]);
  assert.deepEqual([audit, approvals, runs, mail, clients, sessions], [90, 30, 90, 30, 90, 30], "update the privacy policy too if these change");
  assert.match(tr, new RegExp(`denetim kayıtları ${audit} gün; onay istekleri ${approvals} gün`));
  assert.match(tr, new RegExp(`zamanlanmış görev çalışma geçmişi ${runs} gün; gönderilen e-postaların kuyruk kayıtları ${mail} gün`));
  assert.match(tr, new RegExp(`${sessions} gün kullanılmayana kadar; kullanılmayan uygulama kayıtları ${clients} gün`));
  assert.match(en, new RegExp(`audit logs for ${audit} days; approval requests for ${approvals} days`));
  assert.match(en, new RegExp(`scheduled task run history for ${runs} days; queue records of sent e-mails for ${mail} days`));
  assert.match(en, new RegExp(`unused for ${sessions} days; unused app registrations for ${clients} days`));
});

test("the policy names connected AI apps and what reaches them", () => {
  assert.match(tr, /Bağlı yapay zekâ uygulamaları/);
  assert.match(tr, /sağlayıcısı bunları kendi koşullarıyla işler/);
  assert.match(en, /Connected AI apps/);
  assert.match(en, /its provider processes them under its own terms/);
});
