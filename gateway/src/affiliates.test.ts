import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ||= "postgres://commender:unit-test@localhost:5432/commender";
const a = await import("./affiliates.js");

test("partner codes are normalized and validated", () => {
  assert.equal(a.normalizeCode(" Jane-Doe "), "jane-doe");
  assert.equal(a.normalizeCode("ab"), null);
  assert.equal(a.normalizeCode("-abc"), null);
  assert.equal(a.normalizeCode("a".repeat(33)), null);
  assert.equal(a.normalizeCode("abc_def"), null);
  assert.equal(a.viaFromSearch("?via=Partner1&utm_source=x"), "partner1");
  assert.equal(a.viaFromSearch("?utm_source=x"), null);
  assert.equal(a.viaFromSearch("?via=%3Cscript%3E"), null);
  assert.ok(a.isReservedCode("admin"));
  assert.ok(a.isReservedCode("wecommander-tr"));
  assert.ok(!a.isReservedCode("jane-doe"));
});

test("the partner cookie holds only the code and is first-party", () => {
  const cookie = a.viaCookie("jane-doe", true, 60);
  assert.equal(cookie, "wc_via=jane-doe; Path=/; Max-Age=5184000; SameSite=Lax; HttpOnly; Secure");
  assert.equal(a.viaFromCookie("commender_csrf=x; wc_via=jane-doe; other=1"), "jane-doe");
  assert.equal(a.viaFromCookie("wc_via=bad value"), null);
  assert.equal(a.viaFromCookie(undefined), null);
});

test("suggested codes come from the e-mail address", () => {
  assert.equal(a.suggestCode("Jane.Doe+x@example.com", () => 0x1234), "jane-doe-x-0" + (0x1234).toString(36).slice(-3));
  assert.match(a.suggestCode("ab@example.com"), /^partner-[a-z0-9]{4}$/);
  assert.ok(a.normalizeCode(a.suggestCode("x".repeat(60) + "@example.com")));
});

test("self-referrals are detected by address and company domain", () => {
  assert.ok(a.isSelfReferral("jane@acme.io", "JANE@acme.io"));
  assert.ok(a.isSelfReferral("jane@gmail.com", "jane+2@gmail.com"));
  assert.ok(a.isSelfReferral("jane@acme.io", "bob@acme.io"));
  assert.ok(!a.isSelfReferral("jane@gmail.com", "bob@gmail.com"));
  assert.ok(!a.isSelfReferral("jane@acme.io", "bob@other.io"));
});

test("money: Paddle minor units, commission rounding and net earnings", () => {
  assert.equal(a.parseMinor("1234"), 1234);
  assert.equal(a.parseMinor("-50"), -50);
  assert.equal(a.parseMinor("12.5"), null);
  assert.equal(a.parseMinor(undefined), null);
  assert.equal(a.commissionCents(797, 3000), 239);
  assert.equal(a.commissionCents(-797, 3000), -239);
  assert.deepEqual(a.netEarnings({ payout: { earnings: "795", currency_code: "USD" }, base: { earnings: "740", currency_code: "EUR" } }), { cents: 795, currency: "USD" });
  assert.deepEqual(a.netEarnings({ payout: null, base: { earnings: "740", currency_code: "EUR" } }), { cents: 740, currency: "EUR" });
  assert.equal(a.netEarnings({ payout: null, base: null }), null);
});

test("only approved refunds, credits, chargebacks and their reversals change commissions", () => {
  assert.deepEqual(a.adjustmentChange("refund", "approved", 795, 3000), { base: -795, amount: -238 });
  assert.deepEqual(a.adjustmentChange("chargeback", "approved", -795, 3000), { base: -795, amount: -238 });
  assert.deepEqual(a.adjustmentChange("chargeback_reverse", "approved", 795, 3000), { base: 795, amount: 238 });
  assert.equal(a.adjustmentChange("refund", "pending_approval", 795, 3000), null);
  assert.equal(a.adjustmentChange("chargeback_warning", "approved", 795, 3000), null);
});

