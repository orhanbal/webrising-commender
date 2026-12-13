# AI remediation proposals (P6b, INF-23)

An AI client that has diagnosed a problem (usually with `incident_context`)
can propose a multi-step fix with the MCP tool `remediation_propose`. Nothing
runs until a person approves the exact steps in a WECOMMANDER app. This is
owner decision 2 (13 Dec 2026): an AI remediation **always** needs a human
approval in the app, also when the device is on `full` trust or in autonomous
mode. Full trust keeps affecting only single tool calls.

Code: `gateway/src/remediation.ts` (validation, store, state machine,
worker), `remediation-runtime.ts` (audit, push, mail), the routes in
`index.ts`, the MCP tools in `mcp.ts`. Tests: `src/remediation.test.ts`,
`test/remediation-e2e.mjs` (real gateway and agent).

## Flow

1. **Propose** (MCP, operator or higher): title, diagnosis, 1–10 steps,
   0–5 verify checks, `wait_seconds` (0–600, default 30) and
   `expires_minutes` (default 1440, at most 2880). The proposal is validated
   completely and stored as `PROPOSED`; the app owners and admins get a push
   (`{type:"remediation", id, state}`, no content) and, best effort, a mail.
   At most 20 open proposals per workspace (`429 too_many_open_proposals`).
2. **Approve** (REST only, from an app): the person sees the steps and sends
   back their `stepsHash`. If the steps are not exactly those, `409
   steps_hash_mismatch`. There is no MCP tool to approve, reject or cancel.
3. **Run**: the worker runs the steps in order. Each step is one approved
   operation (`operations` table, docs/OPERATION_STATE_MACHINE.md) with a
   gateway-issued, one-use approval token, bound to the proposal by
   idempotency key `remediation:<proposal id>:<step index>` and a request hash
   over `[proposal id, index, tool, args]`. Its `requested_by` names the
   proposal and the person who approved it.
4. **Verify**: after the last step the worker waits `wait_seconds`, then runs
   the checks. All pass → `SUCCEEDED`, otherwise `VERIFY_FAILED`.

Nothing is ever retried automatically. A failed or uncertain step stops the
run: the later steps are marked `SKIPPED` and never sent.

## States

```
PROPOSED → APPROVED | REJECTED | EXPIRED | CANCELLED
APPROVED → RUNNING | CANCELLED
RUNNING  → VERIFYING | FAILED | PARTIAL | CANCELLED
VERIFYING → SUCCEEDED | VERIFY_FAILED
```

- `FAILED`: a step failed and no earlier step succeeded, so nothing is known
  to have changed.
- `PARTIAL`: at least one step succeeded before a step failed, or a step's
  outcome is uncertain (`UNKNOWN`/`INTERRUPTED` operation).
- `EXPIRED`: a `PROPOSED` row past `expires_at` reads as `EXPIRED` at once;
  the sweep stores it. Approving it answers `409 remediation_expired`.
- `CANCELLED` during a run takes effect before the next step; the step in
  flight finishes.
- After a gateway restart a `RUNNING` row older than 30 minutes is settled
  to `PARTIAL` (a step succeeded or is uncertain) or `FAILED`, and a stale
  `VERIFYING` row to `VERIFY_FAILED`. It is not resumed.

## Allowed steps

Only these tools, with exactly their MCP arguments (strict; unknown keys are
refused, `invalid_step_arguments`). No commands, terminals or file writes
(`tool_not_allowed`). Agent devices only for now (`ssh_target_not_supported`).

| Tool | Notes | Risk |
| --- | --- | --- |
| `service_action` | WECOMMANDER and protected services refused (`protected_service`) | medium; stop/disable high |
| `docker_container_action` | start, stop, restart | medium; stop high |
| `server_restart_owner` | container or service owner of a process | medium |
| `server_process_signal` | reap, term, kill | reap low, term medium, kill high |
| `server_cleanup_run` | the cleanup scan's items | low |
| `process_kill` | | high |
| `fs_delete` | recursive delete of a root or top-level folder refused | high |
| `scheduled_task_run_now` | task of the same workspace and device | medium |
| `machine_power` | `restart` only, `confirm_name` must match, last step only | high |

