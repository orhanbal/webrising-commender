//! Onaylar → "İşlemler" (P6a, V2 B03): every approval-gated high-risk
//! operation and where its delivery stands, GET /api/operations?deviceId=&limit=
//! and GET /api/operations/{id} (docs/OPERATION_STATE_MACHINE.md). Read-only:
//! the window lists them with a state badge (green succeeded, red failed,
//! orange UNKNOWN / INTERRUPTED, grey not run / denied, blue in progress), the
//! chips Tümü / Dikkat gerektiren / Süren / Biten, and one operation's detail
//! with the server's message and its result. UNKNOWN / INTERRUPTED carry a
//! warning: it may have run and a retry needs a new approval. Nothing here runs
//! an operation again. The logic has unit tests; the Tauri commands are at the end.

use crate::api::ApiError;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The list asks for this many (the server allows 1–200); the chips filter here.
pub const LIST_LIMIT: u32 = 200;
/// The badge on Onaylar counts UNKNOWN / INTERRUPTED operations that moved within
/// this window (an INTERRUPTED one is final and stays listed for 90 days).
pub const ATTENTION_WINDOW_MS: i64 = 24 * 3600 * 1000;
/// The detail shows at most this much of the result (the server keeps up to 64 KiB).
pub const MAX_RESULT_CHARS: usize = 16_000;

pub const UNKNOWN_WARNING: &str =
    "Çalışmış olabilir; cihazı kontrol edin. Yeniden denemek yeni onay ister.";
pub const INTERRUPTED_WARNING: &str =
    "Ajan yeniden başladı; işlem kısmen çalışmış olabilir. Yeniden denemek yeni onay ister.";
pub const NOT_EXECUTED_NOTE: &str = "Çalışmadı; onay iade edildi.";

/// One operation as the server sends it. Odd or missing fields never fail the parse.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Operation {
    pub id: String,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub target_kind: Option<String>,
    pub action_kind: String,
    pub summary: String,
    pub state: String,
    pub error: Option<String>,
    pub requested_by: String,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub finished_at: Option<String>,
    /// Detail only.
    pub message: Option<String>,
    /// Detail only (operator and up); absent or null: no result.
    pub result: Option<Value>,
}

impl Operation {
    pub fn is_ssh(&self) -> bool {
        self.target_kind.as_deref() == Some("ssh")
            || self
                .device_id
                .as_deref()
                .is_some_and(|id| id.starts_with("ssh-"))
    }

    pub fn state(&self) -> String {
        self.state.to_ascii_uppercase()
    }

    /// The newest time it moved, in Unix milliseconds.
    pub fn last_change_ms(&self) -> Option<i64> {
        [&self.finished_at, &self.updated_at, &self.created_at]
            .into_iter()
            .find_map(|t| t.as_deref().and_then(ms))
    }
}

pub(crate) fn ms(text: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|t| t.timestamp_millis())
}

/// The list reply {items, observedAt}: items without an id left out, newest first.
pub fn parse_list(body: &Value) -> Vec<Operation> {
    let mut items: Vec<Operation> = body
        .get("items")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|v| serde_json::from_value::<Operation>(v.clone()).ok())
                .filter(|o| !o.id.is_empty())
                .collect()
        })
        .unwrap_or_default();
    items.sort_by(|a, b| {
        let x = a.created_at.as_deref().and_then(ms).unwrap_or(i64::MIN);
        let y = b.created_at.as_deref().and_then(ms).unwrap_or(i64::MIN);
        y.cmp(&x).then_with(|| b.id.cmp(&a.id))
    });
    items
}

/// The detail reply {item: {...}}.
pub fn parse_detail(body: &Value) -> Option<Operation> {
    body.get("item")
        .and_then(|v| serde_json::from_value::<Operation>(v.clone()).ok())
        .filter(|o| !o.id.is_empty())
}

/// The colour of a state badge (a CSS class of the window).
pub fn tone(state: &str) -> &'static str {
    match state {
        "SUCCEEDED" => "success",
        "FAILED" => "failure",
        "UNKNOWN" | "INTERRUPTED" => "warning",
        "APPROVED" | "DISPATCHED" | "ACCEPTED" | "RUNNING" => "progress",
        _ => "neutral",
    }
}

