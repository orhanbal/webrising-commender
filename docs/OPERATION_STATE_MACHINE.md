# Approved-operation state machine (V2 B03)

Every high-risk operation that runs on an approval (MCP `needsApproval`
tools, app buttons, scheduled tasks, `/api/device/request` with an approval
token, SSH-target calls) gets a row in `operations` with a UUIDv7 id and one
of these states:

| State | Meaning | Final |
|---|---|---|
| `APPROVED` | Row created, not yet handed to a connection | no |
| `DISPATCHED` | Written to the agent's socket (or SSH connector) | no |
| `ACCEPTED` | Agent fsynced it into its operation journal | no |
| `RUNNING` | Agent started executing | no |
| `SUCCEEDED` | Agent reported success (result stored, ≤64 KiB, secrets masked) | yes |
| `FAILED` | Agent reported an error | yes |
| `INTERRUPTED` | Agent restarted while it was accepted/running | yes |
| `UNKNOWN` | No answer; it may or may not have run | no (may be reconciled) |
| `NOT_EXECUTED_PROVEN` | Proven never executed | yes |
| `DENIED` | Refused before dispatch | yes |

```
APPROVED ──► DISPATCHED ──► ACCEPTED ──► RUNNING ──► SUCCEEDED | FAILED | INTERRUPTED
   │             │  ▲                                     ▲
   │             ▼  │ (agent answer / status reply)       │
   │           UNKNOWN ───────────────────────────────────┘
   ├──► NOT_EXECUTED_PROVEN ◄── DISPATCHED / UNKNOWN (agent: never_seen)
   └──► DENIED
```

Transitions are conditional updates (`where state in (...)`), so concurrent
writers cannot move a row backwards or out of a final state.

## Rules

- **Fail closed, never auto re-execute.** Nothing re-sends an operation.
  `UNKNOWN` and `INTERRUPTED` need a new approval to retry.
- **Refund only on `NOT_EXECUTED_PROVEN`.** Then the approval request goes
  back to `approved` (the original action is kept in `refund_action` until the
  row is final) or the `approvals` row is un-consumed.
- **Lock before send.** The hub does `APPROVED → DISPATCHED` before writing to
  the socket; an operation already declared `NOT_EXECUTED_PROVEN` can never be
  sent afterwards.
- Errors carry a `phase`: `not_sent` (proven not sent → `NOT_EXECUTED_PROVEN`),
  `agent` (agent answered → `FAILED`); anything else from `DISPATCHED` →
  `UNKNOWN`. The phase survives the regional relay.

## Agent operation journal

`<data_local_dir>/webrising-commender/approval-nonces/<device>.operations.log`,
next to the nonce journal. One line per record: `<sha256 prefix> <json>`;
a header records the compaction horizon.

1. On a request with `operationId`: check the journal is healthy, verify the
   approval, refuse an operation id or nonce already recorded, fsync an
   `accepted` record, send `operation_accepted`.
2. Record `running`, send `operation_running`, execute.
3. Record the final state with the result (≤64 KiB), send the result.
- On start, `accepted`/`running` records become `interrupted`.
- `operation_status` for an id never seen writes a tombstone and answers
  `never_seen`; a late copy of that request is then refused.
- Ids at or below the horizon answer `expired` and are refused.
- Compaction keeps 7 days (UUIDv7 time), at most 20 000 entries.
- A damaged journal (bad checksum or JSON in a complete line) refuses every
  high-risk action and `policy_info` reports `operationJournal: "corrupt"`.
  An incomplete last line (crash mid-write) is dropped.
- The agent reports the journal's health in hello (`operationJournal: "ok" |
  "corrupt"`, capability `operation-journal-reset`); the gateway stores it and
  shows it as `operationJournal` on `/api/devices` and `/api/fleet/health`
  items (absent for older agents and SSH servers). A refusal for a corrupt
  journal also marks the device corrupt.
- Recovery (P6b): a person in an app calls
  `POST /api/devices/:id/operation-journal/reset` (operator or higher, a
  signed-in session or Center token; never an AI client, API token or the
  control key). The gateway sends the high-risk action
  `operation_journal_reset` with its own one-use approval; it is never
  allowlisted, never automatic under full trust and not itself journaled. The
  agent refuses it when the journal is intact (`409 journal_not_corrupt`),
  otherwise moves the file to `<name>.corrupt-<unix seconds>` (the newest 3
  copies are kept), starts a fresh journal whose horizon is the reset time
  (older operation ids answer `expired`, never `never_seen`) and leaves the
  nonce journal untouched. Answer: `{ok: true, operationJournal: "ok",
  movedTo}`. Other answers: `403 human_approval_required`, `404
  device_not_found`, `409 device_offline | agent_update_required`.

Agents without the `operations` hello capability ignore `operationId`; their
operations end `UNKNOWN` on timeout and are not reconciled.

## Protocol

- gateway → agent: `request.operationId`, `operation_status {requestId, operationId}`
- agent → gateway: `operation_accepted`, `operation_running`,
  `operation_status {state: accepted|running|succeeded|failed|interrupted|never_seen|expired|error, result?, error?}`

Operation requests are not cancelled on timeout or disconnect.

## Reconciliation

At gateway start, on each agent hello and every
`OPERATIONS_RECONCILE_INTERVAL_MS` (default 30 s):

- `APPROVED` older than 5 min → `NOT_EXECUTED_PROVEN`.
- SSH `DISPATCHED` older than 15 min → `UNKNOWN`.
- `DISPATCHED` older than the request timeout + 15 s whose device is not
  online on this node → `UNKNOWN`.
- For devices online here with the capability: ask `operation_status` for
  `ACCEPTED`/`RUNNING`/`UNKNOWN`/stale `DISPATCHED` rows of the last 6 days
  (not in flight) and apply the answer (`never_seen` → `NOT_EXECUTED_PROVEN`
  with refund, `expired`/`error` leave it).

## Idempotency

- MCP: `_meta.idempotencyKey` (bound 24 h); otherwise the JSON-RPC id plus a
  sha256 of the params (bound 10 min).
- REST: `Idempotency-Key` header (bound 24 h).
- The key is bound to sha256(actor, device, action); a different request with
  the same key gets `idempotency_key_reused` (409). A repeat returns the stored
  result (`SUCCEEDED`) or the current state, and never consumes an approval.

## API

- `GET /api/operations?state=&deviceId=&limit=` (viewer; limit 1–200,
  default 50) → `{items: [{id, deviceId, deviceName, targetKind, actionKind,
  summary, state, error, requestedBy, createdAt, updatedAt, finishedAt}],
  observedAt}`.
- `GET /api/operations/:id` → `{item: {...same, result (operator and up),
  message}}`.
- MCP tool `operation_status {operation_id}`.
- Failed MCP calls carry `operation_id`, `state`, `message`; REST 422 bodies
  carry `operationId`, `operationState`, `message`.
- Audit: `operation.state` entries for `UNKNOWN`, `INTERRUPTED`,
  `NOT_EXECUTED_PROVEN`.

Tests: `crates/agent/src/operation_journal.rs` unit tests,
`gateway/src/operations.test.ts`, `gateway/test/operations-e2e.mjs`.
