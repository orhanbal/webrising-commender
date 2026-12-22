//! Where sandboxes may live. The owner picks a storage root (a disk or a
//! folder on it); sandboxd only ever creates `WECOMMANDER-Sandboxes/<id>`
//! under it and never touches anything else there.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Result};
use serde::Serialize;

use crate::store::SANDBOX_DIR;

/// System and container-runtime folders a storage root may never be, or be in.
const REFUSED: &[&str] = &[
    "/bin",
    "/boot",
    "/dev",
    "/etc",
    "/lib",
    "/lib32",
    "/lib64",
    "/proc",
    "/root",
    "/run",
    "/sbin",
    "/sys",
    "/usr",
    "/var/lib/docker",
    "/var/lib/containers",
    "/var/lib/webrising-commender",
    "/var/lib/wecommander",
    "/var/log",
    "/opt/wecommander",
];

/// File systems a sandbox can live on.
const REAL_FS: &[&str] = &["ext4", "ext3", "xfs", "btrfs", "zfs", "f2fs", "bcachefs"];

/// Checks a storage root the owner chose and returns its canonical path. The
/// path must be absolute, exist, be a directory, contain no symlink (its
/// canonical form must be itself) and not be a system or runtime folder.
pub fn validate_root(raw: &str) -> Result<PathBuf> {
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(anyhow!(
            "storage_root_invalid: the storage root must be an absolute path"
        ));
    }
    let canonical = fs::canonicalize(path)
        .map_err(|_| anyhow!("storage_root_invalid: the storage root does not exist"))?;
    if canonical != path {
        return Err(anyhow!(
            "storage_root_invalid: the storage root must not go through a symbolic link"
        ));
    }
    if !canonical.is_dir() {
        return Err(anyhow!(
            "storage_root_invalid: the storage root must be a folder"
        ));
    }
    if canonical == Path::new("/") {
        return Err(anyhow!(
            "storage_root_refused: choose a folder, not the whole system disk"
        ));
    }
    for refused in REFUSED {
        if canonical.starts_with(refused) {
            return Err(anyhow!(
                "storage_root_refused: {} is a system folder",
                canonical.display()
            ));
        }
    }
    Ok(canonical)
}

/// The folder sandboxd works in under a root. It must already exist and be
/// writable by this service (the installer or the owner prepares it), so a
/// root the owner did not prepare is never written to.
pub fn sandbox_base(root: &Path) -> Result<PathBuf> {
    let base = root.join(SANDBOX_DIR);
    let meta = fs::symlink_metadata(&base).map_err(|_| {
        anyhow!(
            "storage_root_not_prepared: {} does not exist",
            base.display()
        )
    })?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(anyhow!(
            "storage_root_invalid: {} must be a plain folder",
            base.display()
        ));
    }
    if !writable(&base) {
        return Err(anyhow!(
            "storage_root_not_writable: the sandbox service cannot write to {}",
            base.display()
        ));
    }
    Ok(base)
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub mount_point: String,
    pub fs_type: String,
    pub total_bytes: u64,
    pub free_bytes: u64,
    /// `WECOMMANDER-Sandboxes` exists there and this service can write to it.
    pub prepared: bool,
    /// Why it cannot be used, when it cannot.
    pub refused: Option<String>,
}

/// The disks a sandbox could live on: real file systems from mountinfo, with
/// their size and free space and whether the owner has prepared them.
pub fn candidates() -> Vec<Candidate> {
    let Ok(text) = fs::read_to_string("/proc/self/mountinfo") else {
        return Vec::new();
    };
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    for (mount_point, fs_type) in parse_mountinfo(&text) {
        if !REAL_FS.contains(&fs_type.as_str()) || !seen.insert(mount_point.clone()) {
            continue;
        }
        let (total_bytes, free_bytes) = space(Path::new(&mount_point)).unwrap_or((0, 0));
        let refused = if mount_point == "/" {
            None
        } else {
            validate_root(&mount_point).err().map(|e| e.to_string())
        };
        let prepared = sandbox_base(Path::new(&mount_point)).is_ok();
        out.push(Candidate {
            mount_point,
            fs_type,
            total_bytes,
            free_bytes,
            prepared,
            refused,
        });
    }
    out
}

