//! Terminal on a shared SSH server from the WECOMMANDER apps (the İzleme
//! cards' "Terminal" button), through this computer as the connector.
//!
//! The gateway's REST routes `/api/ssh-targets/:id/terminal…` queue
//! `terminal_start`, `terminal_read`, `terminal_input`, `terminal_resize`
//! and `terminal_stop` like any other connector call; this module keeps the
//! SSH connection and its shell open between those calls. The transport is
//! request/response, so the shape is the agent's polling protocol: output is
//! kept in a capped queue that each `terminal_read` drains (optionally
//! waiting a little for new output).
//!
//! These tools are for the apps only. They are not in the MCP tool list
//! (`tools.json`), a local AI client never reaches them, and a remote call
//! needs `app: true`, which the gateway sets only for its app routes (an AI
//! client's arguments never carry it: the gateway rebuilds them). The admin
//! typing in the app is the person, so the gateway marks `terminal_start`
//! and `terminal_input` approved; readonly still refuses both here. The
//! shell runs as the SSH user (no sudo; the person may type it).
//!
//! Sessions are scoped to the requester (`scope`, the gateway's
//! organization and actor), the connector (`center_id`) and the host: a
//! session id from anyone else is "not found". At most
//! [`MAX_PER_HOST`] sessions per host and [`MAX_TOTAL`] in all; a session
//! nobody polled for [`IDLE_SECS`] is closed by the reaper.
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use serde_json::{json, Map, Value};
use tokio::sync::Notify;

use super::tools::{Fail, Origin};
use crate::store::{AiAccess, SavedHost};
use crate::targets::remote_preset;
use crate::time::now_unix;
use crate::AppState;

/// The app-only terminal tools.
pub const TERMINAL_TOOLS: [&str; 5] = [
    "terminal_start",
    "terminal_read",
    "terminal_input",
    "terminal_resize",
    "terminal_stop",
];

/// Most open shells on one server.
pub const MAX_PER_HOST: usize = 4;
/// Most open shells through this computer.
pub const MAX_TOTAL: usize = 8;
/// A session nobody read, typed into or resized for this long is closed.
pub const IDLE_SECS: i64 = 15 * 60;
/// How often the reaper looks.
const REAP_EVERY: Duration = Duration::from_secs(60);
/// Output kept per session until read (the oldest is dropped beyond it).
pub const MAX_BUFFER: usize = 1024 * 1024;
/// Most bytes one `terminal_read` returns.
pub const MAX_READ: usize = 256 * 1024;
pub const DEFAULT_READ: usize = 64 * 1024;
/// Longest wait for new output in one `terminal_read`.
pub const MAX_WAIT_MS: u64 = 2_000;
/// Largest keystroke batch (decoded bytes).
pub const MAX_INPUT: usize = 64 * 1024;

pub fn is_terminal_tool(name: &str) -> bool {
    TERMINAL_TOOLS.contains(&name)
}

/// Whether a terminal call is written to the computer's audit and activity
/// list: only starting and stopping a shell (polls, keystrokes and resizes
/// would flood it).
pub fn recorded(name: &str) -> bool {
    matches!(name, "terminal_start" | "terminal_stop")
}

fn gone() -> Fail {
    Fail::new("session_not_found", "terminal session not found")
}

#[derive(Default)]
struct Output {
    buf: VecDeque<u8>,
    exited: bool,
    exit_code: Option<u32>,
}

impl Output {
    fn push(&mut self, bytes: &[u8]) {
        self.buf.extend(bytes);
        let over = self.buf.len().saturating_sub(MAX_BUFFER);
        if over > 0 {
            self.buf.drain(..over);
        }
    }
}

#[allow(clippy::large_enum_variant)]
enum Io {
    Ssh {
        writer: wc_ssh_core::client::ShellWriter,
        conn: Mutex<Option<wc_ssh_core::client::Connection>>,
        jump: Mutex<Option<Arc<wc_ssh_core::client::Connection>>>,
        pump: Mutex<Option<tokio::task::JoinHandle<()>>>,
    },
    #[cfg(test)]
    Fake {
        written: Mutex<Vec<u8>>,
        size: Mutex<(u32, u32)>,
    },
}

