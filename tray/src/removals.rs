//! Onaylar → "Öneriler": the AI's proposals to remove a device record
//! (device_remove_propose, docs/DEVICE_IDENTITY.md). An AI may only propose a
//! device that has been offline for a while; nothing is removed until an admin
//! presses "Onayla ve kaldır" here (after a confirmation), and the server checks
//! again that the device is still offline. GET /api/device-removals, POST
//! …/{id}/approve | …/{id}/reject {reason?}. Shown above the remediation list.
//! The logic has unit tests; the Tauri commands are at the end.

use crate::api::ApiError;
use crate::operations::{ms, time_text, valid_uuid};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Mutex;

/// On the first read after sign-in only proposals this young are notified.
const FRESH_MS: i64 = 10 * 60_000;

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Removal {
    pub id: String,
    pub device_id: String,
    pub device_name: Option<String>,
    pub hostname: Option<String>,
    pub platform: Option<String>,
    pub last_seen_at: Option<String>,
    pub reason: String,
    pub created_by: String,
    pub state: String,
    pub created_at: Option<String>,
    pub expires_at: Option<String>,
}

impl Removal {
    pub fn name(&self) -> String {
        self.device_name
            .clone()
            .filter(|n| !n.is_empty())
            .or_else(|| self.hostname.clone().filter(|n| !n.is_empty()))
            .unwrap_or_else(|| "bilinmeyen cihaz".into())
    }

    /// PROPOSED and not past its expiry.
    pub fn is_pending(&self, now_ms: i64) -> bool {
        self.state.eq_ignore_ascii_case("PROPOSED")
            && self
                .expires_at
                .as_deref()
                .and_then(ms)
                .is_none_or(|at| at > now_ms)
    }
}

/// One card of the list.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemovalRow {
    pub id: String,
    pub name: String,
    pub last_seen: String,
    pub reason: String,
    pub created_by: String,
    pub expiry: String,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemovalsView {
    pub rows: Vec<RemovalRow>,
    pub pending: usize,
    /// "Onayla ve kaldır" is shown only to admins and owners (never a button that ends in a 403).
    pub can_approve: bool,
    pub admin_note: Option<String>,
}

/// The items that parse, and whether this person may approve.
pub fn parse_list(body: &Value) -> (Vec<Removal>, bool) {
    let items = body
        .get("items")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|v| serde_json::from_value::<Removal>(v.clone()).ok())
                .filter(|r| valid_uuid(&r.id) && valid_uuid(&r.device_id))
                .collect()
        })
        .unwrap_or_default();
    (
        items,
        body.get("canApprove").and_then(Value::as_bool) == Some(true),
    )
}

/// "Son görülme: 14:30", or "Hiç bağlanmadı".
pub fn last_seen_text<Tz: chrono::TimeZone>(r: &Removal, zone: &Tz, now_ms: i64) -> String
where
    Tz::Offset: std::fmt::Display,
{
    match r.last_seen_at.as_deref() {
        Some(t) if ms(t).is_some() => format!("Son görülme: {}", time_text(Some(t), zone, now_ms)),
        _ => "Hiç bağlanmadı".into(),
    }
}

pub fn list_view<Tz: chrono::TimeZone>(
    items: &[Removal],
    can_approve: bool,
    zone: &Tz,
    now_ms: i64,
) -> RemovalsView
where
    Tz::Offset: std::fmt::Display,
{
    let rows: Vec<RemovalRow> = items
        .iter()
        .filter(|r| r.is_pending(now_ms))
        .map(|r| RemovalRow {
            id: r.id.clone(),
            name: r.name(),
            last_seen: last_seen_text(r, zone, now_ms),
            reason: r.reason.clone(),
            created_by: if r.created_by.is_empty() {
                String::new()
            } else {
                format!("Öneren: {}", r.created_by)
            },
            expiry: format!(
                "Son onay: {}",
                time_text(r.expires_at.as_deref(), zone, now_ms)
            ),
        })
        .collect();
    RemovalsView {
        pending: rows.len(),
        admin_note: (!can_approve && !rows.is_empty())
            .then(|| "Kaldırmayı yalnız yönetici onaylayabilir.".into()),
        rows,
        can_approve,
    }
}

/// New pending proposals since the last read (all young ones on the first read).
pub fn fresh(seen: &mut Option<HashSet<String>>, items: &[Removal], now_ms: i64) -> Vec<Removal> {
    let primed = seen.is_some();
    let known = seen.get_or_insert_with(HashSet::new);
    let mut out = Vec::new();
    for r in items {
        if !known.insert(r.id.clone()) || !r.is_pending(now_ms) {
            continue;
        }
        let young = r
            .created_at
            .as_deref()
            .and_then(ms)
            .is_some_and(|at| now_ms - at <= FRESH_MS);
        if primed || young {
            out.push(r.clone());
        }
    }
    out
}

