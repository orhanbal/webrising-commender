# WeCommander — Infrastructure Operations Development Proposal
Date: 2026-12-10 | Revision: 0.1 | Status: PROPOSED — CLAUDE AUDIT / OWNER DECISION PENDING

## 1. Mandate and scope
Owner requested a development plan for human and AI-assisted remote server operations. Claude must first inspect actual implementation, distinguish existing/partial/missing capabilities, reconcile the current roadmap and recommend an ordered backlog. This proposal is not approval to implement, deploy, alter production or replace the canonical roadmap. Final prioritization is a joint owner/Claude decision, with this document as input. Preserve existing User Mode and Agent Mode, secure persistent remote control/MCP and Desktop Commander parity commitments; do not assume a product repositioning has been approved.

Canonical references: [README](../README.md), [master plan](WEBRISING_COMMENDER_MASTER_PLAN.md), [phase status](PHASE_STATUS.md), [security](../docs/SECURITY.md), [hybrid access](../docs/HYBRID_ACCESS.md). Review current HEAD, not merely those documents' dates. README describes a hosted service, native Rust agent, desktop apps and agentless Hybrid Access via SSH. Do not introduce self-hosting as a product edition or paid/external runtime dependencies without explicit decision.

## 2. Product objective
A user should be able to answer within seconds: Which devices are reachable? Which services/apps are healthy? What resource is saturated? What happened while away? What is the safest next action? Combine Monitor, Control, Diagnose and Automate; terminal/files remain first-class workflows. Primary audience hypothesis: developers, sysadmins, small DevOps teams, hosting operators, homelab and AI/GPU workstation operators. Validate demand; no measured adoption claim.

Design criteria (fixed for review): security and reliability are hard gates; operational frequency and incident impact; time-to-diagnosis; cross-platform coverage; reuse of existing capabilities; engineering/maintenance and hosted telemetry cost; competitive differentiation. Prefer small integrated capabilities over recreating Grafana, Coolify, Portainer or a database IDE.

## 3. Claude's mandatory audit (Gate R0)
1. Record audited branch, exact commit SHA, date, current CI/artifact evidence, active work and unresolved canonical gates. Read AGENTS/CLAUDE instructions if present, all active plans, protocol, agent, gateway, desktop/web UI, MCP tool schemas and tests.
2. For each ID below, identify actual code paths/symbols, API/MCP tool, UI exposure, platform coverage (Linux/Windows/macOS; native agent vs agentless SSH), permissions and test/runtime evidence. Do not mark a feature absent just because README omits it. Do not mark it done based on README or mocks alone.
3. Classify each: VERIFIED (implementation + relevant acceptance), IMPLEMENTED_UNVERIFIED, PARTIAL, MISSING, NOT_APPLICABLE, BLOCKED, or UNKNOWN. Separate implementation from production acceptance. Cite exact SHA/path/line, test/run and known limitations. Use UNKNOWN when evidence is unavailable; do not guess.
4. Identify overlapping roadmap work, duplicate implementations, regressions, dependencies and architecture alternatives. Reuse existing contracts/UI/collectors where possible. Audit active branches and avoid collisions.
5. Produce plans/INFRASTRUCTURE_OPERATIONS_AUDIT.md containing one row per ID with status, evidence, remaining work, dependency, estimated effort (S/M/L or ranges with assumptions), risks, suggested release and acceptance test. Provide ranked backlog and explicit keep/defer/reject reasons; report contradictions in this proposal.
6. Present recommendation to owner before implementation or canonical roadmap changes. After joint decision, update canonical plan/phase tracker and create scoped tasks with acceptance gates. No automatic implementation, production action or external deployment under this proposal.

### Preliminary documentation-only baseline (not a code audit)
README reports device presence/reconnect, system information, file operations/search, process list/execute/kill, persistent PTY/tasks, console, audit/approval/RBAC, agent-side allowlists, regional relay and Hybrid Access. PHASE_STATUS describes several implemented features with external acceptance pending. Master plan contains older pending containment, CAS/rollback, long soak, RBAC/audit and physical acceptance gates. Actual latest state must be verified. Never duplicate these capabilities or claim new metrics/services/container features missing merely from documentation.

## 4. Feature inventory and candidate sequence
R = reuse/check first; A = candidate first operational release; B = follow-on; C = advanced/defer. These are hypotheses, not final priorities. All implementation statuses remain UNKNOWN pending R0 except the documentation-only notes above.

