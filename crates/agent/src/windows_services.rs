//! Windows services (the Service Control Manager) for `service_list` and
//! `service_action`, in the same JSON shapes as the systemd services on
//! Linux (`wc_server::services`), so the apps' Servisler screen and the MCP
//! tools need nothing new; and the PowerShell half of `log_query`'s
//! `eventlog` source (log_ops.rs).
//!
//! PowerShell runs as `powershell.exe -NoProfile -NonInteractive
//! -EncodedCommand <script>` from System32. The scripts are constants: the
//! only request values (a service name already checked with
//! [`is_valid_windows_service_name`], an action from a fixed list, numbers)
//! reach them as environment variables, never as script text. Every script
//! prints one JSON object (`{"error": …}` when it failed).
//!
//! Reading needs no administrator. A change needs the agent to run elevated
//! or as LocalSystem, names only a service the SCM lists, never touches the
//! services that keep Windows reachable or WECOMMANDER's own
//! ([`is_protected_windows_service`]) and returns the exact command it ran.
//! `Stop-Service` and `Restart-Service` run without `-Force`: a service with
//! running dependents is refused by Windows and the error is returned.
//!
//! Parsing and mapping are plain functions, compiled and tested on every OS;
//! only the process part is Windows-only.
#![cfg_attr(not(windows), allow(dead_code))]

use serde::Deserialize;
use serde_json::Value;
use wc_server::{
    Service, ServiceActionResult, ServiceList, ServiceSummary, MAX_SERVICES, SERVICE_ACTIONS,
};

/// Services that keep Windows running or reachable (RPC, DCOM, WMI, the
/// event log, sign-in, RDP, WinRM, SSH, DNS/DHCP, the firewall, the task
/// scheduler, group policy, Defender). Compared case-insensitively.
pub const PROTECTED_WINDOWS_SERVICES: [&str; 23] = [
    "RpcSs",
    "RpcEptMapper",
    "DcomLaunch",
    "EventLog",
    "Winmgmt",
    "LSM",
    "SamSs",
    "TermService",
    "WinRM",
    "sshd",
    "Dnscache",
    "Dhcp",
    "nsi",
    "BFE",
    "mpssvc",
    "LanmanWorkstation",
    "Schedule",
    "PlugPlay",
    "Power",
    "ProfSvc",
    "CryptSvc",
    "gpsvc",
    "WinDefend",
];

/// WECOMMANDER's own services: the agent's (`WebRisingCommender`) and any
/// `wecommander*` one.
const OWN_PREFIXES: [&str; 2] = ["wecommander", "webrisingcommender"];

pub const NEEDS_ADMIN: &str = "needs_admin: Bu işlem için ajanın Windows'ta yönetici (Administrator) olarak ya da LocalSystem hizmeti olarak çalışması gerekir.";

/// Events read at most per log (System and Application) for `eventlog`.
pub const EVENTLOG_MAX_PER_LOG: usize = 2500;

pub fn is_protected_windows_service(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    OWN_PREFIXES.iter().any(|p| lower.starts_with(p))
        || PROTECTED_WINDOWS_SERVICES
            .iter()
            .any(|p| p.eq_ignore_ascii_case(name))
}

/// A service name a change or a log read may name: `[A-Za-z0-9_.@-]`,
/// 1-256 characters, never an option (`-x`). Names with spaces are listed
/// but cannot be changed from here.
pub fn is_valid_windows_service_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 256
        && !name.starts_with('-')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_.@-".contains(c))
}

// ---- mapping ----------------------------------------------------------------

/// One `Win32_Service` row as `ConvertTo-Json` prints it.
#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "PascalCase", default)]
struct Row {
    name: Option<String>,
    display_name: Option<String>,
    state: Option<String>,
    start_mode: Option<String>,
    process_id: Option<u64>,
}

/// `Running` → (`active`, `running`), `Stop Pending` → (`deactivating`,
/// `stop-pending`)…: systemd's words for the SCM state.
pub fn map_state(state: &str) -> (String, String) {
    let sub = state.trim().to_ascii_lowercase().replace(' ', "-");
    let active = match sub.as_str() {
        "running" => "active",
        "stopped" | "paused" => "inactive",
        "start-pending" | "continue-pending" => "activating",
        "stop-pending" | "pause-pending" => "deactivating",
        _ => "unknown",
    };
    (active.to_owned(), sub)
}

/// The start mode in systemd's `unitFileState` words: `Auto` (delayed or
/// not) → `enabled`, `Manual` → `manual`, `Disabled` → `disabled`, `Boot`
/// and `System` (drivers) → `static`.
pub fn map_start_mode(mode: &str) -> String {
    match mode.trim().to_ascii_lowercase().as_str() {
        "auto" | "automatic" => "enabled".into(),
        "manual" => "manual".into(),
        "disabled" => "disabled".into(),
        "boot" | "system" => "static".into(),
        other => other.to_owned(),
    }
}

