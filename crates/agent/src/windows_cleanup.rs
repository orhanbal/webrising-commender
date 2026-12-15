#![cfg_attr(not(windows), allow(dead_code))]
//! Safe disk cleanup on Windows, in the same shapes as the Linux one
//! (`wc_server::cleanup_scan` / `cleanup_run`), so the apps' "Çöz" for a
//! full disk and `server_cleanup_scan`/`server_cleanup_run` work there too.
//!
//! Only re-creatable files are removed: the agent user's temporary files
//! older than a day, Windows' own temporary folder (older than a week; what
//! this user may delete), crash dumps and Windows Error Reporting copies,
//! and the Recycle Bin. Files in use are skipped. Nothing outside these
//! folders is touched, links are never followed, and a run only takes the
//! ids it knows.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::Serialize;

const DAY: Duration = Duration::from_secs(24 * 60 * 60);

/// One cleanup the scan offers (the Linux scan's `Cleanup`).
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: String,
    pub title: String,
    pub detail: String,
    pub kb: u64,
    pub command: String,
    pub warning: String,
    pub docker: String,
    pub group: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Disk {
    pub device: String,
    pub fs_type: String,
    pub mount: String,
    pub size_kb: u64,
    pub used_kb: u64,
    pub avail_kb: u64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Scan {
    pub items: Vec<Item>,
    /// "user": the agent cleans what its own user may delete.
    pub privilege: String,
    pub disk: Option<Disk>,
    pub dockers: Vec<serde_json::Value>,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Outcome {
    pub id: String,
    pub ok: bool,
    pub message: String,
}

/// A folder whose old files a category removes.
#[derive(Debug, Clone, PartialEq)]
pub struct Folder {
    pub path: PathBuf,
    /// Files modified within this long are kept.
    pub keep_newer_than: Duration,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Kind {
    Folders(Vec<Folder>),
    RecycleBin,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Category {
    pub id: &'static str,
    pub title: &'static str,
    pub detail: &'static str,
    pub kind: Kind,
}

/// The categories for these folders (from the environment on Windows):
/// `temp` (%TEMP%), `windir` (%SystemRoot%), `local` (%LOCALAPPDATA%),
/// `program_data` (%ProgramData%). A category whose folders are all
/// unknown is left out.
pub fn categories(
    temp: Option<PathBuf>,
    windir: Option<PathBuf>,
    local: Option<PathBuf>,
    program_data: Option<PathBuf>,
) -> Vec<Category> {
    let mut out = Vec::new();
    let windows_temp = windir.as_ref().map(|w| w.join("Temp"));
    let mut temps = Vec::new();
    if let Some(t) = temp {
        temps.push(Folder {
            path: t,
            keep_newer_than: DAY,
        });
    }
    // The agent may run as SYSTEM, whose %TEMP% is Windows' own: once.
    if let Some(w) = windows_temp {
        if !temps.iter().any(|f| same_path(&f.path, &w)) {
            temps.push(Folder {
                path: w,
                keep_newer_than: 7 * DAY,
            });
        }
    }
    if !temps.is_empty() {
        out.push(Category {
            id: "temp",
            title: "Geçici dosyalar",
            detail: "Programların bıraktığı, bir günden (Windows'un kendi klasöründe bir haftadan) eski geçici dosyalar. Kullanımdaki dosyalar atlanır.",
            kind: Kind::Folders(temps),
        });
    }
    let mut dumps = Vec::new();
    if let Some(l) = &local {
        dumps.push(Folder {
            path: l.join("CrashDumps"),
            keep_newer_than: Duration::ZERO,
        });
        dumps.push(Folder {
            path: l.join("Microsoft").join("Windows").join("WER"),
            keep_newer_than: Duration::ZERO,
        });
    }
    if let Some(p) = &program_data {
        dumps.push(Folder {
            path: p.join("Microsoft").join("Windows").join("WER"),
            keep_newer_than: Duration::ZERO,
        });
    }
    if !dumps.is_empty() {
        out.push(Category {
            id: "crash-dumps",
            title: "Çökme dökümleri ve hata raporları",
            detail: "Çöken programların döküm dosyaları ve Windows Hata Bildirimi kopyaları.",
            kind: Kind::Folders(dumps),
        });
    }
    out.push(Category {
        id: "recycle-bin",
        title: "Geri Dönüşüm Kutusu",
        detail: "Silinip Geri Dönüşüm Kutusu'nda bekleyen dosyalar.",
        kind: Kind::RecycleBin,
    });
    out
}

fn same_path(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| {
        p.to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_lowercase()
    };
    norm(a) == norm(b)
}

fn old_enough(meta: &std::fs::Metadata, keep: Duration, now: SystemTime) -> bool {
    if keep.is_zero() {
        return true;
    }
    match meta.modified() {
        Ok(at) => now
            .duration_since(at)
            .map(|age| age >= keep)
            .unwrap_or(false),
        Err(_) => false,
    }
}

/// The size in KB of the files under `folder` that a cleanup would remove.
/// Links are not followed; unreadable entries are skipped.
pub fn measure(folder: &Folder, now: SystemTime) -> u64 {
    let mut bytes = 0u64;
    walk(&folder.path, &mut |path, meta| {
        let _ = path;
        if old_enough(meta, folder.keep_newer_than, now) {
            bytes = bytes.saturating_add(meta.len());
        }
    });
    bytes.div_ceil(1024)
}

/// Removes those files (and the folders left empty below `folder`; the
/// folder itself stays). Returns (files removed, KB freed, files skipped).
pub fn clean(folder: &Folder, now: SystemTime) -> (u64, u64, u64) {
    let (mut removed, mut bytes, mut skipped) = (0u64, 0u64, 0u64);
    let mut files = Vec::new();
    walk(&folder.path, &mut |path, meta| {
        if old_enough(meta, folder.keep_newer_than, now) {
            files.push((path.to_path_buf(), meta.len()));
        }
    });
    for (path, len) in files {
        match std::fs::remove_file(&path) {
            Ok(()) => {
                removed += 1;
                bytes = bytes.saturating_add(len);
            }
            Err(_) => skipped += 1,
        }
    }
    remove_empty_dirs(&folder.path, true);
    (removed, bytes.div_ceil(1024), skipped)
}

/// Every regular file below `root` (not `root` itself when it is a file),
/// without following links or junctions.
fn walk(root: &Path, visit: &mut dyn FnMut(&Path, &std::fs::Metadata)) {
    let Ok(meta) = std::fs::symlink_metadata(root) else {
        return;
    };
    if !meta.is_dir() || is_link(&meta) {
        return;
    }
    let mut stack = vec![root.to_path_buf()];
    let mut seen = 0usize;
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            seen += 1;
            if seen > 2_000_000 {
                return;
            }
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if is_link(&meta) {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                visit(&path, &meta);
            }
        }
    }
}

#[cfg(windows)]
fn is_link(meta: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    // FILE_ATTRIBUTE_REPARSE_POINT: symbolic links and junctions.
    meta.file_type().is_symlink() || meta.file_attributes() & 0x400 != 0
}

#[cfg(not(windows))]
fn is_link(meta: &std::fs::Metadata) -> bool {
    meta.file_type().is_symlink()
}

/// Removes empty folders below `dir`; `dir` itself only when `keep` is false.
fn remove_empty_dirs(dir: &Path, keep: bool) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(dir) else {
        return false;
    };
    if !meta.is_dir() || is_link(&meta) {
        return false;
    }
    let mut empty = true;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            match std::fs::symlink_metadata(&path) {
                Ok(m) if m.is_dir() && !is_link(&m) => {
                    if !remove_empty_dirs(&path, false) {
                        empty = false;
                    }
                }
                _ => empty = false,
            }
        }
    } else {
        return false;
    }
    if empty && !keep {
        return std::fs::remove_dir(dir).is_ok();
    }
    false
}

