use crate::{
    approval,
    config::DeviceCapabilities,
    docx_ops, fs_ops, image_ops, pdf_ops,
    policy::PathPolicy,
    process_ops,
    protocol::{AgentAction, Risk, UndoScope},
    spreadsheet_ops, system_ops,
    task_manager::TaskManager,
    terminal::TerminalManager,
};
use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use std::sync::{atomic::AtomicBool, Arc};
use tokio::sync::mpsc;

pub struct ExecutionContext<'a> {
    pub policy: &'a PathPolicy,
    pub terminals: &'a TerminalManager,
    pub tasks: &'a TaskManager,
    pub approval_token: Option<&'a str>,
    pub approval_key: &'a str,
    pub device_id: &'a str,
    pub undo_scope: Option<&'a UndoScope>,
    pub cancelled: Arc<AtomicBool>,
    pub paused: Arc<AtomicBool>,
    pub search_progress: Option<mpsc::Sender<Value>>,
    pub capabilities: DeviceCapabilities,
    /// B03: `authorize` already ran for this action (the operation journal
    /// path verifies the approval before journaling); do not verify again.
    pub pre_authorized: bool,
}

/// Device-local capability check. Runs before approval verification so a
/// disabled capability is refused even with a valid human approval.
pub fn enforce_capabilities(capabilities: DeviceCapabilities, action: &AgentAction) -> Result<()> {
    let needs_commands = matches!(
        action,
        AgentAction::ProcessExec { .. }
            | AgentAction::ProcessKill { .. }
            | AgentAction::TaskStart { .. }
            | AgentAction::TerminalStart { .. }
            | AgentAction::TerminalInput { .. }
            | AgentAction::ServerCleanupRun { .. }
            | AgentAction::ServerProcessSignal { .. }
            | AgentAction::ServerRestartOwner { .. }
            | AgentAction::DockerContainerAction { .. }
            | AgentAction::ServiceAction { .. }
            | AgentAction::MachinePower { .. }
    );
    let needs_writes = matches!(
        action,
        AgentAction::FsWrite { .. }
            | AgentAction::FsAppend { .. }
            | AgentAction::FsMkdir { .. }
            | AgentAction::FsDelete { .. }
            | AgentAction::FsMove { .. }
            | AgentAction::FsReplace { .. }
            | AgentAction::FsUndo { .. }
            | AgentAction::XlsxWriteCells { .. }
    );
    if (matches!(action, AgentAction::LogQuery { source, .. } if source == "journal" || source == "eventlog" || source == "unifiedlog")
        || matches!(action, AgentAction::DockerContainerLogs { .. }))
        && !capabilities.system_logs
    {
        return Err(anyhow!(
            "device_policy_denied: system log reading is disabled on this device"
        ));
    }
    if needs_commands && !capabilities.commands {
        return Err(anyhow!(
            "device_policy_denied: command execution is disabled on this device"
        ));
    }
    if needs_writes && !capabilities.file_writes {
        return Err(anyhow!(
            "device_policy_denied: file writes are disabled on this device"
        ));
    }
    Ok(())
}

/// Actions whose output may carry secrets from the system (not file reads,
/// whose exact content editing tools rely on).
fn output_is_redacted(action: &AgentAction) -> bool {
    matches!(
        action,
        AgentAction::ProcessExec { .. }
            | AgentAction::ProcessList
            | AgentAction::LogQuery { .. }
            | AgentAction::ServerProcesses
            | AgentAction::ServerTimersList
            | AgentAction::SecuritySummary
            | AgentAction::FirewallStatus
            | AgentAction::DockerContainerLogs { .. }
            | AgentAction::TaskStatus { .. }
            | AgentAction::TerminalRead { .. }
            | AgentAction::TerminalReadPage { .. }
            | AgentAction::SandboxExec { .. }
    )
}

