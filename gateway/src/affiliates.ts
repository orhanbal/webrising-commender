// Partner (affiliate) program. Plan: plans/AFFILIATE_PROGRAM_PLAN.md.
//
// - Attribution: a partner link (?via=code) sets one first-party, httpOnly
//   cookie that holds only the partner code (first touch wins). The sign-up
//   form also accepts the code typed in. The code is kept on the pending
//   sign-up and becomes an affiliate_referrals row when the e-mail is verified.
// - Commissions come only from HMAC-verified Paddle webhooks:
//   transaction.completed creates one ledger entry per transaction (net
//   earnings after tax and Paddle fee × the partner's rate, for the first
//   N months after the workspace's first payment); approved adjustments
//   (refunds, credits, chargebacks and their reversals) add signed entries.
// - Paddle does not pay partners. Payouts are prepared in the console,
//   sent by an administrator (PayPal / Payoneer / Wise) and marked sent.
import crypto from "node:crypto";
import { z } from "zod";
import { db } from "./db.js";
import { counters } from "./growth.js";

type Query = (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
const defaultQuery: Query = (text, values) => db.query(text, values as unknown[]);

export type RouteResult =
  | { status: number; body: unknown }
  | { status: number; csv: { filename: string; text: string } };

// ---------------------------------------------------------------- settings

function intEnv(name: string, fallback: number, min: number, max: number) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

/** Program defaults (a partner's own rate and months are stored on the partner). */
export function programSettings() {
  return {
    commissionBps: intEnv("AFFILIATE_COMMISSION_BPS", 3000, 0, 10000),
    commissionMonths: intEnv("AFFILIATE_COMMISSION_MONTHS", 12, 1, 120),
    holdDays: intEnv("AFFILIATE_HOLD_DAYS", 45, 0, 365),
    minPayoutCents: intEnv("AFFILIATE_MIN_PAYOUT_CENTS", 5000, 0, 10_000_000),
    cookieDays: intEnv("AFFILIATE_COOKIE_DAYS", 60, 1, 365),
    customerDiscountPercent: intEnv("AFFILIATE_CUSTOMER_DISCOUNT_PERCENT", 20, 0, 100),
  };
}

const discountPattern = /^dsc_[a-z0-9]{26}$/;
/** The Paddle discount (e.g. 20 % off the first month) given to referred customers, if configured. */
export function affiliateDiscountId() {
  const id = String(process.env.PADDLE_AFFILIATE_DISCOUNT_ID || "").trim();
  return discountPattern.test(id) ? id : null;
}

// ---------------------------------------------------------------- codes and cookie

export const AFFILIATE_COOKIE = "wc_via";
export const codePattern = /^[a-z0-9][a-z0-9-]{2,31}$/;
const reservedCodes = new Set(["admin", "wecommander", "webrising", "support", "billing", "paddle", "partner", "partners", "test"]);

export function normalizeCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.trim().toLowerCase();
  return codePattern.test(code) ? code : null;
}

/** The partner code from a page URL's query string (?via=code). */
export function viaFromSearch(search: string): string | null {
  try { return normalizeCode(new URLSearchParams(search).get("via")); } catch { return null; }
}

export function viaFromCookie(header: string | undefined): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at < 0 || part.slice(0, at).trim() !== AFFILIATE_COOKIE) continue;
    return normalizeCode(decodeURIComponent(part.slice(at + 1).trim()));
  }
  return null;
}

/** First-party cookie that holds only the partner code. Lax so it survives the click from the partner's site. */
export function viaCookie(code: string, secure: boolean, days = programSettings().cookieDays) {
  return [`${AFFILIATE_COOKIE}=${code}`, "Path=/", `Max-Age=${days * 86400}`, "SameSite=Lax", "HttpOnly", secure ? "Secure" : ""]
    .filter(Boolean).join("; ");
}

/** A readable, unique-enough code from an e-mail address: "jane-doe-k3x9". */
export function suggestCode(email: string, random = () => crypto.randomBytes(3).readUIntBE(0, 3)) {
  const local = (email.split("@")[0] ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20);
  const base = local.length >= 3 ? local : "partner";
  return `${base}-${random().toString(36).padStart(4, "0").slice(-4)}`;
}

export function isReservedCode(code: string) {
  return reservedCodes.has(code) || [...reservedCodes].some((word) => code.startsWith(word + "-"));
}

const freeMailDomains = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com",
  "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "pm.me", "yandex.com", "yandex.ru",
  "gmx.com", "gmx.de", "gmx.net", "mail.com", "zoho.com", "hey.com", "fastmail.com", "tutanota.com", "mail.ru",
]);