fn folders_text(folders: &[Folder]) -> String {
    folders
        .iter()
        .map(|f| {
            let days = f.keep_newer_than.as_secs() / 86_400;
            if days == 0 {
                format!("{}\\*", f.path.display())
            } else {
                format!("{}\\* ({days}+ gün)", f.path.display())
            }
        })
        .collect::<Vec<_>>()
        .join("; ")
}

/// The scan's items for these categories; `recycle_kb` measures the bin.
pub fn items(cats: &[Category], now: SystemTime, recycle_kb: &dyn Fn() -> u64) -> Vec<Item> {
    cats.iter()
        .map(|c| {
            let (kb, command) = match &c.kind {
                Kind::Folders(folders) => (
                    folders.iter().map(|f| measure(f, now)).sum(),
                    format!("Sil: {}", folders_text(folders)),
                ),
                Kind::RecycleBin => (recycle_kb(), "Geri Dönüşüm Kutusu'nu boşalt".to_owned()),
            };
            Item {
                id: c.id.to_owned(),
                title: c.title.to_owned(),
                detail: c.detail.to_owned(),
                kb,
                command,
                warning: if c.id == "recycle-bin" {
                    "Kutudaki dosyalar geri getirilemez.".to_owned()
                } else {
                    String::new()
                },
                docker: String::new(),
                group: String::new(),
            }
        })
        .collect()
}