/// Everything that must hold before an action runs: device-local
/// capabilities, the root ceiling, and for a high-risk or root action an
/// intact operation journal (B03, fail closed) and a gateway-signed approval
/// of exactly this action, whose nonce is returned (recorded as used).
pub fn authorize(
    capabilities: DeviceCapabilities,
    approval_token: Option<&str>,
    approval_key: &str,
    device_id: &str,
    action: &AgentAction,
) -> Result<Option<String>> {
    enforce_capabilities(capabilities, action)?;
    // Run as root: the machine owner's ceiling first (privilege.rs), then a
    // gateway-signed approval of this exact root action, whatever its risk.
    let as_root = action.runs_as_root();
    if as_root {
        crate::privilege::ensure_root_allowed(capabilities)?;
    }
    if action.risk() == Risk::High || as_root {
        // The reset is the one high-risk action a corrupt journal must not
        // refuse: it is what repairs it (still a one-use signed approval).
        if !matches!(action, AgentAction::OperationJournalReset) {
            crate::operation_journal::ensure_healthy(device_id)?;
        }
        let token = approval_token
            .ok_or_else(|| anyhow!("approval token required for high-risk action"))?;
        return approval::verify(token, approval_key, device_id, action).map(Some);
    }
    Ok(None)
}

pub async fn execute(context: ExecutionContext<'_>, action: AgentAction) -> Result<Value> {
    let redact = context.capabilities.redact_output && output_is_redacted(&action);
    let mut value = execute_unredacted(context, action).await?;
    if redact {
        let count = crate::redact::redact_value(&mut value);
        if count > 0 {
            if let Some(object) = value.as_object_mut() {
                object.insert("redactions".into(), serde_json::json!(count));
            }
        }
    }
    Ok(value)
}