/** Partners may not refer themselves: same address, or the same company domain. */
export function isSelfReferral(partnerEmail: string, customerEmail: string) {
  const a = partnerEmail.trim().toLowerCase();
  const b = customerEmail.trim().toLowerCase();
  if (a === b) return true;
  const strip = (email: string) => { const [local = "", domain = ""] = email.split("@"); return `${local.split("+")[0]}@${domain}`; };
  if (strip(a) === strip(b)) return true;
  const domain = (email: string) => email.split("@")[1] ?? "";
  return domain(a) !== "" && domain(a) === domain(b) && !freeMailDomains.has(domain(a));
}

// ---------------------------------------------------------------- money

/** Paddle sends amounts as strings in the lowest currency unit ("1234" = 12.34). */
export function parseMinor(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value !== "string" || !/^-?\d{1,15}$/.test(value)) return null;
  return Number(value);
}

export function commissionCents(baseCents: number, bps: number) {
  const sign = baseCents < 0 ? -1 : 1;
  return sign * Math.floor((Math.abs(baseCents) * bps) / 10000);
}

type Totals = { earnings?: unknown; currency_code?: unknown } | null | undefined;
/** Seller earnings (after tax and Paddle's fee), preferring the payout currency. */
export function netEarnings(totals: { payout?: Totals; base?: Totals }): { cents: number; currency: string } | null {
  for (const t of [totals.payout, totals.base]) {
    const cents = parseMinor(t?.earnings);
    const currency = typeof t?.currency_code === "string" && /^[A-Z]{3}$/.test(t.currency_code) ? t.currency_code : null;
    if (cents !== null && currency) return { cents, currency };
  }
  return null;
}

const negativeActions = new Set(["refund", "credit", "chargeback"]);
const positiveActions = new Set(["chargeback_reverse", "credit_reverse"]);
/** The signed commission change for an approved Paddle adjustment, or null when it does not change commissions. */
export function adjustmentChange(action: string, status: string, earningsCents: number, bps: number) {
  if (status !== "approved") return null;
  const sign = negativeActions.has(action) ? -1 : positiveActions.has(action) ? 1 : 0;
  if (!sign || earningsCents === 0) return null;
  const base = sign * Math.abs(earningsCents);
  return { base, amount: commissionCents(base, bps) };
}

export function addMonths(date: Date, months: number) {
  const out = new Date(date.getTime());
  out.setUTCMonth(out.getUTCMonth() + months);
  return out;
}

export function ledgerState(row: { payout_status?: string | null; available_at: string | Date }, now = new Date()) {
  if (row.payout_status === "sent") return "paid";
  if (row.payout_status === "draft") return "processing";
  return new Date(row.available_at) <= now ? "available" : "pending";
}

/** A workspace label partners may see (never the customer's name or e-mail). */
export function anonymousWorkspace(organizationId: string | null) {
  if (!organizationId) return "—";
  return "W-" + crypto.createHash("sha256").update("affiliate:" + organizationId).digest("hex").slice(0, 6).toUpperCase();
}

