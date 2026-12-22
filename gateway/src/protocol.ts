import { z } from "zod";
import { isNativeContentCheckpoint, isNativeFilenameCheckpoint } from "./search-checkpoint.js";

export type Risk = "low" | "medium" | "high";

export type AgentAction =
  | { kind: "system_info" }
  | { kind: "health_snapshot"; top?: number }
  | { kind: "server_overview" }
  | { kind: "server_disk_usage"; path?: string }
  | { kind: "server_cleanup_scan" }
  | { kind: "server_cleanup_run"; ids: string[] }
  | { kind: "server_processes" }
  | { kind: "server_timers_list" }
  | { kind: "server_process_signal"; pid: number; name: string; action: "reap" | "term" | "kill"; confirmDatabase?: boolean }
  | { kind: "server_restart_owner"; ownerKind: "container" | "service"; id: string }
  | { kind: "docker_containers_list"; daemon?: string }
  | { kind: "docker_container_logs"; daemon: string; container: string; tail?: number; since?: string }
  | { kind: "docker_container_action"; daemon: string; container: string; action: "start" | "stop" | "restart" }
  | { kind: "service_list" }
  // Network and security, read-only (P5c, network-security.ts).
  | { kind: "listening_ports" }
  | { kind: "firewall_status" }
  | { kind: "security_summary" }
  | { kind: "service_action"; unit: string; action: ServiceAction }
  | { kind: "machine_power"; action: "restart" | "shutdown"; confirmName: string; deviceName?: string; delaySeconds?: number }
  // Endpoint checks (P5b): the check's own kind travels as checkKind. Read-only.
  | { kind: "endpoint_check"; checkKind: "http" | "tcp" | "tls"; target: string; timeoutMs: number;
      http?: { method: "GET" | "HEAD"; expectStatus: "2xx" | "2xx-3xx" | number; contains?: string; followRedirects: boolean } }
  | { kind: "log_query"; source: "journal" | "eventlog" | "unifiedlog" | "file"; path?: string; unit?: string; sinceMinutes?: number; level?: "error" | "warning" | "info" | "debug"; pattern?: string; limit?: number }
  | { kind: "policy_info" }
  // P6b: a person's approved reset of a corrupt operation journal (app route only).
  | { kind: "operation_journal_reset" }
  | { kind: "fs_list"; path: string }
  | { kind: "fs_stat"; path: string }
  | { kind: "fs_read"; path: string; maxBytes?: number }
  | { kind: "fs_read_multiple"; paths: string[]; maxBytes?: number }
  | { kind: "fs_read_lines"; path: string; offsetLines?: number; limitLines?: number }
  | { kind: "image_inspect"; path: string }
  | { kind: "docx_inspect"; path: string }
  | { kind: "docx_read_paragraphs"; path: string; offset?: number; limit?: number }
  | { kind: "docx_read_table"; path: string; tableIndex: number; offsetRows?: number; limitRows?: number }
  | { kind: "pdf_read"; path: string; startPage?: number; pageCount?: number }
  | { kind: "xlsx_inspect"; path: string }
  | { kind: "xlsx_read_range"; path: string; sheet: string; startRow: number; startColumn: number; rowCount: number; columnCount: number }
  | { kind: "xlsx_write_cells"; path: string; outputPath: string; sheet: string; updates: Array<{ cell: string; value: string | number | boolean }>; expectedSha256?: string }
  | { kind: "xlsx_find"; path: string; sheet?: string; query: string; caseSensitive?: boolean; maxResults?: number }
  | { kind: "fs_write"; path: string; contentBase64: string; createParents?: boolean; expectedSha256?: string; withUndo?: boolean; runAs?: "root" }
  | { kind: "fs_append"; path: string; contentBase64: string; expectedSha256?: string; withUndo?: boolean }
  | { kind: "fs_mkdir"; path: string; recursive?: boolean }
  | { kind: "fs_delete"; path: string; recursive?: boolean; expectedSha256?: string }
  | { kind: "fs_move"; source: string; destination: string }
  | { kind: "fs_tree"; path: string; maxDepth?: number; maxEntries?: number }
  | { kind: "fs_search"; path: string; query: string; caseSensitive?: boolean; maxResults?: number; resumeCheckpoint?: unknown }
  | { kind: "text_search"; path: string; query: string; caseSensitive?: boolean; maxResults?: number; resumeCheckpoint?: unknown }
  | { kind: "fs_replace"; path: string; search: string; replace: string; replaceAll?: boolean; expectedSha256?: string }
  | { kind: "fs_versions"; path: string }
  | { kind: "fs_undo"; path: string; undoId: string; expectedSha256: string }
  | { kind: "process_exec"; command: string; cwd?: string; timeoutMs?: number; runAs?: "root" }
  | { kind: "process_list" }
  // Sandboxes (test environments, docs/WECOMMANDER_SANDBOX_P0.md): forwarded by the
  // agent to wecommander-sandboxd; nothing runs on the machine itself.
  | { kind: "sandbox_storage_candidates" }
  | { kind: "sandbox_list" }
  | { kind: "sandbox_inspect"; sandboxId: string }
  | { kind: "sandbox_create"; name: string; image: SandboxImage; storageRoot: string;
      limits?: { cpus: number; memoryMb: number; diskGb: number; pids: number }; network?: "none" | "packages" }
  | { kind: "sandbox_start"; sandboxId: string }
  | { kind: "sandbox_stop"; sandboxId: string }
  | { kind: "sandbox_exec"; sandboxId: string; command: string; timeoutSecs?: number }
  | { kind: "sandbox_reset"; sandboxId: string }
  | { kind: "sandbox_delete"; sandboxId: string }
  | { kind: "process_kill"; pid: number; expectedStartTime?: number }
  | { kind: "task_start"; command: string; cwd?: string; timeoutMs?: number; runAs?: "root" }
  | { kind: "task_status"; taskId: string }
  | { kind: "task_cancel"; taskId: string }
  | { kind: "task_list" }
  | { kind: "terminal_start"; shell?: string; cwd?: string; cols?: number; rows?: number; runAs?: "root" }
  | { kind: "terminal_input"; sessionId: string; dataBase64: string }
  | { kind: "terminal_read"; sessionId: string; maxBytes?: number }
  | { kind: "terminal_read_page"; sessionId: string; offsetBytes?: number; maxBytes?: number }
  | { kind: "terminal_resize"; sessionId: string; cols: number; rows: number }
  | { kind: "terminal_stop"; sessionId: string }
  | { kind: "terminal_list" };

