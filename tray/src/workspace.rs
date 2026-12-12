//! Terminal and Dosyalar: one agent device's shell and allowed folders, in
//! the app (the product never sends people to the web panel for these).
//!
//! A shared SSH server has the same routes and shapes under
//! /api/ssh-targets/{target_id} (see `containers::Target`): its roots are
//! the SSH user's home folder and "/", a read-only share lists and reads
//! only (`fileWrites` false, 403 `readonly_preset` for changes and the
//! terminal), 409 `connector_offline` means the computer that reaches it is
//! offline, and files over 1 MiB answer 413 `file_too_large`. Files and the
//! shell run as the SSH user, never as root.
//!
//! Files: GET /api/devices/{id}/files lists the allowed folders; with
//! `?path=` one folder; …/files/content reads (with its SHA-256) and saves
//! a file (the hash guards against overwriting a file changed since it was
//! opened); …/files/mkdir, …/files/move and …/files/delete change it.
//!
//! Terminal: POST …/terminal starts a shell, GET …/terminal/{sid} reads
//! what it printed, POST …/input types, POST …/resize, DELETE stops it.
//! The window shows the output as plain text: [`Screen`] drops the escape
//! sequences and applies carriage return and backspace.
use crate::api::{Api, ApiError};
use crate::containers::{not_found, ssh_error, Target};
use crate::procs::{bytes_text, valid_id};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::Instant;

// ---- errors in words ----

pub const OFFLINE: &str = "Cihaz çevrimdışı.";
pub const FORBIDDEN: &str = "Bu işlem için yönetici yetkisi gerekir.";
pub const FILE_CHANGED: &str = "Dosya siz açtıktan sonra değişti. Yeniden açıp tekrar deneyin.";
pub const SESSION_CLOSED: &str = "Oturum kapandı.";
/// Largest file the agent opens or saves from this screen.
pub const FILE_MAX_BYTES: usize = 2 * 1024 * 1024;
/// Largest file a shared SSH server opens or saves (the connector's limit).
pub const SSH_FILE_MAX_BYTES: usize = 1024 * 1024;
pub const TOO_LARGE: &str = "Dosya 2 MB'tan büyük; buradan açılamaz ya da kaydedilemez.";
pub const SSH_TOO_LARGE: &str =
    "Dosya 1 MB'tan büyük; SSH sunucusunda buradan açılamaz ya da kaydedilemez.";

/// The largest file `target` takes from this screen.
pub fn file_max(target: &Target) -> usize {
    if target.is_ssh() {
        SSH_FILE_MAX_BYTES
    } else {
        FILE_MAX_BYTES
    }
}