fn service_from_row(row: Row) -> Option<Service> {
    let unit = row.name.filter(|n| !n.trim().is_empty())?;
    let (active_state, sub_state) = map_state(row.state.as_deref().unwrap_or(""));
    Some(Service {
        protected: is_protected_windows_service(&unit),
        description: row.display_name.unwrap_or_default(),
        load_state: "loaded".into(),
        active_state,
        sub_state,
        unit_file_state: map_start_mode(row.start_mode.as_deref().unwrap_or("")),
        main_pid: row
            .process_id
            .filter(|p| *p > 0)
            .and_then(|p| u32::try_from(p).ok()),
        memory_bytes: None,
        since: None,
        restarts: None,
        unit,
    })
}

/// The items of a JSON value PowerShell printed for a list: an array, a
/// single object (one item), null (none), or Windows PowerShell 5.1's
/// `{"value": [...], "Count": n}` wrapping of arrays.
pub(crate) fn json_items(value: Value) -> Vec<Value> {
    match value {
        Value::Array(items) => items,
        Value::Null => Vec::new(),
        Value::Object(mut object) => {
            if object.contains_key("Count") {
                if let Some(Value::Array(items)) = object.remove("value") {
                    return items;
                }
            }
            vec![Value::Object(object)]
        }
        other => vec![other],
    }
}

/// The JSON object a script printed; `{"error": …}` is its failure.
pub fn parse_script_output(stdout: &str) -> Result<Value, String> {
    let text = stdout.trim_start_matches('\u{feff}').trim();
    // Anything PowerShell printed before the object (a stray warning) is
    // skipped: then the object is the last line.
    let last = text
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("");
    let value: Value = serde_json::from_str(text)
        .or_else(|_| serde_json::from_str(last.trim()))
        .map_err(|_| {
            format!(
                "PowerShell beklenmeyen bir yanıt verdi: {}",
                text.chars().take(300).collect::<String>()
            )
        })?;
    if let Some(error) = value.get("error").and_then(Value::as_str) {
        return Err(format!("PowerShell hatası: {}", error.trim()));
    }
    Ok(value)
}

fn rows(value: Value) -> Vec<Row> {
    json_items(value)
        .into_iter()
        .filter_map(|v| serde_json::from_value::<Row>(v).ok())
        .collect()
}

/// The service list from the list script's output (`{admin, services}`).
pub fn parse_service_list(stdout: &str) -> Result<ServiceList, String> {
    let mut value = parse_script_output(stdout)?;
    let admin = value.get("admin").and_then(Value::as_bool).unwrap_or(false);
    let mut items: Vec<Service> = rows(
        value
            .get_mut("services")
            .map(Value::take)
            .unwrap_or_default(),
    )
    .into_iter()
    .filter_map(service_from_row)
    .collect();
    items.sort_by_key(|s| s.unit.to_ascii_lowercase());
    items.dedup_by(|a, b| a.unit.eq_ignore_ascii_case(&b.unit));
    let truncated = items.len() > MAX_SERVICES;
    items.truncate(MAX_SERVICES);
    let summary = ServiceSummary {
        total: items.len(),
        running: items.iter().filter(|s| s.sub_state == "running").count(),
        failed: items.iter().filter(|s| s.active_state == "failed").count(),
    };
    Ok(ServiceList {
        privilege: if admin { "admin".into() } else { String::new() },
        items,
        summary,
        truncated,
    })
}

// ---- changes ----------------------------------------------------------------

/// The PowerShell command for one action, as it runs.
pub fn action_command(name: &str, action: &str) -> Result<String, String> {
    Ok(match action {
        "start" => format!("Start-Service -Name {name}"),
        "stop" => format!("Stop-Service -Name {name}"),
        "restart" => format!("Restart-Service -Name {name}"),
        "enable" => format!("Set-Service -Name {name} -StartupType Automatic"),
        "disable" => format!("Set-Service -Name {name} -StartupType Disabled"),
        // Only the admin helper's `service_start_mode` asks for this one
        // (SERVICE_ACTIONS has no "manual", so check_action_request refuses it).
        "manual" => format!("Set-Service -Name {name} -StartupType Manual"),
        _ => {
            return Err(format!(
                "Geçersiz işlem: {} (start, stop, restart, enable ya da disable).",
                action.chars().take(40).collect::<String>()
            ))
        }
    })
}

fn protected_message(name: &str) -> String {
    format!("protected_service: {name} korunan bir servis: Windows'un çalışmasını ya da bu bilgisayara erişimi (RPC, WMI, Olay Günlüğü, oturum, ağ, güvenlik duvarı, RDP, WinRM, SSH) ya da WECOMMANDER'ın kendisini ayakta tutar; buradan başlatılamaz, durdurulamaz, yeniden başlatılamaz ve açılış ayarı değiştirilemez.")
}