const pathSchema = z.string().min(1).max(4096);
// Set only by the gateway from the device's run_as setting (never from tool
// arguments); the agent also needs its local root ceiling and a signed
// approval for it.
const runAsSchema = z.literal("root");
/** Actions that run as root when the device's run_as is root. */
export const ROOT_CAPABLE_ACTIONS: ReadonlySet<string> = new Set(["process_exec", "task_start", "terminal_start", "fs_write"]);
// Rust search budgets are measured in UTF-8 bytes (String::len), not JS
// UTF-16 code units. Reject multi-byte over-budget queries at the wire boundary.
const searchQuerySchema = (maxBytes: number) =>
  z.string().min(1).max(maxBytes).refine(
    query => Buffer.byteLength(query, "utf8") <= maxBytes,
    "search query exceeds UTF-8 byte budget",
  );
const sessionIdSchema = z.string().uuid();
// Docker daemons and containers, as crates/wc-server/src/containers.rs
// validates them: `system` or `u<uid>`; a container id or name that can never
// be read as an option or shell text.
export const dockerDaemonSchema = z.string().regex(/^(system|u[1-9][0-9]{0,9})$/);
export const dockerContainerSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
// docker logs --since: a duration (10m, 1h30m), a Unix time or an RFC 3339 date/time.
export const dockerSinceSchema = z.string().min(1).max(40).regex(
  /^(?:(?:[0-9]{1,6}(?:ns|us|ms|h|m|s)){1,4}|[0-9]{1,10}(?:\.[0-9]{1,9})?|[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,9})?)?(?:Z|[+-][0-9]{2}:[0-9]{2})?)?)$/,
);
export const DOCKER_LOG_LINES_MAX = 2000;
// systemd services, as crates/wc-server/src/services.rs validates a unit a
// change may name: letters, digits, @ . _ -, ending in .service, never a
// template (x@.service) or an option (-x). SSH targets are Linux: only these.
export const systemdServiceUnitSchema = z.string().min(9).max(255)
  .regex(/^[A-Za-z0-9@._][A-Za-z0-9@._-]*\.service$/)
  .refine((unit) => !unit.endsWith("@.service"), "a template unit cannot be changed");
