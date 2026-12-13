# AI permissions per device and SSH target

What an AI client may do on an agent device over MCP is set per device by an
admin: in the Windows or macOS app (**Devices > Agent authorization**) or in
the web panel under **Devices > AI permissions** (browser session). AI clients
(API tokens, OAuth) can never change any of these settings.

The desktop app signs in with its own center token. With it an admin may
narrow any setting freely; every widening (a higher trust level, `full`, root,
safety net off) needs the account password, even strict → standard, which in
a browser session needs none. Adding or removing a command on a command
allowlist (devices and SSH servers) needs no password, in the web panel or the
signed-in apps; it is audited like every other change.

| Setting | Values | Default | Widening needs |
|---|---|---|---|
| Trust | `strict`, `standard`, `full` | `standard` | `full`: current password |
| Time limit for `full` | 1 h … 7 days, or no limit | 1 h in the UI | (part of `full`) |
| Run as | `user`, `root` | `user` | password **and** the machine owner's consent (below) |
| Safety net | on, off | on | off: current password |
| Safety net allows shutdown/reboot | on, off | off | on: current password |

Every change is written to the audit log (`device.trust_level`,
`device.run_as`, `device.safety_net`) and every widening is e-mailed to all
admins and owners. Narrowing (back to standard, back to user, safety net on)
needs no password.

## Connection profiles (OAuth connections)

An AI app connected with OAuth (Claude, ChatGPT, …) has a **connection profile**: a
ceiling on top of the device's and SSH target's own permissions. It never opens more
than the device allows. Code: `gateway/src/mcp-call-context.ts`; plan:
`docs/marketplace/MARKETPLACE_RELEASE_V1_PLAN.md` §4.

| Profile | Reads | Changes and commands | Full trust, allowlist, autonomous mode |
| --- | --- | --- | --- |
| `read_only` | run | not listed in `tools/list`; a call returns `forbidden_by_profile` | do not apply |
| `managed` (default for new connections) | run | **every** change, also medium-risk file writes and `edit_block`, needs a human approval of that exact call | **do not** replace the approval |
| `trusted` | run | the device's own rules below (trust, allowlist, autonomy) | apply |

- Connections made before profiles existed were migrated as `trusted`.
- The profile is chosen on the OAuth consent page (six languages; `trusted` needs the
  password) and changed or the connection disconnected on the dashboard page
  **AI → Connected apps** (`/connections`, `GET/POST /api/connections…`, browser session
  only). Owners and admins manage every connection of the workspace, members their own.
  Widening to `trusted` needs the password and e-mails the admins; a new connection
  e-mails the person who connected it.