export function csv(rows: Array<Array<string | number | null | undefined>>) {
  return rows.map((row) => row.map((cell) => {
    let text = cell === null || cell === undefined ? "" : String(cell);
    // Spreadsheet formula injection guard.
    if (/^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = "'" + text;
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }).join(",")).join("\r\n") + "\r\n";
}

export const money = (cents: number) => (cents / 100).toFixed(2);

// ---------------------------------------------------------------- attribution

/** Called for a public page request with ?via=code: counts the click and returns the cookie to set (first touch wins). */
export async function handlePartnerLink(search: string, cookieHeader: string | undefined, secure: boolean, query: Query = defaultQuery) {
  const code = viaFromSearch(search);
  if (!code) return null;
  const found = await query("select 1 from affiliates where code=$1 and status='active'", [code]);
  if (!found.rowCount && !found.rows.length) return null;
  counters.add("aff_click", code);
  if (viaFromCookie(cookieHeader)) return null;
  return viaCookie(code, secure);
}

/** Inside the sign-up verification transaction: link the new workspace to the partner. */
export async function attributeSignup(query: Query, input: { organizationId: string; email: string; code: string | null; source: "link" | "code" }) {
  const code = normalizeCode(input.code);
  if (!code) return false;
  const partner = await query(
    `select a.id,u.email from affiliates a join users u on u.id=a.user_id
      where a.code=$1 and a.status='active' and u.disabled_at is null`, [code]);
  const row = partner.rows[0];
  if (!row || isSelfReferral(row.email, input.email)) return false;
  await query(
    `insert into affiliate_referrals(organization_id,affiliate_id,source) values($1,$2,$3)
     on conflict (organization_id) do nothing`, [input.organizationId, row.id, input.source]);
  return true;
}

/** The referred-customer discount for a checkout, only before the workspace's first payment. */
export async function checkoutDiscount(organizationId: string, query: Query = defaultQuery) {
  const id = affiliateDiscountId();
  if (!id) return null;
  const found = await query(
    `select 1 from affiliate_referrals r join affiliates a on a.id=r.affiliate_id
      where r.organization_id=$1 and r.first_paid_at is null and a.status='active'`, [organizationId]);
  return found.rows.length ? id : null;
}

// ---------------------------------------------------------------- Paddle events

const transactionPattern = /^txn_[a-z0-9]{26}$/;
const subscriptionPattern = /^sub_[a-z0-9]{26}$/;
const adjustmentPattern = /^adj_[a-z0-9]{26}$/;

export type PaddleMoneyEvent = {
  event_id?: string; event_type?: string; occurred_at?: string;
  data?: Record<string, any>;
};

/**
 * transaction.completed and adjustment.created/updated (signature already
 * verified by the caller). Idempotent: every ledger entry is unique by its
 * Paddle transaction or adjustment ID.
 */
export async function applyPaddleMoneyEvent(event: PaddleMoneyEvent, query: Query = defaultQuery, now = new Date()) {
  const type = event.event_type ?? "";
  const data = event.data ?? {};
  if (type === "transaction.completed") return applyTransaction(data, event.occurred_at, query);
  if (type === "adjustment.created" || type === "adjustment.updated") return applyAdjustment(data, query, now);
  return { ok: true, ignored: true };
}

async function applyTransaction(data: Record<string, any>, occurredAt: string | undefined, query: Query) {
  const txn = String(data.id ?? "");
  if (!transactionPattern.test(txn)) return { ok: true, ignored: true };
  const subscription = typeof data.subscription_id === "string" && subscriptionPattern.test(data.subscription_id) ? data.subscription_id : null;
  // The workspace comes from our own records (checkout intent or verified subscription), never from custom_data.
  const org = await query(
    `select organization_id from paddle_checkout_intents where transaction_id=$1
     union all
     select organization_id from organization_subscriptions where provider='paddle' and external_subscription_id=$2
     limit 1`, [txn, subscription]);
  const organizationId: string | undefined = org.rows[0]?.organization_id;
  if (!organizationId) return { ok: true, ignored: true };
  const referral = await query(
    `select r.affiliate_id,r.first_paid_at,a.status,a.commission_bps,a.commission_months
       from affiliate_referrals r join affiliates a on a.id=r.affiliate_id where r.organization_id=$1`, [organizationId]);
  const ref = referral.rows[0];
  if (!ref) return { ok: true, ignored: true };
  const billedAt = new Date(data.billed_at || data.created_at || occurredAt || Date.now());
  if (!Number.isFinite(billedAt.getTime())) return { ok: true, ignored: true };
  const firstPaid = ref.first_paid_at ? new Date(ref.first_paid_at) : billedAt;
  if (!ref.first_paid_at) {
    await query("update affiliate_referrals set first_paid_at=$2 where organization_id=$1 and first_paid_at is null", [organizationId, billedAt.toISOString()]);
  }
  if (ref.status !== "active") return { ok: true, ignored: true, reason: "partner_not_active" };
  if (billedAt > addMonths(firstPaid, Number(ref.commission_months))) return { ok: true, ignored: true, reason: "commission_period_over" };
  const net = netEarnings({ payout: data.details?.payout_totals, base: data.details?.totals });
  if (!net || net.cents <= 0) return { ok: true, ignored: true };
  const bps = Number(ref.commission_bps);
  const amount = commissionCents(net.cents, bps);
  if (amount <= 0) return { ok: true, ignored: true };
  const availableAt = new Date(billedAt.getTime() + programSettings().holdDays * 86400_000);
  const inserted = await query(
    `insert into affiliate_ledger(affiliate_id,organization_id,kind,source_id,transaction_id,currency,base_cents,commission_bps,amount_cents,occurred_at,available_at)
     values($1,$2,'commission',$3,$3,$4,$5,$6,$7,$8,$9) on conflict (source_id) do nothing returning id`,
    [ref.affiliate_id, organizationId, txn, net.currency, net.cents, bps, amount, billedAt.toISOString(), availableAt.toISOString()]);
  return { ok: true, commission: inserted.rows.length > 0 };
}

async function applyAdjustment(data: Record<string, any>, query: Query, now: Date) {
  const id = String(data.id ?? "");
  const txn = String(data.transaction_id ?? "");
  if (!adjustmentPattern.test(id) || !transactionPattern.test(txn)) return { ok: true, ignored: true };
  const commission = await query(
    "select affiliate_id,organization_id,currency,commission_bps from affiliate_ledger where source_id=$1 and kind='commission'", [txn]);
  const row = commission.rows[0];
  if (!row) return { ok: true, ignored: true };
  const net = netEarnings({ payout: data.payout_totals, base: data.totals });
  if (!net || net.currency !== row.currency) return { ok: true, ignored: true, reason: "currency_mismatch" };
  const change = adjustmentChange(String(data.action ?? ""), String(data.status ?? ""), net.cents, Number(row.commission_bps));
  if (!change || change.amount === 0) return { ok: true, ignored: true };
  const inserted = await query(
    `insert into affiliate_ledger(affiliate_id,organization_id,kind,source_id,transaction_id,currency,base_cents,commission_bps,amount_cents,occurred_at,available_at,note)
     values($1,$2,'adjustment',$3,$4,$5,$6,$7,$8,$9,$9,$10) on conflict (source_id) do nothing returning id`,
    [row.affiliate_id, row.organization_id, id, txn, row.currency, change.base, Number(row.commission_bps), change.amount, now.toISOString(), String(data.action)]);
  return { ok: true, adjustment: inserted.rows.length > 0 };
}

// ---------------------------------------------------------------- balances

type Balance = { currency: string; pendingCents: number; availableCents: number; processingCents: number; paidCents: number };

export async function balances(affiliateId: string | null, query: Query = defaultQuery) {
  const result = await query(
    `select l.affiliate_id,l.currency,
        coalesce(sum(l.amount_cents) filter (where l.payout_id is null and l.available_at>now()),0)::bigint as pending,
        coalesce(sum(l.amount_cents) filter (where l.payout_id is null and l.available_at<=now()),0)::bigint as available,
        coalesce(sum(l.amount_cents) filter (where p.status='draft'),0)::bigint as processing,
        coalesce(sum(l.amount_cents) filter (where p.status='sent'),0)::bigint as paid
       from affiliate_ledger l left join affiliate_payouts p on p.id=l.payout_id
      where ($1::uuid is null or l.affiliate_id=$1) group by 1,2 order by 2`, [affiliateId]);
  const map = new Map<string, Balance[]>();
  for (const r of result.rows) {
    const list = map.get(r.affiliate_id) ?? [];
    list.push({ currency: r.currency, pendingCents: Number(r.pending), availableCents: Number(r.available), processingCents: Number(r.processing), paidCents: Number(r.paid) });
    map.set(r.affiliate_id, list);
  }
  return map;
}

async function referralStats(affiliateId: string | null, query: Query) {
  const result = await query(
    `select a.id,
        (select coalesce(sum(d.count),0) from analytics_daily d where d.kind='aff_click' and d.key=a.code and d.day > current_date - 30)::int as clicks30,
        (select count(*) from affiliate_referrals r where r.affiliate_id=a.id)::int as signups,
        (select count(*) from affiliate_referrals r where r.affiliate_id=a.id and r.first_paid_at is not null)::int as customers,
        (select count(*) from affiliate_referrals r join organization_subscriptions s on s.organization_id=r.organization_id
           where r.affiliate_id=a.id and s.status in ('active','trialing') and s.plan_key<>'free')::int as active_customers
       from affiliates a where ($1::uuid is null or a.id=$1)`, [affiliateId]);
  return new Map(result.rows.map((r) => [r.id as string, {
    clicks30: Number(r.clicks30), signups: Number(r.signups), customers: Number(r.customers), activeCustomers: Number(r.active_customers),
  }]));
}

// ---------------------------------------------------------------- partner (signed-in user) API

const applicationSchema = z.object({
  code: z.string().trim().toLowerCase().regex(codePattern).optional(),
  website: z.string().trim().max(300).optional().default(""),
  channel: z.enum(["youtube", "blog", "newsletter", "social", "community", "agency", "other"]),
  audience: z.string().trim().max(200).optional().default(""),
  message: z.string().trim().min(10).max(2000),
  payoutMethod: z.enum(["paypal", "payoneer", "wise"]),
  payoutEmail: z.string().trim().email().max(320),
  acceptTerms: z.literal(true),
});
const payoutSchema = z.object({ payoutMethod: z.enum(["paypal", "payoneer", "wise"]), payoutEmail: z.string().trim().email().max(320) });

function partnerLink(origin: string, code: string) { return `${origin}/?via=${code}`; }

async function partnerView(userId: string, origin: string, query: Query) {
  const settings = programSettings();
  const found = await query(
    `select id,code,status,commission_bps,commission_months,payout_method,payout_email,application,created_at,approved_at
       from affiliates where user_id=$1`, [userId]);
  const a = found.rows[0];
  const program = { ...settings, discountEnabled: affiliateDiscountId() !== null };
  if (!a) return { program, partner: null };
  const stats = (await referralStats(a.id, query)).get(a.id) ?? { clicks30: 0, signups: 0, customers: 0, activeCustomers: 0 };
  const ledger = await query(
    `select l.kind,l.organization_id,l.currency,l.amount_cents,l.occurred_at,l.available_at,l.note,p.status as payout_status
       from affiliate_ledger l left join affiliate_payouts p on p.id=l.payout_id
      where l.affiliate_id=$1 order by l.occurred_at desc limit 100`, [a.id]);
  const payouts = await query(
    "select id,currency,amount_cents,method,status,external_reference,created_at,sent_at from affiliate_payouts where affiliate_id=$1 order by created_at desc limit 50", [a.id]);
  return {
    program,
    partner: {
      code: a.code, status: a.status, link: partnerLink(origin, a.code),
      commissionBps: Number(a.commission_bps), commissionMonths: Number(a.commission_months),
      payoutMethod: a.payout_method, payoutEmail: a.payout_email, createdAt: a.created_at, approvedAt: a.approved_at,
      stats,
      balances: (await balances(a.id, query)).get(a.id) ?? [],
      ledger: ledger.rows.map((r) => ({
        kind: r.kind, workspace: anonymousWorkspace(r.organization_id), currency: r.currency, amountCents: Number(r.amount_cents),
        occurredAt: r.occurred_at, availableAt: r.available_at, state: ledgerState(r), note: r.kind === "adjustment" ? r.note : "",
      })),
      payouts: payouts.rows.map((p) => ({ id: p.id, currency: p.currency, amountCents: Number(p.amount_cents), method: p.method, status: p.status, reference: p.external_reference, createdAt: p.created_at, sentAt: p.sent_at })),
    },
  };
}

export async function statementCsv(affiliateId: string, month: string, query: Query = defaultQuery) {
  const rows = await query(
    `select l.occurred_at,l.kind,l.source_id,l.organization_id,l.currency,l.base_cents,l.commission_bps,l.amount_cents,l.available_at,
            p.status as payout_status,p.external_reference
       from affiliate_ledger l left join affiliate_payouts p on p.id=l.payout_id
      where l.affiliate_id=$1 and to_char(l.occurred_at at time zone 'UTC','YYYY-MM')=$2 order by l.occurred_at`, [affiliateId, month]);
  const lines: Array<Array<string | number | null>> = [["date", "type", "paddle_reference", "workspace", "currency", "net_amount", "rate_percent", "commission", "state", "payout_reference"]];
  for (const r of rows.rows) {
    lines.push([new Date(r.occurred_at).toISOString().slice(0, 10), r.kind, r.source_id, anonymousWorkspace(r.organization_id), r.currency,
      money(Number(r.base_cents)), (Number(r.commission_bps) / 100).toFixed(2), money(Number(r.amount_cents)), ledgerState(r), r.external_reference ?? ""]);
  }
  return csv(lines);
}

/** Routes under /api/partner (browser session only; the caller checked CSRF). */
export async function partnerRoute(method: string, url: URL, readBody: () => Promise<unknown>, user: { userId: string; email: string }, origin: string, query: Query = defaultQuery): Promise<RouteResult | null> {
  const route = url.pathname;
  if (method === "GET" && route === "/api/partner") return { status: 200, body: await partnerView(user.userId, origin, query) };
  if (method === "POST" && route === "/api/partner/apply") {
    const parsed = applicationSchema.safeParse(await readBody());
    if (!parsed.success) return { status: 400, body: { error: "invalid_partner_application" } };
    const existing = await query("select status from affiliates where user_id=$1", [user.userId]);
    if (existing.rows[0]) return { status: 409, body: { error: "partner_application_exists" } };
    const input = parsed.data;
    if (input.code && isReservedCode(input.code)) return { status: 409, body: { error: "partner_code_taken" } };
    const settings = programSettings();
    const application = { website: input.website, channel: input.channel, audience: input.audience, message: input.message, acceptedTermsAt: new Date().toISOString() };
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = attempt === 0 && input.code ? input.code : suggestCode(user.email);
      const inserted = await query(
        `insert into affiliates(user_id,code,commission_bps,commission_months,payout_method,payout_email,application)
         values($1,$2,$3,$4,$5,$6,$7::jsonb) on conflict do nothing returning id`,
        [user.userId, code, settings.commissionBps, settings.commissionMonths, input.payoutMethod, input.payoutEmail, JSON.stringify(application)]);
      if (inserted.rows.length) return { status: 201, body: await partnerView(user.userId, origin, query) };
      if (input.code && attempt === 0) return { status: 409, body: { error: "partner_code_taken" } };
    }
    return { status: 409, body: { error: "partner_code_taken" } };
  }
  if (method === "POST" && route === "/api/partner/payout") {
    const parsed = payoutSchema.safeParse(await readBody());
    if (!parsed.success) return { status: 400, body: { error: "invalid_payout_details" } };
    const updated = await query("update affiliates set payout_method=$2,payout_email=$3,updated_at=now() where user_id=$1 returning id",
      [user.userId, parsed.data.payoutMethod, parsed.data.payoutEmail]);
    if (!updated.rows.length) return { status: 404, body: { error: "partner_not_found" } };
    return { status: 200, body: await partnerView(user.userId, origin, query) };
  }
  if (method === "GET" && route === "/api/partner/statement") {
    const month = url.searchParams.get("month") ?? "";
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return { status: 400, body: { error: "invalid_month" } };
    const found = await query("select id,code from affiliates where user_id=$1", [user.userId]);
    if (!found.rows[0]) return { status: 404, body: { error: "partner_not_found" } };
    return { status: 200, csv: { filename: `wecommander-partner-${found.rows[0].code}-${month}.csv`, text: await statementCsv(found.rows[0].id, month, query) } };
  }
  return null;
}