async fn execute_unredacted(context: ExecutionContext<'_>, action: AgentAction) -> Result<Value> {
    let ExecutionContext {
        policy,
        terminals,
        tasks,
        approval_token,
        approval_key,
        device_id,
        undo_scope,
        cancelled,
        paused,
        search_progress,
        capabilities,
        pre_authorized,
    } = context;
    if !pre_authorized {
        authorize(
            capabilities,
            approval_token,
            approval_key,
            device_id,
            &action,
        )?;
    }

    // Only the authenticated Gateway sets this scope, never tool arguments.
    // Device identity is taken from the enrolled Agent configuration.
    let undo_key = undo_scope
        .map(|scope| {
            fs_ops::undo_scope_fingerprint(&scope.organization_id, &scope.actor, device_id)
        })
        .transpose()?;
    let require_undo_key = || {
        undo_key
            .as_deref()
            .ok_or_else(|| anyhow!("undo_scope_required"))
    };

    match action {
        AgentAction::SystemInfo => {
            #[allow(unused_mut)]
            let mut info = system_ops::info()?;
            // Whether admin actions work without the agent being elevated.
            #[cfg(windows)]
            {
                info["windowsHelper"] = json!(crate::windows_helper::available().await);
            }
            Ok(info)
        }
        AgentAction::LogQuery {
            source,
            path,
            unit,
            since_minutes,
            level,
            pattern,
            limit,
        } => {
            crate::log_ops::query(
                policy,
                crate::log_ops::Query {
                    source,
                    path,
                    unit,
                    since_minutes,
                    level,
                    pattern,
                    limit,
                },
            )
            .await
        }
        AgentAction::HealthSnapshot { top } => {
            tokio::task::spawn_blocking(move || system_ops::health_snapshot(top)).await?
        }
        AgentAction::ServerOverview
        | AgentAction::ServerDiskUsage { .. }
        | AgentAction::ServerCleanupScan
        | AgentAction::ServerCleanupRun { .. }
        | AgentAction::ServerProcesses
        | AgentAction::ServerTimersList
        | AgentAction::ServerProcessSignal { .. }
        | AgentAction::ServerRestartOwner { .. }
        | AgentAction::DockerContainersList { .. }
        | AgentAction::DockerContainerLogs { .. }
        | AgentAction::DockerContainerAction { .. }
        | AgentAction::ServiceList
        | AgentAction::ListeningPorts
        | AgentAction::FirewallStatus
        | AgentAction::SecuritySummary
        | AgentAction::ServiceAction { .. }
        | AgentAction::MachinePower { .. } => crate::server_ops::execute(action).await,
        AgentAction::EndpointCheck {
            check_kind,
            target,
            timeout_ms,
            http,
        } => crate::endpoint_ops::execute(&check_kind, &target, timeout_ms, http.as_ref()).await,
        AgentAction::PolicyInfo => Ok(serde_json::json!({
            // B03: "corrupt" means high-risk actions are refused (fail closed).
            "operationJournal": crate::operation_journal::health(device_id),
            "allowedRoots": policy.roots().iter().map(|p| p.to_string_lossy().into_owned()).collect::<Vec<_>>(),
            "agentMode": if !capabilities.commands && !capabilities.file_writes { "read_only" } else { "restricted" },
            "commandExecution": if capabilities.commands { "enabled" } else { "disabled" },
            "fileWrites": if capabilities.file_writes { "enabled" } else { "disabled" },
            "outputRedaction": if capabilities.redact_output { "enabled" } else { "disabled" },
            "systemLogs": if capabilities.system_logs { "enabled" } else { "disabled" },
            "maximumSingleReadBytes": 4 * 1024 * 1024,
            "maximumSingleWriteBytes": 8 * 1024 * 1024,
            "maximumTerminalBufferedBytes": 1024 * 1024
        })),
        AgentAction::OperationJournalReset => {
            let device = device_id.to_owned();
            tokio::task::spawn_blocking(move || crate::operation_journal::reset(&device)).await?
        }
        AgentAction::FsList { path } => fs_ops::list(policy, &path),
        AgentAction::FsStat { path } => fs_ops::stat(policy, &path),
        AgentAction::FsRead { path, max_bytes } => fs_ops::read(policy, &path, max_bytes),
        AgentAction::FsReadMultiple { paths, max_bytes } => {
            let policy = policy.clone();
            tokio::task::spawn_blocking(move || fs_ops::read_multiple(&policy, &paths, max_bytes))
                .await?
        }
        AgentAction::FsReadLines {
            path,
            offset_lines,
            limit_lines,
        } => fs_ops::read_lines(policy, &path, offset_lines, limit_lines),
        AgentAction::ImageInspect { path } => {
            let policy = policy.clone();
            tokio::task::spawn_blocking(move || image_ops::inspect(&policy, &path)).await?
        }
        AgentAction::DocxInspect { path } => {
            let policy = policy.clone();
            tokio::task::spawn_blocking(move || docx_ops::inspect(&policy, &path)).await?
        }
        AgentAction::DocxReadParagraphs {
            path,
            offset,
            limit,
        } => {
            let policy = policy.clone();
            tokio::task::spawn_blocking(move || {
                docx_ops::read_paragraphs(&policy, &path, offset.unwrap_or(0), limit.unwrap_or(50))
            })
            .await?
        }
        AgentAction::DocxReadTable {
            path,
            table_index,
            offset_rows,
            limit_rows,
        } => {
            let policy = policy.clone();
            tokio::task::spawn_blocking(move || {
                docx_ops::read_table(
                    &policy,
                    &path,
                    table_index,
                    offset_rows.unwrap_or(0),
                    limit_rows.unwrap_or(20),
                )
            })
            .await?
        }
        AgentAction::PdfRead {
            path,
            start_page,
            page_count,
        } => {
            let policy = policy.clone();
            tokio::task::spawn_blocking(move || {
                pdf_ops::read(
                    &policy,
                    &path,
                    start_page.unwrap_or(1),
                    page_count.unwrap_or(5),
                )
            })
            .await?
        }
        AgentAction::XlsxInspect { path } => {
            let policy = policy.clone();
            tokio::task::spawn_blocking(move || spreadsheet_ops::inspect(&policy, &path)).await?
        }
        AgentAction::XlsxReadRange {
            path,
            sheet,
            start_row,
            start_column,
            row_count,
            column_count,
        } => {
            let policy = policy.clone();
            tokio::task::spawn_blocking(move || {
                spreadsheet_ops::read_range(
                    &policy,
                    &path,
                    &sheet,
                    start_row,
                    start_column,
                    row_count,
                    column_count,
                )
            })
            .await?
        }
        AgentAction::XlsxFind {
            path,
            sheet,
            query,
            case_sensitive,
            max_results,
        } => {
            let policy = policy.clone();
            tokio::task::spawn_blocking(move || {
                spreadsheet_ops::find_cells(
                    &policy,
                    &path,
                    sheet.as_deref(),
                    &query,
                    case_sensitive.unwrap_or(false),
                    max_results.unwrap_or(50),
                )
            })
            .await?
        }
        AgentAction::XlsxWriteCells {
            path,
            output_path,
            sheet,
            updates,
            expected_sha256,
        } => {
            let policy = policy.clone();
            tokio::task::spawn_blocking(move || {
                spreadsheet_ops::write_cells(
                    &policy,
                    &path,
                    &output_path,
                    &sheet,
                    &updates,
                    expected_sha256.as_deref(),
                )
            })
            .await?
        }
        AgentAction::FsWrite {
            path,
            content_base64,
            create_parents,
            expected_sha256,
            with_undo,
            run_as,
        } => {
            let with_undo = with_undo.unwrap_or(false);
            let result = if with_undo {
                fs_ops::write_scoped(
                    policy,
                    &path,
                    &content_base64,
                    create_parents.unwrap_or(false),
                    expected_sha256.as_deref(),
                    true,
                    require_undo_key()?,
                )
            } else {
                fs_ops::write(
                    policy,
                    &path,
                    &content_base64,
                    create_parents.unwrap_or(false),
                    expected_sha256.as_deref(),
                    false,
                )
            };
            // As root: only what the service user may not write goes
            // through sudo, still inside the allowed folders.
            match result {
                Err(error)
                    if run_as.is_some()
                        && crate::privilege::needs_sudo()
                        && crate::privilege::is_permission_error(&error) =>
                {
                    #[cfg(unix)]
                    {
                        crate::privilege::write_file_as_root(
                            policy,
                            &path,
                            &content_base64,
                            create_parents.unwrap_or(false),
                            expected_sha256.as_deref(),
                        )
                        .await
                    }
                    #[cfg(not(unix))]
                    {
                        Err(error)
                    }
                }
                other => other,
            }
        }
        AgentAction::FsAppend {
            path,
            content_base64,
            expected_sha256,
            with_undo,
        } => {
            let with_undo = with_undo.unwrap_or(false);
            if with_undo {
                fs_ops::append_scoped(
                    policy,
                    &path,
                    &content_base64,
                    expected_sha256.as_deref(),
                    true,
                    require_undo_key()?,
                )
            } else {
                fs_ops::append(
                    policy,
                    &path,
                    &content_base64,
                    expected_sha256.as_deref(),
                    false,
                )
            }
        }
        AgentAction::FsMkdir { path, recursive } => {
            fs_ops::mkdir(policy, &path, recursive.unwrap_or(false))
        }
        AgentAction::FsDelete {
            path,
            recursive,
            expected_sha256,
        } => match expected_sha256 {
            Some(expected) => fs_ops::delete_if_unchanged(policy, &path, &expected),
            None => fs_ops::delete(policy, &path, recursive.unwrap_or(false)),
        },
        AgentAction::FsMove {
            source,
            destination,
        } => fs_ops::move_path(policy, &source, &destination),
        AgentAction::FsTree {
            path,
            max_depth,
            max_entries,
        } => fs_ops::tree(policy, &path, max_depth, max_entries),
        AgentAction::FsSearch {
            path,
            query,
            case_sensitive,
            max_results,
            resume_checkpoint,
        } => {
            let policy = policy.clone();
            tokio::task::spawn_blocking(move || {
                if let Some(sender) = search_progress {
                    let report =
                        move |items: &[Value],
                              scanned: usize,
                              bytes: u64,
                              checkpoint: Option<&Value>| {
                            let _ = sender.try_send(json!({
                                "items": items,
                                "scannedEntries": scanned,
                                "scannedBytes": bytes,
                                "checkpoint": checkpoint,
                            }));
                        };
                    fs_ops::search_cancellable_controlled(
                        &policy,
                        &path,
                        &query,
                        case_sensitive.unwrap_or(false),
                        max_results,
                        (&cancelled, &paused, resume_checkpoint.as_ref()),
                        &report,
                    )
                } else {
                    if resume_checkpoint.is_some() {
                        return Err(anyhow!("invalid_search_checkpoint"));
                    }
                    fs_ops::search_cancellable(
                        &policy,
                        &path,
                        &query,
                        case_sensitive.unwrap_or(false),
                        max_results,
                        &cancelled,
                    )
                }
            })
            .await?
        }
        AgentAction::TextSearch {
            path,
            query,
            case_sensitive,
            max_results,
            resume_checkpoint,
        } => {
            let policy = policy.clone();
            tokio::task::spawn_blocking(move || {
                if let Some(sender) = search_progress {
                    let report =
                        move |items: &[Value],
                              scanned: usize,
                              bytes: u64,
                              checkpoint: Option<&Value>| {
                            let _ = sender.try_send(json!({
                                "items": items,
                                "scannedEntries": scanned,
                                "scannedBytes": bytes,
                                "checkpoint": checkpoint,
                            }));
                        };
                    fs_ops::text_search_cancellable_controlled(
                        &policy,
                        &path,
                        &query,
                        case_sensitive.unwrap_or(false),
                        max_results,
                        (&cancelled, &paused, resume_checkpoint.as_ref()),
                        &report,
                    )
                } else {
                    if resume_checkpoint.is_some() {
                        return Err(anyhow!("invalid_search_checkpoint"));
                    }
                    fs_ops::text_search_cancellable(
                        &policy,
                        &path,
                        &query,
                        case_sensitive.unwrap_or(false),
                        max_results,
                        &cancelled,
                    )
                }
            })
            .await?
        }
        AgentAction::FsReplace {
            path,
            search,
            replace,
            replace_all,
            expected_sha256,
        } => fs_ops::replace_text_scoped(
            policy,
            &path,
            &search,
            &replace,
            replace_all.unwrap_or(false),
            expected_sha256.as_deref(),
            require_undo_key()?,
        ),
        AgentAction::FsVersions { path } => {
            fs_ops::versions_scoped(policy, &path, require_undo_key()?)
        }
        AgentAction::FsUndo {
            path,
            undo_id,
            expected_sha256,
        } => fs_ops::undo_scoped(
            policy,
            &path,
            &undo_id,
            &expected_sha256,
            require_undo_key()?,
        ),
        AgentAction::ProcessExec {
            command,
            cwd,
            timeout_ms,
            run_as,
        } => {
            process_ops::exec_as(
                policy,
                &command,
                cwd.as_deref(),
                timeout_ms,
                run_as.is_some(),
            )
            .await
        }
        AgentAction::ProcessList => tokio::task::spawn_blocking(process_ops::list).await?,
        AgentAction::ProcessKill {
            pid,
            expected_start_time,
        } => process_ops::kill(pid, expected_start_time),
        AgentAction::TaskStart {
            command,
            cwd,
            timeout_ms,
            run_as,
        } => {
            tasks
                .start_as(policy.clone(), command, cwd, timeout_ms, run_as.is_some())
                .await
        }
        AgentAction::TaskStatus { task_id } => tasks.status(&task_id).await,
        AgentAction::TaskCancel { task_id } => tasks.cancel(&task_id).await,
        AgentAction::TaskList => tasks.list().await,
        AgentAction::TerminalStart {
            shell,
            cwd,
            cols,
            rows,
            run_as,
        } => terminals.start_as(
            policy,
            shell.as_deref(),
            cwd.as_deref(),
            cols.unwrap_or(120),
            rows.unwrap_or(30),
            require_undo_key()?,
            run_as.is_some(),
        ),
        AgentAction::TerminalInput {
            session_id,
            data_base64,
        } => terminals.input(&session_id, &data_base64, require_undo_key()?),
        AgentAction::TerminalRead {
            session_id,
            max_bytes,
        } => terminals.read(
            &session_id,
            max_bytes.unwrap_or(64 * 1024),
            require_undo_key()?,
        ),
        AgentAction::TerminalReadPage {
            session_id,
            offset_bytes,
            max_bytes,
        } => terminals.read_page(&session_id, offset_bytes, max_bytes, require_undo_key()?),
        AgentAction::TerminalResize {
            session_id,
            cols,
            rows,
        } => terminals.resize(&session_id, cols, rows, require_undo_key()?),
        AgentAction::TerminalStop { session_id } => {
            terminals.stop(&session_id, require_undo_key()?)
        }
        AgentAction::TerminalList => terminals.list(require_undo_key()?),
        AgentAction::SandboxStorageCandidates
        | AgentAction::SandboxList
        | AgentAction::SandboxInspect { .. }
        | AgentAction::SandboxCreate { .. }
        | AgentAction::SandboxStart { .. }
        | AgentAction::SandboxStop { .. }
        | AgentAction::SandboxExec { .. }
        | AgentAction::SandboxReset { .. }
        | AgentAction::SandboxDelete { .. } => crate::sandbox_ops::execute(action).await,
    }
}