/// Everything checked before anything runs: the action, the name and the
/// protected list.
pub fn check_action_request(name: &str, action: &str) -> Result<(), String> {
    if !SERVICE_ACTIONS.contains(&action) {
        return Err(format!(
            "Geçersiz işlem: {} (start, stop, restart, enable ya da disable).",
            action.chars().take(40).collect::<String>()
        ));
    }
    if !is_valid_windows_service_name(name) {
        return Err(format!(
            "Geçersiz servis adı: {} (harf, rakam, _ . @ -; service_list'teki ad).",
            name.chars().take(80).collect::<String>()
        ));
    }
    if is_protected_windows_service(name) {
        return Err(protected_message(name));
    }
    Ok(())
}

/// The service's name as the SCM lists it (names are case-insensitive), or
/// why it cannot be changed.
pub fn find_listed(list: &ServiceList, name: &str) -> Result<String, String> {
    let found = list
        .items
        .iter()
        .find(|s| s.unit.eq_ignore_ascii_case(name))
        .ok_or_else(|| format!("Bu servis bulunamadı: {name}"))?;
    if found.protected || is_protected_windows_service(&found.unit) {
        return Err(protected_message(&found.unit));
    }
    if !is_valid_windows_service_name(&found.unit) {
        return Err(format!("Geçersiz servis adı: {}", found.unit));
    }
    Ok(found.unit.clone())
}

/// The result of the action script (`{ok, output, services}`).
pub fn action_result(
    name: &str,
    action: &str,
    command: String,
    stdout: &str,
) -> Result<ServiceActionResult, String> {
    let mut value = parse_script_output(stdout)?;
    let output = value
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .lines()
        .rev()
        .take(20)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join("\n");
    if value.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(format!("{command} başarısız oldu: {output}")
            .trim()
            .trim_end_matches(':')
            .to_owned());
    }
    let row = rows(
        value
            .get_mut("services")
            .map(Value::take)
            .unwrap_or_default(),
    )
    .into_iter()
    .find(|r| {
        r.name
            .as_deref()
            .is_some_and(|n| n.eq_ignore_ascii_case(name))
    });
    let (active_state, sub_state, unit_file_state) = match row {
        Some(row) => {
            let (active, sub) = map_state(row.state.as_deref().unwrap_or(""));
            (
                active,
                sub,
                map_start_mode(row.start_mode.as_deref().unwrap_or("")),
            )
        }
        None => (String::new(), String::new(), String::new()),
    };
    Ok(ServiceActionResult {
        ok: true,
        unit: name.to_owned(),
        action: action.to_owned(),
        command,
        active_state,
        sub_state,
        unit_file_state,
        output,
    })
}

// ---- Event Log --------------------------------------------------------------

/// One event as the event script prints it.
#[derive(Deserialize, Debug, Default, Clone, PartialEq)]
#[serde(default)]
pub struct WinEvent {
    /// Unix milliseconds (UTC).
    pub t: i64,
    pub id: u32,
    /// 1 critical, 2 error, 3 warning, 4 information, 0 log always, 5 verbose.
    pub level: u8,
    pub provider: String,
    pub log: String,
    pub message: Option<String>,
}

#[derive(Debug, Default, PartialEq)]
pub struct EventRead {
    /// The service's display name (empty when no service has this name).
    pub display_name: String,
    pub events: Vec<WinEvent>,
    /// Logs whose read stopped at [`EVENTLOG_MAX_PER_LOG`].
    pub full: Vec<String>,
    /// Logs that could not be read, with why.
    pub errors: Vec<String>,
}

/// The `Level` values Get-WinEvent is asked for at a `log_query` level
/// (empty: every level).
pub fn eventlog_levels(level: &str) -> &'static str {
    match level {
        "error" => "1,2",
        "warning" => "1,2,3",
        "info" => "0,1,2,3,4",
        _ => "",
    }
}

/// The event script's output, newest first.
pub fn parse_events(stdout: &str) -> Result<EventRead, String> {
    let mut value = parse_script_output(stdout)?;
    let strings = |v: Option<&mut Value>| -> Vec<String> {
        json_items(v.map(Value::take).unwrap_or_default())
            .into_iter()
            .filter_map(|s| s.as_str().map(str::to_owned))
            .collect()
    };
    let mut events: Vec<WinEvent> =
        json_items(value.get_mut("events").map(Value::take).unwrap_or_default())
            .into_iter()
            .filter_map(|v| serde_json::from_value(v).ok())
            .collect();
    events.sort_by_key(|e| std::cmp::Reverse(e.t));
    Ok(EventRead {
        display_name: value
            .get("displayName")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        full: strings(value.get_mut("full")),
        errors: strings(value.get_mut("errors")),
        events,
    })
}

/// Whether an event belongs to a service: its own provider, or the Service
/// Control Manager speaking about it by display name or name.
pub fn event_matches_service(event: &WinEvent, name: &str, display_name: &str) -> bool {
    if event.provider.eq_ignore_ascii_case(name) {
        return true;
    }
    if !event
        .provider
        .eq_ignore_ascii_case("Service Control Manager")
    {
        return false;
    }
    let message = event.message.as_deref().unwrap_or("").to_lowercase();
    (!display_name.is_empty() && message.contains(&display_name.to_lowercase()))
        || message.contains(&name.to_lowercase())
}

