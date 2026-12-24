//! Gateway client. Every call carries the center token; the gateway lets it
//! reach only approvals, autonomous mode, the device list and /api/center/*.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Clone, Debug, Deserialize)]
pub struct Approval {
    pub id: String,
    pub device_id: String,
    pub action_kind: String,
    #[serde(default)]
    pub action: Value,
    pub expires_at: String,
    pub created_at: String,
    /// SSH target requests (Hybrid Access): the server's name; `device_id` is "".
    #[serde(default)]
    pub target_label: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub struct Device {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub platform: Option<String>,
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub trust_level: Option<String>,
    #[serde(default)]
    pub trust_full_until: Option<String>,
    #[serde(default)]
    pub revoked_at: Option<String>,
    #[serde(default)]
    pub agent_version: Option<String>,
    /// A newer agent build is published; None when unknown.
    #[serde(default)]
    pub update_available: Option<bool>,
    /// "installer", "app" or "needs_root".
    #[serde(default)]
    pub update_via: Option<String>,
    /// Set while a remote update runs.
    #[serde(default)]
    pub update_requested_at: Option<String>,
    /// The progress of a remote update (running, or finished in the last
    /// half hour); None when there is nothing to show.
    #[serde(default)]
    pub update: Option<UpdateProgress>,
    /// The agent's operation journal (P6b): "ok" or "corrupt"; None for an
    /// older agent. "corrupt" shows "İşlem günlüğü bozuk" with "Günlüğü sıfırla".
    #[serde(default, alias = "operationJournal")]
    pub operation_journal: Option<String>,
    /// When the device was last connected (RFC 3339); None when never.
    #[serde(default, alias = "lastSeenAt")]
    pub last_seen_at: Option<String>,
    /// An old record of a machine that enrolled again: the newer record's
    /// id (docs/DEVICE_IDENTITY.md). The window shows "Bu cihaz yeniden
    /// kaydedilmiş — eski kayıt" with "Eski kaydı kaldır" instead of updates.
    #[serde(default, alias = "supersededBy")]
    pub superseded_by: Option<String>,
    /// An update request waits for this device, offline for more than 10
    /// minutes ("Çevrimdışı — güncelleme bağlanınca yapılacak").
    #[serde(default, alias = "updateOffline")]
    pub update_offline: bool,
    /// The WECOMMANDER app on that computer came from the Microsoft Store:
    /// `update_available` follows the Store, so "Güncel" reads "Store'da güncel".
    #[serde(default, alias = "appStore")]
    pub app_store: bool,
    /// "online", "booted" (on, no one signed in; docs/DEVICE_PRESENCE.md) or
    /// "offline"; None from older gateways.
    #[serde(default)]
    pub state: Option<String>,
    /// The helper's last presence report; only while booted.
    #[serde(default)]
    pub presence: Option<Presence>,
}

/// How a remote agent update is going, as the gateway reports it under each
/// device (GET /api/devices and GET /api/fleet/health).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateProgress {
    /// waiting_app, starting, downloading, installing, restarting, done, failed.
    pub stage: String,
    pub percent: Option<f64>,
    pub message: Option<String>,
    pub started_at: Option<String>,
    pub updated_at: Option<String>,
    pub from_version: Option<String>,
    pub to_version: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub struct AutonomyItem {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub trust_full_until: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Me {
    pub center_id: String,
    pub name: String,
    pub email: Option<String>,
    pub role: String,
    pub organization_name: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkStart {
    pub request_id: String,
    pub request_secret: String,
    pub approve_url: String,
    pub expires_in_seconds: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkPoll {
    pub status: String,
    #[serde(default)]
    pub center_token: Option<String>,
}

/// Where a request was decided: a Management Center (with its name and kind
/// of computer) or the web panel. `is_self` is this center.
#[derive(Clone, Debug, Deserialize)]
pub struct DecidedVia {
    pub kind: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub platform: Option<String>,
    #[serde(default, rename = "self")]
    pub is_self: bool,
}

/// The outcome of one approval request (GET /api/approval-requests/{id}).
#[derive(Clone, Debug, Deserialize)]
pub struct Outcome {
    pub status: String,
    #[serde(default)]
    pub decided_via: Option<DecidedVia>,
}

/// One AI operation from the audit trail (GET /api/audit/feed). Everything
/// but the ids is kept as the server returns it, for the local log.
#[derive(Clone, Debug, Deserialize)]
pub struct AuditItem {
    pub id: String,
    #[serde(default)]
    pub actor: Value,
    #[serde(default)]
    pub device_id: Option<String>,
    #[serde(default)]
    pub device_name: Option<String>,
    #[serde(default)]
    pub tool: Value,
    #[serde(default)]
    pub risk: Value,
    #[serde(default)]
    pub outcome: Value,
    #[serde(default)]
    pub detail: Value,
    #[serde(default)]
    pub via: Value,
    #[serde(default)]
    pub created_at: String,
}

/// A page of the audit trail, oldest first.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditFeed {
    #[serde(default)]
    pub items: Vec<AuditItem>,
    #[serde(default)]
    pub more: bool,
    /// The workspace the trail belongs to: the local cursor is kept per
    /// server and organization, so a new sign-in does not copy it again.
    #[serde(default)]
    pub organization_id: Option<String>,
}

/// The kind of computer this center runs on, as the gateway stores it.
pub const PLATFORM: &str = if cfg!(windows) {
    "windows"
} else if cfg!(target_os = "macos") {
    "macos"
} else {
    "linux"
};

#[derive(Debug)]
pub enum ApiError {
    /// Token revoked, expired, or the user lost access.
    Unauthorized,
    Http {
        status: u16,
        code: String,
    },
    Network(String),
}

impl ApiError {
    /// Message for the person, in Turkish (the window shows it as is).
    pub fn message(&self) -> String {
        match self {
            ApiError::Unauthorized => "Bağlantı iptal edilmiş ya da süresi dolmuş. Yeniden bağlan.".into(),
            ApiError::Network(detail) => format!("Sunucuya ulaşılamıyor ({detail})."),
            ApiError::Http { code, status } => match code.as_str() {
                "reauthentication_failed" => "Şifre hatalı.".into(),
                "approval_request_expired" => "Bu onay isteğinin süresi dolmuş. Yapay zekâ işlemi yeniden denediğinde yeni bir istek gelir.".into(),
                "approval_request_not_pending" => "Bu istek için zaten karar verilmiş.".into(),
                "approval_request_not_found" => "Onay isteği bulunamadı.".into(),
                "forbidden" => "Bu işlem için yönetici ya da sahip rolü gerekiyor.".into(),
                "center_scope" => "Yönetim Merkezi bu işlemi yapamaz.".into(),
                "rate_limited" => "Çok fazla deneme. Biraz sonra yeniden dene.".into(),
                "update_running" => "Güncelleme zaten sürüyor.".into(),
                "invalid_request" | "validation_error" => "İstek geçersiz.".into(),
                "" => format!("Sunucu hatası (HTTP {status})."),
                other => other.replace('_', " "),
            },
        }
    }
}

#[derive(Clone)]
pub struct Api {
    http: reqwest::Client,
    base: String,
}

impl Api {
    pub fn new(base: &str) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .user_agent(concat!("wecommander-center/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("http client");
        Self {
            http,
            base: base.trim_end_matches('/').to_owned(),
        }
    }

    async fn send(&self, req: reqwest::RequestBuilder) -> Result<Value, ApiError> {
        let response = req.send().await.map_err(|e| ApiError::Network(short(&e)))?;
        let status = response.status();
        let body: Value = response.json().await.unwrap_or(Value::Null);
        if status.as_u16() == 401 {
            return Err(ApiError::Unauthorized);
        }
        if !status.is_success() {
            let code = body
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            return Err(ApiError::Http {
                status: status.as_u16(),
                code,
            });
        }
        Ok(body)
    }

    /// A call whose refusals the caller reads itself (Süreçler, scheduled
    /// tasks): the HTTP status and the JSON body (Null when there is none),
    /// refusals included, so the server's own `error` / `message` text can be
    /// shown. Only a network failure or a 401 is an error.
    pub async fn raw(
        &self,
        token: &str,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<(u16, Value), ApiError> {
        let mut req = self
            .http
            .request(method, format!("{}{}", self.base, path))
            .bearer_auth(token);
        if let Some(body) = body {
            req = req.json(&body);
        }
        let response = req.send().await.map_err(|e| ApiError::Network(short(&e)))?;
        let status = response.status().as_u16();
        let body: Value = response.json().await.unwrap_or(Value::Null);
        if status == 401 {
            return Err(ApiError::Unauthorized);
        }
        Ok((status, body))
    }

    fn get(&self, token: &str, path: &str) -> reqwest::RequestBuilder {
        self.http
            .get(format!("{}{}", self.base, path))
            .bearer_auth(token)
    }

    fn post(&self, token: Option<&str>, path: &str, body: Value) -> reqwest::RequestBuilder {
        let req = self.http.post(format!("{}{}", self.base, path)).json(&body);
        match token {
            Some(token) => req.bearer_auth(token),
            None => req,
        }
    }

    pub async fn link_start(&self, name: &str) -> Result<LinkStart, ApiError> {
        let body = self
            .send(self.post(
                None,
                "/api/center-link/start",
                json!({ "name": name, "platform": PLATFORM }),
            ))
            .await?;
        serde_json::from_value(body).map_err(|e| ApiError::Network(e.to_string()))
    }

    pub async fn link_poll(&self, id: &str, secret: &str) -> Result<LinkPoll, ApiError> {
        let body = self
            .send(self.post(
                None,
                "/api/center-link/poll",
                json!({ "requestId": id, "requestSecret": secret }),
            ))
            .await?;
        serde_json::from_value(body).map_err(|e| ApiError::Network(e.to_string()))
    }

    pub async fn me(&self, token: &str) -> Result<Me, ApiError> {
        let body = self
            .send(self.get(token, &format!("/api/center/me?platform={PLATFORM}")))
            .await?;
        serde_json::from_value(body).map_err(|e| ApiError::Network(e.to_string()))
    }

    async fn items<T: for<'de> Deserialize<'de>>(
        &self,
        token: &str,
        path: &str,
    ) -> Result<Vec<T>, ApiError> {
        let body = self.send(self.get(token, path)).await?;
        serde_json::from_value(body.get("items").cloned().unwrap_or(Value::Array(vec![])))
            .map_err(|e| ApiError::Network(e.to_string()))
    }

    pub async fn pending(&self, token: &str) -> Result<Vec<Approval>, ApiError> {
        self.items(token, "/api/approval-requests?status=pending&limit=100")
            .await
    }

    pub async fn devices(&self, token: &str) -> Result<Vec<Device>, ApiError> {
        let all: Vec<Device> = self.items(token, "/api/devices").await?;
        Ok(all.into_iter().filter(|d| d.revoked_at.is_none()).collect())
    }

    /// İzleme: live health of every device in the account. Generic over the
    /// reply type so the desktop app can share this file without `fleet.rs`.
    pub async fn fleet_health<T: serde::de::DeserializeOwned>(
        &self,
        token: &str,
    ) -> Result<T, ApiError> {
        let body = self.send(self.get(token, "/api/fleet/health")).await?;
        serde_json::from_value(body).map_err(|e| ApiError::Network(e.to_string()))
    }

    /// "Güncelle": asks the gateway to update one device's agent. Returns
    /// the status the gateway answered ("requested" or "started").
    pub async fn update_device(&self, token: &str, id: &str) -> Result<String, ApiError> {
        if !id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') || id.len() != 36 {
            return Err(ApiError::Http {
                status: 404,
                code: "device_not_found".into(),
            });
        }
        let body = self
            .send(self.post(Some(token), &format!("/api/devices/{id}/update"), json!({})))
            .await?;
        Ok(body
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("requested")
            .to_owned())
    }

    /// "Eski kaydı kaldır": revokes an old record of a re-enrolled machine
    /// (the gateway's normal revoke; admins). An app may only revoke a
    /// device that is not connected (409 `device_online`).
    pub async fn revoke_device(&self, token: &str, id: &str) -> Result<(), ApiError> {
        if !id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') || id.len() != 36 {
            return Err(ApiError::Http {
                status: 404,
                code: "device_not_found".into(),
            });
        }
        self.send(self.post(Some(token), &format!("/api/devices/{id}/revoke"), json!({})))
            .await?;
        Ok(())
    }

    /// The desktop app reports its own update (downloading, installing,
    /// restarting, failed). Callers ignore failures: the update goes on.
    pub async fn update_progress(
        &self,
        token: &str,
        id: &str,
        stage: &str,
        percent: Option<u8>,
        message: Option<&str>,
    ) -> Result<(), ApiError> {
        if !id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') || id.len() != 36 {
            return Err(ApiError::Http {
                status: 404,
                code: "device_not_found".into(),
            });
        }
        let mut body = json!({ "stage": stage });
        if let Some(percent) = percent {
            body["percent"] = Value::from(percent.min(100));
        }
        if let Some(message) = message {
            body["message"] = Value::from(message.chars().take(200).collect::<String>());
        }
        let path = format!("/api/devices/{id}/update-progress");
        self.send(
            self.post(Some(token), &path, body)
                .timeout(Duration::from_secs(10)),
        )
        .await
        .map(|_| ())
    }

    /// Canlı Akış: the live AI activity after `after` (long poll: the gateway
    /// answers within ~25 s). Admin or owner only. Generic over the reply type
    /// so the desktop app can share this file.
    pub async fn live_activity<T: serde::de::DeserializeOwned>(
        &self,
        token: &str,
        after: u64,
    ) -> Result<T, ApiError> {
        let req = self
            .get(token, &format!("/api/live/activity?after={after}&wait=1"))
            .timeout(Duration::from_secs(40));
        let body = self.send(req).await?;
        serde_json::from_value(body).map_err(|e| ApiError::Network(e.to_string()))
    }

    pub async fn autonomy(&self, token: &str) -> Result<Vec<AutonomyItem>, ApiError> {
        self.items(token, "/api/trust/autonomy").await
    }

    /// Where and how a request ended, once it left the pending list.
    pub async fn outcome(&self, token: &str, id: &str) -> Result<Outcome, ApiError> {
        if !id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') || id.len() != 36 {
            return Err(ApiError::Http {
                status: 400,
                code: "invalid_request".into(),
            });
        }
        let body = self
            .send(self.get(token, &format!("/api/approval-requests/{id}")))
            .await?;
        serde_json::from_value(body.get("item").cloned().unwrap_or(Value::Null))
            .map_err(|e| ApiError::Network(e.to_string()))
    }

    pub async fn decide(&self, token: &str, id: &str, approve: bool) -> Result<(), ApiError> {
        if !id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') || id.len() != 36 {
            return Err(ApiError::Http {
                status: 400,
                code: "invalid_request".into(),
            });
        }
        let path = format!(
            "/api/approval-requests/{id}/{}",
            if approve { "approve" } else { "deny" }
        );
        self.send(self.post(Some(token), &path, json!({})))
            .await
            .map(|_| ())
    }