// ---------------------------------------------------------------- console API

const updateSchema = z.object({
  status: z.enum(["pending", "active", "suspended", "rejected"]).optional(),
  commissionBps: z.number().int().min(0).max(10000).optional(),
  commissionMonths: z.number().int().min(1).max(120).optional(),
  adminNote: z.string().trim().max(2000).optional(),
});
const assignSchema = z.object({ organizationId: z.string().uuid(), affiliateId: z.string().uuid() });
const sentSchema = z.object({ reference: z.string().trim().min(1).max(200) });
const manualSchema = z.object({ affiliateId: z.string().uuid(), currency: z.string().regex(/^[A-Z]{3}$/), amountCents: z.number().int().min(-10_000_000).max(10_000_000).refine((v) => v !== 0), note: z.string().trim().min(3).max(300) });

async function audit(query: Query, actor: string, action: string, detail: unknown) {
  await query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,$2,$3)", [actor, action, JSON.stringify(detail).slice(0, 4000)]);
}

async function consoleList(query: Query) {
  const result = await query(
    `select a.id,a.code,a.status,a.commission_bps,a.commission_months,a.payout_method,a.payout_email,a.application,a.admin_note,
            a.created_at,a.approved_at,u.email
       from affiliates a join users u on u.id=a.user_id order by (a.status='pending') desc, a.created_at desc limit 500`);
  const stats = await referralStats(null, query);
  const sums = await balances(null, query);
  return result.rows.map((a) => ({
    id: a.id, code: a.code, status: a.status, email: a.email, commissionBps: Number(a.commission_bps), commissionMonths: Number(a.commission_months),
    payoutMethod: a.payout_method, payoutEmail: a.payout_email, application: a.application, adminNote: a.admin_note,
    createdAt: a.created_at, approvedAt: a.approved_at,
    stats: stats.get(a.id) ?? { clicks30: 0, signups: 0, customers: 0, activeCustomers: 0 },
    balances: sums.get(a.id) ?? [],
  }));
}