/// The text shown for an event without a message resource.
pub fn event_message(event: &WinEvent) -> String {
    match event.message.as_deref().map(str::trim) {
        Some(m) if !m.is_empty() => m.to_owned(),
        _ => format!(
            "(no message) event {} from {} ({})",
            event.id, event.provider, event.log
        ),
    }
}

// ---- PowerShell -------------------------------------------------------------

const PRELUDE: &str = "$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
";

const LIST_SCRIPT: &str = "$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$services = @(Get-CimInstance -ClassName Win32_Service | Select-Object Name,DisplayName,State,StartMode,ProcessId,Status,DelayedAutoStart)
[pscustomobject]@{ admin = $admin; services = $services } | ConvertTo-Json -Compress -Depth 4
";

const ACTION_SCRIPT: &str = "$n = $env:WC_SERVICE_NAME
$a = $env:WC_SERVICE_ACTION
$ok = $true
$out = ''
try {
  $r = switch ($a) {
    'start' { Start-Service -Name $n -ErrorAction Stop }
    'stop' { Stop-Service -Name $n -ErrorAction Stop }
    'restart' { Restart-Service -Name $n -ErrorAction Stop }
    'enable' { Set-Service -Name $n -StartupType Automatic -ErrorAction Stop }
    'disable' { Set-Service -Name $n -StartupType Disabled -ErrorAction Stop }
    'manual' { Set-Service -Name $n -StartupType Manual -ErrorAction Stop }
    default { throw 'unknown action' }
  }
  $out = ($r | Out-String)
} catch { $ok = $false; $out = [string]$_.Exception.Message }
$s = @(Get-CimInstance -ClassName Win32_Service -Filter (\"Name='\" + $n + \"'\") | Select-Object Name,State,StartMode,DelayedAutoStart)
[pscustomobject]@{ ok = $ok; output = $out; services = $s } | ConvertTo-Json -Compress -Depth 4
";

const EVENTS_SCRIPT: &str = "$since = [int64]$env:WC_SINCE_MS
$max = [int]$env:WC_MAX_EVENTS
$unit = $env:WC_UNIT
$display = ''
$cond = \"TimeCreated[timediff(@SystemTime) <= $since]\"
if ($env:WC_LEVELS) {
  $cond += ' and (' + ((@($env:WC_LEVELS -split ',') | ForEach-Object { 'Level=' + [int]$_ }) -join ' or ') + ')'
}
if ($unit) {
  $svc = Get-Service -Name $unit -ErrorAction SilentlyContinue
  if ($svc) { $display = [string]$svc.DisplayName }
  $cond += \" and Provider[@Name='$unit' or @Name='Service Control Manager']\"
}
$xpath = \"*[System[$cond]]\"
$events = New-Object System.Collections.Generic.List[object]
$full = @()
$errors = @()
foreach ($log in @('System', 'Application')) {
  $got = @()
  try {
    $got = @(Get-WinEvent -LogName $log -FilterXPath $xpath -MaxEvents $max -ErrorAction Stop)
  } catch {
    if ([string]$_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { $errors += ($log + ': ' + [string]$_.Exception.Message) }
  }
  if ($got.Count -ge $max) { $full += $log }
  foreach ($e in $got) {
    $msg = $null
    try { $msg = $e.Message } catch {}
    $t = 0
    if ($e.TimeCreated) { $t = [DateTimeOffset]::new($e.TimeCreated).ToUnixTimeMilliseconds() }
    $events.Add([pscustomobject]@{ t = $t; id = [int]$e.Id; level = [int]$e.Level; provider = [string]$e.ProviderName; log = [string]$e.LogName; message = $msg })
  }
}
[pscustomobject]@{ displayName = $display; full = @($full); errors = @($errors); events = $events.ToArray() } | ConvertTo-Json -Compress -Depth 4
";

/// The whole script: the prelude, then the body in a `try` whose failure is
/// printed as `{"error": …}`.
fn full_script(body: &str) -> String {
    format!("{PRELUDE}try {{\n{body}}} catch {{ [pscustomobject]@{{ error = [string]$_.Exception.Message }} | ConvertTo-Json -Compress }}\n")
}

/// `-EncodedCommand`'s argument: base64 of the UTF-16LE script.
fn encode_script(script: &str) -> String {
    use base64::Engine;
    let utf16: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    base64::engine::general_purpose::STANDARD.encode(utf16)
}

/// Every variable the scripts read; the ones a call does not set are
/// removed so the agent's own environment never leaks into a script.
const SCRIPT_VARIABLES: [&str; 6] = [
    "WC_SERVICE_NAME",
    "WC_SERVICE_ACTION",
    "WC_SINCE_MS",
    "WC_MAX_EVENTS",
    "WC_UNIT",
    "WC_LEVELS",
];

#[cfg(windows)]
fn powershell_program() -> std::path::PathBuf {
    std::env::var_os("SystemRoot")
        .map(|root| {
            std::path::PathBuf::from(root)
                .join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe")
        })
        .filter(|path| path.is_file())
        .unwrap_or_else(|| std::path::PathBuf::from("powershell.exe"))
}

/// Runs one script; stdout (capped) or why PowerShell printed nothing.
#[cfg(windows)]
pub(crate) async fn powershell(
    body: &str,
    vars: &[(&str, String)],
    secs: u64,
) -> Result<String, String> {
    const MAX_STDOUT: usize = 48 * 1024 * 1024;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut command = tokio::process::Command::new(powershell_program());
    command
        .args(["-NoProfile", "-NonInteractive", "-EncodedCommand"])
        .arg(encode_script(&full_script(body)))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .creation_flags(CREATE_NO_WINDOW);
    for key in SCRIPT_VARIABLES {
        match vars.iter().find(|(k, _)| *k == key) {
            Some((_, value)) => command.env(key, value),
            None => command.env_remove(key),
        };
    }
    let child = command
        .spawn()
        .map_err(|e| format!("PowerShell başlatılamadı: {e}"))?;
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(secs),
        child.wait_with_output(),
    )
    .await
    .map_err(|_| format!("PowerShell {secs} saniyede yanıt vermedi."))?
    .map_err(|e| e.to_string())?;
    let mut stdout = out.stdout;
    stdout.truncate(MAX_STDOUT);
    let stdout = String::from_utf8_lossy(&stdout).into_owned();
    if stdout.trim().is_empty() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "PowerShell yanıt vermedi (çıkış kodu {}): {}",
            out.status.code().unwrap_or(-1),
            stderr.trim().chars().take(300).collect::<String>()
        ));
    }
    Ok(stdout)
}