    pub async fn set_autonomy(
        &self,
        token: &str,
        enable: bool,
        minutes: Option<u32>,
        device_ids: Option<Vec<String>>,
        password: Option<String>,
    ) -> Result<(), ApiError> {
        let mut body = json!({ "enable": enable });
        if enable {
            body["minutes"] = minutes.map(Value::from).unwrap_or(Value::Null);
            body["currentPassword"] = Value::from(password.unwrap_or_default());
        }
        if let Some(ids) = device_ids {
            body["deviceIds"] = Value::from(ids);
        }
        self.send(self.post(Some(token), "/api/trust/autonomy", body))
            .await
            .map(|_| ())
    }

    /// One-time pairing code (5 minutes) for the agent installer on this computer.
    pub async fn pairing_code(&self, token: &str) -> Result<String, ApiError> {
        let body = self
            .send(self.post(Some(token), "/api/center/pairing-code", json!({})))
            .await?;
        body.get("pairingCode")
            .and_then(Value::as_str)
            .filter(|c| c.len() >= 20)
            .map(str::to_owned)
            .ok_or_else(|| ApiError::Http {
                status: 0,
                code: "no_pairing_code".into(),
            })
    }

    /// The audit trail after `after` (a decimal id), oldest first. Needs the
    /// admin or owner role (403 otherwise).
    pub async fn audit_feed(
        &self,
        token: &str,
        after: &str,
        limit: u32,
    ) -> Result<AuditFeed, ApiError> {
        if after.is_empty() || !after.bytes().all(|b| b.is_ascii_digit()) {
            return Err(ApiError::Http {
                status: 400,
                code: "invalid_request".into(),
            });
        }
        let path = format!(
            "/api/audit/feed?after={after}&limit={}",
            limit.clamp(1, 1000)
        );
        let body = self.send(self.get(token, &path)).await?;
        serde_json::from_value(body).map_err(|e| ApiError::Network(e.to_string()))
    }