| ID | Feature | Candidate | Minimum useful acceptance |
|---|---|---|---|
| INF-01 | Device inventory, grouping/tags, search/filter, presence, last seen, OS, hostname, agent version | R/A | List all authorized devices; distinguish offline/stale/unreachable/unknown; no cross-tenant leak |
| INF-02 | System detail and live CPU, memory, swap, disk filesystem usage, load, uptime | R/A | OS-correct units and semantics; sampling timestamp; no false zero on unavailable metrics |
| INF-03 | Network rates, interfaces, IP, latency, packet/error counters where available | A/B | Counter delta/reset handling; identify latency measurement endpoints |
| INF-04 | Fleet overview and device detail, alerts-first navigation | A | Identify offline/high-risk devices without opening each; quick route to relevant evidence |
| INF-05 | Process list, search, resource use, safe terminate | R/A | PID/start identity, ownership and existing approval constraints preserved |
| INF-06 | Persistent terminals, reconnect and background tasks | R | Existing PTY/task behavior remains intact; verify native/SSH coverage |
| INF-07 | Files: browse/edit/transfer/search, disk usage drilldown | R/A | Existing roots and safe edit semantics; bounded scans; no bypass or unsafe archive extraction |
| INF-08 | Service discovery/status and logs (systemd, Windows SCM, macOS launchd as appropriate) | A | Distinguish active/failed/disabled/unknown; no service name injection; restart only via policy |
| INF-09 | Docker container inventory, status/health, resource stats and logs | A | Optional engine detection, stopped/unhealthy distinct, no privilege escalation; native/SSH policy enforced |
| INF-10 | Docker start/stop/restart, images/volumes/networks inventory | A/B | Exact target, explicit approvals for risky writes, confirm result; destructive prune/delete excluded by default |
| INF-11 | System/application/container logs, filters, tail and bounded history | A | Source/timestamp, redaction, byte/time caps, no unauthorized paths, no unbounded streaming |
| INF-12 | Alerts: resource thresholds, offline, failed services/container health | A | Deduplication, hysteresis, recovery, stale/unknown handling; notification rate caps |
| INF-13 | Host reboot/shutdown and controlled restart operations | R/A | Exact device confirmation; OS support; reconnect verification; no false success |
| INF-14 | GPU, VRAM, temperature, GPU processes where available | B | Vendor/capability detection, unsupported clearly indicated; no mandatory GPU dependency |
| INF-15 | Historical metric charts, incident timeline, activity history | B | Tenant isolation, bounded retention/rollups, time range and gap handling; separate audit vs telemetry |
| INF-16 | App/endpoint health checks: HTTP(S), TCP, response time, status, TLS expiry | B | Distinguish internal vs external observation; SSRF controls, TLS verify, no secret leakage |
| INF-17 | Network diagnostics, listening ports, connection inventory and firewall read-only | B | Scope and authorization; bounded output, no implicit external scans |
| INF-18 | Deploy visibility and optional Coolify/Compose integrations | B/C | Discover only authorized endpoints; reuse provider integration; no duplicate deployment engine |
| INF-19 | Database availability/connections/basic health/backup status for supported engines | B/C | Read-only least-privilege connector; no automatic SQL write or data browsing by default |
| INF-20 | Security overview: failed logins, users/roles, OS updates, cert expiry | B | Platform-aware capabilities; protect identities and logs; no unsupported compliance claims |
| INF-21 | Cron/scheduled tasks inventory and authorized automation controls | B/C | Next run/time zone, audit trail, bounded execution, existing task lifecycle reuse |
| INF-22 | AI incident diagnosis across metrics/events/logs/processes | B | Evidence citations and timestamps, confidence/unknowns, read-only first, no fabricated cause |
| INF-23 | AI remediation proposal, approval, execution and verification | C | Dry run where possible, exact target/params, idempotency or no automatic retries, post-check, rollback plan or explicit irreversible warning |
| INF-24 | Notification routing, preferences and incident lifecycle | B | Owner/member scopes, dedupe, mute/maintenance windows, recovery; no credential/secret in payload |
| INF-25 | Optional image/volume/network mutation, database administration, firewall writes, OS package updates | C | Separate threat model and owner decision; exclude from initial scope |

