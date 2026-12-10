//! Local AI operation log: copies the workspace's AI operation (audit) trail
//! into a folder the user chose on this computer, one JSON line per
//! operation, one file per device and local day:
//! `<folder>/<device>/<YYYY-MM-DD> ai-operations.jsonl`.
//!
//! Nothing is sent to the server; it only reads GET /api/audit/feed. The
//! pure parts (folder names, file paths, line JSON, cursor handling and the
//! files retention deletes) are plain functions with unit tests; the window
//! glue lives in main.rs.
use crate::api::{Api, ApiError, AuditItem};
use chrono::{DateTime, Local, NaiveDate, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};

/// Name of every log file after its date; retention deletes only these
/// and the monitoring history files (`<YYYY-MM-DD> izleme.csv`).
pub const FILE_SUFFIX: &str = " ai-operations.jsonl";
/// The İzleme history file after its date (see fleet.rs).
pub const MONITOR_SUFFIX: &str = " izleme.csv";
/// "Sakla": Süresiz (0), 30 gün, 90 gün, 1 yıl.
pub const RETENTION_CHOICES: [u32; 4] = [0, 30, 90, 365];
pub const DEFAULT_RETENTION_DAYS: u32 = 90;
/// Suggested under the user's Documents folder.
pub const DEFAULT_FOLDER_NAME: &str = "WECOMMANDER Kayıtları";
/// Items asked for per request (the gateway's maximum).
pub const PAGE: u32 = 1000;

/// What the window shows under the setting.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// RFC 3339 (UTC); the window shows it in local time.
    pub last_write: Option<String>,
    pub last_check: Option<String>,
    /// Operations written by the last run that wrote any.
    pub last_count: usize,
    pub error: Option<String>,
    /// 403 from the gateway: stop until re-enabled or the next start.
    #[serde(skip)]
    pub forbidden: bool,
}

pub const FORBIDDEN_TEXT: &str = "Kayıt için yönetici ya da sahip rolü gerekir.";

/// A device name as a folder name on Windows, macOS and Linux alike.
pub fn sanitize(name: &str) -> String {
    let replaced: String = name
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() {
                '-'
            } else {
                c
            }
        })
        .collect();
    let trim = |c: char| c == '.' || c.is_whitespace();
    let capped: String = replaced.trim_matches(trim).chars().take(80).collect();
    let capped = capped.trim_end_matches(trim);
    if capped.is_empty() {
        "Cihaz".to_owned()
    } else {
        capped.to_owned()
    }
}

/// The device subfolder for one operation.
pub fn device_folder(item: &AuditItem) -> String {
    let id = item.device_id.as_deref().filter(|id| !id.is_empty());
    match (id, item.device_name.as_deref()) {
        (None, _) => "Hesap".to_owned(),
        (Some(id), None) => sanitize(&format!(
            "Silinmiş cihaz {}",
            id.chars().take(8).collect::<String>()
        )),
        (Some(_), Some(name)) => sanitize(name),
    }
}

/// The local calendar day of `created_at` in `tz`.
pub fn local_day<Tz: TimeZone>(created_at: &str, tz: &Tz) -> NaiveDate {
    if let Ok(time) = DateTime::parse_from_rfc3339(created_at) {
        return time.with_timezone(tz).date_naive();
    }
    created_at
        .get(..10)
        .and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())
        .unwrap_or_else(|| chrono::Utc::now().with_timezone(tz).date_naive())
}

pub fn file_name(day: NaiveDate) -> String {
    format!("{}{FILE_SUFFIX}", day.format("%Y-%m-%d"))
}

/// `<root>/<device>/<YYYY-MM-DD> ai-operations.jsonl`
pub fn item_path<Tz: TimeZone>(root: &Path, item: &AuditItem, tz: &Tz) -> PathBuf {
    root.join(device_folder(item))
        .join(file_name(local_day(&item.created_at, tz)))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Line<'a> {
    time: &'a str,
    id: &'a str,
    device: Option<&'a str>,
    device_id: Option<&'a str>,
    tool: &'a Value,
    risk: &'a Value,
    outcome: &'a Value,
    actor: &'a Value,
    via: &'a Value,
    detail: &'a Value,
}