/// Every Windows service (at most [`MAX_SERVICES`]), sorted by name.
#[cfg(windows)]
pub async fn service_list() -> Result<ServiceList, String> {
    parse_service_list(&powershell(LIST_SCRIPT, &[], 25).await?)
}

/// Starts, stops, restarts, enables or disables one service the SCM lists.
#[cfg(windows)]
pub async fn service_action(unit: &str, action: &str) -> Result<ServiceActionResult, String> {
    let unit = unit.trim();
    check_action_request(unit, action)?;
    run_checked_action(unit, action).await
}

/// The start mode for the admin helper (windows_helper.rs): `auto`,
/// `manual` or `disabled`, with the same name and protected-list checks as
/// [`service_action`].
#[cfg(windows)]
pub async fn service_start_mode(unit: &str, mode: &str) -> Result<ServiceActionResult, String> {
    let unit = unit.trim();
    let action = start_mode_action(mode)?;
    check_action_request(unit, "enable")?;
    run_checked_action(unit, action).await
}

/// `auto` → `enable`, `disabled` → `disable`, `manual` → `manual`.
pub fn start_mode_action(mode: &str) -> Result<&'static str, String> {
    match mode {
        "auto" => Ok("enable"),
        "disabled" => Ok("disable"),
        "manual" => Ok("manual"),
        _ => Err(format!(
            "Geçersiz açılış ayarı: {} (auto, manual ya da disabled).",
            mode.chars().take(40).collect::<String>()
        )),
    }
}

/// Runs an action whose request [`check_action_request`] already accepted.
#[cfg(windows)]
async fn run_checked_action(unit: &str, action: &str) -> Result<ServiceActionResult, String> {
    let list = service_list().await?;
    let name = find_listed(&list, unit)?;
    if list.privilege.is_empty() {
        return Err(NEEDS_ADMIN.into());
    }
    let command = action_command(&name, action)?;
    let out = powershell(
        ACTION_SCRIPT,
        &[
            ("WC_SERVICE_NAME", name.clone()),
            ("WC_SERVICE_ACTION", action.to_owned()),
        ],
        180,
    )
    .await?;
    action_result(&name, action, command, &out)
}