// Windows services (the SCM) and macOS launchd labels, as
// crates/agent/src/windows_services.rs and macos_services.rs validate a
// name: letters, digits, _ . @ -, never an option (-x); a name ending in
// .service is a systemd unit and checked as one above.
export const windowsServiceNameSchema = z.string().min(1).max(256)
  .regex(/^[A-Za-z0-9_.@][A-Za-z0-9_.@-]*$/)
  .refine((name) => !name.endsWith(".service"), "a .service name is a systemd unit");
/** A Windows service name or a launchd label such as org.nginx.nginx (not
 *  a systemd unit): the same characters. */
export function isWindowsServiceName(name: string): boolean {
  return windowsServiceNameSchema.safeParse(name).success;
}
/** A service an agent device's service_action may name: a systemd unit
 *  (Linux), a Windows service name or a launchd label (macOS). The agent
 *  checks it again. */
export const serviceUnitSchema = z.union([systemdServiceUnitSchema, windowsServiceNameSchema]);
/** Services never started, stopped or changed from WECOMMANDER (the same
 *  list as wc_server::PROTECTED_SERVICES, plus WECOMMANDER's own). */
export const PROTECTED_SERVICES: readonly string[] = [
  "ssh.service", "sshd.service", "docker.service", "containerd.service", "dbus.service", "dbus-broker.service",
  "systemd-journald.service", "systemd-logind.service",
];
export function isProtectedService(unit: string): boolean {
  return PROTECTED_SERVICES.includes(unit) || unit.startsWith("wecommander");
}
/** Images wecommander-sandboxd allows (crates/sandboxd/src/spec.rs IMAGES). */
export const SANDBOX_IMAGES = ["generic-debian", "node-lts", "python", "rust"] as const;
export type SandboxImage = (typeof SANDBOX_IMAGES)[number];
const sandboxIdSchema = z.string().uuid();
/** Bounds match crates/sandboxd/src/spec.rs Limits::validate. */
export const sandboxLimitsSchema = z.object({
  cpus: z.number().min(0.25).max(16),
  memoryMb: z.number().int().min(256).max(65_536),
  diskGb: z.number().int().min(1).max(500),
  pids: z.number().int().min(32).max(8192),
}).strict();
export const SERVICE_ACTIONS = ["start", "stop", "restart", "enable", "disable"] as const;
export type ServiceAction = (typeof SERVICE_ACTIONS)[number];
// A unit for the journal (log_query): systemd's escapes (\x2d) and : allowed.
export const journalUnitSchema = z.string().min(1).max(256).regex(/^[A-Za-z0-9@._:\\-]+$/);
const timeoutSchema = z.number().int().min(100).max(24 * 60 * 60 * 1000);

