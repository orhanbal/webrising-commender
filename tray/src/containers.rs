//! Konteynerler: one device's Docker containers, their logs, and starting,
//! stopping or restarting one (built like Süreçler in procs.rs).
//!
//! GET /api/devices/{id}/containers lists them per Docker daemon (the system
//! one and rootless ones); GET …/containers/logs?daemon&container&tail reads
//! the last lines of one; POST …/containers/action {daemon, container,
//! action, name} starts, stops or restarts one (admin; the gateway logs it).
//! The window gets ready groups and rows with their texts in Turkish.
//!
//! The same routes and shapes serve a shared SSH server under
//! /api/ssh-targets/{target_id} (see `Target`, also used by services.rs):
//! 404 there means not this person's server or no longer shared, 409
//! `connector_offline` that the computer it is reached through is offline,
//! and a read-only share refuses changes (422 `readonly_preset`), so its
//! action buttons are left out up front.
use crate::api::{Api, ApiError};
use crate::perms::Kind;
use crate::procs::device_name;
use chrono::Local;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Mutex;

/// The window refreshes this often while the screen is on view.
pub const REFRESH_SECS: u64 = 10;
/// The log length when none is chosen (the window offers 100, 300, 1000).
pub const DEFAULT_TAIL: u32 = 300;

// ---- whose: an agent device or a shared SSH server ----

/// Whose containers (or services, services.rs) the screen shows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub kind: Kind,
    pub id: String,
}

impl Target {
    /// "device" (or nothing: the device screens as before) or "ssh", with a
    /// valid id only; nothing else ever reaches a URL.
    pub fn parse(kind: Option<&str>, id: &str) -> Option<Target> {
        let kind = match kind.map(str::trim).filter(|k| !k.is_empty()) {
            None => Kind::Device,
            Some(k) => Kind::parse(k)?,
        };
        crate::perms::valid_id(kind, id).then(|| Target {
            kind,
            id: id.to_owned(),
        })
    }

    pub fn is_ssh(&self) -> bool {
        self.kind == Kind::Ssh
    }

    /// "/api/devices/{id}" or "/api/ssh-targets/{target_id}".
    pub fn base(&self) -> String {
        crate::perms::base_path(self.kind, &self.id)
    }

    /// The base and `rest` ("/containers", "/services/action", …).
    pub fn path(&self, rest: &str) -> String {
        format!("{}{rest}", self.base())
    }

    /// The name in titles: the device's own (from the device list) or the
    /// one the window gave for an SSH server.
    pub(crate) fn name(&self, app: &tauri::AppHandle, given: Option<&str>) -> String {
        match self.kind {
            Kind::Device => device_name(app, &self.id),
            Kind::Ssh => given
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .map(|n| n.chars().take(200).collect())
                .unwrap_or_else(|| "Sunucu".into()),
        }
    }
}

/// Why the subject could not be opened (an id that is not valid).
pub fn not_found(kind: Option<&str>) -> String {
    if kind == Some("ssh") {
        SSH_NOT_FOUND.into()
    } else {
        "Cihaz bulunamadı.".into()
    }
}

pub const SSH_NOT_FOUND: &str = "Bu sunucu bulunamadı ya da paylaşılmıyor.";
pub const CONNECTOR_OFFLINE: &str = "Bu sunucuya bağlanan bilgisayar çevrimdışı.";
pub const READONLY: &str = "Bu sunucu salt okunur paylaşılıyor; değişiklik yapılamaz.";

/// The answers only an SSH server gives (None: the device wording applies).
/// A read-only refusal shows the gateway's own sentence.
pub fn ssh_error(status: u16, body: &Value) -> Option<String> {
    let field = |key: &str| body.get(key).and_then(Value::as_str).unwrap_or("");
    let is = |code: &str| field("code") == code || field("error") == code;
    if is("readonly_preset") {
        return Some(
            text_of(body, &["error", "message"])
                .filter(|t| t != "readonly_preset")
                .unwrap_or_else(|| READONLY.into()),
        );
    }
    if is("connector_offline") || status == 409 {
        return Some(CONNECTOR_OFFLINE.into());
    }
    (status == 404).then(|| SSH_NOT_FOUND.into())
}

/// Whether GET /api/ssh-targets shares `id` read-only (None: not listed).
pub fn readonly_in(body: &Value, id: &str) -> Option<bool> {
    crate::perms::find_subject(Kind::Ssh, id, body, chrono::Utc::now())
        .map(|s| s.preset.as_deref() == Some("readonly"))
}

/// A device is never read-only; an SSH server is when its share says so
/// (None: the list could not be read, asked again on the next read).
pub(crate) async fn read_readonly(api: &Api, token: &str, target: &Target) -> Option<bool> {
    if !target.is_ssh() {
        return Some(false);
    }
    match api
        .raw(token, reqwest::Method::GET, "/api/ssh-targets", None)
        .await
    {
        Ok((200, body)) => Some(readonly_in(&body, &target.id).unwrap_or(false)),
        _ => None,
    }
}

