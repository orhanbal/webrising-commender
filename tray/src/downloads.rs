//! "Uygulamaları indir": every WECOMMANDER app lists the other apps' packages
//! itself, so nobody has to go to the website. The list comes from the
//! gateway's GET /api/public/downloads (verified GitHub release assets, no
//! sign-in); the QR code for the phone from GET
//! /api/public/download-qr/android.svg, which encodes the short
//! <server>/download/android link. "İndir" saves a package into the
//! Downloads folder with progress ("download-progress" events), then
//! "Klasörde göster". Same rules as the Windows, Mac and phone apps.
use base64::Engine;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;

/// Every package is a GitHub release asset of the releases repository; the app downloads nothing else.
pub const TRUSTED_PREFIX: &str =
    "https://github.com/orhanbal/wecommander-releases/releases/download/";
/// Where the releases were before the code repository was made private; the
/// server lists them from there until then, so they stay trusted.
pub const LEGACY_TRUSTED_PREFIX: &str =
    "https://github.com/orhanbal/webrising-commender/releases/download/";

/// The platforms in screen order. iOS has no downloadable build yet.
pub const ORDER: [&str; 5] = ["windows", "macos", "linux", "android", "ios"];

#[derive(Clone, Debug, PartialEq)]
pub struct Asset {
    pub name: String,
    /// Bytes; 0 when the server did not know it.
    pub size: u64,
    pub url: String,
    pub platform: &'static str,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Info {
    pub available: bool,
    pub tag_name: Option<String>,
    pub assets: Vec<Asset>,
    pub macos_build: Option<u64>,
}

impl Info {
    fn asset(&self, platform: &str) -> Option<&Asset> {
        self.assets.iter().find(|a| a.platform == platform)
    }
}

/// One line of the screen, as the window draws it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub platform: &'static str,
    pub title: &'static str,
    /// File name, "" when there is nothing to download.
    pub name: String,
    /// "45,2 MB"; "" when not known.
    pub size: String,
    pub release_tag: Option<String>,
    pub this_device: bool,
    /// "Yüklü: 1.0.410 · En yeni: 1.0.412" on this device's row; "" otherwise.
    pub version_line: String,
    /// A note instead of a button (iOS, or a package that is not published).
    pub note: Option<String>,
    pub downloadable: bool,
    /// The short link that always leads to the newest package (the QR code encodes it).
    pub short_link: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    /// "ready", "unavailable" or "failed".
    pub state: &'static str,
    pub rows: Vec<Row>,
}

/// The server's platform name; None for one this app does not know.
pub fn platform_of(value: &str) -> Option<&'static str> {
    let v = value.trim().to_ascii_lowercase();
    ORDER.iter().copied().find(|p| *p == v)
}

pub fn is_trusted(url: &str) -> bool {
    (url.starts_with(TRUSTED_PREFIX) || url.starts_with(LEGACY_TRUSTED_PREFIX))
        && !url.contains("..")
        && url::Url::parse(url)
            .is_ok_and(|u| u.scheme() == "https" && u.host_str() == Some("github.com"))
}

/// Reads /api/public/downloads; None when the answer is not that shape.
/// Assets of an unknown platform, without a name or from anywhere but the
/// repository's releases are left out.
pub fn parse(json: &Value) -> Option<Info> {
    let o = json.as_object()?;
    let available = o.get("available")?.as_bool()?;
    let mut assets: Vec<Asset> = Vec::new();
    for a in o
        .get("assets")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(name) = a
            .get("name")
            .and_then(Value::as_str)
            .filter(|n| !n.is_empty())
        else {
            continue;
        };
        let Some(url) = a
            .get("url")
            .and_then(Value::as_str)
            .filter(|u| is_trusted(u))
        else {
            continue;
        };
        let Some(platform) = a
            .get("platform")
            .and_then(Value::as_str)
            .and_then(platform_of)
        else {
            continue;
        };
        if platform == "ios" || assets.iter().any(|x| x.platform == platform) {
            continue;
        }
        let size = a
            .get("size")
            .and_then(Value::as_f64)
            .filter(|s| s.is_finite() && *s > 0.0)
            .map(|s| s as u64)
            .unwrap_or(0);
        assets.push(Asset {
            name: name.to_owned(),
            size,
            url: url.to_owned(),
            platform,
        });
    }
    let tag_name = o
        .get("tagName")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .map(str::to_owned);
    let macos_build = o
        .get("macosBuild")
        .and_then(Value::as_u64)
        .filter(|b| *b > 0);
    Some(Info {
        available: available && !assets.is_empty(),
        tag_name,
        assets,
        macos_build,
    })
}

