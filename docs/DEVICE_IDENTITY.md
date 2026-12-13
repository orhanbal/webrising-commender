# Device identity: one machine, one device record

A computer must never show up twice in an account. It used to happen when the
agent's identity file (`agent.json` in the per-user config folder, e.g.
`%APPDATA%\webrising-commender` on Windows) went missing: after a reinstall,
when the agent ran under another (elevated) account, and so on. The agent then
enrolled again and the gateway created a second record; the old one stayed
offline forever, often with a "waiting for the update" line that could never
finish.

## Machine key

On `POST /api/agent/enroll` and in its WebSocket `hello`, the agent sends
`machineKey`: the SHA-256 (hex) of the OS machine id salted with the fixed
string `wecommander-machine-key-v1:` (`crates/agent/src/machine_key.rs`), so the
raw id never leaves the machine. The OS account the agent runs as (uid on
Linux and macOS, `DOMAIN\user` on Windows) is hashed in with it, so two
accounts on one computer, each with its own agent, stay two devices.

| OS | Source |
| --- | --- |
| Windows | `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid` (64-bit view, via `%SystemRoot%\System32\reg.exe`) |
| Linux | `/etc/machine-id`, else `/var/lib/dbus/machine-id` |
| macOS | `IOPlatformUUID` from `ioreg -rd1 -c IOPlatformExpertDevice` |

When the id cannot be read nothing is sent and everything works as before. The
gateway keeps it in `devices.machine_key` (nullable). The `hello` backfills it
for records enrolled before agents sent it.

## Re-enrollment reuses the record

When an enrollment completes (a valid pairing code: the same human approval as
always) and the code's organization already has a non-revoked device with the
same `machineKey` and platform whose agent is not connected right now, the
gateway does not add a device. (A record whose agent is connected is a second
live install on the same machine and gets its own record.) It gives that
record new credentials instead: a new device token (the old one stops working
at once), the new host
name and the key. The id stays, so trust level, run-as, safety net,
allowlists, alerts, monitors and history are kept, and the name chosen in the
apps is not overwritten. The audit log gets `device.re_enroll`
(`{"reason":"same_machine_key",...}`). No device quota is used.

The key is a hint from the agent, not proof. It is only ever matched inside the
organization of the pairing code, after that normal approval, so it can never
move a device between accounts or let one account take over another's device.

## Old records: `supersededBy`

Records enrolled before the key existed cannot be matched. `GET /api/devices`
and `GET /api/fleet/health` therefore carry a computed `supersededBy` (the id of
the newer record) on a record that is not revoked, has been offline for more
than 24 hours, and has a newer non-revoked twin in the same account with the
same host name (case-insensitive) and platform. Two records whose keys are both
known and differ are different machines and never match. Nothing is deleted
automatically.

The apps show such a card as "Bu cihaz yeniden kaydedilmiş — eski kayıt", with
no update progress, and offer admins and owners "Eski kaydı kaldır" (after a
confirmation): the normal `POST /api/devices/{id}/revoke`. An app (center
token) may only revoke a device that is not connected (`409 device_online`);
the web dashboard and API tokens are unchanged.

## No "waiting for the update" on a long-offline device

A device offline for more than 10 minutes never shows a running update stage
(`update` is null and `update_requested_at` is not exposed). While an app's
update request from the last 24 hours waits for it, the listings set
`updateOffline: true` and the apps say "Çevrimdışı — güncelleme bağlanınca
yapılacak". When the device connects again, its `hello` restarts the wait for
the app on that computer, so the request is picked up. The apps also hide a
running stage themselves on such a device, for older gateways.

## AI device-removal proposals

An AI client can find stale records with `devices_list` (`last_seen_at`,
`supersededBy`, `updateOffline`) and propose removing one with
`device_remove_propose {deviceId, reason}`. Only a non-revoked device of the
caller's account that is not connected and has been offline for more than 10
minutes (or has `supersededBy`) can be proposed; a connected device is refused
with `device_online`. The proposal (table `device_removal_proposals`, states
`PROPOSED → REMOVED | REJECTED | EXPIRED`, one open proposal per device,
expires after 7 days) is audited (`device_remove_propose`) and pushed to the
admins' phones as `{type: "device_removal", id, state}`.

The apps list them under Öneriler next to the remediation proposals
(`GET /api/device-removals`: open and recent ones, `pendingCount`, and
`canApprove` for the person asking) with the device's name, when it was last
seen and the AI's reason. "Onayla ve kaldır" (after a confirmation; shown only
to admins and owners) calls `POST /api/device-removals/:id/approve`: only a
person (browser session or signed-in app), never an MCP client or API token.
The gateway checks again that the device is offline (`409 device_online`
otherwise; the proposal keeps waiting) and then revokes it with the normal
revoke path. "Reddet" calls `POST /api/device-removals/:id/reject {reason?}`
(operator). `device_remove_status {proposalId}` lets the AI follow it.
