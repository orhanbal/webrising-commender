# Security

## Default-deny boundaries

- The native agent never opens a listening port.
- Filesystem operations are restricted to configured roots.
- Device credentials are random and stored server-side as hashes.
- Pairing codes are single-use and expire.
- High-risk operations require a signed approval token.
- Request and response bodies are size-capped.
- Audit text passes through secret redaction before storage.

## Local file policy

For existing paths, the agent canonicalizes the path before checking it against allowed roots. For new paths it canonicalizes the closest existing parent and then reconstructs the final path. Symlink traversal outside a root is rejected.

## Approval claims

A valid claim binds:
- device id
- action family
- the exact operation payload and parameters
- expiry
- nonce

The gateway derives a unique per-device approval verification key from `APPROVAL_SIGNING_SECRET` and the device id. Only the derived device key is provisioned during enrollment; the master signing secret never leaves the gateway.

For HIGH-risk actions, the gateway validates and atomically consumes the one-time approval before dispatch. The native agent independently verifies the HMAC signature, device id, action, exact parameters and expiry before executing the operation. Changing a command, path, PID, PTY session id, terminal input bytes or any other approved parameter invalidates the approval. Typing into a live terminal (`terminal_input`) is HIGH risk like `process_exec`: an AI client cannot run commands through an approved terminal without approving each input, unless the owner turned on autonomous mode for that device. A compromised relay path therefore cannot turn an arbitrary string into local approval.

## Command allowlist (routine commands without per-call approval)

Owners and admins can allowlist routine shell commands per device (console →
Devices → Approvals → "Onaysız çalışabilen komutlar"). Rules, all fail-closed:

- Only `process_exec` is ever allowlisted. Tasks, terminals, deletes and kills
  always need approval.
- A command containing a semicolon, `&`, `|`, `$`, a backtick, `<`, `>`,
  parentheses, braces, brackets, a backslash, `*`, `?`, `!`, `#`, `~`, quotes,
  tabs or newlines is never allowlisted, even if a pattern matches. This means
  `df -h; rm -rf /` and `docker ps $(evil)` cannot use `df -h` or `docker ps`.
- A pattern matches when its tokens are an exact prefix of the command's
  tokens: `systemctl status` matches `systemctl status nginx`, but not
  `systemctl stop nginx` or `systemctl statusx`.
- Patterns cannot start with shells, `sudo`/`su`/`env`/`xargs`, interpreters,
  network or remote-copy tools, database clients, or destructive/ownership
  tools. Multi-purpose tools (`docker`, `systemctl`, `git`, `apt`, …) need a
  subcommand. Stored patterns are re-validated on every match.
- Only an admin **browser session** with CSRF can add or remove entries. API
  tokens and MCP/OAuth clients get `403 browser_session_required`, so an AI
  client cannot widen its own permissions.
- Every allowlisted run is audited with outcome `allowlisted` and the pattern
  id. The gateway issues the one-use device approval itself. Device-local
  capabilities (`--no-commands`) still apply.

When a new approval request is created, admins and owners receive one e-mail
with a link to Devices → Approvals. Approving still requires their browser
session, so the e-mail itself grants nothing.

## Scheduled tasks

An owner or admin creating a scheduled task (docs/SCHEDULED_TASKS.md) is the
approval for its runs: after a confirmation step that shows the exact command
and target, the gateway issues the one-use device approval for exactly that
command at each due time, without a per-run approval request. Changing the
command is a new approval (owner/admin, audited with the old and new command).
Viewers and operators can only read tasks. Runs are audited as actor
`scheduled-task:<taskId>`; device-local capabilities (restricted mode, no
commands) still refuse them on the agent. SSH targets are run only by the
owner's desktop app, which holds the credentials; the server never sees them.

## Logging

Never intentionally log:
- Authorization headers
- device tokens
- pairing codes
- approval signing secret
- database passwords
- raw environment files

The redactor masks common bearer/API-key/password/token patterns in audit summaries.

## Service installation

Install scripts are explicit. The agent does not silently install persistence or hide itself. Removal scripts are provided.


## Browser authentication

The web console supports first-class browser sessions in addition to control/API tokens.

- Passwords are stored only as salted scrypt verifiers.
- Browser session tokens are random and only their SHA-256 verifier is persisted.
- The session cookie is HttpOnly, SameSite=Strict, and Secure when `PUBLIC_BASE_URL` is HTTPS.
- Mutating cookie-authenticated requests require a per-session CSRF token.
- Login attempts are rate-limited.
- Browser users receive organization-scoped RBAC from `organization_members`.
- Password changes revoke the user's other browser sessions.
- The global `CONTROL_API_KEY` remains a deployment/bootstrap credential and should not be used as a normal SaaS user login.


