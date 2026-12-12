//! macOS launchd services (the system domain) for `service_list` and
//! `service_action`, in the same JSON shapes as the systemd services on
//! Linux (`wc_server::services`) and the Windows services
//! (windows_services.rs), so the apps' Servisler screen and the MCP tools
//! need nothing new; and the launchd half of `log_query`'s `unifiedlog`
//! source (log_ops.rs).
//!
//! The list is the system domain only (daemons, never per-user agents):
//! the services launchd has loaded (`launchctl print system`: PID, last exit
//! status, label), the daemons installed in /Library/LaunchDaemons and
//! /System/Library/LaunchDaemons that are not loaded, and whether each one
//! is enabled or disabled (`launchctl print-disabled system`).
//!
//! Every command is an argument vector from a fixed path (`/bin/launchctl`,
//! `/usr/bin/plutil`, `/usr/bin/log`), never a shell line; a label reaches
//! one only after [`is_valid_launchd_label`] and only when launchd lists it.
//! Reading needs no root. A change needs the agent to run as root or have
//! sudo without a password, never touches Apple's own daemons
//! (`com.apple.*`), OpenSSH or WECOMMANDER's own
//! ([`is_protected_macos_service`]) and returns the exact command it ran:
//!
//! - start: `launchctl kickstart system/<label>` (a daemon installed in
//!   /Library/LaunchDaemons but not loaded is bootstrapped first);
//! - restart: `launchctl kickstart -k system/<label>`;
//! - stop: `launchctl kill SIGTERM system/<label>`. A daemon with KeepAlive
//!   is started again by launchd at once; disable stops it for good;
//! - enable: `launchctl enable system/<label>`, then `launchctl bootstrap
//!   system <plist>` when its plist is in /Library/LaunchDaemons and it is
//!   not loaded;
//! - disable: `launchctl disable system/<label>`, then `launchctl bootout
//!   system/<label>` when it is loaded.
//!
//! Parsing and mapping are plain functions, compiled and tested on every OS;
//! only the process part is macOS-only.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::collections::{BTreeMap, HashMap};

use wc_server::{
    Service, ServiceActionResult, ServiceList, ServiceSummary, MAX_SERVICES, SERVICE_ACTIONS,
};

/// Labels never changed besides every `com.apple.*` one: OpenSSH.
const PROTECTED_LABELS: [&str; 1] = ["com.openssh.sshd"];

/// WECOMMANDER's own daemons: any label containing these.
const OWN_NAMES: [&str; 2] = ["wecommander", "webrisingcommender"];

/// Where system daemons are installed; the first is the only one a daemon
/// is ever bootstrapped from.
pub const LOCAL_DAEMONS: &str = "/Library/LaunchDaemons";
pub const SYSTEM_DAEMONS: &str = "/System/Library/LaunchDaemons";

pub const NEEDS_ROOT: &str = "needs_root: Bu işlem için ajanın macOS'ta root olarak çalışması ya da şifresiz sudo yetkisi olması gerekir.";

pub fn is_protected_macos_service(label: &str) -> bool {
    let lower = label.to_ascii_lowercase();
    lower.starts_with("com.apple.")
        || OWN_NAMES.iter().any(|n| lower.contains(n))
        || PROTECTED_LABELS
            .iter()
            .any(|p| p.eq_ignore_ascii_case(label))
}

/// A launchd label a change or a log read may name: `[A-Za-z0-9_.@-]`,
/// 1-256 characters, never an option (`-x`).
pub fn is_valid_launchd_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 256
        && !label.starts_with('-')
        && label
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_.@-".contains(c))
}

/// A program name the unified log predicate may name (a file name: letters,
/// digits, `_ . @ + -` and spaces, never a quote or a backslash).
pub fn is_valid_process_name(name: &str) -> bool {
    !name.trim().is_empty()
        && name.len() <= 256
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_.@+- ".contains(c))
}

// ---- parsing ------------------------------------------------------------------

/// A service launchd has loaded in the system domain.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Loaded {
    pub label: String,
    /// The running process (None when it does not run).
    pub pid: Option<u32>,
    /// The last exit status (negative: killed by that signal); None when it
    /// never exited.
    pub status: Option<i64>,
}

fn parse_loaded_row(pid: &str, status: &str, label: &str) -> Option<Loaded> {
    if label.is_empty() || pid.eq_ignore_ascii_case("pid") {
        return None;
    }
    Some(Loaded {
        label: label.to_owned(),
        pid: pid.parse::<u32>().ok().filter(|p| *p > 0),
        status: status.parse::<i64>().ok(),
    })
}

/// The `services = { … }` block of `launchctl print system`: one row per
/// service, `PID  STATUS  LABEL` (`0` or `-` for no PID or no status).
pub fn parse_print_services(text: &str) -> Vec<Loaded> {
    let mut out = Vec::new();
    let mut inside = false;
    let mut depth = 0usize;
    for line in text.lines() {
        let trimmed = line.trim();
        if !inside {
            if trimmed == "services = {" {
                inside = true;
                depth = 1;
            }
            continue;
        }
        if trimmed.ends_with('{') {
            depth += 1;
            continue;
        }
        if trimmed == "}" {
            depth -= 1;
            if depth == 0 {
                break;
            }
            continue;
        }
        if depth != 1 {
            continue;
        }
        let words: Vec<&str> = trimmed.split_whitespace().collect();
        if words.len() < 3 {
            continue;
        }
        // The label is the last word; the status may be printed with a
        // signal name in parentheses: `-9 (SIGKILL)`.
        let label = words[words.len() - 1];
        if let Some(row) = parse_loaded_row(words[0], words[1], label) {
            out.push(row);
        }
    }
    out
}

/// `launchctl list`: a `PID\tStatus\tLabel` header, then one row per job.
pub fn parse_launchctl_list(text: &str) -> Vec<Loaded> {
    text.lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            let (pid, status, label) = (words.next()?, words.next()?, words.next()?);
            if words.next().is_some() {
                return None;
            }
            parse_loaded_row(pid, status, label)
        })
        .collect()
}