/// System and Application events of the last `since_minutes`, at most
/// [`EVENTLOG_MAX_PER_LOG`] per log; with `unit`, only its provider's and
/// the Service Control Manager's (filtered further by the caller).
#[cfg(windows)]
pub async fn read_events(
    since_minutes: u64,
    level: &str,
    unit: Option<&str>,
    secs: u64,
) -> Result<EventRead, String> {
    let mut vars = vec![
        ("WC_SINCE_MS", (since_minutes * 60_000).to_string()),
        ("WC_MAX_EVENTS", EVENTLOG_MAX_PER_LOG.to_string()),
        ("WC_LEVELS", eventlog_levels(level).to_owned()),
    ];
    if let Some(unit) = unit {
        if !is_valid_windows_service_name(unit) {
            return Err("invalid unit name".into());
        }
        vars.push(("WC_UNIT", unit.to_owned()));
    }
    parse_events(&powershell(EVENTS_SCRIPT, &vars, secs).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Shaped like `Get-CimInstance Win32_Service | Select-Object … |
    // ConvertTo-Json -Compress` on Windows 11 / Server 2022.
    const LIST: &str = r#"{"admin":true,"services":[{"Name":"Spooler","DisplayName":"Print Spooler","State":"Running","StartMode":"Auto","ProcessId":2844,"Status":"OK","DelayedAutoStart":false},{"Name":"EventLog","DisplayName":"Windows Event Log","State":"Running","StartMode":"Auto","ProcessId":1520,"Status":"OK","DelayedAutoStart":false},{"Name":"wuauserv","DisplayName":"Windows Update","State":"Stopped","StartMode":"Manual","ProcessId":0,"Status":"OK","DelayedAutoStart":false},{"Name":"BITS","DisplayName":"Background Intelligent Transfer Service","State":"Start Pending","StartMode":"Auto","ProcessId":1200,"Status":"OK","DelayedAutoStart":true},{"Name":"Fax","DisplayName":"Fax","State":"Paused","StartMode":"Disabled","ProcessId":0,"Status":"OK","DelayedAutoStart":null},{"Name":"WebRisingCommender","DisplayName":"WECOMMANDER Agent","State":"Running","StartMode":"Auto","ProcessId":4100,"Status":"OK","DelayedAutoStart":false},{"Name":"disk","DisplayName":"Disk Driver","State":"Stop Pending","StartMode":"Boot","ProcessId":null,"Status":"OK","DelayedAutoStart":null},{"Name":"Bonjour Service","DisplayName":"Bonjour-Dienst","State":"Weird","StartMode":"System","ProcessId":0}]}"#;

    #[test]
    fn the_service_list_maps_win32_service_rows() {
        let list = parse_service_list(LIST).unwrap();
        assert_eq!(list.privilege, "admin");
        assert!(!list.truncated);
        let units: Vec<&str> = list.items.iter().map(|s| s.unit.as_str()).collect();
        assert_eq!(
            units,
            [
                "BITS",
                "Bonjour Service",
                "disk",
                "EventLog",
                "Fax",
                "Spooler",
                "WebRisingCommender",
                "wuauserv"
            ]
        );
        let get = |u: &str| list.items.iter().find(|s| s.unit == u).unwrap();
        let spooler = get("Spooler");
        assert_eq!(spooler.description, "Print Spooler");
        assert_eq!(spooler.load_state, "loaded");
        assert_eq!(
            (
                spooler.active_state.as_str(),
                spooler.sub_state.as_str(),
                spooler.unit_file_state.as_str()
            ),
            ("active", "running", "enabled")
        );
        assert_eq!(spooler.main_pid, Some(2844));
        assert_eq!(
            (spooler.memory_bytes, spooler.since, spooler.restarts),
            (None, None, None)
        );
        assert!(!spooler.protected);
        let wu = get("wuauserv");
        assert_eq!(
            (
                wu.active_state.as_str(),
                wu.sub_state.as_str(),
                wu.unit_file_state.as_str()
            ),
            ("inactive", "stopped", "manual")
        );
        assert_eq!(wu.main_pid, None);
        assert!(!wu.protected, "Windows Update is not protected");
        let bits = get("BITS");
        assert_eq!(
            (
                bits.active_state.as_str(),
                bits.sub_state.as_str(),
                bits.unit_file_state.as_str()
            ),
            ("activating", "start-pending", "enabled"),
            "delayed auto start is still enabled"
        );
        let fax = get("Fax");
        assert_eq!(
            (
                fax.active_state.as_str(),
                fax.sub_state.as_str(),
                fax.unit_file_state.as_str()
            ),
            ("inactive", "paused", "disabled")
        );
        let disk = get("disk");
        assert_eq!(
            (disk.active_state.as_str(), disk.unit_file_state.as_str()),
            ("deactivating", "static")
        );
        assert_eq!(get("Bonjour Service").active_state, "unknown");
        assert!(get("EventLog").protected);
        assert!(get("WebRisingCommender").protected);
        assert_eq!(
            list.summary,
            ServiceSummary {
                total: 8,
                running: 3,
                failed: 0
            }
        );
        let json = serde_json::to_value(&list).unwrap();
        assert_eq!(json["items"][0]["unitFileState"], "enabled");
        assert_eq!(json["items"][0]["mainPid"], 1200);
        assert!(json["items"][0]["memoryBytes"].is_null());
        assert_eq!(json["summary"]["running"], 3);
    }

    #[test]
    fn a_single_service_an_empty_list_and_wrapped_arrays_parse() {
        let one = parse_service_list(
            "\u{feff}{\"admin\":false,\"services\":{\"Name\":\"Spooler\",\"DisplayName\":\"Print Spooler\",\"State\":\"Stopped\",\"StartMode\":\"Manual\",\"ProcessId\":0}}\r\n",
        )
        .unwrap();
        assert_eq!(one.privilege, "");
        assert_eq!(one.items.len(), 1);
        assert_eq!(one.items[0].unit, "Spooler");
        let none = parse_service_list(r#"{"admin":false,"services":null}"#).unwrap();
        assert!(none.items.is_empty());
        let wrapped = parse_service_list(
            r#"{"admin":true,"services":{"value":[{"Name":"A"},{"Name":"B"}],"Count":2}}"#,
        )
        .unwrap();
        assert_eq!(wrapped.items.len(), 2);
        assert!(parse_service_list(r#"{"error":"Access denied"}"#)
            .unwrap_err()
            .contains("Access denied"));
        assert!(parse_service_list("garbage").is_err());
        let warned =
            parse_service_list("WARNING: something\r\n{\"admin\":true,\"services\":[]}\r\n")
                .unwrap();
        assert_eq!(warned.privilege, "admin");
        let many: Vec<String> = (0..MAX_SERVICES + 5)
            .map(|i| format!("{{\"Name\":\"svc{i:05}\",\"State\":\"Running\"}}"))
            .collect();
        let capped = parse_service_list(&format!("{{\"services\":[{}]}}", many.join(","))).unwrap();
        assert!(capped.truncated);
        assert_eq!(capped.items.len(), MAX_SERVICES);
        assert_eq!(capped.summary.running, MAX_SERVICES);
    }

    #[test]
    fn states_and_start_modes_map_to_systemd_words() {
        for (state, active, sub) in [
            ("Running", "active", "running"),
            ("Stopped", "inactive", "stopped"),
            ("Start Pending", "activating", "start-pending"),
            ("Stop Pending", "deactivating", "stop-pending"),
            ("Paused", "inactive", "paused"),
            ("Continue Pending", "activating", "continue-pending"),
            ("Pause Pending", "deactivating", "pause-pending"),
            ("Unknown", "unknown", "unknown"),
            ("", "unknown", ""),
        ] {
            assert_eq!(map_state(state), (active.to_owned(), sub.to_owned()));
        }
        for (mode, file) in [
            ("Auto", "enabled"),
            ("Automatic", "enabled"),
            ("Manual", "manual"),
            ("Disabled", "disabled"),
            ("Boot", "static"),
            ("System", "static"),
        ] {
            assert_eq!(map_start_mode(mode), file);
        }
    }

    #[test]
    fn the_protected_list_and_names_are_checked_case_insensitively() {
        for name in [
            "EventLog",
            "eventlog",
            "RPCSS",
            "winmgmt",
            "TermService",
            "WinRM",
            "sshd",
            "WebRisingCommender",
            "wecommander-tray",
            "WECommanderAgent",
            "mpssvc",
            "WinDefend",
        ] {
            assert!(is_protected_windows_service(name), "{name}");
        }
        for name in ["Spooler", "wuauserv", "BITS", "MySQL80", "nginx"] {
            assert!(!is_protected_windows_service(name), "{name}");
        }
        for good in [
            "Spooler",
            "postgresql-x64-16",
            "MSSQL_SQLEXPRESS",
            "a.b@c",
            "x",
        ] {
            assert!(is_valid_windows_service_name(good), "{good}");
        }
        let long = "a".repeat(257);
        for bad in [
            "",
            "-x",
            "a b",
            "a;b",
            "$(id)",
            "a'b",
            "a\"b",
            "a*",
            "a?",
            "a[b]",
            "a\\b",
            long.as_str(),
        ] {
            assert!(!is_valid_windows_service_name(bad), "{bad}");
        }
    }

    #[test]
    fn bad_and_protected_requests_are_refused_before_anything_runs() {
        assert!(check_action_request("Spooler", "restart").is_ok());
        for (name, action, expect) in [
            ("Spooler", "mask", "Geçersiz işlem"),
            ("Spooler; Stop-Computer", "stop", "Geçersiz servis adı"),
            ("-Name", "stop", "Geçersiz servis adı"),
            ("EventLog", "stop", "protected_service"),
            ("eventlog", "disable", "korunan bir servis"),
            ("WebRisingCommender", "restart", "protected_service"),
        ] {
            let e = check_action_request(name, action).unwrap_err();
            assert!(e.contains(expect), "{name} {action}: {e}");
        }
        let list = parse_service_list(LIST).unwrap();
        assert_eq!(find_listed(&list, "spooler").unwrap(), "Spooler");
        assert!(find_listed(&list, "NoSuchService")
            .unwrap_err()
            .contains("bulunamadı"));
        assert!(find_listed(&list, "Bonjour Service")
            .unwrap_err()
            .contains("Geçersiz"));
        assert_eq!(
            action_command("Spooler", "enable").unwrap(),
            "Set-Service -Name Spooler -StartupType Automatic"
        );
        assert_eq!(
            action_command("Spooler", "stop").unwrap(),
            "Stop-Service -Name Spooler"
        );
        // "manual" is the helper's start mode only, never a service_action.
        assert!(check_action_request("Spooler", "manual").is_err());
        assert_eq!(
            action_command("Spooler", "manual").unwrap(),
            "Set-Service -Name Spooler -StartupType Manual"
        );
        assert_eq!(start_mode_action("auto"), Ok("enable"));
        assert_eq!(start_mode_action("manual"), Ok("manual"));
        assert_eq!(start_mode_action("disabled"), Ok("disable"));
        assert!(start_mode_action("boot").is_err());
    }

    #[test]
    fn an_action_reports_the_new_state_or_the_error() {
        let r = action_result(
            "Spooler",
            "stop",
            "Stop-Service -Name Spooler".into(),
            r#"{"ok":true,"output":"","services":[{"Name":"Spooler","State":"Stopped","StartMode":"Auto","DelayedAutoStart":false}]}"#,
        )
        .unwrap();
        assert_eq!(
            r,
            ServiceActionResult {
                ok: true,
                unit: "Spooler".into(),
                action: "stop".into(),
                command: "Stop-Service -Name Spooler".into(),
                active_state: "inactive".into(),
                sub_state: "stopped".into(),
                unit_file_state: "enabled".into(),
                output: String::new(),
            }
        );
        let one = action_result(
            "Spooler",
            "disable",
            "x".into(),
            r#"{"ok":true,"output":null,"services":{"Name":"Spooler","State":"Running","StartMode":"Disabled"}}"#,
        )
        .unwrap();
        assert_eq!(one.unit_file_state, "disabled");
        let e = action_result(
            "LanmanServer",
            "stop",
            "Stop-Service -Name LanmanServer".into(),
            r#"{"ok":false,"output":"Cannot stop service 'Server (LanmanServer)' because it has dependent services. It can only be stopped if the Force flag is set.","services":[]}"#,
        )
        .unwrap_err();
        assert!(
            e.starts_with("Stop-Service -Name LanmanServer başarısız oldu: Cannot stop service"),
            "{e}"
        );
    }

    #[test]
    fn events_parse_newest_first_and_match_a_service() {
        let read = parse_events(r#"{"displayName":"Print Spooler","full":["System"],"errors":[],"events":[{"t":1794873600000,"id":7036,"level":4,"provider":"Service Control Manager","log":"System","message":"The Print Spooler service entered the stopped state."},{"t":1794873700000,"id":372,"level":2,"provider":"PrintService","log":"Application","message":null},{"t":1794873650000,"id":1,"level":3,"provider":"Spooler","log":"Application","message":"slow"}]}"#).unwrap();
        assert_eq!(read.display_name, "Print Spooler");
        assert_eq!(read.full, ["System"]);
        assert!(read.errors.is_empty());
        let times: Vec<i64> = read.events.iter().map(|e| e.t).collect();
        assert_eq!(times, [1794873700000, 1794873650000, 1794873600000]);
        assert_eq!(
            event_message(&read.events[0]),
            "(no message) event 372 from PrintService (Application)"
        );
        let matches: Vec<bool> = read
            .events
            .iter()
            .map(|e| event_matches_service(e, "spooler", &read.display_name))
            .collect();
        assert_eq!(matches, [false, true, true]);
        // By name when there is no display name.
        let scm = &read.events[2];
        assert!(!event_matches_service(
            scm,
            "BITS",
            "Background Intelligent Transfer Service"
        ));
        // One event and none.
        let one = parse_events(r#"{"displayName":"","full":[],"errors":"System: denied","events":{"t":1,"id":2,"level":0,"provider":"p","log":"System","message":"m"}}"#).unwrap();
        assert_eq!(one.events.len(), 1);
        assert_eq!(one.errors, ["System: denied"]);
        assert!(parse_events(r#"{"events":[]}"#).unwrap().events.is_empty());
    }

    #[test]
    fn level_filters_follow_the_log_query_levels() {
        assert_eq!(eventlog_levels("error"), "1,2");
        assert_eq!(eventlog_levels("warning"), "1,2,3");
        assert_eq!(eventlog_levels("info"), "0,1,2,3,4");
        assert_eq!(eventlog_levels("debug"), "");
    }

    #[test]
    fn scripts_are_constants_with_request_values_in_variables() {
        for body in [LIST_SCRIPT, ACTION_SCRIPT, EVENTS_SCRIPT] {
            let script = full_script(body);
            assert!(script.starts_with("$ErrorActionPreference = 'Stop'"));
            assert!(script.contains("} catch { [pscustomobject]@{ error ="));
        }
        assert!(ACTION_SCRIPT.contains("$env:WC_SERVICE_NAME"));
        assert!(!ACTION_SCRIPT.contains("-Force"), "never forced");
        assert!(EVENTS_SCRIPT.contains("$env:WC_UNIT"));
        for var in SCRIPT_VARIABLES {
            assert!(
                [ACTION_SCRIPT, EVENTS_SCRIPT]
                    .iter()
                    .any(|s| s.contains(&format!("$env:{var}"))),
                "{var}"
            );
        }
        // UTF-16LE: "A" → 0x41 0x00.
        assert_eq!(encode_script("A"), "QQA=");
    }
}