export const agentActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("system_info") }).strict(),
  z.object({ kind: z.literal("health_snapshot"), top: z.number().int().min(1).max(20).optional() }).strict(),
  z.object({ kind: z.literal("server_overview") }).strict(),
  z.object({ kind: z.literal("server_disk_usage"), path: z.string().min(1).max(4096).regex(/^\/[^\n\0]*$/).optional() }).strict(),
  z.object({ kind: z.literal("server_cleanup_scan") }).strict(),
  z.object({ kind: z.literal("server_cleanup_run"), ids: z.array(z.string().regex(/^[a-z-]{2,40}(@u[0-9]{1,10})?$/)).min(1).max(20) }).strict(),
  z.object({ kind: z.literal("server_processes") }).strict(),
  z.object({ kind: z.literal("server_timers_list") }).strict(),
  z.object({
    kind: z.literal("server_process_signal"), pid: z.number().int().min(2).max(4194304),
    name: z.string().min(1).max(64).regex(/^[^\n\0]+$/), action: z.enum(["reap", "term", "kill"]), confirmDatabase: z.boolean().optional(),
  }).strict(),
  z.object({ kind: z.literal("server_restart_owner"), ownerKind: z.enum(["container", "service"]), id: z.string().min(1).max(256).regex(/^[A-Za-z0-9@._-]+$/) }).strict(),
  z.object({ kind: z.literal("docker_containers_list"), daemon: dockerDaemonSchema.optional() }).strict(),
  z.object({
    kind: z.literal("docker_container_logs"), daemon: dockerDaemonSchema, container: dockerContainerSchema,
    tail: z.number().int().min(1).max(DOCKER_LOG_LINES_MAX).optional(), since: dockerSinceSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal("docker_container_action"), daemon: dockerDaemonSchema, container: dockerContainerSchema,
    action: z.enum(["start", "stop", "restart"]),
  }).strict(),
  z.object({ kind: z.literal("service_list") }).strict(),
  z.object({ kind: z.literal("listening_ports") }).strict(),
  z.object({ kind: z.literal("firewall_status") }).strict(),
  z.object({ kind: z.literal("security_summary") }).strict(),
  z.object({ kind: z.literal("service_action"), unit: serviceUnitSchema, action: z.enum(SERVICE_ACTIONS) }).strict(),
  z.object({
    kind: z.literal("machine_power"), action: z.enum(["restart", "shutdown"]),
    confirmName: z.string().min(1).max(255).regex(/^[^\n\r\0]+$/),
    deviceName: z.string().min(1).max(255).regex(/^[^\n\r\0]+$/).optional(),
    delaySeconds: z.number().int().min(0).max(300).optional(),
  }).strict(),
  z.object({
    kind: z.literal("endpoint_check"), checkKind: z.enum(["http", "tcp", "tls"]),
    target: z.string().min(1).max(2048).regex(/^[^\s\0]+$/),
    timeoutMs: z.number().int().min(1000).max(30_000),
    http: z.object({
      method: z.enum(["GET", "HEAD"]),
      expectStatus: z.union([z.enum(["2xx", "2xx-3xx"]), z.number().int().min(100).max(599)]),
      contains: z.string().max(200).optional(),
      followRedirects: z.boolean(),
    }).strict().optional(),
  }).strict(),
  z.object({
    kind: z.literal("log_query"), source: z.enum(["journal", "eventlog", "unifiedlog", "file"]), path: pathSchema.optional(),
    unit: journalUnitSchema.optional(),
    sinceMinutes: z.number().int().min(1).max(10080).optional(),
    level: z.enum(["error", "warning", "info", "debug"]).optional(),
    pattern: z.string().max(512).optional(), limit: z.number().int().min(1).max(1000).optional(),
  }).strict(),
  z.object({ kind: z.literal("policy_info") }).strict(),
  z.object({ kind: z.literal("operation_journal_reset") }).strict(),
  z.object({ kind: z.literal("fs_list"), path: pathSchema }).strict(),
  z.object({ kind: z.literal("fs_stat"), path: pathSchema }).strict(),
  z.object({
    kind: z.literal("fs_read"),
    path: pathSchema,
    maxBytes: z.number().int().min(1).max(4 * 1024 * 1024).optional(),
  }).strict(),
  z.object({
    kind: z.literal("fs_read_multiple"),
    paths: z.array(pathSchema).min(1).max(10),
    maxBytes: z.number().int().min(1).max(64 * 1024).optional(),
  }).strict(),
  z.object({
    kind: z.literal("fs_read_lines"),
    path: pathSchema,
    offsetLines: z.number().int().safe().min(-2_147_483_648).max(2_147_483_647).optional(),
    limitLines: z.number().int().min(1).max(1000).optional(),
  }).strict(),
  z.object({ kind: z.literal("image_inspect"), path: pathSchema }).strict(),
  z.object({ kind: z.literal("docx_inspect"), path: pathSchema }).strict(),
  z.object({
    kind: z.literal("docx_read_paragraphs"),
    path: pathSchema,
    offset: z.number().int().min(0).max(1_000_000).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }).strict(),
  z.object({
    kind: z.literal("docx_read_table"),
    path: pathSchema,
    tableIndex: z.number().int().min(0).max(10_000),
    offsetRows: z.number().int().min(0).max(1_000_000).optional(),
    limitRows: z.number().int().min(1).max(50).optional(),
  }).strict(),
  z.object({
    kind: z.literal("pdf_read"),
    path: pathSchema,
    startPage: z.number().int().min(-1_000_000).max(1_000_000).refine((v) => v !== 0, "startPage is 1-based or negative").optional(),
    pageCount: z.number().int().min(1).max(20).optional(),
  }).strict(),
  z.object({ kind: z.literal("xlsx_inspect"), path: pathSchema }).strict(),
  z.object({
    kind: z.literal("xlsx_read_range"),
    path: pathSchema,
    sheet: z.string().min(1).max(255),
    startRow: z.number().int().min(1).max(1_048_576),
    startColumn: z.number().int().min(1).max(16_384),
    rowCount: z.number().int().min(1).max(50),
    columnCount: z.number().int().min(1).max(20),
  }).strict(),
  z.object({
    kind: z.literal("xlsx_find"),
    path: pathSchema,
    sheet: z.string().min(1).max(255).optional(),
    query: z.string().min(1).max(1024),
    caseSensitive: z.boolean().optional(),
    maxResults: z.number().int().min(1).max(100).optional(),
  }).strict(),
  z.object({
    kind: z.literal("xlsx_write_cells"),
    path: pathSchema,
    outputPath: pathSchema,
    sheet: z.string().min(1).max(255),
    updates: z.array(z.object({
      cell: z.string().regex(/^[A-Z]{1,3}[1-9][0-9]{0,6}$/),
      value: z.union([z.string().max(8192), z.number().finite(), z.boolean()]),
    }).strict()).min(1).max(100),
    expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  }).strict(),
  z.object({
    kind: z.literal("fs_write"),
    path: pathSchema,
    contentBase64: z.string().max(12 * 1024 * 1024),
    createParents: z.boolean().optional(),
    expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
    withUndo: z.boolean().optional(),
    runAs: runAsSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal("fs_append"),
    path: pathSchema,
    contentBase64: z.string().max(12 * 1024 * 1024),
    expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
    withUndo: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal("fs_mkdir"),
    path: pathSchema,
    recursive: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal("fs_delete"),
    path: pathSchema,
    recursive: z.boolean().optional(),
    expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  }).strict(),
  z.object({
    kind: z.literal("fs_move"),
    source: pathSchema,
    destination: pathSchema,
  }).strict(),
  z.object({
    kind: z.literal("fs_tree"),
    path: pathSchema,
    maxDepth: z.number().int().min(0).max(20).optional(),
    maxEntries: z.number().int().min(1).max(5000).optional(),
  }).strict(),
  z.object({
    kind: z.literal("fs_search"),
    path: pathSchema,
    query: searchQuerySchema(1024),
    caseSensitive: z.boolean().optional(),
    maxResults: z.number().int().min(1).max(500).optional(),
    resumeCheckpoint: z.unknown().refine(isNativeFilenameCheckpoint).optional(),
  }).strict(),
  z.object({
    kind: z.literal("text_search"),
    path: pathSchema,
    query: searchQuerySchema(4096),
    caseSensitive: z.boolean().optional(),
    maxResults: z.number().int().min(1).max(500).optional(),
    resumeCheckpoint: z.unknown().refine(isNativeContentCheckpoint).optional(),
  }).strict(),
  z.object({
    kind: z.literal("fs_replace"),
    path: pathSchema,
    search: z.string().min(1).max(256 * 1024),
    replace: z.string().max(1024 * 1024),
    replaceAll: z.boolean().optional(),
    expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  }).strict(),
  z.object({ kind: z.literal("fs_versions"), path: pathSchema }).strict(),
  z.object({
    kind: z.literal("fs_undo"),
    path: pathSchema,
    undoId: z.string().uuid(),
    expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
  }).strict(),
  z.object({
    kind: z.literal("process_exec"),
    command: z.string().min(1).max(32_000),
    cwd: pathSchema.optional(),
    timeoutMs: timeoutSchema.optional(),
    runAs: runAsSchema.optional(),
  }).strict(),
  z.object({ kind: z.literal("process_list") }).strict(),
  z.object({
    kind: z.literal("process_kill"),
    pid: z.number().int().positive(),
    expectedStartTime: z.number().int().positive().optional(),
  }).strict(),
  z.object({
    kind: z.literal("task_start"),
    command: z.string().min(1).max(32_000),
    cwd: pathSchema.optional(),
    timeoutMs: timeoutSchema.optional(),
    runAs: runAsSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal("task_status"),
    taskId: z.string().uuid(),
  }).strict(),
  z.object({
    kind: z.literal("task_cancel"),
    taskId: z.string().uuid(),
  }).strict(),
  z.object({ kind: z.literal("task_list") }).strict(),
  z.object({
    kind: z.literal("terminal_start"),
    shell: z.string().min(1).max(1024).optional(),
    cwd: pathSchema.optional(),
    cols: z.number().int().min(10).max(500).optional(),
    rows: z.number().int().min(5).max(300).optional(),
    runAs: runAsSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal("terminal_input"),
    sessionId: sessionIdSchema,
    dataBase64: z.string().max(512 * 1024),
  }).strict(),
  z.object({
    kind: z.literal("terminal_read"),
    sessionId: sessionIdSchema,
    maxBytes: z.number().int().min(1).max(256 * 1024).optional(),
  }).strict(),
  z.object({
    kind: z.literal("terminal_read_page"),
    sessionId: sessionIdSchema,
    offsetBytes: z.number().int().safe().min(-1_048_576).optional(),
    maxBytes: z.number().int().min(1).max(256 * 1024).optional(),
  }).strict(),
  z.object({
    kind: z.literal("terminal_resize"),
    sessionId: sessionIdSchema,
    cols: z.number().int().min(10).max(500),
    rows: z.number().int().min(5).max(300),
  }).strict(),
  z.object({
    kind: z.literal("terminal_stop"),
    sessionId: sessionIdSchema,
  }).strict(),
  z.object({ kind: z.literal("terminal_list") }).strict(),
  z.object({ kind: z.literal("sandbox_storage_candidates") }).strict(),
  z.object({ kind: z.literal("sandbox_list") }).strict(),
  z.object({ kind: z.literal("sandbox_inspect"), sandboxId: sandboxIdSchema }).strict(),
  z.object({
    kind: z.literal("sandbox_create"),
    name: z.string().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/),
    image: z.enum(SANDBOX_IMAGES),
    storageRoot: z.string().min(2).max(4096).regex(/^\/[^\n\0]*$/),
    limits: sandboxLimitsSchema.optional(),
    network: z.enum(["none", "packages"]).optional(),
  }).strict(),
  z.object({ kind: z.literal("sandbox_start"), sandboxId: sandboxIdSchema }).strict(),
  z.object({ kind: z.literal("sandbox_stop"), sandboxId: sandboxIdSchema }).strict(),
  z.object({
    kind: z.literal("sandbox_exec"), sandboxId: sandboxIdSchema,
    command: z.string().min(1).max(32_000).regex(/^[^\0]+$/),
    timeoutSecs: z.number().int().min(1).max(3600).optional(),
  }).strict(),
  z.object({ kind: z.literal("sandbox_reset"), sandboxId: sandboxIdSchema }).strict(),
  z.object({ kind: z.literal("sandbox_delete"), sandboxId: sandboxIdSchema }).strict(),
]);