#[cfg(test)]
mod capability_tests {
    use super::*;
    use crate::config::DeviceCapabilities;

    fn action(value: Value) -> AgentAction {
        serde_json::from_value(value).unwrap()
    }

    fn commands() -> Vec<AgentAction> {
        vec![
            action(json!({"kind": "process_exec", "command": "id"})),
            action(json!({"kind": "process_kill", "pid": 1})),
            action(json!({"kind": "task_start", "command": "sleep 1"})),
            action(json!({"kind": "terminal_start"})),
            action(json!({"kind": "terminal_input", "sessionId": "s", "dataBase64": "aWQK"})),
            action(json!({"kind": "machine_power", "action": "restart", "confirmName": "h"})),
        ]
    }

    fn writes() -> Vec<AgentAction> {
        vec![
            action(json!({"kind": "fs_write", "path": "/x", "contentBase64": ""})),
            action(json!({"kind": "fs_append", "path": "/x", "contentBase64": ""})),
            action(json!({"kind": "fs_mkdir", "path": "/x"})),
            action(json!({"kind": "fs_delete", "path": "/x"})),
            action(json!({"kind": "fs_move", "source": "/x", "destination": "/y"})),
            action(json!({"kind": "fs_replace", "path": "/x", "search": "a", "replace": "b"})),
            action(json!({"kind": "fs_undo", "path": "/x", "undoId": "u", "expectedSha256": "0"})),
            action(
                json!({"kind": "xlsx_write_cells", "path": "/x.xlsx", "outputPath": "/y.xlsx", "sheet": "S", "updates": []}),
            ),
        ]
    }

