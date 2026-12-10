//! Canlı Akış: what the AI is doing right now, one line per tool call.
//!
//! The app long-polls GET /api/live/activity with a cursor while the tab is
//! on screen and sends the window ready-made lines. This module holds the
//! plain logic: the cursor (reset when the gateway restarts) and the line
//! text. Nothing here is written to disk; the local log (Kayıtlar) stays the
//! record of finished operations.
use chrono::{DateTime, Local};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Network error: try again after this.
pub const RETRY_SECS: u64 = 3;
/// Device names are padded (or cut) to this many characters.
pub const DEVICE_WIDTH: usize = 14;

pub const FORBIDDEN: &str = "Canlı Akış için yönetici veya sahip rolü gerekir.";

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LiveItem {
    pub seq: u64,
    pub at: String,
    /// "start", "done" or "event" (an agent update step); other kinds are
    /// shown as plain lines.
    pub kind: String,
    pub call_id: Option<String>,
    pub device_id: Option<String>,
    pub tool: String,
    pub outcome: Option<String>,
    pub risk: Option<String>,
    pub summary: String,
    pub duration_ms: Option<f64>,
    pub actor: String,
    pub via: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LiveResponse {
    pub items: Vec<LiveItem>,
    pub last: u64,
    pub boot_id: String,
}

/// Where the next poll starts.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Cursor {
    pub after: u64,
    pub boot_id: Option<String>,
}

/// What one answer means for the window.
#[derive(Debug, PartialEq)]
pub enum Applied {
    /// New lines (possibly none) to append.
    Lines(Vec<LiveItem>),
    /// The gateway restarted: clear the window and read again from 0.
    Reset,
}

impl Cursor {
    pub fn apply(&mut self, response: LiveResponse) -> Applied {
        match &self.boot_id {
            Some(boot) if *boot != response.boot_id => {
                *self = Cursor::default();
                return Applied::Reset;
            }
            _ => {}
        }
        self.boot_id = Some(response.boot_id);
        let items: Vec<LiveItem> = response
            .items
            .into_iter()
            .filter(|i| i.seq > self.after)
            .collect();
        let newest = items.iter().map(|i| i.seq).max().unwrap_or(0);
        self.after = self.after.max(response.last).max(newest);
        Applied::Lines(items)
    }
}

/// One line for the window: its parts for colouring, and the plain text
/// for "Kopyala".
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveLine {
    pub seq: u64,
    pub device_id: Option<String>,
    /// HH:MM:SS, local time.
    pub time: String,
    /// Padded to DEVICE_WIDTH.
    pub device: String,
    /// ▶ ✓ ✗ ⏸ • ⬇
    pub mark: &'static str,
    /// "start", "ok", "error", "pending", "update" or "muted".
    pub tone: &'static str,
    pub tool: String,
    pub rest: String,
    /// Error or denied: "Sadece hatalar" keeps these.
    pub error: bool,
    pub text: String,
}

/// The device's name from the app's list; else the first 8 characters of
/// its id, or "—".
pub fn device_label(device_id: Option<&str>, names: &HashMap<String, String>) -> String {
    let Some(id) = device_id.filter(|id| !id.is_empty()) else {
        return "—".into();
    };
    names
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(id))
        .map(|(_, name)| name.trim().to_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| id.chars().take(8).collect())
}

/// Cut to `width` characters (… at the end) or padded with spaces.
pub fn pad(text: &str, width: usize) -> String {
    let count = text.chars().count();
    if count > width {
        let mut cut: String = text.chars().take(width.saturating_sub(1)).collect();
        cut.push('…');
        cut
    } else {
        format!("{text}{}", " ".repeat(width - count))
    }
}

/// "HH:MM:SS" in local time; the raw text when it is not a time.
pub fn clock(at: &str) -> String {
    DateTime::parse_from_rfc3339(at)
        .map(|t| t.with_timezone(&Local).format("%H:%M:%S").to_string())
        .unwrap_or_else(|_| at.chars().take(8).collect())
}

