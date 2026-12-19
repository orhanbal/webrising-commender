//! The app's own update (it carries the agent), with its progress reported
//! to the gateway so the bar under this machine moves in every app.
//!
//! The per-user installer (`agent::app_update_command`) runs in the
//! background with its output in a log file in the app's folder and its
//! temporary folder under ours, so the app can tell the steps apart (check,
//! download, verify, install) and measure the download. The installer ends
//! this app and starts the new one; the gateway marks the update done when
//! the agent comes back with the new version. Reports are best effort: a
//! failed POST never stops the update.
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

/// The package the Linux installer downloads.
pub const ASSET: &str = "WECOMMANDER-Center-linux-x86_64.tar.gz";
/// The public repository that holds only the release files (the code repository is private).
const RELEASES: &str = "https://github.com/orhanbal/wecommander-releases/releases/download";
/// At most one "downloading" report this often (plus 0 and 100).
pub const THROTTLE_SECS: f64 = 2.0;

/// Where the installer is, read from its output.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    /// Looking up the newest release.
    Checking,
    Downloading,
    /// Verifying the checksum, then unpacking and swapping the app.
    Installing,
}

pub fn phase(log: &str) -> Phase {
    if log.contains("Verifying the SHA-256") {
        Phase::Installing
    } else if log.contains("Downloading WECOMMANDER Center") {
        Phase::Downloading
    } else {
        Phase::Checking
    }
}

/// The release tag from "Downloading WECOMMANDER Center (<tag>)...".
pub fn download_tag(log: &str) -> Option<String> {
    let line = log
        .lines()
        .find(|l| l.starts_with("Downloading WECOMMANDER Center ("))?;
    let tag = line
        .strip_prefix("Downloading WECOMMANDER Center (")?
        .split(')')
        .next()?;
    let valid = !tag.is_empty()
        && tag.len() <= 64
        && tag
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.' || c == '_');
    valid.then(|| tag.to_owned())
}

pub fn asset_url(tag: &str) -> String {
    format!("{RELEASES}/{tag}/{ASSET}")
}

/// 0–100 from the bytes so far; None when the size is unknown.
pub fn percent(done: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|t| *t > 0)?;
    Some(((done.min(total) as f64 / total as f64) * 100.0).floor() as u8)
}

/// A short reason for a failed install: the installer's last line.
pub fn failure_message(log: &str, code: Option<i32>) -> String {
    let last = log
        .lines()
        .map(str::trim)
        .rev()
        .find(|l| !l.is_empty() && !l.starts_with('▄') && !l.starts_with('█'));
    match (last, code) {
        (Some(line), _) => line.chars().take(200).collect(),
        (None, Some(code)) => format!("kurulum programı {code} koduyla bitti"),
        (None, None) => "kurulum programı durduruldu".into(),
    }
}

/// Decides which progress reports to send.
#[derive(Debug, Default)]
pub struct Throttle {
    last: Option<(f64, &'static str, Option<u8>)>,
}

/// Stages in the order they happen; a report never goes back.
fn rank(stage: &str) -> u8 {
    match stage {
        "downloading" => 1,
        "installing" => 2,
        "restarting" => 3,
        "failed" => 4,
        _ => 0,
    }
}

impl Throttle {
    /// True when this report should go out now (`now` in seconds): a later
    /// stage, 0 or 100, or a new percent at least THROTTLE_SECS after the
    /// last report. The same report twice, or an earlier stage, never goes
    /// out.
    pub fn should_send(&mut self, stage: &'static str, percent: Option<u8>, now: f64) -> bool {
        let send = match self.last {
            None => true,
            Some((_, last_stage, _)) if rank(stage) < rank(last_stage) => false,
            Some((_, last_stage, _)) if last_stage != stage => true,
            Some((_, _, last_percent)) if last_percent == percent => false,
            Some(_) if matches!(percent, Some(0) | Some(100)) => true,
            Some((at, _, _)) => now - at >= THROTTLE_SECS,
        };
        if send {
            self.last = Some((now, stage, percent));
        }
        send
    }
}

/// The package being downloaded into the installer's temporary folder.
pub fn download_size(tmp: &Path) -> Option<u64> {
    std::fs::read_dir(tmp)
        .ok()?
        .flatten()
        .filter_map(|entry| std::fs::metadata(entry.path().join(ASSET)).ok())
        .map(|m| m.len())
        .max()
}

/// The new app is unpacked: the installer is about to end this one.
pub fn unpacked(tmp: &Path) -> bool {
    std::fs::read_dir(tmp).is_ok_and(|entries| {
        entries.flatten().any(|entry| {
            entry
                .path()
                .join("app/wecommander-center/wecommander-center")
                .exists()
        })
    })
}

/// The package size from the release (a HEAD request); None when unknown.
pub async fn asset_size(url: &str) -> Option<u64> {
    let http = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .user_agent(concat!("wecommander-center/", env!("CARGO_PKG_VERSION")))
        .build()
        .ok()?;
    let response = http.head(url).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    response
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)?
        .to_str()
        .ok()?
        .parse()
        .ok()
}

/// A running installer whose progress can be read.
pub struct Tracked {
    pub child: Child,
    pub log: PathBuf,
    pub tmp: PathBuf,
}

