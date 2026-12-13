//! The Windows admin helper ("Yönetici yardımcısı", docs/AI_PERMISSIONS.md):
//! the Windows counterpart of Linux `--allow-root`, for a fixed, narrow
//! allowlist of admin actions only.
//!
//! WECOMMANDER keeps running as the signed-in user. The machine owner can
//! install, with one UAC prompt, a small LocalSystem service
//! (`WECOMMANDER-Helper`, this same exe in `helper-service` mode, copied to
//! `%ProgramFiles%\WECOMMANDER Helper\wecommander-agent.exe`, a folder only
//! administrators can write). It listens on `\\.\pipe\WECOMMANDER-Helper`
//! for one JSON request per connection from the owner (or an elevated
//! administrator) and does only these ops:
//!
//! - `ping`
//! - `service_action` start/stop/restart (never a protected service or
//!   WECOMMANDER's own, [`crate::windows_services::check_action_request`])
//! - `service_start_mode` auto/manual/disabled (the same checks)
//! - `scheduled_task` enable/disable/run/end, and delete only under
//!   `\WECOMMANDER\` (`schtasks.exe` from System32 with an argument vector)
//! - `power` restart/shutdown after 0-600 seconds (`shutdown.exe`;
//!   `WECOMMANDER_POWER_DRY_RUN=1` only pretends)
//!
//! Anything else is `unknown_op`. AI commands (process_exec, terminals,
//! tasks, file tools) never reach the helper: no op takes a command line.
//!
//! This file holds the shared contract (request parsing and validation, the
//! argument vectors, the config, the pipe DACL, the audit line) as plain
//! functions compiled and tested on every OS, and the agent's client
//! ([`helper_call`]). The service, the pipe server and install/uninstall are
//! in windows_helper_host.rs (Windows only).
#![cfg_attr(not(windows), allow(dead_code))]

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

pub const SERVICE_NAME: &str = "WECOMMANDER-Helper";
pub const DISPLAY_NAME: &str = "WECOMMANDER Yönetici Yardımcısı";
pub const DESCRIPTION: &str = "WECOMMANDER'ın yönetici yardımcısı: makinenin sahibi için yalnız sabit bir listedeki işleri yapar (hizmet başlatma/durdurma, zamanlanmış görevler, yeniden başlatma). AI komutlarını çalıştırmaz.";
pub const PIPE_NAME: &str = r"\\.\pipe\WECOMMANDER-Helper";
pub const PROTOCOL_VERSION: u64 = 1;
/// One request line at most (the newline included).
pub const MAX_REQUEST_BYTES: usize = 16 * 1024;
/// One response line at most, as the client reads it.
pub const MAX_RESPONSE_BYTES: usize = 256 * 1024;
/// `%ProgramFiles%\<this>\<EXE_NAME>`: the only path the service runs.
pub const INSTALL_DIR_NAME: &str = "WECOMMANDER Helper";
pub const EXE_NAME: &str = "wecommander-agent.exe";
/// `%ProgramData%\<this>\helper.json` and `helper.log`.
pub const DATA_DIR_NAME: &str = "WECOMMANDER";
pub const CONFIG_FILE: &str = "helper.json";
pub const LOG_FILE: &str = "helper.log";
pub const OLD_LOG_FILE: &str = "helper.log.1";
pub const LOG_ROTATE_BYTES: u64 = 1024 * 1024;
pub const MAX_TASK_PATH: usize = 260;
pub const MAX_POWER_DELAY: u64 = 600;
/// The delay of a `power` request that names none (as machine_power's).
pub const DEFAULT_POWER_DELAY: u64 = 5;
/// The only folder whose tasks `delete` may remove (as LocalTasks.Delete).
pub const OUR_TASK_FOLDER: &str = r"\WECOMMANDER\";

pub const SID_SYSTEM: &str = "S-1-5-18";
pub const SID_ADMINISTRATORS: &str = "S-1-5-32-544";
pub const SID_USERS: &str = "S-1-5-32-545";

pub const SERVICE_ACTIONS: [&str; 3] = ["start", "stop", "restart"];
pub const START_MODES: [&str; 3] = ["auto", "manual", "disabled"];
pub const TASK_ACTIONS: [&str; 5] = ["enable", "disable", "run", "end", "delete"];
pub const POWER_ACTIONS: [&str; 2] = ["restart", "shutdown"];

pub const NOT_OWNER: &str = "not_owner";
pub const UNKNOWN_OP: &str = "unknown_op";
pub const REQUEST_TOO_LARGE: &str = "request_too_large";
pub const UNSUPPORTED_VERSION: &str = "unsupported_version";

/// One allowlisted request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HelperRequest {
    Ping,
    ServiceAction { name: String, action: String },
    ServiceStartMode { name: String, mode: String },
    ScheduledTask { path: String, action: String },
    Power { action: String, delay_seconds: u64 },
}