pub fn in_progress(state: &str) -> bool {
    matches!(state, "APPROVED" | "DISPATCHED" | "ACCEPTED" | "RUNNING")
}

pub fn is_final(state: &str) -> bool {
    matches!(
        state,
        "SUCCEEDED" | "FAILED" | "INTERRUPTED" | "NOT_EXECUTED_PROVEN" | "DENIED"
    )
}

pub fn needs_attention(state: &str) -> bool {
    matches!(state, "UNKNOWN" | "INTERRUPTED")
}

pub fn state_text(state: &str) -> String {
    match state {
        "APPROVED" => "Onay alındı".into(),
        "DISPATCHED" => "Gönderildi".into(),
        "ACCEPTED" => "Cihaz aldı".into(),
        "RUNNING" => "Çalışıyor".into(),
        "SUCCEEDED" => "Başarılı".into(),
        "FAILED" => "Başarısız".into(),
        "INTERRUPTED" => "Yarıda kaldı".into(),
        "UNKNOWN" => "Belirsiz".into(),
        "NOT_EXECUTED_PROVEN" => "Çalışmadı".into(),
        "DENIED" => "Reddedildi".into(),
        other => other.to_owned(),
    }
}

/// The warning under an operation (None: nothing to say).
pub fn warning(state: &str) -> Option<&'static str> {
    match state {
        "UNKNOWN" => Some(UNKNOWN_WARNING),
        "INTERRUPTED" => Some(INTERRUPTED_WARNING),
        "NOT_EXECUTED_PROVEN" => Some(NOT_EXECUTED_NOTE),
        _ => None,
    }
}

/// The chips: all, attention (UNKNOWN + INTERRUPTED), running, finished.
pub fn matches_filter(filter: &str, state: &str) -> bool {
    match filter {
        "attention" => needs_attention(state),
        "running" => in_progress(state),
        "finished" => is_final(state),
        _ => true,
    }
}

/// The badge on Onaylar: UNKNOWN / INTERRUPTED operations that moved within the last 24 hours.
pub fn attention_count(items: &[Operation], now_ms: i64) -> usize {
    items
        .iter()
        .filter(|o| needs_attention(&o.state()))
        .filter(|o| {
            o.last_change_ms()
                .is_none_or(|at| now_ms - at <= ATTENTION_WINDOW_MS)
        })
        .count()
}

/// The action's name (the approvals' wording), else the raw kind.
pub fn action_text(kind: &str) -> String {
    match kind {
        "process_exec" => "Komut çalıştır",
        "process_kill" => "İşlemi sonlandır",
        "task_start" => "Arka plan görevi başlat",
        "task_cancel" => "Görevi iptal et",
        "terminal_start" => "Terminal aç",
        "terminal_stop" => "Terminali kapat",
        "terminal_input" => "Terminale yaz",
        "fs_delete" => "Dosya sil",
        "fs_move" => "Dosya taşı",
        "server_cleanup_run" => "Sunucuda yer aç (temizlik)",
        "server_process_signal" => "Sürece sinyal gönder",
        "server_restart_owner" => "Servisi yeniden başlat",
        "service_action" => "Servisi başlat veya durdur",
        "docker_container_action" => "Konteyneri başlat veya durdur",
        "machine_power" => "Yeniden başlat / kapat",
        "scheduled_task_create" => "Zamanlanmış görev oluştur",
        "scheduled_task_update" => "Zamanlanmış görevi düzenle",
        "scheduled_task_delete" => "Zamanlanmış görevi sil",
        "scheduled_task_run_now" => "Zamanlanmış görevi şimdi çalıştır",
        "" => "İşlem",
        other => other,
    }
    .to_owned()
}

/// "web-1", "web-1 (SSH)", or the id's start when the device is gone.
pub fn target_text(op: &Operation) -> String {
    let name = op
        .device_name
        .clone()
        .filter(|n| !n.is_empty())
        .or_else(|| {
            op.device_id
                .as_ref()
                .map(|id| id.chars().take(12).collect())
        })
        .unwrap_or_else(|| "–".into());
    if op.is_ssh() {
        format!("{name} (SSH)")
    } else {
        name
    }
}