pub const LIST_PATH: &str = "/api/device-removals";

/// /api/device-removals/{uuid}/approve | /reject; None for an odd id or action.
pub fn action_path(id: &str, action: &str) -> Option<String> {
    (valid_uuid(id) && matches!(action, "approve" | "reject"))
        .then(|| format!("{LIST_PATH}/{}/{action}", id.to_ascii_lowercase()))
}

pub fn error_text(status: u16, body: &Value) -> String {
    let code = body.get("error").and_then(Value::as_str).unwrap_or("");
    match (status, code) {
        (409, "device_online") => "Bu cihaz yeniden bağlandı; kaldırılmadı.".into(),
        (409, "removal_expired") => "Önerinin süresi doldu; cihaz kaldırılmadı.".into(),
        (409, "removal_not_pending") => {
            "Bu öneri artık karar beklemiyor; başka biri karar vermiş olabilir.".into()
        }
        (404, "removal_not_found") => "Öneri bulunamadı.".into(),
        (404, "device_not_found") => "Cihaz bulunamadı.".into(),
        (403, "human_approval_required") => {
            "Bu kararı yalnız uygulamada oturum açmış bir kişi verebilir.".into()
        }
        (403, _) => "Kaldırmayı yalnız yönetici onaylayabilir.".into(),
        (400, _) => "İstek geçersiz.".into(),
        _ => ApiError::Http {
            status,
            code: code.to_owned(),
        }
        .message(),
    }
}

// ---- Tauri commands ----

static SEEN: Mutex<Option<(u64, Option<HashSet<String>>)>> = Mutex::new(None);

fn fingerprint(token: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    token.hash(&mut h);
    h.finish()
}

/// The open proposals. `notify`: the 30-second read of the badge, which also
/// notifies each new proposal (when notifications are on). An older server
/// without the route: an empty list.
#[tauri::command]
pub async fn device_removals_list(
    app: tauri::AppHandle,
    notify: Option<bool>,
) -> Result<RemovalsView, String> {
    let (api, token) = crate::session(&app)?;
    let now = Utc::now().timestamp_millis();
    let body = match api.raw(&token, reqwest::Method::GET, LIST_PATH, None).await {
        Ok((200, body)) if body.is_object() => body,
        Ok((404, body)) if body.get("error").is_none() => json!({ "items": [] }),
        Ok((200, _)) => return Err("Sunucudan beklenmeyen yanıt.".into()),
        Ok((status, body)) => return Err(error_text(status, &body)),
        Err(e) => return Err(e.message()),
    };
    let (items, can_approve) = parse_list(&body);
    if notify == Some(true) {
        let key = fingerprint(&token);
        let new = {
            let mut guard = SEEN.lock().unwrap();
            let mut seen = match guard.take() {
                Some((k, seen)) if k == key => seen,
                _ => None,
            };
            let new = fresh(&mut seen, &items, now);
            *guard = Some((key, seen));
            new
        };
        let on = {
            use tauri::Manager;
            let state = app.state::<crate::AppState>();
            let inner = state.inner.lock().unwrap();
            inner.settings.notifications
        };
        if on {
            for r in new.iter().take(5) {
                crate::notify(
                    &app,
                    &format!(
                        "Yapay zekâ bir cihazın kaldırılmasını öneriyor · {}",
                        r.name()
                    ),
                    &r.reason,
                );
            }
        }
    }
    Ok(list_view(&items, can_approve, &chrono::Local, now))
}

async fn decide(app: &tauri::AppHandle, id: &str, action: &str, body: Value) -> Result<(), String> {
    let path = action_path(id, action).ok_or("Öneri bulunamadı.")?;
    let (api, token) = crate::session(app)?;
    match api
        .raw(&token, reqwest::Method::POST, &path, Some(body))
        .await
    {
        Ok((200, _)) => Ok(()),
        Ok((status, body)) => Err(error_text(status, &body)),
        Err(e) => Err(e.message()),
    }
}

/// "Onayla ve kaldır" (after the window's confirmation): the server revokes the
/// device only if it is still offline.
#[tauri::command]
pub async fn device_removal_approve(app: tauri::AppHandle, id: String) -> Result<String, String> {
    decide(&app, &id, "approve", json!({})).await?;
    {
        use tauri::Manager;
        let state = app.state::<crate::AppState>();
        state.wake.notify_one();
        state.monitor_wake.notify_one();
    }
    Ok("Cihaz kaldırıldı.".into())
}