impl HelperRequest {
    pub fn op(&self) -> &'static str {
        match self {
            Self::Ping => "ping",
            Self::ServiceAction { .. } => "service_action",
            Self::ServiceStartMode { .. } => "service_start_mode",
            Self::ScheduledTask { .. } => "scheduled_task",
            Self::Power { .. } => "power",
        }
    }

    /// What the audit line names as the target.
    pub fn target(&self) -> String {
        match self {
            Self::Ping => String::new(),
            Self::ServiceAction { name, action } => format!("{name} {action}"),
            Self::ServiceStartMode { name, mode } => format!("{name} {mode}"),
            Self::ScheduledTask { path, action } => format!("{path} {action}"),
            Self::Power {
                action,
                delay_seconds,
            } => format!("{action} {delay_seconds}s"),
        }
    }

    /// The request line's object (the client's side of the contract).
    pub fn to_json(&self) -> Value {
        let mut value = match self {
            Self::Ping => json!({}),
            Self::ServiceAction { name, action } => json!({ "name": name, "action": action }),
            Self::ServiceStartMode { name, mode } => json!({ "name": name, "mode": mode }),
            Self::ScheduledTask { path, action } => json!({ "path": path, "action": action }),
            Self::Power {
                action,
                delay_seconds,
            } => json!({ "action": action, "delaySeconds": delay_seconds }),
        };
        value["v"] = json!(PROTOCOL_VERSION);
        value["op"] = json!(self.op());
        value
    }
}

fn bad_request(why: impl std::fmt::Display) -> String {
    format!("bad_request: {why}")
}

/// A string field, or why the request is refused.
fn string_field(object: &Map<String, Value>, key: &str) -> Result<String, String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| bad_request(format!("{key} must be a string")))
}

/// Refuses fields an op does not know (a request is exactly its contract).
fn only_fields(object: &Map<String, Value>, allowed: &[&str]) -> Result<(), String> {
    match object
        .keys()
        .find(|k| !["v", "op"].contains(&k.as_str()) && !allowed.contains(&k.as_str()))
    {
        Some(extra) => Err(bad_request(format!(
            "unknown field {}",
            extra.chars().take(40).collect::<String>()
        ))),
        None => Ok(()),
    }
}

/// Parses and validates one request line. Everything is checked here,
/// before anything runs; the errors are the response's `error`.
pub fn parse_request(line: &str) -> Result<HelperRequest, String> {
    if line.len() > MAX_REQUEST_BYTES {
        return Err(REQUEST_TOO_LARGE.into());
    }
    let value: Value = serde_json::from_str(line.trim_start_matches('\u{feff}').trim())
        .map_err(|_| bad_request("not a JSON object"))?;
    let object = value
        .as_object()
        .ok_or_else(|| bad_request("not a JSON object"))?;
    if object.get("v").and_then(Value::as_u64) != Some(PROTOCOL_VERSION) {
        return Err(UNSUPPORTED_VERSION.into());
    }
    let op = object
        .get("op")
        .and_then(Value::as_str)
        .ok_or_else(|| bad_request("op must be a string"))?;
    let request = match op {
        "ping" => {
            only_fields(object, &[])?;
            HelperRequest::Ping
        }
        "service_action" => {
            only_fields(object, &["name", "action"])?;
            HelperRequest::ServiceAction {
                name: string_field(object, "name")?,
                action: string_field(object, "action")?,
            }
        }
        "service_start_mode" => {
            only_fields(object, &["name", "mode"])?;
            HelperRequest::ServiceStartMode {
                name: string_field(object, "name")?,
                mode: string_field(object, "mode")?,
            }
        }
        "scheduled_task" => {
            only_fields(object, &["path", "action"])?;
            HelperRequest::ScheduledTask {
                path: string_field(object, "path")?,
                action: string_field(object, "action")?,
            }
        }
        "power" => {
            only_fields(object, &["action", "delaySeconds"])?;
            let delay_seconds = match object.get("delaySeconds") {
                None | Some(Value::Null) => DEFAULT_POWER_DELAY,
                Some(v) => v
                    .as_u64()
                    .ok_or_else(|| bad_request("delaySeconds must be 0-600"))?,
            };
            HelperRequest::Power {
                action: string_field(object, "action")?,
                delay_seconds,
            }
        }
        _ => return Err(UNKNOWN_OP.into()),
    };
    validate(&request)?;
    Ok(request)
}

/// The allowlist's checks for one request.
pub fn validate(request: &HelperRequest) -> Result<(), String> {
    match request {
        HelperRequest::Ping => Ok(()),
        HelperRequest::ServiceAction { name, action } => {
            if !SERVICE_ACTIONS.contains(&action.as_str()) {
                return Err(bad_request("action must be start, stop or restart"));
            }
            check_service_name(name)?;
            crate::windows_services::check_action_request(name, action)
        }
        HelperRequest::ServiceStartMode { name, mode } => {
            if !START_MODES.contains(&mode.as_str()) {
                return Err(bad_request("mode must be auto, manual or disabled"));
            }
            check_service_name(name)?;
            crate::windows_services::check_action_request(name, "enable")
        }
        HelperRequest::ScheduledTask { path, action } => {
            if !TASK_ACTIONS.contains(&action.as_str()) {
                return Err(bad_request(
                    "action must be enable, disable, run, end or delete",
                ));
            }
            check_task_path(path)?;
            if action == "delete" && !in_our_task_folder(path) {
                return Err("task_delete_refused: Yalnız WECOMMANDER'ın oluşturduğu görevler (\\WECOMMANDER\\ klasörü) silinebilir.".into());
            }
            Ok(())
        }
        HelperRequest::Power {
            action,
            delay_seconds,
        } => {
            if !POWER_ACTIONS.contains(&action.as_str()) {
                return Err(bad_request("action must be restart or shutdown"));
            }
            if *delay_seconds > MAX_POWER_DELAY {
                return Err(bad_request("delaySeconds must be 0-600"));
            }
            Ok(())
        }
    }
}

