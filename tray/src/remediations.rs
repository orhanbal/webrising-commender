//! Onaylar → "Öneriler" (P6b, INF-23): AI remediation proposals. An AI client
//! proposes typed steps (remediation_propose); nothing runs until a person
//! approves exactly those steps here, also on a device with full trust or in
//! autonomous mode. GET /api/remediations, GET /api/remediations/{id}, POST
//! …/approve {stepsHash} | …/reject {reason?} | …/cancel (docs/REMEDIATION.md).
//! The window shows every step before Onayla and sends back the stepsHash of
//! the detail it showed, so the server refuses the approval if the steps are
//! not those. Also here: "Günlüğü sıfırla" for a device whose operation journal
//! is corrupt (POST /api/devices/{id}/operation-journal/reset). The logic has
//! unit tests; the Tauri commands are at the end.

use crate::api::ApiError;
use crate::operations::{full_time, ms, time_text, valid_uuid};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;

/// The list asks for this many (the server allows 1–200).
pub const LIST_LIMIT: u32 = 200;
/// The reason of a rejection (the server allows 500 characters).
pub const MAX_REASON: usize = 500;

/// Under a pending proposal for a person the server does not let approve (an operator).
pub const ADMIN_ONLY: &str = "Öneriyi yalnız yönetici onaylayabilir; siz reddedebilirsiniz.";

pub const APPROVAL_NOTE: &str = "Yalnız bu adımlar, bu sırayla ve bir kez çalışır. Bir adım başarısız olursa çalışma durur; hiçbir şey yeniden denenmez.";

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct StepResult {
    pub state: String,
    pub operation_id: Option<String>,
    pub error: Option<String>,
    pub run_id: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Step {
    pub tool: String,
    pub args: Value,
    pub why: String,
    pub risk: String,
    pub result: Option<StepResult>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct CheckResult {
    pub ok: Option<bool>,
    pub observed: Value,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Check {
    pub kind: String,
    pub args: Value,
    pub expect: String,
    pub result: Option<CheckResult>,
}

/// One proposal as the server sends it (list item or detail). Odd or missing
/// fields never fail the parse of the others.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Proposal {
    pub id: String,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub target_kind: Option<String>,
    pub alert_id: Option<String>,
    pub title: String,
    pub risk: String,
    pub state: String,
    pub created_by: String,
    pub created_at: Option<String>,
    pub expires_at: Option<String>,
    pub decided_by: Option<String>,
    pub finished_at: Option<String>,
    // Detail only.
    pub diagnosis: Option<String>,
    pub steps: Option<Vec<Value>>,
    pub verify: Option<Vec<Value>>,
    pub wait_seconds: Option<i64>,
    pub steps_hash: Option<String>,
    pub decided_at: Option<String>,
    pub decision_reason: Option<String>,
    pub started_at: Option<String>,
    pub updated_at: Option<String>,
    pub error: Option<String>,
    pub message: Option<String>,
}

impl Proposal {
    pub fn is_ssh(&self) -> bool {
        self.target_kind.as_deref() == Some("ssh")
            || self
                .device_id
                .as_deref()
                .is_some_and(|id| id.starts_with("ssh-"))
    }

    pub fn state(&self) -> String {
        if self.state.is_empty() {
            "PROPOSED".into()
        } else {
            self.state.to_ascii_uppercase()
        }
    }

    /// PROPOSED and not past its expiry.
    pub fn is_pending(&self, now_ms: i64) -> bool {
        self.state() == "PROPOSED"
            && self
                .expires_at
                .as_deref()
                .and_then(ms)
                .is_none_or(|at| at > now_ms)
    }

    /// A PROPOSED one past its expiry reads as EXPIRED at once (as on the server).
    pub fn effective_state(&self, now_ms: i64) -> String {
        let state = self.state();
        if state == "PROPOSED" && !self.is_pending(now_ms) {
            "EXPIRED".into()
        } else {
            state
        }
    }

    /// The steps that parse (a step without a tool is left out), with their 0-based index.
    pub fn parsed_steps(&self) -> Vec<(usize, Step)> {
        self.steps
            .iter()
            .flatten()
            .enumerate()
            .filter_map(|(i, v)| {
                serde_json::from_value::<Step>(v.clone())
                    .ok()
                    .filter(|s| !s.tool.is_empty())
                    .map(|s| (i, s))
            })
            .collect()
    }

    pub fn parsed_checks(&self) -> Vec<Check> {
        self.verify
            .iter()
            .flatten()
            .filter_map(|v| serde_json::from_value::<Check>(v.clone()).ok())
            .filter(|c| !c.kind.is_empty())
            .collect()
    }

    /// A lower-case 64-hex stepsHash; None otherwise (Onayla stays off).
    pub fn valid_hash(&self) -> Option<&str> {
        self.steps_hash.as_deref().filter(|h| valid_hash(h))
    }
}

pub fn valid_hash(h: &str) -> bool {
    h.len() == 64
        && h.chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
}

pub fn parse_list(body: &Value, now_ms: i64) -> (Vec<Proposal>, usize) {
    let mut items: Vec<Proposal> = body
        .get("items")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|v| serde_json::from_value::<Proposal>(v.clone()).ok())
                .filter(|p| !p.id.is_empty())
                .collect()
        })
        .unwrap_or_default();
    // Pending first, then newest first.
    items.sort_by(|a, b| {
        let pa = a.is_pending(now_ms);
        let pb = b.is_pending(now_ms);
        let x = a.created_at.as_deref().and_then(ms).unwrap_or(i64::MIN);
        let y = b.created_at.as_deref().and_then(ms).unwrap_or(i64::MIN);
        pb.cmp(&pa)
            .then_with(|| y.cmp(&x))
            .then_with(|| b.id.cmp(&a.id))
    });
    let pending = body
        .get("pendingCount")
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or_else(|| items.iter().filter(|p| p.is_pending(now_ms)).count());
    (items, pending)
}

/// `canApprove` of the list and the detail: whether this person may approve (admin, in the app).
/// Only an explicit false hides Onayla; an older server sends none, so nothing regresses.
pub fn can_approve_flag(body: &Value) -> bool {
    body.get("canApprove").and_then(Value::as_bool) != Some(false)
}

pub fn parse_detail(body: &Value) -> Option<Proposal> {
    body.get("item")
        .and_then(|v| serde_json::from_value::<Proposal>(v.clone()).ok())
        .filter(|p| !p.id.is_empty())
}

// ---- texts ----

/// The colour of a badge: a CSS class of the window ("ok", "danger", "warn", "accent", "progress", "muted").
pub fn tone(state: &str) -> &'static str {
    match state {
        "SUCCEEDED" => "ok",
        "FAILED" => "danger",
        "PARTIAL" | "VERIFY_FAILED" => "warn",
        "PROPOSED" => "accent",
        "APPROVED" | "RUNNING" | "VERIFYING" => "progress",
        _ => "muted",
    }
}