    // ---- Hybrid Access H3: this computer as the connector for its shared SSH hosts ----

    /// Replaces the SSH hosts this computer shares with remote AI.
    #[cfg(target_os = "linux")]
    pub async fn connector_publish(&self, token: &str, targets: Value) -> Result<(), ApiError> {
        let req = self
            .http
            .put(format!("{}/api/center/connector/targets", self.base))
            .bearer_auth(token)
            .json(&json!({ "targets": targets }));
        self.send(req).await.map(|_| ())
    }

    /// Long poll (at most 15 s on the gateway) for calls queued for this computer.
    #[cfg(target_os = "linux")]
    pub async fn connector_claim(&self, token: &str, wait_ms: u64) -> Result<Value, ApiError> {
        let path = format!("/api/center/connector/claim?waitMs={}", wait_ms.min(15_000));
        self.send(self.get(token, &path)).await
    }

    #[cfg(target_os = "linux")]
    pub async fn connector_result(
        &self,
        token: &str,
        call_id: &str,
        result: Value,
    ) -> Result<(), ApiError> {
        if !call_id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') || call_id.len() != 36 {
            return Err(ApiError::Http {
                status: 404,
                code: "call_not_found".into(),
            });
        }
        let path = format!("/api/center/connector/calls/{call_id}/result");
        self.send(self.post(Some(token), &path, result))
            .await
            .map(|_| ())
    }

    pub async fn disconnect(&self, token: &str) -> Result<(), ApiError> {
        self.send(self.post(Some(token), "/api/center/disconnect", json!({})))
            .await
            .map(|_| ())
    }
}