export function parseAgentAction(value: unknown): AgentAction {
  return agentActionSchema.parse(value) as AgentAction;
}

export type UndoScope = { organizationId: string; actor: string };

export type GatewayMessage =
  | { type: "request"; requestId: string; action: AgentAction; approvalToken?: string | null; startPaused?: boolean; undoScope?: UndoScope;
      /** B03: the approved operation's id (UUIDv7); agents with the `operations` capability journal it first. */
      operationId?: string }
  /** B03: what the agent's operation journal knows (a never seen one is tombstoned). */
  | { type: "operation_status"; requestId: string; operationId: string }
  | { type: "cancel"; requestId: string }
  | { type: "search_control"; requestId: string; paused: boolean }
  | { type: "ping"; timestamp: string };

export type SearchProgress = {
  items: unknown[];
  scannedEntries: number;
  scannedBytes: number;
  /** Untrusted until isNativeFilenameCheckpoint validates the payload. */
  checkpoint?: unknown;
};

export type AgentMessage =
  | {
      type: "hello";
      deviceId: string;
      hostname: string;
      os: string;
      version: string;
      capabilities: string[];
      /** Agent 2026.11+: the machine allows root (sudoers drop-in) and sudo works. */
      rootCapable?: boolean;
      /** The agent process itself runs as root/SYSTEM. */
      agentRoot?: boolean;
      /** B03/P6b: the operation journal's health (absent on older agents). */
      operationJournal?: string;
      /** Salted SHA-256 of the OS machine id (device-identity.ts); absent on older agents or when unreadable. */
      machineKey?: string;
    }
  | { type: "heartbeat"; timestamp: string }
  | { type: "search_control_ack"; requestId: string; paused: boolean }
  | { type: "search_progress"; requestId: string; items: unknown[]; scannedEntries: number; scannedBytes: number; checkpoint?: unknown }
  /** B03: the operation is in the agent's journal and about to run / has started. */
  | { type: "operation_accepted"; requestId: string; operationId: string }
  | { type: "operation_running"; requestId: string; operationId: string }
  | { type: "operation_status"; requestId: string; operationId: string; state: string; result?: unknown; error?: string }
  | { type: "result"; requestId: string; ok: true; data: unknown }
  | { type: "result"; requestId: string; ok: false; error: { code: string; message: string } };