pub fn is_running(state: &str) -> bool {
    matches!(state, "APPROVED" | "RUNNING" | "VERIFYING")
}

pub fn is_final(state: &str) -> bool {
    matches!(
        state,
        "REJECTED" | "EXPIRED" | "CANCELLED" | "SUCCEEDED" | "FAILED" | "PARTIAL" | "VERIFY_FAILED"
    )
}

pub fn state_text(state: &str) -> String {
    match state {
        "PROPOSED" => "Onay bekliyor",
        "APPROVED" => "Onay alındı",
        "REJECTED" => "Reddedildi",
        "EXPIRED" => "Süresi doldu",
        "CANCELLED" => "İptal edildi",
        "RUNNING" => "Çalışıyor",
        "VERIFYING" => "Doğrulanıyor",
        "SUCCEEDED" => "Başarılı",
        "FAILED" => "Başarısız",
        "PARTIAL" => "Kısmen çalıştı",
        "VERIFY_FAILED" => "Doğrulama geçmedi",
        other => other,
    }
    .to_owned()
}

/// What the state means for the person (None: nothing to add).
pub fn warning(state: &str) -> Option<&'static str> {
    match state {
        "PROPOSED" => Some("Sen onaylamadan hiçbir adım çalışmaz; cihaz tam yetkide ya da otonom modda olsa bile."),
        "PARTIAL" => Some("Bazı adımlar çalıştı ya da çalışmış olabilir, sonra çalışma durdu; kalan adımlar çalışmadı. Cihazı kontrol et; hiçbir şey yeniden denenmez."),
        "VERIFY_FAILED" => Some("Adımlar çalıştı ama bir doğrulama geçmedi. Hiçbir şey yeniden denenmez; sonuçlara bak."),
        "FAILED" => Some("Bir adım başarısız oldu ve önceki hiçbir adım başarılı olmadı; kalan adımlar çalışmadı. Hiçbir şey yeniden denenmez."),
        "EXPIRED" => Some("Zamanında onaylanmadı; hiçbir adım çalışmadı."),
        _ => None,
    }
}

/// The banner's class: "danger" (FAILED), "warn" (PARTIAL, VERIFY_FAILED), "info".
pub fn warning_kind(state: &str) -> &'static str {
    match state {
        "FAILED" => "danger",
        "PARTIAL" | "VERIFY_FAILED" => "warn",
        _ => "info",
    }
}

pub fn risk_text(risk: &str) -> String {
    match risk {
        "low" => "Düşük risk",
        "medium" => "Orta risk",
        "high" => "Yüksek risk",
        other => other,
    }
    .to_owned()
}

pub fn risk_tone(risk: &str) -> &'static str {
    match risk {
        "high" => "danger",
        "medium" => "warn",
        _ => "muted",
    }
}

pub fn tool_text(tool: &str) -> String {
    match tool {
        "service_action" => "Servis işlemi",
        "docker_container_action" => "Konteyner işlemi",
        "server_restart_owner" => "Sahip süreci yeniden başlat",
        "server_process_signal" => "Sürece sinyal",
        "server_cleanup_run" => "Sunucu temizliği",
        "process_kill" => "Süreci sonlandır",
        "fs_delete" => "Dosya sil",
        "scheduled_task_run_now" => "Zamanlanmış görevi şimdi çalıştır",
        "machine_power" => "Makineyi yeniden başlat",
        other => other,
    }
    .to_owned()
}

pub fn check_text(kind: &str) -> String {
    match kind {
        "service_active" => "Servis durumu",
        "container_running" => "Konteyner durumu",
        "disk_below" => "Disk doluluğu sınırın altında",
        "endpoint_ok" => "Uç nokta kontrolü",
        "alert_resolved" => "Alarm çözüldü",
        "metric_below" => "Ölçüm sınırın altında",
        other => other,
    }
    .to_owned()
}

pub fn expect_text(expect: &str) -> String {
    match expect {
        "active" | "running" => "çalışıyor",
        "inactive" | "stopped" => "durmuş",
        "below" => "sınırın altında",
        "ok" => "başarılı",
        "resolved" => "çözüldü",
        other => other,
    }
    .to_owned()
}

/// A step's result: an operation state, RUNNING while it runs, or SKIPPED.
pub fn step_state_text(state: &str) -> String {
    if state == "SKIPPED" {
        "Atlandı".into()
    } else {
        crate::operations::state_text(state)
    }
}

pub fn step_tone(state: &str) -> &'static str {
    match crate::operations::tone(state) {
        "success" => "ok",
        "failure" => "danger",
        "warning" => "warn",
        "progress" => "progress",
        _ => "muted",
    }
}

/// A value of the arguments as text; a nested value is compact JSON.
fn value_text(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        other => serde_json::to_string(other).ok(),
    }
}

/// "key: value", sorted by key.
pub fn arg_lines(args: &Value) -> Vec<String> {
    let Some(o) = args.as_object() else {
        return Vec::new();
    };
    let mut keys: Vec<&String> = o.keys().collect();
    keys.sort();
    keys.into_iter()
        .filter_map(|k| value_text(&o[k]).map(|v| format!("{k}: {v}")))
        .collect()
}

pub fn target_text(p: &Proposal) -> String {
    let name = p
        .device_name
        .clone()
        .filter(|n| !n.is_empty())
        .or_else(|| p.device_id.as_ref().map(|id| id.chars().take(12).collect()))
        .unwrap_or_else(|| "–".into());
    if p.is_ssh() {
        format!("{name} (SSH)")
    } else {
        name
    }
}

/// "3 sa", "4 dk 10 sn", "süresi doldu" (the approvals' wording).
pub fn remaining_text(expires_ms: i64, now_ms: i64) -> String {
    let left = (expires_ms - now_ms) / 1000;
    if left <= 0 {
        return "süresi doldu".into();
    }
    if left >= 3600 {
        return format!("{} sa", (left as f64 / 3600.0).round() as i64);
    }
    if left >= 60 {
        format!("{} dk {} sn", left / 60, left % 60)
    } else {
        format!("{left} sn")
    }
}

/// "Adım 2/3" while it runs.
pub fn progress_text(p: &Proposal, steps: &[(usize, Step)]) -> Option<String> {
    if !matches!(p.state().as_str(), "RUNNING" | "APPROVED") || steps.is_empty() {
        return None;
    }
    let done = steps
        .iter()
        .filter(|(_, s)| {
            s.result.as_ref().is_some_and(|r| {
                let st = r.state.to_ascii_uppercase();
                st != "RUNNING" && !crate::operations::in_progress(&st)
            })
        })
        .count();
    Some(format!(
        "Adım {}/{}",
        (done + 1).min(steps.len()),
        steps.len()
    ))
}