fn short(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "zaman aşımı".into()
    } else if error.is_connect() {
        "bağlantı kurulamadı".into()
    } else {
        "ağ hatası".into()
    }
}

/// "macOS'tan onaylandı" for a request this center showed but another center
/// or the web panel decided; None when nothing should be said (decided here,
/// expired, still pending).
pub fn decided_elsewhere(outcome: &Outcome) -> Option<String> {
    let verb = match outcome.status.as_str() {
        "approved" | "consumed" => "onaylandı",
        "denied" => "reddedildi",
        _ => return None,
    };
    let via = outcome.decided_via.as_ref().filter(|v| !v.is_self)?;
    let place = if via.kind == "panel" {
        "Web panelinden".to_owned()
    } else {
        match via.platform.as_deref() {
            Some("macos") => "macOS'tan".to_owned(),
            Some("windows") => "Windows'tan".to_owned(),
            Some("linux") => "Linux'tan".to_owned(),
            _ => match via.name.as_deref().map(str::trim) {
                Some(name) if !name.is_empty() => format!("{name} üzerinden"),
                _ => "Başka bir Yönetim Merkezinden".to_owned(),
            },
        }
    };
    Some(format!("{place} {verb}"))
}

/// What an AI wants to type into a terminal: printable, one line, bounded.
pub fn terminal_input(data_base64: &str) -> String {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let Ok(bytes) = STANDARD.decode(data_base64) else {
        return String::new();
    };
    String::from_utf8_lossy(&bytes)
        .replace("\r\n", "⏎")
        .replace(['\n', '\r'], "⏎")
        .chars()
        .map(|c| if c.is_control() { '·' } else { c })
        .take(300)
        .collect()
}