/// `launchctl print-disabled system`: label -> disabled. Newer macOS
/// prints `"label" => disabled|enabled`, older `"label" => true|false`.
pub fn parse_print_disabled(text: &str) -> HashMap<String, bool> {
    let mut out = HashMap::new();
    let mut inside = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("disabled services = {") {
            inside = true;
            continue;
        }
        if !inside {
            continue;
        }
        if trimmed == "}" {
            break;
        }
        let Some((label, state)) = trimmed.split_once("=>") else {
            continue;
        };
        let label = label.trim().trim_matches('"');
        let disabled = match state.trim().trim_end_matches(';') {
            "disabled" | "true" => true,
            "enabled" | "false" => false,
            _ => continue,
        };
        if !label.is_empty() {
            out.insert(label.to_owned(), disabled);
        }
    }
    out
}

/// What a daemon's plist says.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct PlistInfo {
    pub label: String,
    /// `Program`, else `ProgramArguments[0]`.
    pub program: Option<String>,
    /// `Disabled` set to true in the plist itself.
    pub disabled: bool,
}

/// An XML property list's `Label`, `Program` (or `ProgramArguments[0]`)
/// and `Disabled`.
pub fn parse_plist_xml(xml: &str) -> Option<PlistInfo> {
    // Apple's plists carry a DOCTYPE (an external DTD, never fetched).
    let options = roxmltree::ParsingOptions {
        allow_dtd: true,
        ..roxmltree::ParsingOptions::default()
    };
    let doc = roxmltree::Document::parse_with_options(xml, options).ok()?;
    let dict = doc
        .root_element()
        .children()
        .find(|n| n.has_tag_name("dict"))?;
    let elements: Vec<roxmltree::Node> = dict.children().filter(|n| n.is_element()).collect();
    let mut info = PlistInfo::default();
    let mut arguments_program = None;
    for pair in elements.windows(2) {
        let (key, value) = (pair[0], pair[1]);
        if !key.has_tag_name("key") {
            continue;
        }
        match key.text().unwrap_or("").trim() {
            "Label" if value.has_tag_name("string") => {
                info.label = value.text().unwrap_or("").trim().to_owned();
            }
            "Program" if value.has_tag_name("string") => {
                info.program = value
                    .text()
                    .map(|t| t.trim().to_owned())
                    .filter(|t| !t.is_empty());
            }
            "ProgramArguments" if value.has_tag_name("array") => {
                arguments_program = value
                    .children()
                    .find(|n| n.has_tag_name("string"))
                    .and_then(|n| n.text())
                    .map(|t| t.trim().to_owned())
                    .filter(|t| !t.is_empty());
            }
            "Disabled" => info.disabled = value.has_tag_name("true"),
            _ => {}
        }
    }
    if info.program.is_none() {
        info.program = arguments_program;
    }
    (!info.label.is_empty()).then_some(info)
}

/// `program = /usr/sbin/sshd` (or the first of `arguments = { … }`) in
/// `launchctl print system/<label>`.
pub fn parse_print_program(text: &str) -> Option<String> {
    let mut in_arguments = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if in_arguments {
            return Some(trimmed.to_owned()).filter(|t| !t.is_empty() && t != "}");
        }
        if let Some(program) = trimmed.strip_prefix("program = ") {
            let program = program.trim();
            if !program.is_empty() {
                return Some(program.to_owned());
            }
        }
        if trimmed == "arguments = {" {
            in_arguments = true;
        }
    }
    None
}

/// The last path component of a program (`/usr/sbin/sshd` -> `sshd`).
pub fn program_name(program: &str) -> &str {
    program
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or(program)
}

// ---- mapping ----------------------------------------------------------------

/// launchd's own stop (SIGTERM) and idle exit (SIGKILL) are not failures.
fn is_quiet_signal(status: i64) -> bool {
    status == -9 || status == -15
}

/// (activeState, subState) in systemd's words: running with a PID; failed
/// for a non-zero exit or a crash (any signal but SIGTERM and SIGKILL,
/// which launchd itself sends); else inactive (stopped, or exited-<code>
/// after SIGTERM or SIGKILL).
pub fn map_state(loaded: Option<&Loaded>) -> (String, String) {
    let Some(loaded) = loaded else {
        return ("inactive".into(), "stopped".into());
    };
    if loaded.pid.is_some() {
        return ("active".into(), "running".into());
    }
    match loaded.status {
        None | Some(0) => ("inactive".into(), "stopped".into()),
        Some(code) if is_quiet_signal(code) => ("inactive".into(), format!("exited-{code}")),
        Some(code) => ("failed".into(), format!("exited-{code}")),
    }
}

/// Where a plist was found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    /// /Library/LaunchDaemons.
    Local,
    /// /System/Library/LaunchDaemons (Apple's, read-only).
    System,
}

/// A daemon's plist.
#[derive(Debug, Clone, PartialEq)]
pub struct Installed {
    pub info: PlistInfo,
    pub origin: Origin,
    pub path: String,
}

/// enabled / disabled from the launchd override database first, then the
/// plist's own `Disabled`; Apple's daemons and services without a plist
/// are `static`.
pub fn unit_file_state(
    label: &str,
    overrides: &HashMap<String, bool>,
    installed: Option<&Installed>,
) -> String {
    if let Some(disabled) = overrides.get(label) {
        return if *disabled { "disabled" } else { "enabled" }.into();
    }
    match installed {
        Some(i) if i.info.disabled => "disabled".into(),
        Some(i) if i.origin == Origin::Local => "enabled".into(),
        _ => "static".into(),
    }
}