#[tauri::command]
pub async fn device_removal_reject(
    app: tauri::AppHandle,
    id: String,
    reason: Option<String>,
) -> Result<String, String> {
    let body = match reason.as_deref().and_then(crate::remediations::reason) {
        Some(r) => json!({ "reason": r }),
        None => json!({}),
    };
    decide(&app, &id, "reject", body).await?;
    Ok("Öneri reddedildi; cihaz kaldırılmadı.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-12-13T12:00:00Z";
    const ID: &str = "01939a6e-0000-7000-8000-000000000001";
    const DEV: &str = "7b0c1d2e-0000-4000-8000-000000000001";

    fn now() -> i64 {
        ms(NOW).unwrap()
    }

    fn body() -> Value {
        json!({
            "items": [
                {"id": ID, "deviceId": DEV, "deviceName": "ORHAN-PC", "hostname": "orhan-pc", "platform": "windows",
                 "lastSeenAt": "2026-12-10T12:00:00.000Z", "online": false, "reason": "Old record.",
                 "createdBy": "Claude (oauth:owner)", "state": "PROPOSED", "createdAt": "2026-12-13T11:55:00.000Z",
                 "expiresAt": "2026-12-20T11:55:00.000Z"},
                {"id": "01939a6e-0000-7000-8000-000000000002", "deviceId": DEV, "deviceName": null, "hostname": "old",
                 "lastSeenAt": null, "reason": "x", "state": "REJECTED", "createdAt": "2026-12-01T00:00:00.000Z",
                 "expiresAt": "2026-12-08T00:00:00.000Z"},
                {"id": "not-a-uuid", "deviceId": DEV},
                3
            ],
            "pendingCount": 1,
            "canApprove": true
        })
    }

    #[test]
    fn parses_items_and_who_may_approve() {
        let (items, can) = parse_list(&body());
        assert_eq!(items.len(), 2);
        assert!(can);
        assert_eq!(items[0].name(), "ORHAN-PC");
        assert_eq!(items[1].name(), "old");
        assert!(!parse_list(&json!({"items": []})).1);
    }

    #[test]
    fn the_view_lists_pending_ones_with_last_seen_and_reason() {
        let (items, _) = parse_list(&body());
        let v = list_view(&items, true, &chrono::Utc, now());
        assert_eq!(v.pending, 1);
        assert_eq!(v.rows[0].reason, "Old record.");
        assert!(v.rows[0].last_seen.starts_with("Son görülme: "));
        assert_eq!(v.rows[0].created_by, "Öneren: Claude (oauth:owner)");
        assert_eq!(v.admin_note, None);
        let viewer = list_view(&items, false, &chrono::Utc, now());
        assert!(!viewer.can_approve);
        assert_eq!(
            viewer.admin_note.as_deref(),
            Some("Kaldırmayı yalnız yönetici onaylayabilir.")
        );
        let never = Removal {
            last_seen_at: None,
            ..items[0].clone()
        };
        assert_eq!(
            last_seen_text(&never, &chrono::Utc, now()),
            "Hiç bağlanmadı"
        );
        // Past its expiry: no longer listed.
        let later = ms("2026-12-21T00:00:00Z").unwrap();
        assert!(list_view(&items, true, &chrono::Utc, later).rows.is_empty());
    }

    #[test]
    fn notifies_each_new_proposal_once() {
        let (items, _) = parse_list(&body());
        let mut seen = None;
        assert_eq!(fresh(&mut seen, &items, now()).len(), 1);
        assert!(fresh(&mut seen, &items, now()).is_empty());
        let mut old = items[0].clone();
        old.id = "01939a6e-0000-7000-8000-000000000003".into();
        old.created_at = Some("2026-12-01T00:00:00Z".into());
        assert_eq!(fresh(&mut seen, &[old.clone()], now()).len(), 1);
        // On a first read an old proposal is only remembered.
        let mut first = None;
        assert!(fresh(&mut first, &[old], now()).is_empty());
    }

    #[test]
    fn paths_and_errors() {
        assert_eq!(
            action_path(&ID.to_uppercase(), "approve").as_deref(),
            Some("/api/device-removals/01939a6e-0000-7000-8000-000000000001/approve")
        );
        assert!(action_path(ID, "cancel").is_none());
        assert!(action_path("../x", "reject").is_none());
        assert_eq!(
            error_text(409, &json!({"error": "device_online"})),
            "Bu cihaz yeniden bağlandı; kaldırılmadı."
        );
        assert_eq!(
            error_text(403, &json!({"error": "forbidden"})),
            "Kaldırmayı yalnız yönetici onaylayabilir."
        );
    }
}