## Invitations and membership safety

Workspace invitation URLs are bearer secrets. The raw invitation token is never persisted; only its SHA-256 verifier is stored.

- Invitation preview and acceptance endpoints are independently rate-limited.
- Invitation links place the bearer token in the URL fragment (`#invite=...`), which browsers do not send in HTTP request URLs; preview sends the token in a POST body to avoid proxy/access-log leakage.
- Invitations are single-use, expiring, and revocable.
- Existing accounts must prove knowledge of their current password before an invitation can create a new membership.
- New accounts are created only while consuming a valid invitation.
- Membership role updates and removals serialize the workspace membership rows before enforcing the last-owner invariant.
- Admins cannot grant or manage a role above their own role.
- Removing a member revokes that member's browser sessions scoped to the workspace.
- Open unauthenticated self-registration is intentionally not enabled before email-verification and billing-abuse controls exist.


## Billing and entitlement boundary

Billing state cannot be modified by tenant-scoped admins. Plan catalog changes, manual subscription assignments and normalized billing events require the global control credential. Manual assignments are deliberately provider-neutral: provider/customer/subscription identifiers can enter durable state only after a provider-specific adapter has verified and normalized an event.

SaaS quota enforcement is server-side and transaction-bound:

- device limits are enforced again when an enrollment actually consumes a device slot;
- pending invitations reserve member capacity;
- direct member creation and invitation acceptance serialize on the organization row;
- tenant API-token creation serializes on the same organization row;
- subscription/event state changes take that organization lock as well.

This prevents concurrent allocation requests from oversubscribing the last available slot.

A non-entitled or `past_due`/canceled organization keeps its existing resources but cannot allocate new billable resources. This avoids destructive billing side effects while still enforcing the commercial boundary.

Normalized billing events are stored without raw webhook bodies or payment credentials. Event idempotency is keyed by `provider + event_id`. A replay with the same normalized payload is a no-op; reusing the same event id with different normalized data is rejected as `billing_event_conflict`.

Every normalized provider event must also carry a verified provider occurrence timestamp. Once a provider event has advanced an organization's subscription state, older events from that provider are retained in the event ledger but ignored for state mutation. A different event with the exact same occurrence time is treated as `billing_event_order_conflict` rather than guessed into an order; the adapter must reconcile against the provider's authoritative subscription snapshot. Events from a different provider are ignored while the subscription is bound to the current provider. This prevents delayed webhooks from rolling subscription state backward or a retired provider from overwriting the active provider.

The internal normalized-event API is not a substitute for provider webhook verification. Any Paddle, Stripe or other adapter must verify the provider's signature and map trusted provider identifiers to an organization before calling the internal billing event layer.


## Email verification, reset and outbox security

Public signup is available only when `DEPLOYMENT_MODE=saas`, `PUBLIC_SIGNUP_ENABLED=true`, and local SMTP/outbox encryption are configured.

- A public signup remains in `pending_signups`; it does not create a user or organization before verification.
- Verification requires both the one-time email token and the signup password. A mailbox link alone cannot activate an attacker-chosen password.
- Verification/reset bearer tokens are stored only as SHA-256 verifiers and are carried in URL fragments, not page-request query strings.
- Public signup, verification, reset request and reset confirmation each have independent IP/account/token rate limits.
- Password reset responses do not reveal whether an account exists.
- Reset completion revokes all active browser sessions and consumes every outstanding reset token for the user.
- Existing bootstrap/admin/invitation-created accounts are marked verified by their trusted provisioning path; legacy users are marked verified during migration to avoid lockout.
- Mail recipient, subject and body are encrypted together with AES-256-GCM before persistence. The outbox stores only a recipient hash plus ciphertext/nonce/tag.
- The outbox key is a dedicated secret and is never stored in PostgreSQL.
- SMTP STARTTLS/TLS certificate validation defaults to enabled. Disabling `SMTP_TLS_REJECT_UNAUTHORIZED` weakens transport authentication and is not recommended for production.
- Delivery retries are bounded. Exhausted messages enter a dead-letter state instead of retrying forever.
- Operational outbox APIs expose delivery metadata/errors only, never decrypted payloads or recipient addresses.


## Regional relay security boundary

Regional relay mode is optional and first-party. Relay nodes are trusted members of the Commender control plane; they are not third-party services.