async function consolePayouts(query: Query) {
  const result = await query(
    `select p.id,p.affiliate_id,a.code,u.email,p.currency,p.amount_cents,p.method,p.destination,p.status,p.external_reference,p.created_at,p.sent_at
       from affiliate_payouts p join affiliates a on a.id=p.affiliate_id join users u on u.id=a.user_id
      order by (p.status='draft') desc, p.created_at desc limit 300`);
  return result.rows.map((p) => ({
    id: p.id, affiliateId: p.affiliate_id, code: p.code, email: p.email, currency: p.currency, amountCents: Number(p.amount_cents),
    method: p.method, destination: p.destination, status: p.status, reference: p.external_reference, createdAt: p.created_at, sentAt: p.sent_at,
  }));
}

/** Draft payouts for every partner whose available balance reaches the minimum. */
export async function preparePayouts(actorUserId: string) {
  const { minPayoutCents } = programSettings();
  const client = await db.connect();
  const created: string[] = [];
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(hashtext('wecommander:affiliate-payouts'))");
    const due = await client.query<{ affiliate_id: string; currency: string; total: string; payout_method: string | null; payout_email: string | null }>(
      `select l.affiliate_id,l.currency,sum(l.amount_cents)::bigint as total,a.payout_method,a.payout_email
         from affiliate_ledger l join affiliates a on a.id=l.affiliate_id
        where l.payout_id is null and l.available_at<=now() and a.status='active'
        group by 1,2,4,5 having sum(l.amount_cents) >= greatest($1::bigint,1)`, [minPayoutCents]);
    for (const row of due.rows) {
      if (!row.payout_method || !row.payout_email) continue;
      const payout = await client.query<{ id: string }>(
        `insert into affiliate_payouts(affiliate_id,currency,amount_cents,method,destination,created_by)
         values($1,$2,$3,$4,$5,$6) returning id`,
        [row.affiliate_id, row.currency, row.total, row.payout_method, row.payout_email, actorUserId]);
      await client.query(
        `update affiliate_ledger set payout_id=$1 where affiliate_id=$2 and currency=$3 and payout_id is null and available_at<=now()`,
        [payout.rows[0]!.id, row.affiliate_id, row.currency]);
      created.push(payout.rows[0]!.id);
    }
    await client.query("insert into platform_admin_audit(actor_user_id,action,detail) values($1,'affiliate.payouts_prepared',$2)",
      [actorUserId, JSON.stringify({ count: created.length })]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return created;
}

export function payoutsCsv(payouts: Array<{ code: string; email: string; method: string; destination: string; currency: string; amountCents: number; id: string }>) {
  return csv([
    ["payout_id", "partner_code", "partner_account", "method", "recipient", "currency", "amount", "note"],
    ...payouts.map((p) => [p.id, p.code, p.email, p.method, p.destination, p.currency, money(p.amountCents), "WECOMMANDER partner commission"]),
  ]);
}

/** The partner hears about a decision on the application by e-mail (best effort). */
export function decisionMail(status: string, code: string, origin: string) {
  if (status === "active") return {
    subject: "Your WECOMMANDER partner application is approved",
    text: `Your WECOMMANDER partner account is active.\n\nYour partner link: ${origin}/?via=${code}\n\n` +
      `Commissions, balances and payout details: ${origin}/partner\n`,
  };
  if (status === "rejected") return {
    subject: "Your WECOMMANDER partner application",
    text: `Thank you for applying to the WECOMMANDER partner program. We are not able to approve your application at this time.\n\n` +
      `If you have questions, reply to this e-mail.\n`,
  };
  return null;
}

export function publicProgram() {
  return { ...programSettings(), discountEnabled: affiliateDiscountId() !== null };
}

/** Routes under /api/console/partners (the caller checked the platform administrator and the mutation rate limit). */
export async function consolePartnersRoute(method: string, url: URL, readBody: () => Promise<unknown>, actorUserId: string, query: Query = defaultQuery, origin = ""): Promise<RouteResult | null> {
  const route = url.pathname.slice("/api/console/partners".length) || "/";
  if (method === "GET" && route === "/") {
    return { status: 200, body: { program: publicProgram(), partners: await consoleList(query), payouts: await consolePayouts(query) } };
  }
  const partner = route.match(/^\/([0-9a-f-]{36})$/);
  if (method === "POST" && partner) {
    const parsed = updateSchema.safeParse(await readBody());
    if (!parsed.success) return { status: 400, body: { error: "invalid_partner_update" } };
    const p = parsed.data;
    const before = await query("select a.status,a.code,u.email from affiliates a join users u on u.id=a.user_id where a.id=$1", [partner[1]]);
    const updated = await query(
      `update affiliates set status=coalesce($2,status),commission_bps=coalesce($3,commission_bps),commission_months=coalesce($4,commission_months),
              admin_note=coalesce($5,admin_note),approved_at=case when $2='active' and approved_at is null then now() else approved_at end,updated_at=now()
        where id=$1 returning id`, [partner[1], p.status ?? null, p.commissionBps ?? null, p.commissionMonths ?? null, p.adminNote ?? null]);
    if (!updated.rows.length) return { status: 404, body: { error: "partner_not_found" } };
    await audit(query, actorUserId, "affiliate.update", { id: partner[1], ...p });
    const old = before.rows[0];
    const mail = old && p.status && p.status !== old.status ? decisionMail(p.status, old.code, origin) : null;
    if (mail) {
      try {
        // Loaded on use: mail.ts pulls in the server configuration.
        const { enqueueMail, mailConfigured } = await import("./mail.js");
        if (mailConfigured()) await enqueueMail({ to: old.email, ...mail });
      } catch { /* the decision stands even if the e-mail cannot be queued */ }
    }
    return { status: 200, body: { ok: true } };
  }
  if (method === "POST" && route === "/assign") {
    const parsed = assignSchema.safeParse(await readBody());
    if (!parsed.success) return { status: 400, body: { error: "invalid_partner_assignment" } };
    const result = await query(
      `insert into affiliate_referrals(organization_id,affiliate_id,source)
       select o.id,a.id,'manual' from organizations o, affiliates a where o.id=$1 and a.id=$2
       on conflict (organization_id) do nothing returning organization_id`, [parsed.data.organizationId, parsed.data.affiliateId]);
    if (!result.rows.length) return { status: 409, body: { error: "workspace_already_attributed_or_missing" } };
    await audit(query, actorUserId, "affiliate.assign", parsed.data);
    return { status: 200, body: { ok: true } };
  }
  if (method === "POST" && route === "/ledger") {
    const parsed = manualSchema.safeParse(await readBody());
    if (!parsed.success) return { status: 400, body: { error: "invalid_ledger_entry" } };
    const e = parsed.data;
    await query(
      `insert into affiliate_ledger(affiliate_id,kind,source_id,currency,amount_cents,occurred_at,available_at,note)
       values($1,'manual',$2,$3,$4,now(),now(),$5)`, [e.affiliateId, "manual_" + crypto.randomUUID(), e.currency, e.amountCents, e.note]);
    await audit(query, actorUserId, "affiliate.manual_entry", e);
    return { status: 200, body: { ok: true } };
  }
  if (method === "POST" && route === "/payouts") {
    const created = await preparePayouts(actorUserId);
    return { status: 200, body: { ok: true, created: created.length } };
  }
  if (method === "GET" && route === "/payouts.csv") {
    const drafts = (await consolePayouts(query)).filter((p) => p.status === "draft");
    return { status: 200, csv: { filename: `wecommander-partner-payouts-${new Date().toISOString().slice(0, 10)}.csv`, text: payoutsCsv(drafts) } };
  }
  const payout = route.match(/^\/payouts\/([0-9a-f-]{36})\/(sent|cancel)$/);
  if (method === "POST" && payout) {
    if (payout[2] === "sent") {
      const parsed = sentSchema.safeParse(await readBody());
      if (!parsed.success) return { status: 400, body: { error: "payout_reference_required" } };
      const updated = await query("update affiliate_payouts set status='sent',external_reference=$2,sent_at=now() where id=$1 and status='draft' returning id",
        [payout[1], parsed.data.reference]);
      if (!updated.rows.length) return { status: 409, body: { error: "payout_not_draft" } };
      await audit(query, actorUserId, "affiliate.payout_sent", { id: payout[1], reference: parsed.data.reference });
      return { status: 200, body: { ok: true } };
    }
    const draft = await query("select 1 from affiliate_payouts where id=$1 and status='draft'", [payout[1]]);
    if (!draft.rows.length) return { status: 409, body: { error: "payout_not_draft" } };
    await query("update affiliate_ledger set payout_id=null where payout_id=$1", [payout[1]]);
    await query("delete from affiliate_payouts where id=$1 and status='draft'", [payout[1]]);
    await audit(query, actorUserId, "affiliate.payout_cancelled", { id: payout[1] });
    return { status: 200, body: { ok: true } };
  }
  const statement = route.match(/^\/([0-9a-f-]{36})\/statement\.csv$/);
  if (method === "GET" && statement) {
    const month = url.searchParams.get("month") ?? "";
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return { status: 400, body: { error: "invalid_month" } };
    const found = await query("select code from affiliates where id=$1", [statement[1]]);
    if (!found.rows[0]) return { status: 404, body: { error: "partner_not_found" } };
    return { status: 200, csv: { filename: `wecommander-partner-${found.rows[0].code}-${month}.csv`, text: await statementCsv(statement[1]!, month, query) } };
  }
  return null;
}