pub fn title(platform: &str) -> &'static str {
    match platform {
        "windows" => "Windows — Yönetim Merkezi",
        "macos" => "macOS — Yönetim Merkezi",
        "linux" => "Linux — ajan",
        "android" => "Android",
        _ => "iPhone (iOS)",
    }
}

/// "45,2 MB" (1 MB = 1 048 576 bytes, Turkish decimal comma); "" when not known.
pub fn size_text(bytes: u64) -> String {
    if bytes == 0 {
        return String::new();
    }
    let mb = (bytes as f64 / 1_048_576.0).max(0.1);
    format!("{mb:.1} MB").replace('.', ",")
}

/// N of "ubuntu-preview-N"; None for any other tag.
pub fn preview_build(tag: Option<&str>) -> Option<u64> {
    tag?.strip_prefix("ubuntu-preview-")?
        .parse()
        .ok()
        .filter(|n| *n > 0)
}

/// N of "1.0.N"; None for a developer build ("0.1.0").
pub fn version_build(version: &str) -> Option<u64> {
    let parts: Vec<&str> = version.trim().split('.').collect();
    if parts.len() != 3 || parts[0] == "0" {
        return None;
    }
    parts[2].parse().ok().filter(|n| *n > 0)
}

/// "Yüklü: 1.0.58 · En yeni: 1.0.60", "Yüklü: 1.0.60 (güncel)" or "Yüklü: 1.0.58".
pub fn version_line(installed: &str, latest: Option<u64>) -> String {
    match (version_build(installed), latest) {
        (Some(i), Some(l)) if i >= l => format!("Yüklü: {installed} (güncel)"),
        (_, Some(l)) => format!("Yüklü: {installed} · En yeni: 1.0.{l}"),
        _ => format!("Yüklü: {installed}"),
    }
}

/// The platform this app runs on.
pub fn this_platform() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

pub fn short_link(server: &str, platform: &str) -> Option<String> {
    (platform != "ios").then(|| {
        format!(
            "{}/download/{platform}",
            server.trim().trim_end_matches('/')
        )
    })
}

pub fn rows(info: &Info, server: &str, this_device: &str, installed: &str) -> Vec<Row> {
    ORDER
        .iter()
        .map(|&p| {
            let asset = info.asset(p);
            let release_tag = match p {
                "macos" => info.macos_build.map(|b| format!("macos-preview-{b}")),
                "ios" => None,
                _ => info.tag_name.clone(),
            };
            let version_line = if p == this_device && !installed.is_empty() {
                let latest = if p == "macos" {
                    info.macos_build
                } else {
                    preview_build(info.tag_name.as_deref())
                };
                version_line(installed, latest)
            } else {
                String::new()
            };
            let note = if p == "ios" {
                Some("App Store'a yakında; şimdilik Mac'te Xcode ile kurulur".to_owned())
            } else if asset.is_none() {
                Some("Bu paket şu an yayımlanmış değil.".to_owned())
            } else {
                None
            };
            Row {
                platform: p,
                title: title(p),
                name: asset.map(|a| a.name.clone()).unwrap_or_default(),
                size: asset.map(|a| size_text(a.size)).unwrap_or_default(),
                release_tag,
                this_device: p == this_device,
                version_line,
                note,
                downloadable: asset.is_some(),
                short_link: short_link(server, p),
            }
        })
        .collect()
}

pub fn view(info: Option<&Info>, server: &str, this_device: &str, installed: &str) -> View {
    match info {
        None => View {
            state: "failed",
            rows: vec![],
        },
        Some(i) if !i.available => View {
            state: "unavailable",
            rows: vec![],
        },
        Some(i) => View {
            state: "ready",
            rows: rows(i, server, this_device, installed),
        },
    }
}