- Every node has a distinct `CLUSTER_NODE_ID`.
- Inter-node request payloads are authenticated with HMAC-SHA256 over HTTP method, path, timestamp, nonce and exact body hash.
- Relay requests outside a short clock window are rejected.
- A valid nonce is accepted only once per relay process, preventing captured-request replay inside the acceptance window.
- A relay executes an internal device request only when that device is currently recorded as connected to that exact relay and its local socket is ready.
- Agent WebSocket upgrade requires the normal device token and, in clustered mode, the device must be assigned to the current healthy/non-draining relay.
- Regional route refresh is device-token authenticated and separately rate-limited.
- Outside loopback, public relay URLs must use `wss://` and private inter-node URLs must use `https://` unless an operator explicitly sets `RELAY_ALLOW_INSECURE_TRANSPORT=true`.
- HMAC authenticates/integrity-protects the internal payload but is not a confidentiality layer; production inter-node traffic must use TLS.
- `RELAY_CLUSTER_SECRET` is a dedicated cluster secret. Do not reuse `CONTROL_API_KEY`, device tokens or approval-signing secrets.
- PostgreSQL must remain private to trusted control-plane/relay nodes and must never be exposed publicly. Network ACL/firewall policy should restrict database access to those nodes only.
- Relay `drain` preserves existing connections; `enabled=false` removes the node from routing immediately.

A compromise of a trusted relay node is treated as control-plane infrastructure compromise. Rotate the cluster secret, disable the node, rotate infrastructure credentials and review audit/device presence records.


## Native TLS termination

Commender can terminate HTTPS/WSS directly without nginx, Caddy or another runtime proxy.

- Configure `TLS_CERT_FILE` and `TLS_KEY_FILE` together. Partial configuration fails startup.
- The private key is read from the filesystem and is never persisted to PostgreSQL.
- Keep the private-key file readable only by the gateway runtime identity and mount it read-only when using containers.
- Native TLS requires an HTTPS `PUBLIC_BASE_URL`; this keeps generated links and Secure-cookie behavior aligned with the actual public transport.
- Minimum protocol version defaults to TLS 1.2. Only TLS 1.2 or TLS 1.3 may be selected.
- Public certificates must chain to a CA trusted by the browsers, AI clients and native agents that connect to the deployment.
- The container-local healthcheck may skip certificate verification only to test the already-local gateway process; this does not disable TLS verification for external clients or agents.
- HSTS is emitted on HTTPS deployments but does not opt unrelated subdomains into HSTS.

If an existing reverse proxy terminates TLS, leave the native TLS file settings empty and keep the proxy-to-gateway link constrained to the trusted local/private network.


## Final production hardening

The v1.0 closure audit adds the following fail-closed boundaries:

- `PUBLIC_BASE_URL` must be a plain `http(s)` origin. Credentials, paths, query strings and fragments are rejected at startup.
- First-party relay RPC never follows HTTP redirects. This prevents a configured relay origin from redirecting an HMAC-authenticated request to an unintended target.
- `RELAY_REQUEST_TIMEOUT_MS` is finite and bounded before it reaches `AbortSignal.timeout`.
- Plaintext SMTP (`SMTP_SECURITY=none`) is accepted only for loopback by default. Non-loopback plaintext transport requires the explicit `SMTP_ALLOW_INSECURE_TRANSPORT=true` override.
- Query-string result limits are converted to bounded integers before being passed to PostgreSQL.
- `TRUST_PROXY_HEADERS` remains opt-in in the generic Compose deployment. The Coolify production stack enables it because the self-hosted Coolify proxy is the trusted ingress and overwrites forwarded client addressing.
- Production relay HTTP calls, SMTP credentials, control credentials and PostgreSQL must remain on trusted/encrypted transport.

## Device-local capabilities

The device owner can switch off whole capability classes on a device. These
switches live only in the Agent's local `agent.json`. The Gateway and AI
clients cannot change them, and they are checked before approval
verification, so even a valid human approval cannot override them.

| Switch | Enroll flag | Refuses |
|---|---|---|
| `capabilities.commands = false` | `--no-commands` | `process_exec`, `process_kill`, `task_start`, `terminal_start`, `terminal_input` |
| `capabilities.fileWrites = false` | `--read-only` | `fs_write`, `fs_append`, `fs_mkdir`, `fs_delete`, `fs_move`, `fs_replace`, `fs_undo`, `xlsx_write_cells` |
| `capabilities.allowRoot = false` (default) | `install-linux.sh --allow-root` sets it | any action the gateway sends with `runAs: "root"` |