/// A time in the list: "14:05" today, "12.12 14:05" otherwise.
pub(crate) fn time_text<Tz: chrono::TimeZone>(value: Option<&str>, zone: &Tz, now_ms: i64) -> String
where
    Tz::Offset: std::fmt::Display,
{
    let Some(t) = value.and_then(|t| DateTime::parse_from_rfc3339(t).ok()) else {
        return "–".into();
    };
    let local = t.with_timezone(zone);
    let today = DateTime::from_timestamp_millis(now_ms)
        .map(|n| n.with_timezone(zone).date_naive() == local.date_naive())
        .unwrap_or(false);
    if today {
        local.format("%H:%M").to_string()
    } else {
        local.format("%d.%m %H:%M").to_string()
    }
}

/// A time in the detail: "12.12.2026 14:05:09".
pub(crate) fn full_time<Tz: chrono::TimeZone>(value: Option<&str>, zone: &Tz) -> String
where
    Tz::Offset: std::fmt::Display,
{
    value
        .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
        .map(|t| {
            t.with_timezone(zone)
                .format("%d.%m.%Y %H:%M:%S")
                .to_string()
        })
        .unwrap_or_else(|| "–".into())
}

/// The stored result as readable JSON, at most MAX_RESULT_CHARS; None when absent or null.
pub fn result_text(value: Option<&Value>) -> Option<String> {
    let text = match value? {
        Value::Null => return None,
        Value::String(s) => s.clone(),
        other => serde_json::to_string_pretty(other).ok()?,
    };
    if text.chars().count() > MAX_RESULT_CHARS {
        let cut: String = text.chars().take(MAX_RESULT_CHARS).collect();
        return Some(format!("{cut}\n… (kısaltıldı)"));
    }
    Some(text)
}

/// GET /api/operations?deviceId=…&limit=…; None for a device id the server would refuse.
pub fn list_path(device_id: Option<&str>) -> Option<String> {
    match device_id.map(str::trim).filter(|d| !d.is_empty()) {
        None => Some(format!("/api/operations?limit={LIST_LIMIT}")),
        Some(id) => {
            let id = id.to_ascii_lowercase();
            valid_device_id(&id)
                .then(|| format!("/api/operations?deviceId={id}&limit={LIST_LIMIT}"))
        }
    }
}

/// A device uuid or an SSH server's "ssh-" + 24 hex (lower case).
pub fn valid_device_id(id: &str) -> bool {
    valid_uuid(id)
        || (id.len() == 28
            && id.starts_with("ssh-")
            && id[4..]
                .chars()
                .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)))
}

pub(crate) fn valid_uuid(id: &str) -> bool {
    id.len() == 36
        && id.char_indices().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                c == '-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}

/// GET /api/operations/{uuid}; None for an id that is not a UUID.
pub fn detail_path(id: &str) -> Option<String> {
    valid_uuid(id).then(|| format!("/api/operations/{}", id.to_ascii_lowercase()))
}

/// The text of a refused read.
pub fn error_text(status: u16, body: &Value) -> String {
    let code = body.get("error").and_then(Value::as_str).unwrap_or("");
    match (status, code) {
        (404, "operation_not_found") => "İşlem bulunamadı.".into(),
        (404, _) => "Bu sunucu işlem listesini henüz desteklemiyor.".into(),
        (400, _) => "İstek geçersiz.".into(),
        _ => ApiError::Http {
            status,
            code: code.to_owned(),
        }
        .message(),
    }
}

/// One row of the list, ready to draw.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: String,
    pub state: String,
    pub state_text: String,
    pub tone: &'static str,
    pub action: String,
    pub summary: String,
    pub target: String,
    pub requested_by: String,
    pub time: String,
    pub warning: Option<&'static str>,
    pub attention: bool,
}

/// How many operations each chip holds.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct Counts {
    pub all: usize,
    pub attention: usize,
    pub running: usize,
    pub finished: usize,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ListView {
    pub filter: String,
    pub rows: Vec<Row>,
    pub counts: Counts,
    /// The badge on Onaylar (only meaningful for the list of every device).
    pub attention_badge: usize,
}