test("ledger state and month arithmetic", () => {
  const now = new Date("2026-12-01T00:00:00Z");
  assert.equal(a.ledgerState({ payout_status: "sent", available_at: now }, now), "paid");
  assert.equal(a.ledgerState({ payout_status: "draft", available_at: now }, now), "processing");
  assert.equal(a.ledgerState({ payout_status: null, available_at: "2026-11-30T00:00:00Z" }, now), "available");
  assert.equal(a.ledgerState({ payout_status: null, available_at: "2026-12-02T00:00:00Z" }, now), "pending");
  assert.equal(a.addMonths(new Date("2026-01-15T00:00:00Z"), 12).toISOString(), "2027-01-15T00:00:00.000Z");
});

test("CSV escapes quotes and guards against spreadsheet formulas", () => {
  assert.equal(a.csv([["a,b", 'say "hi"', "=cmd()", "-12.50", 3]]), '"a,b","say ""hi""",\'=cmd(),-12.50,3\r\n');
  assert.match(a.anonymousWorkspace("00000000-0000-0000-0000-000000000001"), /^W-[0-9A-F]{6}$/);
});

// ---------------------------------------------------------------- Paddle events with a scripted database

type Call = { text: string; values: unknown[] };
function fakeQuery(answers: Array<[RegExp, unknown[]]>) {
  const calls: Call[] = [];
  const query = async (text: string, values: unknown[] = []) => {
    calls.push({ text, values });
    const hit = answers.find(([pattern]) => pattern.test(text));
    const rows = hit ? hit[1] : [];
    return { rows: rows as any[], rowCount: rows.length };
  };
  return { query, calls };
}
const txn = "txn_" + "a".repeat(26);
const sub = "sub_" + "b".repeat(26);
const org = "11111111-1111-1111-1111-111111111111";
const partner = "22222222-2222-2222-2222-222222222222";
const completed = (billedAt: string) => ({
  event_type: "transaction.completed", occurred_at: billedAt,
  data: { id: txn, subscription_id: sub, billed_at: billedAt, details: { totals: { earnings: "700", currency_code: "EUR" }, payout_totals: { earnings: "795", currency_code: "USD" } } },
});

test("a completed transaction of a referred workspace creates one commission", async () => {
  const { query, calls } = fakeQuery([
    [/from paddle_checkout_intents/, [{ organization_id: org }]],
    [/from affiliate_referrals r join affiliates/, [{ affiliate_id: partner, first_paid_at: null, status: "active", commission_bps: 3000, commission_months: 12 }]],
    [/insert into affiliate_ledger/, [{ id: 1 }]],
  ]);
  const result = await a.applyPaddleMoneyEvent(completed("2026-12-01T10:00:00Z"), query);
  assert.deepEqual(result, { ok: true, commission: true });
  assert.ok(calls.some((c) => /update affiliate_referrals set first_paid_at/.test(c.text)));
  const insert = calls.find((c) => /insert into affiliate_ledger/.test(c.text))!;
  assert.deepEqual(insert.values.slice(0, 7), [partner, org, txn, "USD", 795, 3000, 238]);
  assert.equal(insert.values[8], "2027-01-15T10:00:00.000Z"); // 45-day hold
});

test("no commission after the commission period, for inactive partners or unknown workspaces", async () => {
  const later = fakeQuery([
    [/from paddle_checkout_intents/, [{ organization_id: org }]],
    [/from affiliate_referrals r join affiliates/, [{ affiliate_id: partner, first_paid_at: "2025-11-01T00:00:00Z", status: "active", commission_bps: 3000, commission_months: 12 }]],
  ]);
  assert.equal((await a.applyPaddleMoneyEvent(completed("2026-12-01T10:00:00Z"), later.query) as { reason?: string }).reason, "commission_period_over");
  const suspended = fakeQuery([
    [/from paddle_checkout_intents/, [{ organization_id: org }]],
    [/from affiliate_referrals r join affiliates/, [{ affiliate_id: partner, first_paid_at: null, status: "suspended", commission_bps: 3000, commission_months: 12 }]],
  ]);
  assert.equal((await a.applyPaddleMoneyEvent(completed("2026-12-01T10:00:00Z"), suspended.query) as { reason?: string }).reason, "partner_not_active");
  // The first payment date is still recorded, so the period cannot restart later.
  assert.ok(suspended.calls.some((c) => /update affiliate_referrals set first_paid_at/.test(c.text)));
  const unknown = fakeQuery([]);
  assert.deepEqual(await a.applyPaddleMoneyEvent(completed("2026-12-01T10:00:00Z"), unknown.query), { ok: true, ignored: true });
  assert.ok(!unknown.calls.some((c) => /insert/.test(c.text)));
});

