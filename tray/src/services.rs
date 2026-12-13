//! Servisler: one device's services (systemd units on Linux, Service Control
//! Manager services on Windows, launchd daemons on macOS), their logs, and starting, stopping,
//! restarting, enabling or disabling one (built like Konteynerler in
//! containers.rs).
//!
//! A Windows device answers in the same shapes: privilege "admin", bare
//! service names ("Spooler"), start types in unitFileState (enabled =
//! automatic, manual, disabled, static), and logs from the Windows Event Log.
//! A Mac answers with launchd labels ("org.nginx.nginx"), privilege "root" or
//! "sudo" and Linux's words, and logs from the unified log. The gateway picks
//! the log by the device's platform; here the platform decides too wherever it
//! is known (the device list), and the name only when it is not.
//!
//! GET /api/devices/{id}/services lists them with the agent's privilege;
//! GET …/services/logs?unit&sinceMinutes&limit&level reads one's journal
//! (newest first, secrets already masked); POST …/services/action {unit,
//! action} changes one (admin; the gateway logs it). The window gets ready
//! rows with their texts in Turkish.
//!
//! A shared SSH server has the same list, journal and actions under
//! /api/ssh-targets/{target_id} (containers::Target).
use crate::api::{Api, ApiError};
use crate::containers::{
    read_readonly, ssh_error, text_of, Target, BAD_REQUEST, NOT_ADMIN, OFFLINE, READONLY,
};
use crate::procs::bytes_text;
use chrono::{Local, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Mutex;

/// The window refreshes this often while the screen is on view.
pub const REFRESH_SECS: u64 = 10;
/// The log window when none is chosen (the window offers 15, 60, 1440, 10080).
pub const DEFAULT_MINUTES: u32 = 60;
/// How many journal entries one read asks for.
pub const LOG_LIMIT: u32 = 200;

// ---- gateway shapes ----

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ServiceItem {
    pub unit: String,
    pub description: String,
    pub load_state: String,
    pub active_state: String,
    pub sub_state: String,
    pub unit_file_state: String,
    pub main_pid: Option<f64>,
    pub memory_bytes: Option<f64>,
    /// Unix seconds of the last state change.
    pub since: Option<f64>,
    pub restarts: Option<f64>,
    pub protected: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Summary {
    pub total: u64,
    pub running: u64,
    pub failed: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ServiceList {
    /// "root", "sudo", "admin" (Windows) or "" (no changes possible).
    pub privilege: String,
    #[serde(deserialize_with = "items_or_empty")]
    pub items: Vec<ServiceItem>,
    pub summary: Option<Summary>,
    pub truncated: bool,
    pub observed_at: Option<String>,
}

/// A list, skipping entries that do not fit (a newer or broken agent).
fn items_or_empty<'de, D, T>(d: D) -> Result<Vec<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::de::DeserializeOwned,
{
    let raw = Option::<Vec<Value>>::deserialize(d)?.unwrap_or_default();
    Ok(raw
        .into_iter()
        .filter_map(|v| serde_json::from_value(v).ok())
        .collect())
}

impl ServiceList {
    /// A Windows device's answer: only a Windows agent says "admin". Names
    /// alone cannot tell (a Mac's launchd labels have no ".service" either).
    pub fn is_windows(&self) -> bool {
        self.privilege == "admin"
    }

    /// A Mac's answer: launchd lists Apple's own daemons (com.apple.*).
    pub fn is_macos(&self) -> bool {
        self.items
            .iter()
            .any(|i| i.unit.to_ascii_lowercase().starts_with("com.apple."))
    }

    /// Windows words for one unit: a Windows list, or (a list that is not a
    /// Mac's) a bare Windows service name.
    fn windows_words(&self, unit: &str) -> bool {
        self.is_windows() || (!self.is_macos() && is_windows_name(unit))
    }
}

/// A launchd label ("org.nginx.nginx"): dotted, not a systemd unit.
pub fn is_launchd_label(unit: &str) -> bool {
    let u = unit.trim();
    !u.to_ascii_lowercase().ends_with(".service") && u.contains('.')
}

/// A Windows service name ("Spooler"), not a systemd unit or a launchd label:
/// no ".service" and no dots. Only a fallback for an unknown platform.
pub fn is_windows_name(unit: &str) -> bool {
    !unit.trim().to_ascii_lowercase().ends_with(".service") && !is_launchd_label(unit)
}

/// The device's platform names Windows ("windows", "win32").
pub fn is_windows_platform(platform: Option<&str>) -> bool {
    platform.is_some_and(|p| p.trim().to_ascii_lowercase().starts_with("win"))
}

/// The device's platform names a Mac ("macos", "darwin").
pub fn is_macos_platform(platform: Option<&str>) -> bool {
    platform.is_some_and(|p| {
        let p = p.trim().to_ascii_lowercase();
        p.starts_with("mac") || p == "darwin" || p == "osx"
    })
}

/// Where a service's logs come from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogSource {
    /// The systemd journal (Linux).
    Journal,
    /// The Windows Event Log.
    EventLog,
    /// The macOS unified log.
    UnifiedLog,
}

/// The log the gateway reads for a service: by the device's platform when
/// known, else by the name (".service": journal, a dotted label: unified
/// log, a bare name: Event Log).
pub fn log_source(unit: &str, platform: Option<&str>) -> LogSource {
    if is_macos_platform(platform) {
        LogSource::UnifiedLog
    } else if is_windows_platform(platform) {
        LogSource::EventLog
    } else if platform.is_some_and(|p| p.trim().eq_ignore_ascii_case("linux"))
        || unit.trim().to_ascii_lowercase().ends_with(".service")
    {
        LogSource::Journal
    } else if is_launchd_label(unit) {
        LogSource::UnifiedLog
    } else {
        LogSource::EventLog
    }
}

/// The reply, tolerant of missing fields; None when it is not a list at all.
pub fn parse_list(body: &Value) -> Option<ServiceList> {
    if !body.get("items").is_some_and(Value::is_array) {
        return None;
    }
    serde_json::from_value(body.clone()).ok()
}

// ---- states and actions ----

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Start,
    Stop,
    Restart,
    Enable,
    Disable,
}

impl Action {
    pub fn parse(text: &str) -> Option<Action> {
        match text {
            "start" => Some(Action::Start),
            "stop" => Some(Action::Stop),
            "restart" => Some(Action::Restart),
            "enable" => Some(Action::Enable),
            "disable" => Some(Action::Disable),
            _ => None,
        }
    }
    pub fn code(self) -> &'static str {
        match self {
            Action::Start => "start",
            Action::Stop => "stop",
            Action::Restart => "restart",
            Action::Enable => "enable",
            Action::Disable => "disable",
        }
    }
    /// The button and the dialog's button; on Windows enable sets the start
    /// type to automatic and disable to disabled.
    pub fn label_for(self, windows: bool) -> &'static str {
        match self {
            Action::Enable if windows => "Otomatik başlat",
            Action::Disable if windows => "Devre dışı bırak",
            _ => self.label(),
        }
    }
    /// The button and the dialog's button.
    pub fn label(self) -> &'static str {
        match self {
            Action::Start => "Başlat",
            Action::Stop => "Durdur",
            Action::Restart => "Yeniden başlat",
            Action::Enable => "Açılışta başlat",
            Action::Disable => "Açılışta başlatma",
        }
    }
    /// "Bu servis <future>."
    fn future(self, windows: bool) -> &'static str {
        match self {
            Action::Enable if windows => "Windows açılışında otomatik başlayacak",
            Action::Disable if windows => "devre dışı bırakılacak; elle de başlatılamayacak",
            Action::Start => "başlatılacak",
            Action::Stop => "durdurulacak",
            Action::Restart => "yeniden başlatılacak",
            Action::Enable => "açılışta başlayacak",
            Action::Disable => "açılışta başlamayacak",
        }
    }
    /// While it runs.
    fn busy(self) -> &'static str {
        match self {
            Action::Start => "Başlatılıyor…",
            Action::Stop => "Durduruluyor…",
            Action::Restart => "Yeniden başlatılıyor…",
            Action::Enable | Action::Disable => "Uygulanıyor…",
        }
    }
}

/// The state badge's text and color ("ok", "okmuted", "muted", "danger", "warn").
pub fn state_badge(active: &str, sub: &str) -> (String, &'static str) {
    match active {
        "active" if sub == "running" => ("Çalışıyor".into(), "ok"),
        "active" => ("Etkin".into(), "okmuted"),
        "failed" => ("Hatalı".into(), "danger"),
        "activating" | "deactivating" | "reloading" => ("Geçişte".into(), "warn"),
        "inactive" if sub == "paused" => ("Duraklatıldı".into(), "muted"),
        "inactive" => ("Durmuş".into(), "muted"),
        "" => ("Bilinmiyor".into(), "muted"),
        other => (other.to_owned(), "muted"),
    }
}