/// Approve / reject / cancel need an operator or higher; an unknown role is let through (the server checks).
pub fn can_decide(role: Option<&str>) -> bool {
    !matches!(role, Some("viewer"))
}

/// The reason sent with Reddet: trimmed, at most 500 characters, None when empty.
pub fn reason(raw: &str) -> Option<String> {
    let text = raw.trim();
    (!text.is_empty()).then(|| text.chars().take(MAX_REASON).collect())
}

// ---- paths and errors ----

/// GET /api/remediations, of one device when `device_id` is given (the device card's Öneriler);
/// None for an id the server would refuse.
pub fn list_path(device_id: Option<&str>) -> Option<String> {
    match device_id.map(str::trim).filter(|d| !d.is_empty()) {
        None => Some(format!("/api/remediations?limit={LIST_LIMIT}")),
        Some(id) => {
            let id = id.to_ascii_lowercase();
            crate::operations::valid_device_id(&id)
                .then(|| format!("/api/remediations?deviceId={id}&limit={LIST_LIMIT}"))
        }
    }
}

/// /api/remediations/{uuid}[/approve|/reject|/cancel]; None for an odd id or action.
pub fn detail_path(id: &str, action: Option<&str>) -> Option<String> {
    if !valid_uuid(id) {
        return None;
    }
    let base = format!("/api/remediations/{}", id.to_ascii_lowercase());
    match action {
        None => Some(base),
        Some(a @ ("approve" | "reject" | "cancel")) => Some(format!("{base}/{a}")),
        Some(_) => None,
    }
}

/// POST /api/devices/{uuid}/operation-journal/reset; None for an SSH server or an odd id.
pub fn journal_reset_path(device_id: &str) -> Option<String> {
    valid_uuid(device_id).then(|| {
        format!(
            "/api/devices/{}/operation-journal/reset",
            device_id.to_ascii_lowercase()
        )
    })
}

pub fn error_text(status: u16, body: &Value) -> String {
    let code = body.get("error").and_then(Value::as_str).unwrap_or("");
    match (status, code) {
        (404, "remediation_not_found") => "Öneri bulunamadı.".into(),
        (404, _) => "Bu sunucu düzeltme önerilerini henüz desteklemiyor.".into(),
        (409, "remediation_expired") => "Önerinin süresi doldu; artık onaylanamaz.".into(),
        (409, "remediation_not_pending") => "Bu öneri artık onay beklemiyor.".into(),
        (409, "steps_hash_mismatch") => {
            "Adımlar gördüğünden farklı. Öneriyi yeniden okuyup adımlara tekrar bak.".into()
        }
        (409, "remediation_not_cancellable") => "Bu öneri artık iptal edilemez.".into(),
        (403, "human_approval_required") => {
            "Bu kararı yalnız uygulamada oturum açmış bir kişi verebilir.".into()
        }
        (403, _) => "Bu işlem için operatör ya da daha yüksek bir rol gerekiyor.".into(),
        (400, _) => "İstek geçersiz.".into(),
        _ => ApiError::Http {
            status,
            code: code.to_owned(),
        }
        .message(),
    }
}

pub fn journal_error_text(status: u16, body: &Value) -> String {
    let code = body.get("error").and_then(Value::as_str).unwrap_or("");
    match (status, code) {
        (403, "human_approval_required") => {
            "Bu kararı yalnız uygulamada oturum açmış bir kişi verebilir.".into()
        }
        (403, _) => "Bu işlem için operatör ya da daha yüksek bir rol gerekiyor.".into(),
        (404, "device_not_found") => "Cihaz bulunamadı.".into(),
        (404, _) => "Bu sunucu günlük sıfırlamayı henüz desteklemiyor.".into(),
        (409, "agent_update_required") => {
            "Bu cihazın ajanı günlüğü sıfırlayamıyor; önce ajanı güncelle.".into()
        }
        (409, "device_offline") => "Cihaz çevrimdışı; çevrimiçi olunca yeniden dene.".into(),
        (409, "journal_not_corrupt") => "Günlük zaten sağlam; sıfırlamaya gerek yok.".into(),
        (422, c) if !c.is_empty() => format!(
            "Günlük sıfırlanamadı: {}",
            c.chars().take(200).collect::<String>()
        ),
        _ => ApiError::Http {
            status,
            code: code.to_owned(),
        }
        .message(),
    }
}

// ---- what the window gets ----

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: String,
    pub state: String,
    pub state_text: String,
    pub tone: &'static str,
    pub title: String,
    pub target: String,
    pub risk_text: String,
    pub risk_tone: &'static str,
    pub created_by: String,
    pub time: String,
    /// Pending only: "Onay için kalan süre: 3 sa".
    pub expiry: Option<String>,
    /// PARTIAL / VERIFY_FAILED.
    pub warning: Option<&'static str>,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct Counts {
    pub pending: usize,
    pub running: usize,
    pub finished: usize,
    pub all: usize,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ListView {
    pub filter: String,
    pub rows: Vec<Row>,
    pub counts: Counts,
    /// The count on Onaylar.
    pub pending_badge: usize,
}

pub fn matches_filter(filter: &str, state: &str) -> bool {
    match filter {
        "pending" => state == "PROPOSED",
        "running" => is_running(state),
        "finished" => is_final(state),
        _ => true,
    }
}