- **Change later:** on the device run
  `webrising-commender --config <path> capabilities --commands on|off --file-writes on|off`,
  then restart the service.
- **Ubuntu installer:** `setup-ubuntu.sh` / `wecommander-setup` accept
  `--read-only` and `--no-commands`, and apply them to an existing
  enrollment too.
- **Reporting:** `policy_info` reports `agentMode` (`read_only` when both are
  off), `commandExecution` and `fileWrites`.
- **Defaults:** configs written before this feature keep both enabled.
- **Tests:** `gateway/test/device-capabilities-e2e.mjs`.

### AI permissions: trust, run as root, safety net

Per device, in the web panel (Devices > AI permissions); full description in
[AI_PERMISSIONS.md](AI_PERMISSIONS.md). The agent runs as a normal user by
default. Root needs two keys: the machine owner allows it on the machine
(`install-linux.sh --allow-root`: sudoers drop-in + `capabilities.allowRoot`)
and an admin turns "run as root" on for the device (browser session, current
password, audited, e-mailed). The agent refuses a root action without its own
ceiling and a signed approval of that root action. Full trust skips per-call
approval for every high-risk tool on the device, Docker container actions and
the device's scheduled-task changes included. The safety net (on by default)
refuses a short catastrophic command list on every trust level; switching it
off needs the password.

### Autonomous mode

`POST /api/trust/autonomy` sets **full** trust (no per-call approval) for every
device of the workspace, or the listed `deviceIds`, for `minutes` (5 min – 30
days) or indefinitely (`minutes: null`); `enable: false` stops it for all of
them. Rules: admin **browser session or the admin's Management Center** only
(API tokens, and so AI clients, get 403, so an AI cannot switch its own
approvals off); enabling needs the current
password and e-mails every admin/owner; stopping needs no password. Every
change is audited per device (`device.trust_level`, `autonomy: start|stop`). A
sweep (`TRUST_EXPIRY_INTERVAL_MS`, default 60 s) returns expired devices to
standard, audits `outcome=expired` (actor `system`) and e-mails the admins.
Device-local limits (allowed roots, read-only, no-commands, redaction) still
apply. The dashboard shows a banner on every page while it is on;
`GET /api/trust/autonomy` lists the devices.

### Output redaction (v1.2)

The agent masks secrets in the output of `process_exec`, `process_list`,
`task_status`, `terminal_read` and `terminal_read_page` before the result
leaves the device (`crates/agent/src/redact.rs`). Masked: private key
blocks, `Authorization` header values, credentials in URLs, well-known token
formats (GitHub, GitLab, Slack, AWS access key ids, `sk-` keys, JWTs) and the
values of `NAME=value` / `"name": "value"` pairs whose name mentions a
password, secret, token, API key or credential. The name stays visible; the
value becomes `[REDACTED]`, and the result carries `redactions: <count>`.

- **Not masked:** file reads. Editing tools need the exact content, and the
  person chose the file.
- **Best effort:** it lowers the chance that a secret reaches the AI; it is
  not a guarantee.
- **Default:** on, including for configs written before this feature.
- **Turn off:** `webrising-commender --config <path> capabilities --redact-output off`
  and restart the service; in local mode, `mcp-stdio --no-redact`.
- **Reporting:** `policy_info` reports `outputRedaction`.
- **Tests:** unit tests in `redact.rs`, `gateway/test/local-stdio-e2e.mjs`.

### System logs (v1.2)

`log_query` with `source: "journal"` reads the systemd journal, which lies
outside the allowed roots. It is read-only, bounded (newest 20,000 entries,
1,000 returned, 256 KiB) and redacted, and the account the agent runs as
must be allowed to read the journal (`systemd-journal` group). Owners who do
not want the AI to read system logs turn it off with
`capabilities --system-logs off` (then restart the service); `policy_info`
reports `systemLogs`. File logs (`source: "file"`) always follow the
allowed roots.

### Management Center (tray app)