/// Runs the cleanups of `ids` (unknown ids are refused before anything
/// runs); `empty_bin` empties the Recycle Bin.
pub fn run(
    cats: &[Category],
    ids: &[String],
    now: SystemTime,
    empty_bin: &dyn Fn() -> Result<(), String>,
) -> Result<Vec<Outcome>, String> {
    if let Some(unknown) = ids
        .iter()
        .find(|id| !cats.iter().any(|c| c.id == id.as_str()))
    {
        return Err(format!("Bilinmeyen temizlik: {unknown}"));
    }
    let mut out = Vec::new();
    for id in ids {
        let c = cats
            .iter()
            .find(|c| c.id == id.as_str())
            .expect("checked above");
        let outcome = match &c.kind {
            Kind::Folders(folders) => {
                let (mut removed, mut kb, mut skipped) = (0, 0, 0);
                for f in folders {
                    let (r, k, s) = clean(f, now);
                    removed += r;
                    kb += k;
                    skipped += s;
                }
                let mut message = format!("{removed} dosya silindi, {kb} KB boşaldı.");
                if skipped > 0 {
                    message.push_str(&format!(
                        " Kullanımda ya da izin olmadığı için {skipped} dosya atlandı."
                    ));
                }
                Outcome {
                    id: id.clone(),
                    ok: true,
                    message,
                }
            }
            Kind::RecycleBin => match empty_bin() {
                Ok(()) => Outcome {
                    id: id.clone(),
                    ok: true,
                    message: "Geri Dönüşüm Kutusu boşaltıldı.".into(),
                },
                Err(e) => Outcome {
                    id: id.clone(),
                    ok: false,
                    message: e,
                },
            },
        };
        out.push(outcome);
    }
    Ok(out)
}

#[cfg(windows)]
mod platform {
    use super::*;
    use windows_sys::Win32::UI::Shell::{
        SHEmptyRecycleBinW, SHQueryRecycleBinW, SHERB_NOCONFIRMATION, SHERB_NOPROGRESSUI,
        SHERB_NOSOUND, SHQUERYRBINFO,
    };

    fn env_path(name: &str) -> Option<PathBuf> {
        std::env::var_os(name)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }

    pub fn categories() -> Vec<Category> {
        super::categories(
            env_path("TEMP").or_else(|| env_path("TMP")),
            env_path("SystemRoot").or_else(|| env_path("windir")),
            env_path("LOCALAPPDATA"),
            env_path("ProgramData"),
        )
    }

    pub fn recycle_kb() -> u64 {
        let mut info = SHQUERYRBINFO {
            cbSize: std::mem::size_of::<SHQUERYRBINFO>() as u32,
            i64Size: 0,
            i64NumItems: 0,
        };
        // SAFETY: a null root means every drive; `info` is a valid, sized struct.
        let hr = unsafe { SHQueryRecycleBinW(std::ptr::null(), &mut info) };
        if hr < 0 {
            return 0;
        }
        (info.i64Size.max(0) as u64).div_ceil(1024)
    }

    pub fn empty_bin() -> Result<(), String> {
        // SAFETY: no window, every drive, no UI.
        let hr = unsafe {
            SHEmptyRecycleBinW(
                std::ptr::null_mut(),
                std::ptr::null(),
                SHERB_NOCONFIRMATION | SHERB_NOPROGRESSUI | SHERB_NOSOUND,
            )
        };
        // S_FALSE / E_UNEXPECTED come back when the bin was already empty.
        if hr >= 0 || hr as u32 == 0x8000_FFFF {
            Ok(())
        } else {
            Err(format!(
                "Geri Dönüşüm Kutusu boşaltılamadı (0x{:08X}).",
                hr as u32
            ))
        }
    }

    pub fn system_disk() -> Option<Disk> {
        let drive = env_path("SystemDrive").unwrap_or_else(|| PathBuf::from("C:"));
        let want = drive
            .to_string_lossy()
            .trim_end_matches('\\')
            .to_lowercase();
        let disks = sysinfo::Disks::new_with_refreshed_list();
        let d = disks.list().iter().find(|d| {
            d.mount_point()
                .to_string_lossy()
                .trim_end_matches('\\')
                .to_lowercase()
                == want
        })?;
        let size = d.total_space() / 1024;
        let avail = d.available_space() / 1024;
        Some(Disk {
            device: d.name().to_string_lossy().into_owned(),
            fs_type: d.file_system().to_string_lossy().into_owned(),
            mount: d.mount_point().to_string_lossy().into_owned(),
            size_kb: size,
            used_kb: size.saturating_sub(avail),
            avail_kb: avail,
        })
    }
}

