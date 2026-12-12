//! GPUs and the CPU temperature for health_snapshot (P5d, INF-14).
//!
//! Linux: nvidia-smi when installed, AMD cards and the CPU sensors from
//! sysfs (the rules live in `wc_server::hardware`, shared with the SSH
//! overview). Windows: nvidia-smi from PATH, System32 or the NVSMI folder;
//! no CPU temperature (WMI's thermal zone is unreliable). macOS: nothing
//! (no reliable unprivileged source). A probe never fails the snapshot: what
//! cannot be read is left out. Results are cached for 15 seconds and
//! nvidia-smi gets 5 seconds.
//!
//! Test only: with `WECOMMANDER_POWER_DRY_RUN=1`, `WECOMMANDER_TEST_HARDWARE_ROOT`
//! points the probe at a fake tree instead of the machine: `<root>/nvidia-smi`
//! (an executable standing in for nvidia-smi, used when present) and
//! `<root>/sys/class/...` (Linux sysfs); the cache is off then, so a test
//! can change the values between rounds. Never set it on a real device.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use wc_server::{Gpu, Temperatures};

pub const TEST_ROOT_ENV: &str = "WECOMMANDER_TEST_HARDWARE_ROOT";
const CACHE_TTL: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Hardware {
    pub gpus: Vec<Gpu>,
    pub temperatures: Temperatures,
}

impl Hardware {
    /// The health_snapshot fields: `gpus` and `temperatures`.
    pub fn fields(&self) -> (Value, Value) {
        (
            serde_json::to_value(&self.gpus).unwrap_or_else(|_| json!([])),
            serde_json::to_value(&self.temperatures).unwrap_or_else(|_| json!({"cpuC": null})),
        )
    }
}

/// A value kept for `ttl`; the lock is held while it is read, so callers
/// that arrive during a probe wait for it instead of starting another.
pub struct Cache<T> {
    ttl: Duration,
    entry: Mutex<Option<(Instant, T)>>,
}

impl<T: Clone> Cache<T> {
    pub const fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            entry: Mutex::new(None),
        }
    }

    pub fn get_or(&self, now: Instant, read: impl FnOnce() -> T) -> T {
        let mut entry = self.entry.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, value)) = entry.as_ref() {
            if now.saturating_duration_since(*at) < self.ttl {
                return value.clone();
            }
        }
        let value = read();
        *entry = Some((now, value.clone()));
        value
    }
}

static CACHE: Cache<Hardware> = Cache::new(CACHE_TTL);

/// The test tree, only in a dry run (see the module notes).
fn test_root() -> Option<PathBuf> {
    if !crate::power_ops::dry_run() {
        return None;
    }
    std::env::var_os(TEST_ROOT_ENV)
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
}

/// This machine's GPUs and CPU temperature (cached for 15 s).
pub fn probe() -> Hardware {
    if let Some(root) = test_root() {
        return read(Some(&root));
    }
    CACHE.get_or(Instant::now(), || read(None))
}

fn read(test_root: Option<&Path>) -> Hardware {
    let smi = match test_root {
        Some(root) => Some(root.join("nvidia-smi")).filter(|p| p.is_file()),
        None => nvidia_smi_path(),
    };
    let nvidia = smi
        .and_then(|p| run_capped(&p, &wc_server::NVIDIA_SMI_ARGS, nvidia_timeout()))
        .map(|out| wc_server::parse_nvidia_smi(&out))
        .unwrap_or_default();
    if cfg!(target_os = "linux") || (test_root.is_some() && !cfg!(windows)) {
        let root = test_root.unwrap_or(Path::new("/"));
        let (cards, hwmon, zones) = wc_server::read_sysfs(root);
        return Hardware {
            gpus: wc_server::gpus_from(nvidia, &cards),
            temperatures: Temperatures {
                cpu_c: wc_server::cpu_temperature(&hwmon, &zones),
            },
        };
    }
    Hardware {
        gpus: nvidia,
        temperatures: Temperatures::default(),
    }
}

fn nvidia_timeout() -> Duration {
    Duration::from_secs(wc_server::NVIDIA_SMI_TIMEOUT_SECS)
}