struct Session {
    center_id: String,
    host_id: String,
    scope: String,
    out: Mutex<Output>,
    changed: Notify,
    last_used: AtomicI64,
    io: Io,
}

impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Session")
            .field("host_id", &self.host_id)
            .finish_non_exhaustive()
    }
}

impl Session {
    fn touch(&self, now: i64) {
        self.last_used.store(now, Ordering::Relaxed);
    }

    async fn write(&self, bytes: &[u8]) -> Result<(), Fail> {
        match &self.io {
            Io::Ssh { writer, .. } => writer
                .write(bytes)
                .await
                .map_err(|e| Fail::new("terminal_failed", e.to_string())),
            #[cfg(test)]
            Io::Fake { written, .. } => {
                written.lock().unwrap().extend_from_slice(bytes);
                Ok(())
            }
        }
    }

    async fn resize(&self, cols: u32, rows: u32) -> Result<(), Fail> {
        match &self.io {
            Io::Ssh { writer, .. } => writer
                .resize(cols, rows)
                .await
                .map_err(|e| Fail::new("terminal_failed", e.to_string())),
            #[cfg(test)]
            Io::Fake { size, .. } => {
                *size.lock().unwrap() = (cols, rows);
                Ok(())
            }
        }
    }

    /// Closes the shell and its connection (idempotent).
    #[allow(irrefutable_let_patterns)]
    async fn close(&self) {
        if let Io::Ssh {
            writer,
            conn,
            jump,
            pump,
        } = &self.io
        {
            let _ = writer.close().await;
            let conn = conn.lock().ok().and_then(|mut c| c.take());
            if let Some(conn) = conn {
                let _ = conn.close().await;
            }
            if let Some(task) = pump.lock().ok().and_then(|mut p| p.take()) {
                task.abort();
            }
            drop(jump.lock().ok().and_then(|mut j| j.take()));
        }
        if let Ok(mut out) = self.out.lock() {
            out.exited = true;
        }
        self.changed.notify_waiters();
    }
}

#[derive(Default)]
struct Inner {
    sessions: HashMap<String, Arc<Session>>,
    /// Hosts of shells being opened (counted against the limits).
    pending: Vec<String>,
    reaper: bool,
}

/// The open app shells of this computer.
#[derive(Default)]
pub struct Registry {
    inner: Mutex<Inner>,
}

/// A slot for a shell being opened; given back when dropped.
struct Reservation<'a> {
    registry: &'a Registry,
    host_id: String,
    done: bool,
}

impl std::fmt::Debug for Reservation<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Reservation")
            .field("host_id", &self.host_id)
            .finish_non_exhaustive()
    }
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        if self.done {
            return;
        }
        if let Ok(mut inner) = self.registry.inner.lock() {
            if let Some(i) = inner.pending.iter().position(|h| *h == self.host_id) {
                inner.pending.remove(i);
            }
        }
    }
}