/// The helper never changes its own service (also covered by the
/// `wecommander*` prefix of the protected list; this says it outright).
fn check_service_name(name: &str) -> Result<(), String> {
    if name.trim().eq_ignore_ascii_case(SERVICE_NAME) {
        return Err("protected_service: the admin helper does not change its own service".into());
    }
    Ok(())
}

/// A Task Scheduler path: starts with `\`, at most 260 characters, no
/// quotes, control characters, `/` or `..`, and not a bare folder.
pub fn check_task_path(path: &str) -> Result<(), String> {
    let ok = path.starts_with('\\')
        && path.len() > 1
        && path.chars().count() <= MAX_TASK_PATH
        && !path.ends_with('\\')
        && !path.contains("..")
        && !path.contains("\\\\")
        && !path
            .chars()
            .any(|c| c.is_control() || matches!(c, '"' | '\'' | '/' | '\u{feff}'));
    if ok {
        Ok(())
    } else {
        Err(bad_request(format!(
            "invalid task path {}",
            path.chars()
                .filter(|c| !c.is_control())
                .take(80)
                .collect::<String>()
        )))
    }
}

/// A task in `\WECOMMANDER\` (the same rule as LocalTasks.InOurFolder and
/// CheckName in center-windows).
pub fn in_our_task_folder(path: &str) -> bool {
    let Some(prefix) = path.get(..OUR_TASK_FOLDER.len()) else {
        return false;
    };
    if !prefix.eq_ignore_ascii_case(OUR_TASK_FOLDER) {
        return false;
    }
    let name = path[OUR_TASK_FOLDER.len()..].trim();
    !name.is_empty()
        && name.chars().count() <= 64
        && !name.starts_with('.')
        && !name.contains("..")
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.'))
}

/// `schtasks.exe`'s arguments for one checked task request.
pub fn schtasks_args(path: &str, action: &str) -> Result<Vec<String>, String> {
    let mut args: Vec<String> = match action {
        "enable" => vec![
            "/Change".into(),
            "/TN".into(),
            path.into(),
            "/ENABLE".into(),
        ],
        "disable" => vec![
            "/Change".into(),
            "/TN".into(),
            path.into(),
            "/DISABLE".into(),
        ],
        "run" => vec!["/Run".into(), "/TN".into(), path.into()],
        "end" => vec!["/End".into(), "/TN".into(), path.into()],
        "delete" => vec!["/Delete".into(), "/TN".into(), path.into()],
        _ => return Err(bad_request("unknown task action")),
    };
    if action == "delete" {
        args.push("/F".into());
    }
    Ok(args)
}

/// `shutdown.exe`'s arguments (the same as machine_power's).
pub fn shutdown_args(action: &str, delay: u64) -> Vec<String> {
    crate::power_ops::windows_shutdown_args(action, delay)
}

// ---- responses ----------------------------------------------------------------

pub fn ok_response(output: &str) -> Value {
    json!({ "ok": true, "output": output })
}

pub fn ping_response(version: &str) -> Value {
    json!({ "ok": true, "version": version })
}

pub fn error_response(error: &str) -> Value {
    json!({ "ok": false, "error": error })
}

/// One line on the pipe.
pub fn response_line(value: &Value) -> String {
    let mut line = value.to_string();
    line.push('\n');
    line
}

/// A response line: `Ok` with the object when `ok` is true, else its error.
pub fn parse_response(line: &str) -> Result<Value, String> {
    let value: Value = serde_json::from_str(line.trim_start_matches('\u{feff}').trim())
        .map_err(|_| "admin helper sent an unreadable response".to_owned())?;
    match value.get("ok").and_then(Value::as_bool) {
        Some(true) => Ok(value),
        Some(false) => Err(value
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("admin helper refused the request")
            .chars()
            .take(2000)
            .collect()),
        None => Err("admin helper sent an unreadable response".into()),
    }
}

// ---- config ---------------------------------------------------------------------

/// `%ProgramData%\WECOMMANDER\helper.json`.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HelperConfig {
    #[serde(default)]
    pub owners: Vec<String>,
}

/// A user account's SID: a local or domain account (`S-1-5-21-…`) or an
/// Entra ID account (`S-1-12-1-…`). Never a group or a well-known SID
/// (Everyone, Users, Authenticated Users, …), so an owner is one person.
pub fn is_valid_owner_sid(sid: &str) -> bool {
    let parts: Vec<&str> = sid.split('-').collect();
    sid.len() <= 184
        && parts.len() >= 5
        && parts.len() <= 15
        && parts[0] == "S"
        && parts[1] == "1"
        && parts[1..]
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 10 && p.bytes().all(|b| b.is_ascii_digit()))
        && ((parts[2] == "5" && parts[3] == "21" && parts.len() >= 8)
            || (parts[2] == "12" && parts[3] == "1"))
}