/// One operation as one UTF-8 JSON line ending in "\n".
pub fn line_json(item: &AuditItem) -> String {
    let mut line = serde_json::to_string(&Line {
        time: &item.created_at,
        id: &item.id,
        device: item.device_name.as_deref(),
        device_id: item.device_id.as_deref(),
        tool: &item.tool,
        risk: &item.risk,
        outcome: &item.outcome,
        actor: &item.actor,
        via: &item.via,
        detail: &item.detail,
    })
    .unwrap_or_default();
    line.push('\n');
    line
}

/// A cursor or item id: decimal digits only (the server's bigint as text).
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.bytes().all(|b| b.is_ascii_digit())
}

/// `a > b` for decimal ids of any length.
pub fn id_after(a: &str, b: &str) -> bool {
    let a = a.trim_start_matches('0');
    let b = b.trim_start_matches('0');
    (a.len(), a) > (b.len(), b)
}

/// The items still to write: valid ids after the cursor, in order.
pub fn new_items(items: Vec<AuditItem>, cursor: &str) -> Vec<AuditItem> {
    let mut last = cursor.to_owned();
    items
        .into_iter()
        .filter(|item| {
            let keep = valid_id(&item.id) && id_after(&item.id, &last);
            if keep {
                last = item.id.clone();
            }
            keep
        })
        .collect()
}

#[derive(Debug, Default, PartialEq)]
pub struct BatchResult {
    /// The cursor to save: the last item whose line was appended.
    pub last_written: Option<String>,
    pub written: usize,
    /// Why writing stopped early (the rest is retried next time).
    pub error: Option<String>,
}

/// Appends the items in order, one append per run of items that share a
/// file, and stops at the first failure. The cursor only covers items whose
/// lines were appended, so nothing is skipped and nothing is written twice.
pub fn write_batch<Tz, F>(root: &Path, items: &[AuditItem], tz: &Tz, mut append: F) -> BatchResult
where
    Tz: TimeZone,
    F: FnMut(&Path, &str) -> std::io::Result<()>,
{
    let mut result = BatchResult::default();
    let mut start = 0;
    while start < items.len() {
        let path = item_path(root, &items[start], tz);
        let mut end = start + 1;
        while end < items.len() && item_path(root, &items[end], tz) == path {
            end += 1;
        }
        let text: String = items[start..end].iter().map(line_json).collect();
        if let Err(e) = append(&path, &text) {
            result.error = Some(io_reason(&e));
            return result;
        }
        result.written += end - start;
        result.last_written = Some(items[end - 1].id.clone());
        start = end;
    }
    result
}

/// A short Turkish reason for a file error.
pub fn io_reason(e: &std::io::Error) -> String {
    use std::io::ErrorKind::*;
    match e.kind() {
        NotFound => "klasör bulunamadı".into(),
        PermissionDenied => "yazma izni yok".into(),
        StorageFull => "disk dolu".into(),
        ReadOnlyFilesystem => "disk salt okunur".into(),
        _ => e.to_string(),
    }
}

/// Appends to a log file. Creates the device subfolder but never the chosen
/// folder itself: a missing folder (unplugged disk, offline NAS) must fail,
/// not be recreated on the system disk.
pub fn append_file(path: &Path, text: &str) -> std::io::Result<()> {
    let dir = path.parent().ok_or(std::io::ErrorKind::NotFound)?;
    if !dir.is_dir() {
        std::fs::create_dir(dir)?;
    }
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?
        .write_all(text.as_bytes())
}

/// The day of a log file named exactly `YYYY-MM-DD ai-operations.jsonl`
/// or `YYYY-MM-DD izleme.csv`.
pub fn log_file_day(name: &str) -> Option<NaiveDate> {
    let date = name
        .strip_suffix(FILE_SUFFIX)
        .or_else(|| name.strip_suffix(MONITOR_SUFFIX))?;
    if date.len() != 10 {
        return None;
    }
    let day = NaiveDate::parse_from_str(date, "%Y-%m-%d").ok()?;
    (day.format("%Y-%m-%d").to_string() == date).then_some(day)
}

