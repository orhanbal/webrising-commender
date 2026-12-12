//! Yeniden başlat / Kapat on an İzleme card (gateway/src/machine-power.ts):
//!   POST /api/devices/{id}/power      { action, confirmName, delaySeconds } → { ok, operation, data }
//!   POST /api/ssh-targets/{id}/power  (the same; read-only servers are refused)
//! Admins and owners only; typing the exact name and the click are the
//! approval. The fleet items carry `canPower` and `powerOperation`.
use crate::containers::{error_for, Target, BAD_REQUEST};
use chrono::{DateTime, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const MAX_DELAY: u64 = 300;

/// A restart or shutdown the gateway follows: scheduled, went_down, back,
/// failed or timed_out.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PowerOperation {
    pub id: String,
    pub action: String,
    pub state: String,
    pub delay_seconds: Option<u64>,
    pub scheduled_at: Option<String>,
    pub back_at: Option<String>,
    pub boot_time: Option<String>,
    pub error: Option<String>,
}

/// "restart" or "shutdown"; anything else is refused before a request.
pub fn valid_action(action: &str) -> bool {
    matches!(action, "restart" | "shutdown")
}

/// The typed name must be the record's name exactly (case-sensitive;
/// spaces around it ignored).
pub fn confirm_matches(typed: &str, name: &str) -> bool {
    let name = name.trim();
    !name.is_empty() && typed.trim() == name
}

/// Under way: the menu entries wait until it ends.
pub fn pending(op: Option<&PowerOperation>) -> bool {
    matches!(
        op.map(|o| o.state.as_str()),
        Some("scheduled" | "went_down")
    )
}

/// Red: a restart that did not come back, or a shutdown that did not happen.
pub fn critical(op: Option<&PowerOperation>) -> bool {
    matches!(op.map(|o| o.state.as_str()), Some("timed_out" | "failed"))
}

/// The POST body.
pub fn body(action: &str, confirm_name: &str, delay_seconds: u64) -> Value {
    json!({
        "action": action,
        "confirmName": confirm_name.trim(),
        "delaySeconds": delay_seconds.min(MAX_DELAY),
    })
}

/// The card's line: "Yeniden başlatılıyor…", "Geri geldi (açılış 12:03)",
/// "15 dk içinde dönmedi", "Kapatılıyor…", "Kapatıldı", "Kapanmadı"; None
/// when there is nothing to say. The clock is in `zone`.
pub fn state_text<Tz: TimeZone>(op: Option<&PowerOperation>, zone: &Tz) -> Option<String>
where
    Tz::Offset: std::fmt::Display,
{
    let op = op?;
    let shutdown = op.action == "shutdown";
    let text = match op.state.as_str() {
        "scheduled" if shutdown => "Kapatılıyor…".to_owned(),
        "went_down" if shutdown => "Kapatıldı".to_owned(),
        "scheduled" | "went_down" => "Yeniden başlatılıyor…".to_owned(),
        "back" => match clock(op.boot_time.as_deref().or(op.back_at.as_deref()), zone) {
            Some(at) => format!("Geri geldi (açılış {at})"),
            None => "Geri geldi".to_owned(),
        },
        "timed_out" => "15 dk içinde dönmedi".to_owned(),
        "failed" if shutdown => "Kapanmadı".to_owned(),
        "failed" => "Dönmedi".to_owned(),
        _ => return None,
    };
    Some(text)
}

/// "warn" while under way, "ok" when back, "bad" when it did not come back.
pub fn tone(op: Option<&PowerOperation>) -> &'static str {
    if critical(op) {
        "bad"
    } else if op.map(|o| o.state.as_str()) == Some("back") {
        "ok"
    } else {
        "warn"
    }
}

fn clock<Tz: TimeZone>(iso: Option<&str>, zone: &Tz) -> Option<String>
where
    Tz::Offset: std::fmt::Display,
{
    let at = DateTime::parse_from_rfc3339(iso?).ok()?;
    Some(at.with_timezone(zone).format("%H:%M").to_string())
}