/// The service list from what launchd and the plists say. `privilege` is
/// "root", "sudo" or "".
pub fn build_service_list(
    loaded: &[Loaded],
    overrides: &HashMap<String, bool>,
    installed: &[Installed],
    privilege: &str,
) -> ServiceList {
    let mut by_label: BTreeMap<String, (Option<&Loaded>, Option<&Installed>)> = BTreeMap::new();
    for l in loaded {
        by_label.entry(l.label.clone()).or_default().0 = Some(l);
    }
    for i in installed {
        let slot = by_label.entry(i.info.label.clone()).or_default();
        // /Library wins over /System when both have the label.
        if slot.1.is_none_or(|prev| prev.origin == Origin::System) {
            slot.1 = Some(i);
        }
    }
    let mut items: Vec<Service> = by_label
        .into_iter()
        .filter(|(label, _)| !label.trim().is_empty())
        .map(|(label, (l, i))| {
            let (active_state, sub_state) = map_state(l);
            Service {
                protected: is_protected_macos_service(&label),
                description: i
                    .and_then(|i| i.info.program.as_deref())
                    .map(program_name)
                    .filter(|n| !n.is_empty())
                    .unwrap_or(&label)
                    .to_owned(),
                load_state: if l.is_some() { "loaded" } else { "not-loaded" }.into(),
                active_state,
                sub_state,
                unit_file_state: unit_file_state(&label, overrides, i),
                main_pid: l.and_then(|l| l.pid),
                memory_bytes: None,
                since: None,
                restarts: None,
                unit: label,
            }
        })
        .collect();
    items.sort_by_key(|s| s.unit.to_ascii_lowercase());
    let truncated = items.len() > MAX_SERVICES;
    items.truncate(MAX_SERVICES);
    let summary = ServiceSummary {
        total: items.len(),
        running: items.iter().filter(|s| s.sub_state == "running").count(),
        failed: items.iter().filter(|s| s.active_state == "failed").count(),
    };
    ServiceList {
        privilege: privilege.to_owned(),
        items,
        summary,
        truncated,
    }
}

// ---- changes ----------------------------------------------------------------

fn invalid_action(action: &str) -> String {
    format!(
        "Geçersiz işlem: {} (start, stop, restart, enable ya da disable).",
        action.chars().take(40).collect::<String>()
    )
}

fn protected_message(label: &str) -> String {
    format!("protected_service: {label} korunan bir servis: macOS'un kendi servisleri (com.apple.*), OpenSSH ya da WECOMMANDER'ın kendisi; buradan başlatılamaz, durdurulamaz, yeniden başlatılamaz ve açılış ayarı değiştirilemez.")
}

/// Everything checked before anything runs: the action, the label and the
/// protected list.
pub fn check_action_request(label: &str, action: &str) -> Result<(), String> {
    if !SERVICE_ACTIONS.contains(&action) {
        return Err(invalid_action(action));
    }
    if !is_valid_launchd_label(label) {
        return Err(format!(
            "Geçersiz servis adı: {} (harf, rakam, _ . @ -; service_list'teki etiket).",
            label.chars().take(80).collect::<String>()
        ));
    }
    if is_protected_macos_service(label) {
        return Err(protected_message(label));
    }
    Ok(())
}

/// The listed service for a label (launchd labels are case-sensitive), or
/// why it cannot be changed.
pub fn find_listed<'a>(list: &'a ServiceList, label: &str) -> Result<&'a Service, String> {
    let found = list
        .items
        .iter()
        .find(|s| s.unit == label)
        .ok_or_else(|| format!("Bu servis bulunamadı: {label}"))?;
    if found.protected || is_protected_macos_service(&found.unit) {
        return Err(protected_message(&found.unit));
    }
    Ok(found)
}

/// The launchctl argument vectors for one action, in order. `loaded`:
/// launchd has the service now; `local_plist`: its plist in
/// /Library/LaunchDaemons, the only place one is ever bootstrapped from.
pub fn action_commands(
    label: &str,
    action: &str,
    loaded: bool,
    local_plist: Option<&str>,
) -> Result<Vec<Vec<String>>, String> {
    let target = format!("system/{label}");
    let v = |args: &[&str]| args.iter().map(|a| (*a).to_owned()).collect::<Vec<_>>();
    let bootstrap = local_plist
        .filter(|_| !loaded)
        .map(|plist| v(&["bootstrap", "system", plist]));
    Ok(match action {
        "start" => bootstrap
            .into_iter()
            .chain([v(&["kickstart", &target])])
            .collect(),
        "restart" => vec![v(&["kickstart", "-k", &target])],
        "stop" => vec![v(&["kill", "SIGTERM", &target])],
        "enable" => [v(&["enable", &target])]
            .into_iter()
            .chain(bootstrap)
            .collect(),
        "disable" => [v(&["disable", &target])]
            .into_iter()
            .chain(loaded.then(|| v(&["bootout", &target])))
            .collect(),
        _ => return Err(invalid_action(action)),
    })
}

/// The commands as one line, as they run (`launchctl …`, joined by `&&`).
pub fn command_text(commands: &[Vec<String>]) -> String {
    commands
        .iter()
        .map(|args| format!("launchctl {}", args.join(" ")))
        .collect::<Vec<_>>()
        .join(" && ")
}

/// The last 20 lines of what the commands printed.
pub fn last_lines(text: &str) -> String {
    let lines: Vec<&str> = text.trim().lines().collect();
    lines[lines.len().saturating_sub(20)..].join("\n")
}

/// The result for a service's state after the action.
pub fn action_result(
    label: &str,
    action: &str,
    command: String,
    output: String,
    after: Option<&Service>,
) -> ServiceActionResult {
    let (active_state, sub_state, unit_file_state) = after
        .map(|s| {
            (
                s.active_state.clone(),
                s.sub_state.clone(),
                s.unit_file_state.clone(),
            )
        })
        .unwrap_or_default();
    ServiceActionResult {
        ok: true,
        unit: label.to_owned(),
        action: action.to_owned(),
        command,
        active_state,
        sub_state,
        unit_file_state,
        output,
    }
}

// ---- unified log ------------------------------------------------------------

/// The `log show` predicate for a service: its process (the plist's program
/// name, or the label), its subsystem (the label), or the image that sent
/// the message. Both names are checked first, so no quote or backslash ever
/// reaches the predicate.
pub fn unit_predicate(label: &str, name: &str) -> Result<String, String> {
    if !is_valid_launchd_label(label) {
        return Err("invalid unit name".into());
    }
    let name = if is_valid_process_name(name) {
        name
    } else {
        label
    };
    Ok(format!(
        "process == \"{name}\" OR subsystem == \"{label}\" OR senderImagePath ENDSWITH \"/{name}\""
    ))
}

/// The predicate part for a `log_query` level: error and warning read only
/// errors and faults (the unified log has no warning level); info and
/// debug need no predicate.
pub fn level_predicate(level: &str) -> Option<&'static str> {
    matches!(level, "error" | "warning").then_some("messageType == error OR messageType == fault")
}