impl HelperConfig {
    /// The config from its file; invalid and repeated owners are dropped.
    pub fn parse(text: &str) -> Self {
        let raw: HelperConfig =
            serde_json::from_str(text.trim_start_matches('\u{feff}')).unwrap_or_default();
        let mut config = HelperConfig::default();
        for owner in raw.owners {
            config.add_owner(&owner);
        }
        config
    }

    /// Adds an owner once (SIDs compare case-insensitively); false when the
    /// SID is not a user account's.
    pub fn add_owner(&mut self, sid: &str) -> bool {
        let sid = sid.trim().to_ascii_uppercase();
        if !is_valid_owner_sid(&sid) {
            return false;
        }
        if !self.owners.iter().any(|o| o.eq_ignore_ascii_case(&sid)) {
            self.owners.push(sid);
        }
        true
    }

    pub fn is_owner(&self, sid: &str) -> bool {
        self.owners.iter().any(|o| o.eq_ignore_ascii_case(sid))
    }

    pub fn to_text(&self) -> String {
        let mut text = serde_json::to_string_pretty(self).unwrap_or_else(|_| "{}".into());
        text.push('\n');
        text
    }
}

/// Whether a client may use the helper: an owner, or an elevated admin
/// (whose token has Administrators enabled; LocalSystem has it too).
pub fn client_allowed(config: &HelperConfig, user_sid: &str, elevated_admin: bool) -> bool {
    elevated_admin || config.is_owner(user_sid)
}

/// The pipe's DACL in SDDL: protected (no inherited entries), SYSTEM and
/// Administrators full control, each owner read/write.
pub fn pipe_sddl(owners: &[String]) -> String {
    let mut sddl = format!("D:P(A;;GA;;;{SID_SYSTEM})(A;;GA;;;{SID_ADMINISTRATORS})");
    for owner in owners.iter().filter(|o| is_valid_owner_sid(o)) {
        sddl.push_str(&format!("(A;;GRGW;;;{owner})"));
    }
    sddl
}

/// `icacls.exe`'s arguments that give a folder SYSTEM and Administrators
/// full control and Users read, nothing inherited and nothing else.
pub fn locked_folder_icacls_args(folder: &Path) -> Vec<std::ffi::OsString> {
    vec![
        folder.as_os_str().to_owned(),
        "/inheritance:r".into(),
        "/grant:r".into(),
        format!("*{SID_SYSTEM}:(OI)(CI)F").into(),
        format!("*{SID_ADMINISTRATORS}:(OI)(CI)F").into(),
        format!("*{SID_USERS}:(OI)(CI)RX").into(),
        "/Q".into(),
    ]
}

pub fn install_exe(program_files: &Path) -> PathBuf {
    program_files.join(INSTALL_DIR_NAME).join(EXE_NAME)
}

pub fn data_dir(program_data: &Path) -> PathBuf {
    program_data.join(DATA_DIR_NAME)
}

/// `helper status`'s JSON.
pub fn status_value(installed: bool, running: bool, version: &str, owners: &[String]) -> Value {
    json!({
        "installed": installed,
        "running": running,
        "version": version,
        "owners": owners,
    })
}

// ---- audit ----------------------------------------------------------------------

/// One audit line (JSON, so no field can break the line): time, client SID,
/// op, target and ok or the error.
pub fn audit_line(
    time: &str,
    sid: &str,
    op: &str,
    target: &str,
    outcome: &Result<(), String>,
) -> String {
    let clip = |s: &str, n: usize| s.chars().take(n).collect::<String>();
    let mut value = json!({
        "time": time,
        "sid": clip(sid, 200),
        "op": clip(op, 40),
        "target": clip(target, 400),
        "ok": outcome.is_ok(),
    });
    if let Err(error) = outcome {
        value["error"] = json!(clip(error, 400));
    }
    let mut line = value.to_string();
    line.push('\n');
    line
}

/// Appends a line to `<dir>\helper.log`; at 1 MB the log becomes
/// `helper.log.1` (replacing the older one) first.
pub fn append_audit(dir: &Path, line: &str) -> std::io::Result<()> {
    use std::io::Write;
    let log = dir.join(LOG_FILE);
    if std::fs::metadata(&log).is_ok_and(|m| m.len() >= LOG_ROTATE_BYTES) {
        let old = dir.join(OLD_LOG_FILE);
        let _ = std::fs::remove_file(&old);
        std::fs::rename(&log, &old)?;
    }
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log)?
        .write_all(line.as_bytes())
}

// ---- the agent's side -----------------------------------------------------------

/// A service_action error the helper may get past: the agent is not
/// elevated (the service list's `privilege` is empty, `needs_admin`).
pub fn is_needs_admin(error: &str) -> bool {
    error.starts_with("needs_admin")
}