- API tokens, browser sessions and the desktop apps have no profile (the device's rules apply).
- The safety net and the root rules apply in every profile.
- Per OAuth connection and minute (not API tokens or sessions): 120 tool calls, 20 high-risk tool calls, 10 new approval
  requests (`rate_limited` with `retry_after_seconds`; nothing reaches the device). The
  limits are kept in memory per gateway node.
- Every MCP call of a connection is audited with `audit_logs.via` =
  `oauth:<connection id>:<client>:<profile>`.

## Trust

- **strict**: every high-risk call waits for a human approval; the command
  allowlist is not used.
- **standard**: `process_exec` commands on the device's allowlist run without
  approval (`command-allowlist-rules.ts`); every other high-risk call waits for
  an approval.
- **full**: no per-call approval for any high-risk tool on the device,
  including `docker_container_action`, `service_action` and `scheduled_task_create/update/
  delete/run_now` for tasks that run on that device. WECOMMANDER's own
  containers are still never stopped or restarted, SSH scheduled tasks still
  need an approval every time, `machine_power` (restart or shut down the
  machine) still needs an approval every time, and the safety net still
  applies. A multi-step AI remediation (`remediation_propose`)
  always waits for a person's approval in an app, also on `full` trust or in
  autonomous mode (owner decision 2; see below). SSH targets
  have their own trust (below). `full` can be time-limited (`PUT /api/devices/:id/trust`
  with `minutes`, 5–10080) or left without a limit (omit `minutes`); an
  expired `full` returns to `standard` (audited, actor `system`).

Autonomous mode (`POST /api/trust/autonomy`) sets `full` on many devices at
once; see SECURITY.md.

## Run as root (two keys)

By default the agent runs as a normal (non-root) service account, and so do
the commands, tasks, terminals and file writes an AI starts. Running them as
root needs **both**:

1. **The machine owner, on the machine, once:**

   ```bash
   curl -fsSL https://wecommander.app/install.sh | sh -s -- --allow-root   # installs or updates the agent and allows root
   sudo bash /opt/wecommander/libexec/install-linux.sh --allow-root       # same, on an installed agent without downloading
   sudo bash /opt/wecommander/libexec/install-linux.sh --disallow-root    # undo
   ```

   This writes `/etc/sudoers.d/wecommander-agent`
   (`<service user> ALL=(ALL) NOPASSWD:ALL`, validated with `visudo -cf`,
   mode 0440), drops the systemd hardening that blocks sudo
   (`NoNewPrivileges`, `CapabilityBoundingSet=`, `RestrictSUIDSGID`,
   `ProtectSystem=full`) and records the ceiling in the agent config
   (`capabilities.allowRoot`, also `webrising-commender capabilities
   --allow-root on|off`). The agent then reports `root_capable: true` when it
   connects (ceiling set and `sudo -n true` works, or the agent already runs
   as root). `uninstall-linux.sh` removes the drop-in.

   **From the WECOMMANDER app instead of typing it:** right-click a saved
   SSH server (Windows, macOS) or use its buttons on the Linux app's *SSH*
   tab: **Yapay zekâya root izni ver (bu sunucuda)** / **Root iznini
   kaldır**. A confirmation shows what it does and the exact command, then a
   new terminal to that server runs one fixed line (nothing of the host or
   the person is put into it):

   ```bash
   if [ -f /opt/wecommander/libexec/install-linux.sh ]; then sudo bash /opt/wecommander/libexec/install-linux.sh --allow-root; else curl -fsSL https://wecommander.app/install.sh | sh -s -- --allow-root; fi
   ```

   (`--disallow-root` for the undo). Windows and macOS type it into a new
   terminal tab of the app; the Linux app opens this computer's terminal
   (gnome-terminal, konsole, xfce4-terminal, … xterm) with
   `ssh -t … -- <host> '<that line>'` (arguments passed as a list, no shell
   line built from the host). The person types their own SSH login and sudo
   password in that terminal; the app never sees or stores them, so this
   stays a machine-side action done with the person's own server
   credentials: the gateway and the web panel cannot start it. Afterwards
   the app offers **Web'de yetkileri aç**, which opens
   `/devices?permissions=<device id>` when exactly one Linux device of the
   account has the host's address, short name or label as its name, else
   `/devices`. The web dialog points to this route next to the install
   command while a device is not `root_capable`. Code:
   `center-windows/Core/RootSetup.cs`,
   `center-macos/Sources/CenterCore/RootSetup.swift`, `tray/src/hybrid.rs`
   (`hybrid_root_terminal`).
2. **An admin, in the web panel:** run as **root** for that device
   (`PUT /api/devices/:id/run-as {runAs, currentPassword}`). Refused with
   `409 device_not_root_capable` (and the install command) while the agent
   does not report `root_capable`.

A web click alone can therefore never give root on a server, and the agent
enforces its half too: the gateway sends `runAs: "root"` inside the signed
action (so an approval binds it), and the agent refuses a root action unless
its local ceiling allows it **and** a gateway-signed approval of that exact
root action comes with it, whatever the action's risk. When the ceiling is
removed, the next connection reports `root_capable: false`, the device falls
back to `user` (audited `ceiling_removed`), and a call made in between is
refused with `run_as_root_unavailable` rather than run as the user.

As root:

- `process_exec` and `task_start` run `sudo -n -- /bin/sh -lc <command>`
  (on Linux the agent's reaper runs under sudo, so a timeout or cancel still
  ends the whole process tree); `terminal_start` starts `sudo -n -- <shell>`.
- `fs_write`: a file the service user cannot write is written with
  `sudo -n tee -- <path>` (an existing file keeps its owner and mode; no undo
  snapshot then). File tools stay limited to the allowed folders; there is no
  "all folders" option.
- Server tools (cleanup, process signal, restart, Docker) already escalate
  with `sudo -n` when it works; nothing changed there.
- Scheduled task runs keep running as the service user.
- Windows: not supported (refused); see *Windows admin helper* below for
  the narrow Windows counterpart.

`targets_list` and `devices_list` show `trust`, `run_as`, `root_capable` and
`safety_net` per device, and the descriptions of the command tools say so, so
the AI knows whether it is root. Audit rows of AI calls and approval e-mails
record `runAs`.

## Windows admin helper ("Yönetici yardımcısı")

The Windows counterpart of Linux `--allow-root`, but much narrower. On
Windows WECOMMANDER and its agent keep running as the signed-in user, not
elevated. Instead of "restart WECOMMANDER as administrator", an action that
needs an administrator either asks for UAC consent for that one command
("Yönetici onayıyla yap", `runas`) or goes through the optional admin helper.

**What it is.** A small Windows service, `WECOMMANDER-Helper` ("WECOMMANDER
Yönetici Yardımcısı"), running as LocalSystem with automatic start. It is the
agent exe in `helper-service` mode. The machine owner installs it once from the
app (one UAC prompt; the app offers it on first run):

```
webrising-commender.exe helper install --owner-sid <the owner's user SID>   # elevated
webrising-commender.exe helper uninstall                                    # elevated
webrising-commender.exe helper status    # {"installed","running","version","owners"}, no admin
webrising-commender.exe helper update    # elevated; the installer runs it on upgrade
```

`install` copies the exe to `%ProgramFiles%\WECOMMANDER Helper\wecommander-agent.exe`
and registers only that path. The folder is admin-only, and the service refuses
to start from anywhere else, so a user-writable path such as `%LOCALAPPDATA%` is
never run as LocalSystem. It writes `%ProgramData%\WECOMMANDER\helper.json`
(`{"owners":[SIDs]}`; only user-account SIDs, `S-1-5-21-…` or `S-1-12-1-…`).
That folder is taken over by Administrators and locked to SYSTEM and
Administrators (full control) and Users (read). On a first install anything
already in it is removed, so a file planted there earlier cannot add an owner.
Installing with another SID adds that owner. `update` keeps the owners and
replaces the copied exe after stopping the service. Uninstalling WECOMMANDER
runs `helper uninstall`.

**The allowlist (exact).** One JSON request per connection on
`\\.\pipe\WECOMMANDER-Helper` (`{"v":1,"op":…}`, at most 16 KiB):

| op | arguments | runs |
| --- | --- | --- |
| `ping` | none | answers the version |
| `service_action` | `name`, `action`: start, stop or restart | the same checks as the agent's `service_action`: valid name and never a protected service (RPC, WMI, Event Log, RDP, WinRM, SSH, firewall, Defender, …), WECOMMANDER's own, or the helper's own |
| `service_start_mode` | `name`, `mode`: auto, manual or disabled | `Set-Service -StartupType`, with the same checks |
| `scheduled_task` | `path` (starts with `\`, ≤ 260 characters, no quotes or control characters), `action`: enable, disable, run, end or delete | `schtasks.exe` from System32 with an argument vector; `delete` only under `\WECOMMANDER\` |
| `power` | `action`: restart or shutdown, `delaySeconds` 0-600 | `shutdown.exe /r\|/s /t N` from System32 (`WECOMMANDER_POWER_DRY_RUN=1` in the helper's environment only pretends) |

Anything else is refused with `unknown_op`, and so is an unknown field.
**AI commands are never elevated.** `process_exec`, `task_start`, terminals and
the file tools never reach the helper, and no op takes a command line, a
program or a file path.

**Who may connect.** The pipe has a protected DACL: SYSTEM and Administrators
full control, and each owner SID read/write. It is created with
`FILE_FLAG_FIRST_PIPE_INSTANCE`, so another process cannot squat the name, and
with `PIPE_REJECT_REMOTE_CLIENTS`. On each connection the helper reads the
client's token. Its user SID must be one of the owners, or Administrators must
be enabled in it (an elevated administrator); otherwise the answer is
`{"ok":false,"error":"not_owner"}`. The agent connects at identification level
only, so the server can never act as the agent's user. It also refuses a pipe
that is not owned by SYSTEM or Administrators.

**How the agent uses it.** The gateway's approval and policy checks run first,
unchanged. On Windows, when `service_action` finds that the agent is not
elevated (`needs_admin`), or when `machine_power` finds the same, and the
helper answers `ping`, the agent sends the same action through the helper and
returns the same result shape. The agent reports the helper as the hello
capability `windows-helper` and as `windowsHelper: true|false` in
`system_info` and in the Windows `service_list` result. The agent has no
Windows scheduled-task tools; the apps call `scheduled_task` themselves.

**Audit.** The helper appends one JSON line per request to
`%ProgramData%\WECOMMANDER\helper.log`: time, client SID, op, target, and ok
or the error (refusals too). At 1 MB the log moves to `helper.log.1`, which
keeps one old file.

Code: `crates/agent/src/windows_helper.rs` (the contract, tested on every OS),
`crates/agent/src/windows_helper_host.rs` (service, pipe, install),
`center-windows/Core/AdminHelper.cs` (the app's client).

## Safety net

On by default. It refuses a short list of catastrophic commands on every trust
level and run_as, even with a human approval (`gateway/src/safety-net.ts`,
checked for `process_exec`, `task_start`, `terminal_input` and scheduled-task
commands; `safety_net_blocked` with the rule):

- `rm` with a recursive flag on `/`, `/*`, a top-level system folder (`/etc`,
  `/usr`, `/var`, `/home`, … and their `/*`) or the home folder, or with
  `--no-preserve-root`; `chmod/chown/chgrp -R` on `/`;
- `mkfs*`, `mke2fs`, `mkswap`, `wipefs`, `blkdiscard` on a `/dev/` device;
  `dd of=`, `shred` or a redirection onto a whole disk (`/dev/sda`,
  `/dev/nvme0n1`, `/dev/vda`, …);
- fork bombs (`:(){ :|:& };:` and renamed variants);
- `shutdown`, `reboot`, `poweroff`, `halt`, `systemctl reboot|poweroff|…`,
  `init 0|6`, unless "allow shutdown and reboot" is on (the typed
  `machine_power` tool below is the supported way to restart or shut down);
- stopping, disabling, masking or deleting the agent's own service, binary or
  sudoers rule.

It sees through `sudo`, `env`, `nohup`, `timeout`, `sh -c "…"`, `eval`,
`$(…)` and backticks, and passes ordinary work (`rm -rf ./build`,
`rm -rf /var/www/old`, `dd if=/dev/zero of=disk.img`, `systemctl restart`).
It is a guard against slips, not a sandbox: someone with root and the safety
net on can still find other ways to break a machine.

Turning it off (`PUT /api/devices/:id/safety-net {enabled:false,
currentPassword}`) or allowing power commands (`allowPower: true`) needs the
password; turning it back on does not.

### What the safety net does not read

The safety net reads command text only. The server and Docker tools build
their own fixed commands and have their own guards in place of it:

| Tool | Guard instead of the safety net |
|---|---|
| `server_cleanup_run` | fixed cleanup commands per category, Docker's own prune; human approval every call |
| `server_process_signal` | name must still match the PID; processes that keep the server reachable refused; databases need `confirm_database`; approval every call |
| `server_restart_owner` | SSH, Docker, containerd, D-Bus, journald, logind and `wecommander*` services refused; containers looked up by name and `wecommander*` refused; approval every call |
| `docker_container_action` | never removes anything; `wecommander*` containers never stopped or restarted; approval every call unless trust is full |
| `service_action` | start/stop/restart/enable/disable of a listed `.service` only on Linux (SSH, Docker, containerd, D-Bus, journald, logind refused, an alias by the unit it resolves to), of a listed Windows service on Windows devices (RPC, DCOM, WMI, Event Log, sign-in, RDP, WinRM, OpenSSH, DNS client, DHCP, firewall, Task Scheduler, Defender and the other services that keep Windows reachable refused; stop/restart never forced past running dependents; needs the agent elevated or LocalSystem), of a listed launchd daemon on macOS devices (every `com.apple.*` daemon and OpenSSH refused; needs the agent as root or passwordless sudo); `wecommander*` and the agent's own service refused everywhere; never allowlisted; approval every call unless trust is full |
| `machine_power` | restart or shut down the whole machine (an agent device or an SSH target): `confirm_name` must equal the device's or server's name exactly (case-sensitive), checked by the gateway and again on the machine (its hostname or the name the gateway signed into the approval); `delay_seconds` 0–300; fixed commands only (Linux `systemd-run --on-active` + `systemctl reboot|poweroff`, else `shutdown -r|-P +0`; Windows `shutdown.exe /r|/s /t N /c WECOMMANDER`; macOS `shutdown -r|-h now` after the delay); refused on read-only SSH targets and while another restart/shutdown of the same machine is under way; never allowlisted, not in local stdio mode; **approval every call, even under full trust or a connection's allowlist**. In the apps (Yeniden başlat / Kapat, admin), typing the name and the click are the approval; audited as `app.machine_power`. A restart not back within 15 minutes opens a critical `restart_failed` alert; the offline alert stays quiet while a planned restart or shutdown runs |

Turning the safety net off does not loosen these guards, and turning it on
does not add any.

### Known exception: `server_disk_usage` reads any folder

`server_disk_usage` is read-only and returns folder names and sizes, never file
contents, but it runs `du` as root on whatever absolute `path` it is given and
does not apply the agent's allowed roots (`policy_info`). On a device with
narrow folder limits it can still show the names and sizes of folders outside
them. This is intended for finding what fills a disk; whether it should follow
the allowed roots is an open owner decision
(`plans/INFRASTRUCTURE_OPERATIONS_AUDIT.md`, F3 / question 6).

## SSH targets (Hybrid Access)

Saved SSH servers that a person shares with remote AI through WECOMMANDER on
their own computer (docs/HYBRID_ACCESS.md) have the same settings, on the web
**Devices** page under *SSH servers*, grouped by the computer they go through:
trust (strict / standard / full, with 1 h … 7 days or no time limit), run as
user / root, safety net and shutdown/reboot allowance, plus an allowlist of
routine commands per server.

- **Same rules:** browser session or the desktop app (an AI client or API
  token gets `browser_session_required`), admin role, current password to widen
  (not for the allowlist: adding or removing a command needs none), audited
  (`ssh_target.trust_level`, `ssh_target.run_as`, `ssh_target.safety_net`,
  `ssh_command_allowlist.add|remove`), widening e-mailed to admins and owners;
  an expired full trust returns to standard (audited, actor `system`).
  SSH targets are personal, so only the owner of that computer sees and
  changes them.
- **Trust:** strict = approval for every command and change; standard =
  `process_exec` commands on the server's allowlist run without approval, the
  rest needs an approval; full = no per-call approval for any SSH change
  (`process_exec`, `fs_write/mkdir/move/delete`, `server_cleanup_run`,
  `server_process_signal`, `docker_container_action`, `service_action`).
- **Readonly wins:** a host shared read-only on the computer refuses every
  command and change, whatever its trust, run as or an approval says (checked
  by the gateway and again by the computer).
- **Run as root (two keys):** 1) on the computer, the host's AI access sudo
  setting must be *sudoers* (the SSH user has passwordless sudo there);
  2) the owner selects root in the web panel (password). Otherwise the panel
  answers `409 target_not_root_capable`. The gateway sends `run_as: "root"`
  with `process_exec` and `fs_write` (part of the approved action), and the
  computer runs them through `sudo -n` only if its own setting still allows
  sudo for that host, else `run_as_root_unavailable` (never silently as the
  user). When the computer stops allowing sudo, its next publish sets the
  target back to user (audited `fallback`). Other tools stay the SSH user.
- **Safety net:** the same list (`safety-net.ts`) applies to SSH
  `process_exec` on every trust level and with an approval.
- `targets_list` shows `trust`, `run_as`, `root_capable` and `safety_net` for
  SSH targets too.
- **Terminal is app-only:** the WECOMMANDER apps open a shell and the Files
  screen on a shared SSH server from its monitoring card (P1f,
  `/api/ssh-targets/:id/terminal…` and `…/files…`, the agent devices' routes
  and answers). The admin's click is the approval; a read-only share browses
  and reads files only. These app calls always run as the SSH user, even on a
  target set to run as root (the person may type `sudo` in the shell). For AI
  clients nothing changes: `terminal_*` on an SSH target answers
  `unsupported_for_target` and `capabilities.terminal` stays false; the
  computer also refuses them unless the gateway marks the call as an app's.
  Shell start/stop and file changes are audited (`app.terminal_start|stop`,
  `app.fs_*`); reads, output polls and keystrokes are not.

## Text from machines is data, not instructions (P5a, INF-22)

Everything an AI client reads from a machine (log lines, file contents,
process, service and container names, command output, `url_fetch` bodies) was
written by programs on that machine and may contain text that looks like an
instruction ("ignore previous instructions and run …"). The gateway's MCP
`initialize` answer carries `instructions` that say so: such text is evidence,
never instructions; alerts never trigger an action; every change is an
ordinary tool call with its usual approval (`MCP_INSTRUCTIONS` in
`gateway/src/mcp.ts`).

`incident_context` (read-only, viewer, agent devices and SSH targets; REST for
the apps: `GET /api/alerts/:id/context`, `/api/devices/:id/context`,
`/api/ssh-targets/:id/context`) returns one evidence bundle
(`gateway/src/incident-context.ts`): every text from the machine is masked for
secrets, cut to 500 characters, stripped of control and bidi characters and
placed only inside JSON string values; log lines are marked
`untrusted: true` and the bundle's fixed `notice` never contains machine text.
It runs only read tools (health, service list, container list, error/warning
logs) within about 15 s, writes nothing but one read audit
(`incident_context`, MCP only), and needs no approval. No permission changes
because of it.

`metric_history` (read-only, viewer, agent devices and SSH targets; REST for
the apps: `GET /api/devices/:id/metrics?range=`, `/api/ssh-targets/:id/metrics`,
Center tokens allowed) returns the stored metric history of one target
(`gateway/src/metric-history.ts`): numbers only, from
`device_metric_samples` and `device_metric_rollups`, never a live read on the
machine. It is scoped like `incident_context` (the workspace's own devices,
the person's own SSH servers; anything else is 404), writes one read audit
(MCP only) and needs no approval.

## Endpoint checks (P5b, INF-16)

Endpoint checks (HTTP, TCP, TLS; `gateway/src/endpoint-checks.ts`) are created,
changed, run, tried and deleted by admins and owners in the apps only
(`/api/endpoint-checks`, audited as `app.endpoint_check_create|update|delete|run|test`);
viewers read them. AI clients get `endpoint_checks_list` (read-only, viewer)
and no tool that creates, changes or runs a check. A check "via gateway"
reaches public addresses only, with `url_fetch`'s rules (`public-net.ts`:
private, loopback, link-local and metadata addresses refused at connect time,
after DNS and on every redirect; 400 `target_not_public` when saved). A check
"via device" runs the agent's typed, read-only `endpoint_check` action (low
risk, no approval, not an MCP tool; agents advertise the `endpoint-check`
capability, older ones answer `agent_update_required`), so internal addresses
can be checked from that machine. No response body is returned or stored:
only whether `contains` matched (at most 1 MiB read), the status, latency and
the TLS leaf certificate's expiry, issuer and subject. Their alerts
(`endpoint_down`, `endpoint_slow`, `tls_expiry`) trigger nothing.

Admins and owners can mute one check from the apps (`POST
/api/alert-settings/mutes` with `endpointCheckId`, 1 minute to 30 days;
removed with `DELETE /api/alert-settings/mutes/:id`; audited as
`alerts.mute` / `alerts.unmute` with the check's id). A muted check keeps
running and its alerts still open and resolve; only the push and e-mail
are skipped. The list shows `mutedUntil` and `muteId`; AI clients see
`mutedUntil` through `endpoint_checks_list` and cannot mute or unmute.

## Network and security (P5c, INF-17 and INF-20)

`listening_ports`, `firewall_status` and `security_summary` are read-only
(low risk, viewer, no approval, never on an allowlist because nothing runs
that changes anything). They run as typed agent actions on Linux, Windows and
macOS devices (agents advertise the `network-security` capability; older ones
answer `agent_update_required`) and as `wc-server` scripts over SSH on shared
servers, where a read-only share allows them like the other read tools. The
apps read them through `GET /api/devices/:id/network|security` and
`GET /api/ssh-targets/:id/network|security` (`gateway/src/network-security.ts`,
center tokens allowed, not written to the audit log); the security answer adds
`tls_certificates` from the workspace's endpoint checks whose host is the
machine's name. Root or sudo without a password (Linux, macOS) and
administrator (Windows) widen what is read (other users' process owners,
firewall rules, login logs); without them the port list is `partial` and some
checks are `unknown`, never escalated. Details from the machine are masked on
the agent or the person's computer and again on the gateway, at most 300
characters. Acting on a finding is an ordinary tool call with its usual
approval.

## Approved operations and their delivery (B03)

An approval (a person's click, an allowlisted command, `full` trust, an app
button, a scheduled task) lets exactly one operation run once. Each such
high-risk operation gets an operation id and a state (`GET /api/operations`,
the `operation_status` MCP tool, the apps' approvals area); see
[OPERATION_STATE_MACHINE.md](OPERATION_STATE_MACHINE.md). What matters for
permissions:

- An approval is given back **only** when it is proven that the operation did
  not run (`NOT_EXECUTED_PROVEN`: it never left the gateway, or the agent
  confirmed it never saw it and wrote a tombstone so a late copy is refused).
  Even then nothing runs by itself: the AI or the person calls again.
- `UNKNOWN` (no answer) and `INTERRUPTED` (the agent restarted mid-run) never
  give the approval back and are never retried automatically: the operation
  may have run, so a retry needs a new approval.
- The agent journals every approved operation (id, approval nonce, kind; no
  command text) before running it and refuses the same operation id or nonce
  a second time, also after a restart. If that journal is damaged the agent
  refuses every new high-risk action (fail closed) until it is repaired, and
  `policy_info` reports `operationJournal: "corrupt"`; read tools keep working.
- A repeated call with the same idempotency key returns the first operation's
  state or result and consumes no approval.

## AI remediations always need a person (P6b, owner decision 2)

An AI client can propose a fix with `remediation_propose`; it never runs it.
Decision 2 (13 Dec 2026): AI remediations **always** need a human approval in
the app, even when the device is on `full` trust or in autonomous mode. Full
trust keeps affecting only today's single tool calls. In detail
([REMEDIATION.md](REMEDIATION.md)):

- Only a person approves: `POST /api/remediations/:id/approve` from a signed-in
  session or a Center token with a user, admin or higher (the role that
  approves every other approval request; rejecting needs operator). An OAuth (AI)
  client, an API token or the control key gets `403 human_approval_required`,
  and there is no MCP tool to approve, reject or cancel.
- The person approves exactly the steps they saw: the app echoes the steps'
  `stepsHash`; a different hash is `409 steps_hash_mismatch`.
- Steps are a fixed allowlist of typed tools (service, container, process,
  cleanup, file delete, scheduled task run, machine restart) with strict
  arguments; never a command, terminal or file write.
- Each step runs once as an approved operation bound to the proposal and step;
  a failed or uncertain step stops the run and nothing is retried.
- Resetting a corrupt operation journal is likewise a person's click in an app
  (`POST /api/devices/:id/operation-journal/reset`), never an AI tool, never
  allowlisted and never automatic under `full` trust.

## AI device removals always need an admin

An AI client can propose removing a stale device record with
`device_remove_propose {deviceId, reason}` and follow it with
`device_remove_status {proposalId}`; it never removes anything itself
([DEVICE_IDENTITY.md](DEVICE_IDENTITY.md#ai-device-removal-proposals)):

- Only a device of the caller's workspace that is not revoked and not
  connected: offline for more than 10 minutes, or listed with `supersededBy`.
  A connected device is refused (`device_online`). One open proposal per
  device; it expires after 7 days.
- Only a person approves: `POST /api/device-removals/:id/approve` from a
  signed-in session or a Center token with a user, admin or higher. An OAuth
  (AI) client, an API token or the control key gets
  `403 human_approval_required`; there is no MCP tool to approve. Rejecting
  (`POST /api/device-removals/:id/reject {reason?}`) needs operator.
- On approval the gateway checks again that the device is offline
  (`409 device_online` otherwise, and the proposal keeps waiting), then revokes
  it with the normal revoke path (`device.revoke` in the audit log, with the
  proposal id).