/// The whole predicate (None: read everything).
pub fn predicate(unit: Option<&str>, level: &str) -> Option<String> {
    let parts: Vec<String> = unit
        .into_iter()
        .map(str::to_owned)
        .chain(level_predicate(level).map(str::to_owned))
        .collect();
    match parts.len() {
        0 => None,
        1 => parts.into_iter().next(),
        _ => Some(
            parts
                .iter()
                .map(|p| format!("({p})"))
                .collect::<Vec<_>>()
                .join(" AND "),
        ),
    }
}

/// `log show`'s level flags: info messages need `--info`, debug ones also
/// `--debug`; default, error and fault messages are always shown.
pub fn level_flags(level: &str) -> &'static [&'static str] {
    match level {
        "info" => &["--info"],
        "debug" => &["--info", "--debug"],
        _ => &[],
    }
}

/// The `log show` arguments (after the program).
pub fn log_show_args(since_minutes: u64, level: &str, predicate: Option<&str>) -> Vec<String> {
    let mut args: Vec<String> = ["show", "--style", "ndjson", "--no-pager", "--last"]
        .iter()
        .map(|a| (*a).to_owned())
        .collect();
    args.push(format!("{since_minutes}m"));
    args.extend(level_flags(level).iter().map(|f| (*f).to_owned()));
    if let Some(predicate) = predicate {
        args.push("--predicate".into());
        args.push(predicate.to_owned());
    }
    args
}

/// Unix seconds of a unified log timestamp (`2026-12-12 10:15:42.123456+0100`).
pub fn parse_log_timestamp(text: &str) -> Option<u64> {
    let text = text.trim();
    let (date, rest) = text.split_once(' ').or_else(|| text.split_once('T'))?;
    let mut d = date.split('-');
    let (y, m, day): (i64, i64, i64) = (
        d.next()?.parse().ok()?,
        d.next()?.parse().ok()?,
        d.next()?.parse().ok()?,
    );
    // The zone: the last + or - in the time part (`Z` is UTC).
    let (clock, offset_secs) = match rest.rfind(['+', '-']) {
        Some(at) => {
            let zone = rest[at + 1..].replace(':', "");
            if zone.len() != 4 || !zone.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            let secs = zone[..2].parse::<i64>().ok()? * 3600 + zone[2..].parse::<i64>().ok()? * 60;
            (
                &rest[..at],
                if &rest[at..at + 1] == "-" {
                    -secs
                } else {
                    secs
                },
            )
        }
        None => (rest.trim_end_matches('Z'), 0),
    };
    let mut c = clock.split(':');
    let (hh, mm): (i64, i64) = (c.next()?.parse().ok()?, c.next()?.parse().ok()?);
    let ss: i64 = c.next()?.split('.').next()?.parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&day) || hh > 23 || mm > 59 || ss > 60 {
        return None;
    }
    // Days from civil (Howard Hinnant).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    u64::try_from(days * 86_400 + hh * 3600 + mm * 60 + ss - offset_secs).ok()
}

/// One unified log message as `log show --style ndjson` prints it.
#[derive(Debug, Clone, PartialEq)]
pub struct LogLine {
    pub time: Option<u64>,
    /// `Default`, `Info`, `Debug`, `Error`, `Fault`.
    pub message_type: String,
    /// The process's name (or the sender's).
    pub process: Option<String>,
    pub message: String,
}

/// One ndjson line -> message (None: not a log message, such as the
/// closing summary line).
pub fn parse_log_line(line: &str) -> Option<LogLine> {
    let value: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    let message = value.get("eventMessage")?.as_str()?.to_owned();
    if value.get("eventType").and_then(|v| v.as_str()) == Some("timesyncEvent") {
        return None;
    }
    let text = |key: &str| {
        value
            .get(key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|v| !v.is_empty())
    };
    let process = text("processImagePath")
        .or_else(|| text("senderImagePath"))
        .map(program_name)
        .filter(|n| !n.is_empty())
        .map(str::to_owned);
    Some(LogLine {
        time: text("timestamp").and_then(parse_log_timestamp),
        message_type: text("messageType").unwrap_or("Default").to_owned(),
        process,
        message,
    })
}

// ---- processes ----------------------------------------------------------------

#[cfg(target_os = "macos")]
const LAUNCHCTL: &str = "/bin/launchctl";

/// Runs a program (no shell); (success, stdout, stderr).
#[cfg(target_os = "macos")]
pub(crate) async fn run(
    program: &str,
    args: &[String],
    secs: u64,
) -> Result<(bool, String, String), String> {
    const MAX_STDOUT: usize = 16 * 1024 * 1024;
    let child = tokio::process::Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("{program} başlatılamadı: {e}"))?;
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(secs),
        child.wait_with_output(),
    )
    .await
    .map_err(|_| format!("{program} {secs} saniyede yanıt vermedi."))?
    .map_err(|e| e.to_string())?;
    let mut stdout = out.stdout;
    stdout.truncate(MAX_STDOUT);
    Ok((
        out.status.success(),
        String::from_utf8_lossy(&stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    ))
}

/// launchctl as root: directly when the agent is root, else `sudo -n`.
#[cfg(target_os = "macos")]
async fn launchctl_as_root(args: &[String], secs: u64) -> Result<(bool, String, String), String> {
    if crate::privilege::agent_is_root() {
        return run(LAUNCHCTL, args, secs).await;
    }
    let mut full = vec!["-n".to_owned(), "--".to_owned(), LAUNCHCTL.to_owned()];
    full.extend(args.iter().cloned());
    run(crate::privilege::sudo_program(), &full, secs).await
}

/// "root", "sudo" (passwordless) or "".
#[cfg(target_os = "macos")]
pub(crate) async fn privilege() -> String {
    if crate::privilege::agent_is_root() {
        return "root".into();
    }
    let works = tokio::task::spawn_blocking(crate::privilege::sudo_works)
        .await
        .unwrap_or(false);
    if works { "sudo" } else { "" }.into()
}

/// The plist of one file: XML read directly, a binary one through plutil.
#[cfg(target_os = "macos")]
async fn read_plist(path: &std::path::Path, convert_binary: bool) -> Option<PlistInfo> {
    let bytes = tokio::fs::read(path).await.ok()?;
    if bytes.len() > 1024 * 1024 {
        return None;
    }
    if !bytes.starts_with(b"bplist") {
        return parse_plist_xml(&String::from_utf8_lossy(&bytes));
    }
    if !convert_binary {
        return None;
    }
    let args = [
        "-convert".to_owned(),
        "xml1".to_owned(),
        "-o".to_owned(),
        "-".to_owned(),
        path.to_string_lossy().into_owned(),
    ];
    let (ok, xml, _) = run("/usr/bin/plutil", &args, 10).await.ok()?;
    ok.then(|| parse_plist_xml(&xml)).flatten()
}