/// The helper request for an agent `service_action` (enable/disable are
/// start modes).
pub fn service_request(unit: &str, action: &str) -> Option<HelperRequest> {
    let name = unit.trim().to_owned();
    Some(match action {
        "start" | "stop" | "restart" => HelperRequest::ServiceAction {
            name,
            action: action.to_owned(),
        },
        "enable" => HelperRequest::ServiceStartMode {
            name,
            mode: "auto".into(),
        },
        "disable" => HelperRequest::ServiceStartMode {
            name,
            mode: "disabled".into(),
        },
        _ => return None,
    })
}

/// Sends one request to the helper and returns its response object; a
/// refusal (`ok: false`) is the error.
#[cfg(windows)]
pub async fn helper_call(request: &HelperRequest) -> anyhow::Result<Value> {
    use anyhow::{anyhow, Context};
    use std::os::windows::io::AsRawHandle;
    use std::time::{Duration, Instant};
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::windows::named_pipe::ClientOptions;

    const ERROR_PIPE_BUSY: i32 = 231;
    // SECURITY_IDENTIFICATION: the helper may read who we are, never act as us.
    const SECURITY_IDENTIFICATION: u32 = 0x0001_0000;
    let line = {
        let mut line = request.to_json().to_string();
        line.push('\n');
        line
    };
    if line.len() > MAX_REQUEST_BYTES {
        return Err(anyhow!(REQUEST_TOO_LARGE));
    }
    let started = Instant::now();
    let client = loop {
        match ClientOptions::new()
            .security_qos_flags(SECURITY_IDENTIFICATION)
            .open(PIPE_NAME)
        {
            Ok(client) => break client,
            Err(e)
                if e.raw_os_error() == Some(ERROR_PIPE_BUSY)
                    && started.elapsed() < Duration::from_secs(5) =>
            {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(e) => return Err(e).context("admin helper is not reachable"),
        }
    };
    // Only the real helper (a pipe owned by SYSTEM or Administrators) is
    // told anything: a pipe some other user created first is refused.
    host_check_server_owner(client.as_raw_handle())?;
    let answer_within = match request {
        HelperRequest::Ping => Duration::from_secs(5),
        _ => Duration::from_secs(200),
    };
    let exchange = async {
        let mut client = client;
        client.write_all(line.as_bytes()).await?;
        client.flush().await?;
        let mut reader = BufReader::new(client).take(MAX_RESPONSE_BYTES as u64);
        let mut response = String::new();
        reader.read_line(&mut response).await?;
        Ok::<String, std::io::Error>(response)
    };
    let response = tokio::time::timeout(answer_within, exchange)
        .await
        .map_err(|_| anyhow!("admin helper did not answer in time"))?
        .context("admin helper connection failed")?;
    parse_response(&response).map_err(|e| anyhow!(e))
}

#[cfg(windows)]
fn host_check_server_owner(handle: std::os::windows::io::RawHandle) -> anyhow::Result<()> {
    crate::windows_helper_host::check_pipe_owner(handle)
}

/// The helper is installed, running and answers `ping`.
#[cfg(windows)]
pub async fn available() -> bool {
    helper_call(&HelperRequest::Ping).await.is_ok()
}

/// `service_action` through the helper, after the direct attempt said
/// `needs_admin`; the same result shape (the helper's `result`). Without a
/// helper the original error stands.
#[cfg(windows)]
pub async fn service_action_via_helper(
    unit: &str,
    action: &str,
    original: String,
) -> anyhow::Result<Value> {
    let Some(request) = service_request(unit, action) else {
        return Err(anyhow::anyhow!(original));
    };
    if validate(&request).is_err() || !available().await {
        return Err(anyhow::anyhow!(original));
    }
    let response = helper_call(&request).await?;
    Ok(response.get("result").cloned().unwrap_or_else(|| {
        json!({
            "ok": true,
            "unit": unit.trim(),
            "action": action,
            "command": "",
            "activeState": "",
            "subState": "",
            "unitFileState": "",
            "output": response.get("output").cloned().unwrap_or(Value::Null),
        })
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(value: Value) -> Result<HelperRequest, String> {
        parse_request(&value.to_string())
    }

    #[test]
    fn requests_parse_into_the_allowlist() {
        assert_eq!(req(json!({"v":1,"op":"ping"})), Ok(HelperRequest::Ping));
        assert_eq!(
            req(json!({"v":1,"op":"service_action","name":"Spooler","action":"restart"})),
            Ok(HelperRequest::ServiceAction {
                name: "Spooler".into(),
                action: "restart".into()
            })
        );
        assert_eq!(
            req(json!({"v":1,"op":"service_start_mode","name":"wuauserv","mode":"manual"})),
            Ok(HelperRequest::ServiceStartMode {
                name: "wuauserv".into(),
                mode: "manual".into()
            })
        );
        assert_eq!(
            req(
                json!({"v":1,"op":"scheduled_task","path":"\\Microsoft\\Windows\\Defrag\\ScheduledDefrag","action":"disable"})
            ),
            Ok(HelperRequest::ScheduledTask {
                path: r"\Microsoft\Windows\Defrag\ScheduledDefrag".into(),
                action: "disable".into()
            })
        );
        assert_eq!(
            req(json!({"v":1,"op":"power","action":"restart","delaySeconds":600})),
            Ok(HelperRequest::Power {
                action: "restart".into(),
                delay_seconds: 600
            })
        );
        assert_eq!(
            req(json!({"v":1,"op":"power","action":"shutdown"})),
            Ok(HelperRequest::Power {
                action: "shutdown".into(),
                delay_seconds: DEFAULT_POWER_DELAY
            })
        );
        // Round trip: what the client sends is what the server reads.
        for r in [
            HelperRequest::Ping,
            HelperRequest::ServiceAction {
                name: "Spooler".into(),
                action: "stop".into(),
            },
            HelperRequest::ServiceStartMode {
                name: "Spooler".into(),
                mode: "disabled".into(),
            },
            HelperRequest::ScheduledTask {
                path: r"\WECOMMANDER\Yedek".into(),
                action: "delete".into(),
            },
            HelperRequest::Power {
                action: "restart".into(),
                delay_seconds: 0,
            },
        ] {
            assert_eq!(parse_request(&r.to_json().to_string()), Ok(r));
        }
    }

    #[test]
    fn anything_outside_the_allowlist_is_refused() {
        for (value, expect) in [
            (
                json!({"v":1,"op":"process_exec","command":"whoami"}),
                "unknown_op",
            ),
            (json!({"v":1,"op":"terminal_start"}), "unknown_op"),
            (json!({"v":1,"op":"fs_write","path":"C:\\x"}), "unknown_op"),
            (json!({"v":1,"op":"PING"}), "unknown_op"),
            (json!({"v":2,"op":"ping"}), "unsupported_version"),
            (json!({"op":"ping"}), "unsupported_version"),
            (json!({"v":"1","op":"ping"}), "unsupported_version"),
            (json!({"v":1}), "bad_request"),
            (json!({"v":1,"op":"ping","command":"x"}), "unknown field"),
            (
                json!({"v":1,"op":"power","action":"restart","delaySeconds":5,"command":"cmd /c x"}),
                "unknown field",
            ),
            (
                json!({"v":1,"op":"service_action","name":"Spooler","action":"enable"}),
                "bad_request",
            ),
            (
                json!({"v":1,"op":"service_action","name":"Spooler","action":"delete"}),
                "bad_request",
            ),
            (
                json!({"v":1,"op":"service_action","name":"Spooler"}),
                "action must be",
            ),
            (
                json!({"v":1,"op":"service_action","name":7,"action":"stop"}),
                "name must be",
            ),
            (
                json!({"v":1,"op":"service_action","name":"EventLog","action":"stop"}),
                "protected_service",
            ),
            (
                json!({"v":1,"op":"service_action","name":"WinDefend","action":"stop"}),
                "protected_service",
            ),
            (
                json!({"v":1,"op":"service_action","name":"WECOMMANDER-Helper","action":"stop"}),
                "protected_service",
            ),
            (
                json!({"v":1,"op":"service_action","name":"wecommander-helper","action":"restart"}),
                "protected_service",
            ),
            (
                json!({"v":1,"op":"service_action","name":"WebRisingCommender","action":"stop"}),
                "protected_service",
            ),
            (
                json!({"v":1,"op":"service_action","name":"a;b","action":"stop"}),
                "Geçersiz servis adı",
            ),
            (
                json!({"v":1,"op":"service_action","name":"-x","action":"stop"}),
                "Geçersiz servis adı",
            ),
            (
                json!({"v":1,"op":"service_start_mode","name":"Spooler","mode":"boot"}),
                "bad_request",
            ),
            (
                json!({"v":1,"op":"service_start_mode","name":"WECOMMANDER-Helper","mode":"disabled"}),
                "protected_service",
            ),
            (
                json!({"v":1,"op":"service_start_mode","name":"mpssvc","mode":"disabled"}),
                "protected_service",
            ),
            (
                json!({"v":1,"op":"scheduled_task","path":"\\X","action":"create"}),
                "bad_request",
            ),
            (
                json!({"v":1,"op":"scheduled_task","path":"\\Microsoft\\Windows\\Defrag\\ScheduledDefrag","action":"delete"}),
                "task_delete_refused",
            ),
            (
                json!({"v":1,"op":"scheduled_task","path":"\\WECOMMANDER\\..\\Microsoft\\X","action":"delete"}),
                "bad_request",
            ),
            (json!({"v":1,"op":"power","action":"halt"}), "bad_request"),
            (
                json!({"v":1,"op":"power","action":"restart","delaySeconds":601}),
                "bad_request",
            ),
            (
                json!({"v":1,"op":"power","action":"restart","delaySeconds":-1}),
                "bad_request",
            ),
            (
                json!({"v":1,"op":"power","action":"restart","delaySeconds":1.5}),
                "bad_request",
            ),
            (json!([1, 2]), "bad_request"),
        ] {
            let error = req(value.clone()).unwrap_err();
            assert!(error.contains(expect), "{value}: {error}");
        }
        assert!(parse_request("not json")
            .unwrap_err()
            .starts_with("bad_request"));
        let big = format!(
            "{{\"v\":1,\"op\":\"ping\",\"x\":\"{}\"}}",
            "a".repeat(MAX_REQUEST_BYTES)
        );
        assert_eq!(parse_request(&big), Err(REQUEST_TOO_LARGE.into()));
    }

    #[test]
    fn task_paths_are_checked_and_delete_stays_in_our_folder() {
        for good in [
            r"\WECOMMANDER\Yedek",
            r"\Microsoft\Windows\Defrag\ScheduledDefrag",
            r"\GoogleUpdateTaskMachineUA",
            r"\Klasör\Görev adı",
        ] {
            assert!(check_task_path(good).is_ok(), "{good}");
        }
        let long = format!("\\{}", "a".repeat(MAX_TASK_PATH));
        for bad in [
            "",
            "\\",
            "WECOMMANDER\\x",
            "\\a\"b",
            "\\a'b",
            "\\a\nb",
            "\\a\0b",
            "\\a\tb",
            "\\a/b",
            "\\a\\..\\b",
            "\\a\\\\b",
            "\\folder\\",
            long.as_str(),
        ] {
            assert!(check_task_path(bad).is_err(), "{bad:?}");
        }
        assert!(in_our_task_folder(r"\WECOMMANDER\Yedek al"));
        assert!(in_our_task_folder(r"\wecommander\gece.temizlik"));
        for outside in [
            r"\WECOMMANDER\",
            r"\WECOMMANDER\.gizli",
            r"\WECOMMANDER\a\b",
            r"\WECOMMANDERX\a",
            r"\Microsoft\Windows\Defrag\ScheduledDefrag",
            r"\WECOMMANDER",
        ] {
            assert!(!in_our_task_folder(outside), "{outside}");
        }
    }

    #[test]
    fn argument_vectors_are_fixed() {
        let p = r"\WECOMMANDER\Yedek";
        assert_eq!(
            schtasks_args(p, "enable").unwrap(),
            ["/Change", "/TN", p, "/ENABLE"]
        );
        assert_eq!(
            schtasks_args(p, "disable").unwrap(),
            ["/Change", "/TN", p, "/DISABLE"]
        );
        assert_eq!(schtasks_args(p, "run").unwrap(), ["/Run", "/TN", p]);
        assert_eq!(schtasks_args(p, "end").unwrap(), ["/End", "/TN", p]);
        assert_eq!(
            schtasks_args(p, "delete").unwrap(),
            ["/Delete", "/TN", p, "/F"]
        );
        assert!(schtasks_args(p, "create").is_err());
        assert_eq!(
            shutdown_args("restart", 0),
            ["/r", "/t", "0", "/c", "WECOMMANDER"]
        );
        assert_eq!(
            shutdown_args("shutdown", 600),
            ["/s", "/t", "600", "/c", "WECOMMANDER"]
        );
        let args = locked_folder_icacls_args(Path::new(r"C:\ProgramData\WECOMMANDER"));
        let args: Vec<String> = args.iter().map(|a| a.to_string_lossy().into()).collect();
        assert_eq!(
            args,
            [
                r"C:\ProgramData\WECOMMANDER",
                "/inheritance:r",
                "/grant:r",
                "*S-1-5-18:(OI)(CI)F",
                "*S-1-5-32-544:(OI)(CI)F",
                "*S-1-5-32-545:(OI)(CI)RX",
                "/Q"
            ]
        );
    }

    #[test]
    fn owners_are_user_account_sids() {
        let sid = "S-1-5-21-3623811015-3361044348-30300820-1013";
        assert!(is_valid_owner_sid(sid));
        assert!(is_valid_owner_sid(
            "S-1-12-1-1234567890-1234567890-1234567890-1234567890"
        ));
        for bad in [
            "",
            "S-1-1-0",
            "S-1-5-11",
            "S-1-5-4",
            "S-1-5-18",
            "S-1-5-32-544",
            "S-1-5-32-545",
            "S-1-5-21",
            "S-1-5-21-1-2",
            "S-1-5-21-1-2-3-x",
            "S-1-5-21-1-2-3-4)(A;;GA;;;WD",
            "S-1-5-21-1--3-4",
            "s-1-5-21-1-2-3-4 ",
        ] {
            assert!(!is_valid_owner_sid(bad), "{bad}");
        }
        let mut config = HelperConfig::parse(&format!(
            "\u{feff}{{\"owners\":[\"{sid}\",\"{}\",\"S-1-1-0\",\"S-1-5-32-545\",7]}}",
            sid.to_lowercase()
        ));
        // A non-string owner makes the file unreadable: no owners at all.
        assert!(config.owners.is_empty());
        config = HelperConfig::parse(&format!(
            "{{\"owners\":[\"{sid}\",\"{}\",\"S-1-1-0\",\"S-1-5-32-545\"]}}",
            sid.to_lowercase()
        ));
        assert_eq!(config.owners, [sid]);
        assert!(!config.add_owner("S-1-5-11"));
        assert!(config.add_owner("S-1-5-21-1-2-3-500"));
        assert_eq!(config.owners.len(), 2);
        assert!(config.is_owner(&sid.to_lowercase()));
        assert!(client_allowed(&config, sid, false));
        assert!(!client_allowed(&config, "S-1-5-21-9-9-9-1001", false));
        assert!(client_allowed(&config, "S-1-5-21-9-9-9-1001", true));
        assert_eq!(HelperConfig::parse(&config.to_text()), config);
        assert!(HelperConfig::parse("garbage").owners.is_empty());
    }

    #[test]
    fn the_pipe_dacl_names_system_administrators_and_owners_only() {
        let owners = vec![
            "S-1-5-21-1-2-3-1001".to_owned(),
            "S-1-1-0".to_owned(),
            "S-1-5-21-1-2-3-4)(A;;GA;;;WD".to_owned(),
        ];
        assert_eq!(
            pipe_sddl(&owners),
            "D:P(A;;GA;;;S-1-5-18)(A;;GA;;;S-1-5-32-544)(A;;GRGW;;;S-1-5-21-1-2-3-1001)"
        );
        assert_eq!(
            pipe_sddl(&[]),
            "D:P(A;;GA;;;S-1-5-18)(A;;GA;;;S-1-5-32-544)"
        );
    }

    #[test]
    fn responses_parse() {
        assert_eq!(
            response_line(&ok_response("x")),
            "{\"ok\":true,\"output\":\"x\"}\n"
        );
        assert_eq!(
            parse_response(&response_line(&ping_response("1.0.7"))).unwrap()["version"],
            "1.0.7"
        );
        assert_eq!(
            parse_response(&response_line(&error_response(NOT_OWNER))).unwrap_err(),
            "not_owner"
        );
        assert!(parse_response("").is_err());
        assert!(parse_response("{\"output\":\"x\"}").is_err());
        assert_eq!(
            status_value(true, false, "", &["S-1-5-21-1-2-3-4".into()]),
            json!({"installed":true,"running":false,"version":"","owners":["S-1-5-21-1-2-3-4"]})
        );
    }

    #[test]
    fn the_agent_maps_its_service_actions() {
        assert!(is_needs_admin(crate::windows_services::NEEDS_ADMIN));
        assert!(!is_needs_admin("protected_service: x"));
        assert_eq!(
            service_request(" Spooler ", "restart"),
            Some(HelperRequest::ServiceAction {
                name: "Spooler".into(),
                action: "restart".into()
            })
        );
        assert_eq!(
            service_request("Spooler", "enable"),
            Some(HelperRequest::ServiceStartMode {
                name: "Spooler".into(),
                mode: "auto".into()
            })
        );
        assert_eq!(
            service_request("Spooler", "disable"),
            Some(HelperRequest::ServiceStartMode {
                name: "Spooler".into(),
                mode: "disabled".into()
            })
        );
        assert_eq!(service_request("Spooler", "mask"), None);
    }

    #[test]
    fn audit_lines_are_one_json_line_and_the_log_rotates() {
        let line = audit_line(
            "2026-12-13T10:00:00Z",
            "S-1-5-21-1-2-3-1001",
            "service_action",
            "Spooler\nrestart",
            &Ok(()),
        );
        assert!(line.ends_with('\n'));
        assert_eq!(line.matches('\n').count(), 1);
        let v: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(v["op"], "service_action");
        assert_eq!(v["ok"], true);
        assert!(v.get("error").is_none());
        let refused = audit_line("t", "S-1-5-21-1-2-3-9", "ping", "", &Err(NOT_OWNER.into()));
        let v: Value = serde_json::from_str(&refused).unwrap();
        assert_eq!(
            (v["ok"].clone(), v["error"].clone()),
            (json!(false), json!("not_owner"))
        );

        let dir = std::env::temp_dir().join(format!("wc-helper-audit-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        append_audit(&dir, &line).unwrap();
        append_audit(&dir, &refused).unwrap();
        let text = std::fs::read_to_string(dir.join(LOG_FILE)).unwrap();
        assert_eq!(text.lines().count(), 2);
        // At 1 MB the log moves to helper.log.1 (one old file kept).
        std::fs::write(dir.join(LOG_FILE), vec![b'x'; LOG_ROTATE_BYTES as usize]).unwrap();
        std::fs::write(dir.join(OLD_LOG_FILE), b"older").unwrap();
        append_audit(&dir, &line).unwrap();
        assert_eq!(
            std::fs::metadata(dir.join(OLD_LOG_FILE)).unwrap().len(),
            LOG_ROTATE_BYTES
        );
        assert_eq!(std::fs::read_to_string(dir.join(LOG_FILE)).unwrap(), line);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn paths_are_under_the_admin_only_folders() {
        assert_eq!(
            install_exe(Path::new(r"C:\Program Files")),
            Path::new(r"C:\Program Files")
                .join("WECOMMANDER Helper")
                .join("wecommander-agent.exe")
        );
        assert_eq!(
            data_dir(Path::new(r"C:\ProgramData")),
            Path::new(r"C:\ProgramData").join("WECOMMANDER")
        );
    }
}