The tray app on the owner's computer (`tray/`) signs in like a device: it
starts `POST /api/center-link/start`, the person approves
`/connect-center?requestId=…` in a signed-in **browser session** as admin or
owner, and the app, which alone holds the request secret, redeems it once with
`POST /api/center-link/poll` for a `wmc_` token. No password reaches the app.
The token acts as that user with the user's current role, and only for:
pending approvals (list, approve, deny), the device list, autonomous mode
(enabling still needs the password), `/api/center/me|disconnect`, and the
scheduled task routes (`/api/scheduled-tasks…`, `/api/center/scheduled-runs…`,
see SCHEDULED_TASKS.md) with the user's role. Anything
else, `/mcp` included, answers 403 `center_scope`: the tray app manages
approvals, it never runs device tools. Audit entries it causes carry
`via: {center, centerId}`. The token is stored in Windows Credential Manager or
the macOS Keychain (a 0600 file on Linux). Revoke a center from Approvals →
Management Centers, or "Bağlantıyı kes" in the app; a disabled user's centers
stop working at once.


### Süreçler screen (apps)

`GET /api/devices/:id/processes` (viewer) returns the device's `process_list`.
`POST /api/devices/:id/processes/kill {pid, startTime, name?}` (admin) ends a
process and its children: the admin's click in their own app is the approval
of that one exact action, as for the update button. The agent refuses it when
the PID no longer has `startTime` (restarted or reused), and keeps its own
protections (PID 1, the agent and its ancestors). Every call is audited as
`app.process_kill`. Both routes are open to a signed-in Center; the generic
`/api/device/request` is not.

### Coolify zombie fix: token made on the server

The desktop app's zombie fix for a Coolify-managed container
(`crates/wc-app-core/src/server.rs`, `coolify_init`) adds `--init` to the
Coolify app through Coolify's API. When no Coolify API key is saved, it makes
one itself over the person's own SSH connection, as root:
`docker exec coolify php artisan tinker` creates a token (abilities read,
write, deploy) for the first owner or admin of the team that owns the app, and
turns Coolify's API on if it was off. The plain token is kept only in the
app's local vault; Coolify stores its hash.

- **Who can start it:** only the person, by pressing the button in their own
  desktop app. It is not an MCP tool, so remote AI cannot call it, and it does
  not pass through the gateway's approval or audit log.
- **What it leaves behind:** a token named `WECOMMANDER (zombie fix)` in
  Coolify (Keys & Tokens), and possibly Coolify's API turned on. The app says
  when it turned the API on. Revoking the token in Coolify removes the access;
  the app then asks again or makes a new one.
- **Why it is accepted:** the person already has root over SSH on that server,
  which is more than the token grants. Making the token is a convenience, not
  new access.

## Hybrid Access: SSH targets for AI clients (local MCP, H2)

Plan and contract: [HYBRID_ACCESS.md](HYBRID_ACCESS.md). AI clients on the
person's computer (Claude Desktop, Claude Code, Cursor, Codex) can use saved
SSH hosts through the running desktop app (`wecommander-core`), without an
agent on the server. Commands and output go from this computer straight to
the server; nothing passes through wecommander.app.

What it guarantees:

- **Off unless the person turns it on, per host.** `aiAccess` is absent on
  existing hosts (= off). Only `hosts.setAiAccess` (the app) changes it; no
  MCP tool can change AI access, presets or connectors. Backups and the team
  library never carry it; the personal E2E sync does.
- **Preconditions:** SSH only (not Telnet, serial or Mosh); the host key must
  already be trusted (never trust-on-first-use for AI, also re-checked on
  every call; a changed key is refused); a silent login only (saved
  password, a key that opens without a typed passphrase, or this computer's
  own keys/agent). Nothing is ever prompted on behalf of an AI.
- **Local endpoint for this user only:** a named pipe whose DACL grants only
  the current user's SID (remote clients rejected), or a 0600 Unix socket in
  a 0700 folder with a peer-uid check. One core owns it. The bridge
  (`--mcp-stdio`) holds no hosts, keys or passwords; if the app is closed it
  only answers `wecommander_not_running`.
- **Client allow-list:** each client (by its `clientInfo` name; a new version is not asked again)
  is shown once in the app and must be allowed; decisions are remembered and
  can be revoked. The name is self-declared, so this is consent, not
  authentication: the endpoint ACL and the per-call approvals are the
  boundary.
- **Approvals:** `process_exec` needs a one-time approval in the app, shown
  with the exact command and server, bound by a SHA-256 hash to (client,
  target, exact command, folder, timeout), used once, valid 5 minutes. A
  changed byte means a new approval; replay is refused. `readonly` refuses
  commands outright; `timed` (≤ 8 h) skips approvals until `timedUntil`, then
  behaves as `approval`. Calls stop when the client disconnects or cancels,
  so an approved command never runs after the AI gave up (the approval stays
  usable once for the identical retry).
- **Output redaction** (same patterns as the agent) on command output and
  process lists; output is capped to the last 64 KiB, file reads to 4 MiB.
