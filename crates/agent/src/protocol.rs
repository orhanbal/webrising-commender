use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
// One short-lived message per request; boxing the action buys nothing.
#[allow(clippy::large_enum_variant)]
pub enum GatewayMessage {
    Request {
        request_id: String,
        action: AgentAction,
        approval_token: Option<String>,
        start_paused: Option<bool>,
        undo_scope: Option<UndoScope>,
        /// B03: the gateway's operation id (UUIDv7) of an approved operation.
        /// The agent journals it before running and refuses a second copy.
        #[serde(default)]
        operation_id: Option<String>,
    },
    /// B03: what the operation journal knows of an operation; a never seen
    /// operation gets a tombstone first, so it can never run later.
    OperationStatus {
        request_id: String,
        operation_id: String,
    },
    Cancel {
        request_id: String,
    },
    SearchControl {
        request_id: String,
        paused: bool,
    },
    Ping {
        #[serde(rename = "timestamp")]
        _timestamp: String,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoScope {
    pub organization_id: String,
    pub actor: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SpreadsheetCellUpdate {
    pub cell: String,
    pub value: Value,
}

/// Who a command, task, terminal or file write runs as. Set only by the
/// gateway from the device's run_as setting, inside the signed action; the
/// agent also needs its own ceiling (privilege.rs). Absent means the service
/// user.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RunAs {
    Root,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AgentAction {
    SystemInfo,
    HealthSnapshot {
        top: Option<usize>,
    },
    /// Server management (Linux): the app's fixed scripts from `wc-server`.
    ServerOverview,
    ServerDiskUsage {
        path: Option<String>,
    },
    ServerCleanupScan,
    ServerCleanupRun {
        ids: Vec<String>,
    },
    ServerProcesses,
    /// Systemd timers (system and the login user's) and cron entries, read-only.
    ServerTimersList,
    ServerProcessSignal {
        pid: u32,
        name: String,
        action: String,
        confirm_database: Option<bool>,
    },
    ServerRestartOwner {
        owner_kind: String,
        id: String,
    },
    /// Docker containers (Linux): every daemon, as `wc_server` finds them.
    DockerContainersList {
        daemon: Option<String>,
    },
    /// `container` is an id or name (or `ref@u<uid>`); `daemon` defaults
    /// to the one the container names, else `system` (see
    /// `wc_server::container_target`).
    DockerContainerLogs {
        daemon: Option<String>,
        container: String,
        tail: Option<usize>,
        since: Option<String>,
    },
    DockerContainerAction {
        daemon: Option<String>,
        container: String,
        action: String,
    },
    /// systemd services (Linux), Windows services (the SCM) or launchd
    /// daemons (macOS, the system domain), in the same shape: every system
    /// service with its state.
    ServiceList,
    /// Listening TCP and bound UDP sockets with their processes (read-only).
    ListeningPorts,
    /// The firewall's state (read-only).
    FirewallStatus,
    /// Reboot, updates, failed logins, SSH settings, administrators, the
    /// firewall and exposed ports, each ok/warn/critical/unknown (read-only).
    SecuritySummary,
    /// start, stop, restart, enable or disable one service; the services
    /// that keep the machine reachable and WECOMMANDER's own are refused.
    ServiceAction {
        unit: String,
        action: String,
    },
    /// Restart or shut down the machine after `delay_seconds` (0-300,
    /// default 5). `confirm_name` must equal the machine's hostname or
    /// `device_name`, the device name the gateway signed into the action.
    MachinePower {
        action: String,
        confirm_name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        device_name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delay_seconds: Option<u64>,
    },
    /// One read-only HTTP, TCP or TLS check from this machine (endpoint
    /// checks via device). The check's own kind travels as `check_kind`.
    EndpointCheck {
        check_kind: String,
        target: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        http: Option<crate::endpoint_ops::EndpointHttp>,
    },
    LogQuery {
        source: String,
        path: Option<String>,
        unit: Option<String>,
        since_minutes: Option<u64>,
        level: Option<String>,
        pattern: Option<String>,
        limit: Option<usize>,
    },
    PolicyInfo,
    /// P6b: moves a corrupt operation journal aside (`<name>.corrupt-<unix>`,
    /// the newest three kept) and starts a fresh one; refused while the
    /// journal is intact. High risk: a gateway-signed approval of a person's
    /// click in an app, never journaled itself (the journal is what is broken).
    OperationJournalReset,
    FsList {
        path: String,
    },
    FsStat {
        path: String,
    },
    FsRead {
        path: String,
        max_bytes: Option<usize>,
    },
    FsReadMultiple {
        paths: Vec<String>,
        max_bytes: Option<usize>,
    },
    FsReadLines {
        path: String,
        offset_lines: Option<i64>,
        limit_lines: Option<usize>,
    },
    ImageInspect {
        path: String,
    },
    DocxInspect {
        path: String,
    },
    DocxReadParagraphs {
        path: String,
        offset: Option<usize>,
        limit: Option<usize>,
    },
    DocxReadTable {
        path: String,
        table_index: usize,
        offset_rows: Option<usize>,
        limit_rows: Option<usize>,
    },
    PdfRead {
        path: String,
        start_page: Option<i64>,
        page_count: Option<u32>,
    },
    XlsxInspect {
        path: String,
    },
    XlsxReadRange {
        path: String,
        sheet: String,
        start_row: u32,
        start_column: u32,
        row_count: u32,
        column_count: u32,
    },
    XlsxFind {
        path: String,
        sheet: Option<String>,
        query: String,
        case_sensitive: Option<bool>,
        max_results: Option<usize>,
    },
    XlsxWriteCells {
        path: String,
        output_path: String,
        sheet: String,
        updates: Vec<SpreadsheetCellUpdate>,
        expected_sha256: Option<String>,
    },
    FsWrite {
        path: String,
        content_base64: String,
        create_parents: Option<bool>,
        expected_sha256: Option<String>,
        with_undo: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_as: Option<RunAs>,
    },
    FsAppend {
        path: String,
        content_base64: String,
        expected_sha256: Option<String>,
        with_undo: Option<bool>,
    },
    FsMkdir {
        path: String,
        recursive: Option<bool>,
    },
    FsDelete {
        path: String,
        recursive: Option<bool>,
        /// Delete a regular file only if its content still has this SHA-256.
        expected_sha256: Option<String>,
    },
    FsMove {
        source: String,
        destination: String,
    },
    FsTree {
        path: String,
        max_depth: Option<usize>,
        max_entries: Option<usize>,
    },
    FsSearch {
        path: String,
        query: String,
        case_sensitive: Option<bool>,
        max_results: Option<usize>,
        resume_checkpoint: Option<Value>,
    },
    TextSearch {
        path: String,
        query: String,
        case_sensitive: Option<bool>,
        max_results: Option<usize>,
        resume_checkpoint: Option<Value>,
    },
    FsReplace {
        path: String,
        search: String,
        replace: String,
        replace_all: Option<bool>,
        expected_sha256: Option<String>,
    },
    FsVersions {
        path: String,
    },
    FsUndo {
        path: String,
        undo_id: String,
        expected_sha256: String,
    },
    ProcessExec {
        command: String,
        cwd: Option<String>,
        timeout_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_as: Option<RunAs>,
    },
    ProcessList,
    ProcessKill {
        pid: u32,
        /// The start time the caller saw (process_list `startTime`): a PID
        /// reused by another program since then is refused.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_start_time: Option<u64>,
    },
    TaskStart {
        command: String,
        cwd: Option<String>,
        timeout_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_as: Option<RunAs>,
    },
    TaskStatus {
        task_id: String,
    },
    TaskCancel {
        task_id: String,
    },
    TaskList,
    TerminalStart {
        shell: Option<String>,
        cwd: Option<String>,
        cols: Option<u16>,
        rows: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_as: Option<RunAs>,
    },
    TerminalInput {
        session_id: String,
        data_base64: String,
    },
    TerminalRead {
        session_id: String,
        max_bytes: Option<usize>,
    },
    TerminalReadPage {
        session_id: String,
        offset_bytes: Option<i64>,
        max_bytes: Option<usize>,
    },
    TerminalResize {
        session_id: String,
        cols: u16,
        rows: u16,
    },
    TerminalStop {
        session_id: String,
    },
    TerminalList,
    /// Sandboxes (test environments, sandbox_ops.rs): forwarded to
    /// wecommander-sandboxd, which runs them as its own account in rootless
    /// Podman. Nothing runs on the machine itself.
    SandboxStorageCandidates,
    SandboxList,
    SandboxInspect {
        sandbox_id: String,
    },
    SandboxCreate {
        name: String,
        image: String,
        storage_root: String,
        limits: Option<SandboxLimits>,
        network: Option<String>,
    },
    SandboxStart {
        sandbox_id: String,
    },
    SandboxStop {
        sandbox_id: String,
    },
    SandboxExec {
        sandbox_id: String,
        command: String,
        timeout_secs: Option<u64>,
    },
    SandboxReset {
        sandbox_id: String,
    },
    SandboxDelete {
        sandbox_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SandboxLimits {
    pub cpus: f32,
    pub memory_mb: u32,
    pub disk_gb: u32,
    pub pids: u32,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AgentMessage {
    Hello {
        device_id: String,
        hostname: String,
        os: String,
        version: String,
        capabilities: Vec<String>,
        /// The machine allows root (ceiling + working sudo) or the agent is root.
        root_capable: bool,
        /// The agent process itself runs as root.
        agent_root: bool,
        /// B03/P6b: "ok" or "corrupt" (high-risk actions refused until reset).
        operation_journal: String,
        /// Salted SHA-256 of the OS machine id (machine_key.rs); absent when unreadable.
        #[serde(skip_serializing_if = "Option::is_none")]
        machine_key: Option<String>,
    },
    Heartbeat {
        timestamp: String,
    },
    SearchProgress {
        request_id: String,
        items: Vec<Value>,
        scanned_entries: usize,
        scanned_bytes: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        checkpoint: Option<Value>,
    },
    SearchControlAck {
        request_id: String,
        paused: bool,
    },
    /// B03: the operation is in the journal (on disk); it is about to run.
    OperationAccepted {
        request_id: String,
        operation_id: String,
    },
    /// B03: the operation has started.
    OperationRunning {
        request_id: String,
        operation_id: String,
    },
    /// B03: the answer to operation_status.
    OperationStatus {
        request_id: String,
        operation_id: String,
        /// never_seen | accepted | running | succeeded | failed | interrupted
        /// | expired; "error" when the journal could not answer (corrupt).
        state: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Result {
        request_id: String,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        data: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<AgentError>,
    },
}

#[derive(Debug, Serialize)]
pub struct AgentError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Risk {
    Low,
    Medium,
    High,
}

impl AgentAction {
    pub fn kind_name(&self) -> &'static str {
        match self {
            Self::SystemInfo => "system_info",
            Self::HealthSnapshot { .. } => "health_snapshot",
            Self::ServerOverview => "server_overview",
            Self::ServerDiskUsage { .. } => "server_disk_usage",
            Self::ServerCleanupScan => "server_cleanup_scan",
            Self::ServerCleanupRun { .. } => "server_cleanup_run",
            Self::ServerProcesses => "server_processes",
            Self::ServerTimersList => "server_timers_list",
            Self::ServerProcessSignal { .. } => "server_process_signal",
            Self::ServerRestartOwner { .. } => "server_restart_owner",
            Self::DockerContainersList { .. } => "docker_containers_list",
            Self::DockerContainerLogs { .. } => "docker_container_logs",
            Self::DockerContainerAction { .. } => "docker_container_action",
            Self::ServiceList => "service_list",
            Self::ListeningPorts => "listening_ports",
            Self::FirewallStatus => "firewall_status",
            Self::SecuritySummary => "security_summary",
            Self::ServiceAction { .. } => "service_action",
            Self::MachinePower { .. } => "machine_power",
            Self::EndpointCheck { .. } => "endpoint_check",
            Self::LogQuery { .. } => "log_query",
            Self::PolicyInfo => "policy_info",
            Self::OperationJournalReset => "operation_journal_reset",
            Self::FsList { .. } => "fs_list",
            Self::FsStat { .. } => "fs_stat",
            Self::FsRead { .. } => "fs_read",
            Self::FsReadMultiple { .. } => "fs_read_multiple",
            Self::FsReadLines { .. } => "fs_read_lines",
            Self::ImageInspect { .. } => "image_inspect",
            Self::DocxInspect { .. } => "docx_inspect",
            Self::DocxReadParagraphs { .. } => "docx_read_paragraphs",
            Self::DocxReadTable { .. } => "docx_read_table",
            Self::PdfRead { .. } => "pdf_read",
            Self::XlsxInspect { .. } => "xlsx_inspect",
            Self::XlsxReadRange { .. } => "xlsx_read_range",
            Self::XlsxWriteCells { .. } => "xlsx_write_cells",
            Self::XlsxFind { .. } => "xlsx_find",
            Self::FsWrite { .. } => "fs_write",
            Self::FsAppend { .. } => "fs_append",
            Self::FsMkdir { .. } => "fs_mkdir",
            Self::FsDelete { .. } => "fs_delete",
            Self::FsMove { .. } => "fs_move",
            Self::FsTree { .. } => "fs_tree",
            Self::FsSearch { .. } => "fs_search",
            Self::TextSearch { .. } => "text_search",
            Self::FsReplace { .. } => "fs_replace",
            Self::FsVersions { .. } => "fs_versions",
            Self::FsUndo { .. } => "fs_undo",
            Self::ProcessExec { .. } => "process_exec",
            Self::ProcessList => "process_list",
            Self::ProcessKill { .. } => "process_kill",
            Self::TaskStart { .. } => "task_start",
            Self::TaskStatus { .. } => "task_status",
            Self::TaskCancel { .. } => "task_cancel",
            Self::TaskList => "task_list",
            Self::TerminalStart { .. } => "terminal_start",
            Self::TerminalInput { .. } => "terminal_input",
            Self::TerminalRead { .. } => "terminal_read",
            Self::TerminalReadPage { .. } => "terminal_read_page",
            Self::TerminalResize { .. } => "terminal_resize",
            Self::TerminalStop { .. } => "terminal_stop",
            Self::TerminalList => "terminal_list",
            Self::SandboxStorageCandidates => "sandbox_storage_candidates",
            Self::SandboxList => "sandbox_list",
            Self::SandboxInspect { .. } => "sandbox_inspect",
            Self::SandboxCreate { .. } => "sandbox_create",
            Self::SandboxStart { .. } => "sandbox_start",
            Self::SandboxStop { .. } => "sandbox_stop",
            Self::SandboxExec { .. } => "sandbox_exec",
            Self::SandboxReset { .. } => "sandbox_reset",
            Self::SandboxDelete { .. } => "sandbox_delete",
        }
    }

    /// The gateway asked for this action to run as root.
    pub fn runs_as_root(&self) -> bool {
        matches!(
            self,
            Self::FsWrite {
                run_as: Some(RunAs::Root),
                ..
            } | Self::ProcessExec {
                run_as: Some(RunAs::Root),
                ..
            } | Self::TaskStart {
                run_as: Some(RunAs::Root),
                ..
            } | Self::TerminalStart {
                run_as: Some(RunAs::Root),
                ..
            }
        )
    }

    /// Sandboxes: list/inspect are low, start/stop medium (nothing changes
    /// on the machine), and create, exec, reset and delete high: a signed
    /// approval, which the gateway gives by itself for exec only when the
    /// sandbox's autonomy allows it (docs/WECOMMANDER_SANDBOX_P0.md §5.3).
    pub fn risk(&self) -> Risk {
        match self {
            Self::SystemInfo
            | Self::HealthSnapshot { .. }
            | Self::ServerOverview
            | Self::ServerDiskUsage { .. }
            | Self::ServerCleanupScan
            | Self::ServerProcesses
            | Self::ServerTimersList
            | Self::DockerContainersList { .. }
            | Self::DockerContainerLogs { .. }
            | Self::ServiceList
            | Self::ListeningPorts
            | Self::FirewallStatus
            | Self::SecuritySummary
            | Self::LogQuery { .. }
            | Self::EndpointCheck { .. }
            | Self::PolicyInfo
            | Self::FsList { .. }
            | Self::FsStat { .. }
            | Self::FsRead { .. }
            | Self::FsReadMultiple { .. }
            | Self::FsReadLines { .. }
            | Self::FsVersions { .. }
            | Self::ImageInspect { .. }
            | Self::DocxInspect { .. }
            | Self::DocxReadParagraphs { .. }
            | Self::DocxReadTable { .. }
            | Self::PdfRead { .. }
            | Self::XlsxInspect { .. }
            | Self::XlsxReadRange { .. }
            | Self::XlsxFind { .. }
            | Self::FsTree { .. }
            | Self::FsSearch { .. }
            | Self::TextSearch { .. }
            | Self::ProcessList
            | Self::TaskStatus { .. }
            | Self::TaskList
            | Self::TerminalRead { .. }
            | Self::TerminalReadPage { .. }
            | Self::TerminalList
            | Self::SandboxStorageCandidates
            | Self::SandboxList
            | Self::SandboxInspect { .. } => Risk::Low,

            Self::FsWrite { .. }
            | Self::XlsxWriteCells { .. }
            | Self::FsAppend { .. }
            | Self::FsMkdir { .. }
            | Self::FsMove { .. }
            | Self::FsReplace { .. }
            | Self::FsUndo { .. }
            | Self::TerminalResize { .. }
            | Self::SandboxStart { .. }
            | Self::SandboxStop { .. } => Risk::Medium,

            // Typing into a live shell runs whatever is typed: it needs the
            // same exact-payload approval as process_exec, checked here so a
            // request that skipped the gateway is refused too.
            // Server cleanup, signals and restarts run fixed commands as root;
            // starting, stopping or restarting a container, and changing a
            // systemd service, too.
            Self::TerminalInput { .. }
            | Self::ServerCleanupRun { .. }
            | Self::ServerProcessSignal { .. }
            | Self::ServerRestartOwner { .. }
            | Self::DockerContainerAction { .. }
            | Self::ServiceAction { .. }
            | Self::MachinePower { .. }
            | Self::OperationJournalReset
            | Self::FsDelete { .. }
            | Self::ProcessExec { .. }
            | Self::ProcessKill { .. }
            | Self::TaskStart { .. }
            | Self::TaskCancel { .. }
            | Self::TerminalStart { .. }
            | Self::TerminalStop { .. }
            | Self::SandboxCreate { .. }
            | Self::SandboxExec { .. }
            | Self::SandboxReset { .. }
            | Self::SandboxDelete { .. } => Risk::High,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn machine_power_reads_the_gateway_shape_and_needs_approval() {
        let a: AgentAction = serde_json::from_value(serde_json::json!({
            "kind": "machine_power", "action": "restart", "confirmName": "web-1",
            "deviceName": "web-1", "delaySeconds": 5
        }))
        .unwrap();
        assert_eq!(
            a,
            AgentAction::MachinePower {
                action: "restart".into(),
                confirm_name: "web-1".into(),
                device_name: Some("web-1".into()),
                delay_seconds: Some(5),
            }
        );
        assert_eq!(a.kind_name(), "machine_power");
        assert_eq!(a.risk(), Risk::High);
        // Round trip: what the approval token carries compares equal.
        let back: AgentAction = serde_json::from_value(serde_json::to_value(&a).unwrap()).unwrap();
        assert_eq!(back, a);
    }

    #[test]
    fn operation_journal_reset_is_high_risk() {
        let a: AgentAction =
            serde_json::from_value(serde_json::json!({ "kind": "operation_journal_reset" }))
                .unwrap();
        assert_eq!(a, AgentAction::OperationJournalReset);
        assert_eq!(a.kind_name(), "operation_journal_reset");
        assert_eq!(a.risk(), Risk::High);
    }
}