pub fn list_view<Tz: chrono::TimeZone>(
    items: &[Proposal],
    pending_badge: usize,
    filter: &str,
    zone: &Tz,
    now_ms: i64,
) -> ListView
where
    Tz::Offset: std::fmt::Display,
{
    let filter = match filter {
        "pending" | "running" | "finished" => filter,
        _ => "all",
    };
    let count = |f: &str| {
        items
            .iter()
            .filter(|p| matches_filter(f, &p.effective_state(now_ms)))
            .count()
    };
    let rows = items
        .iter()
        .filter(|p| matches_filter(filter, &p.effective_state(now_ms)))
        .map(|p| {
            let state = p.effective_state(now_ms);
            Row {
                id: p.id.clone(),
                state_text: state_text(&state),
                tone: tone(&state),
                title: p.title.clone(),
                target: target_text(p),
                risk_text: risk_text(&p.risk),
                risk_tone: risk_tone(&p.risk),
                created_by: p.created_by.clone(),
                time: time_text(p.created_at.as_deref(), zone, now_ms),
                expiry: p
                    .expires_at
                    .as_deref()
                    .and_then(ms)
                    .filter(|_| p.is_pending(now_ms))
                    .map(|at| format!("Onay için kalan süre: {}", remaining_text(at, now_ms))),
                warning: if matches!(state.as_str(), "PARTIAL" | "VERIFY_FAILED") {
                    warning(&state)
                } else {
                    None
                },
                state,
            }
        })
        .collect();
    ListView {
        filter: filter.to_owned(),
        rows,
        counts: Counts {
            pending: count("pending"),
            running: count("running"),
            finished: count("finished"),
            all: items.len(),
        },
        pending_badge,
    }
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Field {
    pub label: &'static str,
    pub value: String,
    pub mono: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StepView {
    pub number: usize,
    pub tool: String,
    pub tool_text: String,
    pub args: Vec<String>,
    pub why: String,
    pub risk_text: String,
    pub risk_tone: &'static str,
    pub result_text: Option<String>,
    pub result_tone: &'static str,
    pub error: Option<String>,
    /// UNKNOWN / INTERRUPTED: it may have run.
    pub warning: Option<&'static str>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CheckView {
    pub text: String,
    pub args: String,
    pub expect: Option<String>,
    /// None until checked.
    pub ok: Option<bool>,
    pub observed: Option<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DetailView {
    pub id: String,
    pub state: String,
    pub state_text: String,
    pub tone: &'static str,
    pub title: String,
    pub risk_text: String,
    pub risk_tone: &'static str,
    pub warning: Option<&'static str>,
    pub warning_kind: &'static str,
    pub fields: Vec<Field>,
    pub alert_id: Option<String>,
    pub diagnosis: Option<String>,
    pub steps: Vec<StepView>,
    pub verify: Vec<CheckView>,
    pub wait_text: Option<String>,
    pub message: Option<String>,
    /// Sent back by Onayla; None when the server did not send a valid one.
    pub steps_hash: Option<String>,
    pub can_approve: bool,
    /// The server says this person may not approve (an operator): Onayla is hidden, Reddet stays.
    pub approve_hidden: bool,
    pub can_reject: bool,
    pub can_cancel: bool,
    /// The person may not decide (viewer) while it waits.
    pub role_note: Option<&'static str>,
    /// Under a pending proposal when Onayla is hidden: only an admin approves.
    pub admin_note: Option<&'static str>,
    /// The confirmation before Onayla: its title and every step, in order.
    pub approval_title: String,
    pub approval_steps: Vec<String>,
    pub approval_note: &'static str,
}

/// `may_approve`: the server's `canApprove` (`can_approve_flag`).
pub fn detail_view<Tz: chrono::TimeZone>(
    p: &Proposal,
    role: Option<&str>,
    may_approve: bool,
    zone: &Tz,
    now_ms: i64,
) -> DetailView
where
    Tz::Offset: std::fmt::Display,
{
    let state = p.effective_state(now_ms);
    let steps = p.parsed_steps();
    let checks = p.parsed_checks();
    let field = |label: &'static str, value: String, mono: bool| Field { label, value, mono };
    let state_line = match progress_text(p, &steps) {
        Some(progress) => format!("{} · {progress}", state_text(&state)),
        None => state_text(&state),
    };
    let mut fields = vec![
        field("Hedef", target_text(p), false),
        field("Durum", state_line, false),
        field(
            "Öneren",
            if p.created_by.is_empty() {
                "–".into()
            } else {
                p.created_by.clone()
            },
            false,
        ),
        field(
            "Oluşturuldu",
            full_time(p.created_at.as_deref(), zone),
            false,
        ),
    ];
    if state == "PROPOSED" {
        if let Some(at) = p.expires_at.as_deref().and_then(ms) {
            fields.push(field(
                "Onay için kalan süre",
                remaining_text(at, now_ms),
                false,
            ));
        }
    }
    fields.push(field(
        "Geçerlilik sonu",
        full_time(p.expires_at.as_deref(), zone),
        false,
    ));
    if let Some(by) = p.decided_by.clone().filter(|s| !s.is_empty()) {
        fields.push(field("Karar veren", by, false));
    }
    if let Some(r) = p.decision_reason.clone().filter(|s| !s.is_empty()) {
        fields.push(field("Gerekçe", r, false));
    }
    if p.started_at.is_some() {
        fields.push(field(
            "Başladı",
            full_time(p.started_at.as_deref(), zone),
            false,
        ));
    }
    if p.finished_at.is_some() {
        fields.push(field(
            "Bitiş",
            full_time(p.finished_at.as_deref(), zone),
            false,
        ));
    }
    if let Some(e) = p.error.clone().filter(|s| !s.is_empty()) {
        fields.push(field("Hata", e, false));
    }
    fields.push(field("Öneri kimliği", p.id.clone(), true));
    let step_views: Vec<StepView> = steps
        .iter()
        .map(|(i, s)| {
            let result = s.result.as_ref().map(|r| r.state.to_ascii_uppercase());
            StepView {
                number: i + 1,
                tool: s.tool.clone(),
                tool_text: tool_text(&s.tool),
                args: arg_lines(&s.args),
                why: s.why.clone(),
                risk_text: risk_text(&s.risk.to_ascii_lowercase()),
                risk_tone: risk_tone(&s.risk.to_ascii_lowercase()),
                result_text: result.as_deref().map(step_state_text),
                result_tone: result.as_deref().map(step_tone).unwrap_or("muted"),
                error: s
                    .result
                    .as_ref()
                    .and_then(|r| r.error.clone())
                    .filter(|e| !e.is_empty()),
                warning: result
                    .as_deref()
                    .filter(|st| crate::operations::needs_attention(st))
                    .and_then(crate::operations::warning),
            }
        })
        .collect();
    let approval_steps = step_views
        .iter()
        .map(|s| {
            if s.args.is_empty() {
                format!("{}. {}", s.number, s.tool_text)
            } else {
                format!("{}. {} — {}", s.number, s.tool_text, s.args.join(" · "))
            }
        })
        .collect();
    let pending = p.is_pending(now_ms);
    let hash = p.valid_hash().map(str::to_owned);
    DetailView {
        id: p.id.clone(),
        state_text: state_text(&state),
        tone: tone(&state),
        title: p.title.clone(),
        risk_text: risk_text(&p.risk),
        risk_tone: risk_tone(&p.risk),
        warning: warning(&state),
        warning_kind: warning_kind(&state),
        fields,
        alert_id: p.alert_id.clone().filter(|s| !s.is_empty()),
        diagnosis: p.diagnosis.clone().filter(|s| !s.is_empty()),
        verify: checks
            .iter()
            .map(|c| CheckView {
                text: check_text(&c.kind),
                args: arg_lines(&c.args).join(" · "),
                expect: (!c.expect.is_empty())
                    .then(|| format!("Beklenen: {}", expect_text(&c.expect))),
                ok: c.result.as_ref().and_then(|r| r.ok),
                observed: c
                    .result
                    .as_ref()
                    .and_then(|r| value_text(&r.observed))
                    .map(|o| format!("Görülen: {o}")),
            })
            .collect(),
        wait_text: p
            .wait_seconds
            .filter(|s| *s > 0 && !checks.is_empty())
            .map(|s| format!("Doğrulamadan önce {s} sn beklenir.")),
        message: p.message.clone().filter(|s| !s.is_empty()),
        can_approve: may_approve
            && pending
            && hash.is_some()
            && !step_views.is_empty()
            && can_decide(role),
        approve_hidden: !may_approve,
        admin_note: (!may_approve && pending && can_decide(role)).then_some(ADMIN_ONLY),
        can_reject: pending && can_decide(role),
        can_cancel: matches!(state.as_str(), "APPROVED" | "RUNNING") && can_decide(role),
        role_note: (state == "PROPOSED" && !can_decide(role))
            .then_some("Önerileri operatör ya da daha yüksek bir rol onaylar."),
        approval_title: format!(
            "Bu {} adım {} üzerinde çalışsın mı?",
            step_views.len(),
            target_text(p)
        ),
        approval_steps,
        approval_note: APPROVAL_NOTE,
        steps_hash: hash,
        steps: step_views,
        state,
    }
}

/// A notification after a read: a new pending proposal, or one seen running that ended.
#[derive(Clone, Debug, PartialEq)]
pub struct Notice {
    pub id: String,
    pub title: String,
    pub body: String,
}

/// `known`: the states of the previous read (empty on the first one: pending ones are announced).
pub fn notices(known: &HashMap<String, String>, items: &[Proposal], now_ms: i64) -> Vec<Notice> {
    items
        .iter()
        .filter_map(|p| {
            let state = p.effective_state(now_ms);
            let before = known.get(&p.id);
            if state == "PROPOSED" && before.is_none() {
                return Some(Notice {
                    id: p.id.clone(),
                    title: format!("Düzeltme önerisi onay bekliyor · {}", target_text(p)),
                    body: p.title.clone(),
                });
            }
            let ended = matches!(
                state.as_str(),
                "SUCCEEDED" | "FAILED" | "PARTIAL" | "VERIFY_FAILED"
            );
            match before {
                Some(b) if ended && *b != state && !is_final(b) => Some(Notice {
                    id: p.id.clone(),
                    title: format!("{} · {}", state_text(&state), target_text(p)),
                    body: p.title.clone(),
                }),
                _ => None,
            }
        })
        .collect()
}

pub fn states(items: &[Proposal], now_ms: i64) -> HashMap<String, String> {
    items
        .iter()
        .map(|p| (p.id.clone(), p.effective_state(now_ms)))
        .collect()
}

// ---- Tauri commands ----

/// The states of the last read of the badge, per signed-in token (a fingerprint, not the token).
static KNOWN: Mutex<Option<(u64, HashMap<String, String>)>> = Mutex::new(None);

fn fingerprint(token: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    token.hash(&mut h);
    h.finish()
}

async fn call(
    app: &tauri::AppHandle,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
    errors: fn(u16, &Value) -> String,
) -> Result<(Value, String), String> {
    let (api, token) = crate::session(app)?;
    match api.raw(&token, method, path, body).await {
        Ok((200, body)) if body.is_object() => Ok((body, token)),
        Ok((200, _)) => Err("Sunucudan beklenmeyen yanıt.".into()),
        Ok((status, body)) => Err(errors(status, &body)),
        Err(e) => Err(e.message()),
    }
}

fn role(app: &tauri::AppHandle) -> Option<String> {
    use tauri::Manager;
    let state = app.state::<crate::AppState>();
    let inner = state.inner.lock().unwrap();
    inner.me.as_ref().map(|m| m.role.clone())
}

fn notifications_on(app: &tauri::AppHandle) -> bool {
    use tauri::Manager;
    let state = app.state::<crate::AppState>();
    let inner = state.inner.lock().unwrap();
    inner.settings.notifications
}

/// "Öneriler" with one chip applied, of one agent device when `device_id` is given (its card).
/// `notify`: the 30-second read of the badge (every device), which also shows a notification
/// for a new pending proposal and for the end of one seen running.
#[tauri::command]
pub async fn remediations_list(
    app: tauri::AppHandle,
    filter: Option<String>,
    notify: Option<bool>,
    device_id: Option<String>,
) -> Result<ListView, String> {
    let path = list_path(device_id.as_deref()).ok_or("Cihaz bulunamadı.")?;
    let one_device = path.contains("deviceId=");
    let (body, token) = call(&app, reqwest::Method::GET, &path, None, error_text).await?;
    let now = Utc::now().timestamp_millis();
    let (items, pending) = parse_list(&body, now);
    // One device's list must not reset the notices' memory of every proposal.
    if notify == Some(true) && !one_device {
        let key = fingerprint(&token);
        let fresh = {
            let mut known = KNOWN.lock().unwrap();
            let previous = match known.take() {
                Some((k, map)) if k == key => map,
                _ => HashMap::new(),
            };
            let fresh = notices(&previous, &items, now);
            *known = Some((key, states(&items, now)));
            fresh
        };
        if notifications_on(&app) {
            for n in fresh.iter().take(5) {
                crate::notify(&app, &n.title, &n.body);
            }
        }
    }
    Ok(list_view(
        &items,
        pending,
        filter.as_deref().unwrap_or("all"),
        &chrono::Local,
        now,
    ))
}

#[tauri::command]
pub async fn remediation_detail(app: tauri::AppHandle, id: String) -> Result<DetailView, String> {
    let path = detail_path(&id, None).ok_or("Öneri bulunamadı.")?;
    let (body, _) = call(&app, reqwest::Method::GET, &path, None, error_text).await?;
    let p = parse_detail(&body).ok_or("Sunucudan beklenmeyen yanıt.")?;
    Ok(detail_view(
        &p,
        role(&app).as_deref(),
        can_approve_flag(&body),
        &chrono::Local,
        Utc::now().timestamp_millis(),
    ))
}

async fn decide(
    app: &tauri::AppHandle,
    id: &str,
    action: &str,
    body: Value,
) -> Result<DetailView, String> {
    let path = detail_path(id, Some(action)).ok_or("Öneri bulunamadı.")?;
    let (body, _) = call(app, reqwest::Method::POST, &path, Some(body), error_text).await?;
    let p = parse_detail(&body).ok_or("Sunucudan beklenmeyen yanıt.")?;
    Ok(detail_view(
        &p,
        role(app).as_deref(),
        can_approve_flag(&body),
        &chrono::Local,
        Utc::now().timestamp_millis(),
    ))
}

/// Onayla: `steps_hash` is the one of the detail the window showed and listed in its confirmation.
#[tauri::command]
pub async fn remediation_approve(
    app: tauri::AppHandle,
    id: String,
    steps_hash: String,
) -> Result<DetailView, String> {
    if !valid_hash(&steps_hash) {
        return Err(error_text(409, &json!({"error": "steps_hash_mismatch"})));
    }
    decide(&app, &id, "approve", json!({ "stepsHash": steps_hash })).await
}

#[tauri::command]
pub async fn remediation_reject(
    app: tauri::AppHandle,
    id: String,
    reason: Option<String>,
) -> Result<DetailView, String> {
    let body = match reason.as_deref().and_then(self::reason) {
        Some(r) => json!({ "reason": r }),
        None => json!({}),
    };
    decide(&app, &id, "reject", body).await
}

#[tauri::command]
pub async fn remediation_cancel(app: tauri::AppHandle, id: String) -> Result<DetailView, String> {
    decide(&app, &id, "cancel", json!({})).await
}

/// "Günlüğü sıfırla" on a device card; the next sync shows the journal as ok.
#[tauri::command]
pub async fn operation_journal_reset(
    app: tauri::AppHandle,
    device_id: String,
) -> Result<String, String> {
    let path = journal_reset_path(&device_id).ok_or("Cihaz bulunamadı.")?;
    call(
        &app,
        reqwest::Method::POST,
        &path,
        Some(json!({})),
        journal_error_text,
    )
    .await?;
    // Read the devices and İzleme again now, so the warning goes.
    {
        use tauri::Manager;
        let state = app.state::<crate::AppState>();
        state.wake.notify_one();
        state.monitor_wake.notify_one();
    }
    Ok("Günlük sıfırlandı.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::FixedOffset;

    const DEVICE: &str = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
    const PENDING: &str = "0193b0a0-0000-7000-8000-0000000000a1";

    fn t(text: &str) -> i64 {
        ms(text).unwrap()
    }

    fn hash() -> String {
        "ab".repeat(32)
    }

    fn list() -> Value {
        json!({"items": [
            {"id": "0193b0a0-0000-7000-8000-0000000000a3", "deviceId": DEVICE, "deviceName": "web-1",
             "targetKind": "agent", "alertId": null, "title": "Old fix", "risk": "low", "state": "SUCCEEDED",
             "createdBy": "claude", "createdAt": "2026-12-12T08:00:00.000Z", "expiresAt": "2026-12-13T08:00:00.000Z",
             "decidedBy": "ali", "finishedAt": "2026-12-12T08:05:00.000Z"},
            {"id": PENDING, "deviceId": DEVICE, "deviceName": "web-1", "targetKind": "agent",
             "alertId": "0193b0a0-0000-7000-8000-0000000000f1", "title": "Restart nginx", "risk": "medium",
             "state": "PROPOSED", "createdBy": "claude", "createdAt": "2026-12-13T09:00:00.000Z",
             "expiresAt": "2026-12-14T09:00:00.000Z", "decidedBy": null, "finishedAt": null},
            {"id": "0193b0a0-0000-7000-8000-0000000000a2", "deviceId": DEVICE, "deviceName": null,
             "title": "Free disk", "risk": "high", "state": "RUNNING", "createdBy": "claude",
             "createdAt": "2026-12-13T09:30:00.000Z", "expiresAt": "2026-12-14T09:30:00.000Z"},
            {"id": "0193b0a0-0000-7000-8000-0000000000a4", "title": "Stale", "risk": "low", "state": "PROPOSED",
             "createdAt": "2026-12-12T07:00:00.000Z", "expiresAt": "2026-12-12T09:00:00.000Z"},
            {"title": "no id", "state": "PROPOSED"},
            "not an object"
        ], "pendingCount": 1, "observedAt": "2026-12-13T10:00:00.000Z"})
    }

    fn detail() -> Value {
        json!({"item": {"id": PENDING, "deviceId": DEVICE, "deviceName": "web-1", "targetKind": "agent",
            "alertId": "0193b0a0-0000-7000-8000-0000000000f1", "title": "Restart nginx", "risk": "medium",
            "state": "PROPOSED", "createdBy": "claude", "createdAt": "2026-12-13T09:00:00.000Z",
            "expiresAt": "2026-12-14T09:00:00.000Z", "decidedBy": null, "finishedAt": null,
            "diagnosis": "nginx is down since 08:55.",
            "steps": [
                {"tool": "service_action", "args": {"unit": "nginx", "action": "restart"}, "why": "It stopped.", "risk": "medium"},
                {"tool": "fs_delete", "args": {"path": "/tmp/x.lock", "recursive": false}, "why": "Stale lock.", "risk": "high"},
                {"args": {}}
            ],
            "verify": [
                {"kind": "service_active", "args": {"unit": "nginx"}, "expect": "active"},
                {"kind": "metric_below", "args": {"metric": "cpu", "value": 90, "samples": 3}, "expect": "below"}
            ],
            "waitSeconds": 30, "stepsHash": hash(), "decidedAt": null, "decisionReason": null,
            "startedAt": null, "updatedAt": "2026-12-13T09:00:00.000Z", "error": null,
            "message": "Waiting for the person to approve in the WECOMMANDER app. Nothing has run."}})
    }

    fn finished() -> Value {
        json!({"ok": true, "item": {"id": PENDING, "deviceId": DEVICE, "deviceName": "web-1",
            "title": "Restart nginx", "risk": "high", "state": "PARTIAL", "createdBy": "claude",
            "expiresAt": "2026-12-14T09:00:00.000Z",
            "steps": [
                {"tool": "service_action", "args": {"unit": "nginx", "action": "restart"}, "why": "a", "risk": "medium",
                 "result": {"state": "SUCCEEDED", "operationId": "0193b0a0-0000-7000-8000-0000000000c1", "error": null}},
                {"tool": "process_kill", "args": {"pid": 42}, "why": "b", "risk": "high",
                 "result": {"state": "UNKNOWN", "operationId": "0193b0a0-0000-7000-8000-0000000000c2", "error": "timeout"}},
                {"tool": "fs_delete", "args": {"path": "/tmp/x"}, "why": "c", "risk": "high",
                 "result": {"state": "SKIPPED", "operationId": null, "error": null}}
            ],
            "verify": [{"kind": "alert_resolved", "args": {"alert_id": "x"}, "expect": "resolved",
                        "result": {"ok": false, "observed": "open"}}],
            "waitSeconds": 0, "stepsHash": hash(), "error": "step 2 ended UNKNOWN"}})
    }

    fn now() -> i64 {
        t("2026-12-13T10:00:00Z")
    }

    #[test]
    fn parses_the_list_pending_first() {
        let (items, pending) = parse_list(&list(), now());
        assert_eq!(pending, 1);
        let titles: Vec<&str> = items.iter().map(|p| p.title.as_str()).collect();
        assert_eq!(titles, ["Restart nginx", "Free disk", "Old fix", "Stale"]);
        assert!(items[0].is_pending(now()));
        assert_eq!(items[3].effective_state(now()), "EXPIRED");
        assert_eq!(target_text(&items[1]), "6f1c2d3e-4a5");
        // Without pendingCount the window counts.
        let (_, counted) = parse_list(
            &json!({"items": [{"id": "a", "state": "PROPOSED"}, {"id": "b", "state": "FAILED"}]}),
            now(),
        );
        assert_eq!(counted, 1);
        assert!(parse_list(&json!({}), now()).0.is_empty());
    }

    #[test]
    fn list_view_chips_and_rows() {
        let (items, pending) = parse_list(&list(), now());
        let utc = FixedOffset::east_opt(0).unwrap();
        let all = list_view(&items, pending, "all", &utc, now());
        assert_eq!(
            all.counts,
            Counts {
                pending: 1,
                running: 1,
                finished: 2,
                all: 4
            }
        );
        assert_eq!(all.pending_badge, 1);
        let r = &all.rows[0];
        assert_eq!(r.state_text, "Onay bekliyor");
        assert_eq!(r.tone, "accent");
        assert_eq!(r.risk_text, "Orta risk");
        assert_eq!(r.time, "09:00");
        assert_eq!(r.expiry.as_deref(), Some("Onay için kalan süre: 23 sa"));
        assert_eq!(all.rows[3].state, "EXPIRED");
        assert_eq!(all.rows[3].expiry, None);
        let running = list_view(&items, pending, "running", &utc, now());
        assert_eq!(running.rows.len(), 1);
        assert_eq!(running.rows[0].tone, "progress");
        assert_eq!(list_view(&items, pending, "x", &utc, now()).filter, "all");
        let json = serde_json::to_value(&all).unwrap();
        assert!(json.get("pendingBadge").is_some());
        assert!(json["rows"][0].get("stateText").is_some());
    }

    #[test]
    fn detail_view_lists_the_steps_and_the_hash() {
        let p = parse_detail(&detail()).unwrap();
        let utc = FixedOffset::east_opt(0).unwrap();
        let v = detail_view(&p, Some("operator"), true, &utc, now());
        assert_eq!(v.state, "PROPOSED");
        assert_eq!(v.steps_hash.as_deref(), Some(hash().as_str()));
        assert!(v.can_approve && v.can_reject && !v.can_cancel);
        // The step without a tool is left out.
        assert_eq!(v.steps.len(), 2);
        assert_eq!(v.steps[0].tool_text, "Servis işlemi");
        assert_eq!(v.steps[0].args, ["action: restart", "unit: nginx"]);
        assert_eq!(v.steps[1].args, ["path: /tmp/x.lock", "recursive: false"]);
        assert_eq!(v.steps[1].risk_text, "Yüksek risk");
        assert_eq!(
            v.approval_steps,
            [
                "1. Servis işlemi — action: restart · unit: nginx",
                "2. Dosya sil — path: /tmp/x.lock · recursive: false"
            ]
        );
        assert_eq!(v.approval_title, "Bu 2 adım web-1 üzerinde çalışsın mı?");
        assert_eq!(v.verify[1].args, "metric: cpu · samples: 3 · value: 90");
        assert_eq!(v.verify[0].expect.as_deref(), Some("Beklenen: çalışıyor"));
        assert_eq!(v.verify[0].ok, None);
        assert_eq!(
            v.wait_text.as_deref(),
            Some("Doğrulamadan önce 30 sn beklenir.")
        );
        assert_eq!(v.diagnosis.as_deref(), Some("nginx is down since 08:55."));
        assert!(v.warning.is_some());
        let labels: Vec<&str> = v.fields.iter().map(|f| f.label).collect();
        assert_eq!(
            labels,
            [
                "Hedef",
                "Durum",
                "Öneren",
                "Oluşturuldu",
                "Onay için kalan süre",
                "Geçerlilik sonu",
                "Öneri kimliği"
            ]
        );
        // A viewer may not decide; after the expiry nobody may.
        let viewer = detail_view(&p, Some("viewer"), true, &utc, now());
        assert!(!viewer.can_approve && !viewer.can_reject);
        assert!(viewer.role_note.is_some());
        let late = detail_view(&p, Some("owner"), true, &utc, t("2026-12-14T09:00:01Z"));
        assert_eq!(late.state, "EXPIRED");
        assert!(!late.can_approve && !late.can_reject);
        // A bad hash keeps Onayla off.
        let mut bad = p.clone();
        bad.steps_hash = Some("XYZ".into());
        let v = detail_view(&bad, None, true, &utc, now());
        assert!(!v.can_approve && v.can_reject);
        assert_eq!(v.steps_hash, None);
    }

    #[test]
    fn detail_view_of_a_partial_run() {
        let p = parse_detail(&finished()).unwrap();
        let utc = FixedOffset::east_opt(0).unwrap();
        let v = detail_view(&p, Some("admin"), true, &utc, now());
        assert_eq!(v.state, "PARTIAL");
        assert_eq!(v.tone, "warn");
        assert_eq!(v.warning_kind, "warn");
        assert!(!v.can_approve && !v.can_reject && !v.can_cancel);
        let results: Vec<Option<&str>> = v.steps.iter().map(|s| s.result_text.as_deref()).collect();
        assert_eq!(
            results,
            [Some("Başarılı"), Some("Belirsiz"), Some("Atlandı")]
        );
        assert_eq!(v.steps[1].result_tone, "warn");
        assert_eq!(v.steps[1].error.as_deref(), Some("timeout"));
        assert_eq!(v.steps[1].warning, Some(crate::operations::UNKNOWN_WARNING));
        assert_eq!(v.steps[0].warning, None);
        assert_eq!(v.verify[0].ok, Some(false));
        assert_eq!(v.verify[0].observed.as_deref(), Some("Görülen: open"));
        assert_eq!(v.wait_text, None);
        assert!(v
            .fields
            .iter()
            .any(|f| f.label == "Hata" && f.value == "step 2 ended UNKNOWN"));
        // Running: İptal and the progress.
        let mut running = p.clone();
        running.state = "RUNNING".into();
        let mut steps = running.steps.clone().unwrap();
        steps[1]["result"] = json!({"state": "RUNNING"});
        steps[2].as_object_mut().unwrap().remove("result");
        running.steps = Some(steps);
        let v = detail_view(&running, Some("operator"), true, &utc, now());
        assert!(v.can_cancel);
        assert_eq!(v.fields[1].value, "Çalışıyor · Adım 2/3");
    }

    #[test]
    fn state_mapping() {
        for s in [
            "PROPOSED",
            "APPROVED",
            "REJECTED",
            "EXPIRED",
            "CANCELLED",
            "RUNNING",
            "VERIFYING",
            "SUCCEEDED",
            "FAILED",
            "PARTIAL",
            "VERIFY_FAILED",
        ] {
            assert_ne!(state_text(s), s, "{s}");
            let chips = ["pending", "running", "finished"]
                .iter()
                .filter(|f| matches_filter(f, s))
                .count();
            assert_eq!(chips, 1, "{s}");
        }
        assert_eq!(tone("SUCCEEDED"), "ok");
        assert_eq!(tone("FAILED"), "danger");
        assert_eq!(tone("VERIFY_FAILED"), "warn");
        assert_eq!(tone("NEW"), "muted");
        assert_eq!(state_text("NEW"), "NEW");
        assert_eq!(tool_text("machine_power"), "Makineyi yeniden başlat");
        assert_eq!(tool_text("custom"), "custom");
        assert_eq!(check_text("endpoint_ok"), "Uç nokta kontrolü");
        assert_eq!(expect_text("stopped"), "durmuş");
        assert_eq!(step_state_text("SKIPPED"), "Atlandı");
        assert_eq!(remaining_text(10_000, 0), "10 sn");
        assert_eq!(remaining_text(130_000, 0), "2 dk 10 sn");
        assert_eq!(remaining_text(0, 5), "süresi doldu");
        assert_eq!(reason("  "), None);
        assert_eq!(reason(" ok ").as_deref(), Some("ok"));
        assert_eq!(reason(&"x".repeat(900)).unwrap().chars().count(), 500);
        assert!(can_decide(None) && can_decide(Some("operator")) && !can_decide(Some("viewer")));
    }

    #[test]
    fn notices_once() {
        let (items, _) = parse_list(&list(), now());
        let first = notices(&HashMap::new(), &items, now());
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].id, PENDING);
        assert_eq!(first[0].title, "Düzeltme önerisi onay bekliyor · web-1");
        let known = states(&items, now());
        assert!(notices(&known, &items, now()).is_empty());
        let mut next = items.clone();
        next[1].state = "PARTIAL".into();
        next[0].state = "APPROVED".into();
        let moved = notices(&known, &next, now());
        assert_eq!(moved.len(), 1);
        assert_eq!(moved[0].title, "Kısmen çalıştı · 6f1c2d3e-4a5");
    }

    #[test]
    fn paths_and_errors() {
        assert_eq!(list_path(None).unwrap(), "/api/remediations?limit=200");
        assert_eq!(
            detail_path(&PENDING.to_ascii_uppercase(), None).unwrap(),
            format!("/api/remediations/{PENDING}")
        );
        assert_eq!(
            detail_path(PENDING, Some("approve")).unwrap(),
            format!("/api/remediations/{PENDING}/approve")
        );
        assert_eq!(detail_path(PENDING, Some("delete")), None);
        assert_eq!(detail_path("../x", None), None);
        assert_eq!(
            journal_reset_path(DEVICE).unwrap(),
            format!("/api/devices/{DEVICE}/operation-journal/reset")
        );
        assert_eq!(journal_reset_path("ssh-0123456789abcdef01234567"), None);
        assert!(valid_hash(&hash()));
        assert!(!valid_hash(&hash().to_ascii_uppercase()));
        assert!(!valid_hash("ab"));
        assert_eq!(
            error_text(409, &json!({"error": "steps_hash_mismatch"})),
            "Adımlar gördüğünden farklı. Öneriyi yeniden okuyup adımlara tekrar bak."
        );
        assert_eq!(
            error_text(403, &json!({"error": "human_approval_required"})),
            "Bu kararı yalnız uygulamada oturum açmış bir kişi verebilir."
        );
        assert_eq!(
            error_text(404, &json!({"error": "not_found"})),
            "Bu sunucu düzeltme önerilerini henüz desteklemiyor."
        );
        assert_eq!(
            journal_error_text(409, &json!({"error": "journal_not_corrupt"})),
            "Günlük zaten sağlam; sıfırlamaya gerek yok."
        );
        assert_eq!(
            journal_error_text(409, &json!({"error": "agent_update_required"})),
            "Bu cihazın ajanı günlüğü sıfırlayamıyor; önce ajanı güncelle."
        );
        assert_eq!(
            journal_error_text(422, &json!({"ok": false, "error": "disk full"})),
            "Günlük sıfırlanamadı: disk full"
        );
    }

    #[test]
    fn journal_field_is_read() {
        let d: crate::api::Device = serde_json::from_value(
            json!({"id": DEVICE, "name": "web-1", "online": true, "operationJournal": "corrupt"}),
        )
        .unwrap();
        assert_eq!(d.operation_journal.as_deref(), Some("corrupt"));
        let out = serde_json::to_value(&d).unwrap();
        assert_eq!(out["operationJournal"], "corrupt");
        let f: crate::fleet::FleetItem = serde_json::from_value(
            json!({"id": DEVICE, "name": "web-1", "operationJournal": "ok"}),
        )
        .unwrap();
        assert_eq!(f.operation_journal.as_deref(), Some("ok"));
        let old: crate::fleet::FleetItem = serde_json::from_value(json!({"id": DEVICE})).unwrap();
        assert_eq!(old.operation_journal, None);
    }

    #[test]
    fn onayla_only_for_who_may_approve() {
        let utc = FixedOffset::east_opt(0).unwrap();
        let mut body = detail();
        // An operator: the server says canApprove false; Onayla is hidden, Reddet stays.
        body["canApprove"] = json!(false);
        assert!(!can_approve_flag(&body));
        let p = parse_detail(&body).unwrap();
        let v = detail_view(&p, Some("operator"), can_approve_flag(&body), &utc, now());
        assert!(!v.can_approve && v.approve_hidden && v.can_reject);
        assert_eq!(v.admin_note, Some(ADMIN_ONLY));
        // An admin.
        body["canApprove"] = json!(true);
        let v = detail_view(&p, Some("admin"), can_approve_flag(&body), &utc, now());
        assert!(v.can_approve && !v.approve_hidden && v.admin_note.is_none());
        // An older gateway sends none: nothing regresses.
        assert!(can_approve_flag(&detail()));
        let v = detail_view(&p, Some("admin"), can_approve_flag(&detail()), &utc, now());
        assert!(v.can_approve && !v.approve_hidden);
    }

    #[test]
    fn device_list_path() {
        assert_eq!(
            list_path(Some(&DEVICE.to_uppercase())).unwrap(),
            format!("/api/remediations?deviceId={DEVICE}&limit=200")
        );
        assert_eq!(
            list_path(Some("ssh-0123456789abcdef01234567")).unwrap(),
            "/api/remediations?deviceId=ssh-0123456789abcdef01234567&limit=200"
        );
        assert_eq!(list_path(Some("../devices")), None);
        assert_eq!(list_path(Some(" ")).unwrap(), "/api/remediations?limit=200");
    }
}