pub fn row<Tz: chrono::TimeZone>(op: &Operation, zone: &Tz, now_ms: i64) -> Row
where
    Tz::Offset: std::fmt::Display,
{
    let state = op.state();
    Row {
        id: op.id.clone(),
        state_text: state_text(&state),
        tone: tone(&state),
        action: action_text(&op.action_kind),
        summary: op.summary.clone(),
        target: target_text(op),
        requested_by: op.requested_by.clone(),
        time: time_text(op.created_at.as_deref(), zone, now_ms),
        warning: if needs_attention(&state) {
            warning(&state)
        } else {
            None
        },
        attention: needs_attention(&state),
        state,
    }
}

pub fn list_view<Tz: chrono::TimeZone>(
    items: &[Operation],
    filter: &str,
    zone: &Tz,
    now_ms: i64,
) -> ListView
where
    Tz::Offset: std::fmt::Display,
{
    let filter = match filter {
        "attention" | "running" | "finished" => filter,
        _ => "all",
    };
    let count = |f: &str| {
        items
            .iter()
            .filter(|o| matches_filter(f, &o.state()))
            .count()
    };
    ListView {
        filter: filter.to_owned(),
        rows: items
            .iter()
            .filter(|o| matches_filter(filter, &o.state()))
            .map(|o| row(o, zone, now_ms))
            .collect(),
        counts: Counts {
            all: items.len(),
            attention: count("attention"),
            running: count("running"),
            finished: count("finished"),
        },
        attention_badge: attention_count(items, now_ms),
    }
}

/// One label / value line of the detail.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Field {
    pub label: &'static str,
    pub value: String,
    pub mono: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DetailView {
    pub id: String,
    pub state: String,
    pub state_text: String,
    pub tone: &'static str,
    pub action: String,
    pub warning: Option<&'static str>,
    pub attention: bool,
    pub fields: Vec<Field>,
    pub message: Option<String>,
    pub result: Option<String>,
}

pub fn detail_view<Tz: chrono::TimeZone>(op: &Operation, zone: &Tz) -> DetailView
where
    Tz::Offset: std::fmt::Display,
{
    let state = op.state();
    let field = |label: &'static str, value: String, mono: bool| Field { label, value, mono };
    let mut fields = vec![
        field("Cihaz", target_text(op), false),
        field("İşlem", op.action_kind.clone(), true),
        field("Özet", op.summary.clone(), true),
        field("Durum", state_text(&state), false),
    ];
    if let Some(e) = op.error.as_ref().filter(|e| !e.is_empty()) {
        fields.push(field("Hata", e.clone(), false));
    }
    let requested = if op.requested_by.is_empty() {
        "–".to_owned()
    } else {
        op.requested_by.clone()
    };
    fields.extend([
        field("İsteyen", requested, false),
        field(
            "Oluşturuldu",
            full_time(op.created_at.as_deref(), zone),
            false,
        ),
        field(
            "Güncellendi",
            full_time(op.updated_at.as_deref(), zone),
            false,
        ),
        field("Bitiş", full_time(op.finished_at.as_deref(), zone), false),
        field("İşlem kimliği", op.id.clone(), true),
    ]);
    DetailView {
        id: op.id.clone(),
        state_text: state_text(&state),
        tone: tone(&state),
        action: action_text(&op.action_kind),
        warning: warning(&state),
        attention: needs_attention(&state),
        fields,
        message: op.message.clone().filter(|m| !m.is_empty()),
        result: result_text(op.result.as_ref()),
        state,
    }
}

async fn get(app: &tauri::AppHandle, path: &str) -> Result<Value, String> {
    let (api, token) = crate::session(app)?;
    match api.raw(&token, reqwest::Method::GET, path, None).await {
        Ok((200, body)) if body.is_object() => Ok(body),
        Ok((200, _)) => Err("Sunucudan beklenmeyen yanıt.".into()),
        Ok((status, body)) => Err(error_text(status, &body)),
        Err(e) => Err(e.message()),
    }
}

/// "İşlemler": every device (`device_id` empty) or one device / SSH server, with one chip applied.
#[tauri::command]
pub async fn operations_list(
    app: tauri::AppHandle,
    device_id: Option<String>,
    filter: Option<String>,
) -> Result<ListView, String> {
    let path = list_path(device_id.as_deref()).ok_or("Cihaz bulunamadı.")?;
    let body = get(&app, &path).await?;
    Ok(list_view(
        &parse_list(&body),
        filter.as_deref().unwrap_or("all"),
        &chrono::Local,
        Utc::now().timestamp_millis(),
    ))
}