/// nvidia-smi on PATH (Linux, Windows) or in its Windows folders; none on macOS.
fn nvidia_smi_path() -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        return None;
    }
    let exe = if cfg!(windows) {
        "nvidia-smi.exe"
    } else {
        "nvidia-smi"
    };
    let mut candidates: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).map(|d| d.join(exe)).collect())
        .unwrap_or_default();
    if cfg!(windows) {
        let system_root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        candidates.push(system_root.join("System32").join(exe));
        let program_files = std::env::var_os("ProgramFiles")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
        candidates.push(
            program_files
                .join("NVIDIA Corporation")
                .join("NVSMI")
                .join(exe),
        );
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// Runs `program` with `args`; its stdout (at most 256 KiB) when it exits
/// successfully within `timeout`, else None (killed on timeout).
fn run_capped(program: &Path, args: &[&str], timeout: Duration) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    // ETXTBSY: a program written a moment ago (tests) can be busy briefly.
    let mut attempts = 0;
    let mut child = loop {
        match command.spawn() {
            Ok(child) => break child,
            Err(e) if e.raw_os_error() == Some(26) && cfg!(unix) && attempts < 5 => {
                attempts += 1;
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => return None,
        }
    };
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = (&mut stdout).take(256 * 1024).read_to_end(&mut buf);
        buf
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(25));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    // On a timeout the reader is left behind: a stray grandchild may still
    // hold the pipe open, and the snapshot must not wait for it.
    let status = status?;
    let out = reader.join().ok()?;
    status
        .success()
        .then(|| String::from_utf8_lossy(&out).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn the_cache_reads_once_within_its_ttl() {
        let cache = Cache::new(Duration::from_secs(15));
        let reads = AtomicUsize::new(0);
        let read = || {
            reads.fetch_add(1, Ordering::SeqCst);
            reads.load(Ordering::SeqCst)
        };
        let t0 = Instant::now();
        assert_eq!(cache.get_or(t0, read), 1);
        assert_eq!(cache.get_or(t0 + Duration::from_secs(14), read), 1);
        assert_eq!(cache.get_or(t0 + Duration::from_secs(15), read), 2);
        assert_eq!(reads.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn the_probe_never_fails_on_this_machine() {
        let hw = probe();
        assert!(hw.gpus.len() <= wc_server::MAX_GPUS);
        let (gpus, temps) = hw.fields();
        assert!(gpus.is_array());
        assert!(temps.get("cpuC").is_some());
        if cfg!(target_os = "macos") {
            assert!(hw.gpus.is_empty() && hw.temperatures.cpu_c.is_none());
        }
    }

    #[cfg(unix)]
    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wc-agent-hw-{tag}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Written by a child process, so no write handle of this
    /// (multi-threaded) test process can make the program busy (ETXTBSY).
    #[cfg(unix)]
    fn write_script(path: &Path, body: &str) {
        let status = std::process::Command::new("sh")
            .arg("-c")
            .arg("printf '#!/bin/sh\\n%s\\n' \"$1\" > \"$2\" && chmod 755 \"$2\"")
            .arg("sh")
            .arg(body)
            .arg(path)
            .status()
            .unwrap();
        assert!(status.success());
    }

    /// A fake nvidia-smi and a fake sysfs tree, read the way the probe
    /// reads the machine.
    #[cfg(unix)]
    #[test]
    fn a_fake_tree_gives_gpus_and_the_cpu_temperature() {
        let root = temp_dir("tree");
        write_script(
            &root.join("nvidia-smi"),
            "cat <<'EOF'\n0, NVIDIA RTX A4000, 55, 3000, 16376, 88, 120.5\n1, NVIDIA RTX A4000, [N/A], 10, 16376, 61, [N/A]\nEOF",
        );
        let w = |p: &str, v: &str| {
            let path = root.join(p);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, format!("{v}\n")).unwrap();
        };
        w("sys/class/hwmon/hwmon2/name", "k10temp");
        w("sys/class/hwmon/hwmon2/temp1_label", "Tctl");
        w("sys/class/hwmon/hwmon2/temp1_input", "91500");
        w("sys/class/drm/card0/device/vendor", "0x1002");
        w("sys/class/drm/card0/device/gpu_busy_percent", "3");
        w(
            "sys/class/drm/card0/device/mem_info_vram_total",
            "4294967296",
        );
        let hw = read(Some(&root));
        assert_eq!(hw.gpus.len(), 3, "{hw:?}");
        assert_eq!(hw.gpus[0].temperature_c, Some(88.0));
        assert_eq!(hw.gpus[0].power_w, Some(120.5));
        assert_eq!(hw.gpus[1].utilization, None);
        assert_eq!(hw.gpus[2].vendor, "amd");
        assert_eq!(hw.gpus[2].index, 2);
        assert_eq!(hw.gpus[2].memory_total_mb, Some(4096.0));
        assert_eq!(hw.temperatures.cpu_c, Some(91.5));
        let (gpus, temps) = hw.fields();
        assert_eq!(gpus[0]["temperatureC"], 88.0);
        assert_eq!(gpus[0]["memoryTotalMb"], 16376.0);
        assert_eq!(temps, json!({"cpuC": 91.5}));

        // nvidia-smi failing or missing leaves only sysfs.
        write_script(&root.join("nvidia-smi"), "echo boom; exit 9");
        assert_eq!(read(Some(&root)).gpus.len(), 1);
        std::fs::remove_file(root.join("nvidia-smi")).unwrap();
        assert_eq!(read(Some(&root)).gpus.len(), 1);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_hanging_nvidia_smi_is_killed_at_the_timeout() {
        let root = temp_dir("hang");
        let smi = root.join("nvidia-smi");
        write_script(&smi, "echo '0, X, 1, 1, 2, 50, 10'; exec sleep 30");
        let started = Instant::now();
        assert_eq!(
            run_capped(
                &smi,
                &wc_server::NVIDIA_SMI_ARGS,
                Duration::from_millis(300)
            ),
            None
        );
        assert!(started.elapsed() < Duration::from_secs(5));
        write_script(&smi, "echo ok");
        assert_eq!(
            run_capped(&smi, &[], Duration::from_secs(5)).as_deref(),
            Some("ok\n")
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