test("an approved refund reduces the commission; pending ones and other events are ignored", async () => {
  const adjustment = (status: string) => ({
    event_type: "adjustment.updated",
    data: { id: "adj_" + "c".repeat(26), transaction_id: txn, action: "refund", status, payout_totals: { earnings: "795", currency_code: "USD" } },
  });
  const ledger = [/from affiliate_ledger where source_id/, [{ affiliate_id: partner, organization_id: org, currency: "USD", commission_bps: 3000 }]] as [RegExp, unknown[]];
  const approved = fakeQuery([ledger, [/insert into affiliate_ledger/, [{ id: 2 }]]]);
  assert.deepEqual(await a.applyPaddleMoneyEvent(adjustment("approved"), approved.query), { ok: true, adjustment: true });
  const insert = approved.calls.find((c) => /insert into affiliate_ledger/.test(c.text))!;
  assert.equal(insert.values[5], -795);
  assert.equal(insert.values[7], -238);
  const pending = fakeQuery([ledger]);
  assert.deepEqual(await a.applyPaddleMoneyEvent(adjustment("pending_approval"), pending.query), { ok: true, ignored: true });
  assert.deepEqual(await a.applyPaddleMoneyEvent({ event_type: "transaction.updated", data: {} }, fakeQuery([]).query), { ok: true, ignored: true });
});

test("sign-up attribution skips self-referrals and inactive codes", async () => {
  const self = fakeQuery([[/from affiliates a join users/, [{ id: partner, email: "jane@acme.io" }]]]);
  assert.equal(await a.attributeSignup(self.query, { organizationId: org, email: "bob@acme.io", code: "jane-doe", source: "link" }), false);
  const ok = fakeQuery([[/from affiliates a join users/, [{ id: partner, email: "jane@gmail.com" }]]]);
  assert.equal(await a.attributeSignup(ok.query, { organizationId: org, email: "bob@gmail.com", code: "Jane-Doe", source: "link" }), true);
  assert.deepEqual(ok.calls.at(-1)!.values, [org, partner, "link"]);
  assert.equal(await a.attributeSignup(fakeQuery([]).query, { organizationId: org, email: "bob@gmail.com", code: "nobody", source: "link" }), false);
});

test("partners get an e-mail when their application is approved or rejected", () => {
  const approved = a.decisionMail("active", "jane-doe", "https://wecommander.app")!;
  assert.match(approved.text, /https:\/\/wecommander\.app\/\?via=jane-doe/);
  assert.match(approved.text, /https:\/\/wecommander\.app\/partner/);
  assert.ok(a.decisionMail("rejected", "jane-doe", "https://wecommander.app"));
  assert.equal(a.decisionMail("suspended", "jane-doe", "https://wecommander.app"), null);
});

test("the public program hides the customer discount until a Paddle discount is configured", () => {
  const saved = process.env.PADDLE_AFFILIATE_DISCOUNT_ID;
  delete process.env.PADDLE_AFFILIATE_DISCOUNT_ID;
  assert.equal(a.publicProgram().discountEnabled, false);
  process.env.PADDLE_AFFILIATE_DISCOUNT_ID = "dsc_" + "x".repeat(26);
  assert.equal(a.publicProgram().discountEnabled, true);
  process.env.PADDLE_AFFILIATE_DISCOUNT_ID = "not-a-discount";
  assert.equal(a.publicProgram().discountEnabled, false);
  if (saved === undefined) delete process.env.PADDLE_AFFILIATE_DISCOUNT_ID; else process.env.PADDLE_AFFILIATE_DISCOUNT_ID = saved;
});