/// One operation with the server's message and (operator and up) its result.
#[tauri::command]
pub async fn operation_detail(app: tauri::AppHandle, id: String) -> Result<DetailView, String> {
    let path = detail_path(&id).ok_or("İşlem bulunamadı.")?;
    let body = get(&app, &path).await?;
    let op = parse_detail(&body).ok_or("Sunucudan beklenmeyen yanıt.")?;
    Ok(detail_view(&op, &chrono::Local))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::FixedOffset;
    use serde_json::json;

    const DEVICE: &str = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
    const SSH: &str = "ssh-0123456789abcdef01234567";

    fn t(text: &str) -> i64 {
        ms(text).unwrap()
    }

    fn list() -> Value {
        json!({"items": [
            {"id": "0193b0a0-0000-7000-8000-000000000001", "deviceId": DEVICE, "deviceName": "venture",
             "targetKind": "agent", "actionKind": "process_kill", "summary": "process_kill: pid 42",
             "state": "SUCCEEDED", "error": null, "requestedBy": "ali@example.com",
             "createdAt": "2026-12-12T10:00:00.000Z", "updatedAt": "2026-12-12T10:00:02.000Z",
             "finishedAt": "2026-12-12T10:00:02.000Z"},
            {"id": "0193b0a0-0000-7000-8000-000000000003", "deviceId": SSH, "deviceName": "db-1",
             "targetKind": "ssh", "actionKind": "service_action", "summary": "service_action: restart nginx",
             "state": "UNKNOWN", "error": "timeout", "requestedBy": "mcp",
             "createdAt": "2026-12-12T11:00:00.000Z", "updatedAt": "2026-12-12T11:01:00.000Z", "finishedAt": null},
            {"id": "0193b0a0-0000-7000-8000-000000000002", "deviceId": DEVICE, "deviceName": null,
             "actionKind": "terminal_input", "summary": "terminal_input: session s1, input 12 bytes",
             "state": "RUNNING", "requestedBy": "ali@example.com",
             "createdAt": "2026-12-12T10:30:00.000Z", "updatedAt": "2026-12-12T10:30:01.000Z", "finishedAt": null},
            {"id": "0193b0a0-0000-7000-8000-000000000004", "deviceId": DEVICE, "actionKind": "fs_delete",
             "summary": "fs_delete: /tmp/x", "state": "INTERRUPTED", "requestedBy": "ali",
             "createdAt": "2026-12-10T08:00:00.000Z", "updatedAt": "2026-12-10T08:00:05.000Z",
             "finishedAt": "2026-12-10T08:00:05.000Z"},
            {"deviceId": DEVICE, "state": "FAILED"},
            "not an object",
            {"id": 7}
        ], "observedAt": "2026-12-12T11:05:00.000Z"})
    }

    #[test]
    fn parses_the_list_newest_first() {
        let items = parse_list(&list());
        let states: Vec<String> = items.iter().map(Operation::state).collect();
        assert_eq!(states, ["UNKNOWN", "RUNNING", "SUCCEEDED", "INTERRUPTED"]);
        assert!(items[0].is_ssh());
        assert_eq!(items[0].error.as_deref(), Some("timeout"));
        assert!(!items[1].is_ssh());
        assert_eq!(items[1].device_name, None);
        assert_eq!(
            items[2].last_change_ms(),
            Some(t("2026-12-12T10:00:02.000Z"))
        );
        assert!(parse_list(&json!({})).is_empty());
        assert!(parse_list(&json!({"items": {}})).is_empty());
        // A lower-case state is read as upper case.
        let lower = parse_list(&json!({"items": [{"id": "a", "state": "succeeded"}]}));
        assert_eq!(lower[0].state(), "SUCCEEDED");
    }

    #[test]
    fn parses_the_detail() {
        let body = json!({"item": {"id": "0193b0a0-0000-7000-8000-000000000001", "deviceId": DEVICE,
            "deviceName": "venture", "targetKind": "agent", "actionKind": "process_exec",
            "summary": "process_exec: command, 12 characters", "state": "SUCCEEDED", "error": null,
            "requestedBy": "ali", "createdAt": "2026-12-12T10:00:00Z", "updatedAt": "2026-12-12T10:00:02Z",
            "finishedAt": "2026-12-12T10:00:02Z", "result": {"exitCode": 0, "stdout": "ok"},
            "message": "The operation succeeded."}});
        let op = parse_detail(&body).unwrap();
        let utc = FixedOffset::east_opt(0).unwrap();
        let v = detail_view(&op, &utc);
        assert_eq!(v.state, "SUCCEEDED");
        assert_eq!(v.state_text, "Başarılı");
        assert_eq!(v.tone, "success");
        assert_eq!(v.action, "Komut çalıştır");
        assert_eq!(v.warning, None);
        assert_eq!(v.message.as_deref(), Some("The operation succeeded."));
        let result = v.result.unwrap();
        assert!(result.contains("\"exitCode\": 0"));
        assert!(result.contains("\"stdout\": \"ok\""));
        let labels: Vec<&str> = v.fields.iter().map(|f| f.label).collect();
        assert_eq!(
            labels,
            [
                "Cihaz",
                "İşlem",
                "Özet",
                "Durum",
                "İsteyen",
                "Oluşturuldu",
                "Güncellendi",
                "Bitiş",
                "İşlem kimliği"
            ]
        );
        assert_eq!(v.fields[5].value, "12.12.2026 10:00:00");
        // A viewer gets no result; an error shows its line.
        let viewer = parse_detail(
            &json!({"item": {"id": "x", "state": "FAILED", "error": "boom", "result": null}}),
        )
        .unwrap();
        let v = detail_view(&viewer, &utc);
        assert_eq!(v.result, None);
        assert!(v
            .fields
            .iter()
            .any(|f| f.label == "Hata" && f.value == "boom"));
        assert_eq!(
            v.fields.iter().find(|f| f.label == "Bitiş").unwrap().value,
            "–"
        );
        assert!(parse_detail(&json!({"error": "operation_not_found"})).is_none());
        // The detail of UNKNOWN warns.
        let unknown = parse_detail(&json!({"item": {"id": "u", "state": "UNKNOWN"}})).unwrap();
        let v = detail_view(&unknown, &utc);
        assert_eq!(v.warning, Some(UNKNOWN_WARNING));
        assert!(v.attention);
    }

    #[test]
    fn state_mapping() {
        assert_eq!(tone("SUCCEEDED"), "success");
        assert_eq!(tone("FAILED"), "failure");
        assert_eq!(tone("UNKNOWN"), "warning");
        assert_eq!(tone("INTERRUPTED"), "warning");
        assert_eq!(tone("NOT_EXECUTED_PROVEN"), "neutral");
        assert_eq!(tone("DENIED"), "neutral");
        for s in ["APPROVED", "DISPATCHED", "ACCEPTED", "RUNNING"] {
            assert_eq!(tone(s), "progress", "{s}");
            assert!(in_progress(s));
            assert!(!is_final(s));
        }
        assert_eq!(tone("SOMETHING_NEW"), "neutral");
        assert_eq!(state_text("UNKNOWN"), "Belirsiz");
        assert_eq!(state_text("NOT_EXECUTED_PROVEN"), "Çalışmadı");
        assert_eq!(state_text("SOMETHING_NEW"), "SOMETHING_NEW");
        assert_eq!(warning("UNKNOWN"), Some(UNKNOWN_WARNING));
        assert_eq!(warning("INTERRUPTED"), Some(INTERRUPTED_WARNING));
        assert_eq!(warning("NOT_EXECUTED_PROVEN"), Some(NOT_EXECUTED_NOTE));
        assert_eq!(warning("SUCCEEDED"), None);
        assert!(!is_final("UNKNOWN"));
        assert!(!in_progress("UNKNOWN"));
        assert!(is_final("INTERRUPTED"));
    }

    #[test]
    fn filters_counts_and_badge() {
        let items = parse_list(&list());
        let utc = FixedOffset::east_opt(0).unwrap();
        let now = t("2026-12-12T12:00:00Z");
        let all = list_view(&items, "all", &utc, now);
        assert_eq!(all.rows.len(), 4);
        assert_eq!(
            all.counts,
            Counts {
                all: 4,
                attention: 2,
                running: 1,
                finished: 2
            }
        );
        // The INTERRUPTED one is two days old: only UNKNOWN counts on the badge.
        assert_eq!(all.attention_badge, 1);
        assert_eq!(attention_count(&items, t("2026-12-10T09:00:00Z")), 2);
        let attention = list_view(&items, "attention", &utc, now);
        let states: Vec<&str> = attention.rows.iter().map(|r| r.state.as_str()).collect();
        assert_eq!(states, ["UNKNOWN", "INTERRUPTED"]);
        assert_eq!(attention.rows[0].warning, Some(UNKNOWN_WARNING));
        assert_eq!(attention.rows[1].warning, Some(INTERRUPTED_WARNING));
        let running = list_view(&items, "running", &utc, now);
        assert_eq!(running.rows.len(), 1);
        assert_eq!(running.rows[0].target, "6f1c2d3e-4a5");
        assert_eq!(running.rows[0].action, "Terminale yaz");
        let finished = list_view(&items, "finished", &utc, now);
        assert_eq!(finished.rows.len(), 2);
        // An odd chip is "all".
        assert_eq!(list_view(&items, "x", &utc, now).filter, "all");
        // The row of the SSH server.
        let r = &all.rows[0];
        assert_eq!(r.target, "db-1 (SSH)");
        assert_eq!(r.time, "11:00");
        assert_eq!(r.tone, "warning");
        assert_eq!(r.state_text, "Belirsiz");
        assert!(r.attention);
        assert_eq!(all.rows[3].time, "10.12 08:00");
        // Goes to the window as camelCase JSON.
        let json = serde_json::to_value(&all).unwrap();
        assert!(json.get("attentionBadge").is_some());
        assert!(json["rows"][0].get("stateText").is_some());
        assert!(json["rows"][0].get("requestedBy").is_some());
    }

    #[test]
    fn result_text_is_bounded() {
        assert_eq!(result_text(None), None);
        assert_eq!(result_text(Some(&Value::Null)), None);
        assert_eq!(result_text(Some(&json!("plain"))).as_deref(), Some("plain"));
        assert_eq!(result_text(Some(&json!(true))).as_deref(), Some("true"));
        let long = result_text(Some(&json!({"text": "a".repeat(40_000)}))).unwrap();
        assert!(long.chars().count() < MAX_RESULT_CHARS + 20);
        assert!(long.ends_with("… (kısaltıldı)"));
    }

    #[test]
    fn paths() {
        assert_eq!(list_path(None).unwrap(), "/api/operations?limit=200");
        assert_eq!(list_path(Some("")).unwrap(), "/api/operations?limit=200");
        assert_eq!(
            list_path(Some(&DEVICE.to_ascii_uppercase())).unwrap(),
            format!("/api/operations?deviceId={DEVICE}&limit=200")
        );
        assert_eq!(
            list_path(Some(SSH)).unwrap(),
            format!("/api/operations?deviceId={SSH}&limit=200")
        );
        assert_eq!(list_path(Some("../x")), None);
        assert_eq!(list_path(Some("ssh-xyz")), None);
        assert_eq!(
            list_path(Some("6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f&x=1")),
            None
        );
        assert_eq!(
            detail_path("0193B0A0-0000-7000-8000-000000000001").unwrap(),
            "/api/operations/0193b0a0-0000-7000-8000-000000000001"
        );
        assert_eq!(detail_path("1;2"), None);
        assert_eq!(detail_path("0193b0a0-0000-7000-8000-00000000000/"), None);
    }

    #[test]
    fn errors() {
        assert_eq!(
            error_text(404, &json!({"error": "operation_not_found"})),
            "İşlem bulunamadı."
        );
        assert_eq!(
            error_text(404, &json!({"error": "not_found"})),
            "Bu sunucu işlem listesini henüz desteklemiyor."
        );
        assert_eq!(
            error_text(400, &json!({"error": "invalid_limit"})),
            "İstek geçersiz."
        );
        assert_eq!(
            error_text(403, &json!({"error": "forbidden"})),
            "Bu işlem için yönetici ya da sahip rolü gerekiyor."
        );
    }
}