    fn reads() -> Vec<AgentAction> {
        vec![
            action(json!({"kind": "system_info"})),
            action(json!({"kind": "policy_info"})),
            action(json!({"kind": "fs_read", "path": "/x"})),
            action(json!({"kind": "fs_list", "path": "/x"})),
            action(json!({"kind": "task_status", "taskId": "t"})),
            action(json!({"kind": "task_cancel", "taskId": "t"})),
            action(json!({"kind": "terminal_stop", "sessionId": "s"})),
            action(json!({"kind": "process_list"})),
        ]
    }

    #[test]
    fn default_capabilities_allow_everything() {
        let all = DeviceCapabilities::default();
        for a in commands()
            .iter()
            .chain(writes().iter())
            .chain(reads().iter())
        {
            enforce_capabilities(all, a).unwrap();
        }
    }

    #[test]
    fn disabled_commands_refuse_every_execution_path_only() {
        let caps = DeviceCapabilities {
            commands: false,
            file_writes: true,
            redact_output: true,
            system_logs: true,
            allow_root: false,
        };
        for a in commands() {
            let error = enforce_capabilities(caps, &a).unwrap_err().to_string();
            assert!(
                error.contains("command execution is disabled"),
                "{}: {error}",
                a.kind_name()
            );
        }
        for a in writes().iter().chain(reads().iter()) {
            enforce_capabilities(caps, a).unwrap();
        }
    }