/// Whether retention deletes this file: a log file older than `days` days.
/// `days == 0` ("Süresiz") deletes nothing.
pub fn expired(name: &str, today: NaiveDate, days: u32) -> bool {
    if days == 0 {
        return false;
    }
    let Some(cutoff) = today.checked_sub_days(chrono::Days::new(days.into())) else {
        return false;
    };
    log_file_day(name).is_some_and(|day| day < cutoff)
}

/// The files retention deletes: expired log files directly inside the
/// device subfolders. Nothing else (other files, deeper folders, links).
pub fn retention_victims(root: &Path, today: NaiveDate, days: u32) -> Vec<PathBuf> {
    let mut victims = Vec::new();
    if days == 0 {
        return victims;
    }
    let Ok(devices) = std::fs::read_dir(root) else {
        return victims;
    };
    for device in devices.flatten() {
        if !device.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let Ok(files) = std::fs::read_dir(device.path()) else {
            continue;
        };
        for file in files.flatten() {
            let is_file = file.file_type().is_ok_and(|t| t.is_file());
            let name = file.file_name();
            if is_file && name.to_str().is_some_and(|n| expired(n, today, days)) {
                victims.push(file.path());
            }
        }
    }
    victims.sort();
    victims
}

// ---- cursor and retention day, per server + organization ----

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LogState {
    /// Last written id per `cursor_key`.
    pub cursors: HashMap<String, String>,
    /// Per server: the organization the feed last answered for.
    pub last_organization_id: HashMap<String, String>,
    /// Local day retention last ran (at most once a day).
    pub retention_day: Option<String>,
}

fn server_key(server: &str) -> &str {
    server.trim_end_matches('/')
}

/// Server + organization: a new sign-in (new center id) to the same
/// workspace keeps its cursor, so nothing is copied twice.
pub fn cursor_key(server: &str, organization_id: &str) -> String {
    format!("{}#{organization_id}", server_key(server))
}

/// An organization id from the server, if it is usable as part of a key.
fn valid_org(id: Option<&str>) -> Option<&str> {
    id.map(str::trim)
        .filter(|id| !id.is_empty() && id.len() <= 100 && !id.chars().any(char::is_control))
}

impl LogState {
    /// The key for the next request: the server's last known organization
    /// (empty before the first answer, which then switches it).
    pub fn key_for(&self, server: &str) -> String {
        let org = self
            .last_organization_id
            .get(server_key(server))
            .map(String::as_str)
            .unwrap_or("");
        cursor_key(server, org)
    }

    /// The organization a feed page answered for. When it is not the one
    /// `used_key` stands for, remembers it and returns the key to switch to:
    /// that page must not be written, but fetched again from its cursor. An
    /// answer without an organization (older gateway) keeps the key.
    pub fn adopt_organization(
        &mut self,
        server: &str,
        organization_id: Option<&str>,
        used_key: &str,
    ) -> Option<String> {
        let org = valid_org(organization_id)?;
        let key = cursor_key(server, org);
        if key == used_key {
            return None;
        }
        self.last_organization_id
            .insert(server_key(server).to_owned(), org.to_owned());
        Some(key)
    }

    /// The saved cursor, or "0" (backfill whatever the server still keeps).
    pub fn cursor(&self, key: &str) -> String {
        self.cursors
            .get(key)
            .filter(|id| valid_id(id))
            .cloned()
            .unwrap_or_else(|| "0".to_owned())
    }
}

fn state_path(dir: &Path) -> PathBuf {
    dir.join("oplog-state.json")
}

pub fn load_state(dir: &Path) -> LogState {
    std::fs::read(state_path(dir))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub fn save_state(dir: &Path, state: &LogState) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let body = serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?;
    let tmp = dir.join("oplog-state.json.tmp");
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, state_path(dir)).map_err(|e| e.to_string())
}