/// Every daemon plist in /Library/LaunchDaemons and
/// /System/Library/LaunchDaemons. Apple's binary plists are named after
/// their label and are read by file name (they are protected anyway);
/// binary plists in /Library are converted with plutil.
#[cfg(target_os = "macos")]
async fn installed() -> Vec<Installed> {
    let mut out = Vec::new();
    for (dir, origin) in [
        (LOCAL_DAEMONS, Origin::Local),
        (SYSTEM_DAEMONS, Origin::System),
    ] {
        let Ok(mut entries) = tokio::fs::read_dir(dir).await else {
            continue;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            let Some(stem) = path
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(|n| n.strip_suffix(".plist"))
                .map(str::to_owned)
            else {
                continue;
            };
            let info = read_plist(&path, origin == Origin::Local)
                .await
                .unwrap_or(PlistInfo {
                    label: stem,
                    ..PlistInfo::default()
                });
            if info.label.is_empty() || out.len() >= 4 * MAX_SERVICES {
                continue;
            }
            out.push(Installed {
                info,
                origin,
                path: path.to_string_lossy().into_owned(),
            });
        }
    }
    out
}

/// What launchd has loaded in the system domain: `launchctl print system`,
/// else (root only) `launchctl list`.
#[cfg(target_os = "macos")]
async fn loaded() -> Result<Vec<Loaded>, String> {
    let (ok, out, err) = run(LAUNCHCTL, &["print".into(), "system".into()], 25).await?;
    let rows = parse_print_services(&out);
    if !rows.is_empty() {
        return Ok(rows);
    }
    if crate::privilege::agent_is_root() {
        let (ok, out, _) = run(LAUNCHCTL, &["list".into()], 25).await?;
        let rows = parse_launchctl_list(&out);
        if ok && !rows.is_empty() {
            return Ok(rows);
        }
    }
    Err(format!(
        "launchctl print system okunamadı{}: {}",
        if ok { "" } else { " (hata)" },
        err.trim().chars().take(300).collect::<String>()
    ))
}

/// Every system-domain launchd service (at most [`MAX_SERVICES`]), sorted
/// by label.
#[cfg(target_os = "macos")]
pub async fn service_list() -> Result<ServiceList, String> {
    let (loaded, (_, disabled, _), installed, privilege) = tokio::join!(
        loaded(),
        async {
            run(LAUNCHCTL, &["print-disabled".into(), "system".into()], 25)
                .await
                .unwrap_or_default()
        },
        installed(),
        privilege(),
    );
    Ok(build_service_list(
        &loaded?,
        &parse_print_disabled(&disabled),
        &installed,
        &privilege,
    ))
}

/// The plist in /Library/LaunchDaemons whose label is `label`.
#[cfg(target_os = "macos")]
async fn local_plist(label: &str) -> Option<String> {
    installed()
        .await
        .into_iter()
        .find(|i| i.origin == Origin::Local && i.info.label == label)
        .map(|i| i.path)
}

/// Starts, stops, restarts, enables or disables one listed launchd daemon.
#[cfg(target_os = "macos")]
pub async fn service_action(unit: &str, action: &str) -> Result<ServiceActionResult, String> {
    let label = unit.trim();
    check_action_request(label, action)?;
    let list = service_list().await?;
    let service = find_listed(&list, label)?;
    if list.privilege.is_empty() {
        return Err(NEEDS_ROOT.into());
    }
    let loaded = service.load_state == "loaded";
    let plist = local_plist(label).await;
    let commands = action_commands(label, action, loaded, plist.as_deref())?;
    let command = command_text(&commands);
    let mut printed = String::new();
    for args in &commands {
        let (ok, out, err) = launchctl_as_root(args, 120).await?;
        printed.push_str(&out);
        printed.push_str(&err);
        if !ok {
            let output = last_lines(&printed);
            if output.contains("a password is required") || output.contains("sudo:") {
                return Err(NEEDS_ROOT.into());
            }
            return Err(format!("{command} başarısız oldu: {output}")
                .trim()
                .trim_end_matches(':')
                .to_owned());
        }
    }
    let after = service_list().await.ok();
    let state = after
        .as_ref()
        .and_then(|l| l.items.iter().find(|s| s.unit == label));
    Ok(action_result(
        label,
        action,
        command,
        last_lines(&printed),
        state,
    ))
}

/// The program name the unified log knows a service by: the plist's
/// program (from launchd, else the plist), else the label.
#[cfg(target_os = "macos")]
pub async fn log_process_name(label: &str) -> String {
    if let Ok((true, out, _)) =
        run(LAUNCHCTL, &["print".into(), format!("system/{label}")], 10).await
    {
        if let Some(program) = parse_print_program(&out) {
            return program_name(&program).to_owned();
        }
    }
    for dir in [LOCAL_DAEMONS, SYSTEM_DAEMONS] {
        let path = std::path::Path::new(dir).join(format!("{label}.plist"));
        if let Some(program) = read_plist(&path, true).await.and_then(|i| i.program) {
            return program_name(&program).to_owned();
        }
    }
    label.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Shaped like `launchctl print system` on macOS 14 (Sonoma).
    const PRINT: &str = "system = {
\ttype = system
\thandle = 0
\tactive count = 612
\tservice count = 401
\tactive service count = 160
\tmaximum allowed shutdown time = 65 s
\tservice stats = 401
\tcreator = launchd[1]
\tcreation time = Dec 1 09:12:03 2026
\tservices = {
\t\t       0     -9 \tcom.apple.ReportCrash.Root
\t\t     345      - \tcom.apple.logd
\t\t       0      0 \tcom.apple.periodic-weekly
\t\t    1200      - \tcom.openssh.sshd
\t\t       0     78 \torg.nginx.nginx
\t\t     870      - \thomebrew.mxcl.postgresql@16
\t\t       0    -15 \tcom.docker.vmnetd
\t\t       0     -6 \tcom.example.crashy
\t\t    4100      - \tcom.webrising.wecommander.agent
\t}
\tunmanaged processes = {
\t\tcom.apple.xpc.launchd.unmanaged.loginwindow.123 = {
\t\t\tactive count = 1
\t\t}
\t}
\tendpoints = {
\t\t\"com.apple.logd\" = {
\t\t\tport = 0x1234
\t\t}
\t}
}
";

    const DISABLED: &str = "disabled services = {