    #[test]
    fn read_only_refuses_every_write_path_only() {
        let caps = DeviceCapabilities {
            commands: true,
            file_writes: false,
            redact_output: true,
            system_logs: true,
            allow_root: false,
        };
        for a in writes() {
            let error = enforce_capabilities(caps, &a).unwrap_err().to_string();
            assert!(
                error.contains("file writes are disabled"),
                "{}: {error}",
                a.kind_name()
            );
        }
        for a in commands().iter().chain(reads().iter()) {
            enforce_capabilities(caps, a).unwrap();
        }
    }

    #[test]
    fn every_medium_or_high_risk_mutation_is_classified() {
        // Any new mutating action must be added to a capability class.
        let caps = DeviceCapabilities {
            commands: false,
            file_writes: false,
            redact_output: true,
            system_logs: true,
            allow_root: false,
        };
        let allowed_anyway = ["task_cancel", "terminal_stop", "terminal_resize"];
        for a in commands().iter().chain(writes().iter()) {
            assert!(enforce_capabilities(caps, a).is_err());
        }
        for a in reads() {
            if a.risk() != Risk::Low {
                assert!(allowed_anyway.contains(&a.kind_name()), "{}", a.kind_name());
            }
        }
    }
}

#[cfg(test)]
mod terminal_input_approval_tests {
    use super::*;
    use crate::{config::DeviceCapabilities, policy::PathPolicy, task_manager::TaskManager};
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