fn duration_text(ms: Option<f64>) -> String {
    match ms.filter(|m| m.is_finite() && *m >= 0.0) {
        Some(ms) if ms >= 10_000.0 => format!("{:.0} sn", ms / 1000.0),
        Some(ms) if ms >= 1000.0 => format!("{:.1} sn", ms / 1000.0),
        Some(ms) => format!("{} ms", ms.round()),
        None => String::new(),
    }
}

/// `HH:MM:SS  <device>  ▶ <tool>  <summary>` and the done forms.
pub fn format_line(item: &LiveItem, device: &str, time: String) -> LiveLine {
    let summary = item.summary.trim();
    let outcome = item.outcome.as_deref().unwrap_or("");
    let (mark, tone, rest, error) = match item.kind.as_str() {
        "start" => ("▶", "start", summary.to_owned(), false),
        "event" => event_parts(summary, outcome),
        "done" => match outcome {
            "success" => ("✓", "ok", duration_text(item.duration_ms), false),
            "error" | "denied" => (
                "✗",
                "error",
                if summary.is_empty() {
                    outcome.to_owned()
                } else {
                    format!("{outcome}: {summary}")
                },
                true,
            ),
            "approval_pending" => ("⏸", "pending", "onay bekliyor".to_owned(), false),
            "" => ("•", "muted", String::new(), false),
            other => ("•", "muted", other.replace('_', " "), false),
        },
        // A kind this app does not know yet: a plain line.
        _ => ("•", "muted", summary.to_owned(), false),
    };
    let device = pad(device, DEVICE_WIDTH);
    // An update step reads as its sentence; the tool name says nothing.
    let tool = if item.kind == "event" && !summary.is_empty() {
        String::new()
    } else if item.tool.is_empty() {
        "?".to_owned()
    } else {
        item.tool.clone()
    };
    let body = [tool.as_str(), rest.as_str()]
        .iter()
        .filter(|part| !part.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join("  ");
    let text = format!("{time}  {device}  {mark} {body}");
    LiveLine {
        seq: item.seq,
        device_id: item.device_id.clone(),
        time,
        device,
        mark,
        tone,
        tool,
        rest,
        error,
        text: text.trim_end().to_owned(),
    }
}

/// An agent update step ("event"): ⬇ and the gateway's sentence, green when
/// it finished, red when it failed, blue while it runs.
fn event_parts(summary: &str, outcome: &str) -> (&'static str, &'static str, String, bool) {
    let rest = if summary.is_empty() {
        outcome.replace('_', " ")
    } else {
        summary.to_owned()
    };
    match outcome {
        "success" => ("✓", "ok", rest, false),
        "error" => ("✗", "error", rest, true),
        _ => ("⬇", "update", rest, false),
    }
}

/// The lines for a batch, named from the device list.
pub fn lines(items: &[LiveItem], names: &HashMap<String, String>) -> Vec<LiveLine> {
    items
        .iter()
        .map(|item| {
            format_line(
                item,
                &device_label(item.device_id.as_deref(), names),
                clock(&item.at),
            )
        })
        .collect()
}

/// What the window gets on each answer.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveBatch {
    /// Clear the window first.
    pub reset: bool,
    pub lines: Vec<LiveLine>,
    /// Why reading stopped or failed; None while it works.
    pub error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn item(kind: &str, outcome: Option<&str>) -> LiveItem {
        LiveItem {
            seq: 12,
            at: "2026-12-10T10:00:05.000Z".into(),
            kind: kind.into(),
            device_id: Some("99413e59-492a-4b60-b53a-9c36d5433112".into()),
            tool: "fs_read".into(),
            outcome: outcome.map(str::to_owned),
            summary: "C:\\Users\\x\\file.txt".into(),
            duration_ms: Some(120.0),
            ..LiveItem::default()
        }
    }

    fn line(kind: &str, outcome: Option<&str>) -> LiveLine {
        format_line(&item(kind, outcome), "venture", "13:00:05".into())
    }

    #[test]
    fn parses_the_gateway_answer() {
        let response: LiveResponse = serde_json::from_value(json!({
            "items": [{"seq":12,"at":"2026-12-10T10:00:05.000Z","kind":"done","callId":"c1",
                       "deviceId":"d1","tool":"fs_read","outcome":"success","risk":"low",
                       "summary":"/etc/hosts","durationMs":120,"actor":"token:x","via":null}],
            "last": 12, "bootId": "abc"
        }))
        .unwrap();
        assert_eq!(response.last, 12);
        assert_eq!(response.boot_id, "abc");
        assert_eq!(response.items[0].duration_ms, Some(120.0));
        assert_eq!(response.items[0].call_id.as_deref(), Some("c1"));
    }

    #[test]
    fn formats_each_kind_and_outcome() {
        let start = line("start", None);
        assert_eq!(
            start.text,
            "13:00:05  venture         ▶ fs_read  C:\\Users\\x\\file.txt"
        );
        assert_eq!((start.mark, start.tone, start.error), ("▶", "start", false));
        let ok = line("done", Some("success"));
        assert_eq!(ok.text, "13:00:05  venture         ✓ fs_read  120 ms");
        assert_eq!(ok.tone, "ok");
        let error = line("done", Some("error"));
        assert_eq!(
            error.text,
            "13:00:05  venture         ✗ fs_read  error: C:\\Users\\x\\file.txt"
        );
        assert!(error.error && error.tone == "error");
        let denied = line("done", Some("denied"));
        assert!(denied.error && denied.rest.starts_with("denied: "));
        let pending = line("done", Some("approval_pending"));
        assert_eq!((pending.mark, pending.tone), ("⏸", "pending"));
        assert_eq!(pending.rest, "onay bekliyor");
        let other = line("done", Some("policy_blocked"));
        assert_eq!((other.mark, other.tone, other.error), ("•", "muted", false));
        assert_eq!(other.rest, "policy blocked");
        let mut slow = item("done", Some("success"));
        slow.duration_ms = Some(2345.0);
        assert_eq!(format_line(&slow, "v", "x".into()).rest, "2.3 sn");
        slow.duration_ms = None;
        assert_eq!(
            format_line(&slow, "v", "x".into()).text,
            "x  v               ✓ fs_read"
        );
    }

    #[test]
    fn update_events_and_unknown_kinds() {
        let event = |outcome: &str, summary: &str| {
            let mut i = item("event", Some(outcome));
            i.tool = "agent_update".into();
            i.summary = summary.into();
            i.duration_ms = None;
            format_line(&i, "venture", "13:00:05".into())
        };
        let running = event("downloading", "venture: yeni sürüm indiriliyor · %34");
        assert_eq!(
            running.text,
            "13:00:05  venture         ⬇ venture: yeni sürüm indiriliyor · %34"
        );
        assert_eq!(
            (
                running.mark,
                running.tone,
                running.error,
                running.tool.as_str()
            ),
            ("⬇", "update", false, "")
        );
        let done = event("success", "content: güncellendi (1.0.2146 → 1.0.2153)");
        assert_eq!((done.mark, done.tone, done.error), ("✓", "ok", false));
        assert_eq!(done.rest, "content: güncellendi (1.0.2146 → 1.0.2153)");
        let failed = event("error", "venture: güncelleme başarısız");
        assert_eq!(
            (failed.mark, failed.tone, failed.error),
            ("✗", "error", true)
        );
        // No sentence: the stage, and the tool name is kept.
        let bare = event("waiting_app", "");
        assert_eq!(bare.rest, "waiting app");
        assert_eq!(
            bare.text,
            "13:00:05  venture         ⬇ agent_update  waiting app"
        );
        // The gateway's event line as it arrives.
        let parsed: LiveItem = serde_json::from_value(json!({
            "seq": 40, "at": "2026-12-10T10:00:05.000Z", "kind": "event", "callId": null,
            "deviceId": "d1", "tool": "agent_update", "outcome": "installing",
            "summary": "venture: kuruluyor", "durationMs": null, "actor": "system"
        }))
        .unwrap();
        assert_eq!(format_line(&parsed, "v", "x".into()).tone, "update");
        // A kind this app does not know: a plain line, never a crash.
        let mut odd = item("note", None);
        odd.summary = "bir şey oldu".into();
        let plain = format_line(&odd, "v", "x".into());
        assert_eq!((plain.mark, plain.tone, plain.error), ("•", "muted", false));
        assert_eq!(plain.text, "x  v               • fs_read  bir şey oldu");
        let empty = LiveItem {
            kind: "weird".into(),
            ..LiveItem::default()
        };
        assert_eq!(
            format_line(&empty, "v", "x".into()).text,
            "x  v               • ?"
        );
    }

    #[test]
    fn device_names_pad_and_fall_back() {
        let names = HashMap::from([(
            "99413e59-492a-4b60-b53a-9c36d5433112".to_owned(),
            "venture".to_owned(),
        )]);
        assert_eq!(
            device_label(Some("99413E59-492A-4B60-B53A-9C36D5433112"), &names),
            "venture"
        );
        assert_eq!(
            device_label(Some("73314900-c094-45d9-a488-d169fcca5ae6"), &names),
            "73314900"
        );
        assert_eq!(device_label(None, &names), "—");
        assert_eq!(device_label(Some(""), &names), "—");
        assert_eq!(pad("ab", 4), "ab  ");
        assert_eq!(pad("çok uzun bir ad", 6), "çok u…");
        assert_eq!(pad("tam", 3), "tam");
        assert_eq!(clock("dün"), "dün");
        assert_eq!(clock("2026-12-10T10:00:05.000Z").len(), 8);
        let batch = lines(&[item("start", None)], &names);
        assert_eq!(batch[0].device.trim_end(), "venture");
    }

    #[test]
    fn cursor_follows_last_and_resets_on_a_new_boot() {
        let answer = |seqs: &[u64], last: u64, boot: &str| LiveResponse {
            items: seqs
                .iter()
                .map(|&seq| LiveItem {
                    seq,
                    ..LiveItem::default()
                })
                .collect(),
            last,
            boot_id: boot.into(),
        };
        let mut cursor = Cursor::default();
        assert_eq!(cursor.after, 0);
        let Applied::Lines(first) = cursor.apply(answer(&[1, 2, 3], 3, "a")) else {
            panic!("lines expected");
        };
        assert_eq!(first.len(), 3);
        assert_eq!(cursor.after, 3);
        // An empty answer (the long poll timed out) keeps the cursor.
        assert_eq!(cursor.apply(answer(&[], 3, "a")), Applied::Lines(vec![]));
        assert_eq!(cursor.after, 3);
        // Lines already shown are not shown again.
        let Applied::Lines(next) = cursor.apply(answer(&[3, 4], 4, "a")) else {
            panic!("lines expected");
        };
        assert_eq!(next.iter().map(|i| i.seq).collect::<Vec<_>>(), [4]);
        assert_eq!(cursor.after, 4);
        // The gateway restarted: clear and start over from 0.
        assert_eq!(cursor.apply(answer(&[1], 1, "b")), Applied::Reset);
        assert_eq!(cursor, Cursor::default());
        let Applied::Lines(again) = cursor.apply(answer(&[1], 1, "b")) else {
            panic!("lines expected");
        };
        assert_eq!(again.len(), 1);
        assert_eq!(cursor.boot_id.as_deref(), Some("b"));
    }
}