/// The exact thing an approval allows: the command, path or name.
pub fn summary(action: &Value) -> String {
    if let Some(Value::String(data)) = action.get("dataBase64") {
        return terminal_input(data);
    }
    for key in [
        "command",
        "path",
        "source",
        "name",
        "pid",
        "taskId",
        "sessionId",
    ] {
        match action.get(key) {
            Some(Value::String(text)) if !text.is_empty() => return text.clone(),
            Some(Value::Number(number)) => return format!("{key} {number}"),
            _ => {}
        }
    }
    String::new()
}

/// A pre-sign-in presence report from the WECOMMANDER helper (Windows).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Presence {
    /// When the gateway received the report (RFC 3339).
    pub at: Option<String>,
    /// When the computer started (RFC 3339).
    pub booted_at: Option<String>,
    pub metrics: Option<PresenceMetrics>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PresenceMetrics {
    pub cpu_percent: Option<f64>,
    pub mem_used_bytes: Option<f64>,
    pub mem_total_bytes: Option<f64>,
    pub disks: Vec<PresenceDisk>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PresenceDisk {
    pub mount: String,
    pub used_bytes: f64,
    pub total_bytes: f64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_parses_state_and_presence() {
        let d: Device = serde_json::from_value(serde_json::json!({
            "id": "a", "name": "ofis", "online": false, "state": "booted",
            "presence": {"at": "2026-12-14T10:29:30Z", "bootedAt": null,
                "metrics": {"cpuPercent": 3, "memUsedBytes": 1, "memTotalBytes": 2, "disks": []}}
        }))
        .unwrap();
        assert_eq!(d.state.as_deref(), Some("booted"));
        let p = d.presence.as_ref().unwrap();
        assert_eq!(p.metrics.as_ref().unwrap().cpu_percent, Some(3.0));
        let v = serde_json::to_value(&d).unwrap();
        assert_eq!(v["state"], "booted");
        assert_eq!(v["presence"]["metrics"]["memTotalBytes"], 2.0);
        let old: Device =
            serde_json::from_value(serde_json::json!({"id": "a", "name": "x"})).unwrap();
        assert_eq!(old.state, None);
        assert_eq!(old.presence, None);
    }

    #[test]
    fn terminal_input_and_decided_elsewhere() {
        assert_eq!(
            summary(
                &json!({"kind":"terminal_input","sessionId":"s","dataBase64":"ZWNobyBoaQoHeA=="})
            ),
            "echo hi⏎·x"
        );
        assert_eq!(terminal_input("%%"), "");
        let outcome: Outcome = serde_json::from_value(json!({
            "id": "x", "status": "consumed",
            "decided_via": {"kind":"center","name":"Mac","platform":"macos","self":false}
        }))
        .unwrap();
        assert_eq!(
            decided_elsewhere(&outcome).as_deref(),
            Some("macOS'tan onaylandı")
        );
        let text = |status: &str, via: serde_json::Value| {
            decided_elsewhere(
                &serde_json::from_value(json!({"status": status, "decided_via": via})).unwrap(),
            )
        };
        assert_eq!(
            text("denied", json!({"kind":"panel"})).as_deref(),
            Some("Web panelinden reddedildi")
        );
        assert_eq!(
            text("approved", json!({"kind":"center","name":"Ev"})).as_deref(),
            Some("Ev üzerinden onaylandı")
        );
        assert_eq!(
            text(
                "approved",
                json!({"kind":"center","platform":"linux","self":true})
            ),
            None
        );
        assert_eq!(text("expired", json!(null)), None);
        assert_eq!(
            PLATFORM,
            if cfg!(windows) {
                "windows"
            } else if cfg!(target_os = "macos") {
                "macos"
            } else {
                "linux"
            }
        );
    }

    #[test]
    fn summary_prefers_command_then_path() {
        assert_eq!(
            summary(&json!({"kind":"process_exec","command":"whoami","cwd":"C:\\x"})),
            "whoami"
        );
        assert_eq!(
            summary(&json!({"kind":"fs_delete","path":"/srv/a.txt"})),
            "/srv/a.txt"
        );
        assert_eq!(summary(&json!({"kind":"process_kill","pid":42})), "pid 42");
        assert_eq!(summary(&json!({"kind":"x"})), "");
    }

    #[test]
    fn error_messages_are_turkish_and_specific() {
        let expired = ApiError::Http {
            status: 409,
            code: "approval_request_expired".into(),
        };
        assert!(expired.message().contains("süresi dolmuş"));
        assert_eq!(
            ApiError::Http {
                status: 403,
                code: "reauthentication_failed".into()
            }
            .message(),
            "Şifre hatalı."
        );
        assert!(ApiError::Http {
            status: 500,
            code: String::new()
        }
        .message()
        .contains("500"));
    }

    #[test]
    fn parses_gateway_shapes() {
        let approval: Approval = serde_json::from_value(json!({
            "id":"99413e59-492a-4b60-b53a-9c36d5433112","device_id":"d","requested_by":"token:x",
            "action_kind":"process_exec","action":{"command":"whoami"},"status":"pending",
            "expires_at":"2026-11-07T11:14:18.026Z","created_at":"2026-11-07T11:04:18.026Z"
        }))
        .unwrap();
        assert_eq!(approval.action_kind, "process_exec");
        assert_eq!(approval.target_label, None);
        // SSH target request (Hybrid Access): no device, the server's name.
        let ssh: Approval = serde_json::from_value(json!({
            "id":"99413e59-492a-4b60-b53a-9c36d5433113","device_id":"","action_kind":"process_exec",
            "action":{"command":"uptime"},"status":"pending","target_kind":"ssh",
            "target_id":"ssh-0123456789abcdef01234567","target_label":"Web",
            "expires_at":"2026-11-07T11:14:18.026Z","created_at":"2026-11-07T11:04:18.026Z"
        }))
        .unwrap();
        assert_eq!(ssh.target_label.as_deref(), Some("Web"));
        let device: Device = serde_json::from_value(json!({
            "id":"d","name":"content","platform":"windows","online":true,"trust_level":"standard",
            "trust_full_until":null,"revoked_at":null,"capabilities":{}
        }))
        .unwrap();
        assert!(device.online);
        assert_eq!(device.update_available, None);
        let device: Device = serde_json::from_value(json!({
            "id":"d","name":"venture","platform":"linux","online":true,"agent_version":"1.0.2146",
            "update_available":true,"update_via":"installer","update_requested_at":"2026-12-10T10:00:00.000Z"
        }))
        .unwrap();
        assert_eq!(device.update_available, Some(true));
        assert_eq!(device.update_via.as_deref(), Some("installer"));
        let shown = serde_json::to_value(&device).unwrap();
        assert_eq!(shown["agentVersion"], "1.0.2146");
        assert_eq!(shown["updateRequestedAt"], "2026-12-10T10:00:00.000Z");
        assert!(shown["update"].is_null());
        assert_eq!(shown["appStore"], false);
        let store: Device = serde_json::from_value(json!({
            "id":"w","name":"ORHAN-PC","app_store":true,"update_available":false
        }))
        .unwrap();
        assert!(store.app_store);
        assert_eq!(serde_json::to_value(&store).unwrap()["appStore"], true);
        let device: Device = serde_json::from_value(json!({
            "id":"d","name":"venture","update":{"stage":"downloading","percent":35,"message":null,
              "startedAt":"2026-12-10T10:00:00.000Z","updatedAt":"2026-12-10T10:00:20.000Z",
              "fromVersion":"1.0.2146","toVersion":null}
        }))
        .unwrap();
        let update = device.update.as_ref().unwrap();
        assert_eq!(
            (update.stage.as_str(), update.percent),
            ("downloading", Some(35.0))
        );
        assert_eq!(update.from_version.as_deref(), Some("1.0.2146"));
        let shown = serde_json::to_value(&device).unwrap();
        assert_eq!(shown["update"]["startedAt"], "2026-12-10T10:00:00.000Z");
        let me: Me = serde_json::from_value(json!({
            "centerId":"c","name":"Ofis-PC","email":"a@b.c","role":"owner","organizationName":"WebRising"
        })).unwrap();
        assert_eq!(me.name, "Ofis-PC");
        let feed: AuditFeed = serde_json::from_value(json!({
            "items": [{"id":"123","actor":"token:x","device_id":null,"device_name":null,
                       "tool":"fs_delete","risk":"high","outcome":"denied","detail":{"path":"/a"},
                       "via":null,"created_at":"2026-12-09T10:00:00.000Z"}],
            "more": true, "retentionDays": 90, "organizationId": "org-1"
        }))
        .unwrap();
        assert!(feed.more);
        assert_eq!(feed.organization_id.as_deref(), Some("org-1"));
        assert_eq!(feed.items[0].id, "123");
        assert_eq!(feed.items[0].device_id, None);
    }
}