// ---- one run of the engine ----

#[derive(Debug)]
pub enum RunError {
    /// 403: the signed-in user is not admin/owner.
    Forbidden,
    /// Gateway unreachable or another error: retried next tick.
    Api(String),
    /// The folder is missing or not writable: retried next tick.
    Folder(String),
}

impl RunError {
    pub fn message(&self) -> String {
        match self {
            RunError::Forbidden => FORBIDDEN_TEXT.to_owned(),
            RunError::Api(text) => text.clone(),
            RunError::Folder(reason) => {
                format!("Klasöre yazılamadı: {reason}. Bağlantı gelince kaldığı yerden devam eder.")
            }
        }
    }
}

/// Reads the feed after the saved cursor and appends it, page by page,
/// saving the cursor after each page's lines were appended. Returns how many
/// operations were written, and why it stopped early.
pub async fn sync_once(
    api: &Api,
    token: &str,
    dir: &Path,
    server: &str,
    root: &Path,
) -> (usize, Option<RunError>) {
    let mut written = 0;
    let mut switches = 0;
    loop {
        let mut state = load_state(dir);
        let key = state.key_for(server);
        let cursor = state.cursor(&key);
        let feed = match api.audit_feed(token, &cursor, PAGE).await {
            Ok(feed) => feed,
            Err(ApiError::Http { status: 403, .. }) => return (written, Some(RunError::Forbidden)),
            Err(e) => return (written, Some(RunError::Api(e.message()))),
        };
        // Another workspace than the cursor's: switch key, refetch from its cursor.
        if state
            .adopt_organization(server, feed.organization_id.as_deref(), &key)
            .is_some()
        {
            if let Err(e) = save_state(dir, &state) {
                return (written, Some(RunError::Api(e)));
            }
            switches += 1;
            if switches > 2 {
                return (written, None);
            }
            continue;
        }
        let items = new_items(feed.items, &cursor);
        if items.is_empty() {
            return (written, None);
        }
        let folder = root.to_owned();
        let batch = tauri::async_runtime::spawn_blocking(move || {
            if !folder.is_dir() {
                return BatchResult {
                    error: Some("klasör bulunamadı".into()),
                    ..BatchResult::default()
                };
            }
            write_batch(&folder, &items, &Local, append_file)
        })
        .await
        .unwrap_or_else(|e| BatchResult {
            error: Some(e.to_string()),
            ..BatchResult::default()
        });
        written += batch.written;
        if let Some(last) = batch.last_written {
            state.cursors.insert(key, last);
            if let Err(e) = save_state(dir, &state) {
                return (written, Some(RunError::Api(e)));
            }
        }
        if let Some(reason) = batch.error {
            return (written, Some(RunError::Folder(reason)));
        }
        if !feed.more {
            return (written, None);
        }
    }
}