/// A safe file name for the Downloads folder: the last path part, no
/// separators, reserved characters or leading dots.
pub fn safe_file_name(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = last
        .chars()
        .map(|c| {
            if (c as u32) < 32 || "<>:\"/\\|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned
        .trim()
        .trim_start_matches('.')
        .trim()
        .trim_end_matches(['.', ' ']);
    if cleaned.is_empty() {
        "WECOMMANDER-download".to_owned()
    } else {
        cleaned.chars().take(200).collect()
    }
}

/// Where a download is saved: <folder>/<name>, or "<stem> (2).<ext>" and up
/// when a file of that name is already there (nothing is overwritten).
pub fn destination(folder: &Path, name: &str, exists: impl Fn(&Path) -> bool) -> PathBuf {
    let safe = safe_file_name(name);
    let first = folder.join(&safe);
    if !exists(&first) {
        return first;
    }
    let (stem, ext) = match safe.rfind('.') {
        Some(i) if i > 0 => (&safe[..i], &safe[i..]),
        _ => (safe.as_str(), ""),
    };
    for i in 2..=999 {
        let candidate = folder.join(format!("{stem} ({i}){ext}"));
        if !exists(&candidate) {
            return candidate;
        }
    }
    folder.join(format!("{}-{safe}", std::process::id()))
}

/// Whether a QR answer looks like an SVG image (anything else is not drawn).
pub fn looks_like_svg(data: &[u8]) -> bool {
    let head = String::from_utf8_lossy(&data[..data.len().min(512)])
        .trim()
        .to_ascii_lowercase();
    head.starts_with("<svg") || (head.starts_with("<?xml") && head.contains("<svg"))
}

// ---- commands called by the window ----

/// Paths this app saved, the only ones "Klasörde göster" opens.
static SAVED: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);

fn server(app: &AppHandle) -> String {
    app.state::<crate::AppState>()
        .inner
        .lock()
        .unwrap()
        .settings
        .server
        .clone()
}

fn client(timeout: Option<Duration>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .user_agent(concat!("wecommander-center/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(15));
    if let Some(t) = timeout {
        builder = builder.timeout(t);
    }
    builder.build().map_err(|e| e.to_string())
}

async fn fetch_info(server: &str) -> Option<Info> {
    let response = client(Some(Duration::from_secs(20)))
        .ok()?
        .get(format!(
            "{}/api/public/downloads",
            server.trim_end_matches('/')
        ))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    parse(&response.json::<Value>().await.ok()?)
}

/// The screen's rows (no sign-in needed).
#[tauri::command]
pub async fn downloads_list(app: AppHandle) -> Result<View, String> {
    let server = server(&app);
    let info = fetch_info(&server).await;
    Ok(view(
        info.as_ref(),
        &server,
        this_platform(),
        crate::VERSION,
    ))
}

/// The QR code of the short Android link as a data: URL (the window's
/// content policy allows images only from itself and data:).
#[tauri::command]
pub async fn downloads_qr(app: AppHandle) -> Result<String, String> {
    let server = server(&app);
    let response = client(Some(Duration::from_secs(20)))?
        .get(format!(
            "{}/api/public/download-qr/android.svg",
            server.trim_end_matches('/')
        ))
        .send()
        .await
        .map_err(|_| "QR kodu alınamadı.".to_owned())?;
    if !response.status().is_success() {
        return Err("QR kodu alınamadı.".into());
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|_| "QR kodu alınamadı.".to_owned())?;
    if bytes.len() > 256 * 1024 || !looks_like_svg(&bytes) {
        return Err("QR kodu alınamadı.".into());
    }
    Ok(format!(
        "data:image/svg+xml;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&bytes)
    ))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    platform: String,
    /// 0–1; None while the size is unknown.
    fraction: Option<f64>,
}

/// Downloads a platform's package into the Downloads folder; returns the saved path.
#[tauri::command]
pub async fn downloads_fetch(app: AppHandle, platform: String) -> Result<String, String> {
    let server = server(&app);
    let info = fetch_info(&server)
        .await
        .ok_or("İndirme bilgisi alınamadı")?;
    let platform = platform_of(&platform).ok_or("Bilinmeyen platform.")?;
    let asset = info
        .asset(platform)
        .cloned()
        .ok_or("Bu paket şu an yayımlanmış değil.")?;
    if !is_trusted(&asset.url) {
        return Err("Bu indirme bağlantısına güvenilmiyor.".into());
    }
    let folder = app
        .path()
        .download_dir()
        .map_err(|_| "İndirilenler klasörü bulunamadı.".to_owned())?;
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    let path = destination(&folder, &asset.name, |p| {
        p.exists() || part_path(p).exists()
    });
    let part = part_path(&path);
    let result = save(&app, &asset, &part).await;
    if let Err(e) = result {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    std::fs::rename(&part, &path).map_err(|e| e.to_string())?;
    SAVED
        .lock()
        .unwrap()
        .get_or_insert_with(HashSet::new)
        .insert(path.clone());
    Ok(path.to_string_lossy().into_owned())
}

fn part_path(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(".part");
    PathBuf::from(s)
}

async fn save(app: &AppHandle, asset: &Asset, part: &Path) -> Result<(), String> {
    use std::io::Write;
    let failed = || "İndirilemedi. Bağlantını denetleyip yeniden dene.".to_owned();
    let mut response = client(None)?
        .get(&asset.url)
        .send()
        .await
        .map_err(|_| failed())?;
    if !response.status().is_success() {
        return Err(failed());
    }
    let total = response
        .content_length()
        .filter(|n| *n > 0)
        .or((asset.size > 0).then_some(asset.size));
    let mut file = std::fs::File::create(part).map_err(|e| e.to_string())?;
    let mut done: u64 = 0;
    let mut shown: i64 = -1;
    let emit = |fraction: Option<f64>| {
        let _ = app.emit(
            "download-progress",
            Progress {
                platform: asset.platform.to_owned(),
                fraction,
            },
        );
    };
    emit(total.map(|_| 0.0));
    while let Some(chunk) = tokio::time::timeout(Duration::from_secs(60), response.chunk())
        .await
        .map_err(|_| failed())?
        .map_err(|_| failed())?
    {
        file.write_all(&chunk).map_err(|e| e.to_string())?;
        done += chunk.len() as u64;
        if let Some(t) = total {
            let percent = (done.saturating_mul(100) / t).min(100) as i64;
            if percent != shown {
                shown = percent;
                emit(Some(percent as f64 / 100.0));
            }
        }
    }
    file.flush().map_err(|e| e.to_string())?;
    emit(Some(1.0));
    Ok(())
}

/// "Klasörde göster" for a file this app downloaded.
#[tauri::command]
pub fn downloads_reveal(app: AppHandle, path: String) -> Result<(), String> {
    let path = PathBuf::from(path);
    let known = SAVED
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|s| s.contains(&path));
    if !known || !path.exists() {
        return Err("Dosya bulunamadı.".into());
    }
    app.opener()
        .reveal_item_in_dir(&path)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const BASE: &str = "https://github.com/orhanbal/webrising-commender/releases/download/";

    fn sample() -> Value {
        json!({
            "available": true,
            "releaseUrl": "https://github.com/orhanbal/webrising-commender/releases/tag/ubuntu-preview-412",
            "tagName": "ubuntu-preview-412",
            "macosBuild": 60,
            "assets": [
                {"name": "WECOMMANDER-Center-windows-x64.zip", "size": 47395635, "url": format!("{BASE}ubuntu-preview-412/WECOMMANDER-Center-windows-x64.zip"), "platform": "windows"},
                {"name": "WECOMMANDER-Center-macos.zip", "size": 31457280, "url": format!("{BASE}macos-preview-60/WECOMMANDER-Center-macos.zip"), "platform": "macos"},
                {"name": "wecommander-agent_0.1.412_amd64.deb", "size": 9000000, "url": format!("{BASE}ubuntu-preview-412/wecommander-agent_0.1.412_amd64.deb"), "platform": "linux"},
                {"name": "WECOMMANDER-android.apk", "size": 12582912, "url": format!("{BASE}ubuntu-preview-412/WECOMMANDER-android.apk"), "platform": "android"},
                {"name": "evil.exe", "size": 1, "url": "https://evil.example.com/evil.exe", "platform": "windows"},
                {"name": "x.ipa", "size": 1, "url": format!("{BASE}t/x.ipa"), "platform": "ios"},
                {"name": "x.bin", "size": 1, "url": format!("{BASE}t/x.bin"), "platform": "beos"}
            ]
        })
    }

    #[test]
    fn parses_the_catalog_and_drops_untrusted_or_unknown_assets() {
        let info = parse(&sample()).unwrap();
        assert!(info.available);
        assert_eq!(info.tag_name.as_deref(), Some("ubuntu-preview-412"));
        assert_eq!(info.macos_build, Some(60));
        let platforms: Vec<_> = info.assets.iter().map(|a| a.platform).collect();
        assert_eq!(platforms, ["windows", "macos", "linux", "android"]);
        assert_eq!(info.asset("windows").unwrap().size, 47395635);
        assert!(info.asset("ios").is_none());
    }

    #[test]
    fn bad_answers_are_not_a_catalog() {
        assert!(parse(&json!([])).is_none());
        assert!(parse(&json!({"assets": []})).is_none());
        assert!(parse(&json!({"available": "yes"})).is_none());
        let none =
            parse(&json!({"available": false, "releaseUrl": "x", "tagName": null, "assets": []}))
                .unwrap();
        assert!(!none.available);
        assert_eq!(
            view(Some(&none), "https://x", "linux", "1.0.1").state,
            "unavailable"
        );
        assert_eq!(view(None, "https://x", "linux", "1.0.1").state, "failed");
        let untrusted = json!({"available": true, "assets": [{"name": "a", "url": "https://evil.example.com/a", "platform": "android"}]});
        assert!(!parse(&untrusted).unwrap().available);
    }

    #[test]
    fn maps_platform_names() {
        assert_eq!(platform_of("windows"), Some("windows"));
        assert_eq!(platform_of(" MacOS "), Some("macos"));
        assert_eq!(platform_of("linux"), Some("linux"));
        assert_eq!(platform_of("android"), Some("android"));
        assert_eq!(platform_of("ios"), Some("ios"));
        assert_eq!(platform_of("beos"), None);
        assert!(["windows", "macos", "linux"].contains(&this_platform()));
    }

    #[test]
    fn formats_sizes() {
        assert_eq!(size_text(0), "");
        assert_eq!(size_text(47395635), "45,2 MB");
        assert_eq!(size_text(1), "0,1 MB");
        assert_eq!(size_text(12582912), "12,0 MB");
    }

    #[test]
    fn rows_mark_this_device_and_compare_the_version() {
        let info = parse(&sample()).unwrap();
        let rows = rows(&info, "https://wecommander.app/", "linux", "1.0.410");
        assert_eq!(rows.iter().map(|r| r.platform).collect::<Vec<_>>(), ORDER);
        let linux = &rows[2];
        assert!(linux.this_device);
        assert_eq!(linux.version_line, "Yüklü: 1.0.410 · En yeni: 1.0.412");
        assert_eq!(linux.size, "8,6 MB");
        assert_eq!(rows[0].version_line, "");
        assert_eq!(rows[1].release_tag.as_deref(), Some("macos-preview-60"));
        assert_eq!(
            rows[3].short_link.as_deref(),
            Some("https://wecommander.app/download/android")
        );
        assert!(!rows[4].downloadable);
        assert!(rows[4].short_link.is_none());
        assert!(rows[4].note.as_deref().unwrap().contains("Xcode"));
        let mac = super::rows(&info, "https://x", "macos", "1.0.60");
        assert_eq!(mac[1].version_line, "Yüklü: 1.0.60 (güncel)");
        let dev = super::rows(&info, "https://x", "linux", "0.1.0");
        assert_eq!(dev[2].version_line, "Yüklü: 0.1.0 · En yeni: 1.0.412");
        assert_eq!(
            view(Some(&info), "https://x", "linux", "1.0.1").state,
            "ready"
        );
    }

    #[test]
    fn trusts_only_the_repository_releases() {
        assert!(is_trusted(&format!(
            "{BASE}ubuntu-preview-1/WECOMMANDER-android.apk"
        )));
        assert!(!is_trusted(
            "https://github.com/someone/else/releases/download/x/a.apk"
        ));
        assert!(!is_trusted(&format!("{BASE}../../evil/a.apk")));
        assert!(is_trusted(
            "https://github.com/orhanbal/wecommander-releases/releases/download/ubuntu-preview-1/a.apk"
        ));
    }

    #[test]
    fn picks_a_safe_free_file_name() {
        assert_eq!(safe_file_name("a.zip"), "a.zip");
        assert_eq!(safe_file_name("..\\..\\evil.exe"), "evil.exe");
        assert_eq!(safe_file_name("/etc/passwd"), "passwd");
        assert_eq!(safe_file_name(".hidden"), "hidden");
        assert_eq!(safe_file_name("a:b.zip"), "a_b.zip");
        assert_eq!(safe_file_name("..."), "WECOMMANDER-download");
        let folder = Path::new("/home/u/Downloads");
        let taken: HashSet<PathBuf> = [folder.join("a.zip"), folder.join("a (2).zip")]
            .into_iter()
            .collect();
        assert_eq!(
            destination(folder, "a.zip", |p| taken.contains(p)),
            folder.join("a (3).zip")
        );
        assert_eq!(
            destination(folder, "b.deb", |p| taken.contains(p)),
            folder.join("b.deb")
        );
        assert_eq!(part_path(&folder.join("b.deb")), folder.join("b.deb.part"));
    }

    #[test]
    fn recognises_svg() {
        assert!(looks_like_svg(
            b"<?xml version=\"1.0\"?>\n<svg xmlns=\"http://www.w3.org/2000/svg\"/>"
        ));
        assert!(looks_like_svg(b"  <svg/>"));
        assert!(!looks_like_svg(b"{\"error\":\"x\"}"));
        assert_eq!(preview_build(Some("ubuntu-preview-412")), Some(412));
        assert_eq!(preview_build(Some("macos-preview-60")), None);
        assert_eq!(version_build("1.0.412"), Some(412));
        assert_eq!(version_build("0.1.0"), None);
    }
}