export function actionRisk(kind: AgentAction["kind"] | string): Risk {
  switch (kind) {
    case "system_info":
    case "health_snapshot":
    case "server_overview":
    case "server_disk_usage":
    case "server_cleanup_scan":
    case "server_processes":
    case "server_timers_list":
    case "docker_containers_list":
    case "docker_container_logs":
    case "service_list":
    // Listening ports, the firewall and the security summary (P5c).
    case "listening_ports":
    case "firewall_status":
    case "security_summary":
    case "log_query":
    // A read-only network check from the device (endpoint checks, P5b).
    case "endpoint_check":
    case "policy_info":
    case "fs_list":
    case "fs_stat":
    case "fs_read":
    case "fs_read_multiple":
    case "fs_read_lines":
    case "fs_versions":
    case "image_inspect":
    case "docx_inspect":
    case "docx_read_paragraphs":
    case "docx_read_table":
    case "pdf_read":
    case "xlsx_inspect":
    case "xlsx_read_range":
    case "xlsx_find":
    case "fs_tree":
    case "fs_search":
    case "text_search":
    case "process_list":
    case "task_status":
    case "task_list":
    case "terminal_read":
    case "terminal_read_page":
    case "terminal_list":
    // Sandboxes: reading their list and state.
    case "sandbox_storage_candidates":
    case "sandbox_list":
    case "sandbox_inspect":
      return "low";
    case "fs_write":
    case "xlsx_write_cells":
    case "fs_append":
    case "fs_mkdir":
    case "fs_move":
    case "fs_replace":
    case "fs_undo":
    case "terminal_resize":
    // Starting or stopping a sandbox changes nothing on the machine.
    case "sandbox_start":
    case "sandbox_stop":
      return "medium";
    // Typing into a live shell runs whatever is typed: an AI writing to a PTY
    // needs the same exact-payload human approval as process_exec.
    case "terminal_input":
    // Server management changes run fixed commands as root (cleanup, a
    // signal, a restart): the same human approval as process_exec.
    case "server_cleanup_run":
    case "server_process_signal":
    case "server_restart_owner":
    // Starting, stopping or restarting a container: approval unless the
    // device is on full trust (docs/AI_PERMISSIONS.md).
    case "docker_container_action":
    // Starting, stopping, restarting, enabling or disabling a systemd
    // service: the same, and never allowlisted.
    case "service_action":
    // Restarting or shutting down the machine: a human approval on every
    // call, never automatic (mcp.ts ALWAYS_APPROVE).
    case "machine_power":
    // Resetting a corrupt operation journal (P6b): a person's click in an app only.
    case "operation_journal_reset":
    case "fs_delete":
    case "process_exec":
    case "process_kill":
    case "task_start":
    case "task_cancel":
    case "terminal_start":
    case "terminal_stop":
    // A command inside a sandbox, and making, resetting or deleting one: a
    // signed approval, given by the gateway itself only when the sandbox's
    // autonomy allows commands inside it (P0 §5.3); create/reset/delete always ask.
    case "sandbox_create":
    case "sandbox_exec":
    case "sandbox_reset":
    case "sandbox_delete":
      return "high";
    default:
      throw new Error(`unknown agent action: ${kind}`);
  }
}