/// The refusal in words: the gateway's codes first, then the usual
/// device/SSH answers (containers::error_for).
pub fn error_text(target: &Target, status: u16, body: &Value) -> String {
    let field = |key: &str| body.get(key).and_then(Value::as_str).unwrap_or("");
    let code = if field("code").is_empty() {
        field("error")
    } else {
        field("code")
    };
    match code {
        "confirm_name_mismatch" => "Ad eşleşmedi.".into(),
        "power_pending" => "Bu makinede zaten bir yeniden başlatma veya kapatma sürüyor.".into(),
        "agent_update_required" => "Ajanı güncelle; bu sürüm makineyi yeniden başlatamıyor.".into(),
        "readonly_preset" => "Bu sunucu salt okunur paylaşılıyor.".into(),
        "device_offline" | "connector_offline" => "Makineye şu an ulaşılamıyor.".into(),
        _ => error_for(target, status, body),
    }
}

/// What the window says after the server took it.
pub fn done_text(action: &str) -> String {
    if action == "shutdown" {
        "Kapatma istendi.".into()
    } else {
        "Yeniden başlatma istendi.".into()
    }
}

/// Restarts or shuts down the card's machine (`name`: the card's name, which
/// `confirm_name` must equal). Ok with the sentence to show; Err with the
/// reason in words.
#[tauri::command]
pub async fn machine_power(
    app: tauri::AppHandle,
    id: String,
    kind: Option<String>,
    action: String,
    name: String,
    confirm_name: String,
    delay_seconds: u64,
) -> Result<String, String> {
    let target = Target::parse(kind.as_deref(), &id).ok_or_else(|| BAD_REQUEST.to_owned())?;
    if !valid_action(&action) || delay_seconds > MAX_DELAY {
        return Err(BAD_REQUEST.into());
    }
    // The card's name, typed exactly; the gateway and the machine check it again.
    if !confirm_matches(&confirm_name, &name) {
        return Err("Ad eşleşmedi.".into());
    }
    let (api, token) = crate::session(&app)?;
    match api
        .raw(
            &token,
            reqwest::Method::POST,
            &target.path("/power"),
            Some(body(&action, &confirm_name, delay_seconds)),
        )
        .await
    {
        Ok((200, reply)) if reply.get("ok").and_then(Value::as_bool) != Some(false) => {
            Ok(done_text(&action))
        }
        Ok((status, reply)) => Err(error_text(&target, status, &reply)),
        Err(e) => Err(e.message()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;

    fn op(action: &str, state: &str) -> PowerOperation {
        PowerOperation {
            action: action.into(),
            state: state.into(),
            ..PowerOperation::default()
        }
    }

    #[test]
    fn the_typed_name_must_match_exactly() {
        assert!(confirm_matches("web-1", "web-1"));
        assert!(confirm_matches("  web-1 ", "web-1"));
        assert!(!confirm_matches("Web-1", "web-1"));
        assert!(!confirm_matches("web-", "web-1"));
        assert!(!confirm_matches("", ""));
    }

    #[test]
    fn the_body_carries_the_trimmed_name_and_delay() {
        assert_eq!(
            body("shutdown", " web-1 ", 30),
            json!({"action": "shutdown", "confirmName": "web-1", "delaySeconds": 30})
        );
        assert_eq!(body("restart", "x", 999)["delaySeconds"], 300);
        assert!(valid_action("restart") && valid_action("shutdown") && !valid_action("reboot"));
    }

    #[test]
    fn the_card_says_where_the_operation_is() {
        assert_eq!(state_text(None, &Utc), None);
        assert_eq!(
            state_text(Some(&op("restart", "scheduled")), &Utc).as_deref(),
            Some("Yeniden başlatılıyor…")
        );
        assert_eq!(
            state_text(Some(&op("restart", "went_down")), &Utc).as_deref(),
            Some("Yeniden başlatılıyor…")
        );
        let back = PowerOperation {
            boot_time: Some("2026-12-12T12:03:10.000Z".into()),
            ..op("restart", "back")
        };
        assert_eq!(
            state_text(Some(&back), &Utc).as_deref(),
            Some("Geri geldi (açılış 12:03)")
        );
        assert_eq!(
            state_text(Some(&op("restart", "back")), &Utc).as_deref(),
            Some("Geri geldi")
        );
        assert_eq!(
            state_text(Some(&op("restart", "timed_out")), &Utc).as_deref(),
            Some("15 dk içinde dönmedi")
        );
        assert_eq!(
            state_text(Some(&op("shutdown", "scheduled")), &Utc).as_deref(),
            Some("Kapatılıyor…")
        );
        assert_eq!(
            state_text(Some(&op("shutdown", "went_down")), &Utc).as_deref(),
            Some("Kapatıldı")
        );
        assert_eq!(
            state_text(Some(&op("shutdown", "failed")), &Utc).as_deref(),
            Some("Kapanmadı")
        );
        assert!(critical(Some(&op("restart", "timed_out"))));
        assert!(!critical(Some(&op("shutdown", "went_down"))));
        assert_eq!(tone(Some(&op("restart", "timed_out"))), "bad");
        assert_eq!(tone(Some(&op("restart", "back"))), "ok");
        assert!(
            pending(Some(&op("restart", "went_down"))) && !pending(Some(&op("restart", "back")))
        );
    }

    #[test]
    fn refusals_are_said_plainly() {
        let device = Target::parse(None, "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f").unwrap();
        let ssh = Target::parse(Some("ssh"), "ssh-0123456789abcdef01234567").unwrap();
        assert_eq!(
            error_text(
                &device,
                422,
                &json!({"ok": false, "error": "confirm_name_mismatch"})
            ),
            "Ad eşleşmedi."
        );
        assert_eq!(
            error_text(
                &device,
                409,
                &json!({"ok": false, "error": "power_pending"})
            ),
            "Bu makinede zaten bir yeniden başlatma veya kapatma sürüyor."
        );
        assert_eq!(
            error_text(
                &ssh,
                403,
                &json!({"ok": false, "error": "readonly_preset", "code": "readonly_preset"})
            ),
            "Bu sunucu salt okunur paylaşılıyor."
        );
        assert_eq!(
            error_text(
                &device,
                422,
                &json!({"ok": false, "error": "shutdown.exe başarısız (çıkış 5)"})
            ),
            "shutdown.exe başarısız (çıkış 5)"
        );
        assert_eq!(
            target_path(&ssh),
            "/api/ssh-targets/ssh-0123456789abcdef01234567/power"
        );
        assert_eq!(
            target_path(&device),
            "/api/devices/6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f/power"
        );
    }

    #[test]
    fn the_card_offers_it_only_when_it_can() {
        let item = |extra: Value| -> crate::fleet::FleetItem {
            let mut base = json!({"id": "a", "name": "web-1", "online": true, "status": "online"});
            base.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            serde_json::from_value(base).unwrap()
        };
        let card = crate::fleet::card_for(&item(json!({"canPower": true})), 0.0);
        assert!(card.power_menu && card.power_text.is_none());
        let old = crate::fleet::card_for(&item(json!({})), 0.0);
        assert!(
            !old.power_menu,
            "older gateway, or an SSH server shared read-only"
        );
        let busy = crate::fleet::card_for(
            &item(
                json!({"canPower": true, "powerOperation": {"action": "restart", "state": "scheduled"}}),
            ),
            0.0,
        );
        assert!(!busy.power_menu);
        assert_eq!(busy.power_text.as_deref(), Some("Yeniden başlatılıyor…"));
        let late = crate::fleet::card_for(
            &item(
                json!({"canPower": true, "powerOperation": {"action": "restart", "state": "timed_out"}}),
            ),
            0.0,
        );
        assert_eq!(
            (late.power_text.as_deref(), late.power_tone),
            (Some("15 dk içinde dönmedi"), "bad")
        );
        let card = serde_json::to_value(&late).unwrap();
        assert_eq!(card["powerMenu"], true);
        assert_eq!(card["powerOperation"]["state"], "timed_out");
    }

    fn target_path(target: &Target) -> String {
        target.path("/power")
    }
}