The proposal's risk is its highest step risk.

## Verify checks

| Kind | Arguments | Expect (first is default) |
| --- | --- | --- |
| `service_active` | `unit` | `active`, `inactive` |
| `container_running` | `container`, `daemon?` | `running`, `stopped` |
| `disk_below` | `mount`, `percent` | `below` |
| `endpoint_ok` | `check_id` (endpoint check of the workspace) | `ok` (runs the check now) |
| `alert_resolved` | `alert_id` | `resolved` |
| `metric_below` | `metric` (cpu, mem, load1, gpuTemp, cpuTemp), `value`, `samples?` (default 3) | `below` (the newest `samples` server samples read after the steps finished) |

`metric_below` counts only samples read strictly after the last step
finished: the cutoff is the moment the run moved to `VERIFYING`, on the
database clock, and the alert sampler stamps each sample with the time its
round started reading (not when it stored it), so a reading taken before the
steps never counts. Fewer such samples than `samples` fails the check
("only N of M samples since the steps ran"); with the default 60 s sampling,
give `wait_seconds` room for them.

## REST (apps)

Viewer or higher reads. Approve needs admin or higher (the same role as
approving any other approval request), reject needs operator or higher, and
both need a person (a signed-in session or a Center token with a user). An API token,
the control key or an OAuth (AI) client gets `403 human_approval_required`.
Cancel needs operator or higher (any principal: it only stops what would run).

- `GET /api/remediations?state=&deviceId=&limit=` → `{items, pendingCount,
  canApprove, observedAt}`. `deviceId` (an agent device id, or an `ssh-…` id)
  keeps one target's proposals (the device card's Öneriler); `pendingCount`
  stays the workspace's. `canApprove` says whether the caller may approve
  (the approve route's rule: a person in an app, admin or higher); the apps
  hide Onayla when it is `false` and treat a missing field (an older gateway)
  as `true`.
  Item: `{id, deviceId, deviceName, targetKind, alertId, title, risk, state,
  createdBy, createdAt, expiresAt, decidedBy, finishedAt}`.
- `GET /api/remediations/:id` → `{item, canApprove}`, the item with the list fields and
  `diagnosis, steps:[{tool, args, why, risk, result?:{state, operationId,
  error, runId?}}], verify:[{kind, args, expect, result?:{ok, observed}}],
  waitSeconds, stepsHash, decidedAt, decisionReason, startedAt, updatedAt,
  error, message`.
- `POST /api/remediations/:id/approve` `{stepsHash}` → `{item}`.
- `POST /api/remediations/:id/reject` `{reason?}` → `{item}`.
- `POST /api/remediations/:id/cancel` → `{item}`.
- Errors: `400 invalid_request`, `403 forbidden | human_approval_required`,
  `404 remediation_not_found`, `409 remediation_expired |
  remediation_not_pending | steps_hash_mismatch | remediation_not_cancellable`.

Every decision (also a denied one) is audited (`remediation.approve`, …), and
so is every step and state change (`remediation.step.<tool>`,
`remediation.state`, actor `system`).

## MCP

- `remediation_propose` → `{proposal_id, state, risk, expires_at, approval,
  message}`.
- `remediation_status` `{proposal_id}` → the detail view.
- `incident_context` lists the target's recent proposals (`remediations`,
  present only when there are any).

## Operation journal reset

Not part of a remediation, but the same rule: if a device's operation journal
is corrupt (`operationJournal: "corrupt"` on `/api/devices` and
`/api/fleet/health`), only a person in an app can reset it with
`POST /api/devices/:id/operation-journal/reset`. See
[OPERATION_STATE_MACHINE.md](OPERATION_STATE_MACHINE.md).