    fn input(data: &str) -> AgentAction {
        serde_json::from_value(json!({
            "kind": "terminal_input",
            "sessionId": "00000000-0000-4000-8000-000000000001",
            "dataBase64": data,
        }))
        .unwrap()
    }

    // B01: a terminal input that reached the Agent without passing the
    // Gateway's approval (or with an approval for other input) never runs.
    #[tokio::test]
    async fn terminal_input_needs_an_approval_for_the_exact_input() {
        let root = std::env::temp_dir().join(format!("wc-b01-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let policy = PathPolicy::new(std::slice::from_ref(&root)).unwrap();
        let terminals =
            TerminalManager::for_device("00000000-0000-4000-8000-0000000000b1").unwrap();
        let tasks = TaskManager::default();
        let key = URL_SAFE_NO_PAD.encode([5_u8; 32]);
        assert_eq!(input("aWQK").risk(), Risk::High);
        let other_token = approval::sign(
            &key,
            "00000000-0000-4000-8000-0000000000b1",
            &input("ZWNobyBvawo="),
            60,
        )
        .unwrap();
        for token in [None, Some(other_token.as_str())] {
            let error = execute(
                ExecutionContext {
                    policy: &policy,
                    terminals: &terminals,
                    tasks: &tasks,
                    approval_token: token,
                    approval_key: &key,
                    device_id: "00000000-0000-4000-8000-0000000000b1",
                    undo_scope: None,
                    cancelled: Arc::new(AtomicBool::new(false)),
                    paused: Arc::new(AtomicBool::new(false)),
                    search_progress: None,
                    capabilities: DeviceCapabilities::default(),
                    pre_authorized: false,
                },
                input("aWQK"),
            )
            .await
            .unwrap_err()
            .to_string();
            assert!(
                error.contains("approval"),
                "terminal input without a matching approval must be refused: {error}"
            );
        }
        let _ = std::fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod run_as_root_tests {
    use super::*;
    use crate::{config::DeviceCapabilities, policy::PathPolicy, task_manager::TaskManager};
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

    const DEVICE: &str = "00000000-0000-4000-8000-0000000000c1";

    fn root_actions() -> Vec<AgentAction> {
        [
            json!({"kind": "process_exec", "command": "id -u", "runAs": "root"}),
            json!({"kind": "task_start", "command": "id -u", "runAs": "root"}),
            json!({"kind": "terminal_start", "runAs": "root"}),
            json!({"kind": "fs_write", "path": "/tmp/x", "contentBase64": "aGk=", "runAs": "root"}),
        ]
        .into_iter()
        .map(|value| serde_json::from_value(value).unwrap())
        .collect()
    }

    async fn run(
        action: AgentAction,
        token: Option<&str>,
        capabilities: DeviceCapabilities,
    ) -> Result<Value> {
        let root = std::env::temp_dir().join(format!("wc-root-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let policy = PathPolicy::new(std::slice::from_ref(&root)).unwrap();
        let terminals = TerminalManager::for_device(DEVICE).unwrap();
        let tasks = TaskManager::default();
        let key = URL_SAFE_NO_PAD.encode([6_u8; 32]);
        let result = execute(
            ExecutionContext {
                policy: &policy,
                terminals: &terminals,
                tasks: &tasks,
                approval_token: token,
                approval_key: &key,
                device_id: DEVICE,
                undo_scope: None,
                cancelled: Arc::new(AtomicBool::new(false)),
                paused: Arc::new(AtomicBool::new(false)),
                search_progress: None,
                capabilities,
                pre_authorized: false,
            },
            action,
        )
        .await;
        let _ = std::fs::remove_dir_all(&root);
        result
    }

    #[test]
    fn run_as_is_only_root_and_absent_means_the_service_user() {
        for action in root_actions() {
            assert!(action.runs_as_root(), "{}", action.kind_name());
        }
        let plain: AgentAction =
            serde_json::from_value(json!({"kind": "process_exec", "command": "id"})).unwrap();
        assert!(!plain.runs_as_root());
        assert!(serde_json::from_value::<AgentAction>(
            json!({"kind": "process_exec", "command": "id", "runAs": "user"})
        )
        .is_err());
        assert!(serde_json::from_value::<AgentAction>(
            json!({"kind": "process_exec", "command": "id", "runAs": "admin"})
        )
        .is_err());
    }

    // The gateway alone cannot escalate: a signed root action is refused
    // when the machine owner has not set the local ceiling.
    #[tokio::test]
    async fn root_is_refused_without_the_local_ceiling_even_with_a_valid_approval() {
        if crate::privilege::agent_is_root() {
            return; // the agent process is root already: nothing to escalate
        }
        let key = URL_SAFE_NO_PAD.encode([6_u8; 32]);
        for action in root_actions() {
            let token = approval::sign(&key, DEVICE, &action, 60).unwrap();
            let error = run(action.clone(), Some(&token), DeviceCapabilities::default())
                .await
                .unwrap_err()
                .to_string();
            assert!(
                error.contains("running as root is not allowed"),
                "{}: {error}",
                action.kind_name()
            );
        }
    }

    // With the ceiling, a root action still needs a gateway-signed approval
    // of exactly that root action, also for a medium-risk file write.
    #[tokio::test]
    async fn root_needs_a_signed_approval_of_the_root_action() {
        let key = URL_SAFE_NO_PAD.encode([6_u8; 32]);
        let ceiling = DeviceCapabilities {
            allow_root: true,
            ..DeviceCapabilities::default()
        };
        for action in root_actions() {
            let error = run(action.clone(), None, ceiling)
                .await
                .unwrap_err()
                .to_string();
            assert!(
                error.contains("approval"),
                "{}: {error}",
                action.kind_name()
            );
            // An approval of the same action as the service user does not cover root.
            let mut as_user = serde_json::to_value(&action).unwrap();
            as_user.as_object_mut().unwrap().remove("runAs");
            let as_user: AgentAction = serde_json::from_value(as_user).unwrap();
            let token = approval::sign(&key, DEVICE, &as_user, 60).unwrap();
            let error = run(action.clone(), Some(&token), ceiling)
                .await
                .unwrap_err()
                .to_string();
            assert!(
                error.contains("approval"),
                "{}: {error}",
                action.kind_name()
            );
        }
    }
}

#[cfg(test)]
mod journal_reset_tests {
    use super::*;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

    #[test]
    fn a_corrupt_journal_refuses_high_risk_work_but_not_the_signed_reset() {
        let device = format!("ops-reset-{}", uuid::Uuid::new_v4().simple());
        let key = URL_SAFE_NO_PAD.encode([7_u8; 32]);
        let caps = DeviceCapabilities::default();
        // Corrupt the journal: one entry, then a damaged line.
        let id = crate::operation_journal::uuid_v7_at(crate::operation_journal::now_ms());
        crate::operation_journal::begin(&device, &id, None, "process_exec").unwrap();
        crate::operation_journal::forget_open_journal(&device);
        let path = crate::operation_journal::path_for_test(&device);
        let text =
            std::fs::read_to_string(&path)
                .unwrap()
                .replacen("process_exec", "process_exeX", 1);
        std::fs::write(&path, text).unwrap();

        let kill = AgentAction::ProcessKill {
            pid: 4242,
            expected_start_time: None,
        };
        let token = crate::approval::sign(&key, &device, &kill, 60).unwrap();
        let refused = authorize(caps, Some(&token), &key, &device, &kill).unwrap_err();
        assert!(refused.to_string().contains("corrupt"), "{refused}");

        // The reset still needs a signed approval of exactly itself.
        let reset = AgentAction::OperationJournalReset;
        assert!(authorize(caps, None, &key, &device, &reset).is_err());
        assert!(authorize(caps, Some(&token), &key, &device, &reset).is_err());
        let reset_token = crate::approval::sign(&key, &device, &reset, 60).unwrap();
        assert!(authorize(caps, Some(&reset_token), &key, &device, &reset)
            .unwrap()
            .is_some());
        // One use.
        assert!(authorize(caps, Some(&reset_token), &key, &device, &reset).is_err());
    }
}