// ---- gateway shapes ----

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ContainerItem {
    pub id: String,
    pub name: String,
    pub image: String,
    pub state: String,
    pub status: String,
    /// A text ("0.0.0.0:80->80/tcp") or a list of them.
    pub ports: Value,
    pub restart_count: Option<f64>,
    pub compose_project: Option<String>,
    pub compose_service: Option<String>,
    /// "healthy" | "unhealthy" | "starting" | null.
    pub health: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Daemon {
    /// "system" or "u<uid>".
    pub daemon: String,
    pub label: String,
    pub truncated: bool,
    /// "" when this daemon was read.
    pub error: String,
    #[serde(deserialize_with = "items_or_empty")]
    pub containers: Vec<ContainerItem>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Summary {
    pub total: u64,
    pub running: u64,
    pub stopped: u64,
    pub unhealthy: u64,
    pub restarting: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ContainerList {
    pub docker_installed: bool,
    #[serde(deserialize_with = "items_or_empty")]
    pub daemons: Vec<Daemon>,
    pub summary: Option<Summary>,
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

/// The reply, tolerant of missing fields; None when it is not a list at all.
pub fn parse_list(body: &Value) -> Option<ContainerList> {
    if !body.get("daemons").is_some_and(Value::is_array)
        && !body.get("dockerInstalled").is_some_and(Value::is_boolean)
    {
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
}

impl Action {
    pub fn parse(text: &str) -> Option<Action> {
        match text {
            "start" => Some(Action::Start),
            "stop" => Some(Action::Stop),
            "restart" => Some(Action::Restart),
            _ => None,
        }
    }
    pub fn code(self) -> &'static str {
        match self {
            Action::Start => "start",
            Action::Stop => "stop",
            Action::Restart => "restart",
        }
    }
    /// The button and the dialog's button: "Başlat".
    pub fn label(self) -> &'static str {
        match self {
            Action::Start => "Başlat",
            Action::Stop => "Durdur",
            Action::Restart => "Yeniden başlat",
        }
    }
    /// "başlatılacak".
    fn future(self) -> &'static str {
        match self {
            Action::Start => "başlatılacak",
            Action::Stop => "durdurulacak",
            Action::Restart => "yeniden başlatılacak",
        }
    }
    /// While it runs: "Başlatılıyor…".
    fn busy(self) -> &'static str {
        match self {
            Action::Start => "Başlatılıyor…",
            Action::Stop => "Durduruluyor…",
            Action::Restart => "Yeniden başlatılıyor…",
        }
    }
}

/// What may be done to a container in this state: start a stopped one;
/// stop or restart a running, restarting or paused one.
pub fn actions_for(state: &str) -> Vec<Action> {
    match state {
        "running" | "restarting" | "paused" => vec![Action::Stop, Action::Restart],
        "exited" | "created" | "dead" => vec![Action::Start],
        "removing" => vec![],
        _ => vec![Action::Start],
    }
}

/// The state badge's text and color ("ok", "muted", "danger", "warn").
pub fn state_badge(state: &str) -> (String, &'static str) {
    match state {
        "running" => ("Çalışıyor".into(), "ok"),
        "exited" => ("Durdu".into(), "muted"),
        "dead" => ("Durdu".into(), "danger"),
        "restarting" => ("Yeniden başlıyor".into(), "warn"),
        "paused" => ("Duraklatıldı".into(), "muted"),
        "created" => ("Oluşturuldu".into(), "muted"),
        "removing" => ("Kaldırılıyor".into(), "muted"),
        "" => ("Bilinmiyor".into(), "muted"),
        other => (other.to_owned(), "muted"),
    }
}

/// The health badge; None when Docker has no health check for it.
pub fn health_badge(health: Option<&str>) -> Option<(String, &'static str)> {
    match health? {
        "healthy" => Some(("Sağlıklı".into(), "ok")),
        "unhealthy" => Some(("Sağlıksız".into(), "danger")),
        "starting" => Some(("Başlıyor".into(), "warn")),
        _ => None,
    }
}

/// "0.0.0.0:80->80/tcp, :::80->80/tcp"; "" when none.
pub fn ports_text(ports: &Value) -> String {
    match ports {
        Value::String(s) => s.trim().to_owned(),
        Value::Array(items) => items
            .iter()
            .filter_map(|p| match p {
                Value::String(s) => Some(s.trim().to_owned()),
                Value::Object(_) => {
                    let private = p.get("PrivatePort").or_else(|| p.get("privatePort"))?;
                    let kind = p
                        .get("Type")
                        .or_else(|| p.get("type"))
                        .and_then(Value::as_str)
                        .unwrap_or("tcp");
                    let public = p.get("PublicPort").or_else(|| p.get("publicPort"));
                    Some(match public {
                        Some(public) => format!("{public}->{private}/{kind}"),
                        None => format!("{private}/{kind}"),
                    })
                }
                _ => None,
            })
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", "),
        _ => String::new(),
    }
}

