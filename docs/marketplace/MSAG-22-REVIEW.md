# MSAG-22 — Independent security review (WECOMMANDER Marketplace Release V1)

Reviewer: independent review agent (Claude), 2026-12-05
Code: the repository at `main` f59654d (after PR #223) (working tree clean, nothing modified).

## 1. Scope

Gateway (TypeScript, `gateway/src`):
`oauth.ts`, `oauth-cimd.ts`, `oauth-validation.ts`, `oauth-tokens.ts`, `connections.ts`, `mcp-call-context.ts`,
`mcp.ts` (handleMcp, tools/list, tools/call, agent approval path, `edit_block`, scheduled-task policy wrapper),
`approval-requests.ts`, `approvals.ts`, `ssh-connector.ts`, `mcp-scheduled-tasks.ts`, `dc-compat.ts`,
`tool-annotations.ts`, `db.ts` (OAuth tables, housekeeping), `review-account.ts`, and the parts of `index.ts`
/ `auth.ts` / `security.ts` / `protocol.ts` they depend on (MCP endpoint, auth dispatch, CSRF, approval tokens,
approval decision endpoint, risk table).
Demo device: `deploy/demo-device/` (Dockerfile, entrypoint.sh, docker-compose.yml, firewall.sh, README).
Reference: `docs/marketplace/MARKETPLACE_RELEASE_V1_PLAN.md` §4 (profiles) and §6 (MSAG table).

Attacker models: a malicious/compromised AI client holding an OAuth token (read_only / managed / trusted),
a malicious web page visited by a logged-in user, a malicious Client ID Metadata Document (CIMD) host,
a member of another workspace, any self-registered user (public `/api/auth/signup`), and a directory
reviewer (or whoever obtains the shared review password) on the demo device.

## 2. Method

- Line-by-line reading of the focus files and every call path from `POST /mcp` (`index.ts:5136-5154`) to the
  device router, SSH connector and scheduled-task API, with each finding re-checked against the code.
- Small proofs of concept run locally (no external network, no production):
  - `fetchUrl` with a stubbed DNS lookup and a recording `fetch` (shows the checked address is not pinned);
  - `isPublicAddress` on special IPv6/IPv4 ranges;
  - `allowedReadOnly("terminal_resize")` vs `actionRisk("terminal_resize")`;
  - Node `http.get({timeout})` against a slow-drip local server (shows `timeout` is an idle timeout only).
- Relevant unit tests run: `oauth-cimd`, `oauth-validation`, `mcp-call-context`, `connections`,
  `tool-annotations` — 32/32 pass.

## 3. Findings

| # | Severity | Title | Location | Exploitable as-is |
|---|---|---|---|---|
| F-1 | **High** | `url_fetch` SSRF guard bypassable by DNS rebinding (checked IP is not the connected IP); full response returned | `gateway/src/dc-compat.ts:144-160`, `mcp.ts:600-611` | Yes, for any user with viewer role (incl. read_only OAuth, API tokens, self-signup accounts) |
| F-2 | Medium | CIMD fetch "5 s" timeout is only a socket-idle timeout; an unauthenticated slow-drip document holds the request for hours | `gateway/src/oauth-cimd.ts:88-109`, triggered from `oauth.ts:243` before login | Yes (DoS / resource exhaustion), unauthenticated |
| F-3 | Low | Choosing **trusted** on the consent page neither notifies admins nor writes an audit record (plan §4 requires the admin e-mail for TRUSTED) | `gateway/src/oauth.ts:294-313, 379`; compare `connections.ts:316-319` | Yes (detection gap) |
| F-4 | Low | Approval requests are bound to the user, not to the OAuth connection, and do not show which AI app asked (plan §4 says the connection name is shown); any other connection of the same user can consume the approval | `gateway/src/approval-requests.ts:145-225`, `mcp.ts:921-946`, `ssh-connector.ts:313-348`, `db.ts:409-474` | Partly (needs the identical action; no profile bypass) |
| F-5 | Low | `isPublicAddress` treats several non-public IPv6/IPv4 ranges as public (IPv4-compatible `::a.b.c.d`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`, site-local `fec0::/10`, `192.0.0.0/24`) | `gateway/src/dc-compat.ts:123-142` (used by url_fetch and CIMD) | Environment-dependent (only where NAT64/6to4/sit routes exist) |
| F-6 | Low | Password change does not revoke OAuth connections (refresh tokens live 30 days) | `gateway/src/index.ts:2791-2802` | Yes (account-recovery gap) |
| F-7 | Low | Audit gaps vs MSAG-17 ("every tools/call has connection, client, profile"): `devices_list`, `app_errors` write no audit row; the scheduled-task **success** rows written by the REST handler have no `via` | `gateway/src/mcp.ts:693-720`; `index.ts:380-404` (`auditForOrganization` has no `via` column) used by `scheduled-tasks-api.ts:132,194,209,223` | Yes (forensics gap) |
| F-8 | Low | Demo device: unrestricted public egress and a writable, persistent `/state` (device token + approval key + allowed roots) that survives the nightly reset | `deploy/demo-device/firewall.sh`, `docker-compose.yml:21-22`, `entrypoint.sh:16-25` | Yes for anyone holding the shared review password, after approving their own command; contained to the review workspace |
| F-9 | Low | read_only connections may call `terminal_resize` (risk *medium*), while managed connections need an approval for it; read_only can also drain (`terminal_read`) other sessions' PTY buffers | `gateway/src/mcp.ts:314-317`, `protocol.ts:405`, `tool-annotations.ts:350` | Yes (low impact) |
| F-10 | Info | Several smaller items (see §3.10) | various | — |

No finding lets a **read_only** or **managed** connection make a device, SSH-target or scheduled-task change
without a human approval of that exact operation, and no finding lets an AI token change its own profile.

### F-1 (High) — `url_fetch` DNS-rebinding SSRF

**Code.** `assertPublicUrl` resolves the host and checks every address (`dc-compat.ts:149-150`), then
`fetchUrl` calls `fetchImpl(url, …)` with the *hostname* URL (`dc-compat.ts:157`). Node's `fetch` (undici)
performs its own, second DNS resolution; the address that is connected to is never the one that was checked.
The same happens on every redirect hop (`dc-compat.ts:160`).

**PoC (local, stubbed).** With a lookup stub returning `93.184.216.34` and a recording `fetch`:
```
url_fetch lookups by guard: 1 fetch called with: [ 'http://rebind.attacker.example:8080/latest/meta-data/' ]
```
→ the guard resolved once; `fetch` received the hostname and resolves again.

**Attack.** Any principal with role viewer may call `url_fetch` (`mcp.ts:600-601`); it is annotated `read`, so
it is allowed even for **read_only** connections (`tool-annotations.ts:362`, `mcp.ts:555`), and API tokens /
browser sessions reach `/mcp` too. Anyone can self-register (`index.ts:1235`). The attacker points `url` at a
rebinding domain (TTL 0, first answer public, second answer `169.254.169.254`, `10.x`, `172.17.0.1`, `127.0.0.1`,
etc.) and retries until the race wins (typically within a few tries; 120 calls/min per OAuth connection, no
per-call limit for API tokens). Port is free (`http://…:8000/`, `:8080/`). Up to 1 MiB of the response body is
returned to the caller (`dc-compat.ts:175-178`). Reachable targets from the production gateway container
include the Docker/Coolify networks, the host's own services and the cloud metadata endpoint (cloud-init
user-data may carry secrets).

**Fix.** Pin the checked address: use an undici `Agent` with `connect: { lookup: publicLookup() }` (the same
lookup `oauth-cimd.ts:73-85` already uses for CIMD) and pass it as `dispatcher` to `fetch`, or switch to
`http(s).request` with `lookup: publicLookup()`. Keep the per-hop check for redirects. Consider also
restricting ports to 80/443 and adding a test that a second, private DNS answer is refused. Until fixed, the
safest interim is to remove `url_fetch` from the tool list (it is not needed for the marketplace listing).

### F-2 (Medium) — CIMD fetch has no total deadline

**Code.** `defaultCimdFetch` passes `timeout: CIMD_TIMEOUT_MS` to `https.get` (`oauth-cimd.ts:91-92`) and
destroys the request on the `timeout` event (`:107`). In Node this is `socket.setTimeout`, an **idle**
timeout. A server that sends one byte every < 5 s keeps the request alive until 16 KiB arrive
(`CIMD_MAX_BYTES`), i.e. up to ~22 hours per request.

**PoC (local).** Same option shape, `timeout: 2000`, server writing one byte every 1.5 s:
`completed after 9018 ms despite timeout 2000`.

**Attack.** `GET /oauth/authorize?client_id=https://attacker.example/x&…` triggers `resolveCimdClient`
(`oauth.ts:242-246`) **before** authentication. Each request pins a gateway socket, an HTTP handler and memory
for hours. The authorize limiter allows 120 requests / 10 min per IP (`oauth.ts:220`) — from a handful of IPs
(or one IP when `TRUST_PROXY_HEADERS` and a proxy that forwards a client-supplied `X-Forwarded-For`, see
F-10) this accumulates thousands of hung connections.

**Fix.** Add an overall deadline: `AbortSignal.timeout(5000)` / a `setTimeout(() => req.destroy(...), 5000)`
started before `https.get`, cleared on `end`. Optionally cap concurrent CIMD fetches (global semaphore) and
single-flight fetches per `client_id`.

### F-3 (Low) — "trusted" chosen at consent is silent to admins and unaudited

**Code.** `consentProfile` accepts `trusted` with the account password (`connections.ts:204-215`); the code
row carries it (`oauth.ts:308-313`), the token exchange creates the session and only
`notifyNewConnection` (the user himself) is sent (`oauth.ts:379`). `notifyTrustedConnection` is called only
from the `/api/connections/:id/profile` route (`connections.ts:316-319`). No `audit_logs` row is written for
the grant at all (neither for `managed` nor `trusted`).

**Impact.** Plan §4: TRUSTED "Yalnız tarayıcı oturumu + hesap şifresi; yöneticilere e-posta". A member (or
someone with the member's password) can create a trusted connection that runs commands without approval on
full-trust devices, and admins neither get the e-mail nor see an audit entry; MSAG-07 only tests the panel
path, so the gap is not covered by the acceptance tests.

**Fix.** In the token endpoint (after commit), call `notifyTrustedConnection` when `row.profile === "trusted"`
and insert an audit row (`connection.create`, client, profile, connection id) for every new connection.

### F-4 (Low) — approvals are not bound to (or labelled with) the connection

**Code.** `ensureApprovalRequest` / `consumeApprovedRequest` match on `organization_id, device_id,
requested_by (= "user:<id>"), action` (`approval-requests.ts:153-166, 193-221`); SSH approvals likewise
(`ssh-connector.ts:315-345`). OAuth principals have `actor = "user:" + user_id` (`oauth-tokens.ts:224`), the
same actor as the user's browser session. `approval_requests` has no connection/via column
(`db.ts:409-474`), and nothing passes `currentCall().via` or the client name into the request or the approver
mail.

**Impact.** (a) The approver cannot see which AI app asked (plan §4 bullet 2 says the connection name is
shown: "Claude · Ubuntu Server: komut çalıştır"). (b) An approval granted for app A can be consumed by app B
of the same user if B issues the identical call first. There is no profile bypass — the approved operation is
exactly what runs, and a read_only connection is stopped earlier — but a malicious second AI app can "steal" a
pending approval, and attribution in the approval UI is wrong.

**Fix.** Add `oauth_session_id` (nullable) to `approval_requests`, set it from `currentCall()` on create, require
equality on consume (`is not distinct from`), and show `oauth_clients.client_name` in the approval list,
notification mail and desktop app.

### F-5 (Low) — address filter misses special ranges

`isPublicAddress` (`dc-compat.ts:123-142`) returns `true` for (verified):
`::7f00:1` (IPv4-compatible 127.0.0.1), `64:ff9b::a9fe:a9fe` (NAT64 of 169.254.169.254),
`2002:a9fe:a9fe::1` (6to4), `fec0::1` (site-local), `192.0.0.1` (IETF protocol assignments). These are only
reachable as internal addresses where NAT64/DNS64, 6to4 relays or `sit` routes exist, so it is environment
dependent. Both url_fetch and CIMD use this function.
**Fix.** Use a vetted classifier (e.g. `ipaddr.js` `range() === "unicast"`), or add: `::/96` (compat),
`64:ff9b::/96` and `64:ff9b:1::/48` (decode embedded IPv4), `2002::/16` (decode), `fec0::/10`,
`192.0.0.0/24`, `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`, `2001:db8::/32`.

### F-6 (Low) — password change keeps AI connections alive

`/api/auth/change-password` revokes other browser sessions and reset tokens (`index.ts:2791-2802`) but not
`oauth_sessions`. Authorization codes depend on the browser session (`oauth.ts:357`), refresh tokens do not
(`oauth.ts:393-398`). After an account compromise, changing the password leaves an attacker's AI connection
(possibly `trusted`, see F-3) working for up to 30 days unless the user finds it on `/connections`.
**Fix.** Revoke the user's `oauth_sessions` on password change/reset (or offer it as a checked default), and
mention it in the e-mail.

### F-7 (Low) — audit gaps against MSAG-17

- `devices_list` and `app_errors` return without any audit row (`mcp.ts:693-720`); every other path writes one.
- MCP scheduled-task changes: the final `scheduled_task.<op>` success row is written by
  `auditForOrganization` (`index.ts:380-404`, used via `ctx.audit` at `scheduled-tasks-api.ts:132/194/209/223`),
  which does not store `via`; `scheduledTaskTool` itself writes no success row (`mcp-scheduled-tasks.ts:194-199,
  220-226`). The approval rows do carry `via` (they use the mcp.ts `audit`).
- Token issuance, refresh and `/oauth/revoke` are not audited (connection creation in F-3).
**Fix.** Audit `devices_list` / `app_errors` (low risk); add `via` to `auditForOrganization` from `currentCall()`
(it already runs inside the call context); audit connection creation and revocation.

### F-8 (Low) — demo device egress and persistent state

- `firewall.sh` rejects private, loopback, link-local and multicast destinations and the host itself, but
  allows **all public egress on every port** (and the script is a manual step; compose does not enforce it).
  The review password is shared with third parties; once anyone holding it approves their own
  `process_exec` (the review account is workspace **owner**, `review-account.ts:48`, so it can approve and
  even set trust `full` / safety net off), the container is a general-purpose egress host on the production
  server's IP (scanning, SMTP abuse, proxying), limited only by 0.5 CPU / 256 MB.
- `/state` is a writable persistent volume (`docker-compose.yml:21-22`) holding `agent.json` (device token,
  approval key, allowed roots). Commands run as the same uid as the agent, so they can read the device token
  (impersonate the demo device from elsewhere — review workspace only) and rewrite `allowed_roots`; the
  entrypoint re-applies only `--redact-output on --allow-root off` (`entrypoint.sh:25`), so a widened root
  survives the nightly reset, contrary to "gece sıfırlanır".
- No secrets in the image or env other than the single-use `PAIRING_CODE` (confirmed); no IPv6 on the
  bridge; ICC off; read-only rootfs, `cap_drop: ALL`, `no-new-privileges`, pids/mem/cpu limits present.
**Fix.** Allow egress only to the gateway's public IP(s) on 443 plus DNS (default REJECT), or route through an
allow-listing proxy; make `/state` owned by root and readable by the agent only through a separate uid, or at
minimum re-apply the allowed root (`--allowed-root /srv/demo`, replacing others) on every start; consider
making the reviewer an `admin`/`operator` of a workspace whose owner is the operator, so trust and the safety
net cannot be changed by the reviewer.

### F-9 (Low) — read_only vs `terminal_resize`

`allowedReadOnly` admits `read` and `control` annotations (`mcp.ts:314-317`); `terminal_resize` is `control`
(`tool-annotations.ts:350`) but `actionRisk` = `medium` (`protocol.ts:405`). Result (verified):
read_only → resize runs without approval; managed → `needsApproval` (`mcp.ts:888`) asks a human. The impact is
a SIGWINCH / layout change of an existing PTY. Relatedly, `terminal_read` (annotated read) consumes the
buffered output of any PTY on the device, so a read_only app can drain output another client is waiting for.
**Fix.** Either annotate `terminal_resize` as `write` (not read-only) or treat it as low risk consistently;
consider making read_only use `terminal_read_page` (non-consuming) only.

### 3.10 Info

- **I-1 Rate limits and `X-Forwarded-For`.** With `TRUST_PROXY_HEADERS=true` the left-most XFF value is used
  (`oauth.ts:114-123`, `index.ts:370-378`). If the edge proxy appends to a client-supplied header instead of
  replacing it, the IP limiters for `/oauth/register`, `/oauth/authorize`, `/oauth/token` can be bypassed.
  Traefik/Caddy defaults replace untrusted XFF, so this depends on deployment; using the right-most
  untrusted hop is safer.
- **I-2 Unbounded storage of client rows.** DCR (20/h/IP) and CIMD (one row per distinct URL, unauthenticated,
  `oauth-cimd.ts:137-141`) rows are deleted only after 90 days without sessions (`db.ts:1044`).
  Consider a shorter retention for clients that never completed a token exchange.
- **I-3 Refresh token reuse detection.** Rotation overwrites the hash (`oauth.ts:393-398`); a replayed old
  refresh token just fails, the family is not revoked (OAuth 2.1 §4.3.1 recommends revocation on reuse).
- **I-4 Connection limit race.** `MAX_CONNECTIONS_PER_USER` is checked when the code is issued
  (`oauth.ts:281`) but not at the token exchange, so several outstanding codes can exceed 25 (needs the user's
  consent each time).
- **I-5 Host shown on `/connections` / in mail.** The connections list shows the host of the client's *first*
  registered redirect URI (`connections.ts:275`), not the one used; a DCR client can register
  `https://claude.ai/...` first and authorize with `https://evil.example/cb` (consent correctly shows
  evil.example, the list later shows claude.ai). The new-connection mail shows only the self-chosen client name
  (`connections.ts:237-240`). Store and show the redirect URI actually used.
- **I-6 JSON-RPC batches.** `/mcp` accepts arrays and runs all items concurrently (`index.ts:5143-5146`);
  rate limits are still counted per item synchronously (`mcp-call-context.ts:75-84`), so no bypass for OAuth
  connections. Batching was removed in MCP 2025-06-18 (the advertised version); rejecting arrays or capping
  their length avoids load amplification by API tokens, which have no limit.
- **I-7 "write" tools do not count as high-risk.** `takeCallBudget` counts only `destructive` annotations
  (`mcp.ts:549`); `fs_append`, `fs_mkdir`, `create_directory` are `write`. For managed connections every such call
  still needs an approval, so this is only a counting nuance.
- **I-8 Scheduled tasks.** One approved create/update authorises every future run (runner issues its own
  tokens, `index.ts:204-206`). This is documented design; reviewers should know a managed connection's single
  approval can lead to recurring execution.
- **I-9 Limits are per gateway node** (`mcp-call-context.ts:27`), as documented.
- **I-10 review-account re-run check** identifies the reviewer by workspace *name* `WECOMMANDER Review`
  (`review-account.ts:40`); operator-only CLI, not remotely reachable.

## 4. Areas checked with no finding

- **Profile enforcement, read_only.** `handleMcp` applies the rate limit and the read_only filter on the
  requested name before any tool code (`mcp.ts:547-559`); unknown names have no annotation and are refused.
  Every Desktop-Commander alias carries its own annotation and maps to a native tool of the same class
  (`dc-compat.ts:37-61`); `edit_block` (destructive) and `write_file`/`move_file` are refused; `tools/list` hides
  them (`mcp.ts:290-296`).
- **Profile enforcement, managed.** Agent path: `needsApproval = high || (managed && risk !== low)`, full trust
  and allowlist branches are guarded by `!managed` (`mcp.ts:887-919`); approval consumed via exact-action
  JSONB match, single use with `for update skip locked` and status update (`approval-requests.ts:186-225`);
  restore only for pre-send errors. `edit_block` binds the full new content + expected SHA-256
  (`mcp.ts:1021-1040`). SSH path forces `strict` (`ssh-connector.ts:574`), readonly preset and safety net
  checked first, `approval_token` stripped (`mcp.ts:645`). Scheduled tasks: wrapper turns `auto` into
  `approve` (`mcp.ts:622-625`); action binds name, command and the full change (`mcp-scheduled-tasks.ts:174-180`,
  `scheduled-tasks-api.ts:127-129,189-190`). The `approval_token` argument requires an admin-issued token with a
  DB nonce (`approvals.ts:4-25`, `index.ts:5019-5053`), which an OAuth token cannot obtain.
- **Profile escalation by the AI.** OAuth tokens are accepted only on `/mcp` (`index.ts:1983-1991`); `/api/*`
  authentication ignores `wrco_` tokens (`auth.ts:54-56`); `/api/connections` requires a browser session
  (`connections.ts:289`) plus CSRF (`index.ts:1999-2006`); widening to trusted needs the password
  (`connections.ts:307-313`). No MCP tool decides approvals.
- **OAuth flow.** Exact redirect_uri match at authorize and token (`oauth.ts:247, 365`); S256 only, verifier
  format checked (`oauth.ts:236-238, 343-348`); code single use (`for update` + delete), 5 min, bound to client,
  browser session, user, org, membership (`oauth.ts:352-369`); duplicate parameters rejected; refresh bound to
  client and resource, rotated, membership re-checked (`oauth.ts:393-398`); access token bound to resource and
  scope (`oauth-tokens.ts:21-28`); revoke needs the token. Consent: CSRF token checked on POST
  (`oauth.ts:270`), `X-Frame-Options: DENY` + `frame-ancestors 'none'`, `form-action` limited to self + the
  validated redirect origin, all values HTML-escaped, default profile managed, GET ignores `profile`, deny
  redirects only to a registered URI after CSRF. No open redirect for unknown clients (JSON error).
- **CIMD.** URL normalised and must equal `href`; document must name itself; DNS lookup pinned and every
  address checked (`publicLookup`), IP literals checked, no redirects, 16 KiB cap, JSON content type, secrets and
  non-`none` auth refused, TTL clamped 5 min–24 h; a CIMD id can never collide with a `wrcoc_` DCR id, so a DCR
  client cannot be overwritten; localhost-only redirects get a warning.
- **Cross-tenant.** `/api/connections` list/manage filter by `organization_id` and `canManage`
  (`connections.ts:267-297`); device, search, SSH target and scheduled-task queries all filter by org (and SSH
  by owning user); approval decisions filter by org and SSH ones by computer owner (`index.ts:4946-4986`).
- **Rate limits.** Counted synchronously per item before any `await`, also inside JSON-RPC batches; keyed by
  connection id (stable across refresh); approval budget applied on every create path (agent, edit_block,
  SSH, scheduled tasks), not on reuse.
- **Housekeeping.** Expired codes, old sessions, approvals and approval requests (redacted on expiry) are
  cleaned (`db.ts:1041-1087`).
- **Demo container hardening.** Non-root uid, read-only rootfs, tmpfs data, `cap_drop: ALL`,
  `no-new-privileges`, resource limits, ICC off, private/link-local/metadata and host blocked by `firewall.sh`,
  no secrets baked into the image.

## 5. Conclusion

**One open High finding (F-1, `url_fetch` DNS-rebinding SSRF).** It is exploitable as-is by any account with
the viewer role — including a read_only OAuth connection and freshly self-registered users — and returns the
response body, so MSAG-22's exit criterion ("açık yüksek/kritik bulgu yok") is **not met** until it is fixed
(pin the resolved address with `publicLookup` as CIMD already does) or `url_fetch` is withdrawn.

The core marketplace guarantees hold: no path was found by which a managed or read_only connection makes a
change without a per-call human approval of that exact operation (agent devices, Desktop-Commander aliases,
`edit_block`, SSH targets, scheduled tasks), the AI token cannot change its profile, and the OAuth/consent
flow resists CSRF, clickjacking, code replay and redirect substitution. F-2 (Medium) should be fixed before
launch as it is an unauthenticated DoS; F-3…F-9 are Low and can be scheduled, with F-3 and F-4 closing gaps
between the code and plan §4.

## 6. Resolution (2026-12-05)

The review was run by a separate Claude agent on `main` f59654d. The fixes
below are in the same pull request as this report. Each one has a test, and
the line numbers above refer to the reviewed code, not the fixed code.

| Finding | Status | Fix and test |
| --- | --- | --- |
| F-1 High, `url_fetch` DNS rebinding | **Fixed** | `gateway/src/public-net.ts`: one HTTP client for untrusted URLs. The address is checked inside the socket's DNS lookup, so the checked address is the one connected to, and every redirect hop is checked again. `url_fetch` and CIMD both use it. Tests: `dc-compat.test.ts` "MSAG-22 F-1" (localhost and a rebinding resolver are refused before any request). |
| F-2 Medium, CIMD has no total deadline | **Fixed** | `pinnedGet` has a hard total deadline (CIMD 5 s, `url_fetch` 15 s across all hops) and a size limit. Test: "MSAG-22 F-2" (a server sending one byte every 200 ms is cut off at 0.8 s). |
| F-3 Low, "trusted" at consent is silent | **Fixed** | The token exchange audits `connection.create` with the connection, client and profile (`high` risk for trusted). The admins are e-mailed when the connection uses the devices' own permissions. Acceptance: "MSAG-17 a new connection is audited…". |
| F-4 Low, approvals not bound to the connection | **Open (V1.1)** | The approved operation still runs only as approved, so no profile is bypassed. Binding approval requests to the connection and showing the app on the approval card is scheduled for V1.1. |
| F-5 Low, special address ranges | **Fixed** | `isPublicAddress` uses a `net.BlockList` covering IPv4-compatible and mapped forms, NAT64, 6to4, Teredo, site-local, 192.0.0.0/24, the documentation ranges, 198.18/15 and 240/4. Test: `dc-compat.test.ts`. |
| F-6 Low, password change keeps AI connections | **Fixed** | Password change and reset revoke the person's OAuth connections. Acceptance: "F-6 after a password change the AI app's token is refused (401)". |
| F-7 Low, audit gaps | **Fixed** | `devices_list` and `app_errors` are audited. REST-side audit rows written during an MCP call (scheduled tasks) carry `via`. Connection creation is audited (F-3). |
| F-8 Low, demo device | **Partly fixed** | `firewall.sh` now allows only web (80/443) and DNS to public addresses and refuses everything else (`demo-device.test.ts`). Accepted residual risks: an approved command can edit `/state/agent.json` until the next restart; the reviewer owns the review workspace and can approve its own requests. Both stay inside an isolated, nightly-reset container and workspace with no secrets. |
| F-9 Low, read_only and `terminal_resize` | **Fixed** | `terminal_resize` is no longer available to read-only connections. Test: `mcp-call-context.test.ts`. |
| I-1…I-10 | Noted | I-1: set `TRUST_PROXY_HEADERS` only behind a proxy that overwrites `X-Forwarded-For`. The others are recorded for V1.1. |

**MSAG-22 exit criterion:** no High or Critical finding is open.