## 5. Proposed UX (subject to R0 and owner review)
Default User Mode overview: fleet count, reachable/unreachable/stale, open alerts, device table with name/group/OS, CPU/RAM/disk, status and last seen. Show actionable alerts prominently; healthy systems compact. Device detail: status/uptime, timestamped current metrics, resource drilldown, service/container health, recent logs/events; quick Terminal, Files, Processes, Services, Docker, Logs. Hide unsupported actions or show why disabled. Provide keyboard navigation, search, compact density and responsive layouts. Keep terminal-first access possible for power users; avoid forced dashboard detours.
Suggested navigation: Overview, Devices, Alerts; contextual Terminal, Files, Processes, Services, Containers, Logs, Network; Activity, AI/MCP, Automations, Settings/Security. Avoid duplicating same view as global and device tabs unless useful. GPU visible only when supported. No pretend live metrics or illustrative values in production. Do not overload dashboard with all detail.
Agent Mode: typed structured read-only inspection tools first, reuse exact existing capabilities. A user may ask “Why is my API slow?” or “What filled the disk?” Agent gathers minimal scoped evidence, shows observations vs hypotheses and proposes safe next actions. No embedded LLM requirement; use existing connected AI/MCP clients unless separately approved.

## 6. Architecture, performance and security constraints
- Audit whether existing sysinfo/presence path supports telemetry; use a versioned capability contract and platform adapter. Agent vs SSH features must be explicitly differentiated. Never infer machine health from relay heartbeat alone.
- Prefer bounded on-demand snapshots and shared subscription/coalesced sampling; avoid one OS command per dashboard widget or per viewer. Proposed starting target: visible device refresh 5–10s, fleet summaries 15–30s, offline/stale based on existing heartbeat contract; benchmark and agree, not promises. Backpressure, caps, cancellation, per-tenant quotas, reconnect and jitter. No full fleet log streaming by default.
- Separate telemetry, alert events and authoritative audit data; decide retention, aggregation, storage and bandwidth cost by device count and plan. Test 1/10/100 devices using isolated fixtures; report p50/p95 UI and gateway latency, agent overhead, storage/day, egress and failure behavior. Agree budgets before release.
- Reuse gateway RBAC, native allowlists, tenant routing, exact-operation approvals and Safety Net policies. Do not weaken existing protections or expose Docker socket/root-equivalent access indiscriminately. Use least privilege, typed allowlisted operations, no shell interpolation of names, agent-side enforcement, secret redaction. SSH credentials remain protected; no inbound port requirement for native agents.
- AI treats logs/files/service metadata as untrusted data, not instructions; resist prompt injection; never exfiltrate credentials; require authorization for high-risk actions. No automatic destructive action by default. Preserve actual audit outcomes, correlation IDs and verified postconditions.
- Failure modes: offline vs stale, no permission vs missing dependency, unsupported OS, partial results, network partitions, clock skew, counter reset, PID reuse, command timeout, invalid names, large log output, malicious output, unauthorized tenant/device and disconnect during mutation. Return clear structured errors; no silent success.
- No production access for review; test on disposable infrastructure. Do not mark CI success without exact SHA evidence; existing physical device/real MCP and soak gates remain independent.

## 7. Release candidates (not a committed schedule)
R0 audit and joint decision. R1 foundation/reuse: metrics contract + fleet/device overview + existing terminal/files/process links + stale/permissions semantics; first delivery can be useful without history. R2 operational visibility: service/container inventory, logs, alerts, safe control where acceptance permits. R3 depth: GPU/network, history, endpoint health, incident context and read-only AI diagnosis. R4 controlled remediation/automation and selective integrations only if demand and safety justify. Existing critical security/reliability regressions take precedence; do not displace approved parity or release blockers silently. Claude may split, merge, reorder or reject candidates with evidence.

## 8. Definition of done and decision
Every approved task: documented typed contract, supported-platform/SSH matrix, UI + MCP exposure decision, RBAC/approval test, isolation/negative tests, reconnect/partial-failure semantics, bounded resource usage, exact-HEAD CI and relevant integration acceptance. Physical OS/client or deployment acceptance explicitly pending if unavailable. No mock-only claims, no broad refactor without justification.
Claude deliverable: audit matrix + dependency graph + ranked backlog (value/frequency, risk, effort, reuse, cost), recommendation on product scope, alternatives and risks, and explicit questions for owner. Use security/reliability as veto, not a weighted tradeoff. Owner and Claude jointly approve final sequence; update canonical plan only after that. This proposal's priority order is advisory, not an instruction to start coding.
