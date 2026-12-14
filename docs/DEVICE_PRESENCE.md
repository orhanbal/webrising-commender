# Pre-sign-in presence: "On, no one signed in"

The agent runs inside the signed-in user's WECOMMANDER app. A computer that is
switched on but sits at the sign-in screen therefore used to look exactly like
one that is switched off. On Windows computers with the **WECOMMANDER-Helper**
service (the LocalSystem admin helper, `docs/WINDOWS_SETUP.md`), the helper now
reports the machine before anyone signs in, and the apps show it as
**"Açık, oturum açılmadı" / "On, no one signed in"** in amber, with basic
health. Nothing can be run on it in that state: files, commands, services and
processes need the agent, which starts at sign-in.

## What is sent

Every 60 seconds the helper posts to `POST /api/device-presence`:

| Field | Meaning |
| --- | --- |
| `bootedAt` | When Windows started (from the uptime) |
| `metrics.cpuPercent` | CPU use over a short sample |
| `metrics.memUsedBytes`, `memTotalBytes` | Memory in use (total − available) and installed |
| `metrics.disks[]` | `mount`, `usedBytes`, `totalBytes` of fixed disks (at most 32) |

Nothing else: no names, users, processes or files. The gateway validates the
body strictly (unknown fields are refused, `used ≤ total`, `bootedAt` after
2000 and not in the future) and answers only `{ "ok": true, "intervalSec": 60 }`.
It keeps the last report in `devices.presence_at`, `presence_booted_at` and
`presence_metrics`.

## States

Listings (`GET /api/devices`, `GET /api/fleet/health`, MCP `devices_list`
and `targets_list`) carry `state` and `presence`:

| `state` | When |
| --- | --- |
| `online` | The agent is connected (unchanged meaning of `online: true`) |
| `booted` | Not connected, and a presence report arrived in the last 3 minutes |
| `offline` | Otherwise |

`presence` (`at`, `bootedAt`, `metrics`) is set only while `booted`, else
`null`. `online` and the fleet's `status` keep their meaning (`booted` is still
`online: false`, `status: "offline"`), so older apps keep working and show the
device as offline.

Alerts: a `booted` device does not open, and resolves, the "offline" alert;
its presence numbers feed the CPU, memory and disk rules. When reports stop
for 3 minutes the device is offline again and the offline alert follows its
normal delay.

## Keys and security

* **A separate key that can only report presence.** The device token (the
  agent's full credential) never reaches the helper. The app-managed agent
  asks `POST /api/agent/presence-key` (device id + device token) for a key:
  32 random bytes, base64url. The gateway stores only its SHA-256
  (`devices.presence_key_hash`), writes the audit entry `device.presence_key`,
  and refuses a revoked device (403). Each request rotates the key; the old one
  stops working at once.
* **Report authentication.** `Authorization: Presence <deviceId>.<key>`. The
  hash is compared in constant time; a wrong key or a revoked device gets 401.
  At most one accepted report per device every 15 seconds (else 429 with
  `Retry-After`), checked in the database with the gateway's clock, plus a
  per-IP limit.
* **On the PC.** The agent hands the key to the helper over its named pipe
  (`presence_configure`; `presence_clear` removes it). The helper keeps it in
  `%ProgramData%\WECOMMANDER\presence.json`, separate from `helper.json`
  (whose folder is readable by Users): the file is created, locked with
  `icacls` to SYSTEM and Administrators only, and only then written and
  renamed into place.
* **Never logged.** The key is redacted in `Debug` output, never part of a pipe
  request's logged target, never in the helper or gateway logs.
* **Rotation.** On its first connection in a run, the app's agent asks the
  helper (`ping`) and fetches a new key when the helper has none, has one for
  another server or device, or reports `unauthorized`. On later reconnections
  in the same run it does so only when the helper reports `unauthorized`.

## Helper behaviour

* Sends at once on start or reconfigure, then every `intervalSec` (60 s,
  clamped to 15 s–10 min).
* Backs off on errors (15, 30, 60, 120, 240, then 300 s); a refused key
  (`401`/`403`) is retried every 5 minutes until the agent reconfigures it;
  `429` waits 16 s.
* A wall-clock jump of more than twice the interval (sleep, Fast Startup
  resume) sends at once.
* Stops cleanly with the service.
* `ping` / `status` on the pipe report `presence` (`configured`/`none`),
  `presenceLastSentAt` and `presenceLastError` (a short word, never a body).

## Limits

* Windows only, and only with the WECOMMANDER-Helper installed (the app
  offers it; it needs an administrator once).
* Only the agent managed by the WECOMMANDER app sets it up; a stand-alone
  agent service does not.
* Health is basic: no processes, network, temperatures or history beyond the
  alert sampler's numbers.
* Report times come from the gateway's clock; the 3-minute window allows for
  one missed report.

## Code

* Gateway: `gateway/src/device-presence.ts`, endpoints in `gateway/src/index.ts`,
  listings in `fleet.ts` and `mcp.ts`, alerts in `alert-sampler.ts`; tests
  `device-presence.test.ts`, `alert-sampler.test.ts`,
  `test/device-presence-e2e.mjs`.
* Agent: `crates/agent/src/windows_helper.rs` (pure code, tested),
  `windows_helper_host.rs` (Windows service), `system_ops.rs`
  (`presence_metrics`), `main.rs` (key setup).
* Apps: `center-windows/Core/DevicePresence.cs`,
  `mobile/android/.../DevicePresence.kt`,
  `center-macos/Sources/CenterCore/DevicePresence.swift`,
  `tray/src/fleet.rs` (`is_booted`, `presence_summary`).