impl Registry {
    pub fn len(&self) -> usize {
        self.inner.lock().map(|i| i.sessions.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn reserve(&self, host_id: &str) -> Result<Reservation<'_>, Fail> {
        let mut inner = self.inner.lock().map_err(|_| Fail::new("busy", "busy"))?;
        let total = inner.sessions.len() + inner.pending.len();
        let on_host = inner
            .sessions
            .values()
            .filter(|s| s.host_id == host_id)
            .count()
            + inner.pending.iter().filter(|h| *h == host_id).count();
        if on_host >= MAX_PER_HOST {
            return Err(Fail::new(
                "too_many_sessions",
                format!(
                    "at most {MAX_PER_HOST} terminals can be open on one server; close one first"
                ),
            ));
        }
        if total >= MAX_TOTAL {
            return Err(Fail::new(
                "too_many_sessions",
                format!("at most {MAX_TOTAL} server terminals can be open through this computer; close one first"),
            ));
        }
        inner.pending.push(host_id.to_owned());
        Ok(Reservation {
            registry: self,
            host_id: host_id.to_owned(),
            done: false,
        })
    }

    /// Adds an opened shell in place of its reservation; true when the
    /// reaper must be started.
    fn insert(&self, mut slot: Reservation<'_>, id: String, session: Arc<Session>) -> bool {
        let Ok(mut inner) = self.inner.lock() else {
            return false;
        };
        if let Some(i) = inner.pending.iter().position(|h| *h == slot.host_id) {
            inner.pending.remove(i);
        }
        slot.done = true;
        inner.sessions.insert(id, session);
        let start = !inner.reaper;
        inner.reaper = true;
        start
    }

    /// The caller's own session, or "not found".
    fn get(
        &self,
        id: &str,
        center_id: &str,
        host_id: &str,
        scope: &str,
    ) -> Result<Arc<Session>, Fail> {
        let inner = self.inner.lock().map_err(|_| Fail::new("busy", "busy"))?;
        inner
            .sessions
            .get(id)
            .filter(|s| s.center_id == center_id && s.host_id == host_id && s.scope == scope)
            .cloned()
            .ok_or_else(gone)
    }

    fn remove(
        &self,
        id: &str,
        center_id: &str,
        host_id: &str,
        scope: &str,
    ) -> Result<Arc<Session>, Fail> {
        let mut inner = self.inner.lock().map_err(|_| Fail::new("busy", "busy"))?;
        let mine = inner
            .sessions
            .get(id)
            .is_some_and(|s| s.center_id == center_id && s.host_id == host_id && s.scope == scope);
        if !mine {
            return Err(gone());
        }
        inner.sessions.remove(id).ok_or_else(gone)
    }

    /// Takes the sessions idle since before `now - IDLE_SECS` out of the
    /// registry (the caller closes them).
    fn take_idle(&self, now: i64) -> Vec<Arc<Session>> {
        let Ok(mut inner) = self.inner.lock() else {
            return Vec::new();
        };
        let idle: Vec<String> = inner
            .sessions
            .iter()
            .filter(|(_, s)| s.last_used.load(Ordering::Relaxed) <= now - IDLE_SECS)
            .map(|(id, _)| id.clone())
            .collect();
        idle.iter()
            .filter_map(|id| inner.sessions.remove(id))
            .collect()
    }

    /// Closes the idle sessions; false (and the reaper stops) once none is left.
    async fn reap(&self, now: i64) -> bool {
        for s in self.take_idle(now) {
            s.close().await;
        }
        let Ok(mut inner) = self.inner.lock() else {
            return false;
        };
        if inner.sessions.is_empty() && inner.pending.is_empty() {
            inner.reaper = false;
            return false;
        }
        true
    }

    /// Closes every shell (the app signs out or quits).
    pub async fn close_all(&self) {
        let all: Vec<Arc<Session>> = match self.inner.lock() {
            Ok(mut inner) => inner.sessions.drain().map(|(_, s)| s).collect(),
            Err(_) => Vec::new(),
        };
        for s in all {
            s.close().await;
        }
    }
}

fn start_reaper(registry: Arc<Registry>) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(REAP_EVERY).await;
            if !registry.reap(now_unix()).await {
                break;
            }
        }
    });
}

fn arg_str<'a>(args: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn arg_u64(args: &Map<String, Value>, key: &str) -> Option<u64> {
    args.get(key).and_then(Value::as_u64)
}

fn invalid(message: &str) -> Fail {
    Fail::new("invalid_arguments", message)
}

/// The app-only gate: a remote call the gateway marked as an app's
/// (`app: true`). Anything else answers as before these tools existed.
pub fn app_call(origin: &Origin, args: &Map<String, Value>) -> Result<(), Fail> {
    let app =
        matches!(origin, Origin::Remote { .. }) && args.get("app") == Some(&Value::Bool(true));
    if app {
        Ok(())
    } else {
        Err(Fail::new(
            "unsupported_for_target",
            "the terminal of an SSH server is available in the WECOMMANDER apps only, not to AI clients",
        ))
    }
}

fn scope_of(args: &Map<String, Value>) -> Result<String, Fail> {
    let scope = arg_str(args, "scope").map(str::trim).unwrap_or("");
    if scope.is_empty() || scope.len() > 300 || scope.chars().any(char::is_control) {
        return Err(invalid("scope is required"));
    }
    Ok(scope.to_owned())
}