/// At most once a local day: deletes expired log files. Returns how many.
pub fn run_retention(dir: &Path, root: &Path, days: u32) -> usize {
    if days == 0 || !root.is_dir() {
        return 0;
    }
    let today = Local::now().date_naive();
    let mut state = load_state(dir);
    let stamp = today.format("%Y-%m-%d").to_string();
    if state.retention_day.as_deref() == Some(stamp.as_str()) {
        return 0;
    }
    let victims = retention_victims(root, today, days);
    let removed = victims
        .iter()
        .filter(|path| std::fs::remove_file(path).is_ok())
        .count();
    state.retention_day = Some(stamp);
    let _ = save_state(dir, &state);
    removed
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::FixedOffset;
    use serde_json::json;

    fn item(id: &str, device_id: Option<&str>, name: Option<&str>, at: &str) -> AuditItem {
        serde_json::from_value(json!({
            "id": id, "actor": "token:abc", "device_id": device_id, "device_name": name,
            "tool": "process_exec", "risk": "high", "outcome": "ok",
            "detail": {"command": "uptime"}, "via": null, "created_at": at
        }))
        .unwrap()
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wmc-oplog-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sanitizes_device_names() {
        assert_eq!(sanitize("Ofis PC"), "Ofis PC");
        assert_eq!(sanitize(r#"a/b\c:d*e?f"g<h>i|j"#), "a-b-c-d-e-f-g-h-i-j");
        assert_eq!(sanitize("x\ty\u{7}"), "x-y-");
        assert_eq!(sanitize("  ..gizli.. "), "gizli");
        assert_eq!(sanitize(".."), "Cihaz");
        assert_eq!(sanitize("   "), "Cihaz");
        assert_eq!(sanitize(""), "Cihaz");
        assert_eq!(sanitize(&"ş".repeat(100)).chars().count(), 80);
        // Cut at 80, then no trailing space or dot.
        assert_eq!(sanitize(&format!("{} x", "a".repeat(79))), "a".repeat(79));
    }

    #[test]
    fn device_folder_for_account_deleted_and_named() {
        let at = "2026-12-09T10:00:00Z";
        assert_eq!(device_folder(&item("1", None, None, at)), "Hesap");
        assert_eq!(device_folder(&item("1", Some(""), Some("x"), at)), "Hesap");
        assert_eq!(
            device_folder(&item("1", Some("0123456789abcdef"), None, at)),
            "Silinmiş cihaz 01234567"
        );
        assert_eq!(
            device_folder(&item("1", Some("d"), Some("Web: 1"), at)),
            "Web- 1"
        );
    }

    #[test]
    fn path_uses_local_date() {
        let root = Path::new("/logs");
        let istanbul = FixedOffset::east_opt(3 * 3600).unwrap();
        let late = item("1", Some("d"), Some("Ev"), "2026-12-09T22:30:00.000Z");
        assert_eq!(
            item_path(root, &late, &istanbul),
            Path::new("/logs/Ev/2026-12-10 ai-operations.jsonl")
        );
        assert_eq!(
            item_path(root, &late, &chrono::Utc),
            Path::new("/logs/Ev/2026-12-09 ai-operations.jsonl")
        );
        let odd = item("2", None, None, "2026-01-02 garbage");
        assert_eq!(
            item_path(root, &odd, &chrono::Utc),
            Path::new("/logs/Hesap/2026-01-02 ai-operations.jsonl")
        );
    }

    #[test]
    fn line_json_shape() {
        let line = line_json(&item(
            "42",
            Some("d1"),
            Some("Şube"),
            "2026-12-09T10:00:00.000Z",
        ));
        assert!(line.ends_with("}\n") && !line.starts_with('\u{feff}'));
        assert_eq!(line.matches('\n').count(), 1);
        assert_eq!(
            line,
            "{\"time\":\"2026-12-09T10:00:00.000Z\",\"id\":\"42\",\"device\":\"Şube\",\"deviceId\":\"d1\",\"tool\":\"process_exec\",\"risk\":\"high\",\"outcome\":\"ok\",\"actor\":\"token:abc\",\"via\":null,\"detail\":{\"command\":\"uptime\"}}\n"
        );
        let mut multi = item("43", None, None, "2026-12-09T10:00:00Z");
        multi.detail = json!("a\nb");
        let line = line_json(&multi);
        assert_eq!(line.matches('\n').count(), 1);
        assert!(line.contains("\"device\":null,\"deviceId\":null"));
    }

    #[test]
    fn cursor_handling() {
        assert!(id_after("10", "9"));
        assert!(id_after("100000000000000000001", "99999999999999999999"));
        assert!(!id_after("5", "5") && !id_after("005", "5") && !id_after("4", "5"));
        assert!(valid_id("0") && !valid_id("") && !valid_id("1a") && !valid_id("-1"));
        let at = "2026-12-09T10:00:00Z";
        let items = vec![
            item("3", None, None, at),
            item("x", None, None, at),
            item("5", None, None, at),
            item("4", None, None, at),
            item("6", None, None, at),
        ];
        let ids: Vec<_> = new_items(items, "3").into_iter().map(|i| i.id).collect();
        assert_eq!(ids, ["5", "6"]);

        let mut state = LogState::default();
        let key = cursor_key("https://wecommander.app/", "c1");
        assert_eq!(key, "https://wecommander.app#c1");
        assert_eq!(state.cursor(&key), "0");
        state.cursors.insert(key.clone(), "../x".into());
        assert_eq!(state.cursor(&key), "0");
        state.cursors.insert(key.clone(), "77".into());
        assert_eq!(state.cursor(&key), "77");
        assert_eq!(state.cursor(&cursor_key("https://other", "c1")), "0");

        let dir = temp("state");
        save_state(&dir, &state).unwrap();
        assert_eq!(load_state(&dir).cursor(&key), "77");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cursor_is_kept_per_server_and_organization() {
        let server = "https://wecommander.app";
        let mut state = LogState::default();
        // First answer: no organization known yet, so switch and refetch.
        let first = state.key_for(server);
        assert_eq!(first, "https://wecommander.app#");
        let switched = state.adopt_organization(server, Some("org-1"), &first);
        assert_eq!(switched.as_deref(), Some("https://wecommander.app#org-1"));
        let key = state.key_for(server);
        assert_eq!(key, "https://wecommander.app#org-1");
        // Same organization: write the page, no switch.
        assert_eq!(state.adopt_organization(server, Some("org-1"), &key), None);
        state.cursors.insert(key.clone(), "500".into());

        // Signing in again (new center id, same workspace) keeps the cursor:
        // nothing is copied twice.
        let reloaded: LogState =
            serde_json::from_slice(&serde_json::to_vec(&state).unwrap()).unwrap();
        assert_eq!(reloaded.cursor(&reloaded.key_for(server)), "500");
        assert_eq!(
            reloaded.cursor(&reloaded.key_for("https://wecommander.app/")),
            "500"
        );

        // Another workspace on the same server: switch, start at 0; coming
        // back finds the first workspace's cursor again.
        let other = state
            .adopt_organization(server, Some("org-2"), &key)
            .unwrap();
        assert_eq!(state.cursor(&other), "0");
        state.cursors.insert(other.clone(), "9".into());
        let back = state
            .adopt_organization(server, Some("org-1"), &other)
            .unwrap();
        assert_eq!(state.cursor(&back), "500");

        // Another server is separate; an answer without (or with an unusable)
        // organization keeps the key.
        assert_eq!(
            state.key_for("https://other.example"),
            "https://other.example#"
        );
        assert_eq!(state.adopt_organization(server, None, &back), None);
        assert_eq!(state.adopt_organization(server, Some("  "), &back), None);
        assert_eq!(state.adopt_organization(server, Some("a\nb"), &back), None);
        assert_eq!(state.key_for(server), back);
    }

    #[test]
    fn cursor_advances_only_over_appended_lines() {
        let root = Path::new("/logs");
        let items = vec![
            item("1", Some("a"), Some("A"), "2026-12-09T10:00:00Z"),
            item("2", Some("a"), Some("A"), "2026-12-09T11:00:00Z"),
            item("3", Some("b"), Some("B"), "2026-12-09T11:00:00Z"),
            item("4", Some("a"), Some("A"), "2026-12-09T12:00:00Z"),
        ];
        let mut calls = Vec::new();
        let ok = write_batch(root, &items, &chrono::Utc, |path, text| {
            calls.push((path.to_owned(), text.lines().count()));
            Ok(())
        });
        assert_eq!(
            ok,
            BatchResult {
                last_written: Some("4".into()),
                written: 4,
                error: None
            }
        );
        // Consecutive items for one file are one append.
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[0].1, 2);

        let failing = write_batch(root, &items, &chrono::Utc, |path, _| {
            if path.starts_with("/logs/B") {
                Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
            } else {
                Ok(())
            }
        });
        assert_eq!(failing.last_written.as_deref(), Some("2"));
        assert_eq!(failing.written, 2);
        assert_eq!(failing.error.as_deref(), Some("yazma izni yok"));

        let none = write_batch(root, &items, &chrono::Utc, |_, _| {
            Err(std::io::Error::from(std::io::ErrorKind::NotFound))
        });
        assert_eq!(none.last_written, None);
        assert_eq!(none.written, 0);
    }

    #[test]
    fn appends_into_existing_folder_only() {
        let root = temp("append");
        let at = "2026-12-09T10:00:00Z";
        let items = vec![
            item("1", Some("d"), Some("Ev"), at),
            item("2", None, None, at),
        ];
        let result = write_batch(&root, &items, &chrono::Utc, append_file);
        assert_eq!(result.written, 2);
        let again = write_batch(&root, &items[..1], &chrono::Utc, append_file);
        assert_eq!(again.written, 1);
        let text = std::fs::read_to_string(root.join("Ev").join("2026-12-09 ai-operations.jsonl"))
            .unwrap();
        assert_eq!(text.lines().count(), 2);
        assert!(root
            .join("Hesap")
            .join("2026-12-09 ai-operations.jsonl")
            .is_file());

        // A missing chosen folder is not recreated.
        let gone = root.join("unplugged");
        let failed = write_batch(&gone, &items, &chrono::Utc, append_file);
        assert_eq!(failed.written, 0);
        assert_eq!(failed.error.as_deref(), Some("klasör bulunamadı"));
        assert!(!gone.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn retention_deletes_only_old_log_files() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 9).unwrap();
        assert!(expired("2026-11-08 ai-operations.jsonl", today, 30));
        assert!(!expired("2026-11-09 ai-operations.jsonl", today, 30));
        assert!(!expired("2020-01-01 ai-operations.jsonl", today, 0));
        assert!(!expired("2020-1-01 ai-operations.jsonl", today, 30));
        assert!(!expired("2020-01-01 ai-operations.jsonl.bak", today, 30));
        assert!(!expired("notes 2020-01-01 ai-operations.jsonl", today, 30));
        assert!(!expired("2020-02-30 ai-operations.jsonl", today, 30));
        assert!(!expired("2020-01-01.txt", today, 30));
        // The İzleme history files, by the same rule.
        assert!(expired("2026-11-08 izleme.csv", today, 30));
        assert!(!expired("2026-11-09 izleme.csv", today, 30));
        assert!(!expired("2020-01-01 izleme.csv.bak", today, 30));
        assert!(!expired("2020-01-01 İzleme.csv", today, 30));
        assert!(!expired("2020-01-01 izleme.tsv", today, 30));
        assert!(!expired("x 2020-01-01 izleme.csv", today, 30));

        let root = temp("retention");
        let ev = root.join("Ev");
        std::fs::create_dir_all(ev.join("deeper")).unwrap();
        for name in [
            "2025-01-01 ai-operations.jsonl",
            "2026-12-01 ai-operations.jsonl",
            "2025-01-01 notlarım.txt",
            "2025-01-01 izleme.csv",
            "2026-12-01 izleme.csv",
        ] {
            std::fs::write(ev.join(name), "x").unwrap();
        }
        std::fs::write(
            ev.join("deeper").join("2025-01-01 ai-operations.jsonl"),
            "x",
        )
        .unwrap();
        std::fs::write(root.join("2025-01-01 ai-operations.jsonl"), "x").unwrap();
        assert_eq!(
            retention_victims(&root, today, 90),
            vec![
                ev.join("2025-01-01 ai-operations.jsonl"),
                ev.join("2025-01-01 izleme.csv")
            ]
        );
        assert!(retention_victims(&root, today, 0).is_empty());
        assert_eq!(retention_victims(&root, today, 3650), Vec::<PathBuf>::new());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn run_errors_read_as_turkish() {
        assert_eq!(RunError::Forbidden.message(), FORBIDDEN_TEXT);
        assert_eq!(
            RunError::Folder("disk dolu".into()).message(),
            "Klasöre yazılamadı: disk dolu. Bağlantı gelince kaldığı yerden devam eder."
        );
        assert!(RETENTION_CHOICES.contains(&DEFAULT_RETENTION_DAYS));
    }
}