/// Starts the installer. With a log file and temporary folder under `dir`
/// it can be followed; when those cannot be made it still runs, untracked.
pub fn spawn(dir: &Path, server: &str) -> Result<Option<Tracked>, String> {
    let command = crate::agent::app_update_command(server);
    let base = dir.join("update");
    let tmp = base.join("tmp");
    let log = base.join("installer.log");
    let prepared = (|| -> std::io::Result<(std::fs::File, std::fs::File)> {
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp)?;
        let out = std::fs::File::create(&log)?;
        let err = out.try_clone()?;
        Ok((out, err))
    })();
    let mut cmd = Command::new("sh");
    cmd.arg("-c").arg(&command).stdin(Stdio::null());
    let tracked = match prepared {
        Ok((out, err)) => {
            cmd.env("TMPDIR", &tmp).stdout(out).stderr(err);
            true
        }
        Err(_) => {
            cmd.stdout(Stdio::null()).stderr(Stdio::null());
            false
        }
    };
    let child = cmd
        .spawn()
        .map_err(|e| format!("Güncelleme başlatılamadı: {e}"))?;
    Ok(tracked.then_some(Tracked { child, log, tmp }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOG: &str = "     ▄███████▄\n   █████████████       W E C O M M A N D E R\n\nChecking the newest WECOMMANDER Center download...\n";

    #[test]
    fn phases_follow_the_installer_output() {
        assert_eq!(phase(""), Phase::Checking);
        assert_eq!(phase(LOG), Phase::Checking);
        let downloading = format!("{LOG}Downloading WECOMMANDER Center (center-linux-latest)...\n");
        assert_eq!(phase(&downloading), Phase::Downloading);
        assert_eq!(
            download_tag(&downloading).as_deref(),
            Some("center-linux-latest")
        );
        assert_eq!(
            asset_url("ubuntu-preview-42"),
            "https://github.com/orhanbal/wecommander-releases/releases/download/ubuntu-preview-42/WECOMMANDER-Center-linux-x86_64.tar.gz"
        );
        let installing = format!("{downloading}Verifying the SHA-256 checksum...\n");
        assert_eq!(phase(&installing), Phase::Installing);
        assert_eq!(download_tag(LOG), None);
        assert_eq!(
            download_tag("Downloading WECOMMANDER Center (../x y)...\n"),
            None
        );
    }

    #[test]
    fn failure_is_the_last_line() {
        let log = format!("{LOG}Checksum mismatch for {ASSET}; nothing was installed.\n\n");
        assert_eq!(
            failure_message(&log, Some(1)),
            format!("Checksum mismatch for {ASSET}; nothing was installed.")
        );
        assert_eq!(
            failure_message("", Some(6)),
            "kurulum programı 6 koduyla bitti"
        );
        assert_eq!(failure_message("", None), "kurulum programı durduruldu");
        assert_eq!(failure_message(&"x".repeat(500), Some(1)).len(), 200);
    }

    #[test]
    fn percent_of_known_size_only() {
        assert_eq!(percent(0, Some(1000)), Some(0));
        assert_eq!(percent(499, Some(1000)), Some(49));
        assert_eq!(percent(5000, Some(1000)), Some(100));
        assert_eq!(percent(10, None), None);
        assert_eq!(percent(10, Some(0)), None);
    }

    #[test]
    fn throttle_sends_stage_changes_ends_and_every_two_seconds() {
        let mut t = Throttle::default();
        assert!(t.should_send("downloading", Some(0), 0.0));
        // Same report: never twice.
        assert!(!t.should_send("downloading", Some(0), 5.0));
        // New percent within 2 s: held back; after 2 s: sent.
        assert!(!t.should_send("downloading", Some(10), 1.0));
        assert!(t.should_send("downloading", Some(12), 2.0));
        assert!(!t.should_send("downloading", Some(30), 3.9));
        // 100 goes out at once.
        assert!(t.should_send("downloading", Some(100), 4.0));
        assert!(!t.should_send("downloading", Some(100), 4.1));
        // A new stage goes out at once; an earlier one never again.
        assert!(t.should_send("installing", None, 4.2));
        assert!(!t.should_send("downloading", Some(100), 4.25));
        assert!(t.should_send("restarting", None, 4.3));
        assert!(!t.should_send("restarting", None, 9.0));
        assert!(t.should_send("failed", None, 9.1));
    }

    #[test]
    fn reads_the_download_and_the_unpacked_app() {
        let tmp = std::env::temp_dir().join(format!("wmc-selfupdate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join("tmp.abc/app/wecommander-center")).unwrap();
        assert_eq!(download_size(&tmp), None);
        assert!(!unpacked(&tmp));
        std::fs::write(tmp.join("tmp.abc").join(ASSET), vec![0u8; 1234]).unwrap();
        assert_eq!(download_size(&tmp), Some(1234));
        std::fs::write(
            tmp.join("tmp.abc/app/wecommander-center/wecommander-center"),
            b"x",
        )
        .unwrap();
        assert!(unpacked(&tmp));
        assert_eq!(download_size(&tmp.join("missing")), None);
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