fn session_id(args: &Map<String, Value>) -> Result<String, Fail> {
    let id = arg_str(args, "session_id").map(str::trim).unwrap_or("");
    uuid::Uuid::parse_str(id)
        .map(|u| u.to_string())
        .map_err(|_| gone())
}

fn size(args: &Map<String, Value>, default: (u32, u32)) -> (u32, u32) {
    let cols = arg_u64(args, "cols").map_or(default.0, |c| c.clamp(10, 500) as u32);
    let rows = arg_u64(args, "rows").map_or(default.1, |r| r.clamp(5, 300) as u32);
    (cols, rows)
}

fn readonly(ai: &AiAccess) -> Result<(), Fail> {
    if remote_preset(ai, now_unix()) == "readonly" {
        return Err(Fail::new(
            "readonly_preset",
            "this server is shared read-only: the terminal is off (the person can change this in WECOMMANDER)",
        ));
    }
    Ok(())
}

fn approved(origin: &Origin) -> Result<(), Fail> {
    match origin {
        Origin::Remote { approved: true, .. } => Ok(()),
        _ => Err(Fail::new(
            "approval_required",
            "this needs the person's click in a WECOMMANDER app",
        )),
    }
}

/// Runs one app terminal call on `host` (already resolved as shared
/// remotely through this computer, with a trusted host key).
pub async fn run(
    state: &AppState,
    origin: &Origin,
    name: &str,
    args: &Map<String, Value>,
    host: &SavedHost,
    ai: &AiAccess,
) -> Result<Value, Fail> {
    app_call(origin, args)?;
    let Origin::Remote { center_id, .. } = origin else {
        return Err(gone());
    };
    let scope = scope_of(args)?;
    let registry = &state.mcp.ssh_terminals;
    let now = now_unix();
    match name {
        "terminal_start" => {
            readonly(ai)?;
            approved(origin)?;
            let (cols, rows) = size(args, (100, 30));
            let cwd = match arg_str(args, "cwd")
                .map(str::trim)
                .filter(|c| !c.is_empty())
            {
                Some(c) if c.len() > 4096 || c.chars().any(char::is_control) => {
                    return Err(invalid("cwd is not a valid folder"))
                }
                other => other.map(str::to_owned),
            };
            let slot = registry.reserve(&host.id)?;
            let (conn, jump) = crate::connect_quietly(state, &host.id).await.map_err(|e| {
                let text = crate::exec::classify_connect_error(&e);
                match text.split_once(": ") {
                    Some((code, rest))
                        if code.chars().all(|c| c.is_ascii_lowercase() || c == '_') =>
                    {
                        Fail::new(code, rest)
                    }
                    _ => Fail::new("connect_failed", text),
                }
            })?;
            let shell = match conn.open_shell("xterm-256color", cols, rows, &[]).await {
                Ok(s) => s,
                Err(e) => {
                    let _ = conn.close().await;
                    return Err(Fail::new("terminal_failed", e.to_string()));
                }
            };
            let wc_ssh_core::client::Shell { mut reader, writer } = shell;
            let session = Arc::new(Session {
                center_id: center_id.clone(),
                host_id: host.id.clone(),
                scope,
                out: Mutex::new(Output::default()),
                changed: Notify::new(),
                last_used: AtomicI64::new(now),
                io: Io::Ssh {
                    writer,
                    conn: Mutex::new(Some(conn)),
                    jump: Mutex::new(jump),
                    pump: Mutex::new(None),
                },
            });
            let pumped = Arc::downgrade(&session);
            let task = tokio::spawn(async move {
                while let Some(event) = reader.next().await {
                    let Some(s) = pumped.upgrade() else { break };
                    if let Ok(mut out) = s.out.lock() {
                        match event {
                            wc_ssh_core::client::ShellEvent::Output(bytes) => out.push(&bytes),
                            wc_ssh_core::client::ShellEvent::Exit(code) => {
                                out.exited = true;
                                out.exit_code = code;
                            }
                        }
                    }
                    s.changed.notify_waiters();
                }
                if let Some(s) = pumped.upgrade() {
                    if let Ok(mut out) = s.out.lock() {
                        out.exited = true;
                    }
                    s.changed.notify_waiters();
                }
            });
            #[allow(irrefutable_let_patterns)]
            if let Io::Ssh { pump, .. } = &session.io {
                if let Ok(mut p) = pump.lock() {
                    *p = Some(task);
                }
            }
            if let Some(dir) = cwd {
                let _ = session
                    .write(format!("cd -- {}\n", wc_server::quote(&dir)).as_bytes())
                    .await;
            }
            let id = uuid::Uuid::new_v4().to_string();
            if registry.insert(slot, id.clone(), session) {
                start_reaper(registry.clone());
            }
            Ok(json!({ "sessionId": id }))
        }
        "terminal_read" => {
            let id = session_id(args)?;
            let s = registry.get(&id, center_id, &host.id, &scope)?;
            s.touch(now);
            let max = arg_u64(args, "max_bytes")
                .map_or(DEFAULT_READ, |n| n as usize)
                .clamp(1, MAX_READ);
            let wait = arg_u64(args, "wait_ms").unwrap_or(0).min(MAX_WAIT_MS);
            read(registry, &id, &s, max, wait).await
        }
        "terminal_input" => {
            readonly(ai)?;
            approved(origin)?;
            let id = session_id(args)?;
            let data = arg_str(args, "data_base64").unwrap_or("");
            if data.is_empty() || data.len() > MAX_INPUT.div_ceil(3) * 4 + 4 {
                return Err(invalid("data_base64 must be 1 byte to 64 KiB"));
            }
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(data.trim())
                .map_err(|_| invalid("data_base64 is not valid base64"))?;
            if bytes.is_empty() || bytes.len() > MAX_INPUT {
                return Err(invalid("data_base64 must be 1 byte to 64 KiB"));
            }
            let s = registry.get(&id, center_id, &host.id, &scope)?;
            if s.out.lock().map(|o| o.exited).unwrap_or(true) {
                return Err(Fail::new(
                    "session_not_found",
                    "terminal session not found (the shell exited)",
                ));
            }
            s.touch(now);
            s.write(&bytes).await?;
            Ok(json!({ "ok": true, "bytes": bytes.len() }))
        }
        "terminal_resize" => {
            let id = session_id(args)?;
            let s = registry.get(&id, center_id, &host.id, &scope)?;
            s.touch(now);
            let (cols, rows) = size(args, (100, 30));
            s.resize(cols, rows).await?;
            Ok(json!({ "ok": true }))
        }
        "terminal_stop" => {
            let id = session_id(args)?;
            let s = registry.remove(&id, center_id, &host.id, &scope)?;
            s.close().await;
            Ok(json!({ "ok": true }))
        }
        _ => Err(Fail::new("unknown_tool", format!("unknown tool {name}"))),
    }
}

