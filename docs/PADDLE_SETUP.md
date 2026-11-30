# WECOMMANDER — Paddle Billing activation and release checklist

The shadcn/React web app is bundled into the existing gateway container. Its billing
pages do **not** activate subscriptions based on browser state. Only an HMAC-verified
Paddle webhook can provision or update entitlements.

## Production preconditions

1. Deploy the application and confirm the public HTTPS origin has a valid certificate.
   Configure `PUBLIC_BASE_URL=https://wecommander.app` if that is the
   intended production origin.
2. Decide whether this installation is the **Cloud SaaS** or the unlimited
   **self-hosted** edition. Self-hosted mode deliberately disables paid checkout.
   Set `DEPLOYMENT_MODE=saas` only once SaaS plans, signup and operational
   customer support are ready. Changing this flag changes entitlement logic.
3. Set real Paddle values in **Coolify environment variables**, never in the
   repository, frontend source or public configuration:
   - `PADDLE_ENVIRONMENT=sandbox` until sandbox end-to-end tests pass; `live`
     only after merchant approval, legal/billing review and a live checkout test.
   - `PADDLE_CLIENT_TOKEN=test_...` (sandbox) or `live_...` (production).
   - `PADDLE_API_KEY=...` (server-side secret).
   - `PADDLE_WEBHOOK_SECRET=pdl_ntfset_...` (notification endpoint secret).
   - For real payments, keep `PADDLE_LIVE_RELEASE_VERIFIED=false` until
     the merchant account and checkout domain are approved, a genuine
     sandbox checkout and end-to-end webhooks pass, complete legal notices
     are published, and a live checkout acceptance has been verified.
     Only then set this flag to `true` on the server; setting Paddle API
     keys alone will **not** enable live payment collection.
4. Create a Paddle notification destination at
   `https://wecommander.app/webhooks/paddle`. Subscribe to
   `subscription.created`, `subscription.activated`, `subscription.updated`,
   `subscription.trialing`, `subscription.past_due`, `subscription.paused`,
   `subscription.resumed` and `subscription.canceled`. Set the destination
   signing secret in the server environment.
5. Plans come from the built-in catalog (`gateway/src/paddle.ts`, `planCatalog`)
   and are created at startup in SaaS mode:
   - `free`: 1 device, 1 member, 2 API tokens, no payment. Every workspace
     without an active paid subscription uses it (new sign-ups, canceled,
     paused or past-due subscriptions).
   - `pro`: 5 devices, 1 member, 5 API tokens. Price: `PADDLE_PRICE_PRO`
     (`pri_...`), label `PADDLE_PRICE_PRO_LABEL` (default "9 USD / ay").
   - `team`: 25 devices, 5 members, 25 API tokens. Price:
     `PADDLE_PRICE_TEAM`, label `PADDLE_PRICE_TEAM_LABEL` (default "29 USD / ay").
   The label must match the Paddle price. Limits can be changed later in the
   console (`/console`, plan limits); the price ID and label always follow the
   environment at the next start. A plan without a valid price ID stays
   visible but cannot be bought.
   The free plan also has a monthly MCP tool-call quota, edited in the console
   with the other plan limits (empty = unlimited; `BILLING_FREE_TOOL_CALLS`,
   default 5000, is only the first value). When it is used up,
   `tools/call` returns `monthly_tool_call_limit` with the upgrade URL and
   nothing reaches a device; it resets on the 1st of the month. Paid plans
   have no call limit.
   Workspaces owned by a platform administrator (console access) are never
   limited by a plan, so switching to SaaS does not lock the operator out.
6. Configure `PUBLIC_SIGNUP_ENABLED=true` and a working SMTP/mail outbox if
   public SaaS registration should be offered.
7. Review and publish complete merchant-specific terms, privacy notice,
   refund/cancellation policy, pricing and tax disclosures before accepting
   live payments. The current short informational pages are **not** final
   legal agreements.

## Partner (affiliate) program

Plan and rules: [`plans/AFFILIATE_PROGRAM_PLAN.md`](../plans/AFFILIATE_PROGRAM_PLAN.md).
Code: `gateway/src/affiliates.ts`. Paddle does **not** pay partners; it is only
the source of the amounts. Payouts are sent by an administrator (PayPal,
Payoneer or Wise) and recorded in the console (Growth → Partners).

1. In the Paddle notification destination, also subscribe to
   `transaction.completed`, `adjustment.created` and `adjustment.updated`.
   Without them no commission or refund deduction is recorded.
2. Optional customer discount for referred workspaces (for example 20 % off
   the first payment): create a percentage discount in Paddle (no checkout
   code needed, "recur" off so it applies to the first payment only) and set
   `PADDLE_AFFILIATE_DISCOUNT_ID=dsc_...`. It is added automatically to the
   first checkout of a workspace that came from an active partner. Until it is
   set, the program pages do not promise a discount.
3. Program defaults (optional, shown in the console):
   `AFFILIATE_COMMISSION_BPS` (3000 = 30 %), `AFFILIATE_COMMISSION_MONTHS` (12),
   `AFFILIATE_HOLD_DAYS` (45), `AFFILIATE_MIN_PAYOUT_CENTS` (5000),
   `AFFILIATE_COOKIE_DAYS` (60), `AFFILIATE_CUSTOMER_DISCOUNT_PERCENT` (20,
   the number shown on the pages; the real amount is the Paddle discount).
   A partner's own rate and months are edited in the console.
4. Commission base: Paddle's seller earnings for the transaction (after tax
   and Paddle's fee), in the payout currency (`details.payout_totals.earnings`).
   Approved refunds, credits and chargebacks add a negative entry; their
   reversals a positive one. A negative balance carries over to the next payout.
5. Attribution: a partner link (`/?via=code`) sets the first-party, httpOnly
   cookie `wc_via` (only the partner code, first touch wins). Mention it in
   the privacy policy (Legal CMS). The sign-up form also accepts a typed code.
   Self-referrals (same address, or the same non-webmail domain) are ignored.

## Verification

- `GET /api/public/plans` displays safe public plan data and whether
  checkout is available. This endpoint **never** exposes the API key or
  webhook secret.
- Register, verify your email, log in, select an active plan, and open the
  Paddle sandbox overlay. Verify the total, tax and subscription interval.
- Complete a Paddle test payment. The new subscription is paired using
  Paddle's `subscription.created.data.transaction_id` with a server-recorded
  checkout intent. No client-selected organization ID is trusted.
- Confirm `/billing?pending=1` transitions only after the verified
  `subscription.created` / `subscription.updated` notification.
- Test subscription pause, cancellation, duplicate delivery, delayed/out-of-order
  events, price changes made in the customer portal, and the hosted portal link.
- Check the GitHub integration tests and Chrome screenshots before merging,
  and perform a manual production-domain acceptance test after deployment.

## Security

Paddle API keys and webhook secrets are never sent to the browser. Webhooks
validate their `Paddle-Signature` over the exact raw request bytes, verify the
timestamp, deduplicate events, reject unknown plan price IDs, and only provision
entitlements tied to a server-created checkout transaction or an already verified
subscription. A paused, canceled or past-due subscription is **not entitled**.
Payment UI cannot grant entitlements by itself.

## Existing user workflows

`/dashboard`, `/devices`, `/terminal`, `/files`, `/tasks`, `/mcp`,
`/usage`, `/account`, `/pricing`, `/checkout`, and `/billing` use the
new React/shadcn-inspired Fluent shell. The legacy `/app` advanced console
remains available for operations not yet migrated, especially complex terminal
sessions and high-risk file changes. It is **not** removed in this release.