\t\"com.apple.ftpd\" => disabled
\t\"org.nginx.nginx\" => enabled
\t\"com.example.off\" => true
\t\"com.docker.vmnetd\" => false
}

login item associations = {
}
";

    fn installed() -> Vec<Installed> {
        let local = |label: &str, program: Option<&str>, disabled: bool| Installed {
            info: PlistInfo {
                label: label.into(),
                program: program.map(str::to_owned),
                disabled,
            },
            origin: Origin::Local,
            path: format!("{LOCAL_DAEMONS}/{label}.plist"),
        };
        vec![
            local("org.nginx.nginx", Some("/opt/homebrew/bin/nginx"), false),
            local("com.example.off", None, false),
            local("com.example.plistoff", Some("/usr/local/bin/x"), true),
            local("com.example.idle", Some("/usr/local/bin/idle"), false),
            Installed {
                info: PlistInfo {
                    label: "com.apple.ftpd".into(),
                    ..PlistInfo::default()
                },
                origin: Origin::System,
                path: format!("{SYSTEM_DAEMONS}/com.apple.ftpd.plist"),
            },
            Installed {
                info: PlistInfo {
                    label: "com.apple.logd".into(),
                    program: Some("/usr/libexec/logd".into()),
                    disabled: false,
                },
                origin: Origin::System,
                path: format!("{SYSTEM_DAEMONS}/com.apple.logd.plist"),
            },
        ]
    }

    #[test]
    fn launchctl_print_system_lists_the_loaded_services() {
        let rows = parse_print_services(PRINT);
        assert_eq!(rows.len(), 9, "{rows:?}");
        assert_eq!(
            rows[0],
            Loaded {
                label: "com.apple.ReportCrash.Root".into(),
                pid: None,
                status: Some(-9)
            }
        );
        assert_eq!(
            rows[1],
            Loaded {
                label: "com.apple.logd".into(),
                pid: Some(345),
                status: None
            }
        );
        assert_eq!(rows[4].status, Some(78));
        assert_eq!(rows[5].label, "homebrew.mxcl.postgresql@16");
        // Nested blocks after the services are not services.
        assert!(!rows.iter().any(|r| r.label.contains("unmanaged")));
        assert!(parse_print_services("nothing here").is_empty());
    }

    #[test]
    fn launchctl_list_and_print_disabled_parse() {
        let rows = parse_launchctl_list(
            "PID\tStatus\tLabel\n-\t0\tcom.apple.periodic-weekly\n345\t0\tcom.apple.logd\n-\t-9\tcom.example.x\nbad line\n",
        );
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[1].pid, Some(345));
        assert_eq!(rows[2].status, Some(-9));
        let disabled = parse_print_disabled(DISABLED);
        assert_eq!(disabled.get("com.apple.ftpd"), Some(&true));
        assert_eq!(disabled.get("org.nginx.nginx"), Some(&false));
        assert_eq!(disabled.get("com.example.off"), Some(&true));
        assert_eq!(disabled.get("com.docker.vmnetd"), Some(&false));
        assert_eq!(disabled.len(), 4);
    }

    #[test]
    fn the_service_list_maps_launchd_states() {
        let list = build_service_list(
            &parse_print_services(PRINT),
            &parse_print_disabled(DISABLED),
            &installed(),
            "root",
        );
        assert_eq!(list.privilege, "root");
        assert!(!list.truncated);
        let get = |u: &str| list.items.iter().find(|s| s.unit == u).unwrap();
        let state = |u: &str| {
            let s = get(u);
            (
                s.load_state.clone(),
                s.active_state.clone(),
                s.sub_state.clone(),
                s.unit_file_state.clone(),
            )
        };
        let t = |a: &str, b: &str, c: &str, d: &str| {
            (a.to_owned(), b.to_owned(), c.to_owned(), d.to_owned())
        };
        assert_eq!(
            state("com.apple.logd"),
            t("loaded", "active", "running", "static")
        );
        assert_eq!(get("com.apple.logd").main_pid, Some(345));
        assert_eq!(get("com.apple.logd").description, "logd");
        assert_eq!(
            state("org.nginx.nginx"),
            t("loaded", "failed", "exited-78", "enabled")
        );
        assert_eq!(get("org.nginx.nginx").description, "nginx");
        assert_eq!(get("org.nginx.nginx").main_pid, None);
        assert_eq!(
            state("com.apple.ReportCrash.Root"),
            t("loaded", "inactive", "exited--9", "static"),
            "launchd's own SIGKILL is no failure"
        );
        assert_eq!(
            state("com.docker.vmnetd"),
            t("loaded", "inactive", "exited--15", "enabled")
        );
        assert_eq!(
            state("com.example.crashy"),
            t("loaded", "failed", "exited--6", "static"),
            "a crash (SIGABRT) is a failure"
        );
        assert_eq!(
            state("com.apple.periodic-weekly"),
            t("loaded", "inactive", "stopped", "static")
        );
        assert_eq!(
            state("com.example.off"),
            t("not-loaded", "inactive", "stopped", "disabled")
        );
        assert_eq!(
            state("com.example.plistoff").3,
            "disabled",
            "Disabled in the plist"
        );
        assert_eq!(
            state("com.example.idle"),
            t("not-loaded", "inactive", "stopped", "enabled")
        );
        assert_eq!(
            state("com.apple.ftpd"),
            t("not-loaded", "inactive", "stopped", "disabled")
        );
        assert_eq!(get("com.example.off").description, "com.example.off");
        // Protected: Apple's, OpenSSH and WECOMMANDER's own.
        for label in [
            "com.apple.logd",
            "com.apple.ftpd",
            "com.openssh.sshd",
            "com.webrising.wecommander.agent",
        ] {
            assert!(get(label).protected, "{label}");
        }
        for label in [
            "org.nginx.nginx",
            "homebrew.mxcl.postgresql@16",
            "com.docker.vmnetd",
        ] {
            assert!(!get(label).protected, "{label}");
        }
        assert_eq!(
            list.summary,
            ServiceSummary {
                total: 13,
                running: 4,
                failed: 2
            }
        );
        let units: Vec<&str> = list.items.iter().map(|s| s.unit.as_str()).collect();
        let mut sorted = units.clone();
        sorted.sort_by_key(|u| u.to_ascii_lowercase());
        assert_eq!(units, sorted);
        let json = serde_json::to_value(&list).unwrap();
        let nginx = json["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["unit"] == "org.nginx.nginx")
            .unwrap();
        assert_eq!(nginx["loadState"], "loaded");
        assert_eq!(nginx["activeState"], "failed");
        assert_eq!(nginx["unitFileState"], "enabled");
        assert!(nginx["mainPid"].is_null());
        assert!(nginx["memoryBytes"].is_null());
        assert_eq!(json["summary"]["failed"], 2);
    }

    #[test]
    fn the_list_is_capped() {
        let loaded: Vec<Loaded> = (0..MAX_SERVICES + 5)
            .map(|i| Loaded {
                label: format!("org.example.s{i:05}"),
                pid: Some(1),
                status: None,
            })
            .collect();
        let list = build_service_list(&loaded, &HashMap::new(), &[], "");
        assert_eq!(list.items.len(), MAX_SERVICES);
        assert!(list.truncated);
        assert_eq!(list.privilege, "");
    }

    #[test]
    fn plists_parse() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>org.nginx.nginx</string>
  <key>ProgramArguments</key>
  <array><string>/opt/homebrew/opt/nginx/bin/nginx</string><string>-g</string><string>daemon off;</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
</dict>
</plist>"#;
        assert_eq!(
            parse_plist_xml(xml),
            Some(PlistInfo {
                label: "org.nginx.nginx".into(),
                program: Some("/opt/homebrew/opt/nginx/bin/nginx".into()),
                disabled: false
            })
        );
        let program = r#"<plist version="1.0"><dict><key>Disabled</key><true/><key>Program</key><string>/usr/libexec/ftpd</string><key>Label</key><string>com.apple.ftpd</string><key>ProgramArguments</key><array><string>ftpd</string></array></dict></plist>"#;
        let info = parse_plist_xml(program).unwrap();
        assert_eq!(info.program.as_deref(), Some("/usr/libexec/ftpd"));
        assert!(info.disabled);
        assert_eq!(parse_plist_xml("<plist><dict></dict></plist>"), None);
        assert_eq!(parse_plist_xml("not xml"), None);
    }

    #[test]
    fn the_program_comes_from_launchctl_print() {
        let print = "system/com.openssh.sshd = {\n\tactive count = 0\n\tpath = /System/Library/LaunchDaemons/ssh.plist\n\tstate = waiting\n\n\tprogram = /usr/libexec/sshd-keygen-wrapper\n\targuments = {\n\t\t/usr/libexec/sshd-keygen-wrapper\n\t}\n}\n";
        assert_eq!(
            parse_print_program(print).as_deref(),
            Some("/usr/libexec/sshd-keygen-wrapper")
        );
        let args_only = "x = {\n\targuments = {\n\t\t/opt/homebrew/bin/redis-server\n\t\t/opt/homebrew/etc/redis.conf\n\t}\n}\n";
        assert_eq!(
            parse_print_program(args_only).as_deref(),
            Some("/opt/homebrew/bin/redis-server")
        );
        assert_eq!(parse_print_program("x = {\n}\n"), None);
        assert_eq!(program_name("/usr/sbin/sshd"), "sshd");
        assert_eq!(program_name("nginx"), "nginx");
    }

    #[test]
    fn protected_labels_and_label_checks() {
        for label in [
            "com.apple.sshd",
            "COM.APPLE.Finder",
            "com.openssh.sshd",
            "com.WeCommander.agent",
            "org.webrisingcommender.helper",
        ] {
            assert!(is_protected_macos_service(label), "{label}");
        }
        for label in ["org.nginx.nginx", "com.applesauce.x", "com.docker.vmnetd"] {
            assert!(!is_protected_macos_service(label), "{label}");
        }
        for label in ["org.nginx.nginx", "homebrew.mxcl.postgresql@16", "a_b-c"] {
            assert!(is_valid_launchd_label(label), "{label}");
        }
        for label in [
            "",
            "-x",
            "a b",
            "a\"b",
            "a\\b",
            "a;b",
            "a/b",
            "$(id)",
            "a\n",
            &"a".repeat(257),
        ] {
            assert!(!is_valid_launchd_label(label), "{label}");
        }
    }

    #[test]
    fn actions_are_checked_and_mapped_to_launchctl() {
        assert!(check_action_request("org.nginx.nginx", "restart").is_ok());
        let protected = check_action_request("com.apple.sshd", "stop").unwrap_err();
        assert!(protected.starts_with("protected_service:"), "{protected}");
        assert!(check_action_request("com.openssh.sshd", "disable")
            .unwrap_err()
            .starts_with("protected_service:"));
        assert!(check_action_request("org.nginx.nginx", "mask")
            .unwrap_err()
            .contains("Geçersiz işlem"));
        assert!(check_action_request("a b", "stop")
            .unwrap_err()
            .contains("Geçersiz servis adı"));

        let list = build_service_list(
            &parse_print_services(PRINT),
            &parse_print_disabled(DISABLED),
            &installed(),
            "root",
        );
        assert_eq!(
            find_listed(&list, "org.nginx.nginx").unwrap().unit,
            "org.nginx.nginx"
        );
        assert!(find_listed(&list, "org.nginx.NGINX")
            .unwrap_err()
            .contains("bulunamadı"));
        assert!(find_listed(&list, "com.apple.logd")
            .unwrap_err()
            .starts_with("protected_service:"));

        let plist = "/Library/LaunchDaemons/org.nginx.nginx.plist";
        let text = |label: &str, action: &str, loaded: bool, plist: Option<&str>| {
            command_text(&action_commands(label, action, loaded, plist).unwrap())
        };
        assert_eq!(
            text("org.nginx.nginx", "start", true, Some(plist)),
            "launchctl kickstart system/org.nginx.nginx"
        );
        assert_eq!(
            text("org.nginx.nginx", "start", false, Some(plist)),
            format!(
                "launchctl bootstrap system {plist} && launchctl kickstart system/org.nginx.nginx"
            )
        );
        assert_eq!(
            text("org.nginx.nginx", "restart", true, None),
            "launchctl kickstart -k system/org.nginx.nginx"
        );
        assert_eq!(
            text("org.nginx.nginx", "stop", true, None),
            "launchctl kill SIGTERM system/org.nginx.nginx"
        );
        assert_eq!(
            text("org.nginx.nginx", "enable", false, Some(plist)),
            format!(
                "launchctl enable system/org.nginx.nginx && launchctl bootstrap system {plist}"
            )
        );
        assert_eq!(
            text("org.nginx.nginx", "enable", true, Some(plist)),
            "launchctl enable system/org.nginx.nginx"
        );
        assert_eq!(
            text("org.nginx.nginx", "disable", true, Some(plist)),
            "launchctl disable system/org.nginx.nginx && launchctl bootout system/org.nginx.nginx"
        );
        assert_eq!(
            text("org.nginx.nginx", "disable", false, None),
            "launchctl disable system/org.nginx.nginx"
        );
        assert!(action_commands("x", "mask", true, None).is_err());
        // Each argument is one vector element (no shell).
        let args = action_commands("org.nginx.nginx", "stop", true, None).unwrap();
        assert_eq!(
            args,
            vec![vec!["kill", "SIGTERM", "system/org.nginx.nginx"]]
        );

        let after = find_listed(&list, "org.nginx.nginx").unwrap();
        let result = action_result(
            "org.nginx.nginx",
            "restart",
            "launchctl kickstart -k system/org.nginx.nginx".into(),
            last_lines(&(1..=30).map(|i| format!("line {i}\n")).collect::<String>()),
            Some(after),
        );
        assert!(result.ok);
        assert_eq!(result.active_state, "failed");
        assert_eq!(result.unit_file_state, "enabled");
        assert!(result.output.starts_with("line 11\n") && result.output.ends_with("line 30"));
    }

    #[test]
    fn the_unified_log_predicate_is_built_from_checked_names() {
        assert_eq!(
            unit_predicate("org.nginx.nginx", "nginx").unwrap(),
            "process == \"nginx\" OR subsystem == \"org.nginx.nginx\" OR senderImagePath ENDSWITH \"/nginx\""
        );
        // A program name that is not a plain file name falls back to the label.
        assert_eq!(
            unit_predicate("org.x.y", "a\" OR 1==1 OR \"").unwrap(),
            "process == \"org.x.y\" OR subsystem == \"org.x.y\" OR senderImagePath ENDSWITH \"/org.x.y\""
        );
        assert_eq!(
            unit_predicate("org.x.y", "my\\prog").unwrap(),
            unit_predicate("org.x.y", "org.x.y").unwrap()
        );
        for bad in ["", "-x", "a\"b", "a b", "a\\b", "a'b", "x) OR (1==1"] {
            assert!(unit_predicate(bad, "nginx").is_err(), "{bad}");
        }
        assert_eq!(predicate(None, "info"), None);
        assert_eq!(
            predicate(None, "error").as_deref(),
            Some("messageType == error OR messageType == fault")
        );
        assert_eq!(
            predicate(Some("process == \"a\""), "warning").as_deref(),
            Some("(process == \"a\") AND (messageType == error OR messageType == fault)")
        );
        assert_eq!(
            log_show_args(30, "error", None),
            ["show", "--style", "ndjson", "--no-pager", "--last", "30m"]
        );
        assert_eq!(
            log_show_args(5, "debug", Some("p")),
            [
                "show",
                "--style",
                "ndjson",
                "--no-pager",
                "--last",
                "5m",
                "--info",
                "--debug",
                "--predicate",
                "p"
            ]
        );
        assert_eq!(level_flags("info"), ["--info"]);
        assert!(level_flags("warning").is_empty());
    }

    #[test]
    fn unified_log_lines_and_timestamps_parse() {
        assert_eq!(
            parse_log_timestamp("2026-12-12 10:15:42.123456+0100"),
            Some(1_797_066_942)
        );
        assert_eq!(
            crate::system_ops::rfc3339(
                parse_log_timestamp("2026-12-12 10:15:42.123456+0100").unwrap()
            ),
            "2026-12-12T09:15:42Z"
        );
        assert_eq!(
            crate::system_ops::rfc3339(
                parse_log_timestamp("2026-01-01 00:00:00.000000-0500").unwrap()
            ),
            "2026-01-01T05:00:00Z"
        );
        assert_eq!(
            crate::system_ops::rfc3339(parse_log_timestamp("2026-03-01T00:00:00Z").unwrap()),
            "2026-03-01T00:00:00Z"
        );
        assert_eq!(parse_log_timestamp("yesterday"), None);
        assert_eq!(parse_log_timestamp("2026-13-01 00:00:00+0000"), None);

        let line = r#"{"traceID":123,"eventMessage":"Server listening on :: port 22.","eventType":"logEvent","source":null,"formatString":"%s","activityIdentifier":0,"subsystem":"","category":"","threadID":1,"senderImageUUID":"X","backtrace":{"frames":[]},"bootUUID":"","processImagePath":"\/usr\/sbin\/sshd","senderImagePath":"\/usr\/lib\/libSystem.B.dylib","timestamp":"2026-12-12 10:15:42.123456+0100","machTimestamp":1,"messageType":"Error","processImageUUID":"Y","processID":1200,"senderProgramCounter":1,"parentActivityIdentifier":0,"timezoneName":""}"#;
        let parsed = parse_log_line(line).unwrap();
        assert_eq!(parsed.message, "Server listening on :: port 22.");
        assert_eq!(parsed.message_type, "Error");
        assert_eq!(parsed.process.as_deref(), Some("sshd"));
        assert_eq!(parsed.time, Some(1_797_066_942));
        assert_eq!(parse_log_line(r#"{"count":540,"finished":1}"#), None);
        assert_eq!(parse_log_line("garbage"), None);
        assert_eq!(
            parse_log_line(r#"{"eventMessage":"t","eventType":"timesyncEvent"}"#),
            None
        );
        let bare = parse_log_line(r#"{"eventMessage":"hello"}"#).unwrap();
        assert_eq!(bare.message_type, "Default");
        assert_eq!((bare.process, bare.time), (None, None));
    }
}