#[cfg(windows)]
pub async fn scan() -> Result<Scan, String> {
    tokio::task::spawn_blocking(|| {
        let cats = platform::categories();
        let items = items(&cats, SystemTime::now(), &platform::recycle_kb);
        Scan {
            items,
            privilege: "user".into(),
            disk: platform::system_disk(),
            dockers: Vec::new(),
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(windows)]
pub async fn cleanup(ids: Vec<String>) -> Result<Vec<Outcome>, String> {
    tokio::task::spawn_blocking(move || {
        run(
            &platform::categories(),
            &ids,
            SystemTime::now(),
            &platform::empty_bin,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wc-clean-{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn categories_skip_unknown_folders_and_do_not_repeat_windows_temp() {
        let cats = categories(
            Some(PathBuf::from(r"C:\Windows\Temp\")),
            Some(PathBuf::from(r"C:\Windows")),
            None,
            None,
        );
        let ids: Vec<_> = cats.iter().map(|c| c.id).collect();
        assert_eq!(ids, ["temp", "recycle-bin"]);
        let Kind::Folders(f) = &cats[0].kind else {
            panic!()
        };
        assert_eq!(f.len(), 1);
        let all = categories(
            Some("t".into()),
            Some("w".into()),
            Some("l".into()),
            Some("p".into()),
        );
        assert_eq!(
            all.iter().map(|c| c.id).collect::<Vec<_>>(),
            ["temp", "crash-dumps", "recycle-bin"]
        );
    }

    #[test]
    fn measures_and_cleans_only_old_files_and_keeps_the_folder() {
        let root = temp_root("age");
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        std::fs::write(root.join("a/b/old.tmp"), vec![0u8; 4096]).unwrap();
        std::fs::write(root.join("new.tmp"), vec![0u8; 2048]).unwrap();
        let folder = Folder {
            path: root.clone(),
            keep_newer_than: DAY,
        };
        // Seen two days later, both files are old; seen now, neither is.
        let later = SystemTime::now() + 2 * DAY;
        assert_eq!(measure(&folder, SystemTime::now()), 0);
        assert_eq!(measure(&folder, later), 6);
        let (removed, kb, skipped) = clean(&folder, later);
        assert_eq!((removed, kb, skipped), (2, 6, 0));
        assert!(root.exists());
        assert!(!root.join("a").exists());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn never_follows_links() {
        let root = temp_root("link");
        let outside = temp_root("outside");
        std::fs::write(outside.join("keep.txt"), b"keep").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        let folder = Folder {
            path: root.clone(),
            keep_newer_than: Duration::ZERO,
        };
        assert_eq!(measure(&folder, SystemTime::now()), 0);
        clean(&folder, SystemTime::now());
        assert!(outside.join("keep.txt").exists());
        std::fs::remove_dir_all(&root).unwrap();
        std::fs::remove_dir_all(&outside).unwrap();
    }

    #[test]
    fn run_refuses_unknown_ids_before_anything_runs() {
        let root = temp_root("run");
        std::fs::write(root.join("x.dmp"), b"x").unwrap();
        let cats = vec![Category {
            id: "crash-dumps",
            title: "t",
            detail: "d",
            kind: Kind::Folders(vec![Folder {
                path: root.clone(),
                keep_newer_than: Duration::ZERO,
            }]),
        }];
        let bin = || -> Result<(), String> { panic!("not asked") };
        assert!(run(
            &cats,
            &["crash-dumps".into(), "nope".into()],
            SystemTime::now(),
            &bin
        )
        .is_err());
        assert!(root.join("x.dmp").exists());
        let out = run(&cats, &["crash-dumps".into()], SystemTime::now(), &bin).unwrap();
        assert!(out[0].ok);
        assert!(!root.join("x.dmp").exists());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn items_have_the_linux_shape() {
        let cats = categories(None, None, None, None);
        let items = items(&cats, SystemTime::now(), &|| 2048);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "recycle-bin");
        assert_eq!(items[0].kb, 2048);
        assert!(!items[0].warning.is_empty());
        let json = serde_json::to_value(&items[0]).unwrap();
        for key in [
            "id", "title", "detail", "kb", "command", "warning", "docker", "group",
        ] {
            assert!(json.get(key).is_some(), "{key}");
        }
    }
}
