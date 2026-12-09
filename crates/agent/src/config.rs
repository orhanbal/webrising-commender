use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

const MAX_AGENT_CONFIG_BYTES: u64 = 256 * 1024;

// std::os::windows::fs::MetadataExt::number_of_links is nightly-only.
// Query the opened file handle directly; a path-only check can be swapped.
#[cfg(windows)]
fn reject_windows_config_hardlink(file: &fs::File) -> Result<(u32, u64)> {
    use std::os::windows::io::AsRawHandle;

    #[repr(C)]
    #[derive(Default)]
    struct ByHandleFileInformation {
        attributes: u32,
        created: [u32; 2],
        accessed: [u32; 2],
        modified: [u32; 2],
        volume_serial: u32,
        size_high: u32,
        size_low: u32,
        link_count: u32,
        index_high: u32,
        index_low: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        #[link_name = "GetFileInformationByHandle"]
        fn get_file_information_by_handle(
            handle: *mut std::ffi::c_void,
            info: *mut ByHandleFileInformation,
        ) -> i32;
    }

    let mut info = ByHandleFileInformation::default();
    // SAFETY: the handle is owned by `file` and remains open during the call;
    // `info` is a correctly laid-out writable BY_HANDLE_FILE_INFORMATION.
    if unsafe { get_file_information_by_handle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    if info.attributes & 0x400 != 0 {
        return Err(anyhow!("unsafe_agent_config_target"));
    }
    if info.link_count != 1 {
        return Err(anyhow!("unsafe_agent_config_hardlink"));
    }
    if !file.metadata()?.is_file() {
        return Err(anyhow!("unsafe_agent_config_target"));
    }
    Ok((
        info.volume_serial,
        (u64::from(info.index_high) << 32) | u64::from(info.index_low),
    ))
}

// Reject an untrusted redirect at any component below the user's home or
// the OS temporary root, not just at the immediate config directory.
// These roots are trust boundaries: macOS, for example, uses /var -> /private/var.
fn validate_config_parent_chain(parent: &Path) -> Result<()> {
    let home = dirs::home_dir();
    let temporary_root = std::env::temp_dir();
    for ancestor in parent.ancestors() {
        match fs::symlink_metadata(ancestor) {
            Ok(metadata) => {
                if !metadata.is_dir() || metadata.file_type().is_symlink() {
                    return Err(anyhow!("unsafe_agent_config_parent"));
                }
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    // Junctions and other reparse directories need not report
                    // themselves as ordinary symbolic links.
                    if metadata.file_attributes() & 0x400 != 0 {
                        return Err(anyhow!("unsafe_agent_config_parent"));
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        if home.as_deref() == Some(ancestor) || temporary_root.as_path() == ancestor {
            break;
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfig {
    pub device_id: String,
    pub device_token: String,
    pub approval_key: String,
    pub gateway_ws_url: String,
    pub control_url: String,
    pub name: String,
    pub allowed_roots: Vec<PathBuf>,
    /// Device-local capability switches. Set only on the device (enroll
    /// flags or the `capabilities` subcommand); the Gateway and AI clients
    /// cannot change them. Missing in older configs means both enabled.
    #[serde(default)]
    pub capabilities: DeviceCapabilities,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCapabilities {
    /// process_exec, task_start, terminal_start/input, process_kill.
    #[serde(default = "enabled")]
    pub commands: bool,
    /// fs_write/append/mkdir/delete/move/replace/undo, xlsx_write_cells.
    #[serde(default = "enabled")]
    pub file_writes: bool,
    /// Mask secrets in command, task, terminal and process-list output.
    #[serde(default = "enabled")]
    pub redact_output: bool,
    /// log_query on the system journal (file logs follow the allowed roots).
    #[serde(default = "enabled")]
    pub system_logs: bool,
    /// The machine owner's ceiling for "run as root" (install-linux.sh
    /// --allow-root, or `capabilities --allow-root on`). Off unless set on
    /// the device; the gateway's run_as=root is refused without it.
    #[serde(default)]
    pub allow_root: bool,
}

fn enabled() -> bool {
    true
}

impl Default for DeviceCapabilities {
    fn default() -> Self {
        Self {
            commands: true,
            file_writes: true,
            redact_output: true,
            system_logs: true,
            allow_root: false,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrollmentResponse {
    pub device_id: String,
    pub device_token: String,
    pub approval_key: String,
    pub gateway_ws_url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteResponse {
    pub gateway_ws_url: String,
    pub relay_id: Option<String>,
    pub region: Option<String>,
}

#[cfg(unix)]
fn save_config_pinned_unix(path: &Path, parent: &Path, data: &[u8]) -> Result<()> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};

    // Hold the directory inode through staging, publication and cleanup.
    // A swapped ancestor pathname cannot redirect credentials elsewhere.
    let (directory, target) = crate::fs_ops::rename_parent_handle(path)?;
    let temporary = CString::new(format!(".agent-config-{}.tmp", uuid::Uuid::new_v4()))?;
    let fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            temporary.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let mut staged = unsafe { fs::File::from_raw_fd(fd) };
    let result = (|| -> Result<()> {
        staged.write_all(data)?;
        staged.sync_all()?;
        #[cfg(test)]
        pause_config_stage_fixture()?;
        validate_config_parent_chain(parent)?;
        // The temporary leaf is untrusted even though we created it with
        // O_EXCL: another local process can replace it while we are paused.
        // Verify the inode and the actual bytes through the pinned parent
        // before publishing credentials, not merely the pathname.
        let staged_fd = unsafe {
            libc::openat(
                directory.as_raw_fd(),
                temporary.as_ptr(),
                libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if staged_fd < 0 {
            return Err(anyhow!("unsafe_agent_config_staging"));
        }
        let staged_reader = unsafe { fs::File::from_raw_fd(staged_fd) };
        use std::os::unix::fs::MetadataExt;
        let before = staged.metadata()?;
        let after = staged_reader.metadata()?;
        if !after.is_file()
            || before.dev() != after.dev()
            || before.ino() != after.ino()
            || after.nlink() != 1
            || after.len() != data.len() as u64
        {
            return Err(anyhow!("unsafe_agent_config_staging"));
        }
        let mut staged_bytes = Vec::new();
        staged_reader
            .take(MAX_AGENT_CONFIG_BYTES + 1)
            .read_to_end(&mut staged_bytes)?;
        if staged_bytes != data {
            return Err(anyhow!("unsafe_agent_config_staging"));
        }
        // Check the destination through the pinned parent, not a path stat.
        let current_fd = unsafe {
            libc::openat(
                directory.as_raw_fd(),
                target.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
            )
        };
        if current_fd >= 0 {
            let current = unsafe { fs::File::from_raw_fd(current_fd) };
            let meta = current.metadata()?;
            use std::os::unix::fs::MetadataExt;
            if !meta.is_file() || meta.nlink() != 1 {
                return Err(anyhow!("unsafe_agent_config_target"));
            }
        } else {
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(error.into());
            }
        }
        let status = unsafe {
            libc::renameat(
                directory.as_raw_fd(),
                temporary.as_ptr(),
                directory.as_raw_fd(),
                target.as_ptr(),
            )
        };
        if status != 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        let _ = directory.sync_all();
        Ok(())
    })();
    if result.is_err() {
        // Never delete a different process's replacement of our staging
        // pathname. Cleanup is relative to the pinned parent, so a swapped
        // ancestor cannot redirect it. A final-leaf swap after this check
        // remains a known non-atomic unlink limitation.
        let current_fd = unsafe {
            libc::openat(
                directory.as_raw_fd(),
                temporary.as_ptr(),
                libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if current_fd >= 0 {
            let current = unsafe { fs::File::from_raw_fd(current_fd) };
            use std::os::unix::fs::MetadataExt;
            if let (Ok(original), Ok(now)) = (staged.metadata(), current.metadata()) {
                if now.is_file()
                    && original.dev() == now.dev()
                    && original.ino() == now.ino()
                    && now.nlink() == 1
                {
                    unsafe {
                        libc::unlinkat(directory.as_raw_fd(), temporary.as_ptr(), 0);
                    }
                }
            }
        }
    }
    result
}

// Read credentials through a pinned directory descriptor. A pathname-only
// check followed by OpenOptions::open can follow a swapped parent symlink.
#[cfg(unix)]
fn open_config_pinned_unix(path: &Path) -> Result<fs::File> {
    use std::os::fd::{AsRawFd, FromRawFd};

    let (directory, target) = crate::fs_ops::rename_parent_handle(path)?;
    #[cfg(test)]
    pause_config_read_fixture()?;
    let fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            target.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(unsafe { fs::File::from_raw_fd(fd) })
}

#[cfg(all(test, unix))]
fn pause_config_read_fixture() -> Result<()> {
    if let Ok(marker) = std::env::var("WCCFG_READ_MARKER") {
        let release = std::env::var("WCCFG_READ_RELEASE")?;
        fs::write(marker, b"pinned")?;
        let start = std::time::Instant::now();
        while !Path::new(&release).exists() {
            if start.elapsed() > std::time::Duration::from_secs(10) {
                return Err(anyhow!("config_read_fixture_timeout"));
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    Ok(())
}

#[cfg(all(test, unix))]
fn pause_config_stage_fixture() -> Result<()> {
    if let Ok(marker) = std::env::var("WCCFG_STAGE_MARKER") {
        let release = std::env::var("WCCFG_STAGE_RELEASE")?;
        fs::write(marker, b"staged")?;
        let start = std::time::Instant::now();
        while !Path::new(&release).exists() {
            if start.elapsed() > std::time::Duration::from_secs(10) {
                return Err(anyhow!("config_stage_fixture_timeout"));
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    Ok(())
}

#[cfg(all(test, windows))]
fn pause_windows_config_stage_fixture() -> Result<()> {
    if let Ok(marker) = std::env::var("WCCFG_STAGE_MARKER") {
        let release = std::env::var("WCCFG_STAGE_RELEASE")?;
        fs::write(marker, b"staged")?;
        let start = std::time::Instant::now();
        while !Path::new(&release).exists() {
            if start.elapsed() > std::time::Duration::from_secs(10) {
                return Err(anyhow!("config_stage_fixture_timeout"));
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    Ok(())
}

impl AgentConfig {
    pub fn default_path() -> Result<PathBuf> {
        let base =
            dirs::config_dir().ok_or_else(|| anyhow!("cannot determine config directory"))?;
        Ok(base.join("webrising-commender").join("agent.json"))
    }

    pub fn load(path: &Path) -> Result<Self> {
        let mut config = Self::load_unchecked_roots(path)?;
        config.normalize_roots()?;
        Ok(config)
    }

    /// Reads the config without requiring its allowed folders to exist, so a
    /// folder that was deleted or renamed can still be removed from the list.
    pub fn load_unchecked_roots(path: &Path) -> Result<Self> {
        // The final file can be regular while a symlinked parent redirects
        // credential reads outside the intended config directory.
        let parent = path
            .parent()
            .ok_or_else(|| anyhow!("config parent unavailable"))?;
        validate_config_parent_chain(parent)?;
        // The immediate parent must exist for a credential read.
        fs::symlink_metadata(parent)?;
        // A config holds device credentials: never follow a replaced symlink,
        // read a directory/device, or allocate unbounded memory for JSON.
        #[cfg(unix)]
        let file = open_config_pinned_unix(path)
            .with_context(|| format!("cannot read config {}", path.display()))?;
        #[cfg(not(unix))]
        let file = {
            let metadata = fs::symlink_metadata(path)
                .with_context(|| format!("cannot read config {}", path.display()))?;
            if !metadata.is_file() || metadata.file_type().is_symlink() {
                return Err(anyhow!("unsafe_agent_config_target"));
            }
            let mut options = fs::OpenOptions::new();
            options.read(true);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
            }
            options
                .open(path)
                .with_context(|| format!("cannot read config {}", path.display()))?
        };
        let opened = file.metadata()?;
        if !opened.is_file() || opened.len() > MAX_AGENT_CONFIG_BYTES {
            return Err(anyhow!("unsafe_agent_config_target"));
        }
        // A hardlink can make a credential file appear to be an ordinary
        // in-tree file even when its other name is outside the config tree.
        // Check the opened inode, not only the path metadata.
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if opened.nlink() != 1 {
                return Err(anyhow!("unsafe_agent_config_hardlink"));
            }
        }
        #[cfg(windows)]
        reject_windows_config_hardlink(&file)?;
        let mut raw = Vec::new();
        file.take(MAX_AGENT_CONFIG_BYTES + 1)
            .read_to_end(&mut raw)?;
        if raw.len() as u64 > MAX_AGENT_CONFIG_BYTES {
            return Err(anyhow!("agent_config_too_large"));
        }
        serde_json::from_slice(&raw).context("invalid agent config")
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        let parent = path
            .parent()
            .ok_or_else(|| anyhow!("config parent unavailable"))?;
        // Check before mkdir: otherwise an ancestor link could create a new
        // directory outside the intended config tree before being rejected.
        validate_config_parent_chain(parent)?;
        #[cfg(unix)]
        crate::fs_ops::mkdir_pinned_unix(parent, true)?;
        #[cfg(not(unix))]
        fs::create_dir_all(parent)?;
        validate_config_parent_chain(parent)?;
        // Never follow an existing config symlink when writing credentials.
        match fs::symlink_metadata(path) {
            Ok(meta) if !meta.is_file() || meta.file_type().is_symlink() => {
                return Err(anyhow!("unsafe_agent_config_target"));
            }
            Ok(meta) => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    if meta.nlink() != 1 {
                        return Err(anyhow!("unsafe_agent_config_hardlink"));
                    }
                }
                #[cfg(windows)]
                {
                    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
                    if meta.file_attributes() & 0x400 != 0 {
                        return Err(anyhow!("unsafe_agent_config_target"));
                    }
                    let mut options = fs::OpenOptions::new();
                    options.read(true).custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
                    let existing = options.open(path)?;
                    if !existing.metadata()?.is_file() {
                        return Err(anyhow!("unsafe_agent_config_target"));
                    }
                    reject_windows_config_hardlink(&existing)?;
                }
                #[cfg(not(any(unix, windows)))]
                let _ = meta;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        // Validate before replacing the last usable credential file. A saved
        // config must be loadable, including its allowlisted root paths.
        let mut checked = self.clone();
        checked.normalize_roots()?;
        let data = serde_json::to_vec_pretty(&checked)?;
        // A config we save must remain loadable by the bounded reader. Reject
        // oversized updates before creating a temporary file or replacing
        // existing device credentials.
        if data.len() as u64 > MAX_AGENT_CONFIG_BYTES {
            return Err(anyhow!("agent_config_too_large"));
        }
        #[cfg(unix)]
        {
            save_config_pinned_unix(path, parent, &data)
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let temporary = parent.join(format!(".agent-config-{}.tmp", uuid::Uuid::new_v4()));
            // Keep the original handle pinned through publication and cleanup.
            // Never remove a different process's replacement of the staging leaf.
            let mut pinned: Option<fs::File> = None;
            let result = (|| -> Result<()> {
                let mut options = fs::OpenOptions::new();
                options.read(true).write(true).create_new(true);
                let mut staged = options.open(&temporary)?;
                pinned = Some(staged.try_clone()?);
                staged.write_all(&data)?;
                staged.sync_all()?;
                #[cfg(test)]
                pause_windows_config_stage_fixture()?;
                validate_config_parent_chain(parent)?;

                let expected = reject_windows_config_hardlink(&staged)?;
                let mut reader_options = fs::OpenOptions::new();
                reader_options.read(true).custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
                let reader = reader_options
                    .open(&temporary)
                    .map_err(|_| anyhow!("unsafe_agent_config_staging"))?;
                let observed = reject_windows_config_hardlink(&reader)
                    .map_err(|_| anyhow!("unsafe_agent_config_staging"))?;
                if expected != observed || reader.metadata()?.len() != data.len() as u64 {
                    return Err(anyhow!("unsafe_agent_config_staging"));
                }
                let mut actual = Vec::new();
                reader
                    .take(MAX_AGENT_CONFIG_BYTES + 1)
                    .read_to_end(&mut actual)?;
                if actual != data {
                    return Err(anyhow!("unsafe_agent_config_staging"));
                }
                // Re-check the destination immediately before publishing.
                // A hostile last-instant rename remains a documented TOCTOU
                // limit until Windows handle-relative publication is added.
                match reader_options.open(path) {
                    Ok(current) => {
                        reject_windows_config_hardlink(&current)?;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error.into()),
                }
                validate_config_parent_chain(parent)?;
                fs::rename(&temporary, path)?;
                Ok(())
            })();
            if result.is_err() {
                if let Some(original) = pinned.as_ref() {
                    let mut reader_options = fs::OpenOptions::new();
                    reader_options.read(true).custom_flags(0x00200000);
                    if let Ok(current) = reader_options.open(&temporary) {
                        if let (Ok(before), Ok(after)) = (
                            reject_windows_config_hardlink(original),
                            reject_windows_config_hardlink(&current),
                        ) {
                            if before == after {
                                // Path-based unlink still has a final-leaf
                                // race; never claim atomic compare-and-unlink.
                                let _ = fs::remove_file(&temporary);
                            }
                        }
                    }
                }
            }
            result
        }
        #[cfg(not(any(unix, windows)))]
        {
            let temporary = parent.join(format!(".agent-config-{}.tmp", uuid::Uuid::new_v4()));
            let result = (|| -> Result<()> {
                let mut options = fs::OpenOptions::new();
                options.write(true).create_new(true);
                let mut file = options.open(&temporary)?;
                file.write_all(&data)?;
                file.sync_all()?;
                drop(file);
                validate_config_parent_chain(parent)?;
                fs::rename(&temporary, path)?;
                Ok(())
            })();
            if result.is_err() {
                let _ = fs::remove_file(&temporary);
            }
            result
        }
    }

    pub fn masked_json(&self) -> Result<String> {
        let mut value = serde_json::to_value(self)?;
        for key in ["deviceToken", "approvalKey"] {
            if let Some(secret) = value.get_mut(key) {
                *secret = serde_json::Value::String("[REDACTED]".into());
            }
        }
        Ok(serde_json::to_string_pretty(&value)?)
    }

    fn normalize_roots(&mut self) -> Result<()> {
        let mut normalized = Vec::new();
        for root in &self.allowed_roots {
            let canonical = fs::canonicalize(root)
                .with_context(|| format!("allowed root does not exist: {}", root.display()))?;
            if !normalized.contains(&canonical) {
                normalized.push(canonical);
            }
        }
        if normalized.is_empty() {
            return Err(anyhow!("at least one allowed root is required"));
        }
        self.allowed_roots = normalized;
        Ok(())
    }
}

impl AgentConfig {
    /// Replaces the allowed folders. Each must be an existing directory; the
    /// list is stored canonical and without duplicates, and never empty.
    pub fn set_allowed_roots(&mut self, roots: &[PathBuf]) -> Result<()> {
        let mut normalized: Vec<PathBuf> = Vec::new();
        for root in roots {
            let canonical = fs::canonicalize(root)
                .with_context(|| format!("folder does not exist: {}", root.display()))?;
            if !canonical.is_dir() {
                return Err(anyhow!("not a folder: {}", root.display()));
            }
            if !normalized.contains(&canonical) {
                normalized.push(canonical);
            }
        }
        if normalized.is_empty() {
            return Err(anyhow!("at least one allowed folder is required"));
        }
        self.allowed_roots = normalized;
        Ok(())
    }
}

/// What the apps should warn about before a folder is allowed: the whole
/// disk, the whole home folder, or a folder the operating system owns.
pub fn root_warnings(root: &Path, home: Option<&Path>) -> Vec<&'static str> {
    let mut notes = Vec::new();
    let text = root.to_string_lossy().replace('\\', "/");
    let text = text.strip_prefix("//?/").unwrap_or(&text).to_string();
    let lower = text.to_ascii_lowercase();
    if root.parent().is_none() {
        notes.push("whole_disk");
    }
    if let Some(home) = home {
        if root == home {
            notes.push("home");
        }
    }
    const SYSTEM: [&str; 12] = [
        "/etc",
        "/private/etc",
        "/usr",
        "/bin",
        "/sbin",
        "/boot",
        "/system",
        "/library",
        "c:/windows",
        "c:/program files",
        "c:/program files (x86)",
        "c:/programdata",
    ];
    if SYSTEM
        .iter()
        .any(|s| lower == *s || lower.starts_with(&format!("{s}/")))
    {
        notes.push("system");
    }
    notes
}

pub fn default_allowed_root() -> Result<PathBuf> {
    dirs::home_dir().ok_or_else(|| anyhow!("cannot determine home directory"))
}

/// Moves an enrolled device to a new gateway origin (for example after a
/// domain change) without re-enrolling. `control_url` becomes the new
/// origin; `gateway_ws_url` keeps its path and query and is rewritten only
/// when it pointed at the old control host. A relay on another host is left
/// alone. Only https (or http on loopback) is accepted.
pub fn retarget_gateway(
    control_url: &str,
    gateway_ws_url: &str,
    new_origin: &str,
) -> Result<(String, String)> {
    let new = reqwest::Url::parse(new_origin.trim()).context("invalid control URL")?;
    let loopback = matches!(new.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(new.scheme() == "https" || (new.scheme() == "http" && loopback)) {
        return Err(anyhow!("control URL must use https://"));
    }
    if !new.username().is_empty()
        || new.password().is_some()
        || new.query().is_some()
        || new.fragment().is_some()
        || !matches!(new.path(), "" | "/")
        || new.host_str().is_none()
    {
        return Err(anyhow!(
            "control URL must be an origin such as https://wecommander.app"
        ));
    }
    let origin = new.as_str().trim_end_matches('/').to_owned();
    let old = reqwest::Url::parse(control_url).context("existing control URL is invalid")?;
    let mut ws = reqwest::Url::parse(gateway_ws_url).context("existing gateway URL is invalid")?;
    if ws.host_str() == old.host_str() && ws.port_or_known_default() == old.port_or_known_default()
    {
        let scheme = if new.scheme() == "https" { "wss" } else { "ws" };
        ws.set_scheme(scheme)
            .map_err(|_| anyhow!("cannot set gateway scheme"))?;
        ws.set_host(new.host_str())
            .map_err(|_| anyhow!("cannot set gateway host"))?;
        ws.set_port(new.port())
            .map_err(|_| anyhow!("cannot set gateway port"))?;
    }
    Ok((origin, ws.to_string()))
}

#[cfg(test)]
mod retarget_tests {
    use super::retarget_gateway;

    #[test]
    fn moves_control_and_same_host_gateway() {
        let (control, ws) = retarget_gateway(
            "https://wecommander.webrising.tr",
            "wss://wecommander.webrising.tr/agent",
            "https://wecommander.app/",
        )
        .unwrap();
        assert_eq!(control, "https://wecommander.app");
        assert_eq!(ws, "wss://wecommander.app/agent");
    }

    #[test]
    fn keeps_a_relay_on_another_host() {
        let (_, ws) = retarget_gateway(
            "https://wecommander.webrising.tr",
            "wss://relay-eu.example.net/agent?region=eu",
            "https://wecommander.app",
        )
        .unwrap();
        assert_eq!(ws, "wss://relay-eu.example.net/agent?region=eu");
    }

    #[test]
    fn refuses_unsafe_targets() {
        for bad in [
            "http://wecommander.app",
            "https://user:pw@wecommander.app",
            "https://wecommander.app/path",
            "https://wecommander.app/?x=1",
            "ftp://wecommander.app",
            "not a url",
        ] {
            assert!(
                retarget_gateway("https://a.example", "wss://a.example/agent", bad).is_err(),
                "{bad}"
            );
        }
        assert!(retarget_gateway(
            "http://127.0.0.1:8787",
            "ws://127.0.0.1:8787/agent",
            "http://127.0.0.1:9000"
        )
        .is_ok());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowed_folders_can_be_replaced_and_a_deleted_one_removed() {
        let root = std::env::temp_dir().join(format!("wc-roots-{}", uuid::Uuid::new_v4()));
        let (a, b, gone) = (root.join("a"), root.join("b"), root.join("gone"));
        for dir in [&a, &b, &gone] {
            fs::create_dir_all(dir).unwrap();
        }
        let path = root.join("private").join("agent.json");
        let config = AgentConfig {
            device_id: "device".into(),
            device_token: "secret-token".into(),
            approval_key: "secret-approval".into(),
            gateway_ws_url: "wss://example.invalid/agent".into(),
            control_url: "https://example.invalid".into(),
            name: "test".into(),
            allowed_roots: vec![a.clone(), gone.clone()],
            capabilities: Default::default(),
        };
        config.save(&path).unwrap();
        fs::remove_dir_all(&gone).unwrap();
        // The strict reader refuses the missing folder; the settings reader does not.
        assert!(AgentConfig::load(&path).is_err());
        let mut loaded = AgentConfig::load_unchecked_roots(&path).unwrap();
        assert_eq!(loaded.allowed_roots.len(), 2);
        // Duplicates collapse, missing folders and files are refused, an empty list is refused.
        loaded
            .set_allowed_roots(&[a.clone(), b.clone(), a.join(".")])
            .unwrap();
        assert_eq!(
            loaded.allowed_roots,
            vec![fs::canonicalize(&a).unwrap(), fs::canonicalize(&b).unwrap()]
        );
        assert!(loaded
            .clone()
            .set_allowed_roots(std::slice::from_ref(&gone))
            .is_err());
        fs::write(root.join("file"), b"x").unwrap();
        assert!(loaded
            .clone()
            .set_allowed_roots(&[root.join("file")])
            .is_err());
        assert!(loaded.clone().set_allowed_roots(&[]).is_err());
        loaded.save(&path).unwrap();
        let saved = AgentConfig::load(&path).unwrap();
        assert_eq!(saved.allowed_roots.len(), 2);
        assert_eq!(saved.device_token, "secret-token");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn broad_folders_carry_warnings() {
        let home = Path::new("/home/alex");
        assert_eq!(
            root_warnings(Path::new("/"), Some(home)),
            vec!["whole_disk"]
        );
        assert_eq!(root_warnings(home, Some(home)), vec!["home"]);
        assert_eq!(
            root_warnings(Path::new("/etc/nginx"), Some(home)),
            vec!["system"]
        );
        assert!(root_warnings(Path::new("/home/alex/projects"), Some(home)).is_empty());
        assert!(root_warnings(
            Path::new("/var/lib/webrising-commender/workspace"),
            Some(home)
        )
        .is_empty());
        assert!(root_warnings(Path::new("/etcetera"), Some(home)).is_empty());
    }

    #[test]
    fn config_save_is_atomic_and_roundtrips_credentials() {
        let root = std::env::temp_dir().join(format!("wc-config-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("private").join("agent.json");
        let mut config = AgentConfig {
            device_id: "device".into(),
            device_token: "secret-token".into(),
            approval_key: "secret-approval".into(),
            gateway_ws_url: "wss://example.invalid/agent".into(),
            control_url: "https://example.invalid".into(),
            name: "test".into(),
            allowed_roots: vec![root.clone()],
            capabilities: Default::default(),
        };
        config.save(&path).unwrap();
        assert_eq!(
            AgentConfig::load(&path).unwrap().device_token,
            "secret-token"
        );
        config.device_token = "new-token".into();
        config.save(&path).unwrap();
        assert_eq!(AgentConfig::load(&path).unwrap().device_token, "new-token");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn config_save_rejects_oversized_update_without_losing_credentials() {
        let root = std::env::temp_dir().join(format!("wc-config-size-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("private").join("agent.json");
        let mut config = AgentConfig {
            device_id: "device".into(),
            device_token: "original-secret".into(),
            approval_key: "original-approval".into(),
            gateway_ws_url: String::new(),
            control_url: String::new(),
            name: "test".into(),
            allowed_roots: vec![root.clone()],
            capabilities: Default::default(),
        };
        config.save(&path).unwrap();
        let original = fs::read(&path).unwrap();
        config.device_token = "replacement-secret".into();
        config.name = "x".repeat(MAX_AGENT_CONFIG_BYTES as usize);
        let error = config.save(&path).unwrap_err();
        assert!(error.to_string().contains("agent_config_too_large"));
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(
            AgentConfig::load(&path).unwrap().device_token,
            "original-secret"
        );
        let parent = path.parent().unwrap();
        assert_eq!(fs::read_dir(parent).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn config_save_rejects_invalid_roots_without_replacing_credentials() {
        let root = std::env::temp_dir().join(format!("wc-config-roots-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("private").join("agent.json");
        let mut config = AgentConfig {
            device_id: "device".into(),
            device_token: "original-secret".into(),
            approval_key: "original-approval".into(),
            gateway_ws_url: String::new(),
            control_url: String::new(),
            name: "test".into(),
            allowed_roots: vec![root.clone()],
            capabilities: Default::default(),
        };
        config.save(&path).unwrap();
        let original = fs::read(&path).unwrap();
        config.device_token = "new-secret".into();
        config.allowed_roots.clear();
        assert!(config.save(&path).is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        config.allowed_roots.push(root.join("missing"));
        assert!(config.save(&path).is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(
            AgentConfig::load(&path).unwrap().device_token,
            "original-secret"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn config_save_rejects_symlink_without_modifying_target() {
        use std::os::unix::fs::symlink;
        let root = std::env::temp_dir().join(format!("wc-config-link-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let target = root.join("target.json");
        fs::write(&target, b"unchanged").unwrap();
        let link = root.join("agent.json");
        symlink(&target, &link).unwrap();
        let config = AgentConfig {
            device_id: "device".into(),
            device_token: "secret".into(),
            approval_key: "key".into(),
            gateway_ws_url: String::new(),
            control_url: String::new(),
            name: String::new(),
            allowed_roots: vec![root.clone()],
            capabilities: Default::default(),
        };
        assert!(config.save(&link).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"unchanged");
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn config_hardlink_is_rejected_without_replacing_original_credentials() {
        use std::os::unix::fs::MetadataExt;
        let root =
            std::env::temp_dir().join(format!("wc-config-hardlink-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let original = root.join("original.json");
        let alias = root.join("alias.json");
        let mut config = AgentConfig {
            device_id: "device".into(),
            device_token: "original-secret".into(),
            approval_key: "original-approval".into(),
            gateway_ws_url: String::new(),
            control_url: String::new(),
            name: "test".into(),
            allowed_roots: vec![root.clone()],
            capabilities: Default::default(),
        };
        config.save(&original).unwrap();
        fs::hard_link(&original, &alias).unwrap();
        assert_eq!(fs::metadata(&original).unwrap().nlink(), 2);
        let before = fs::read(&original).unwrap();
        assert!(AgentConfig::load(&alias)
            .unwrap_err()
            .to_string()
            .contains("unsafe_agent_config_hardlink"));
        assert!(AgentConfig::load(&original)
            .unwrap_err()
            .to_string()
            .contains("unsafe_agent_config_hardlink"));
        config.device_token = "replacement-secret".into();
        assert!(config
            .save(&alias)
            .unwrap_err()
            .to_string()
            .contains("unsafe_agent_config_hardlink"));
        assert_eq!(fs::read(&original).unwrap(), before);
        fs::remove_file(&alias).unwrap();
        assert_eq!(
            AgentConfig::load(&original).unwrap().device_token,
            "original-secret"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn config_load_rejects_symlink_and_oversized_json() {
        use std::os::unix::fs::symlink;
        let root = std::env::temp_dir().join(format!("wc-config-read-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let target = root.join("target.json");
        fs::write(&target, b"{}").unwrap();
        let link = root.join("agent.json");
        symlink(&target, &link).unwrap();
        assert!(AgentConfig::load(&link).is_err());
        let oversized = root.join("oversized.json");
        fs::write(&oversized, vec![b'x'; MAX_AGENT_CONFIG_BYTES as usize + 1]).unwrap();
        assert!(AgentConfig::load(&oversized).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn config_load_rejects_symlinked_parent_without_reading_credentials() {
        use std::os::unix::fs::symlink;
        let root =
            std::env::temp_dir().join(format!("wc-config-load-parent-{}", uuid::Uuid::new_v4()));
        let actual = root.join("actual");
        fs::create_dir_all(&actual).unwrap();
        let config = AgentConfig {
            device_id: "device".into(),
            device_token: "private-token".into(),
            approval_key: "private-approval".into(),
            gateway_ws_url: String::new(),
            control_url: String::new(),
            name: String::new(),
            allowed_roots: vec![root.clone()],
            capabilities: Default::default(),
        };
        config.save(&actual.join("agent.json")).unwrap();
        let alias = root.join("alias");
        symlink(&actual, &alias).unwrap();
        assert!(AgentConfig::load(&alias.join("agent.json")).is_err());
        assert_eq!(
            AgentConfig::load(&actual.join("agent.json"))
                .unwrap()
                .device_token,
            "private-token"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn config_save_rejects_symlinked_parent_without_leaking_credentials() {
        use std::os::unix::fs::symlink;
        let root = std::env::temp_dir().join(format!("wc-config-parent-{}", uuid::Uuid::new_v4()));
        let destination = root.join("destination");
        fs::create_dir_all(&destination).unwrap();
        let link = root.join("config-link");
        symlink(&destination, &link).unwrap();
        let config = AgentConfig {
            device_id: "device".into(),
            device_token: "secret".into(),
            approval_key: "key".into(),
            gateway_ws_url: String::new(),
            control_url: String::new(),
            name: String::new(),
            allowed_roots: vec![root.clone()],
            capabilities: Default::default(),
        };
        assert!(config.save(&link.join("agent.json")).is_err());
        assert!(!destination.join("agent.json").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn config_rejects_symlinked_grandparent_before_mkdir_or_secret_read() {
        use std::os::unix::fs::symlink;
        let root =
            std::env::temp_dir().join(format!("wc-config-grandparent-{}", uuid::Uuid::new_v4()));
        let destination = root.join("destination");
        let actual_parent = destination.join("private");
        fs::create_dir_all(&actual_parent).unwrap();
        let config = AgentConfig {
            device_id: "device".into(),
            device_token: "secret".into(),
            approval_key: "approval".into(),
            gateway_ws_url: String::new(),
            control_url: String::new(),
            name: String::new(),
            allowed_roots: vec![root.clone()],
            capabilities: Default::default(),
        };
        let actual_path = actual_parent.join("agent.json");
        config.save(&actual_path).unwrap();
        let original_bytes = fs::read(&actual_path).unwrap();
        let alias = root.join("alias");
        symlink(&destination, &alias).unwrap();
        let redirected = alias.join("private").join("agent.json");
        let load_error = AgentConfig::load(&redirected).unwrap_err();
        assert!(load_error
            .to_string()
            .contains("unsafe_agent_config_parent"));
        let save_error = config.save(&redirected).unwrap_err();
        assert!(save_error
            .to_string()
            .contains("unsafe_agent_config_parent"));
        assert_eq!(fs::read(&actual_path).unwrap(), original_bytes);

        let nonexistent = alias.join("new-private").join("agent.json");
        let create_error = config.save(&nonexistent).unwrap_err();
        assert!(create_error
            .to_string()
            .contains("unsafe_agent_config_parent"));
        assert!(!destination.join("new-private").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn config_parent_swap_save_worker() {
        let Ok(raw) = std::env::var("WCCFG_TARGET") else {
            return;
        };
        let target = Path::new(&raw);
        let root = target.parent().unwrap().parent().unwrap();
        let config = AgentConfig {
            device_id: "device".into(),
            device_token: "new-secret-must-not-leak".into(),
            approval_key: "new-approval-must-not-leak".into(),
            gateway_ws_url: String::new(),
            control_url: String::new(),
            name: String::new(),
            allowed_roots: vec![root.to_path_buf()],
            capabilities: Default::default(),
        };
        assert!(config.save(target).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn concurrent_parent_symlink_swap_never_redirects_credential_save() {
        use std::os::unix::fs::symlink;
        use std::process::{Command, Stdio};

        let root = std::env::temp_dir().join(format!("wc-config-swap-{}", uuid::Uuid::new_v4()));
        let parent = root.join("private");
        let relocated = root.join("relocated");
        let outside = root.join("outside");
        fs::create_dir_all(&parent).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let target = parent.join("agent.json");
        let outside_target = outside.join("agent.json");
        fs::write(&target, b"existing-private").unwrap();
        fs::write(&outside_target, b"outside-must-survive").unwrap();
        let marker = root.join("staged.marker");
        let release = root.join("release.marker");
        let mut child = Command::new(std::env::current_exe().unwrap())
            .arg("--exact")
            .arg("config::tests::config_parent_swap_save_worker")
            .arg("--nocapture")
            .env("WCCFG_TARGET", &target)
            .env("WCCFG_STAGE_MARKER", &marker)
            .env("WCCFG_STAGE_RELEASE", &release)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let start = std::time::Instant::now();
        while !marker.exists() && start.elapsed() < std::time::Duration::from_secs(10) {
            if let Some(status) = child.try_wait().unwrap() {
                panic!("config worker exited before stage: {status}");
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        if !marker.exists() {
            let _ = child.kill();
            panic!("config worker did not stage");
        }
        fs::rename(&parent, &relocated).unwrap();
        symlink(&outside, &parent).unwrap();
        fs::write(&release, b"continue").unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "config worker failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(fs::read(&outside_target).unwrap(), b"outside-must-survive");
        assert_eq!(
            fs::read(relocated.join("agent.json")).unwrap(),
            b"existing-private"
        );
        assert_eq!(fs::read_dir(&relocated).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn config_stage_tamper_save_worker() {
        let Ok(raw) = std::env::var("WCCFG_TAMPER_TARGET") else {
            return;
        };
        let target = Path::new(&raw);
        let root = target.parent().unwrap().parent().unwrap();
        let config = AgentConfig {
            device_id: "device".into(),
            device_token: "new-secret-must-not-publish".into(),
            approval_key: "new-approval-must-not-publish".into(),
            gateway_ws_url: String::new(),
            control_url: String::new(),
            name: String::new(),
            allowed_roots: vec![root.to_path_buf()],
            capabilities: Default::default(),
        };
        let error = config.save(target).unwrap_err();
        assert!(
            error.to_string().contains("unsafe_agent_config_staging"),
            "{error}"
        );
    }

    #[cfg(unix)]
    fn exercise_config_staging_tamper(replace_leaf: bool) {
        use std::process::{Command, Stdio};

        let root =
            std::env::temp_dir().join(format!("wc-config-stage-tamper-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        // macOS may expose its temporary root through /var -> /private/var.
        // Pinned O_NOFOLLOW traversal must receive the canonical path.
        let root = fs::canonicalize(root).unwrap();
        let parent = root.join("private");
        fs::create_dir_all(&parent).unwrap();
        let target = parent.join("agent.json");
        let config = AgentConfig {
            device_id: "device".into(),
            device_token: "original-secret".into(),
            approval_key: "original-approval".into(),
            gateway_ws_url: String::new(),
            control_url: String::new(),
            name: String::new(),
            allowed_roots: vec![root.clone()],
            capabilities: Default::default(),
        };
        config.save(&target).unwrap();
        let original = fs::read(&target).unwrap();
        let marker = root.join("stage.marker");
        let release = root.join("release.marker");
        let mut child = Command::new(std::env::current_exe().unwrap())
            .arg("--exact")
            .arg("config::tests::config_stage_tamper_save_worker")
            .arg("--nocapture")
            .env("WCCFG_TAMPER_TARGET", &target)
            .env("WCCFG_STAGE_MARKER", &marker)
            .env("WCCFG_STAGE_RELEASE", &release)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let start = std::time::Instant::now();
        while !marker.exists() && start.elapsed() < std::time::Duration::from_secs(10) {
            if let Some(status) = child.try_wait().unwrap() {
                panic!("config staging worker exited early: {status}");
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        if !marker.exists() {
            let _ = child.kill();
            panic!("config staging worker never reached barrier");
        }
        let staging = fs::read_dir(&parent)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.path())
            .find(|path| {
                path.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with(".agent-config-")
            })
            .expect("staging file not found");
        let displaced = parent.join("displaced.tmp");
        if replace_leaf {
            fs::rename(&staging, &displaced).unwrap();
            fs::write(&staging, b"untrusted-replacement").unwrap();
        } else {
            fs::write(&staging, b"untrusted-inplace").unwrap();
        }
        fs::write(&release, b"continue").unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "config staging worker failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(fs::read(&target).unwrap(), original);
        assert_eq!(
            AgentConfig::load(&target).unwrap().device_token,
            "original-secret"
        );
        if replace_leaf {
            assert_eq!(fs::read(&staging).unwrap(), b"untrusted-replacement");
            assert!(fs::read(&displaced)
                .unwrap()
                .windows(b"new-secret-must-not-publish".len())
                .any(|window| window == b"new-secret-must-not-publish"));
        } else {
            assert!(!staging.exists());
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn config_stage_leaf_replacement_cannot_publish_or_delete_untrusted_file() {
        exercise_config_staging_tamper(true);
    }

    #[cfg(unix)]
    #[test]
    fn config_stage_inplace_tamper_cannot_publish_credentials() {
        exercise_config_staging_tamper(false);
    }

    #[cfg(unix)]
    #[test]
    fn config_parent_swap_load_worker() {
        let Ok(raw) = std::env::var("WCCFG_READ_TARGET") else {
            return;
        };
        let config = AgentConfig::load(Path::new(&raw)).unwrap();
        assert_eq!(config.device_token, "original-secret");
        assert_eq!(config.approval_key, "original-approval");
    }

    #[cfg(unix)]
    #[test]
    fn concurrent_parent_symlink_swap_cannot_redirect_credential_read() {
        use std::os::unix::fs::symlink;
        use std::process::{Command, Stdio};

        let root =
            std::env::temp_dir().join(format!("wc-config-read-swap-{}", uuid::Uuid::new_v4()));
        let parent = root.join("private");
        let relocated = root.join("relocated");
        let outside = root.join("outside");
        fs::create_dir_all(&parent).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let target = parent.join("agent.json");
        let outside_target = outside.join("agent.json");
        let mut config = AgentConfig {
            device_id: "device".into(),
            device_token: "original-secret".into(),
            approval_key: "original-approval".into(),
            gateway_ws_url: String::new(),
            control_url: String::new(),
            name: String::new(),
            allowed_roots: vec![root.clone()],
            capabilities: Default::default(),
        };
        config.save(&target).unwrap();
        config.device_token = "outside-secret".into();
        config.approval_key = "outside-approval".into();
        config.save(&outside_target).unwrap();
        let original = fs::read(&target).unwrap();
        let external = fs::read(&outside_target).unwrap();
        let marker = root.join("read-pinned.marker");
        let release = root.join("read-release.marker");
        let mut child = Command::new(std::env::current_exe().unwrap())
            .arg("--exact")
            .arg("config::tests::config_parent_swap_load_worker")
            .arg("--nocapture")
            .env("WCCFG_READ_TARGET", &target)
            .env("WCCFG_READ_MARKER", &marker)
            .env("WCCFG_READ_RELEASE", &release)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let start = std::time::Instant::now();
        while !marker.exists() && start.elapsed() < std::time::Duration::from_secs(10) {
            if let Some(status) = child.try_wait().unwrap() {
                panic!("config read worker exited before pinning: {status}");
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        if !marker.exists() {
            let _ = child.kill();
            panic!("config read worker did not pin parent");
        }
        fs::rename(&parent, &relocated).unwrap();
        symlink(&outside, &parent).unwrap();
        fs::write(&release, b"continue").unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "config read worker failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(fs::read(relocated.join("agent.json")).unwrap(), original);
        assert_eq!(fs::read(&outside_target).unwrap(), external);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_config_stage_tamper_save_worker() {
        let Ok(raw) = std::env::var("WCCFG_TAMPER_TARGET") else {
            return;
        };
        let target = Path::new(&raw);
        let root = target.parent().unwrap().parent().unwrap();
        let config = AgentConfig {
            device_id: "device".into(),
            device_token: "new-secret-must-not-publish".into(),
            approval_key: "new-approval-must-not-publish".into(),
            gateway_ws_url: String::new(),
            control_url: String::new(),
            name: String::new(),
            allowed_roots: vec![root.to_path_buf()],
            capabilities: Default::default(),
        };
        let error = config.save(target).unwrap_err();
        assert!(
            error.to_string().contains("unsafe_agent_config_staging"),
            "{error}"
        );
    }

    #[cfg(windows)]
    fn exercise_windows_config_stage_tamper(replace_leaf: bool) {
        use std::process::{Command, Stdio};
        let root = std::env::temp_dir().join(format!(
            "wc-win-config-stage-tamper-{}",
            uuid::Uuid::new_v4()
        ));
        let parent = root.join("private");
        fs::create_dir_all(&parent).unwrap();
        let target = parent.join("agent.json");
        let config = AgentConfig {
            device_id: "device".into(),
            device_token: "original-secret".into(),
            approval_key: "original-approval".into(),
            gateway_ws_url: String::new(),
            control_url: String::new(),
            name: "test".into(),
            allowed_roots: vec![root.clone()],
            capabilities: Default::default(),
        };
        config.save(&target).unwrap();
        let original = fs::read(&target).unwrap();
        let marker = root.join("stage.marker");
        let release = root.join("release.marker");
        let mut child = Command::new(std::env::current_exe().unwrap())
            .arg("--exact")
            .arg("config::tests::windows_config_stage_tamper_save_worker")
            .arg("--nocapture")
            .env("WCCFG_TAMPER_TARGET", &target)
            .env("WCCFG_STAGE_MARKER", &marker)
            .env("WCCFG_STAGE_RELEASE", &release)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let start = std::time::Instant::now();
        while !marker.exists() && start.elapsed() < std::time::Duration::from_secs(10) {
            if let Some(status) = child.try_wait().unwrap() {
                panic!("Windows config worker exited before stage: {status}");
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        if !marker.exists() {
            let _ = child.kill();
            panic!("Windows config worker never reached staging barrier");
        }
        let staging = fs::read_dir(&parent)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.path())
            .find(|path| {
                path.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with(".agent-config-")
            })
            .expect("Windows staging file not found");
        let displaced = parent.join("displaced.tmp");
        if replace_leaf {
            fs::rename(&staging, &displaced).unwrap();
            fs::write(&staging, b"untrusted-replacement").unwrap();
        } else {
            fs::write(&staging, b"untrusted-inplace").unwrap();
        }
        fs::write(&release, b"continue").unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "Windows config worker failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(fs::read(&target).unwrap(), original);
        assert_eq!(
            AgentConfig::load(&target).unwrap().device_token,
            "original-secret"
        );
        if replace_leaf {
            assert_eq!(fs::read(&staging).unwrap(), b"untrusted-replacement");
            assert!(fs::read(&displaced)
                .unwrap()
                .windows(b"new-secret-must-not-publish".len())
                .any(|window| window == b"new-secret-must-not-publish"));
        } else {
            assert!(!staging.exists());
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_config_stage_leaf_replacement_cannot_publish_or_delete_untrusted_file() {
        exercise_windows_config_stage_tamper(true);
    }

    #[cfg(windows)]
    #[test]
    fn windows_config_stage_inplace_tamper_cannot_publish_credentials() {
        exercise_windows_config_stage_tamper(false);
    }

    #[cfg(windows)]
    #[test]
    fn windows_config_hardlink_rejects_alias_without_overwriting_credentials() {
        let root =
            std::env::temp_dir().join(format!("wc-config-win-hardlink-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let original = root.join("original.json");
        let alias = root.join("alias.json");
        let mut config = AgentConfig {
            device_id: "device".into(),
            device_token: "original-secret".into(),
            approval_key: "original-approval".into(),
            gateway_ws_url: String::new(),
            control_url: String::new(),
            name: "test".into(),
            allowed_roots: vec![root.clone()],
            capabilities: Default::default(),
        };
        config.save(&original).unwrap();
        fs::hard_link(&original, &alias).unwrap();
        let before = fs::read(&original).unwrap();
        assert!(AgentConfig::load(&alias)
            .unwrap_err()
            .to_string()
            .contains("unsafe_agent_config_hardlink"));
        assert!(AgentConfig::load(&original)
            .unwrap_err()
            .to_string()
            .contains("unsafe_agent_config_hardlink"));
        config.device_token = "replacement-secret".into();
        assert!(config
            .save(&alias)
            .unwrap_err()
            .to_string()
            .contains("unsafe_agent_config_hardlink"));
        assert!(config
            .save(&original)
            .unwrap_err()
            .to_string()
            .contains("unsafe_agent_config_hardlink"));
        assert_eq!(fs::read(&original).unwrap(), before);
        fs::remove_file(&alias).unwrap();
        assert_eq!(
            AgentConfig::load(&original).unwrap().device_token,
            "original-secret"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_config_junction_grandparent_cannot_redirect_credentials() {
        use std::process::Command;
        let root =
            std::env::temp_dir().join(format!("wc-config-junction-{}", uuid::Uuid::new_v4()));
        let outside = root.join("outside");
        fs::create_dir_all(&outside).unwrap();
        let config = AgentConfig {
            device_id: "device".into(),
            device_token: "private-token".into(),
            approval_key: "private-approval".into(),
            gateway_ws_url: String::new(),
            control_url: String::new(),
            name: String::new(),
            allowed_roots: vec![root.clone()],
            capabilities: Default::default(),
        };
        let original = outside.join("private").join("agent.json");
        config.save(&original).unwrap();
        let original_bytes = fs::read(&original).unwrap();
        let junction = root.join("alias");
        let output = Command::new("cmd")
            .arg("/C")
            .arg("mklink")
            .arg("/J")
            .arg(&junction)
            .arg(&outside)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "junction fixture failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let redirected = junction.join("private").join("agent.json");
        assert!(AgentConfig::load(&redirected).is_err());
        assert!(config.save(&redirected).is_err());
        assert_eq!(fs::read(&original).unwrap(), original_bytes);
        let new_path = junction.join("new-private").join("agent.json");
        assert!(config.save(&new_path).is_err());
        assert!(!outside.join("new-private").exists());
        fs::remove_dir(&junction).unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod capability_config_tests {
    use super::*;

    fn base() -> serde_json::Value {
        serde_json::json!({
            "deviceId": "d", "deviceToken": "t", "approvalKey": "k",
            "gatewayWsUrl": "wss://example.invalid/agent", "controlUrl": "https://example.invalid",
            "name": "n", "allowedRoots": ["/tmp"]
        })
    }

    #[test]
    fn configs_written_before_capabilities_keep_everything_enabled() {
        let config: AgentConfig = serde_json::from_value(base()).unwrap();
        assert_eq!(config.capabilities, DeviceCapabilities::default());
        assert!(config.capabilities.commands && config.capabilities.file_writes);
    }

    #[test]
    fn disabled_capabilities_round_trip_and_partial_objects_default_to_enabled() {
        let mut value = base();
        value["capabilities"] = serde_json::json!({"commands": false, "fileWrites": false});
        let config: AgentConfig = serde_json::from_value(value).unwrap();
        assert!(!config.capabilities.commands && !config.capabilities.file_writes);
        let again: AgentConfig =
            serde_json::from_value(serde_json::to_value(&config).unwrap()).unwrap();
        assert_eq!(again.capabilities, config.capabilities);

        let mut partial = base();
        partial["capabilities"] = serde_json::json!({"commands": false});
        let config: AgentConfig = serde_json::from_value(partial).unwrap();
        assert!(!config.capabilities.commands && config.capabilities.file_writes);
    }
}