/// (mount point, file system type) pairs from /proc/self/mountinfo.
pub fn parse_mountinfo(text: &str) -> Vec<(String, String)> {
    text.lines()
        .filter_map(|line| {
            let (left, right) = line.split_once(" - ")?;
            let mount_point = left.split_whitespace().nth(4)?;
            let fs_type = right.split_whitespace().next()?;
            Some((unescape(mount_point), fs_type.to_string()))
        })
        .collect()
}

fn unescape(raw: &str) -> String {
    raw.replace("\\040", " ")
        .replace("\\011", "\t")
        .replace("\\012", "\n")
        .replace("\\134", "\\")
}

#[cfg(unix)]
pub fn space(path: &Path) -> Option<(u64, u64)> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let c = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    let block = st.f_frsize as u64;
    Some((st.f_blocks as u64 * block, st.f_bavail as u64 * block))
}

#[cfg(not(unix))]
pub fn space(_: &Path) -> Option<(u64, u64)> {
    None
}

#[cfg(unix)]
fn writable(path: &Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    CString::new(path.as_os_str().as_bytes())
        .map(|c| unsafe { libc::access(c.as_ptr(), libc::W_OK | libc::X_OK) } == 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn writable(_: &Path) -> bool {
    false
}

/// Bytes used under a sandbox folder, without following symlinks.
pub fn usage(path: &Path) -> u64 {
    let mut total = 0;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                stack.push(entry.path());
            } else if meta.is_file() {
                total += meta.len();
            }
        }
    }
    total
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_folders_and_symlinks_are_refused() {
        assert!(validate_root("relative/path").is_err());
        assert!(validate_root("/").is_err());
        assert!(validate_root("/etc").is_err());
        assert!(validate_root("/usr/local").is_err());
        assert!(validate_root("/definitely/not/here").is_err());
        let tmp = tempfile::tempdir().unwrap();
        let real = fs::canonicalize(tmp.path()).unwrap();
        assert_eq!(validate_root(real.to_str().unwrap()).unwrap(), real);
        #[cfg(unix)]
        {
            let link = real.join("link");
            std::os::unix::fs::symlink(&real, &link).unwrap();
            assert!(validate_root(link.to_str().unwrap()).is_err());
        }
    }

    #[test]
    fn an_unprepared_root_is_not_written_to() {
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        assert!(sandbox_base(&root)
            .unwrap_err()
            .to_string()
            .starts_with("storage_root_not_prepared"));
        assert!(!root.join(SANDBOX_DIR).exists());
        fs::create_dir(root.join(SANDBOX_DIR)).unwrap();
        assert_eq!(sandbox_base(&root).unwrap(), root.join(SANDBOX_DIR));
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_sandbox_folder_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        fs::create_dir(root.join("elsewhere")).unwrap();
        std::os::unix::fs::symlink(root.join("elsewhere"), root.join(SANDBOX_DIR)).unwrap();
        assert!(sandbox_base(&root).is_err());
    }

    #[test]
    fn mountinfo_is_parsed() {
        let text = "22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n\
                    30 22 8:17 / /mnt/data\\040disk rw shared:9 - xfs /dev/sdb1 rw\n\
                    25 22 0:5 / /proc rw - proc proc rw\n";
        assert_eq!(
            parse_mountinfo(text),
            vec![
                ("/".to_string(), "ext4".to_string()),
                ("/mnt/data disk".to_string(), "xfs".to_string()),
                ("/proc".to_string(), "proc".to_string()),
            ]
        );
    }

    #[test]
    fn usage_counts_files() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir(tmp.path().join("a")).unwrap();
        fs::write(tmp.path().join("a/x"), vec![0u8; 1000]).unwrap();
        fs::write(tmp.path().join("y"), vec![0u8; 24]).unwrap();
        assert_eq!(usage(tmp.path()), 1024);
    }
}