/// The boot badge; None for static and other states. On Windows the start
/// type (never "Maskeli").
pub fn file_badge(unit_file_state: &str, windows: bool) -> Option<&'static str> {
    match (unit_file_state, windows) {
        ("enabled", true) => Some("Otomatik başlar"),
        ("disabled", true) => Some("Devre dışı"),
        ("enabled", false) => Some("Açılışta başlar"),
        ("disabled", false) => Some("Açılışta başlamaz"),
        ("masked", false) => Some("Maskeli"),
        ("manual", _) => Some("Elle başlatılır"),
        _ => None,
    }
}

/// What an admin may do to this service (nothing without root/sudo or a
/// Windows administrator, or when it is protected).
pub fn actions_for(item: &ServiceItem, privilege: &str) -> Vec<Action> {
    if privilege.trim().is_empty() || item.protected {
        return vec![];
    }
    let mut out = match item.active_state.as_str() {
        "active" => vec![Action::Stop, Action::Restart],
        "inactive" | "failed" => vec![Action::Start],
        _ => vec![],
    };
    match item.unit_file_state.as_str() {
        "enabled" => out.push(Action::Disable),
        "disabled" => out.push(Action::Enable),
        // A Windows service started by hand: automatic or disabled.
        "manual" => out.extend([Action::Enable, Action::Disable]),
        _ => {}
    }
    out
}

/// "web.service" → "web"; other kinds and Windows names ("Spooler") stay.
pub fn short_name(unit: &str) -> String {
    unit.strip_suffix(".service")
        .filter(|s| !s.is_empty())
        .unwrap_or(unit)
        .to_owned()
}

/// "3 sa önce başladı" (running/active) or "3 sa önce değişti".
pub fn since_text(item: &ServiceItem, now: f64) -> Option<String> {
    let since = item.since.filter(|s| s.is_finite() && *s > 0.0)?;
    let ago = crate::fleet::ago_text((now - since).max(0.0));
    Some(if item.active_state == "active" {
        format!("{ago} başladı")
    } else {
        format!("{ago} değişti")
    })
}

// ---- what the window gets ----

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceRow {
    /// The full unit name (actions and logs use it).
    pub unit: String,
    /// Without ".service".
    pub name: String,
    pub description: String,
    pub state_text: String,
    pub state_class: String,
    pub file_text: Option<String>,
    pub protected: bool,
    /// "PID 812 · 45 MB · 3 sa önce başladı · Yeniden başlatma: 2".
    pub detail: String,
    /// "start", "stop", "restart", "enable", "disable".
    pub actions: Vec<String>,
    /// The buttons' texts, one per action (Windows words for enable/disable).
    pub action_labels: Vec<String>,
}

/// `windows`: the start type's words (a Windows device).
pub fn row_for(item: &ServiceItem, privilege: &str, now: f64, windows: bool) -> ServiceRow {
    let (state_text, state_class) = state_badge(&item.active_state, &item.sub_state);
    let mut detail = Vec::new();
    if let Some(pid) = item.main_pid.filter(|p| p.is_finite() && *p > 0.0) {
        detail.push(format!("PID {}", pid as u64));
    }
    if item.memory_bytes.is_some_and(|m| m.is_finite() && m >= 0.0) {
        detail.push(bytes_text(item.memory_bytes));
    }
    if let Some(since) = since_text(item, now) {
        detail.push(since);
    }
    if let Some(n) = item.restarts.filter(|n| n.is_finite() && *n > 0.0) {
        detail.push(format!("Yeniden başlatma: {}", n as u64));
    }
    let actions = actions_for(item, privilege);
    ServiceRow {
        unit: item.unit.clone(),
        name: short_name(&item.unit),
        description: item.description.trim().to_owned(),
        state_text,
        state_class: state_class.into(),
        file_text: file_badge(&item.unit_file_state, windows).map(str::to_owned),
        protected: item.protected,
        detail: detail.join(" · "),
        actions: actions.iter().map(|a| a.code().into()).collect(),
        action_labels: actions
            .iter()
            .map(|a| a.label_for(windows).into())
            .collect(),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Filter {
    All,
    Running,
    Failed,
    Stopped,
}

impl Filter {
    pub fn parse(text: &str) -> Filter {
        match text {
            "running" => Filter::Running,
            "failed" => Filter::Failed,
            "stopped" => Filter::Stopped,
            _ => Filter::All,
        }
    }
    fn keeps(self, item: &ServiceItem) -> bool {
        match self {
            Filter::All => true,
            Filter::Running => item.active_state == "active" && item.sub_state == "running",
            Filter::Failed => item.active_state == "failed",
            Filter::Stopped => item.active_state == "inactive",
        }
    }
}

/// The unit or the description contains `query` (case-insensitive).
pub fn matches(item: &ServiceItem, query: &str) -> bool {
    let q = query.trim().to_lowercase();
    q.is_empty()
        || item.unit.to_lowercase().contains(&q)
        || item.description.to_lowercase().contains(&q)
}

/// A "not-found" unit shows only when the search names it exactly.
fn named_exactly(item: &ServiceItem, query: &str) -> bool {
    let q = query.trim().to_lowercase();
    let unit = item.unit.to_lowercase();
    !q.is_empty() && (unit == q || short_name(&unit) == q)
}

/// Failed first, then running, then the rest.
fn rank(item: &ServiceItem) -> u8 {
    if item.active_state == "failed" {
        0
    } else if item.active_state == "active" && item.sub_state == "running" {
        1
    } else {
        2
    }
}

/// The rows shown for this filter and search, sorted.
pub fn view_rows(list: &ServiceList, filter: Filter, query: &str, now: f64) -> Vec<ServiceRow> {
    let mut items: Vec<&ServiceItem> = list
        .items
        .iter()
        .filter(|i| i.load_state != "not-found" || named_exactly(i, query))
        .filter(|i| filter.keeps(i) && matches(i, query))
        .collect();
    items.sort_by(|a, b| {
        rank(a)
            .cmp(&rank(b))
            .then_with(|| a.unit.to_lowercase().cmp(&b.unit.to_lowercase()))
    });
    items
        .into_iter()
        .map(|i| row_for(i, &list.privilege, now, list.windows_words(&i.unit)))
        .collect()
}

/// The gateway's summary, or one counted from the items (an older gateway).
pub fn summary_of(list: &ServiceList) -> Summary {
    if let Some(s) = &list.summary {
        return s.clone();
    }
    let mut s = Summary::default();
    for i in &list.items {
        s.total += 1;
        if i.active_state == "active" && i.sub_state == "running" {
            s.running += 1;
        }
        if i.active_state == "failed" {
            s.failed += 1;
        }
    }
    s
}

/// ("12 çalışıyor · 80 servis", Some("2 hatalı")).
pub fn summary_texts(s: &Summary) -> (String, Option<String>) {
    (
        format!("{} çalışıyor · {} servis", s.running, s.total),
        (s.failed > 0).then(|| format!("{} hatalı", s.failed)),
    )
}

pub const NO_PRIVILEGE: &str = "Değişiklik için ajanın root ya da şifresiz sudo yetkisi olmalı.";
pub const NO_PRIVILEGE_WINDOWS: &str =
    "Değişiklik için yönetici yetkisi gerekiyor: o bilgisayardaki WECOMMANDER'da Ayarlar → Yönetici yardımcısı'nı kur.";
pub const EVENTLOG_SOURCE: &str = "Windows Olay Günlüğü (Sistem ve Uygulama) kayıtları.";
pub const UNIFIEDLOG_SOURCE: &str = "macOS birleşik günlük kayıtları.";
pub const NO_PRIVILEGE_SSH: &str =
    "Değişiklik için SSH kullanıcısının root ya da şifresiz sudo yetkisi olmalı.";
pub const TRUNCATED: &str = "İlk 1000 servis gösteriliyor.";
pub const NO_SERVICES: &str = "Bu cihazda servis yok.";
pub const NO_MATCH: &str = "Bu filtreyle eşleşen servis yok.";

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceView {
    pub device_id: String,
    pub device_name: String,
    /// A shared SSH server (not an agent device).
    pub ssh: bool,
    /// "Bu sunucu salt okunur paylaşılıyor; değişiklik yapılamaz." for a
    /// read-only SSH share (its rows then have no actions).
    pub readonly_text: Option<String>,
    /// "Servisler — <device>".
    pub title: String,
    pub rows: Vec<ServiceRow>,
    /// "12 çalışıyor · 80 servis".
    pub summary_text: Option<String>,
    /// "2 hatalı" (red); None when none failed.
    pub failed_text: Option<String>,
    /// "Son okuma: 14:02:10".
    pub observed_text: Option<String>,
    /// "İlk 1000 servis gösteriliyor."
    pub truncated_text: Option<String>,
    /// Shown to admins when the agent can change nothing.
    pub privilege_note: Option<String>,
    /// Shown instead of the list: no services, nothing matches, or the
    /// agent's own reason (macOS, no systemd).
    pub empty_text: Option<String>,
    /// Why the list could not be read (shown as an error).
    pub error: Option<String>,
    /// Nothing read yet.
    pub loading: bool,
    pub refresh_secs: u64,
}

// ---- errors in words ----

/// Why a call failed; a 422 carries the agent's own sentence.
pub fn call_error(status: u16, body: &Value) -> String {
    let code = body.get("error").and_then(Value::as_str).unwrap_or("");
    match (status, code) {
        (409, _) | (_, "device_offline") => OFFLINE.into(),
        (403, "center_scope") | (404, "") | (404, "not_found") => {
            "Bu sunucu Servisler ekranını henüz desteklemiyor.".into()
        }
        (403, _) => NOT_ADMIN.into(),
        (404, "device_not_found") => "Cihaz bulunamadı (kaldırılmış olabilir).".into(),
        (400, _) => BAD_REQUEST.into(),
        (422, _) => text_of(body, &["error", "message"])
            .unwrap_or_else(|| "Cihaz bu isteği yerine getiremedi.".into()),
        _ => ApiError::Http {
            status,
            code: code.to_owned(),
        }
        .message(),
    }
}

/// `call_error` with an SSH server's own answers first.
pub fn error_for(target: &Target, status: u16, body: &Value) -> String {
    target
        .is_ssh()
        .then(|| ssh_error(status, body))
        .flatten()
        .unwrap_or_else(|| call_error(status, body))
}

// ---- requests ----

/// systemd unit names only: letters, digits, ":_.@\-", at most 256.
pub fn valid_unit(unit: &str) -> bool {
    !unit.is_empty()
        && unit.len() <= 256
        && !unit.starts_with('-')
        && unit
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '_' | '.' | '@' | '\\' | '-'))
}

