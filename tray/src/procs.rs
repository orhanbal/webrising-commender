//! Süreçler: one device's processes, and ending one (docs/SECURITY.md
//! "Süreçler screen (apps)").
//!
//! GET /api/devices/{id}/processes lists them (CPU is a percent of the whole
//! machine over ~250 ms, memory in bytes, the start time in Unix seconds);
//! POST …/processes/kill {pid, startTime, name} ends one and its children,
//! and the agent refuses it when that PID was reused since the list. The
//! window gets ready rows: sorted, filtered and with their texts in Turkish.
//! A value the device did not give is shown as "—", never as 0.
use crate::api::{Api, ApiError};
use crate::fleet::ago_text;
use chrono::{Local, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Mutex;

/// The window refreshes this often while the screen is on view.
pub const REFRESH_SECS: u64 = 5;

// ---- gateway shapes ----

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProcessItem {
    pub pid: Option<u64>,
    pub name: Option<String>,
    pub exe: Option<String>,
    /// Percent of the whole machine (0–100).
    pub cpu: Option<f64>,
    /// Bytes.
    pub memory: Option<f64>,
    pub user: Option<String>,
    /// Unix seconds.
    pub start_time: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProcessList {
    #[serde(deserialize_with = "items_or_empty")]
    pub items: Vec<ProcessItem>,
    pub cpu_sample_ms: Option<f64>,
    pub observed_at: Option<String>,
}

/// The list, skipping entries that are not objects (a newer or broken agent).
fn items_or_empty<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<ProcessItem>, D::Error> {
    let raw = Option::<Vec<Value>>::deserialize(d)?.unwrap_or_default();
    Ok(raw
        .into_iter()
        .filter_map(|v| serde_json::from_value(v).ok())
        .collect())
}

/// The reply, tolerant of missing fields; None when it is not a list at all.
pub fn parse_list(body: &Value) -> Option<ProcessList> {
    if !body.get("items").is_some_and(Value::is_array) {
        return None;
    }
    serde_json::from_value(body.clone()).ok()
}

/// The kill request's body.
pub fn kill_body(pid: u64, start_time: i64, name: &str) -> Value {
    let name: String = name.chars().take(256).collect();
    json!({ "pid": pid, "startTime": start_time, "name": name })
}

// ---- what the window gets ----

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessRow {
    pub pid: Option<u64>,
    pub name: String,
    pub exe: Option<String>,
    pub user: Option<String>,
    /// Unix seconds (sent back with "Sonlandır").
    pub start_time: Option<i64>,
    pub cpu: Option<f64>,
    pub memory: Option<f64>,
    /// "%3,2", "—".
    pub cpu_text: String,
    /// "512 KB", "1,2 GB", "—".
    pub memory_text: String,
    /// "3 sa önce", "—".
    pub started_text: String,
    /// "20.11.2026 09:14" (local), for the tooltip; None when unknown.
    pub started_at: Option<String>,
    /// PID and start time known (the server needs both).
    pub can_kill: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessView {
    pub device_id: String,
    pub device_name: String,
    /// "<device> · Süreçler".
    pub title: String,
    pub rows: Vec<ProcessRow>,
    /// All processes of the last answer (None: nothing read yet or an error).
    pub total: Option<usize>,
    /// "128 süreç", "12 / 128 süreç"; None while nothing is known.
    pub count_text: Option<String>,
    /// "Son ölçüm: 14:02:10".
    pub observed_text: Option<String>,
    /// Why the list could not be read (shown instead of the list).
    pub error: Option<String>,
    /// Nothing read yet.
    pub loading: bool,
    /// The search matched nothing (the list itself is not empty).
    pub no_match: bool,
    /// The window reads again this often while the screen is on view.
    pub refresh_secs: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sort {
    Cpu,
    Memory,
    Name,
}

impl Sort {
    pub fn parse(text: &str) -> Sort {
        match text {
            "memory" => Sort::Memory,
            "name" => Sort::Name,
            _ => Sort::Cpu,
        }
    }
}

/// A number the Turkish way with one decimal: "3,2", "12".
fn one_decimal(value: f64) -> String {
    let text = format!("{value:.1}");
    let text = text.strip_suffix(".0").unwrap_or(&text);
    text.replace('.', ",")
}

/// "%3,2"; "—" when unknown.
pub fn cpu_text(cpu: Option<f64>) -> String {
    match cpu.filter(|c| c.is_finite() && *c >= 0.0) {
        Some(c) => format!("%{}", one_decimal(c.min(100.0))),
        None => "—".into(),
    }
}

/// "512 KB", "1,2 GB"; "—" when unknown.
pub fn bytes_text(bytes: Option<f64>) -> String {
    let Some(mut n) = bytes.filter(|b| b.is_finite() && *b >= 0.0) else {
        return "—".into();
    };
    let units = ["B", "KB", "MB", "GB", "TB"];
    let mut i = 0;
    while n >= 1024.0 && i < units.len() - 1 {
        n /= 1024.0;
        i += 1;
    }
    let shown = if i == 0 || n >= 10.0 {
        format!("{}", n.round())
    } else {
        one_decimal(n)
    };
    format!("{shown} {}", units[i])
}

/// "3 sa önce"; "—" when unknown.
pub fn started_text(start_time: Option<i64>, now: f64) -> String {
    match start_time.filter(|t| *t > 0) {
        Some(t) => ago_text((now - t as f64).max(0.0)),
        None => "—".into(),
    }
}

/// "20.11.2026 09:14" in this computer's time.
fn local_time(start_time: i64) -> Option<String> {
    Local
        .timestamp_opt(start_time, 0)
        .single()
        .map(|t| t.format("%d.%m.%Y %H:%M").to_string())
}

pub fn row_for(item: &ProcessItem, now: f64) -> ProcessRow {
    let start_time = item
        .start_time
        .filter(|t| t.is_finite() && *t > 0.0)
        .map(|t| t as i64);
    let name = item
        .name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| "(adsız)".into());
    ProcessRow {
        pid: item.pid,
        name,
        exe: item.exe.clone().filter(|e| !e.is_empty()),
        user: item.user.clone().filter(|u| !u.is_empty()),
        start_time,
        cpu: item.cpu.filter(|c| c.is_finite()),
        memory: item.memory.filter(|m| m.is_finite()),
        cpu_text: cpu_text(item.cpu),
        memory_text: bytes_text(item.memory),
        started_text: started_text(start_time, now),
        started_at: start_time.and_then(local_time),
        can_kill: item.pid.is_some_and(|p| p >= 2) && start_time.is_some(),
    }
}

/// CPU or memory high to low (unknown last), or by name; then by name and PID.
pub fn sort_rows(rows: &mut [ProcessRow], sort: Sort) {
    let by_name = |a: &ProcessRow, b: &ProcessRow| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then(a.pid.cmp(&b.pid))
    };
    let high_first = |a: Option<f64>, b: Option<f64>| match (a, b) {
        (Some(a), Some(b)) => b.total_cmp(&a),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    };
    match sort {
        Sort::Cpu => rows.sort_by(|a, b| high_first(a.cpu, b.cpu).then_with(|| by_name(a, b))),
        Sort::Memory => {
            rows.sort_by(|a, b| high_first(a.memory, b.memory).then_with(|| by_name(a, b)))
        }
        Sort::Name => rows.sort_by(by_name),
    }
}

/// Name, user or PID contains the query (case-insensitive); an empty query matches all.
pub fn matches(row: &ProcessRow, query: &str) -> bool {
    let query = query.trim().to_lowercase();
    if query.is_empty() {
        return true;
    }
    row.name.to_lowercase().contains(&query)
        || row
            .user
            .as_deref()
            .is_some_and(|u| u.to_lowercase().contains(&query))
        || row.pid.is_some_and(|p| p.to_string().contains(&query))
}

/// The rows to show and the count line.
pub fn view_rows(
    list: &ProcessList,
    sort: Sort,
    query: &str,
    now: f64,
) -> (Vec<ProcessRow>, String, bool) {
    let mut rows: Vec<ProcessRow> = list
        .items
        .iter()
        .map(|i| row_for(i, now))
        .filter(|r| matches(r, query))
        .collect();
    sort_rows(&mut rows, sort);
    let total = list.items.len();
    let count = if query.trim().is_empty() {
        format!("{total} süreç")
    } else {
        format!("{} / {total} süreç", rows.len())
    };
    let no_match = rows.is_empty() && total > 0;
    (rows, count, no_match)
}

// ---- errors in words ----

/// The server's own text (`message`, else `error`), short.
fn server_text(body: &Value) -> Option<String> {
    text_of(body, &["message", "error"])
}

/// The first non-empty text among `keys`, at most 300 characters.
fn text_of(body: &Value, keys: &[&str]) -> Option<String> {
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

/// Why the list could not be read.
pub fn list_error(status: u16, body: &Value, device: &str) -> String {
    let code = code(body);
    match (status, code.as_str()) {
        (409, _) | (_, "device_offline") => {
            format!("{device} çevrimdışı; süreçler okunamıyor. Cihaz yeniden bağlanınca burada görünür.")
        }
        (404, "device_not_found") => format!("{device} bulunamadı (kaldırılmış olabilir)."),
        (404, _) | (403, "center_scope") => {
            "Bu sunucu Süreçler ekranını henüz desteklemiyor.".into()
        }
        (422, _) => match server_text(body) {
            Some(text) => format!("Süreçler okunamadı: {text}"),
            None => "Süreçler okunamadı.".into(),
        },
        _ => ApiError::Http { status, code }.message(),
    }
}

/// Why "Sonlandır" failed: the server's text when it gives one.
pub fn kill_error(status: u16, body: &Value, device: &str) -> String {
    let code = code(body);
    match (status, code.as_str()) {
        (403, "center_scope") => "Bu sunucu süreç sonlandırmayı henüz desteklemiyor.".into(),
        (403, _) => "Süreç sonlandırmak için yönetici ya da sahip rolü gerekiyor.".into(),
        (409, _) | (_, "device_offline") => {
            format!("{device} çevrimdışı; süreç sonlandırılamadı.")
        }
        (404, "device_not_found") => format!("{device} bulunamadı (kaldırılmış olabilir)."),
        // The agent cannot refuse a reused PID: the server's sentence as is.
        // (Only `message`: `error` is the code.)
        (_, "agent_update_required") => {
            text_of(body, &["message"]).unwrap_or_else(|| AGENT_UPDATE_REQUIRED.to_owned())
        }
        (422, _) | (400, _) => match server_text(body) {
            Some(text) => format!("Sonlandırılamadı: {text}"),
            None => "Sonlandırılamadı.".into(),
        },
        _ => ApiError::Http { status, code }.message(),
    }
}

/// When the server sends no text with `agent_update_required`.
pub const AGENT_UPDATE_REQUIRED: &str =
    "Bu cihazın ajanı süreç sonlandırmayı güvenle yapamayacak kadar eski. Önce ajanı güncelleyin.";

pub fn kill_done(name: &str, pid: u64) -> String {
    format!("{name} (PID {pid}) sonlandırıldı.")
}

/// Device ids are uuids; anything else never reaches the URL.
pub fn valid_id(id: &str) -> bool {
    id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

// ---- the last answer, kept for sorting and searching without a new read ----

#[derive(Clone, Debug, Default)]
struct Cached {
    device_id: String,
    list: Option<ProcessList>,
    error: Option<String>,
}

static CACHE: Mutex<Option<Cached>> = Mutex::new(None);

fn observed_text(at: Option<&str>) -> Option<String> {
    let at = chrono::DateTime::parse_from_rfc3339(at?).ok()?;
    Some(format!(
        "Son ölçüm: {}",
        at.with_timezone(&Local).format("%H:%M:%S")
    ))
}

fn build_view(
    cached: Option<&Cached>,
    id: &str,
    device: &str,
    sort: Sort,
    query: &str,
) -> ProcessView {
    let mut view = ProcessView {
        device_id: id.to_owned(),
        device_name: device.to_owned(),
        title: format!("{device} · Süreçler"),
        refresh_secs: REFRESH_SECS,
        ..ProcessView::default()
    };
    match cached.filter(|c| c.device_id == id) {
        None => view.loading = true,
        Some(Cached { error: Some(e), .. }) => view.error = Some(e.clone()),
        Some(Cached {
            list: Some(list), ..
        }) => {
            let (rows, count, no_match) = view_rows(list, sort, query, crate::now_seconds());
            view.rows = rows;
            view.total = Some(list.items.len());
            view.count_text = Some(count);
            view.no_match = no_match;
            view.observed_text = observed_text(list.observed_at.as_deref());
        }
        Some(_) => view.loading = true,
    }
    view
}

// ---- commands ----

pub(crate) fn device_name(app: &tauri::AppHandle, id: &str) -> String {
    use tauri::Manager;
    let state = app.state::<crate::AppState>();
    let inner = state.inner.lock().unwrap();
    inner
        .devices
        .iter()
        .find(|d| d.id == id)
        .map(|d| d.name.clone())
        .unwrap_or_else(|| "Cihaz".into())
}

async fn read(api: &Api, token: &str, id: &str, device: &str) -> Cached {
    let path = format!("/api/devices/{id}/processes");
    let (list, error) = match api.raw(token, reqwest::Method::GET, &path, None).await {
        Ok((200, body)) => match parse_list(&body) {
            Some(list) => (Some(list), None),
            None => (
                None,
                Some("Süreçler okunamadı: sunucunun yanıtı anlaşılamadı.".into()),
            ),
        },
        Ok((status, body)) => (None, Some(list_error(status, &body, device))),
        Err(e) => (None, Some(e.message())),
    };
    Cached {
        device_id: id.to_owned(),
        list,
        error,
    }
}

/// Reads the device's processes (`auto`: the 5 s refresh, skipped while the
/// window is hidden) and returns the rows sorted and filtered.
#[tauri::command]
pub async fn processes_load(
    app: tauri::AppHandle,
    id: String,
    sort: String,
    query: String,
    auto: bool,
) -> Result<ProcessView, String> {
    if !valid_id(&id) {
        return Err("Cihaz bulunamadı.".into());
    }
    let device = device_name(&app, &id);
    let cached = CACHE.lock().unwrap().clone();
    let same = cached.as_ref().is_some_and(|c| c.device_id == id);
    if auto && same && !crate::window_visible(&app) {
        return Ok(build_view(
            cached.as_ref(),
            &id,
            &device,
            Sort::parse(&sort),
            &query,
        ));
    }
    let (api, token) = crate::session(&app)?;
    let fresh = read(&api, &token, &id, &device).await;
    let view = build_view(Some(&fresh), &id, &device, Sort::parse(&sort), &query);
    *CACHE.lock().unwrap() = Some(fresh);
    Ok(view)
}

/// The last answer again with another sort or search (no new read).
#[tauri::command]
pub fn processes_view(
    app: tauri::AppHandle,
    id: String,
    sort: String,
    query: String,
) -> ProcessView {
    let device = device_name(&app, &id);
    let cached = CACHE.lock().unwrap().clone();
    build_view(cached.as_ref(), &id, &device, Sort::parse(&sort), &query)
}

/// The screen closed: forget the list.
#[tauri::command]
pub fn processes_close() {
    *CACHE.lock().unwrap() = None;
}

/// "Sonlandır": ends that process (and its children) if it is still the one
/// listed. Ok with the text to show; Err with the server's reason.
#[tauri::command]
pub async fn process_kill(
    app: tauri::AppHandle,
    id: String,
    pid: u64,
    start_time: i64,
    name: String,
) -> Result<String, String> {
    if !valid_id(&id) {
        return Err("Cihaz bulunamadı.".into());
    }
    if pid < 2 || start_time <= 0 {
        return Err("Bu süreç sonlandırılamaz.".into());
    }
    let device = device_name(&app, &id);
    let (api, token) = crate::session(&app)?;
    let path = format!("/api/devices/{id}/processes/kill");
    match api
        .raw(
            &token,
            reqwest::Method::POST,
            &path,
            Some(kill_body(pid, start_time, &name)),
        )
        .await
    {
        Ok((200, body)) if body.get("ok").and_then(Value::as_bool) != Some(false) => {
            Ok(kill_done(&name, pid))
        }
        Ok((status, body)) => Err(kill_error(status, &body, &device)),
        Err(e) => Err(e.message()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(body: Value) -> ProcessList {
        parse_list(&body).unwrap()
    }

    #[test]
    fn parses_tolerantly() {
        let l = list(json!({
            "items": [
                {"pid": 10, "name": "nginx", "exe": "/usr/sbin/nginx", "cpu": 1.25, "memory": 1048576,
                 "user": "www-data", "startTime": 1700000000},
                {"pid": 11, "name": "x"},
                "garbage",
                {"pid": 12, "name": "y", "cpu": null, "user": null, "exe": null, "startTime": 1700000001.7}
            ],
            "cpuSampleMs": 250, "observedAt": "2026-12-11T10:00:00.000Z"
        }));
        assert_eq!(l.items.len(), 3);
        assert_eq!(l.items[0].user.as_deref(), Some("www-data"));
        assert_eq!(l.items[1].cpu, None);
        assert_eq!(l.cpu_sample_ms, Some(250.0));
        let row = row_for(&l.items[2], 1700000100.0);
        assert_eq!(row.start_time, Some(1700000001));
        assert!(row.can_kill);
        assert!(!row_for(&l.items[1], 0.0).can_kill);
        assert!(parse_list(&json!({"ok": false, "error": "x"})).is_none());
        assert!(parse_list(&json!({"items": []})).unwrap().items.is_empty());
    }

    #[test]
    fn texts_never_show_a_false_zero() {
        assert_eq!(cpu_text(None), "—");
        assert_eq!(cpu_text(Some(3.24)), "%3,2");
        assert_eq!(cpu_text(Some(12.0)), "%12");
        assert_eq!(cpu_text(Some(0.0)), "%0");
        assert_eq!(bytes_text(None), "—");
        assert_eq!(bytes_text(Some(512.0)), "512 B");
        assert_eq!(bytes_text(Some(1024.0 * 1024.0 * 1.5)), "1,5 MB");
        assert_eq!(bytes_text(Some(1024.0 * 1024.0 * 1024.0 * 20.0)), "20 GB");
        assert_eq!(started_text(None, 100.0), "—");
        assert_eq!(
            started_text(Some(1000), 1000.0 + 3.0 * 3600.0 + 5.0),
            "3 sa önce"
        );
        let row = row_for(&ProcessItem::default(), 0.0);
        assert_eq!(
            (
                row.name.as_str(),
                row.cpu_text.as_str(),
                row.memory_text.as_str()
            ),
            ("(adsız)", "—", "—")
        );
    }

    #[test]
    fn sorts_and_filters() {
        let l = list(json!({"items": [
            {"pid": 1, "name": "systemd", "cpu": 0.1, "memory": 100, "user": "root", "startTime": 1},
            {"pid": 200, "name": "Firefox", "cpu": 30.0, "memory": 50, "user": "ayse", "startTime": 2},
            {"pid": 300, "name": "bash", "memory": 900, "user": "ayse", "startTime": 3},
            {"pid": 42, "name": "apache", "cpu": 5.0, "startTime": 4}
        ]}));
        let names = |sort, query| {
            view_rows(&l, sort, query, 10.0)
                .0
                .into_iter()
                .map(|r| r.name)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            names(Sort::Cpu, ""),
            ["Firefox", "apache", "systemd", "bash"]
        );
        assert_eq!(
            names(Sort::Memory, ""),
            ["bash", "systemd", "Firefox", "apache"]
        );
        assert_eq!(
            names(Sort::Name, ""),
            ["apache", "bash", "Firefox", "systemd"]
        );
        assert_eq!(names(Sort::Cpu, "AYSE"), ["Firefox", "bash"]);
        assert_eq!(names(Sort::Cpu, "fire"), ["Firefox"]);
        assert_eq!(names(Sort::Name, "4"), ["apache"]);
        let (_, count, no_match) = view_rows(&l, Sort::Cpu, "ayse", 10.0);
        assert_eq!((count.as_str(), no_match), ("2 / 4 süreç", false));
        let (_, count, no_match) = view_rows(&l, Sort::Cpu, "", 10.0);
        assert_eq!((count.as_str(), no_match), ("4 süreç", false));
        assert!(view_rows(&l, Sort::Cpu, "zzz", 10.0).2);
        assert_eq!(Sort::parse("memory"), Sort::Memory);
        assert_eq!(Sort::parse("?"), Sort::Cpu);
    }

    #[test]
    fn errors_in_words() {
        assert!(list_error(409, &json!({"error": "device_offline"}), "Web")
            .starts_with("Web çevrimdışı"));
        assert_eq!(
            list_error(
                422,
                &json!({"ok": false, "error": "agent timed out"}),
                "Web"
            ),
            "Süreçler okunamadı: agent timed out"
        );
        assert!(
            list_error(404, &json!({"error": "device_not_found"}), "Web").contains("bulunamadı")
        );
        let reused =
            json!({"ok": false, "error": "process 42 is no longer the one that was listed"});
        assert_eq!(
            kill_error(422, &reused, "Web"),
            "Sonlandırılamadı: process 42 is no longer the one that was listed"
        );
        assert!(kill_error(403, &json!({"error": "forbidden"}), "Web").contains("yönetici"));
        // An old agent: the server's message, never the code.
        let old = json!({"ok": false, "error": "agent_update_required",
            "message": "Bu cihazın ajanı eski. Önce ajanı güncelleyin."});
        assert_eq!(
            kill_error(422, &old, "Web"),
            "Bu cihazın ajanı eski. Önce ajanı güncelleyin."
        );
        assert_eq!(
            kill_error(422, &json!({"error": "agent_update_required"}), "Web"),
            AGENT_UPDATE_REQUIRED
        );
        // A 422 with both: `message` wins over `error`.
        assert_eq!(
            kill_error(
                422,
                &json!({"error": "pid_reused", "message": "Süreç değişmiş."}),
                "Web"
            ),
            "Sonlandırılamadı: Süreç değişmiş."
        );
        assert!(kill_error(500, &Value::Null, "Web").contains("500"));
        assert_eq!(kill_done("nginx", 10), "nginx (PID 10) sonlandırıldı.");
        assert_eq!(
            kill_body(10, 1700000000, "nginx"),
            json!({"pid": 10, "startTime": 1700000000, "name": "nginx"})
        );
        assert!(valid_id("99413e59-492a-4b60-b53a-9c36d5433112"));
        assert!(!valid_id("../x"));
    }

    #[test]
    fn view_states() {
        let id = "99413e59-492a-4b60-b53a-9c36d5433112";
        let v = build_view(None, id, "Web", Sort::Cpu, "");
        assert!(v.loading && v.count_text.is_none());
        assert_eq!(v.title, "Web · Süreçler");
        let failed = Cached {
            device_id: id.into(),
            list: None,
            error: Some("Web çevrimdışı".into()),
        };
        let v = build_view(Some(&failed), id, "Web", Sort::Cpu, "");
        assert_eq!(v.error.as_deref(), Some("Web çevrimdışı"));
        assert!(v.rows.is_empty() && v.total.is_none() && !v.loading);
        // Another device's answer is not shown.
        assert!(build_view(Some(&failed), "other", "X", Sort::Cpu, "").loading);
    }
}