// ---- what the window gets ----

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerRow {
    pub daemon: String,
    pub id: String,
    pub name: String,
    pub image: String,
    pub state: String,
    pub state_text: String,
    /// "ok", "muted", "danger", "warn".
    pub state_class: String,
    pub health_text: Option<String>,
    pub health_class: Option<String>,
    /// Docker's status, the ports and the restart count, joined by " · ".
    pub detail: String,
    /// "start", "stop", "restart" (what the buttons may do).
    pub actions: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerGroup {
    /// "web" (a compose project), "Diğer konteynerler"; with the daemon's
    /// label in front when more than one daemon has containers.
    pub title: String,
    pub compose: bool,
    pub rows: Vec<ContainerRow>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerView {
    pub device_id: String,
    pub device_name: String,
    /// A shared SSH server (not an agent device).
    pub ssh: bool,
    /// "Bu sunucu salt okunur paylaşılıyor; değişiklik yapılamaz." for a
    /// read-only SSH share (its rows then have no actions).
    pub readonly_text: Option<String>,
    /// "Konteynerler — <device>".
    pub title: String,
    pub groups: Vec<ContainerGroup>,
    /// "3 çalışıyor · 1 durdu".
    pub summary_text: Option<String>,
    /// "1 sağlıksız · 1 yeniden başlıyor" (warning color); None when all is well.
    pub warn_text: Option<String>,
    /// "Son okuma: 14:02:10".
    pub observed_text: Option<String>,
    /// "Rootless (kullanıcı orhan): permission denied", "İlk 500 konteyner gösteriliyor."
    pub notices: Vec<String>,
    /// Shown instead of the list: Docker missing, no containers, or the
    /// agent's own reason (Windows/macOS devices).
    pub empty_text: Option<String>,
    /// Why the list could not be read (shown as an error).
    pub error: Option<String>,
    /// Nothing read yet.
    pub loading: bool,
    pub refresh_secs: u64,
}

pub fn row_for(daemon: &str, item: &ContainerItem) -> ContainerRow {
    let name = item.name.trim().trim_start_matches('/');
    let name = if name.is_empty() {
        item.id.chars().take(12).collect()
    } else {
        name.to_owned()
    };
    let (state_text, state_class) = state_badge(&item.state);
    let health = health_badge(item.health.as_deref());
    let mut detail = Vec::new();
    if !item.status.trim().is_empty() {
        detail.push(item.status.trim().to_owned());
    }
    let ports = ports_text(&item.ports);
    if !ports.is_empty() {
        detail.push(ports);
    }
    if let Some(n) = item.restart_count.filter(|n| n.is_finite() && *n > 0.0) {
        detail.push(format!("Yeniden başlatma: {}", n as u64));
    }
    ContainerRow {
        daemon: daemon.to_owned(),
        id: item.id.clone(),
        name,
        image: item.image.clone(),
        state: item.state.clone(),
        state_text,
        state_class: state_class.into(),
        health_text: health.as_ref().map(|h| h.0.clone()),
        health_class: health.map(|h| h.1.into()),
        detail: detail.join(" · "),
        actions: actions_for(&item.state)
            .into_iter()
            .map(|a| a.code().into())
            .collect(),
    }
}

/// Unhealthy or restarting first, then running, then the rest.
fn rank(row: &ContainerRow) -> u8 {
    if row.state == "restarting" || row.health_class.as_deref() == Some("danger") {
        0
    } else if row.state == "running" {
        1
    } else {
        2
    }
}

pub fn sort_rows(rows: &mut [ContainerRow]) {
    rows.sort_by(|a, b| {
        rank(a)
            .cmp(&rank(b))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
    });
}

pub const OTHERS: &str = "Diğer konteynerler";

/// Compose projects (by name) and then the rest, per daemon in the agent's
/// order; the daemon's label goes in front when more than one has containers.
pub fn group_rows(list: &ContainerList) -> Vec<ContainerGroup> {
    let busy = list
        .daemons
        .iter()
        .filter(|d| !d.containers.is_empty())
        .count();
    let mut groups = Vec::new();
    for daemon in list.daemons.iter().filter(|d| !d.containers.is_empty()) {
        let label = if daemon.label.trim().is_empty() {
            daemon.daemon.clone()
        } else {
            daemon.label.trim().to_owned()
        };
        let mut projects: Vec<(String, Vec<ContainerRow>)> = Vec::new();
        let mut others = Vec::new();
        for item in &daemon.containers {
            let row = row_for(&daemon.daemon, item);
            match item
                .compose_project
                .as_deref()
                .map(str::trim)
                .filter(|p| !p.is_empty())
            {
                Some(project) => match projects.iter_mut().find(|(p, _)| p == project) {
                    Some((_, rows)) => rows.push(row),
                    None => projects.push((project.to_owned(), vec![row])),
                },
                None => others.push(row),
            }
        }
        projects.sort_by_key(|a| a.0.to_lowercase());
        let title = |name: &str| {
            if busy > 1 {
                format!("{label} · {name}")
            } else {
                name.to_owned()
            }
        };
        for (project, mut rows) in projects {
            sort_rows(&mut rows);
            groups.push(ContainerGroup {
                title: title(&project),
                compose: true,
                rows,
            });
        }
        if !others.is_empty() {
            sort_rows(&mut others);
            groups.push(ContainerGroup {
                title: title(OTHERS),
                compose: false,
                rows: others,
            });
        }
    }
    groups
}

/// The gateway's summary, or one counted from the rows (an older gateway).
pub fn summary_of(list: &ContainerList) -> Summary {
    if let Some(s) = &list.summary {
        return s.clone();
    }
    let mut s = Summary::default();
    for c in list.daemons.iter().flat_map(|d| &d.containers) {
        s.total += 1;
        match c.state.as_str() {
            "running" => s.running += 1,
            "restarting" => s.restarting += 1,
            "exited" | "dead" | "created" => s.stopped += 1,
            _ => {}
        }
        if c.health.as_deref() == Some("unhealthy") {
            s.unhealthy += 1;
        }
    }
    s
}

/// ("3 çalışıyor · 1 durdu", Some("1 sağlıksız · 2 yeniden başlıyor")).
pub fn summary_texts(s: &Summary) -> (String, Option<String>) {
    let main = format!("{} çalışıyor · {} durdu", s.running, s.stopped);
    let mut warn = Vec::new();
    if s.unhealthy > 0 {
        warn.push(format!("{} sağlıksız", s.unhealthy));
    }
    if s.restarting > 0 {
        warn.push(format!("{} yeniden başlıyor", s.restarting));
    }
    (main, (!warn.is_empty()).then(|| warn.join(" · ")))
}

pub const NO_DOCKER: &str = "Bu cihazda Docker kurulu değil.";
pub const NO_CONTAINERS: &str = "Bu cihazda konteyner yok.";
pub const TRUNCATED: &str = "İlk 500 konteyner gösteriliyor.";

/// Daemon errors ("<label>: <error>") and the truncation note.
pub fn notices(list: &ContainerList) -> Vec<String> {
    let mut out: Vec<String> = list
        .daemons
        .iter()
        .filter(|d| !d.error.trim().is_empty())
        .map(|d| {
            let label = if d.label.trim().is_empty() {
                &d.daemon
            } else {
                d.label.trim()
            };
            format!("{label}: {}", d.error.trim())
        })
        .collect();
    if list.daemons.iter().any(|d| d.truncated) {
        out.push(TRUNCATED.into());
    }
    out
}

// ---- errors in words ----

/// The first non-empty text among `keys`, at most 300 characters.
pub(crate) fn text_of(body: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .filter_map(|k| body.get(*k).and_then(Value::as_str))
        .map(str::trim)
        .find(|t| !t.is_empty())
        .map(|t| {
            let mut short: String = t.chars().take(300).collect();
            if t.chars().count() > 300 {
                short.push('…');
            }
            short
        })
}

fn code(body: &Value) -> String {
    body.get("error")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned()
}

pub const OFFLINE: &str = "Cihaz çevrimdışı.";
pub const NOT_ADMIN: &str = "Bu işlem için yönetici yetkisi gerekir.";
pub const BAD_REQUEST: &str = "Geçersiz istek.";

/// Why a call failed; a 422 carries the agent's own Turkish sentence.
pub fn call_error(status: u16, body: &Value) -> String {
    let code = code(body);
    match (status, code.as_str()) {
        (409, _) | (_, "device_offline") => OFFLINE.into(),
        (403, "center_scope") | (404, "") | (404, "not_found") => {
            "Bu sunucu Konteynerler ekranını henüz desteklemiyor.".into()
        }
        (403, _) => NOT_ADMIN.into(),
        (404, "device_not_found") => "Cihaz bulunamadı (kaldırılmış olabilir).".into(),
        (400, _) => BAD_REQUEST.into(),
        (422, _) => text_of(body, &["error", "message"])
            .unwrap_or_else(|| "Cihaz bu isteği yerine getiremedi.".into()),
        _ => ApiError::Http { status, code }.message(),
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

/// "system" or "u<uid>"; anything else never reaches the URL.
pub fn valid_daemon(daemon: &str) -> bool {
    daemon == "system"
        || daemon.strip_prefix('u').is_some_and(|uid| {
            !uid.is_empty() && uid.len() <= 10 && uid.chars().all(|c| c.is_ascii_digit())
        })
}

/// Docker ids (or names) only: letters, digits, "_.-", at most 128.
pub fn valid_container(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// 1..2000, 300 when not given.
pub fn clamp_tail(tail: Option<u32>) -> u32 {
    tail.unwrap_or(DEFAULT_TAIL).clamp(1, 2000)
}

pub fn list_path(target: &Target) -> String {
    target.path("/containers")
}

pub fn action_path(target: &Target) -> String {
    target.path("/containers/action")
}

pub fn logs_path(target: &Target, daemon: &str, container: &str, tail: u32) -> String {
    target.path(&format!(
        "/containers/logs?daemon={daemon}&container={container}&tail={}",
        clamp_tail(Some(tail))
    ))
}

pub fn action_body(daemon: &str, container: &str, action: Action, name: &str) -> Value {
    let name: String = name.chars().take(256).collect();
    json!({ "daemon": daemon, "container": container, "action": action.code(), "name": name })
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Confirm {
    /// "Durdur: web?"
    pub title: String,
    /// "Bu konteyner durdurulacak. Bu işlem kayda geçer."
    pub text: String,
    /// "Durdur".
    pub button: String,
    /// "Durduruluyor…".
    pub busy: String,
    /// The button is red (stop).
    pub danger: bool,
}

pub fn confirm_for(action: Action, name: &str) -> Confirm {
    Confirm {
        title: format!("{}: {name}?", action.label()),
        text: format!("Bu konteyner {}. Bu işlem kayda geçer.", action.future()),
        button: action.label().into(),
        busy: action.busy().into(),
        danger: action == Action::Stop,
    }
}

/// "web: Çalışıyor" from the action's answer.
pub fn action_done(name: &str, body: &Value) -> String {
    let data = body.get("data").unwrap_or(body);
    let state = data.get("state").and_then(Value::as_str).unwrap_or("");
    if state.is_empty() {
        format!("{name}: tamam")
    } else {
        format!("{name}: {}", state_badge(state).0)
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

// ---- logs ----

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LogReply {
    pub name: String,
    pub text: String,
    pub truncated: bool,
}

/// The lines containing `query` (case-insensitive); all of them when empty.
pub fn filter_log(text: &str, query: &str) -> (String, usize, usize) {
    let lines: Vec<&str> = text.lines().collect();
    let total = lines.len();
    let query = query.trim().to_lowercase();
    if query.is_empty() {
        return (lines.join("\n"), total, total);
    }
    let shown: Vec<&str> = lines
        .into_iter()
        .filter(|l| l.to_lowercase().contains(&query))
        .collect();
    let n = shown.len();
    (shown.join("\n"), n, total)
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogView {
    /// "Loglar — web".
    pub title: String,
    /// The lines shown (after the filter), oldest first.
    pub text: String,
    /// "300 satır", "12 / 300 satır".
    pub count_text: String,
    /// "Daha eski satırlar kırpıldı."
    pub truncated_text: Option<String>,
    /// The filter matched nothing (the log itself is not empty).
    pub no_match: bool,
    pub empty: bool,
    pub error: Option<String>,
    pub tail: u32,
}

pub fn log_view(name: &str, reply: &LogReply, query: &str, tail: u32) -> LogView {
    let (text, shown, total) = filter_log(&reply.text, query);
    let count_text = if query.trim().is_empty() {
        format!("{total} satır")
    } else {
        format!("{shown} / {total} satır")
    };
    LogView {
        title: format!("Loglar — {name}"),
        text,
        count_text,
        truncated_text: reply
            .truncated
            .then(|| "Daha eski satırlar kırpıldı.".into()),
        no_match: shown == 0 && total > 0,
        empty: total == 0,
        error: None,
        tail,
    }
}

// ---- the last answers ----

#[derive(Clone, Debug, Default)]
struct Cached {
    device_id: String,
    /// The SSH share is read-only (None: not known yet).
    readonly: Option<bool>,
    list: Option<ContainerList>,
    /// A 422: the agent's reason, shown as the empty state.
    unavailable: Option<String>,
    error: Option<String>,
}

static CACHE: Mutex<Option<Cached>> = Mutex::new(None);

#[derive(Clone, Debug, Default)]
struct CachedLog {
    key: (String, String, String),
    name: String,
    tail: u32,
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

fn build_view(cached: Option<&Cached>, target: &Target, device: &str) -> ContainerView {
    let id = target.id.as_str();
    let mut view = ContainerView {
        device_id: id.to_owned(),
        device_name: device.to_owned(),
        ssh: target.is_ssh(),
        title: format!("Konteynerler — {device}"),
        refresh_secs: REFRESH_SECS,
        ..ContainerView::default()
    };
    let cached = cached.filter(|c| c.device_id == id);
    if target.is_ssh() && cached.and_then(|c| c.readonly) == Some(true) {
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
            view.notices = notices(list);
            if !list.docker_installed {
                view.empty_text = Some(NO_DOCKER.into());
                return view;
            }
            let (main, warn) = summary_texts(&summary_of(list));
            view.summary_text = Some(main);
            view.warn_text = warn;
            view.groups = group_rows(list);
            if view.readonly_text.is_some() {
                for row in view.groups.iter_mut().flat_map(|g| g.rows.iter_mut()) {
                    row.actions.clear();
                }
            }
            if view.groups.is_empty() {
                view.empty_text = Some(NO_CONTAINERS.into());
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
                cached.error = Some("Konteynerler okunamadı: sunucunun yanıtı anlaşılamadı.".into())
            }
        },
        Ok((422, body)) => cached.unavailable = Some(error_for(target, 422, &body)),
        Ok((status, body)) => cached.error = Some(error_for(target, status, &body)),
        Err(e) => cached.error = Some(e.message()),
    }
    cached
}

// ---- commands ----

/// Reads the containers of a device or (`kind` "ssh") a shared SSH server
/// named `name` (`auto`: the 10 s refresh, skipped while the window is hidden).
#[tauri::command]
pub async fn containers_load(
    app: tauri::AppHandle,
    id: String,
    auto: bool,
    kind: Option<String>,
    name: Option<String>,
) -> Result<ContainerView, String> {
    let target = Target::parse(kind.as_deref(), &id).ok_or_else(|| not_found(kind.as_deref()))?;
    let device = target.name(&app, name.as_deref());
    let cached = CACHE.lock().unwrap().clone();
    let same = cached.as_ref().filter(|c| c.device_id == id);
    if auto && same.is_some() && !crate::window_visible(&app) {
        return Ok(build_view(cached.as_ref(), &target, &device));
    }
    let readonly = same.and_then(|c| c.readonly);
    let (api, token) = crate::session(&app)?;
    let fresh = read(&api, &token, &target, readonly).await;
    let view = build_view(Some(&fresh), &target, &device);
    *CACHE.lock().unwrap() = Some(fresh);
    Ok(view)
}

/// The screen closed: forget the list and the log.
#[tauri::command]
pub fn containers_close() {
    *CACHE.lock().unwrap() = None;
    *LOG.lock().unwrap() = None;
}

/// The dialog's texts for an action ("start", "stop", "restart").
#[tauri::command]
pub fn container_confirm(action: String, name: String) -> Result<Confirm, String> {
    let action = Action::parse(&action).ok_or_else(|| BAD_REQUEST.to_owned())?;
    Ok(confirm_for(action, &name))
}

/// Starts, stops or restarts one container. Ok with "<name>: <state>";
/// Err with the reason in words.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn container_action(
    app: tauri::AppHandle,
    id: String,
    daemon: String,
    container: String,
    action: String,
    name: String,
    kind: Option<String>,
) -> Result<String, String> {
    let action = Action::parse(&action).ok_or_else(|| BAD_REQUEST.to_owned())?;
    let target = Target::parse(kind.as_deref(), &id).ok_or_else(|| BAD_REQUEST.to_owned())?;
    if !valid_daemon(&daemon) || !valid_container(&container) {
        return Err(BAD_REQUEST.into());
    }
    let (api, token) = crate::session(&app)?;
    let path = action_path(&target);
    let body = action_body(&daemon, &container, action, &name);
    match api
        .raw(&token, reqwest::Method::POST, &path, Some(body))
        .await
    {
        Ok((200, body)) if action_ok(&body) => Ok(action_done(&name, &body)),
        Ok((200, body)) => Err(text_of(&body, &["error", "message"])
            .unwrap_or_else(|| "Cihaz bu isteği yerine getiremedi.".into())),
        Ok((status, body)) => Err(error_for(&target, status, &body)),
        Err(e) => Err(e.message()),
    }
}

/// Reads one container's last `tail` lines (`fresh`: read again; otherwise
/// the last answer is filtered with `query` without a new read).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn container_logs(
    app: tauri::AppHandle,
    id: String,
    daemon: String,
    container: String,
    name: String,
    tail: u32,
    query: String,
    fresh: bool,
    kind: Option<String>,
) -> Result<LogView, String> {
    let target = Target::parse(kind.as_deref(), &id).ok_or_else(|| BAD_REQUEST.to_owned())?;
    if !valid_daemon(&daemon) || !valid_container(&container) {
        return Err(BAD_REQUEST.into());
    }
    let tail = clamp_tail(Some(tail));
    let key = (id.clone(), daemon.clone(), container.clone());
    if !fresh {
        let kept = LOG.lock().unwrap().clone();
        if let Some(kept) = kept.filter(|k| k.key == key && k.tail == tail) {
            return Ok(log_view(&kept.name, &kept.reply, &query, tail));
        }
    }
    let (api, token) = crate::session(&app)?;
    let path = logs_path(&target, &daemon, &container, tail);
    let failed = |error: String| LogView {
        title: format!("Loglar — {name}"),
        error: Some(error),
        tail,
        ..LogView::default()
    };
    match api.raw(&token, reqwest::Method::GET, &path, None).await {
        Ok((200, body)) => {
            let mut reply: LogReply = serde_json::from_value(body).unwrap_or_default();
            if reply.name.trim().is_empty() {
                reply.name = name.clone();
            }
            let view = log_view(&name, &reply, &query, tail);
            *LOG.lock().unwrap() = Some(CachedLog {
                key,
                name: name.clone(),
                tail,
                reply,
            });
            Ok(view)
        }
        Ok((status, body)) => Ok(failed(error_for(&target, status, &body))),
        Err(e) => Ok(failed(e.message())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> ContainerList {
        parse_list(&json!({
            "dockerInstalled": true,
            "daemons": [
                {"daemon": "system", "kind": "system", "label": "Sistem", "user": "root",
                 "socket": "/var/run/docker.sock", "truncated": false, "error": "",
                 "containers": [
                    {"id": "a1", "name": "web", "image": "nginx:1", "state": "running",
                     "status": "Up 2 hours", "created": 1, "ports": "0.0.0.0:80->80/tcp",
                     "composeProject": "site", "composeService": "web", "health": "healthy"},
                    {"id": "a2", "name": "db", "image": "postgres:16", "state": "running",
                     "status": "Up 2 hours (unhealthy)", "ports": "", "restartCount": 3,
                     "composeProject": "site", "health": "unhealthy"},
                    {"id": "a3", "name": "cache", "image": "redis", "state": "exited",
                     "status": "Exited (0) 1 day ago", "ports": "", "composeProject": "site", "health": null},
                    {"id": "b1", "name": "/Zeta", "image": "busybox", "state": "restarting",
                     "status": "Restarting (1)", "ports": [], "health": null},
                    {"id": "b2", "name": "alpha", "image": "alpine", "state": "running",
                     "status": "Up 1 minute", "ports": ["8080->80/tcp", "443/tcp"]},
                    "garbage"
                 ]},
                {"daemon": "u1000", "label": "Rootless (kullanıcı orhan)", "truncated": true,
                 "error": "", "containers": []},
                {"daemon": "u1001", "label": "Rootless (kullanıcı ayse)", "truncated": false,
                 "error": "permission denied", "containers": []}
            ],
            "summary": {"total": 5, "running": 3, "stopped": 1, "unhealthy": 1, "restarting": 1},
            "observedAt": "2026-12-11T10:00:00.000Z"
        }))
        .unwrap()
    }

    #[test]
    fn parses_tolerantly() {
        let l = sample();
        assert!(l.docker_installed);
        assert_eq!(l.daemons.len(), 3);
        assert_eq!(l.daemons[0].containers.len(), 5);
        assert_eq!(l.daemons[0].containers[1].restart_count, Some(3.0));
        // An old agent: no compose fields.
        let old = parse_list(&json!({"dockerInstalled": true, "daemons": [
            {"daemon": "system", "containers": [{"id": "x", "name": "n", "state": "running"}]}]}))
        .unwrap();
        assert_eq!(old.daemons[0].containers[0].compose_project, None);
        assert_eq!(old.summary, None);
        assert!(parse_list(&json!({"ok": false, "error": "x"})).is_none());
        let none = parse_list(&json!({"dockerInstalled": false, "daemons": []})).unwrap();
        assert!(!none.docker_installed);
    }

    #[test]
    fn groups_and_sorts() {
        let l = sample();
        let groups = group_rows(&l);
        let titles: Vec<_> = groups.iter().map(|g| g.title.as_str()).collect();
        assert_eq!(titles, ["site", OTHERS]);
        let names = |g: &ContainerGroup| g.rows.iter().map(|r| r.name.clone()).collect::<Vec<_>>();
        assert_eq!(names(&groups[0]), ["db", "web", "cache"]);
        assert_eq!(names(&groups[1]), ["Zeta", "alpha"]);
        assert!(groups[0].compose && !groups[1].compose);
        // Two daemons with containers: the label goes in front.
        let mut two = l.clone();
        two.daemons[1].containers = vec![ContainerItem {
            id: "c1".into(),
            name: "app".into(),
            state: "running".into(),
            ..ContainerItem::default()
        }];
        let titles: Vec<_> = group_rows(&two).into_iter().map(|g| g.title).collect();
        assert_eq!(
            titles,
            [
                "Sistem · site",
                "Sistem · Diğer konteynerler",
                "Rootless (kullanıcı orhan) · Diğer konteynerler"
            ]
        );
    }

    #[test]
    fn rows_in_words() {
        let l = sample();
        let c = &l.daemons[0].containers;
        let db = row_for("system", &c[1]);
        assert_eq!(
            (db.state_text.as_str(), db.state_class.as_str()),
            ("Çalışıyor", "ok")
        );
        assert_eq!(db.health_text.as_deref(), Some("Sağlıksız"));
        assert_eq!(db.health_class.as_deref(), Some("danger"));
        assert_eq!(db.detail, "Up 2 hours (unhealthy) · Yeniden başlatma: 3");
        assert_eq!(db.actions, ["stop", "restart"]);
        let web = row_for("system", &c[0]);
        assert_eq!(web.detail, "Up 2 hours · 0.0.0.0:80->80/tcp");
        assert_eq!(web.health_text.as_deref(), Some("Sağlıklı"));
        let cache = row_for("system", &c[2]);
        assert_eq!(cache.state_text, "Durdu");
        assert_eq!(cache.health_text, None);
        assert_eq!(cache.actions, ["start"]);
        let zeta = row_for("system", &c[3]);
        assert_eq!(zeta.name, "Zeta");
        assert_eq!(
            (zeta.state_text.as_str(), zeta.state_class.as_str()),
            ("Yeniden başlıyor", "warn")
        );
        assert_eq!(
            row_for("system", &c[4]).detail,
            "Up 1 minute · 8080->80/tcp, 443/tcp"
        );
        assert_eq!(state_badge("dead"), ("Durdu".into(), "danger"));
        assert_eq!(state_badge("paused").0, "Duraklatıldı");
        assert_eq!(state_badge("created").0, "Oluşturuldu");
        assert_eq!(health_badge(Some("starting")).unwrap().0, "Başlıyor");
        assert_eq!(actions_for("paused"), [Action::Stop, Action::Restart]);
        assert_eq!(actions_for("dead"), [Action::Start]);
        assert!(actions_for("removing").is_empty());
        assert_eq!(
            ports_text(&json!([{"PrivatePort": 80, "PublicPort": 8080, "Type": "tcp"}])),
            "8080->80/tcp"
        );
        // A row with no name shows the short id.
        let anon = ContainerItem {
            id: "0123456789abcdef".into(),
            ..ContainerItem::default()
        };
        assert_eq!(row_for("system", &anon).name, "0123456789ab");
    }

    #[test]
    fn summary_and_notices() {
        let l = sample();
        let (main, warn) = summary_texts(&summary_of(&l));
        assert_eq!(main, "3 çalışıyor · 1 durdu");
        assert_eq!(warn.as_deref(), Some("1 sağlıksız · 1 yeniden başlıyor"));
        let (_, warn) = summary_texts(&Summary {
            running: 2,
            ..Summary::default()
        });
        assert_eq!(warn, None);
        // Counted from the rows when the gateway sends no summary.
        let mut old = l.clone();
        old.summary = None;
        let s = summary_of(&old);
        assert_eq!(
            (s.total, s.running, s.stopped, s.unhealthy, s.restarting),
            (5, 3, 1, 1, 1)
        );
        assert_eq!(
            notices(&l),
            [
                "Rootless (kullanıcı ayse): permission denied".to_owned(),
                TRUNCATED.to_owned()
            ]
        );
    }

    #[test]
    fn view_states() {
        let id = "99413e59-492a-4b60-b53a-9c36d5433112";
        let dev = Target::parse(None, id).unwrap();
        let v = build_view(None, &dev, "Web");
        assert!(v.loading);
        assert_eq!(v.title, "Konteynerler — Web");
        assert_eq!(v.refresh_secs, 10);
        let ok = Cached {
            device_id: id.into(),
            list: Some(sample()),
            ..Cached::default()
        };
        let v = build_view(Some(&ok), &dev, "Web");
        assert_eq!(v.groups.len(), 2);
        assert_eq!(v.summary_text.as_deref(), Some("3 çalışıyor · 1 durdu"));
        assert!(v.observed_text.unwrap().starts_with("Son okuma: "));
        assert_eq!(v.empty_text, None);
        let missing = Cached {
            device_id: id.into(),
            list: parse_list(&json!({"dockerInstalled": false, "daemons": []})),
            ..Cached::default()
        };
        let v = build_view(Some(&missing), &dev, "Web");
        assert_eq!(v.empty_text.as_deref(), Some(NO_DOCKER));
        assert!(v.summary_text.is_none());
        let empty = Cached {
            device_id: id.into(),
            list: parse_list(
                &json!({"dockerInstalled": true, "daemons": [{"daemon": "system", "containers": []}]}),
            ),
            ..Cached::default()
        };
        assert_eq!(
            build_view(Some(&empty), &dev, "Web").empty_text.as_deref(),
            Some(NO_CONTAINERS)
        );
        // Windows/macOS: the agent's reason is the empty state, not an error.
        let windows = Cached {
            device_id: id.into(),
            unavailable: Some("Konteynerler yalnızca Linux'ta desteklenir.".into()),
            ..Cached::default()
        };
        let v = build_view(Some(&windows), &dev, "Web");
        assert!(v.error.is_none() && !v.loading);
        assert!(v.empty_text.unwrap().contains("Linux"));
        let failed = Cached {
            device_id: id.into(),
            error: Some(OFFLINE.into()),
            ..Cached::default()
        };
        assert_eq!(
            build_view(Some(&failed), &dev, "Web").error.as_deref(),
            Some(OFFLINE)
        );
        // Another device's answer is not shown.
        assert!(
            build_view(
                Some(&failed),
                &Target::parse(Some("device"), "73314900-c094-45d9-a488-d169fcca5ae6").unwrap(),
                "X"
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
        assert_eq!(
            call_error(400, &json!({"error": "invalid_request"})),
            BAD_REQUEST
        );
        assert_eq!(
            call_error(
                422,
                &json!({"ok": false, "error": "Bu cihazda Docker kurulu değil."})
            ),
            "Bu cihazda Docker kurulu değil."
        );
        assert!(call_error(403, &json!({"error": "center_scope"})).contains("desteklemiyor"));
        assert!(call_error(500, &Value::Null).contains("500"));
    }

    #[test]
    fn requests_and_confirms() {
        assert_eq!(
            action_body("u1000", "abc", Action::Restart, "web"),
            json!({"daemon": "u1000", "container": "abc", "action": "restart", "name": "web"})
        );
        let id = "99413e59-492a-4b60-b53a-9c36d5433112";
        assert_eq!(
            logs_path(&Target::parse(None, id).unwrap(), "system", "abc", 5000),
            format!("/api/devices/{id}/containers/logs?daemon=system&container=abc&tail=2000")
        );
        assert_eq!(clamp_tail(None), 300);
        assert_eq!(clamp_tail(Some(0)), 1);
        assert!(valid_daemon("system") && valid_daemon("u1000"));
        assert!(!valid_daemon("u") && !valid_daemon("ux") && !valid_daemon("../x"));
        assert!(valid_container("a1b2c3") && valid_container("my_app-1.web"));
        assert!(!valid_container("") && !valid_container("a&b=c") && !valid_container("a/b"));
        let c = confirm_for(Action::Stop, "web");
        assert_eq!(c.title, "Durdur: web?");
        assert_eq!(c.text, "Bu konteyner durdurulacak. Bu işlem kayda geçer.");
        assert_eq!(c.button, "Durdur");
        assert!(c.danger);
        let c = confirm_for(Action::Restart, "db");
        assert_eq!(c.title, "Yeniden başlat: db?");
        assert_eq!(
            c.text,
            "Bu konteyner yeniden başlatılacak. Bu işlem kayda geçer."
        );
        assert_eq!(
            confirm_for(Action::Start, "x").text,
            "Bu konteyner başlatılacak. Bu işlem kayda geçer."
        );
        assert_eq!(Action::parse("kill"), None);
        let done = json!({"ok": true, "data": {"ok": true, "state": "running", "name": "web"}});
        assert!(action_ok(&done));
        assert_eq!(action_done("web", &done), "web: Çalışıyor");
        assert!(!action_ok(&json!({"ok": true, "data": {"ok": false}})));
        assert_eq!(action_done("web", &json!({"ok": true})), "web: tamam");
    }

    #[test]
    fn logs_filter() {
        let reply = LogReply {
            name: "web".into(),
            text: "2026-12-11T10:00:00Z GET /\n2026-12-11T10:00:01Z [stderr] ERROR boom\n2026-12-11T10:00:02Z get /x".into(),
            truncated: true,
        };
        let v = log_view("web", &reply, "", 300);
        assert_eq!(v.title, "Loglar — web");
        assert_eq!(v.count_text, "3 satır");
        assert_eq!(
            v.truncated_text.as_deref(),
            Some("Daha eski satırlar kırpıldı.")
        );
        let v = log_view("web", &reply, " get ", 300);
        assert_eq!(v.count_text, "2 / 3 satır");
        assert!(v.text.ends_with("get /x") && !v.text.contains("boom"));
        let v = log_view("web", &reply, "nothing", 300);
        assert!(v.no_match && v.text.is_empty());
        let v = log_view("web", &LogReply::default(), "", 300);
        assert!(v.empty && !v.no_match && v.truncated_text.is_none());
    }

    const SSH: &str = "ssh-0123456789abcdef01234567";

    #[test]
    fn targets_and_paths() {
        let id = "99413e59-492a-4b60-b53a-9c36d5433112";
        let dev = Target::parse(None, id).unwrap();
        assert_eq!(dev, Target::parse(Some("device"), id).unwrap());
        assert_eq!(Target::parse(Some(""), id).unwrap().kind, Kind::Device);
        assert!(!dev.is_ssh());
        assert_eq!(list_path(&dev), format!("/api/devices/{id}/containers"));
        assert_eq!(
            action_path(&dev),
            format!("/api/devices/{id}/containers/action")
        );
        let ssh = Target::parse(Some("ssh"), SSH).unwrap();
        assert!(ssh.is_ssh());
        assert_eq!(
            list_path(&ssh),
            format!("/api/ssh-targets/{SSH}/containers")
        );
        assert_eq!(
            action_path(&ssh),
            format!("/api/ssh-targets/{SSH}/containers/action")
        );
        assert_eq!(
            logs_path(&ssh, "u1000", "abc", 100),
            format!("/api/ssh-targets/{SSH}/containers/logs?daemon=u1000&container=abc&tail=100")
        );
        // An id of the other kind, a bad id or kind never reaches a URL.
        assert!(Target::parse(Some("ssh"), id).is_none());
        assert!(Target::parse(None, SSH).is_none());
        assert!(Target::parse(Some("ssh"), "ssh-0123456789ABCDEF01234567").is_none());
        assert!(Target::parse(Some("ssh"), "ssh-../../api/x").is_none());
        assert!(Target::parse(Some("agent"), id).is_none());
        assert_eq!(not_found(Some("ssh")), SSH_NOT_FOUND);
        assert_eq!(not_found(None), "Cihaz bulunamadı.");
    }

    #[test]
    fn ssh_errors_in_words() {
        let ssh = Target::parse(Some("ssh"), SSH).unwrap();
        let dev = Target::parse(None, "99413e59-492a-4b60-b53a-9c36d5433112").unwrap();
        assert_eq!(
            error_for(&ssh, 404, &json!({"error": "not_found"})),
            SSH_NOT_FOUND
        );
        assert_eq!(error_for(&ssh, 404, &Value::Null), SSH_NOT_FOUND);
        assert_eq!(
            error_for(&ssh, 409, &json!({"error": "connector_offline"})),
            CONNECTOR_OFFLINE
        );
        assert_eq!(
            error_for(
                &ssh,
                409,
                &json!({"ok": false, "code": "connector_offline", "error": "x"})
            ),
            CONNECTOR_OFFLINE
        );
        let refused = json!({"ok": false, "code": "readonly_preset",
            "error": "Bu sunucu salt okunur paylaşılıyor."});
        assert_eq!(
            error_for(&ssh, 422, &refused),
            "Bu sunucu salt okunur paylaşılıyor."
        );
        assert_eq!(
            error_for(&ssh, 422, &json!({"error": "readonly_preset"})),
            READONLY
        );
        // Other answers keep the device wording; a device never gets the SSH ones.
        assert_eq!(
            error_for(&ssh, 403, &json!({"error": "forbidden"})),
            NOT_ADMIN
        );
        assert_eq!(error_for(&ssh, 400, &json!({})), BAD_REQUEST);
        assert_eq!(error_for(&dev, 409, &json!({})), OFFLINE);
        assert_eq!(
            error_for(&dev, 404, &json!({"error": "device_not_found"})),
            "Cihaz bulunamadı (kaldırılmış olabilir)."
        );
    }

    #[test]
    fn readonly_share() {
        let list = json!({"items": [
            {"target_id": SSH, "name": "db", "preset": "readonly"},
            {"target_id": "ssh-ffffffffffffffffffffffff", "name": "web", "preset": "approval"}]});
        assert_eq!(readonly_in(&list, SSH), Some(true));
        assert_eq!(
            readonly_in(&list, "ssh-ffffffffffffffffffffffff"),
            Some(false)
        );
        assert_eq!(readonly_in(&list, "ssh-000000000000000000000000"), None);
        let ssh = Target::parse(Some("ssh"), SSH).unwrap();
        let cached = Cached {
            device_id: SSH.into(),
            readonly: Some(true),
            list: Some(sample()),
            ..Cached::default()
        };
        let v = build_view(Some(&cached), &ssh, "db");
        assert!(v.ssh);
        assert_eq!(v.title, "Konteynerler — db");
        assert_eq!(v.readonly_text.as_deref(), Some(READONLY));
        assert!(!v.groups.is_empty());
        assert!(v
            .groups
            .iter()
            .flat_map(|g| &g.rows)
            .all(|r| r.actions.is_empty()));
        // Shared with approval: the actions stay.
        let open = Cached {
            readonly: Some(false),
            ..cached.clone()
        };
        let v = build_view(Some(&open), &ssh, "db");
        assert!(v.readonly_text.is_none());
        assert!(v
            .groups
            .iter()
            .flat_map(|g| &g.rows)
            .any(|r| !r.actions.is_empty()));
        // A device is never read-only and not "ssh".
        let id = "99413e59-492a-4b60-b53a-9c36d5433112";
        let dev = Cached {
            device_id: id.into(),
            list: Some(sample()),
            ..Cached::default()
        };
        let v = build_view(Some(&dev), &Target::parse(None, id).unwrap(), "Web");
        assert!(!v.ssh && v.readonly_text.is_none());
    }
}