/// 1..10080, 60 when not given.
pub fn clamp_minutes(minutes: Option<u32>) -> u32 {
    minutes.unwrap_or(DEFAULT_MINUTES).clamp(1, 10080)
}

/// "error", "warning" or none (everything).
pub fn parse_level(level: &str) -> Option<&'static str> {
    match level {
        "error" => Some("error"),
        "warning" => Some("warning"),
        _ => None,
    }
}

pub fn list_path(target: &Target) -> String {
    target.path("/services")
}

pub fn action_path(target: &Target) -> String {
    target.path("/services/action")
}

pub fn logs_path(target: &Target, unit: &str, minutes: u32, level: Option<&str>) -> String {
    let unit: String = url::form_urlencoded::byte_serialize(unit.as_bytes()).collect();
    let mut path = target.path(&format!(
        "/services/logs?unit={unit}&sinceMinutes={}&limit={LOG_LIMIT}",
        clamp_minutes(Some(minutes))
    ));
    if let Some(level) = level {
        path.push_str("&level=");
        path.push_str(level);
    }
    path
}

pub fn action_body(unit: &str, action: Action) -> Value {
    json!({ "unit": unit, "action": action.code() })
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Confirm {
    /// "Durdur: nginx.service?"
    pub title: String,
    /// "Bu servis durdurulacak. Bu işlem kayda geçer."
    pub text: String,
    pub button: String,
    pub busy: String,
    /// The button is red (stop, disable).
    pub danger: bool,
}

/// The dialog's texts; a Windows service (`windows`) gets the start type's words.
pub fn confirm_for(action: Action, unit: &str, windows: bool) -> Confirm {
    Confirm {
        title: format!("{}: {unit}?", action.label_for(windows)),
        text: format!(
            "Bu servis {}. Bu işlem kayda geçer.",
            action.future(windows)
        ),
        button: action.label_for(windows).into(),
        busy: action.busy().into(),
        danger: matches!(action, Action::Stop | Action::Disable),
    }
}

/// "nginx.service: Çalışıyor · Açılışta başlar" from the action's answer.
pub fn action_done(unit: &str, body: &Value, windows: bool) -> String {
    let data = body.get("data").unwrap_or(body);
    let text = |k: &str| data.get(k).and_then(Value::as_str).unwrap_or("");
    let mut parts = Vec::new();
    if !text("activeState").is_empty() {
        parts.push(state_badge(text("activeState"), text("subState")).0);
    }
    if let Some(f) = file_badge(text("unitFileState"), windows) {
        parts.push(f.to_owned());
    }
    if parts.is_empty() {
        format!("{unit}: tamam")
    } else {
        format!("{unit}: {}", parts.join(" · "))
    }
}

/// Whether the answer says it worked (`ok` at the top and inside `data`).
pub fn action_ok(body: &Value) -> bool {
    body.get("ok").and_then(Value::as_bool) != Some(false)
        && body
            .get("data")
            .and_then(|d| d.get("ok"))
            .and_then(Value::as_bool)
            != Some(false)
}

/// The agent's output or error when the action did not work.
fn action_failed(body: &Value) -> String {
    let data = body.get("data").unwrap_or(&Value::Null);
    text_of(body, &["error", "message"])
        .or_else(|| text_of(data, &["error", "output"]))
        .unwrap_or_else(|| "Cihaz bu isteği yerine getiremedi.".into())
}

// ---- logs ----

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct LogEntry {
    /// ISO text or Unix seconds/milliseconds.
    pub time: Value,
    pub level: String,
    pub unit: String,
    pub message: String,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Repeated {
    pub count: f64,
    pub sample: String,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LogReply {
    /// Newest first, as the gateway sends them.
    #[serde(deserialize_with = "items_or_empty")]
    pub entries: Vec<LogEntry>,
    #[serde(deserialize_with = "items_or_empty")]
    pub repeated: Vec<Repeated>,
    #[serde(deserialize_with = "items_or_empty")]
    pub limitations: Vec<String>,
    pub truncated: bool,
}

/// The entry's time in this computer's zone.
fn entry_time(time: &Value) -> Option<chrono::DateTime<Local>> {
    match time {
        Value::String(s) => chrono::DateTime::parse_from_rfc3339(s.trim())
            .ok()
            .map(|t| t.with_timezone(&Local)),
        Value::Number(n) => {
            let n = n.as_f64()?;
            let ms = if n > 1e12 { n } else { n * 1000.0 };
            Local.timestamp_millis_opt(ms as i64).single()
        }
        _ => None,
    }
}

/// "14:02:10" today; "11.12.2026 14:02:10" for an older day; the raw text
/// when it cannot be read.
pub fn time_text(time: &Value, today: chrono::NaiveDate) -> String {
    match entry_time(time) {
        Some(t) if t.date_naive() == today => t.format("%H:%M:%S").to_string(),
        Some(t) => t.format("%d.%m.%Y %H:%M:%S").to_string(),
        None => time.as_str().unwrap_or("").trim().to_owned(),
    }
}

/// "danger" for errors and worse, "warn" for warnings, "" otherwise.
pub fn level_class(level: &str) -> &'static str {
    match level.trim().to_lowercase().as_str() {
        "error" | "err" | "critical" | "crit" | "alert" | "emerg" | "emergency" | "fatal" => {
            "danger"
        }
        "warning" | "warn" => "warn",
        _ => "",
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogLine {
    pub time_text: String,
    /// "danger", "warn" or "".
    pub level_class: String,
    pub message: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogView {
    /// "Loglar — nginx.service"; "Olay Günlüğü — Spooler" for a Windows
    /// service; "Birleşik Günlük — org.nginx.nginx" on a Mac.
    pub title: String,
    /// Where a Windows service's or a Mac daemon's lines come from (the Event
    /// Log, the unified log); None for a systemd unit.
    pub source_text: Option<String>,
    /// Oldest first (after the filter).
    pub lines: Vec<LogLine>,
    /// The shown lines as plain text, for Kopyala.
    pub text: String,
    /// "Tekrarlanan: 12× connection reset".
    pub repeated: Vec<String>,
    /// "200 kayıt", "12 / 200 kayıt".
    pub count_text: String,
    /// "Daha eski kayıtlar gösterilmiyor."
    pub truncated_text: Option<String>,
    pub limitations: Vec<String>,
    /// The filter matched nothing (the log itself is not empty).
    pub no_match: bool,
    pub empty: bool,
    pub error: Option<String>,
    pub minutes: u32,
    pub level: String,
}

/// "Loglar — nginx.service", "Olay Günlüğü — Spooler" for a Windows service,
/// or "Birleşik Günlük — org.nginx.nginx" on a Mac (`platform`: the device's).
pub fn log_title(unit: &str, platform: Option<&str>) -> String {
    match log_source(unit, platform) {
        LogSource::EventLog => format!("Olay Günlüğü — {unit}"),
        LogSource::UnifiedLog => format!("Birleşik Günlük — {unit}"),
        LogSource::Journal => format!("Loglar — {unit}"),
    }
}

/// Where the lines come from, under the title (None for the journal).
fn log_source_text(unit: &str, platform: Option<&str>) -> Option<String> {
    match log_source(unit, platform) {
        LogSource::EventLog => Some(EVENTLOG_SOURCE.into()),
        LogSource::UnifiedLog => Some(UNIFIEDLOG_SOURCE.into()),
        LogSource::Journal => None,
    }
}

pub fn log_view(
    unit: &str,
    platform: Option<&str>,
    reply: &LogReply,
    query: &str,
    minutes: u32,
    level: Option<&str>,
    today: chrono::NaiveDate,
) -> LogView {
    let q = query.trim().to_lowercase();
    let total = reply.entries.len();
    let lines: Vec<LogLine> = reply
        .entries
        .iter()
        .rev()
        .filter(|e| q.is_empty() || e.message.to_lowercase().contains(&q))
        .map(|e| LogLine {
            time_text: time_text(&e.time, today),
            level_class: level_class(&e.level).into(),
            message: e.message.clone(),
        })
        .collect();
    let shown = lines.len();
    let text = lines
        .iter()
        .map(|l| format!("{} {}", l.time_text, l.message))
        .collect::<Vec<_>>()
        .join("\n");
    LogView {
        title: log_title(unit, platform),
        source_text: log_source_text(unit, platform),
        text,
        lines,
        repeated: reply
            .repeated
            .iter()
            .filter(|r| !r.sample.trim().is_empty())
            .map(|r| {
                format!(
                    "Tekrarlanan: {}× {}",
                    r.count.max(0.0) as u64,
                    r.sample.trim()
                )
            })
            .collect(),
        count_text: if q.is_empty() {
            format!("{total} kayıt")
        } else {
            format!("{shown} / {total} kayıt")
        },
        truncated_text: reply
            .truncated
            .then(|| "Daha eski kayıtlar gösterilmiyor.".into()),
        limitations: reply
            .limitations
            .iter()
            .map(|l| l.trim().to_owned())
            .filter(|l| !l.is_empty())
            .collect(),
        no_match: shown == 0 && total > 0,
        empty: total == 0,
        error: None,
        minutes,
        level: level.unwrap_or("").into(),
    }
}

// ---- the last answers ----

#[derive(Clone, Debug, Default)]
struct Cached {
    device_id: String,
    /// The SSH share is read-only (None: not known yet).
    readonly: Option<bool>,
    list: Option<ServiceList>,
    /// A 422: the agent's reason, shown as the empty state.
    unavailable: Option<String>,
    error: Option<String>,
}

static CACHE: Mutex<Option<Cached>> = Mutex::new(None);

#[derive(Clone, Debug, Default)]
struct CachedLog {
    key: (String, String, u32, String),
    reply: LogReply,
}

static LOG: Mutex<Option<CachedLog>> = Mutex::new(None);

fn observed_text(at: Option<&str>) -> Option<String> {
    let at = chrono::DateTime::parse_from_rfc3339(at?).ok()?;
    Some(format!(
        "Son okuma: {}",
        at.with_timezone(&Local).format("%H:%M:%S")
    ))
}

/// The platform the device list says an agent device runs ("linux" for an
/// SSH server); None when the list does not know it.
fn device_platform(app: &tauri::AppHandle, target: &Target) -> Option<String> {
    use tauri::Manager;
    if target.is_ssh() {
        return Some("linux".into());
    }
    let state = app.state::<crate::AppState>();
    let inner = state.inner.lock().unwrap();
    inner
        .devices
        .iter()
        .find(|d| d.id == target.id)
        .and_then(|d| d.platform.clone())
        .filter(|p| !p.trim().is_empty())
}

/// An agent device the device list says runs Windows (an SSH server never).
fn windows_device(app: &tauri::AppHandle, target: &Target) -> bool {
    is_windows_platform(device_platform(app, target).as_deref())
}

/// The device's platform, or (unknown) what its last list says: a Windows
/// administrator's or a Mac's.
fn platform_for(app: &tauri::AppHandle, target: &Target) -> Option<String> {
    device_platform(app, target).or_else(|| {
        let cached = CACHE.lock().unwrap();
        let list = cached
            .as_ref()
            .filter(|c| c.device_id == target.id)?
            .list
            .as_ref()?;
        if list.is_windows() {
            Some("windows".into())
        } else if list.is_macos() {
            Some("macos".into())
        } else {
            None
        }
    })
}

/// Windows words for one unit: by the platform when known, else by the name.
fn windows_words_for(platform: Option<&str>, unit: &str) -> bool {
    match platform {
        Some(p) => is_windows_platform(Some(p)),
        None => is_windows_name(unit),
    }
}

/// The view without knowing the device's platform (the list itself can still
/// say Windows).
#[cfg(test)]
fn build_view(
    cached: Option<&Cached>,
    target: &Target,
    device: &str,
    filter: Filter,
    query: &str,
    now: f64,
) -> ServiceView {
    build_view_for(cached, target, device, filter, query, now, false)
}

/// `windows_device`: the device list says the device runs Windows (its list
/// can say so too).
fn build_view_for(
    cached: Option<&Cached>,
    target: &Target,
    device: &str,
    filter: Filter,
    query: &str,
    now: f64,
    windows_device: bool,
) -> ServiceView {
    let id = target.id.as_str();
    let mut view = ServiceView {
        device_id: id.to_owned(),
        device_name: device.to_owned(),
        ssh: target.is_ssh(),
        title: format!("Servisler — {device}"),
        refresh_secs: REFRESH_SECS,
        ..ServiceView::default()
    };
    let cached = cached.filter(|c| c.device_id == id);
    let readonly = target.is_ssh() && cached.and_then(|c| c.readonly) == Some(true);
    if readonly {
        view.readonly_text = Some(READONLY.into());
    }
    match cached {
        None => view.loading = true,
        Some(Cached { error: Some(e), .. }) => view.error = Some(e.clone()),
        Some(Cached {
            unavailable: Some(why),
            ..
        }) => view.empty_text = Some(why.clone()),
        Some(Cached {
            list: Some(list), ..
        }) => {
            view.observed_text = observed_text(list.observed_at.as_deref());
            let (main, failed) = summary_texts(&summary_of(list));
            view.summary_text = Some(main);
            view.failed_text = failed;
            view.truncated_text = list.truncated.then(|| TRUNCATED.into());
            view.privilege_note = (!readonly && list.privilege.trim().is_empty()).then(|| {
                if target.is_ssh() {
                    NO_PRIVILEGE_SSH.into()
                } else if windows_device || list.is_windows() {
                    NO_PRIVILEGE_WINDOWS.into()
                } else {
                    NO_PRIVILEGE.into()
                }
            });
            view.rows = view_rows(list, filter, query, now);
            if readonly {
                for row in &mut view.rows {
                    row.actions.clear();
                }
            }
            if list.items.is_empty() {
                view.empty_text = Some(NO_SERVICES.into());
            } else if view.rows.is_empty() {
                view.empty_text = Some(NO_MATCH.into());
            }
        }
        Some(_) => view.loading = true,
    }
    view
}

async fn read(api: &Api, token: &str, target: &Target, readonly: Option<bool>) -> Cached {
    let readonly = match readonly {
        Some(known) => Some(known),
        None => read_readonly(api, token, target).await,
    };
    let mut cached = Cached {
        device_id: target.id.clone(),
        readonly,
        ..Cached::default()
    };
    match api
        .raw(token, reqwest::Method::GET, &list_path(target), None)
        .await
    {
        Ok((200, body)) => match parse_list(&body) {
            Some(list) => cached.list = Some(list),
            None => {
                cached.error = Some("Servisler okunamadı: sunucunun yanıtı anlaşılamadı.".into())
            }
        },
        Ok((422, body)) => cached.unavailable = Some(error_for(target, 422, &body)),
        Ok((status, body)) => cached.error = Some(error_for(target, status, &body)),
        Err(e) => cached.error = Some(e.message()),
    }
    cached
}

fn now_seconds() -> f64 {
    chrono::Utc::now().timestamp_millis() as f64 / 1000.0
}

// ---- commands ----

/// Reads the services of a device or (`kind` "ssh") a shared SSH server
/// named `name` (`auto`: the 10 s refresh, skipped while the window is
/// hidden) and returns the rows for `filter` and `query`.
#[tauri::command]
pub async fn services_load(
    app: tauri::AppHandle,
    id: String,
    auto: bool,
    filter: String,
    query: String,
    kind: Option<String>,
    name: Option<String>,
) -> Result<ServiceView, String> {
    let target = Target::parse(kind.as_deref(), &id)
        .ok_or_else(|| crate::containers::not_found(kind.as_deref()))?;
    let device = target.name(&app, name.as_deref());
    let windows = windows_device(&app, &target);
    let filter = Filter::parse(&filter);
    let cached = CACHE.lock().unwrap().clone();
    let same = cached.as_ref().filter(|c| c.device_id == id);
    if auto && same.is_some() && !crate::window_visible(&app) {
        return Ok(build_view_for(
            cached.as_ref(),
            &target,
            &device,
            filter,
            &query,
            now_seconds(),
            windows,
        ));
    }
    let readonly = same.and_then(|c| c.readonly);
    let (api, token) = crate::session(&app)?;
    let fresh = read(&api, &token, &target, readonly).await;
    let view = build_view_for(
        Some(&fresh),
        &target,
        &device,
        filter,
        &query,
        now_seconds(),
        windows,
    );
    *CACHE.lock().unwrap() = Some(fresh);
    Ok(view)
}

/// The last answer again with another filter or search (no new read).
#[tauri::command]
pub fn services_view(
    app: tauri::AppHandle,
    id: String,
    filter: String,
    query: String,
    kind: Option<String>,
    name: Option<String>,
) -> Result<ServiceView, String> {
    let target = Target::parse(kind.as_deref(), &id)
        .ok_or_else(|| crate::containers::not_found(kind.as_deref()))?;
    let device = target.name(&app, name.as_deref());
    let windows = windows_device(&app, &target);
    let cached = CACHE.lock().unwrap().clone();
    Ok(build_view_for(
        cached.as_ref(),
        &target,
        &device,
        Filter::parse(&filter),
        &query,
        now_seconds(),
        windows,
    ))
}

/// The screen closed: forget the list and the log.
#[tauri::command]
pub fn services_close() {
    *CACHE.lock().unwrap() = None;
    *LOG.lock().unwrap() = None;
}

/// The dialog's texts for an action (`id` and `kind`: the device, whose
/// platform picks the words).
#[tauri::command]
pub fn service_confirm(
    app: tauri::AppHandle,
    action: String,
    unit: String,
    id: Option<String>,
    kind: Option<String>,
) -> Result<Confirm, String> {
    let action = Action::parse(&action).ok_or_else(|| BAD_REQUEST.to_owned())?;
    let platform = id
        .as_deref()
        .and_then(|id| Target::parse(kind.as_deref(), id))
        .and_then(|target| platform_for(&app, &target));
    Ok(confirm_for(
        action,
        &unit,
        windows_words_for(platform.as_deref(), &unit),
    ))
}

/// Starts, stops, restarts, enables or disables one service. Ok with
/// "<unit>: <state>"; Err with the reason in words.
#[tauri::command]
pub async fn service_action(
    app: tauri::AppHandle,
    id: String,
    unit: String,
    action: String,
    kind: Option<String>,
) -> Result<String, String> {
    let action = Action::parse(&action).ok_or_else(|| BAD_REQUEST.to_owned())?;
    let target = Target::parse(kind.as_deref(), &id).ok_or_else(|| BAD_REQUEST.to_owned())?;
    if !valid_unit(&unit) {
        return Err(BAD_REQUEST.into());
    }
    let windows = windows_words_for(platform_for(&app, &target).as_deref(), &unit);
    let (api, token) = crate::session(&app)?;
    let path = action_path(&target);
    match api
        .raw(
            &token,
            reqwest::Method::POST,
            &path,
            Some(action_body(&unit, action)),
        )
        .await
    {
        Ok((200, body)) if action_ok(&body) => Ok(action_done(&unit, &body, windows)),
        Ok((200, body)) => Err(action_failed(&body)),
        Ok((status, body)) => Err(error_for(&target, status, &body)),
        Err(e) => Err(e.message()),
    }
}

/// Reads one service's journal for the last `minutes` (`fresh`: read again;
/// otherwise the last answer is filtered with `query` without a new read).
/// An SSH server has no journal over the gateway yet.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn service_logs(
    app: tauri::AppHandle,
    id: String,
    unit: String,
    minutes: u32,
    level: String,
    query: String,
    fresh: bool,
    kind: Option<String>,
) -> Result<LogView, String> {
    let target = Target::parse(kind.as_deref(), &id).ok_or_else(|| BAD_REQUEST.to_owned())?;
    if !valid_unit(&unit) {
        return Err(BAD_REQUEST.into());
    }
    let minutes = clamp_minutes(Some(minutes));
    let level = parse_level(&level);
    let today = Local::now().date_naive();
    let platform = platform_for(&app, &target);
    let platform = platform.as_deref();
    let key = (
        id.clone(),
        unit.clone(),
        minutes,
        level.unwrap_or("").to_owned(),
    );
    if !fresh {
        let kept = LOG.lock().unwrap().clone();
        if let Some(kept) = kept.filter(|k| k.key == key) {
            return Ok(log_view(
                &unit,
                platform,
                &kept.reply,
                &query,
                minutes,
                level,
                today,
            ));
        }
    }
    let (api, token) = crate::session(&app)?;
    let path = logs_path(&target, &unit, minutes, level);
    let failed = |error: String| LogView {
        title: log_title(&unit, platform),
        error: Some(error),
        minutes,
        level: level.unwrap_or("").into(),
        ..LogView::default()
    };
    match api.raw(&token, reqwest::Method::GET, &path, None).await {
        Ok((200, body)) => {
            let reply: LogReply = serde_json::from_value(body).unwrap_or_default();
            let view = log_view(&unit, platform, &reply, &query, minutes, level, today);
            *LOG.lock().unwrap() = Some(CachedLog { key, reply });
            Ok(view)
        }
        Ok((status, body)) => Ok(failed(error_for(&target, status, &body))),
        Err(e) => Ok(failed(e.message())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: f64 = 1_765_450_000.0;

    fn sample() -> ServiceList {
        parse_list(&json!({
            "privilege": "root",
            "items": [
                {"unit": "nginx.service", "description": "A high performance web server",
                 "loadState": "loaded", "activeState": "active", "subState": "running",
                 "unitFileState": "enabled", "mainPid": 812, "memoryBytes": 47185920,
                 "since": NOW - 3.0 * 3600.0, "restarts": 2, "protected": false},
                {"unit": "backup.service", "description": "Nightly backup",
                 "loadState": "loaded", "activeState": "failed", "subState": "failed",
                 "unitFileState": "disabled", "mainPid": 0, "memoryBytes": null,
                 "since": NOW - 600.0, "restarts": 0, "protected": false},
                {"unit": "cron.service", "description": "Regular background program processing daemon",
                 "loadState": "loaded", "activeState": "inactive", "subState": "dead",
                 "unitFileState": "static", "mainPid": null, "memoryBytes": null,
                 "since": null, "restarts": null, "protected": false},
                {"unit": "systemd-journald.service", "description": "Journal Service",
                 "loadState": "loaded", "activeState": "active", "subState": "running",
                 "unitFileState": "static", "mainPid": 300, "protected": true},
                {"unit": "ghost.service", "description": "", "loadState": "not-found",
                 "activeState": "inactive", "subState": "dead", "unitFileState": ""},
                {"unit": "Apt-daily.service", "description": "Daily apt download",
                 "loadState": "loaded", "activeState": "activating", "subState": "start",
                 "unitFileState": "masked"},
                "garbage"
            ],
            "summary": {"total": 6, "running": 2, "failed": 1},
            "truncated": true,
            "observedAt": "2026-12-11T10:00:00.000Z"
        }))
        .unwrap()
    }

    #[test]
    fn parses_tolerantly() {
        let l = sample();
        assert_eq!(l.items.len(), 6);
        assert_eq!(l.privilege, "root");
        assert_eq!(l.items[0].main_pid, Some(812.0));
        assert!(l.items[3].protected);
        assert!(parse_list(&json!({"ok": false, "error": "x"})).is_none());
        let bare = parse_list(&json!({"items": []})).unwrap();
        assert_eq!(bare.summary, None);
        assert_eq!(bare.privilege, "");
    }

    #[test]
    fn filters_and_sorts() {
        let l = sample();
        let units = |rows: Vec<ServiceRow>| rows.into_iter().map(|r| r.unit).collect::<Vec<_>>();
        assert_eq!(
            units(view_rows(&l, Filter::All, "", NOW)),
            [
                "backup.service",
                "nginx.service",
                "systemd-journald.service",
                "Apt-daily.service",
                "cron.service"
            ]
        );
        assert_eq!(
            units(view_rows(&l, Filter::Running, "", NOW)),
            ["nginx.service", "systemd-journald.service"]
        );
        assert_eq!(
            units(view_rows(&l, Filter::Failed, "", NOW)),
            ["backup.service"]
        );
        assert_eq!(
            units(view_rows(&l, Filter::Stopped, "", NOW)),
            ["cron.service"]
        );
        // Search in the unit or the description, any case.
        assert_eq!(
            units(view_rows(&l, Filter::All, "WEB SERVER", NOW)),
            ["nginx.service"]
        );
        // A not-found unit only when named exactly.
        assert!(units(view_rows(&l, Filter::All, "ghost.serv", NOW)).is_empty());
        assert_eq!(
            units(view_rows(&l, Filter::All, "ghost", NOW)),
            ["ghost.service"]
        );
        assert_eq!(
            units(view_rows(&l, Filter::All, "Ghost.Service", NOW)),
            ["ghost.service"]
        );
        assert_eq!(Filter::parse("x"), Filter::All);
    }

    #[test]
    fn rows_in_words() {
        let l = sample();
        let nginx = row_for(&l.items[0], "root", NOW, false);
        assert_eq!(nginx.name, "nginx");
        assert_eq!(
            (nginx.state_text.as_str(), nginx.state_class.as_str()),
            ("Çalışıyor", "ok")
        );
        assert_eq!(nginx.file_text.as_deref(), Some("Açılışta başlar"));
        assert_eq!(
            nginx.detail,
            "PID 812 · 45 MB · 3 sa önce başladı · Yeniden başlatma: 2"
        );
        assert_eq!(nginx.actions, ["stop", "restart", "disable"]);
        let backup = row_for(&l.items[1], "sudo", NOW, false);
        assert_eq!(
            (backup.state_text.as_str(), backup.state_class.as_str()),
            ("Hatalı", "danger")
        );
        assert_eq!(backup.file_text.as_deref(), Some("Açılışta başlamaz"));
        assert_eq!(backup.detail, "10 dk önce değişti");
        assert_eq!(backup.actions, ["start", "enable"]);
        let cron = row_for(&l.items[2], "root", NOW, false);
        assert_eq!(cron.state_text, "Durmuş");
        assert_eq!(cron.file_text, None);
        assert_eq!(cron.detail, "");
        assert_eq!(cron.actions, ["start"]);
        // Protected or no privilege: nothing to do.
        let journald = row_for(&l.items[3], "root", NOW, false);
        assert!(journald.protected && journald.actions.is_empty());
        assert!(row_for(&l.items[0], "", NOW, false).actions.is_empty());
        let apt = row_for(&l.items[5], "root", NOW, false);
        assert_eq!(
            (apt.state_text.as_str(), apt.state_class.as_str()),
            ("Geçişte", "warn")
        );
        assert_eq!(apt.file_text.as_deref(), Some("Maskeli"));
        assert!(apt.actions.is_empty());
        assert_eq!(state_badge("active", "exited"), ("Etkin".into(), "okmuted"));
        assert_eq!(short_name("foo.socket"), "foo.socket");
        assert_eq!(short_name(".service"), ".service");
    }

    #[test]
    fn view_states() {
        let id = "99413e59-492a-4b60-b53a-9c36d5433112";
        let dev = Target::parse(None, id).unwrap();
        let v = build_view(None, &dev, "Web", Filter::All, "", NOW);
        assert!(v.loading);
        assert_eq!(v.title, "Servisler — Web");
        assert_eq!(v.refresh_secs, 10);
        let ok = Cached {
            device_id: id.into(),
            list: Some(sample()),
            ..Cached::default()
        };
        let v = build_view(Some(&ok), &dev, "Web", Filter::All, "", NOW);
        assert_eq!(v.rows.len(), 5);
        assert_eq!(v.summary_text.as_deref(), Some("2 çalışıyor · 6 servis"));
        assert_eq!(v.failed_text.as_deref(), Some("1 hatalı"));
        assert_eq!(v.truncated_text.as_deref(), Some(TRUNCATED));
        assert!(v.privilege_note.is_none());
        assert!(v.observed_text.unwrap().starts_with("Son okuma: "));
        let v = build_view(Some(&ok), &dev, "Web", Filter::All, "yok böyle", NOW);
        assert_eq!(v.empty_text.as_deref(), Some(NO_MATCH));
        let mut plain = sample();
        plain.privilege = String::new();
        plain.summary = None;
        let v = build_view(
            Some(&Cached {
                device_id: id.into(),
                list: Some(plain),
                ..Cached::default()
            }),
            &dev,
            "Web",
            Filter::All,
            "",
            NOW,
        );
        assert_eq!(v.privilege_note.as_deref(), Some(NO_PRIVILEGE));
        assert!(v.rows.iter().all(|r| r.actions.is_empty()));
        assert_eq!(v.summary_text.as_deref(), Some("2 çalışıyor · 6 servis"));
        let empty = Cached {
            device_id: id.into(),
            list: parse_list(&json!({"privilege": "root", "items": []})),
            ..Cached::default()
        };
        assert_eq!(
            build_view(Some(&empty), &dev, "Web", Filter::All, "", NOW)
                .empty_text
                .as_deref(),
            Some(NO_SERVICES)
        );
        let windows = Cached {
            device_id: id.into(),
            unavailable: Some("Servisler yalnızca systemd kullanan Linux'ta desteklenir.".into()),
            ..Cached::default()
        };
        let v = build_view(Some(&windows), &dev, "Web", Filter::All, "", NOW);
        assert!(v.error.is_none() && !v.loading);
        assert!(v.empty_text.unwrap().contains("Linux"));
        let failed = Cached {
            device_id: id.into(),
            error: Some(OFFLINE.into()),
            ..Cached::default()
        };
        assert_eq!(
            build_view(Some(&failed), &dev, "Web", Filter::All, "", NOW)
                .error
                .as_deref(),
            Some(OFFLINE)
        );
        assert!(
            build_view(
                Some(&failed),
                &Target::parse(None, "73314900-c094-45d9-a488-d169fcca5ae6").unwrap(),
                "X",
                Filter::All,
                "",
                NOW
            )
            .loading
        );
    }

    #[test]
    fn errors_in_words() {
        assert_eq!(
            call_error(409, &json!({"error": "device_offline"})),
            OFFLINE
        );
        assert_eq!(call_error(403, &json!({"error": "forbidden"})), NOT_ADMIN);
        assert_eq!(call_error(400, &json!({"error": "invalid"})), BAD_REQUEST);
        assert_eq!(
            call_error(
                422,
                &json!({"ok": false, "error": "Sistem logları kapalı."})
            ),
            "Sistem logları kapalı."
        );
        assert!(call_error(404, &json!({})).contains("Servisler"));
        assert!(call_error(500, &Value::Null).contains("500"));
    }

    #[test]
    fn requests_and_confirms() {
        let id = "99413e59-492a-4b60-b53a-9c36d5433112";
        let dev = Target::parse(None, id).unwrap();
        assert_eq!(
            action_body("nginx.service", Action::Disable),
            json!({"unit": "nginx.service", "action": "disable"})
        );
        assert_eq!(
            logs_path(&dev, "getty@tty1.service", 99999, Some("error")),
            format!("/api/devices/{id}/services/logs?unit=getty%40tty1.service&sinceMinutes=10080&limit=200&level=error")
        );
        assert_eq!(
            logs_path(&dev, "a.service", 60, None),
            format!("/api/devices/{id}/services/logs?unit=a.service&sinceMinutes=60&limit=200")
        );
        assert_eq!(clamp_minutes(None), 60);
        assert_eq!(clamp_minutes(Some(0)), 1);
        assert_eq!(parse_level("warning"), Some("warning"));
        assert_eq!(parse_level("debug"), None);
        assert!(valid_unit("nginx.service") && valid_unit("getty@tty1.service"));
        assert!(valid_unit("sys-devices-x\\x2d1.device"));
        assert!(!valid_unit("") && !valid_unit("a b") && !valid_unit("a&b") && !valid_unit("-x"));
        assert!(!valid_unit("a/b"));
        let c = confirm_for(Action::Stop, "nginx.service", false);
        assert_eq!(c.title, "Durdur: nginx.service?");
        assert_eq!(c.text, "Bu servis durdurulacak. Bu işlem kayda geçer.");
        assert_eq!(c.button, "Durdur");
        assert!(c.danger);
        let c = confirm_for(Action::Enable, "x.service", false);
        assert_eq!(c.title, "Açılışta başlat: x.service?");
        assert_eq!(
            c.text,
            "Bu servis açılışta başlayacak. Bu işlem kayda geçer."
        );
        assert!(!c.danger);
        assert_eq!(
            confirm_for(Action::Disable, "x.service", false).text,
            "Bu servis açılışta başlamayacak. Bu işlem kayda geçer."
        );
        assert_eq!(
            confirm_for(Action::Restart, "x", false).text,
            "Bu servis yeniden başlatılacak. Bu işlem kayda geçer."
        );
        assert_eq!(Action::parse("kill"), None);
        let done = json!({"ok": true, "data": {"ok": true, "unit": "nginx.service", "action": "start",
            "activeState": "active", "subState": "running", "unitFileState": "enabled"}});
        assert!(action_ok(&done));
        assert_eq!(
            action_done("nginx.service", &done, false),
            "nginx.service: Çalışıyor · Açılışta başlar"
        );
        assert_eq!(action_done("x", &json!({"ok": true}), false), "x: tamam");
        let bad = json!({"ok": true, "data": {"ok": false, "output": "Job failed"}});
        assert!(!action_ok(&bad));
        assert_eq!(action_failed(&bad), "Job failed");
    }

    #[test]
    fn log_lines() {
        let today = chrono::NaiveDate::from_ymd_opt(2026, 12, 11).unwrap();
        let reply: LogReply = serde_json::from_value(json!({
            "observedAt": "x", "order": "newest_first", "matched": 3, "returned": 3, "truncated": true,
            "entries": [
                {"time": "2026-12-11T12:00:02Z", "level": "info", "unit": "a", "message": "third ok"},
                {"time": "2026-12-11T12:00:01Z", "level": "warning", "unit": "a", "message": "second slow"},
                {"time": "2026-12-01T12:00:00Z", "level": "error", "unit": "a", "message": "first BOOM"}
            ],
            "repeated": [{"count": 12, "sample": "connection reset"}],
            "limitations": ["Kullanıcı logları dahil değil.", ""]
        }))
        .unwrap();
        let v = log_view("a.service", None, &reply, "", 60, None, today);
        assert_eq!(v.title, "Loglar — a.service");
        assert_eq!(v.count_text, "3 kayıt");
        let msgs: Vec<_> = v.lines.iter().map(|l| l.message.as_str()).collect();
        assert_eq!(msgs, ["first BOOM", "second slow", "third ok"]);
        assert_eq!(v.lines[0].level_class, "danger");
        assert_eq!(v.lines[1].level_class, "warn");
        assert_eq!(v.lines[2].level_class, "");
        assert!(v.lines[0].time_text.starts_with("01.12.2026 "));
        assert!(v.text.ends_with("third ok"));
        assert_eq!(v.repeated, ["Tekrarlanan: 12× connection reset"]);
        assert_eq!(
            v.truncated_text.as_deref(),
            Some("Daha eski kayıtlar gösterilmiyor.")
        );
        assert_eq!(v.limitations, ["Kullanıcı logları dahil değil."]);
        let v = log_view(
            "a.service",
            None,
            &reply,
            " boom ",
            60,
            Some("error"),
            today,
        );
        assert_eq!(v.count_text, "1 / 3 kayıt");
        assert_eq!(v.level, "error");
        let v = log_view("a.service", None, &reply, "nothing", 60, None, today);
        assert!(v.no_match && v.lines.is_empty() && v.text.is_empty());
        let v = log_view("a", None, &LogReply::default(), "", 60, None, today);
        assert!(v.empty && !v.no_match && v.truncated_text.is_none());
        // Times: today short, raw text when unreadable, Unix seconds too.
        let local_noon = Local
            .from_local_datetime(&today.and_hms_opt(12, 0, 0).unwrap())
            .single()
            .unwrap();
        assert_eq!(time_text(&json!(local_noon.timestamp()), today), "12:00:00");
        assert_eq!(
            time_text(&json!(local_noon.timestamp_millis()), today),
            "12:00:00"
        );
        assert_eq!(time_text(&json!("dün"), today), "dün");
        assert_eq!(level_class("ERR"), "danger");
        assert_eq!(level_class("warn"), "warn");
    }

    const SSH: &str = "ssh-0123456789abcdef01234567";

    #[test]
    fn ssh_targets() {
        let id = "99413e59-492a-4b60-b53a-9c36d5433112";
        let dev = Target::parse(None, id).unwrap();
        assert_eq!(list_path(&dev), format!("/api/devices/{id}/services"));
        assert_eq!(
            action_path(&dev),
            format!("/api/devices/{id}/services/action")
        );
        let ssh = Target::parse(Some("ssh"), SSH).unwrap();
        assert_eq!(list_path(&ssh), format!("/api/ssh-targets/{SSH}/services"));
        assert_eq!(
            action_path(&ssh),
            format!("/api/ssh-targets/{SSH}/services/action")
        );
        assert_eq!(
            logs_path(&ssh, "a.service", 60, None),
            format!(
                "/api/ssh-targets/{SSH}/services/logs?unit=a.service&sinceMinutes=60&limit=200"
            )
        );
        assert_eq!(
            error_for(&ssh, 404, &json!({"error": "not_found"})),
            crate::containers::SSH_NOT_FOUND
        );
        assert_eq!(
            error_for(&ssh, 409, &json!({"error": "connector_offline"})),
            crate::containers::CONNECTOR_OFFLINE
        );
        assert_eq!(
            error_for(
                &ssh,
                422,
                &json!({"code": "readonly_preset", "error": "Salt okunur."})
            ),
            "Salt okunur."
        );
        assert_eq!(
            error_for(&ssh, 422, &json!({"error": "Sistem logları kapalı."})),
            "Sistem logları kapalı."
        );
        assert!(error_for(&dev, 404, &json!({})).contains("Servisler"));
        assert_eq!(error_for(&dev, 409, &json!({})), OFFLINE);

        // SSH: the privilege note speaks of the SSH user.
        let mut plain = sample();
        plain.privilege = String::new();
        let open = Cached {
            device_id: SSH.into(),
            readonly: Some(false),
            list: Some(plain),
            ..Cached::default()
        };
        let v = build_view(Some(&open), &ssh, "db", Filter::All, "", NOW);
        assert!(v.ssh);
        assert_eq!(v.title, "Servisler — db");
        assert_eq!(v.privilege_note.as_deref(), Some(NO_PRIVILEGE_SSH));
        assert!(v.readonly_text.is_none());
        // Read-only: no actions, no privilege note, the read-only line.
        let ro = Cached {
            device_id: SSH.into(),
            readonly: Some(true),
            list: Some(sample()),
            ..Cached::default()
        };
        let v = build_view(Some(&ro), &ssh, "db", Filter::All, "", NOW);
        assert_eq!(v.readonly_text.as_deref(), Some(READONLY));
        assert!(v.privilege_note.is_none());
        assert!(!v.rows.is_empty() && v.rows.iter().all(|r| r.actions.is_empty()));
        // With approval the actions stay.
        let ok = Cached {
            readonly: Some(false),
            ..ro
        };
        let v = build_view(Some(&ok), &ssh, "db", Filter::All, "", NOW);
        assert!(v.rows.iter().any(|r| !r.actions.is_empty()));
        // A device.
        let d = Cached {
            device_id: id.into(),
            list: Some(sample()),
            ..Cached::default()
        };
        let v = build_view(Some(&d), &dev, "Web", Filter::All, "", NOW);
        assert!(!v.ssh && v.readonly_text.is_none());
    }

    #[test]
    fn windows_devices() {
        let list = parse_list(&json!({
            "privilege": "admin",
            "items": [
                {"unit": "Spooler", "description": "Print Spooler", "loadState": "loaded",
                 "activeState": "active", "subState": "running", "unitFileState": "enabled",
                 "mainPid": 2844, "memoryBytes": null, "since": null, "restarts": null, "protected": false},
                {"unit": "wuauserv", "description": "Windows Update", "loadState": "loaded",
                 "activeState": "inactive", "subState": "stopped", "unitFileState": "manual",
                 "mainPid": null, "memoryBytes": null, "since": null, "restarts": null, "protected": false},
                {"unit": "EventLog", "description": "Windows Event Log", "loadState": "loaded",
                 "activeState": "active", "subState": "running", "unitFileState": "enabled",
                 "mainPid": 1520, "protected": true},
                {"unit": "Fax", "description": "Fax", "loadState": "loaded", "activeState": "inactive",
                 "subState": "paused", "unitFileState": "disabled", "protected": false},
                {"unit": "BITS", "description": "Background Intelligent Transfer Service",
                 "loadState": "loaded", "activeState": "activating", "subState": "start-pending",
                 "unitFileState": "enabled", "mainPid": 1200, "protected": false}
            ],
            "summary": {"total": 5, "running": 2, "failed": 0}
        }))
        .unwrap();
        assert_eq!(list.privilege, "admin");
        assert!(list.is_windows());
        assert!(!sample().is_windows());
        let plain = parse_list(&json!({"privilege": "", "items": [{"unit": "Spooler"}]})).unwrap();
        assert!(
            !plain.is_windows(),
            "without administrator rights only the platform says Windows"
        );
        // A bare name still gets Windows words in a list that is not a Mac's.
        assert_eq!(view_rows(&plain, Filter::All, "", NOW)[0].unit, "Spooler");
        assert!(plain.windows_words("Spooler") && !plain.windows_words("nginx.service"));
        assert!(is_windows_platform(Some("windows")) && !is_windows_platform(Some("darwin")));
        assert!(!is_windows_platform(None));

        let rows = view_rows(&list, Filter::All, "", NOW);
        let row = |unit: &str| rows.iter().find(|r| r.unit == unit).unwrap().clone();
        let spooler = row("Spooler");
        assert_eq!(spooler.name, "Spooler");
        assert_eq!(spooler.file_text.as_deref(), Some("Otomatik başlar"));
        assert_eq!(spooler.actions, ["stop", "restart", "disable"]);
        assert_eq!(
            spooler.action_labels,
            ["Durdur", "Yeniden başlat", "Devre dışı bırak"]
        );
        assert_eq!(spooler.detail, "PID 2844");
        let manual = row("wuauserv");
        assert_eq!(manual.state_text, "Durmuş");
        assert_eq!(manual.file_text.as_deref(), Some("Elle başlatılır"));
        assert_eq!(manual.actions, ["start", "enable", "disable"]);
        assert_eq!(
            manual.action_labels,
            ["Başlat", "Otomatik başlat", "Devre dışı bırak"]
        );
        let event_log = row("EventLog");
        assert!(event_log.protected && event_log.actions.is_empty());
        let fax = row("Fax");
        assert_eq!(
            (fax.state_text.as_str(), fax.state_class.as_str()),
            ("Duraklatıldı", "muted")
        );
        assert_eq!(fax.file_text.as_deref(), Some("Devre dışı"));
        assert_eq!(fax.actions, ["start", "enable"]);
        let bits = row("BITS");
        assert_eq!(
            (bits.state_text.as_str(), bits.state_class.as_str()),
            ("Geçişte", "warn")
        );
        assert_eq!(file_badge("masked", true), None);
        // Search and filters on bare names.
        let names = |f: Filter, q: &str| -> Vec<String> {
            view_rows(&list, f, q, NOW)
                .into_iter()
                .map(|r| r.unit)
                .collect()
        };
        assert_eq!(names(Filter::All, "spool"), ["Spooler"]);
        assert_eq!(names(Filter::All, "windows update"), ["wuauserv"]);
        assert_eq!(names(Filter::Running, ""), ["EventLog", "Spooler"]);
        assert_eq!(names(Filter::Stopped, ""), ["Fax", "wuauserv"]);

        let id = "99413e59-492a-4b60-b53a-9c36d5433112";
        let dev = Target::parse(None, id).unwrap();
        let mut none = list.clone();
        none.privilege = String::new();
        let cached = Cached {
            device_id: id.into(),
            list: Some(none),
            ..Cached::default()
        };
        // Without "admin" only the device's platform says Windows.
        let v = build_view_for(Some(&cached), &dev, "PC", Filter::All, "", NOW, true);
        assert_eq!(v.privilege_note.as_deref(), Some(NO_PRIVILEGE_WINDOWS));
        let v = build_view(Some(&cached), &dev, "PC", Filter::All, "", NOW);
        assert_eq!(v.privilege_note.as_deref(), Some(NO_PRIVILEGE));
        // Its rows keep the start type's words for the bare names.
        assert_eq!(
            v.rows
                .iter()
                .find(|r| r.unit == "Spooler")
                .unwrap()
                .file_text
                .as_deref(),
            Some("Otomatik başlar")
        );
        let empty = Cached {
            device_id: id.into(),
            list: parse_list(&json!({"privilege": "", "items": []})),
            ..Cached::default()
        };
        let v = build_view_for(Some(&empty), &dev, "PC", Filter::All, "", NOW, true);
        assert_eq!(v.privilege_note.as_deref(), Some(NO_PRIVILEGE_WINDOWS));
        let v = build_view_for(Some(&empty), &dev, "PC", Filter::All, "", NOW, false);
        assert_eq!(v.privilege_note.as_deref(), Some(NO_PRIVILEGE));

        let c = confirm_for(Action::Enable, "wuauserv", true);
        assert_eq!(c.title, "Otomatik başlat: wuauserv?");
        assert_eq!(
            c.text,
            "Bu servis Windows açılışında otomatik başlayacak. Bu işlem kayda geçer."
        );
        assert_eq!(c.button, "Otomatik başlat");
        let c = confirm_for(Action::Disable, "wuauserv", true);
        assert_eq!(c.title, "Devre dışı bırak: wuauserv?");
        assert_eq!(
            c.text,
            "Bu servis devre dışı bırakılacak; elle de başlatılamayacak. Bu işlem kayda geçer."
        );
        assert!(c.danger);
        let done = json!({"ok": true, "data": {"ok": true, "unit": "wuauserv", "action": "enable",
            "activeState": "inactive", "subState": "stopped", "unitFileState": "enabled"}});
        assert_eq!(
            action_done("wuauserv", &done, true),
            "wuauserv: Durmuş · Otomatik başlar"
        );
        assert!(valid_unit("Spooler") && valid_unit("wuauserv"));
        assert_eq!(
            logs_path(&dev, "Spooler", 60, None),
            format!("/api/devices/{id}/services/logs?unit=Spooler&sinceMinutes=60&limit=200")
        );

        let reply: LogReply = serde_json::from_value(json!({
            "source": "eventlog",
            "entries": [{"time": "2026-12-10T12:00:01Z", "level": "error",
                "unit": "Service Control Manager", "message": "The Print Spooler service terminated unexpectedly."}]
        }))
        .unwrap();
        let today = chrono::NaiveDate::from_ymd_opt(2026, 12, 10).unwrap();
        let v = log_view("Spooler", None, &reply, "", 60, None, today);
        assert_eq!(v.title, "Olay Günlüğü — Spooler");
        assert_eq!(v.source_text.as_deref(), Some(EVENTLOG_SOURCE));
        assert_eq!(v.lines.len(), 1);
        let v = log_view("nginx.service", None, &reply, "", 60, None, today);
        assert_eq!(v.title, "Loglar — nginx.service");
        assert!(v.source_text.is_none());
    }
    #[test]
    fn macos_devices() {
        let list = parse_list(&json!({
            "privilege": "sudo",
            "items": [
                {"unit": "com.apple.logd", "description": "logd", "loadState": "loaded",
                 "activeState": "active", "subState": "running", "unitFileState": "static",
                 "mainPid": 345, "memoryBytes": null, "since": null, "restarts": null, "protected": true},
                {"unit": "homebrew.mxcl.postgresql@16", "description": "postgres", "loadState": "loaded",
                 "activeState": "active", "subState": "running", "unitFileState": "enabled",
                 "mainPid": 870, "protected": false},
                {"unit": "org.nginx.nginx", "description": "nginx", "loadState": "loaded",
                 "activeState": "failed", "subState": "exited-78", "unitFileState": "enabled",
                 "mainPid": null, "protected": false},
                {"unit": "nginxlabel", "description": "a label without dots", "loadState": "not-loaded",
                 "activeState": "inactive", "subState": "stopped", "unitFileState": "disabled",
                 "protected": false}
            ],
            "summary": {"total": 4, "running": 2, "failed": 1}
        }))
        .unwrap();
        assert!(
            !list.is_windows(),
            "dotted launchd labels never make it Windows"
        );
        assert!(list.is_macos());
        assert!(!sample().is_macos());
        assert!(is_macos_platform(Some("macos")) && is_macos_platform(Some("darwin")));
        assert!(!is_macos_platform(Some("windows")) && !is_macos_platform(None));
        assert!(is_launchd_label("org.nginx.nginx") && !is_launchd_label("nginx.service"));
        assert!(!is_windows_name("org.nginx.nginx"));

        let rows = view_rows(&list, Filter::All, "", NOW);
        let row = |unit: &str| rows.iter().find(|r| r.unit == unit).unwrap().clone();
        let nginx = row("org.nginx.nginx");
        assert_eq!(
            nginx.name, "org.nginx.nginx",
            "labels are shown as they are"
        );
        assert_eq!(nginx.state_text, "Hatalı");
        assert_eq!(nginx.file_text.as_deref(), Some("Açılışta başlar"));
        assert_eq!(nginx.action_labels, ["Başlat", "Açılışta başlatma"]);
        // Even a label without dots gets Linux words on a Mac.
        let bare = row("nginxlabel");
        assert_eq!(bare.file_text.as_deref(), Some("Açılışta başlamaz"));
        assert_eq!(bare.action_labels, ["Başlat", "Açılışta başlat"]);
        assert!(row("com.apple.logd").actions.is_empty());

        let id = "99413e59-492a-4b60-b53a-9c36d5433112";
        let dev = Target::parse(None, id).unwrap();
        let mut none = list.clone();
        none.privilege = String::new();
        let cached = Cached {
            device_id: id.into(),
            list: Some(none),
            ..Cached::default()
        };
        let v = build_view(Some(&cached), &dev, "Mac", Filter::All, "", NOW);
        assert_eq!(v.privilege_note.as_deref(), Some(NO_PRIVILEGE));

        let c = confirm_for(Action::Disable, "org.nginx.nginx", false);
        assert_eq!(c.title, "Açılışta başlatma: org.nginx.nginx?");
        assert!(!windows_words_for(Some("macos"), "nginxlabel"));
        assert!(windows_words_for(Some("windows"), "org.x"));
        assert!(!windows_words_for(None, "org.nginx.nginx"));
        assert!(windows_words_for(None, "Spooler"));
        let done = json!({"ok": true, "data": {"ok": true, "unit": "org.nginx.nginx", "action": "disable",
            "activeState": "inactive", "subState": "stopped", "unitFileState": "disabled"}});
        assert_eq!(
            action_done("org.nginx.nginx", &done, false),
            "org.nginx.nginx: Durmuş · Açılışta başlamaz"
        );
        assert!(valid_unit("org.nginx.nginx") && valid_unit("homebrew.mxcl.postgresql@16"));
        assert_eq!(
            logs_path(&dev, "org.nginx.nginx", 60, None),
            format!(
                "/api/devices/{id}/services/logs?unit=org.nginx.nginx&sinceMinutes=60&limit=200"
            )
        );

        let reply: LogReply = serde_json::from_value(json!({
            "source": "unifiedlog",
            "entries": [{"time": "2026-12-12T09:15:42Z", "level": "error",
                "unit": "nginx", "message": "bind() failed"}]
        }))
        .unwrap();
        let today = chrono::NaiveDate::from_ymd_opt(2026, 12, 12).unwrap();
        let v = log_view(
            "org.nginx.nginx",
            Some("macos"),
            &reply,
            "",
            60,
            None,
            today,
        );
        assert_eq!(v.title, "Birleşik Günlük — org.nginx.nginx");
        assert_eq!(v.source_text.as_deref(), Some(UNIFIEDLOG_SOURCE));
        assert_eq!(v.lines.len(), 1);
        // The platform decides; the name only when it is unknown.
        assert_eq!(
            log_title("nginxlabel", Some("darwin")),
            "Birleşik Günlük — nginxlabel"
        );
        assert_eq!(
            log_title("org.nginx.nginx", None),
            "Birleşik Günlük — org.nginx.nginx"
        );
        assert_eq!(log_title("Spooler", None), "Olay Günlüğü — Spooler");
        assert_eq!(
            log_title("Spooler", Some("windows")),
            "Olay Günlüğü — Spooler"
        );
        assert_eq!(log_title("cron", Some("linux")), "Loglar — cron");
        assert_eq!(log_source("nginx.service", None), LogSource::Journal);
        assert!(
            log_view("nginx.service", Some("linux"), &reply, "", 60, None, today)
                .source_text
                .is_none()
        );
    }
}