/// Drains up to `max` bytes, first waiting up to `wait_ms` while there is
/// nothing to read. A shell that exited and has nothing left answers
/// `exited: true` once and is then forgotten.
async fn read(
    registry: &Registry,
    id: &str,
    s: &Arc<Session>,
    max: usize,
    wait_ms: u64,
) -> Result<Value, Fail> {
    if wait_ms > 0 {
        let changed = s.changed.notified();
        tokio::pin!(changed);
        changed.as_mut().enable();
        let idle = s
            .out
            .lock()
            .map(|o| o.buf.is_empty() && !o.exited)
            .unwrap_or(false);
        if idle {
            let _ = tokio::time::timeout(Duration::from_millis(wait_ms), changed).await;
        }
    }
    let (bytes, remaining, exited, code) = {
        let mut out = s.out.lock().map_err(|_| Fail::new("busy", "busy"))?;
        let n = max.min(out.buf.len());
        let bytes: Vec<u8> = out.buf.drain(..n).collect();
        (bytes, out.buf.len(), out.exited, out.exit_code)
    };
    let finished = exited && remaining == 0;
    if finished {
        if let Ok(mut inner) = registry.inner.lock() {
            if inner.sessions.get(id).is_some_and(|x| Arc::ptr_eq(x, s)) {
                inner.sessions.remove(id);
            }
        }
        s.close().await;
    }
    let mut v = json!({
        "bytes": bytes.len(),
        "dataBase64": base64::engine::general_purpose::STANDARD.encode(&bytes),
        "text": String::from_utf8_lossy(&bytes),
        "remainingBytes": remaining,
        "promptDetected": false,
    });
    if finished {
        v["exited"] = json!(true);
        v["exitCode"] = json!(code);
    }
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake(center: &str, host: &str, scope: &str, now: i64) -> Arc<Session> {
        Arc::new(Session {
            center_id: center.into(),
            host_id: host.into(),
            scope: scope.into(),
            out: Mutex::new(Output::default()),
            changed: Notify::new(),
            last_used: AtomicI64::new(now),
            io: Io::Fake {
                written: Mutex::new(Vec::new()),
                size: Mutex::new((0, 0)),
            },
        })
    }

    fn add(r: &Registry, id: &str, s: Arc<Session>) -> Result<(), Fail> {
        let host = s.host_id.clone();
        let slot = r.reserve(&host)?;
        r.insert(slot, id.into(), s);
        Ok(())
    }

    fn args(v: Value) -> Map<String, Value> {
        v.as_object().cloned().unwrap_or_default()
    }

    #[test]
    fn app_only() {
        let app = args(json!({"app": true}));
        let ai = args(json!({}));
        let remote = Origin::Remote {
            center_id: "c".into(),
            approved: true,
        };
        assert!(app_call(&remote, &app).is_ok());
        assert_eq!(
            app_call(&remote, &ai).unwrap_err().code,
            "unsupported_for_target"
        );
        assert_eq!(
            app_call(&remote, &args(json!({"app": "true"})))
                .unwrap_err()
                .code,
            "unsupported_for_target"
        );
        assert_eq!(
            app_call(&Origin::Local, &app).unwrap_err().code,
            "unsupported_for_target"
        );
        assert!(recorded("terminal_start") && recorded("terminal_stop"));
        for quiet in ["terminal_read", "terminal_input", "terminal_resize"] {
            assert!(!recorded(quiet), "{quiet}");
        }
    }

    #[test]
    fn approval_and_readonly() {
        let ok = Origin::Remote {
            center_id: "c".into(),
            approved: true,
        };
        let no = Origin::Remote {
            center_id: "c".into(),
            approved: false,
        };
        assert!(approved(&ok).is_ok());
        assert_eq!(approved(&no).unwrap_err().code, "approval_required");
        assert_eq!(
            approved(&Origin::Local).unwrap_err().code,
            "approval_required"
        );
        let mut ai = AiAccess {
            preset: "readonly".into(),
            ..AiAccess::default()
        };
        assert_eq!(readonly(&ai).unwrap_err().code, "readonly_preset");
        ai.preset = "approval".into();
        assert!(readonly(&ai).is_ok());
    }

    #[test]
    fn arguments() {
        assert_eq!(
            scope_of(&args(json!({}))).unwrap_err().code,
            "invalid_arguments"
        );
        assert_eq!(
            scope_of(&args(json!({"scope": " o:user:1 "}))).unwrap(),
            "o:user:1"
        );
        assert_eq!(
            session_id(&args(json!({"session_id": "x"})))
                .unwrap_err()
                .code,
            "session_not_found"
        );
        let id = uuid::Uuid::new_v4().to_string();
        assert_eq!(
            session_id(&args(json!({"session_id": id.to_uppercase()}))).unwrap(),
            id
        );
        assert_eq!(
            size(&args(json!({"cols": 1, "rows": 9999})), (100, 30)),
            (10, 300)
        );
        assert_eq!(size(&args(json!({})), (100, 30)), (100, 30));
    }

    #[test]
    fn limits_per_host_and_total() {
        let r = Registry::default();
        for i in 0..MAX_PER_HOST {
            add(&r, &format!("a{i}"), fake("c", "h1", "s", 0)).unwrap();
        }
        assert_eq!(
            add(&r, "a-over", fake("c", "h1", "s", 0)).unwrap_err().code,
            "too_many_sessions"
        );
        // A pending start counts too, and a dropped reservation gives its slot back.
        {
            let _slot = r.reserve("h2").unwrap();
            for i in 0..(MAX_TOTAL - MAX_PER_HOST - 1) {
                add(
                    &r,
                    &format!("b{i}"),
                    fake("c", &format!("h{}", 10 + i), "s", 0),
                )
                .unwrap();
            }
            assert_eq!(r.reserve("h3").unwrap_err().code, "too_many_sessions");
        }
        add(&r, "last", fake("c", "h3", "s", 0)).unwrap();
        assert_eq!(r.len(), MAX_TOTAL);
        assert_eq!(r.reserve("h4").unwrap_err().code, "too_many_sessions");
    }

    #[test]
    fn scoped_to_requester_connector_and_host() {
        let r = Registry::default();
        add(&r, "id", fake("c1", "h1", "org:user:a", 0)).unwrap();
        assert!(r.get("id", "c1", "h1", "org:user:a").is_ok());
        for (c, h, s) in [
            ("c2", "h1", "org:user:a"),
            ("c1", "h2", "org:user:a"),
            ("c1", "h1", "org:user:b"),
        ] {
            let e = r.get("id", c, h, s).unwrap_err();
            assert_eq!(e.message, "terminal session not found");
            assert_eq!(
                r.remove("id", c, h, s).unwrap_err().code,
                "session_not_found"
            );
        }
        assert_eq!(r.len(), 1);
        assert!(r.remove("id", "c1", "h1", "org:user:a").is_ok());
        assert!(r.is_empty());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn reaper_closes_idle_sessions_only() {
        let r = Registry::default();
        let now = 10_000;
        add(&r, "old", fake("c", "h", "s", now - IDLE_SECS - 1)).unwrap();
        let fresh = fake("c", "h", "s", now - 10);
        add(&r, "fresh", fresh.clone()).unwrap();
        assert!(r.reap(now).await);
        assert_eq!(r.len(), 1);
        assert!(r.get("fresh", "c", "h", "s").is_ok());
        fresh.touch(now - IDLE_SECS - 5);
        assert!(!r.reap(now).await, "the reaper stops once nothing is open");
        assert!(r.is_empty());
        // A new session starts the reaper again.
        let slot = r.reserve("h").unwrap();
        assert!(r.insert(slot, "again".into(), fake("c", "h", "s", now)));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn read_drains_waits_and_reports_exit_once() {
        let r = Registry::default();
        let s = fake("c", "h", "s", 0);
        add(&r, "id", s.clone()).unwrap();
        s.out.lock().unwrap().push(b"hello world");
        let v = read(&r, "id", &s, 5, 0).await.unwrap();
        assert_eq!(v["text"], "hello");
        assert_eq!(v["remainingBytes"], 6);
        assert!(v.get("exited").is_none());
        // Waits for output that arrives meanwhile.
        let _ = read(&r, "id", &s, 64, 0).await.unwrap();
        let later = s.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            later.out.lock().unwrap().push(b"$ ");
            later.changed.notify_waiters();
        });
        let v = read(&r, "id", &s, 64, 1_500).await.unwrap();
        assert_eq!(v["text"], "$ ");
        // Exit: the rest is still delivered, then exited once, then not found.
        {
            let mut out = s.out.lock().unwrap();
            out.push(b"bye");
            out.exited = true;
            out.exit_code = Some(0);
        }
        let v = read(&r, "id", &s, 2, 0).await.unwrap();
        assert!(v.get("exited").is_none());
        let v = read(&r, "id", &s, 64, 0).await.unwrap();
        assert_eq!(v["text"], "e");
        assert_eq!(v["exited"], true);
        assert_eq!(v["exitCode"], 0);
        assert_eq!(
            r.get("id", "c", "h", "s").unwrap_err().code,
            "session_not_found"
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn input_resize_and_buffer_cap() {
        let s = fake("c", "h", "s", 0);
        s.write(b"ls\n").await.unwrap();
        s.resize(120, 40).await.unwrap();
        if let Io::Fake { written, size } = &s.io {
            assert_eq!(&*written.lock().unwrap(), b"ls\n");
            assert_eq!(*size.lock().unwrap(), (120, 40));
        }
        let mut out = Output::default();
        out.push(&vec![b'a'; MAX_BUFFER]);
        out.push(b"zz");
        assert_eq!(out.buf.len(), MAX_BUFFER);
        assert_eq!(out.buf.back(), Some(&b'z'));
    }
}