fn too_large(target: &Target) -> String {
    if target.is_ssh() {
        SSH_TOO_LARGE.into()
    } else {
        TOO_LARGE.into()
    }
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

/// Why a Files or Terminal request failed, for the person.
pub fn error_text(status: u16, body: &Value) -> String {
    let code = body
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    if code.contains("file_changed_since_read") {
        return FILE_CHANGED.into();
    }
    match (status, code.as_str()) {
        (409, _) | (_, "device_offline") => OFFLINE.into(),
        (403, "center_scope") => "Bu sunucu bu ekranı henüz desteklemiyor.".into(),
        (403, _) => FORBIDDEN.into(),
        (404, "device_not_found") => "Cihaz bulunamadı (kaldırılmış olabilir).".into(),
        (404, _) => "Bu sunucu bu ekranı henüz desteklemiyor.".into(),
        (400, _) => text_of(body, &["message"]).unwrap_or_else(|| "İstek geçersiz.".into()),
        (422, _) => {
            text_of(body, &["message", "error"]).unwrap_or_else(|| "İşlem yapılamadı.".into())
        }
        _ => ApiError::Http { status, code }.message(),
    }
}

/// `error_text` for `target`: a file over the limit, then an SSH server's
/// own answers (connector offline, read-only share, not shared), then the
/// device wording.
pub fn error_for(target: &Target, status: u16, body: &Value) -> String {
    let code = body.get("error").and_then(Value::as_str).unwrap_or("");
    if status == 413 || code == "file_too_large" {
        return too_large(target);
    }
    target
        .is_ssh()
        .then(|| ssh_error(status, body))
        .flatten()
        .unwrap_or_else(|| error_text(status, body))
}

/// The shell is gone at the agent or the SSH connector (it exited, or the
/// session was stopped).
pub fn session_gone(status: u16, body: &Value) -> bool {
    if status != 422 && status != 404 {
        return false;
    }
    let text = [
        body.get("error").and_then(Value::as_str),
        body.get("message").and_then(Value::as_str),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" ")
    .to_lowercase();
    // A 404 is a gone session only when it says so (else: the device or
    // server is unknown).
    if status == 404 && !text.contains("session") {
        return false;
    }
    ["not found", "exited", "no such session", "unknown session"]
        .iter()
        .any(|w| text.contains(w))
}

// ---- paths ----

/// The folder's separator: "\" when the path has one and no "/", else "/".
pub fn separator(path: &str) -> char {
    if path.contains('\\') && !path.contains('/') {
        '\\'
    } else {
        '/'
    }
}

/// `name` inside `folder`, with the folder's own separator.
pub fn join(folder: &str, name: &str) -> String {
    let sep = separator(folder);
    if folder.ends_with(sep) {
        format!("{folder}{name}")
    } else {
        format!("{folder}{sep}{name}")
    }
}

/// The path without trailing separators ("/" and "C:\" stay as they are).
fn trim_end(path: &str, sep: char) -> &str {
    let trimmed = path.trim_end_matches(sep);
    if trimmed.is_empty() {
        &path[..sep.len_utf8().min(path.len())]
    } else if sep == '\\' && trimmed.len() == 2 && trimmed.ends_with(':') {
        &path[..3.min(path.len())]
    } else {
        trimmed
    }
}

fn same_path(a: &str, b: &str, sep: char) -> bool {
    let (a, b) = (trim_end(a, sep), trim_end(b, sep));
    if sep == '\\' {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

fn starts_with(path: &str, root: &str, sep: char) -> bool {
    if sep == '\\' {
        path.to_lowercase().starts_with(&root.to_lowercase())
    } else {
        path.starts_with(root)
    }
}

/// The folder above `path`, never above `root` (the allowed folder it was
/// opened from); None at the root itself (back to the list of folders).
pub fn parent_within(path: &str, root: &str) -> Option<String> {
    let sep = separator(root);
    if same_path(path, root, sep) {
        return None;
    }
    let trimmed = trim_end(path, sep);
    let parent = match trimmed.rfind(sep) {
        Some(0) => sep.to_string(),
        Some(i) if sep == '\\' && i == 2 && trimmed[..i].ends_with(':') => trimmed[..=i].to_owned(),
        Some(i) => trimmed[..i].to_owned(),
        None => return Some(root.to_owned()),
    };
    let root_trimmed = trim_end(root, sep);
    if !starts_with(&parent, root_trimmed, sep) || parent.len() < root_trimmed.len() {
        return Some(root.to_owned());
    }
    Some(parent)
}

/// The last part of a path ("note.txt").
pub fn base_name(path: &str) -> String {
    let sep = separator(path);
    let trimmed = trim_end(path, sep);
    trimmed
        .rsplit(sep)
        .next()
        .filter(|n| !n.is_empty())
        .unwrap_or(trimmed)
        .to_owned()
}

/// A new file or folder name: one part of a path, nothing else.
pub fn valid_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("Bir ad yazın.".into());
    }
    if name == "." || name == ".." || name.contains('/') || name.contains('\\') {
        return Err("Ad \"/\" ya da \"\\\" içeremez.".into());
    }
    if name.chars().any(char::is_control) || name.chars().count() > 255 {
        return Err("Bu ad kullanılamaz.".into());
    }
    Ok(name.to_owned())
}

// ---- folders and files ----

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Roots {
    pub roots: Vec<String>,
    pub file_writes: bool,
}

pub fn parse_roots(body: &Value) -> Roots {
    Roots {
        roots: body
            .get("roots")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .filter(|r| !r.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default(),
        file_writes: body.get("fileWrites").and_then(Value::as_bool) == Some(true),
    }
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
struct RawItem {
    name: Option<String>,
    path: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    size: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileItem {
    pub name: String,
    pub path: String,
    /// "directory", "file" or "other".
    pub kind: String,
    pub size: Option<f64>,
    /// "12 KB" for files, "" for folders.
    pub size_text: String,
}

impl FileItem {
    pub fn is_dir(&self) -> bool {
        self.kind == "directory"
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub path: String,
    pub items: Vec<FileItem>,
    /// The folder above, within the root; None at the root.
    pub parent: Option<String>,
}

/// Folders first, then by name (case-insensitive).
pub fn sort_items(items: &mut [FileItem]) {
    items.sort_by(|a, b| {
        b.is_dir()
            .cmp(&a.is_dir())
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
}

pub fn parse_listing(body: &Value, folder: &str, root: &str) -> Option<Listing> {
    let raw = body.get("items")?.as_array()?;
    let mut items: Vec<FileItem> = raw
        .iter()
        .filter_map(|v| serde_json::from_value::<RawItem>(v.clone()).ok())
        .filter_map(|r| {
            let name = r.name.filter(|n| !n.is_empty())?;
            let path = r.path.unwrap_or_else(|| join(folder, &name));
            let kind = match r.kind.as_deref() {
                Some("directory") => "directory",
                Some("file") => "file",
                _ => "other",
            };
            Some(FileItem {
                size_text: if kind == "directory" {
                    String::new()
                } else {
                    bytes_text(r.size)
                },
                name,
                path,
                kind: kind.into(),
                size: r.size,
            })
        })
        .collect();
    sort_items(&mut items);
    let path = body
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or(folder)
        .to_owned();
    Some(Listing {
        parent: parent_within(folder, root),
        path,
        items,
    })
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedFile {
    pub path: String,
    pub name: String,
    /// The text; None for a binary file.
    pub text: Option<String>,
    pub size_text: String,
    pub sha256: Option<String>,
}

pub fn parse_file(body: &Value, path: &str) -> Option<OpenedFile> {
    let content = body.get("content")?.as_str()?;
    let text = match body.get("encoding").and_then(Value::as_str) {
        Some("base64") => None,
        _ => Some(content.to_owned()),
    };
    Some(OpenedFile {
        path: path.to_owned(),
        name: base_name(path),
        text,
        size_text: bytes_text(body.get("size").and_then(Value::as_f64)),
        sha256: body
            .get("sha256")
            .and_then(Value::as_str)
            .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()))
            .map(str::to_owned),
    })
}

/// The save request's body (`expected`: the hash of the file as opened).
pub fn save_body(
    target: &Target,
    path: &str,
    text: &str,
    expected: Option<&str>,
) -> Result<Value, String> {
    if text.len() > file_max(target) {
        return Err(too_large(target));
    }
    let mut body = json!({ "path": path, "contentBase64": STANDARD.encode(text.as_bytes()) });
    if let Some(hash) = expected.filter(|h| !h.is_empty()) {
        body["expectedSha256"] = json!(hash);
    }
    Ok(body)
}

/// "?path=…" for a query string.
fn query_path(path: &str) -> String {
    url::form_urlencoded::byte_serialize(path.as_bytes()).collect()
}

fn check_path(path: &str) -> Result<(), String> {
    if path.is_empty() || path.len() > 4096 {
        return Err("Geçersiz yol.".into());
    }
    Ok(())
}

async fn call(
    api: &Api,
    token: &str,
    target: &Target,
    method: reqwest::Method,
    rest: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    match api.raw(token, method, &target.path(rest), body).await {
        Ok((200, body)) if body.get("ok").and_then(Value::as_bool) != Some(false) => Ok(body),
        Ok((status, body)) => Err(error_for(
            target,
            if status == 200 { 422 } else { status },
            &body,
        )),
        Err(e) => Err(e.message()),
    }
}

/// An agent device (`kind` "device" or none) or a shared SSH server ("ssh").
fn target(kind: Option<&str>, id: &str) -> Result<Target, String> {
    Target::parse(kind, id).ok_or_else(|| not_found(kind))
}

/// "/files?path=…", "/files/content?path=…".
fn with_path(rest: &str, path: &str) -> String {
    format!("{rest}?path={}", query_path(path))
}

/// "/terminal/{sid}" and "/terminal/{sid}{rest}" ("/input", "/resize").
fn terminal_rest(session_id: &str, rest: &str) -> String {
    format!("/terminal/{session_id}{rest}")
}

/// The device's allowed folders (an SSH server: home and "/") and whether
/// files may be changed there (never on a read-only share).
#[tauri::command]
pub async fn files_roots(
    app: tauri::AppHandle,
    id: String,
    kind: Option<String>,
) -> Result<Roots, String> {
    let target = target(kind.as_deref(), &id)?;
    let (api, token) = crate::session(&app)?;
    let body = call(&api, &token, &target, reqwest::Method::GET, "/files", None).await?;
    Ok(parse_roots(&body))
}

/// One folder, sorted (`root`: the allowed folder it was opened from).
#[tauri::command]
pub async fn files_list(
    app: tauri::AppHandle,
    id: String,
    path: String,
    root: String,
    kind: Option<String>,
) -> Result<Listing, String> {
    let target = target(kind.as_deref(), &id)?;
    check_path(&path)?;
    let (api, token) = crate::session(&app)?;
    let body = call(
        &api,
        &token,
        &target,
        reqwest::Method::GET,
        &with_path("/files", &path),
        None,
    )
    .await?;
    parse_listing(&body, &path, &root)
        .ok_or_else(|| "Klasör okunamadı: sunucunun yanıtı anlaşılamadı.".into())
}

async fn open(api: &Api, token: &str, target: &Target, path: &str) -> Result<OpenedFile, String> {
    let body = call(
        api,
        token,
        target,
        reqwest::Method::GET,
        &with_path("/files/content", path),
        None,
    )
    .await?;
    parse_file(&body, path).ok_or_else(|| "Dosya okunamadı: sunucunun yanıtı anlaşılamadı.".into())
}

/// Opens a file: its text (None when binary) and SHA-256.
#[tauri::command]
pub async fn file_open(
    app: tauri::AppHandle,
    id: String,
    path: String,
    kind: Option<String>,
) -> Result<OpenedFile, String> {
    let target = target(kind.as_deref(), &id)?;
    check_path(&path)?;
    let (api, token) = crate::session(&app)?;
    open(&api, &token, &target, &path).await
}

/// Saves the text (`sha256`: the hash of the file as opened; None for a new
/// file) and opens it again for its new hash.
#[tauri::command]
pub async fn file_save(
    app: tauri::AppHandle,
    id: String,
    path: String,
    text: String,
    sha256: Option<String>,
    kind: Option<String>,
) -> Result<OpenedFile, String> {
    let target = target(kind.as_deref(), &id)?;
    check_path(&path)?;
    let body = save_body(&target, &path, &text, sha256.as_deref())?;
    let (api, token) = crate::session(&app)?;
    call(
        &api,
        &token,
        &target,
        reqwest::Method::PUT,
        "/files/content",
        Some(body),
    )
    .await?;
    open(&api, &token, &target, &path).await
}

/// "Yeni dosya": an empty file in the folder (fails if one has that name).
#[tauri::command]
pub async fn file_new(
    app: tauri::AppHandle,
    id: String,
    folder: String,
    name: String,
    kind: Option<String>,
) -> Result<OpenedFile, String> {
    let target = target(kind.as_deref(), &id)?;
    check_path(&folder)?;
    let path = join(&folder, &valid_name(&name)?);
    let (api, token) = crate::session(&app)?;
    // Not over an existing file: a new file has no hash to guard it.
    if open(&api, &token, &target, &path).await.is_ok() {
        return Err(format!("{} zaten var.", base_name(&path)));
    }
    call(
        &api,
        &token,
        &target,
        reqwest::Method::PUT,
        "/files/content",
        Some(save_body(&target, &path, "", None)?),
    )
    .await?;
    open(&api, &token, &target, &path).await
}

/// "Yeni klasör".
#[tauri::command]
pub async fn files_mkdir(
    app: tauri::AppHandle,
    id: String,
    folder: String,
    name: String,
    kind: Option<String>,
) -> Result<String, String> {
    let target = target(kind.as_deref(), &id)?;
    check_path(&folder)?;
    let path = join(&folder, &valid_name(&name)?);
    let (api, token) = crate::session(&app)?;
    call(
        &api,
        &token,
        &target,
        reqwest::Method::POST,
        "/files/mkdir",
        Some(json!({ "path": path })),
    )
    .await?;
    Ok(format!("{} klasörü oluşturuldu.", base_name(&path)))
}

/// "Yeniden adlandır": a new name in the same folder.
#[tauri::command]
pub async fn files_rename(
    app: tauri::AppHandle,
    id: String,
    folder: String,
    path: String,
    name: String,
    kind: Option<String>,
) -> Result<String, String> {
    let target = target(kind.as_deref(), &id)?;
    check_path(&folder)?;
    check_path(&path)?;
    let destination = join(&folder, &valid_name(&name)?);
    if destination == path {
        return Ok(String::new());
    }
    let (api, token) = crate::session(&app)?;
    call(
        &api,
        &token,
        &target,
        reqwest::Method::POST,
        "/files/move",
        Some(json!({ "source": path, "destination": destination })),
    )
    .await?;
    Ok(format!(
        "{} → {} olarak adlandırıldı.",
        base_name(&path),
        base_name(&destination)
    ))
}

/// "Sil" (a folder with everything in it).
#[tauri::command]
pub async fn files_delete(
    app: tauri::AppHandle,
    id: String,
    path: String,
    directory: bool,
    kind: Option<String>,
) -> Result<String, String> {
    let target = target(kind.as_deref(), &id)?;
    check_path(&path)?;
    let (api, token) = crate::session(&app)?;
    call(
        &api,
        &token,
        &target,
        reqwest::Method::POST,
        "/files/delete",
        Some(json!({ "path": path, "recursive": directory })),
    )
    .await?;
    Ok(format!("{} silindi.", base_name(&path)))
}

// ---- terminal output as plain text ----

/// Lines kept on screen.
pub const MAX_LINES: usize = 2000;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Mode {
    #[default]
    Text,
    /// After ESC.
    Escape,
    /// ESC ( B and friends: one more character.
    Charset,
    /// ESC [ … final.
    Csi,
    /// ESC ] … BEL or ESC \.
    Osc,
    /// ESC inside an OSC.
    OscEscape,
}

/// A shell's output as plain lines: escape sequences dropped, "\r" back to
/// the start of the line (what follows overwrites it), "\b" one back.
#[derive(Clone, Debug, Default)]
pub struct Screen {
    lines: VecDeque<String>,
    line: Vec<char>,
    col: usize,
    esc: Mode,
    params: String,
    /// The start of a UTF-8 character split between two reads.
    pending: Vec<u8>,
    /// Cursor position queries (`ESC [ 6 n`) not yet answered.
    cursor_queries: usize,
}

/// How many bytes form whole UTF-8 characters (an unfinished one at the end
/// waits for the next read).
fn utf8_complete_len(bytes: &[u8]) -> usize {
    let n = bytes.len();
    for back in 1..=n.min(3) {
        let byte = bytes[n - back];
        if byte & 0xC0 == 0x80 {
            continue;
        }
        let need = match byte {
            0xF0..=0xF7 => 4,
            0xE0..=0xEF => 3,
            0xC0..=0xDF => 2,
            _ => 1,
        };
        return if need > back { n - back } else { n };
    }
    n
}

impl Screen {
    /// Replies owed to the shell since the last call: Windows ConPTY asks for
    /// the cursor position and cmd waits for the answer before its first
    /// prompt. Each is sent to the device.
    pub fn take_replies(&mut self) -> Vec<&'static str> {
        let replies = vec!["\x1b[1;1R"; self.cursor_queries];
        self.cursor_queries = 0;
        replies
    }

    pub fn feed(&mut self, bytes: &[u8]) {
        self.pending.extend_from_slice(bytes);
        let whole = utf8_complete_len(&self.pending);
        let chunk: Vec<u8> = self.pending.drain(..whole).collect();
        for ch in String::from_utf8_lossy(&chunk).chars() {
            self.put(ch);
        }
    }

    fn newline(&mut self) {
        let line: String = self.line.drain(..).collect();
        self.lines.push_back(line.trim_end().to_owned());
        while self.lines.len() > MAX_LINES {
            self.lines.pop_front();
        }
        self.col = 0;
    }

    fn write(&mut self, ch: char) {
        while self.line.len() < self.col {
            self.line.push(' ');
        }
        if self.col < self.line.len() {
            self.line[self.col] = ch;
        } else {
            self.line.push(ch);
        }
        self.col += 1;
    }

    fn csi(&mut self, last: char) {
        let n = |params: &str| params.trim_start_matches('?').parse::<usize>().ok();
        match last {
            // Erase in line: from the cursor (0), to it (1), all (2).
            'K' => match n(&self.params).unwrap_or(0) {
                1 => {
                    for c in self.line.iter_mut().take(self.col) {
                        *c = ' ';
                    }
                }
                2 => self.line.clear(),
                _ => self.line.truncate(self.col),
            },
            // Clear screen ("clear"): start over.
            'J' if matches!(n(&self.params), Some(2) | Some(3)) => {
                self.lines.clear();
                self.line.clear();
                self.col = 0;
            }
            // Cursor back / forward on the same line.
            'D' => self.col = self.col.saturating_sub(n(&self.params).unwrap_or(1).max(1)),
            'C' => self.col += n(&self.params).unwrap_or(1).max(1),
            // Device status report: answer the cursor position query.
            'n' if self.params == "6" => self.cursor_queries += 1,
            // Delete characters at the cursor (line editing).
            'P' => {
                let count = n(&self.params).unwrap_or(1).max(1);
                if self.col < self.line.len() {
                    let end = (self.col + count).min(self.line.len());
                    self.line.drain(self.col..end);
                }
            }
            _ => {}
        }
    }

    fn put(&mut self, ch: char) {
        match self.esc {
            Mode::Escape => {
                self.esc = match ch {
                    '[' => {
                        self.params.clear();
                        Mode::Csi
                    }
                    ']' => Mode::Osc,
                    '(' | ')' | '*' | '+' => Mode::Charset,
                    _ => Mode::Text,
                };
                return;
            }
            Mode::Charset => {
                self.esc = Mode::Text;
                return;
            }
            Mode::Csi => {
                if ('\u{40}'..='\u{7e}').contains(&ch) {
                    self.esc = Mode::Text;
                    self.csi(ch);
                } else if self.params.len() < 32 {
                    self.params.push(ch);
                }
                return;
            }
            Mode::Osc => {
                match ch {
                    '\u{7}' => self.esc = Mode::Text,
                    '\u{1b}' => self.esc = Mode::OscEscape,
                    _ => {}
                }
                return;
            }
            Mode::OscEscape => {
                self.esc = if ch == '\\' { Mode::Text } else { Mode::Osc };
                return;
            }
            Mode::Text => {}
        }
        match ch {
            '\u{1b}' => self.esc = Mode::Escape,
            '\n' => self.newline(),
            '\r' => self.col = 0,
            '\u{8}' => self.col = self.col.saturating_sub(1),
            '\t' => {
                let next = (self.col / 8 + 1) * 8;
                while self.col < next {
                    self.write(' ');
                }
            }
            c if c.is_control() => {}
            c => self.write(c),
        }
    }

    /// The kept lines and the line being written.
    pub fn text(&self) -> String {
        let mut out = String::new();
        for line in &self.lines {
            out.push_str(line);
            out.push('\n');
        }
        out.extend(self.line.iter());
        out
    }
}

/// When to read the shell's output again: at once while it has more, every
/// 400 ms, and every 1.5 s after 10 s without output.
pub fn next_poll_ms(remaining_bytes: u64, idle_ms: u128) -> u64 {
    if remaining_bytes > 0 {
        0
    } else if idle_ms >= 10_000 {
        1500
    } else {
        400
    }
}

/// Typed text as input requests of at most 64 KiB of base64 each, in order
/// (never splitting a character).
pub fn input_chunks(data: &str) -> Vec<Value> {
    const RAW_MAX: usize = 48 * 1024;
    let mut chunks = Vec::new();
    let mut start = 0;
    while start < data.len() {
        let mut end = (start + RAW_MAX).min(data.len());
        while !data.is_char_boundary(end) {
            end -= 1;
        }
        chunks.push(json!({ "dataBase64": STANDARD.encode(&data.as_bytes()[start..end]) }));
        start = end;
    }
    chunks
}

pub fn clamp_size(cols: u32, rows: u32) -> (u32, u32) {
    (cols.clamp(10, 500), rows.clamp(5, 300))
}

struct Session {
    /// The base path of the device or SSH server the shell runs on.
    base: String,
    screen: Screen,
    last_output: Instant,
}

static SESSIONS: Mutex<Option<HashMap<String, Session>>> = Mutex::new(None);

fn with_session<T>(sid: &str, f: impl FnOnce(Option<&mut Session>) -> T) -> T {
    let mut guard = SESSIONS.lock().unwrap();
    let map = guard.get_or_insert_with(HashMap::new);
    f(map.get_mut(sid))
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalStart {
    pub session_id: String,
    /// "Terminal — <device>".
    pub title: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalRead {
    /// The whole text when it changed; None when nothing new came.
    pub text: Option<String>,
    /// The shell is gone ("Oturum kapandı.").
    pub closed: bool,
    /// Why this read failed (the screen keeps reading).
    pub error: Option<String>,
    /// Read again after this many milliseconds.
    pub next_ms: u64,
}

fn session_id_ok(sid: &str) -> Result<(), String> {
    if valid_id(sid) {
        Ok(())
    } else {
        Err(SESSION_CLOSED.into())
    }
}

/// Starts a shell on the device or shared SSH server (`name`: the SSH
/// server's name for the title).
#[tauri::command]
pub async fn terminal_open(
    app: tauri::AppHandle,
    id: String,
    cols: u32,
    rows: u32,
    kind: Option<String>,
    name: Option<String>,
) -> Result<TerminalStart, String> {
    let target = target(kind.as_deref(), &id)?;
    let (cols, rows) = clamp_size(cols, rows);
    let name = target.name(&app, name.as_deref());
    let (api, token) = crate::session(&app)?;
    let body = call(
        &api,
        &token,
        &target,
        reqwest::Method::POST,
        "/terminal",
        Some(json!({ "cols": cols, "rows": rows })),
    )
    .await?;
    let sid = body
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| valid_id(s))
        .ok_or("Terminal açılamadı: sunucunun yanıtı anlaşılamadı.")?
        .to_lowercase();
    let mut guard = SESSIONS.lock().unwrap();
    guard.get_or_insert_with(HashMap::new).insert(
        sid.clone(),
        Session {
            base: target.base(),
            screen: Screen::default(),
            last_output: Instant::now(),
        },
    );
    Ok(TerminalStart {
        session_id: sid,
        title: format!("Terminal — {name}"),
    })
}

/// Reads what the shell printed since the last read.
#[tauri::command]
pub async fn terminal_poll(
    app: tauri::AppHandle,
    id: String,
    session_id: String,
    kind: Option<String>,
) -> Result<TerminalRead, String> {
    let target = target(kind.as_deref(), &id)?;
    session_id_ok(&session_id)?;
    let base = target.base();
    let known = with_session(&session_id, |s| s.is_some_and(|s| s.base == base));
    if !known {
        return Ok(TerminalRead {
            closed: true,
            error: Some(SESSION_CLOSED.into()),
            ..TerminalRead::default()
        });
    }
    if !crate::window_visible(&app) {
        return Ok(TerminalRead {
            next_ms: 1500,
            ..TerminalRead::default()
        });
    }
    let (api, token) = crate::session(&app)?;
    let path = target.path(&terminal_rest(&session_id, ""));
    let answer = api.raw(&token, reqwest::Method::GET, &path, None).await;
    let (status, body) = match answer {
        Ok(pair) => pair,
        Err(e) => {
            return Ok(TerminalRead {
                error: Some(e.message()),
                next_ms: 1500,
                ..TerminalRead::default()
            })
        }
    };
    if session_gone(status, &body) {
        SESSIONS
            .lock()
            .unwrap()
            .get_or_insert_with(HashMap::new)
            .remove(&session_id);
        return Ok(TerminalRead {
            closed: true,
            error: Some(SESSION_CLOSED.into()),
            ..TerminalRead::default()
        });
    }
    if status != 200 {
        return Ok(TerminalRead {
            error: Some(error_for(&target, status, &body)),
            next_ms: 1500,
            ..TerminalRead::default()
        });
    }
    let bytes = body
        .get("dataBase64")
        .and_then(Value::as_str)
        .and_then(|b| STANDARD.decode(b).ok())
        .or_else(|| {
            body.get("text")
                .and_then(Value::as_str)
                .map(|t| t.as_bytes().to_vec())
        })
        .unwrap_or_default();
    let remaining = body
        .get("remainingBytes")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let mut replies = Vec::new();
    let read = with_session(&session_id, |s| {
        let Some(s) = s else {
            return TerminalRead {
                closed: true,
                error: Some(SESSION_CLOSED.into()),
                ..TerminalRead::default()
            };
        };
        let text = if bytes.is_empty() {
            None
        } else {
            s.last_output = Instant::now();
            s.screen.feed(&bytes);
            replies = s.screen.take_replies();
            Some(s.screen.text())
        };
        TerminalRead {
            text,
            closed: false,
            error: None,
            next_ms: next_poll_ms(remaining, s.last_output.elapsed().as_millis()),
        }
    });
    let input = target.path(&terminal_rest(&session_id, "/input"));
    for reply in replies {
        let body = json!({ "dataBase64": STANDARD.encode(reply) });
        // Best effort: a lost reply shows as a shell that waits; the next
        // query is answered again.
        let _ = api
            .raw(&token, reqwest::Method::POST, &input, Some(body))
            .await;
    }
    Ok(read)
}

/// Types into the shell (the window sends one batch at a time, in order).
#[tauri::command]
pub async fn terminal_send(
    app: tauri::AppHandle,
    id: String,
    session_id: String,
    data: String,
    kind: Option<String>,
) -> Result<(), String> {
    let target = target(kind.as_deref(), &id)?;
    session_id_ok(&session_id)?;
    let (api, token) = crate::session(&app)?;
    let path = target.path(&terminal_rest(&session_id, "/input"));
    for chunk in input_chunks(&data) {
        match api
            .raw(&token, reqwest::Method::POST, &path, Some(chunk))
            .await
        {
            Ok((200, body)) if body.get("ok").and_then(Value::as_bool) != Some(false) => {}
            Ok((status, body)) if session_gone(status, &body) => return Err(SESSION_CLOSED.into()),
            Ok((status, body)) => return Err(error_for(&target, status, &body)),
            Err(e) => return Err(e.message()),
        }
    }
    Ok(())
}

/// The view's size changed.
#[tauri::command]
pub async fn terminal_resize(
    app: tauri::AppHandle,
    id: String,
    session_id: String,
    cols: u32,
    rows: u32,
    kind: Option<String>,
) -> Result<(), String> {
    let target = target(kind.as_deref(), &id)?;
    session_id_ok(&session_id)?;
    let (cols, rows) = clamp_size(cols, rows);
    let (api, token) = crate::session(&app)?;
    call(
        &api,
        &token,
        &target,
        reqwest::Method::POST,
        &terminal_rest(&session_id, "/resize"),
        Some(json!({ "cols": cols, "rows": rows })),
    )
    .await
    .map(|_| ())
}

/// The screen closed: stop the shell (best effort).
#[tauri::command]
pub async fn terminal_close(
    app: tauri::AppHandle,
    id: String,
    session_id: String,
    kind: Option<String>,
) -> Result<(), String> {
    let target = target(kind.as_deref(), &id)?;
    session_id_ok(&session_id)?;
    SESSIONS
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .remove(&session_id);
    let (api, token) = crate::session(&app)?;
    let path = target.path(&terminal_rest(&session_id, ""));
    let _ = api.raw(&token, reqwest::Method::DELETE, &path, None).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen(chunks: &[&[u8]]) -> String {
        let mut s = Screen::default();
        for c in chunks {
            s.feed(c);
        }
        s.text()
    }

    #[test]
    fn screen_answers_cursor_position_query() {
        let mut screen = Screen::default();
        screen.feed(b"\x1b[6n");
        screen.feed(b"\x1b[?6n\x1b[5n");
        assert_eq!(screen.take_replies(), vec!["\x1b[1;1R"]);
        assert!(screen.take_replies().is_empty());
        assert_eq!(screen.text(), "");
    }

    #[test]
    fn strips_escape_sequences() {
        assert_eq!(
            screen(&[b"\x1b[1;32muser@host\x1b[0m:~$ ls\r\n"]),
            "user@host:~$ ls\n"
        );
        // OSC title with BEL and with ESC \, bracketed paste, charset.
        assert_eq!(
            screen(&[b"\x1b]0;title\x07a\x1b]2;t\x1b\\b\x1b[?2004hc\x1b(Bd"]),
            "abcd"
        );
        // A sequence split between two reads.
        assert_eq!(screen(&[b"x\x1b[3", b"1my"]), "xy");
        assert_eq!(screen(&[b"x\x1b", b"=y"]), "xy");
    }

    #[test]
    fn carriage_return_and_backspace() {
        assert_eq!(screen(&[b"progress 10%\rprogress 50%"]), "progress 50%");
        assert_eq!(screen(&[b"abc\x08\x08X"]), "aXc");
        assert_eq!(screen(&[b"abc\x08 \x08"]), "ab ");
        assert_eq!(screen(&[b"long line\rab\x1b[K"]), "ab");
        assert_eq!(screen(&[b"a\tb"]), "a       b");
        assert_eq!(screen(&[b"one\r\ntwo\nthree"]), "one\ntwo\nthree");
        assert_eq!(screen(&[b"old\n\x1b[H\x1b[2Jnew"]), "new");
    }

    #[test]
    fn utf8_split_between_reads() {
        let text = "çğü€";
        let bytes = text.as_bytes();
        let mut s = Screen::default();
        for b in bytes {
            s.feed(&[*b]);
        }
        assert_eq!(s.text(), text);
        assert_eq!(utf8_complete_len(&[0x61, 0xE2, 0x82]), 1);
        assert_eq!(utf8_complete_len(&[0x61, 0xE2, 0x82, 0xAC]), 4);
    }

    #[test]
    fn keeps_the_last_lines() {
        let mut s = Screen::default();
        for i in 0..(MAX_LINES + 50) {
            s.feed(format!("line {i}\n").as_bytes());
        }
        let text = s.text();
        assert!(text.starts_with("line 50\n"));
        assert_eq!(text.lines().count(), MAX_LINES);
    }

    #[test]
    fn poll_cadence() {
        assert_eq!(next_poll_ms(10, 50_000), 0);
        assert_eq!(next_poll_ms(0, 500), 400);
        assert_eq!(next_poll_ms(0, 9_999), 400);
        assert_eq!(next_poll_ms(0, 10_000), 1500);
    }

    #[test]
    fn input_in_chunks() {
        assert!(input_chunks("").is_empty());
        let one = input_chunks("ls\n");
        assert_eq!(one, vec![json!({"dataBase64": "bHMK"})]);
        let big = "ç".repeat(40 * 1024);
        let chunks = input_chunks(&big);
        assert_eq!(chunks.len(), 2);
        let mut joined = Vec::new();
        for c in &chunks {
            let b64 = c["dataBase64"].as_str().unwrap();
            assert!(b64.len() <= 64 * 1024);
            joined.extend(STANDARD.decode(b64).unwrap());
        }
        assert_eq!(String::from_utf8(joined).unwrap(), big);
        assert_eq!(clamp_size(2, 1000), (10, 300));
    }

    #[test]
    fn paths() {
        assert_eq!(separator("C:\\Users\\a"), '\\');
        assert_eq!(separator("/home/a"), '/');
        assert_eq!(separator("C:/x\\y"), '/');
        assert_eq!(join("/home/a", "b"), "/home/a/b");
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(join("C:\\Users", "x.txt"), "C:\\Users\\x.txt");
        assert_eq!(join("C:\\", "x"), "C:\\x");

        assert_eq!(parent_within("/home/a", "/home/a"), None);
        assert_eq!(parent_within("/home/a/", "/home/a"), None);
        assert_eq!(
            parent_within("/home/a/b/c", "/home/a").as_deref(),
            Some("/home/a/b")
        );
        assert_eq!(
            parent_within("/home/a/b", "/home/a/").as_deref(),
            Some("/home/a")
        );
        assert_eq!(parent_within("/etc", "/").as_deref(), Some("/"));
        assert_eq!(parent_within("/", "/"), None);
        // Never above the root it came from.
        assert_eq!(
            parent_within("/home/ab", "/home/a").as_deref(),
            Some("/home/a")
        );
        assert_eq!(
            parent_within("C:\\Users\\a\\Docs", "C:\\Users\\a").as_deref(),
            Some("C:\\Users\\a")
        );
        assert_eq!(parent_within("c:\\users\\A", "C:\\Users\\a"), None);
        assert_eq!(parent_within("C:\\Users", "C:\\").as_deref(), Some("C:\\"));
        assert_eq!(parent_within("C:\\", "C:\\"), None);

        assert_eq!(base_name("/home/a/note.txt"), "note.txt");
        assert_eq!(base_name("C:\\x\\Docs\\"), "Docs");
        assert_eq!(base_name("/"), "/");

        assert_eq!(valid_name("  new  ").unwrap(), "new");
        assert!(valid_name("").is_err());
        assert!(valid_name("..").is_err());
        assert!(valid_name("a/b").is_err());
        assert!(valid_name("a\\b").is_err());
    }

    #[test]
    fn listing_sorted_folders_first() {
        let body = json!({"path": "/srv", "items": [
            {"name": "b.txt", "path": "/srv/b.txt", "type": "file", "size": 2048},
            {"name": "Zeta", "path": "/srv/Zeta", "type": "directory", "size": 4096},
            {"name": "a.txt", "path": "/srv/a.txt", "type": "file", "size": 10},
            {"name": "alpha", "path": "/srv/alpha", "type": "directory"},
            {"name": "sock", "type": "other"},
            {"name": ""},
            "junk"
        ]});
        let l = parse_listing(&body, "/srv", "/srv").unwrap();
        let names: Vec<_> = l.items.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(names, ["alpha", "Zeta", "a.txt", "b.txt", "sock"]);
        assert_eq!(l.items[3].size_text, "2 KB");
        assert_eq!(l.items[0].size_text, "");
        assert_eq!(l.items[4].path, "/srv/sock");
        assert_eq!(l.parent, None);
        assert_eq!(
            parse_listing(&body, "/srv/x", "/srv")
                .unwrap()
                .parent
                .as_deref(),
            Some("/srv")
        );
        assert!(parse_listing(&json!({"ok": false}), "/", "/").is_none());
    }

    #[test]
    fn roots_and_files() {
        let r =
            parse_roots(&json!({"path": null, "roots": ["/home/a", "", 3], "fileWrites": true}));
        assert_eq!(r.roots, ["/home/a"]);
        assert!(r.file_writes);
        assert!(!parse_roots(&json!({"roots": []})).file_writes);

        let sha = "a".repeat(64);
        let f = parse_file(
            &json!({"encoding": "utf8", "content": "hi", "size": 2, "sha256": sha}),
            "/x/n.txt",
        )
        .unwrap();
        assert_eq!(f.text.as_deref(), Some("hi"));
        assert_eq!(f.name, "n.txt");
        assert_eq!(f.sha256.as_deref(), Some(sha.as_str()));
        let bin = parse_file(
            &json!({"encoding": "base64", "content": "AAE=", "size": 2}),
            "/x/b",
        )
        .unwrap();
        assert!(bin.text.is_none() && bin.sha256.is_none());

        let dev = device();
        assert_eq!(
            save_body(&dev, "/x/n.txt", "hi", Some(&sha)).unwrap(),
            json!({"path": "/x/n.txt", "contentBase64": "aGk=", "expectedSha256": sha})
        );
        assert_eq!(
            save_body(&dev, "/x/n.txt", "", None).unwrap(),
            json!({"path": "/x/n.txt", "contentBase64": ""})
        );
        assert!(save_body(&dev, "/x", &"a".repeat(FILE_MAX_BYTES + 1), None).is_err());
        assert_eq!(query_path("/a b/ç&x"), "%2Fa+b%2F%C3%A7%26x");
    }

    const DEVICE_ID: &str = "0b5a2c7e-1d3f-4a6b-8c9d-0e1f2a3b4c5d";
    const SSH_ID: &str = "ssh-0123456789abcdef01234567";
    const SID: &str = "6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5";

    fn device() -> Target {
        Target::parse(None, DEVICE_ID).unwrap()
    }

    fn ssh() -> Target {
        Target::parse(Some("ssh"), SSH_ID).unwrap()
    }

    #[test]
    fn ssh_paths() {
        let base = format!("/api/ssh-targets/{SSH_ID}");
        let s = ssh();
        assert_eq!(s.path("/files"), format!("{base}/files"));
        assert_eq!(
            s.path(&with_path("/files", "/home/a b")),
            format!("{base}/files?path=%2Fhome%2Fa+b")
        );
        assert_eq!(
            s.path(&with_path("/files/content", "/etc/hosts")),
            format!("{base}/files/content?path=%2Fetc%2Fhosts")
        );
        assert_eq!(s.path("/files/mkdir"), format!("{base}/files/mkdir"));
        assert_eq!(s.path("/terminal"), format!("{base}/terminal"));
        assert_eq!(
            s.path(&terminal_rest(SID, "")),
            format!("{base}/terminal/{SID}")
        );
        assert_eq!(
            s.path(&terminal_rest(SID, "/input")),
            format!("{base}/terminal/{SID}/input")
        );
        assert_eq!(
            s.path(&terminal_rest(SID, "/resize")),
            format!("{base}/terminal/{SID}/resize")
        );
        assert_eq!(
            device().path("/files"),
            format!("/api/devices/{DEVICE_ID}/files")
        );
        // Nothing else reaches a URL.
        assert!(target(Some("ssh"), "ssh-XYZ").is_err());
        assert!(target(Some("ssh"), "../devices").is_err());
        assert!(target(Some("other"), SSH_ID).is_err());
        assert!(target(None, "not-an-id").is_err());
        assert_eq!(target(None, DEVICE_ID).unwrap(), device());
        assert_eq!(target(Some("device"), DEVICE_ID).unwrap(), device());
    }

    #[test]
    fn ssh_errors_and_limits() {
        let s = ssh();
        assert_eq!(
            error_for(&s, 409, &json!({"error": "connector_offline"})),
            crate::containers::CONNECTOR_OFFLINE
        );
        assert_eq!(
            error_for(&s, 403, &json!({"error": "readonly_preset"})),
            crate::containers::READONLY
        );
        assert_eq!(
            error_for(&s, 404, &json!({"error": "target_not_found"})),
            crate::containers::SSH_NOT_FOUND
        );
        assert_eq!(
            error_for(&s, 413, &json!({"error": "file_too_large"})),
            SSH_TOO_LARGE
        );
        assert_eq!(
            error_for(&device(), 413, &json!({"error": "file_too_large"})),
            TOO_LARGE
        );
        assert_eq!(
            error_for(&s, 403, &json!({"error": "forbidden"})),
            FORBIDDEN
        );
        assert_eq!(
            error_for(&s, 422, &json!({"ok": false, "error": "No such file"})),
            "No such file"
        );
        // A device keeps its own wording.
        assert_eq!(
            error_for(&device(), 409, &json!({"error": "device_offline"})),
            OFFLINE
        );

        // 1 MiB on an SSH server, 2 MB on a device.
        assert_eq!(file_max(&s), SSH_FILE_MAX_BYTES);
        let big = "a".repeat(SSH_FILE_MAX_BYTES + 1);
        assert_eq!(save_body(&s, "/x", &big, None).unwrap_err(), SSH_TOO_LARGE);
        assert!(save_body(&device(), "/x", &big, None).is_ok());

        // A gone SSH session reads as "Oturum kapandı."; an unknown server does not.
        assert!(session_gone(
            404,
            &json!({"error": "terminal session not found"})
        ));
        assert!(session_gone(
            422,
            &json!({"ok": false, "error": "terminal session exited"})
        ));
        assert!(!session_gone(404, &json!({"error": "target_not_found"})));
        assert!(!session_gone(409, &json!({"error": "connector_offline"})));
    }

    #[test]
    fn errors_in_words() {
        assert_eq!(
            error_text(409, &json!({"error": "device_offline"})),
            OFFLINE
        );
        assert_eq!(
            error_text(403, &json!({"error": "forbidden", "requiredRole": "admin"})),
            FORBIDDEN
        );
        assert!(error_text(404, &json!({"error": "device_not_found"})).contains("bulunamadı"));
        assert_eq!(
            error_text(
                422,
                &json!({"ok": false, "error": "fs_write failed: file_changed_since_read"})
            ),
            FILE_CHANGED
        );
        assert_eq!(
            error_text(
                422,
                &json!({"ok": false, "error": "path outside allowed roots"})
            ),
            "path outside allowed roots"
        );
        assert_eq!(
            error_text(422, &json!({"error": "x", "message": "Mesaj"})),
            "Mesaj"
        );
        assert_eq!(
            error_text(400, &json!({"error": "invalid_request"})),
            "İstek geçersiz."
        );
        assert!(error_text(500, &Value::Null).contains("500"));

        assert!(session_gone(
            422,
            &json!({"ok": false, "error": "terminal session not found"})
        ));
        assert!(session_gone(
            422,
            &json!({"ok": false, "error": "shell exited"})
        ));
        assert!(!session_gone(
            422,
            &json!({"ok": false, "error": "agent timed out"})
        ));
        assert!(!session_gone(404, &json!({"error": "device_not_found"})));
    }
}