- **Audit:** `<data dir>/mcp-audit.jsonl` (0600) records time, client, tool,
  target, risk and outcome for every call, never command text, output or
  file contents; `mcp-activity` events feed the in-app list.

What it does **not** guarantee:

- **No folder boundary on SSH** (`path_policy: "none"`): a command, and the
  SFTP read tools, reach everything the SSH user can. For a tighter limit
  install the agent (allowed roots are enforced there) or use a separate SSH
  user with only the rights needed.
- **The sudo guard is a guard, not a sandbox.** With `sudo: "never"`, commands
  containing the words `sudo`, `su`, `doas`, `pkexec` or `run0` are refused;
  a shell can still build such a word at run time. The real limit is the SSH
  user's rights and the server's sudoers. WECOMMANDER never stores or passes
  a sudo password.
- Redaction is best effort; an approved command can still print a secret in
  a form the patterns do not know.
- Any program running as the same user on this computer can reach the
  endpoint and claim any client name; it still needs the allow-list decision
  and, for commands, the person's approval.

## Hybrid Access: remote AI to SSH hosts through the person's computer (H3) and SFTP writes (H4)

Remote AI clients (ChatGPT, Claude.ai through `https://wecommander.app/mcp`)
can reach a saved SSH host only when the person switched on "Uzak yapay
zekâlar" for that host. The work is done by WECOMMANDER on the person's own
computer (the connector); the gateway only routes.

What it guarantees:

- **Keys never leave the computer.** The app publishes a name, the preset
  (readonly/approval) and the sudo mode per host (`PUT
  /api/center/connector/targets`, Center token); never the address, user,
  password or key. The AI sees `target_id = "ssh-" + sha256(center:host)[:24]`.
- **Personal, not workspace-wide.** SSH targets are listed only to MCP
  principals acting for the user who owns that computer (OAuth/session user,
  or the creator of an API token); approval requests for them are listed to
  and decided only by that user (`approval_owner_only` otherwise).
- **Approvals on the server.** Every `process_exec`, `fs_write`,
  `fs_mkdir`, `fs_move` and `fs_delete` on an SSH target needs a one-time
  approval request bound to (client, target, exact arguments: command,
  folder, timeout; a write by path, size and SHA-256 of the content), 5
  minutes, single use; a changed byte or another client needs a new one —
  unless the computer's owner gave that target full trust, or standard trust
  with the command on its allowlist, in the web panel or the signed-in app
  (full trust needs the password, an allowlist entry does not; audited,
  mailed; docs/AI_PERMISSIONS.md). The safety net applies to SSH commands;
  run as root needs the computer's own sudo setting for the host as well.
  The computer's timed (autonomous) period never applies remotely. `readonly` targets
  refuse commands and changes before anything is queued. The core refuses
  any change the gateway did not mark approved, re-checks preset, sudo guard,
  host key and exposure itself, and runs each call id once.
- **Fail closed.** A computer that does not pick a call up within 20 s, or
  has not polled for 45 s, answers `connector_offline` ("Bu sunucuya erişen
  bilgisayar şu an kapalı…"); nothing waits to run later. A consumed approval
  whose call never reached the computer is given back for the identical retry.
- **Nothing kept.** Queued calls (command, content, output) are deleted as
  soon as they are answered or given up; leftovers are removed by
  housekeeping. Results are masked again on the gateway.
- **Audit.** Every remote call writes `audit_logs` (tool, target, label,
  computer, decision: denied / approval_pending / approval_consumed /
  success / error with reason), never command text, file contents or output;
  the core also writes `mcp-audit.jsonl` with origin `remote-mcp`.
- **SFTP writes (local and remote):** at most 4 MiB per write locally, 1 MiB
  remotely; a path that is a symbolic link is refused (never followed);
  recursive delete lists entries without following links, refuses more than
  10 000 entries, and never deletes `/` or the SSH user's home folder;
  `expected_sha256` refuses stale writes/deletes; a move never replaces an
  existing destination.

What it does **not** guarantee:

- The gateway is trusted to route and to enforce approvals for remote calls:
  a compromised gateway could ask the connector to run a command on a host
  the person shared remotely. Hosts not shared remotely are never reachable.
- No folder boundary over SSH (as for local MCP); checks such as "is a link"
  happen just before the write, so a process on the server racing the write
  can still swap a path in between.
- SFTP writes have no undo yet (H4 leaves undo for later); `expected_sha256`
  is the guard against overwriting changed content.
