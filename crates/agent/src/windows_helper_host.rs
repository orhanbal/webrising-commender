//! The admin helper's Windows half (windows_helper.rs has the contract):
//! the `WECOMMANDER-Helper` LocalSystem service and its pipe server, and
//! `helper install|update|uninstall|status`.
//!
//! Security, in order:
//! - The service only runs the exe copied to `%ProgramFiles%\WECOMMANDER
//!   Helper\` (a folder only SYSTEM and Administrators can write; the
//!   service refuses to start from anywhere else). Never a user-writable
//!   path such as `%LOCALAPPDATA%`.
//! - `%ProgramData%\WECOMMANDER` (helper.json, helper.log) is taken over by
//!   Administrators and locked (SYSTEM and Administrators full control,
//!   Users read) before anything in it is trusted. On a first install
//!   whatever was in it is removed, so a file someone planted there before
//!   cannot add an owner.
//! - The pipe has a protected DACL (SYSTEM, Administrators, each owner
//!   read/write), is created with FILE_FLAG_FIRST_PIPE_INSTANCE (no
//!   squatting) and rejects remote clients. Each connection's client token
//!   must be an owner's or an elevated administrator's (`not_owner`).
//! - The agent (client) connects at identification level only and refuses a
//!   pipe that SYSTEM or Administrators do not own ([`check_pipe_owner`]).
#![cfg(windows)]

use crate::windows_helper::{self as wh, HelperConfig, HelperRequest, PresenceConfig};
use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use std::{
    ffi::{c_void, OsStr, OsString},
    os::windows::{io::AsRawHandle, process::CommandExt},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::{Duration, Instant, SystemTime},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::windows::named_pipe::{NamedPipeServer, ServerOptions},
    sync::{watch, Notify, Semaphore},
};
use windows_service::{
    define_windows_service,
    service::{
        Service, ServiceAccess, ServiceControl, ServiceControlAccept, ServiceErrorControl,
        ServiceExitCode, ServiceInfo, ServiceStartType, ServiceState, ServiceStatus, ServiceType,
    },
    service_control_handler::{self, ServiceControlHandlerResult},
    service_dispatcher,
    service_manager::{ServiceManager, ServiceManagerAccess},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL},
    Security::{
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            GetSecurityInfo, SDDL_REVISION_1, SE_KERNEL_OBJECT,
        },
        CheckTokenMembership, CreateWellKnownSid, GetTokenInformation, IsWellKnownSid,
        RevertToSelf, TokenUser, WinBuiltinAdministratorsSid, WinLocalSystemSid,
        OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES, TOKEN_QUERY,
        TOKEN_USER,
    },
    System::{
        Com::CoTaskMemFree,
        Pipes::ImpersonateNamedPipeClient,
        Threading::{GetCurrentThread, OpenThreadToken},
    },
    UI::Shell::{
        FOLDERID_ProgramData, FOLDERID_ProgramFiles, FOLDERID_System, SHGetKnownFolderPath,
        KF_FLAG_DEFAULT,
    },
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const ERROR_SERVICE_DOES_NOT_EXIST: i32 = 1060;
const ERROR_SERVICE_ALREADY_RUNNING: i32 = 1056;
const ERROR_SERVICE_NOT_ACTIVE: i32 = 1062;
/// Connections handled at once; more are dropped.
const MAX_CONNECTIONS: usize = 8;

// ---- Windows helpers ------------------------------------------------------------

/// A NUL-terminated UTF-16 string from Windows, as an OsString.
unsafe fn wide_to_os(ptr: *const u16) -> OsString {
    use std::os::windows::ffi::OsStringExt;
    let mut len = 0;
    while *ptr.add(len) != 0 {
        len += 1;
    }
    OsString::from_wide(std::slice::from_raw_parts(ptr, len))
}

fn known_folder(id: &windows_sys::core::GUID) -> Result<PathBuf> {
    let mut raw: *mut u16 = std::ptr::null_mut();
    // SAFETY: a valid GUID, no token (this process), an out pointer that
    // Windows allocates and CoTaskMemFree releases.
    unsafe {
        let hr = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT as u32, std::ptr::null_mut(), &mut raw);
        if hr < 0 || raw.is_null() {
            if !raw.is_null() {
                CoTaskMemFree(raw as *const c_void);
            }
            bail!("known folder lookup failed (HRESULT {hr:#x})");
        }
        let path = PathBuf::from(wide_to_os(raw));
        CoTaskMemFree(raw as *const c_void);
        Ok(path)
    }
}

/// `C:\Program Files` from the system (never from an environment variable
/// the user could change).
pub fn program_files() -> Result<PathBuf> {
    known_folder(&FOLDERID_ProgramFiles)
}

pub fn program_data() -> Result<PathBuf> {
    known_folder(&FOLDERID_ProgramData)
}

/// A tool from System32, or an error (never from PATH).
fn system_tool(name: &str) -> Result<PathBuf, String> {
    let path = known_folder(&FOLDERID_System)
        .map_err(|e| e.to_string())?
        .join(name);
    if path.is_file() {
        Ok(path)
    } else {
        Err(format!("{name} was not found in System32"))
    }
}

/// The client's check that the pipe is the real helper's: its owner is
/// SYSTEM or Administrators, which a non-elevated process cannot set.
pub fn check_pipe_owner(handle: std::os::windows::io::RawHandle) -> Result<()> {
    let mut owner: PSID = std::ptr::null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    // SAFETY: a live pipe handle; the descriptor Windows allocates is freed
    // with LocalFree and `owner` points into it.
    unsafe {
        let rc = GetSecurityInfo(
            handle as HANDLE,
            SE_KERNEL_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut descriptor,
        );
        if rc != 0 {
            bail!("cannot read the admin helper pipe's owner (error {rc})");
        }
        let trusted = !owner.is_null()
            && (IsWellKnownSid(owner, WinLocalSystemSid) != 0
                || IsWellKnownSid(owner, WinBuiltinAdministratorsSid) != 0);
        LocalFree(descriptor as HLOCAL);
        if !trusted {
            bail!("the admin helper pipe is not owned by SYSTEM or Administrators; refused");
        }
    }
    Ok(())
}

fn sid_to_string(sid: PSID) -> Result<String, String> {
    let mut raw: *mut u16 = std::ptr::null_mut();
    // SAFETY: a SID from a token; the string is freed with LocalFree.
    unsafe {
        if ConvertSidToStringSidW(sid, &mut raw) == 0 || raw.is_null() {
            return Err("cannot read the client SID".into());
        }
        let text = wide_to_os(raw).to_string_lossy().into_owned();
        LocalFree(raw as HLOCAL);
        Ok(text)
    }
}

/// The user SID of a token and whether Administrators is enabled in it.
unsafe fn token_identity(token: HANDLE) -> Result<(String, bool), String> {
    let mut len = 0u32;
    GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut len);
    if len == 0 || len > 4096 {
        return Err("cannot read the client token".into());
    }
    // u64 storage keeps TOKEN_USER aligned.
    let mut buffer = vec![0u64; (len as usize).div_ceil(8)];
    if GetTokenInformation(token, TokenUser, buffer.as_mut_ptr().cast(), len, &mut len) == 0 {
        return Err("cannot read the client token".into());
    }
    let user = &*(buffer.as_ptr() as *const TOKEN_USER);
    let sid = sid_to_string(user.User.Sid)?;
    let mut admins = [0u64; 9]; // SECURITY_MAX_SID_SIZE (68) bytes
    let mut size = std::mem::size_of_val(&admins) as u32;
    if CreateWellKnownSid(
        WinBuiltinAdministratorsSid,
        std::ptr::null_mut(),
        admins.as_mut_ptr().cast(),
        &mut size,
    ) == 0
    {
        return Err("cannot build the Administrators SID".into());
    }
    let mut member = 0;
    if CheckTokenMembership(token, admins.as_mut_ptr().cast(), &mut member) == 0 {
        return Err("cannot check the client token".into());
    }
    Ok((sid, member != 0))
}

/// Who is on the other end of the pipe: impersonates the client just long
/// enough to open its token (no await in between), then reverts.
fn client_identity(pipe: HANDLE) -> Result<(String, bool), String> {
    // SAFETY: a connected pipe handle. RevertToSelf runs right after the
    // token is opened; if it ever failed this thread would keep the
    // client's identity, so the process aborts instead.
    unsafe {
        if ImpersonateNamedPipeClient(pipe) == 0 {
            return Err("cannot identify the client".into());
        }
        let mut token: HANDLE = std::ptr::null_mut();
        let opened = OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, 1, &mut token);
        if RevertToSelf() == 0 {
            std::process::abort();
        }
        if opened == 0 || token.is_null() {
            return Err("cannot open the client token".into());
        }
        let identity = token_identity(token);
        CloseHandle(token);
        identity
    }
}

/// The pipe's security descriptor (from [`wh::pipe_sddl`]).
struct PipeSecurity {
    descriptor: PSECURITY_DESCRIPTOR,
}

impl PipeSecurity {
    fn new(sddl: &str) -> Result<Self> {
        let wide = wide_nul(sddl);
        let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        // SAFETY: a NUL-terminated SDDL string; freed in Drop.
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 || descriptor.is_null() {
            bail!("cannot build the pipe's security descriptor");
        }
        Ok(Self { descriptor })
    }

    fn create(&self, first: bool) -> std::io::Result<NamedPipeServer> {
        let mut attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.descriptor,
            bInheritHandle: 0,
        };
        // SAFETY: the attributes and the descriptor live through the call.
        unsafe {
            ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .max_instances(MAX_CONNECTIONS + 1)
                .create_with_security_attributes_raw(
                    wh::PIPE_NAME,
                    (&mut attributes as *mut SECURITY_ATTRIBUTES).cast(),
                )
        }
    }
}

impl Drop for PipeSecurity {
    fn drop(&mut self) {
        // SAFETY: allocated by ConvertStringSecurityDescriptorToSecurityDescriptorW.
        unsafe {
            LocalFree(self.descriptor as HLOCAL);
        }
    }
}

fn wide_nul(text: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    OsStr::new(text)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

// ---- the service ------------------------------------------------------------------

define_windows_service!(ffi_helper_main, helper_main);

pub fn dispatch() -> Result<()> {
    service_dispatcher::start(wh::SERVICE_NAME, ffi_helper_main)
        .context("failed to connect to the Windows Service Control Manager")
}

fn helper_main(_arguments: Vec<OsString>) {
    if let Err(error) = run_service() {
        eprintln!("WECOMMANDER helper service failed: {error:#}");
    }
}

fn stopped(code: u32) -> ServiceStatus {
    ServiceStatus {
        exit_code: if code == 0 {
            ServiceExitCode::Win32(0)
        } else {
            ServiceExitCode::ServiceSpecific(code)
        },
        ..service_status(ServiceState::Stopped, ServiceControlAccept::empty())
    }
}

fn service_status(state: ServiceState, controls_accepted: ServiceControlAccept) -> ServiceStatus {
    ServiceStatus {
        service_type: ServiceType::OWN_PROCESS,
        current_state: state,
        controls_accepted,
        exit_code: ServiceExitCode::Win32(0),
        checkpoint: 0,
        wait_hint: match state {
            ServiceState::StartPending => Duration::from_secs(10),
            _ => Duration::default(),
        },
        process_id: None,
    }
}

/// The service runs only from `%ProgramFiles%\WECOMMANDER Helper\`.
fn running_from_install_path() -> Result<()> {
    let expected = std::fs::canonicalize(wh::install_exe(&program_files()?))
        .context("the helper exe is not installed")?;
    let current = std::fs::canonicalize(std::env::current_exe()?)?;
    if !current
        .as_os_str()
        .to_string_lossy()
        .eq_ignore_ascii_case(&expected.as_os_str().to_string_lossy())
    {
        bail!(
            "the helper service runs only from {}, not {}",
            expected.display(),
            current.display()
        );
    }
    Ok(())
}

fn run_service() -> Result<()> {
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let handler = move |control| -> ServiceControlHandlerResult {
        match control {
            ServiceControl::Stop | ServiceControl::Shutdown => {
                let _ = shutdown_tx.send(true);
                ServiceControlHandlerResult::NoError
            }
            ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
            _ => ServiceControlHandlerResult::NotImplemented,
        }
    };
    let status_handle = service_control_handler::register(wh::SERVICE_NAME, handler)
        .context("failed to register the helper's service control handler")?;
    status_handle.set_service_status(service_status(
        ServiceState::StartPending,
        ServiceControlAccept::empty(),
    ))?;

    if let Err(error) = running_from_install_path() {
        let _ = status_handle.set_service_status(stopped(4));
        return Err(error);
    }
    let data_dir = match program_data() {
        Ok(dir) => wh::data_dir(&dir),
        Err(error) => {
            let _ = status_handle.set_service_status(stopped(1));
            return Err(error);
        }
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            let _ = status_handle.set_service_status(stopped(2));
            return Err(error).context("failed to create the helper's async runtime");
        }
    };
    status_handle.set_service_status(service_status(
        ServiceState::Running,
        ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN,
    ))?;
    let result = runtime.block_on(serve(data_dir, shutdown_rx));
    let _ = status_handle.set_service_status(stopped(if result.is_ok() { 0 } else { 3 }));
    result
}

fn load_config(data_dir: &Path) -> HelperConfig {
    std::fs::read_to_string(data_dir.join(wh::CONFIG_FILE))
        .map(|text| HelperConfig::parse(&text))
        .unwrap_or_default()
}

// ---- pre-sign-in presence ---------------------------------------------------------

/// The presence settings and how the last report went (for `ping`).
#[derive(Default)]
struct PresenceRuntime {
    config: Option<PresenceConfig>,
    last_sent_at: Option<String>,
    last_error: Option<String>,
}

#[derive(Default)]
struct PresenceShared {
    state: std::sync::Mutex<PresenceRuntime>,
    /// Report now (a new config, or cleared).
    wake: Notify,
}

impl PresenceShared {
    fn lock(&self) -> std::sync::MutexGuard<'_, PresenceRuntime> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn config(&self) -> Option<PresenceConfig> {
        self.lock().config.clone()
    }

    fn set(&self, config: Option<PresenceConfig>) {
        {
            let mut state = self.lock();
            state.config = config;
            state.last_sent_at = None;
            state.last_error = None;
        }
        self.wake.notify_one();
    }

    fn record(&self, config: &PresenceConfig, outcome: &wh::PresenceOutcome) {
        let mut state = self.lock();
        // A report for a config that was replaced meanwhile says nothing.
        if state.config.as_ref() != Some(config) {
            return;
        }
        match outcome {
            wh::PresenceOutcome::Sent(_) => {
                state.last_sent_at = Some(crate::system_ops::rfc3339(unix_now()));
                state.last_error = None;
            }
            wh::PresenceOutcome::Unauthorized => {
                state.last_error = Some(wh::PRESENCE_UNAUTHORIZED.into())
            }
            wh::PresenceOutcome::RateLimited => state.last_error = Some("rate_limited".into()),
            wh::PresenceOutcome::Failed(error) => state.last_error = Some(error.clone()),
        }
    }

    fn status(&self) -> serde_json::Map<String, Value> {
        let state = self.lock();
        wh::presence_status(
            state.config.as_ref(),
            state.last_sent_at.as_deref(),
            state.last_error.as_deref(),
        )
    }
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn load_presence(data_dir: &Path) -> Option<PresenceConfig> {
    std::fs::read_to_string(data_dir.join(wh::PRESENCE_FILE))
        .ok()
        .and_then(|text| PresenceConfig::parse(&text))
}

/// presence.json through a new file renamed over the old one. The new file
/// is locked to SYSTEM and Administrators before the key is written into it
/// (the data folder lets Users read).
fn write_presence(data_dir: &Path, config: &PresenceConfig) -> Result<()> {
    use std::io::Write;
    let tmp = data_dir.join(format!("{}.tmp", wh::PRESENCE_FILE));
    let _ = std::fs::remove_file(&tmp);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .context("cannot write presence.json")?;
    if let Err(error) = run_admin_tool("icacls.exe", &wh::private_file_icacls_args(&tmp)) {
        drop(file);
        let _ = std::fs::remove_file(&tmp);
        return Err(error);
    }
    file.write_all(config.to_text().as_bytes())?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&tmp, data_dir.join(wh::PRESENCE_FILE)).context("cannot write presence.json")
}

fn remove_presence(data_dir: &Path) -> Result<()> {
    match std::fs::remove_file(data_dir.join(wh::PRESENCE_FILE)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).context("cannot remove presence.json"),
    }
}

/// One report: the machine's basic health and boot time. The key goes only
/// into the Authorization header; errors are kept as short words, never with
/// the request.
async fn report_presence(client: &reqwest::Client, config: &PresenceConfig) -> wh::PresenceOutcome {
    let metrics = tokio::task::spawn_blocking(crate::system_ops::presence_metrics)
        .await
        .unwrap_or_default();
    let body = wh::presence_body(sysinfo::System::boot_time(), &metrics);
    let response = match client
        .post(config.endpoint())
        .header(reqwest::header::AUTHORIZATION, config.authorization())
        .json(&body)
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            return wh::PresenceOutcome::Failed(
                if error.is_timeout() {
                    "timeout"
                } else {
                    "network"
                }
                .into(),
            )
        }
    };
    let status = response.status().as_u16();
    let value = response.json::<Value>().await.unwrap_or(Value::Null);
    wh::presence_outcome(status, &value)
}

/// Reports right away, then every interval the gateway names (60 s), with a
/// back-off on errors (5 min at most). A wall-clock jump of more than twice
/// the interval (resume from sleep or Fast Startup) reports at once. Ends
/// when the service stops.
async fn presence_loop(shared: Arc<PresenceShared>, mut shutdown: watch::Receiver<bool>) {
    const TICK: Duration = Duration::from_secs(5);
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
    else {
        return;
    };
    let mut failures: u32 = 0;
    let mut delay = Duration::ZERO;
    let mut last_attempt = Instant::now();
    let mut last_tick_wall = SystemTime::now();
    loop {
        if *shutdown.borrow() {
            break;
        }
        let wall = SystemTime::now();
        let gap = wall.duration_since(last_tick_wall).unwrap_or_default();
        last_tick_wall = wall;
        if wh::resumed_from_sleep(gap, wh::PRESENCE_INTERVAL) {
            delay = Duration::ZERO;
            failures = 0;
        }
        if let Some(config) = shared.config() {
            if last_attempt.elapsed() >= delay {
                let outcome = tokio::select! {
                    _ = shutdown.changed() => break,
                    outcome = report_presence(&client, &config) => outcome,
                };
                last_attempt = Instant::now();
                failures = match outcome {
                    wh::PresenceOutcome::Sent(_) => 0,
                    _ => failures.saturating_add(1),
                };
                delay = wh::presence_delay(&outcome, failures);
                shared.record(&config, &outcome);
            }
        }
        tokio::select! {
            _ = shutdown.changed() => break,
            _ = shared.wake.notified() => {
                delay = Duration::ZERO;
                failures = 0;
            }
            _ = tokio::time::sleep(TICK) => {}
        }
    }
}

async fn serve(data_dir: PathBuf, mut shutdown: watch::Receiver<bool>) -> Result<()> {
    let presence = Arc::new(PresenceShared::default());
    presence.lock().config = load_presence(&data_dir);
    tokio::spawn(presence_loop(Arc::clone(&presence), shutdown.clone()));
    let owners = load_config(&data_dir).owners;
    let security = PipeSecurity::new(&wh::pipe_sddl(&owners))?;
    let mut server = security
        .create(true)
        .context("cannot create the helper pipe (another process already holds its name)")?;
    let limit = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let data_dir = Arc::new(data_dir);
    loop {
        let connected = tokio::select! {
            _ = shutdown.changed() => break,
            result = server.connect() => result,
        };
        let pipe = std::mem::replace(&mut server, security.create(false)?);
        if connected.is_err() {
            continue;
        }
        let Ok(permit) = Arc::clone(&limit).try_acquire_owned() else {
            continue; // busy: dropped
        };
        let data_dir = Arc::clone(&data_dir);
        let presence = Arc::clone(&presence);
        tokio::spawn(async move {
            handle(pipe, &data_dir, &presence).await;
            drop(permit);
        });
    }
    Ok(())
}

/// One request line (at most [`wh::MAX_REQUEST_BYTES`]).
async fn read_request(pipe: &mut NamedPipeServer) -> Result<String, String> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 2048];
    loop {
        let n = pipe
            .read(&mut chunk)
            .await
            .map_err(|e| format!("bad_request: {e}"))?;
        if n == 0 {
            break;
        }
        buffer.extend_from_slice(&chunk[..n]);
        if let Some(end) = buffer.iter().position(|b| *b == b'\n') {
            buffer.truncate(end);
            break;
        }
        if buffer.len() > wh::MAX_REQUEST_BYTES {
            return Err(wh::REQUEST_TOO_LARGE.into());
        }
    }
    if buffer.len() > wh::MAX_REQUEST_BYTES {
        return Err(wh::REQUEST_TOO_LARGE.into());
    }
    String::from_utf8(buffer).map_err(|_| "bad_request: not UTF-8".into())
}

static AUDIT_LOCK: OnceLock<std::sync::Mutex<()>> = OnceLock::new();

fn audit(data_dir: &Path, sid: &str, op: &str, target: &str, outcome: &Result<(), String>) {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let line = wh::audit_line(&crate::system_ops::rfc3339(secs), sid, op, target, outcome);
    let _guard = AUDIT_LOCK
        .get_or_init(|| std::sync::Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Err(error) = wh::append_audit(data_dir, &line) {
        eprintln!("WECOMMANDER helper: audit log write failed: {error}");
    }
}

async fn handle(mut pipe: NamedPipeServer, data_dir: &Path, presence: &PresenceShared) {
    let line = tokio::time::timeout(Duration::from_secs(10), read_request(&mut pipe))
        .await
        .unwrap_or_else(|_| Err("bad_request: timed out".into()));
    // After reading: a pipe client can be impersonated only once it wrote.
    let identity = client_identity(pipe.as_raw_handle() as HANDLE);
    let sid = identity
        .as_ref()
        .map(|(sid, _)| sid.clone())
        .unwrap_or_else(|_| "unknown".into());
    let config = load_config(data_dir);
    let mut op = "-".to_owned();
    let mut target = String::new();
    let response = match (identity, line) {
        (Ok((sid, admin)), line) if wh::client_allowed(&config, &sid, admin) => {
            match line.and_then(|line| wh::parse_request(&line)) {
                Ok(request) => {
                    op = request.op().to_owned();
                    target = request.target();
                    execute(&request, data_dir, presence).await
                }
                Err(error) => wh::error_response(&error),
            }
        }
        _ => wh::error_response(wh::NOT_OWNER),
    };
    let outcome = match response.get("ok").and_then(Value::as_bool) {
        Some(true) => Ok(()),
        _ => Err(response
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("error")
            .to_owned()),
    };
    let _ = tokio::time::timeout(Duration::from_secs(10), async {
        pipe.write_all(wh::response_line(&response).as_bytes())
            .await?;
        pipe.flush().await
    })
    .await;
    let _ = pipe.disconnect();
    audit(data_dir, &sid, &op, &target, &outcome);
}

/// Runs one allowlisted request (already validated by parse_request; the
/// service functions check again).
async fn execute(request: &HelperRequest, data_dir: &Path, presence: &PresenceShared) -> Value {
    let result: Result<Value, String> = async {
        match request {
            HelperRequest::Ping => Ok(wh::ping_response_with(crate::VERSION, presence.status())),
            HelperRequest::PresenceConfigure(config) => {
                config.validate()?;
                let dir = data_dir.to_owned();
                let stored = config.clone();
                tokio::task::spawn_blocking(move || write_presence(&dir, &stored))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| format!("{e:#}"))?;
                presence.set(Some(config.clone()));
                Ok(wh::ok_response("presence configured"))
            }
            HelperRequest::PresenceClear => {
                let dir = data_dir.to_owned();
                tokio::task::spawn_blocking(move || remove_presence(&dir))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| format!("{e:#}"))?;
                presence.set(None);
                Ok(wh::ok_response("presence cleared"))
            }
            HelperRequest::ServiceAction { name, action } => {
                let r = crate::windows_services::service_action(name, action).await?;
                let mut value = wh::ok_response(&format!("{}: {}", r.command, r.sub_state));
                value["result"] = serde_json::to_value(&r).map_err(|e| e.to_string())?;
                Ok(value)
            }
            HelperRequest::ServiceStartMode { name, mode } => {
                let r = crate::windows_services::service_start_mode(name, mode).await?;
                let mut value = wh::ok_response(&format!("{}: {}", r.command, r.unit_file_state));
                value["result"] = serde_json::to_value(&r).map_err(|e| e.to_string())?;
                Ok(value)
            }
            HelperRequest::ScheduledTask { path, action } => {
                let args = wh::schtasks_args(path, action)?;
                let out = run_tool(&system_tool("schtasks.exe")?, &args, 60).await?;
                Ok(wh::ok_response(&out))
            }
            HelperRequest::Power {
                action,
                delay_seconds,
            } => {
                let args = wh::shutdown_args(action, *delay_seconds);
                if crate::power_ops::dry_run() {
                    return Ok(wh::ok_response(&format!(
                        "dry run: shutdown.exe {}",
                        args.join(" ")
                    )));
                }
                let out = run_tool(&system_tool("shutdown.exe")?, &args, 30).await?;
                Ok(wh::ok_response(&out))
            }
        }
    }
    .await;
    result.unwrap_or_else(|error| wh::error_response(&error))
}

/// Runs a System32 tool with an argument vector; its output, or why it
/// failed.
async fn run_tool(program: &Path, args: &[String], secs: u64) -> Result<String, String> {
    let name = program
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let child = tokio::process::Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("{name} could not start: {e}"))?;
    let out = tokio::time::timeout(Duration::from_secs(secs), child.wait_with_output())
        .await
        .map_err(|_| format!("{name} did not finish in {secs} s"))?
        .map_err(|e| e.to_string())?;
    let text = |bytes: &[u8]| {
        String::from_utf8_lossy(bytes)
            .trim()
            .chars()
            .take(2000)
            .collect::<String>()
    };
    if !out.status.success() {
        let stderr = text(&out.stderr);
        return Err(format!(
            "{name} failed (exit {}): {}",
            out.status.code().unwrap_or(-1),
            if stderr.is_empty() {
                text(&out.stdout)
            } else {
                stderr
            }
        ));
    }
    Ok(text(&out.stdout))
}

// ---- install / update / uninstall / status ------------------------------------------

fn is_os_error(error: &windows_service::Error, code: i32) -> bool {
    matches!(error, windows_service::Error::Winapi(io) if io.raw_os_error() == Some(code))
}

/// Runs a System32 tool (takeown, icacls) and fails on a non-zero exit.
fn run_admin_tool(name: &str, args: &[OsString]) -> Result<()> {
    let program = system_tool(name).map_err(|e| anyhow!(e))?;
    let out = std::process::Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .with_context(|| format!("{name} could not start"))?;
    if !out.status.success() {
        bail!(
            "{name} failed (exit {}): {}{}",
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stdout).trim(),
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

/// Administrators take the folder over and only SYSTEM, Administrators
/// (full) and Users (read) keep access. Not recursive: children are dealt
/// with by the caller.
fn lock_folder(folder: &Path) -> Result<()> {
    run_admin_tool(
        "takeown.exe",
        &["/F".into(), folder.as_os_str().to_owned(), "/A".into()],
    )?;
    run_admin_tool("icacls.exe", &wh::locked_folder_icacls_args(folder))
}

fn is_link(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink())
}

/// Makes `folder` a real, locked folder; `fresh` also empties it (nothing
/// in it was written while it was locked).
fn prepare_locked_folder(folder: &Path, fresh: bool) -> Result<()> {
    if is_link(folder) {
        // A link or junction someone planted: removed, never followed.
        std::fs::remove_dir(folder)
            .or_else(|_| std::fs::remove_file(folder))
            .with_context(|| format!("cannot remove the link {}", folder.display()))?;
    }
    std::fs::create_dir_all(folder)
        .with_context(|| format!("cannot create {}", folder.display()))?;
    lock_folder(folder)?;
    if fresh {
        for entry in std::fs::read_dir(folder)? {
            let entry = entry?;
            let path = entry.path();
            let kind = entry.file_type()?;
            let removed = if kind.is_dir() && !kind.is_symlink() {
                std::fs::remove_dir_all(&path)
            } else {
                std::fs::remove_file(&path).or_else(|_| std::fs::remove_dir(&path))
            };
            removed.with_context(|| {
                format!(
                    "cannot clear {}: remove {} and install again",
                    folder.display(),
                    path.display()
                )
            })?;
        }
    }
    Ok(())
}

/// helper.json through a new file renamed over the old one.
fn write_config(data_dir: &Path, config: &HelperConfig) -> Result<()> {
    use std::io::Write;
    let tmp = data_dir.join(format!("{}.tmp", wh::CONFIG_FILE));
    let _ = std::fs::remove_file(&tmp);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .context("cannot write helper.json")?;
    file.write_all(config.to_text().as_bytes())?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&tmp, data_dir.join(wh::CONFIG_FILE)).context("cannot write helper.json")
}

fn same_file(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a
            .as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(&b.as_os_str().to_string_lossy()),
        _ => false,
    }
}

/// Copies this exe to the install path (a new file renamed over the old one,
/// retried while the stopped service's process lets go of it).
fn copy_exe(target: &Path) -> Result<()> {
    let current = std::env::current_exe()?;
    if same_file(&current, target) {
        return Ok(());
    }
    let tmp = target.with_extension("exe.new");
    let _ = std::fs::remove_file(&tmp);
    std::fs::copy(&current, &tmp).context("cannot copy the agent exe")?;
    let started = Instant::now();
    loop {
        match std::fs::rename(&tmp, target) {
            Ok(()) => return Ok(()),
            Err(_) if started.elapsed() < Duration::from_secs(15) => {
                std::thread::sleep(Duration::from_millis(500))
            }
            Err(error) => {
                let _ = std::fs::remove_file(&tmp);
                return Err(error).context("cannot replace the helper exe");
            }
        }
    }
}

fn wait_for(service: &Service, state: ServiceState, within: Duration) -> Result<()> {
    let started = Instant::now();
    loop {
        if service.query_status()?.current_state == state {
            return Ok(());
        }
        if started.elapsed() > within {
            bail!("the helper service did not reach {state:?} in time");
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

fn stop_and_wait(service: &Service) -> Result<()> {
    if service.query_status()?.current_state == ServiceState::Stopped {
        return Ok(());
    }
    if let Err(error) = service.stop() {
        if !is_os_error(&error, ERROR_SERVICE_NOT_ACTIVE) {
            return Err(error).context("cannot stop the helper service");
        }
    }
    wait_for(service, ServiceState::Stopped, Duration::from_secs(30))
}

fn service_access() -> ServiceAccess {
    ServiceAccess::QUERY_STATUS
        | ServiceAccess::START
        | ServiceAccess::STOP
        | ServiceAccess::CHANGE_CONFIG
        | ServiceAccess::DELETE
}

fn needs_admin(what: &str) -> anyhow::Error {
    anyhow!("needs_admin: `{what}` must run elevated (as administrator)")
}

/// `helper install [--owner-sid <SID>]` (elevated): copies the exe, writes
/// the config, creates or updates the service and starts it. Idempotent;
/// without `owner_sid` (`helper update`) the owners stay as they are.
pub fn install(owner_sid: Option<&str>) -> Result<Value> {
    if let Some(sid) = owner_sid {
        if !wh::is_valid_owner_sid(&sid.trim().to_ascii_uppercase()) {
            bail!("--owner-sid must be a user account's SID (S-1-5-21-… or S-1-12-1-…)");
        }
    }
    let manager = ServiceManager::local_computer(
        None::<&str>,
        ServiceManagerAccess::CONNECT | ServiceManagerAccess::CREATE_SERVICE,
    )
    .map_err(|_| needs_admin("helper install"))?;
    let existing = match manager.open_service(wh::SERVICE_NAME, service_access()) {
        Ok(service) => Some(service),
        Err(error) if is_os_error(&error, ERROR_SERVICE_DOES_NOT_EXIST) => None,
        Err(_) => return Err(needs_admin("helper install")),
    };

    let data_dir = wh::data_dir(&program_data()?);
    let data_existed = std::fs::symlink_metadata(&data_dir).is_ok() && !is_link(&data_dir);
    // Trusted only when our earlier install locked it: the service exists
    // and so did the folder.
    let trusted = existing.is_some() && data_existed;
    prepare_locked_folder(&data_dir, !trusted)?;
    let mut config = if trusted {
        load_config(&data_dir)
    } else {
        HelperConfig::default()
    };
    if let Some(sid) = owner_sid {
        config.add_owner(sid);
    }
    if config.owners.is_empty() {
        bail!("no owner: run `helper install --owner-sid <SID of the machine owner>`");
    }
    write_config(&data_dir, &config)?;

    let exe = wh::install_exe(&program_files()?);
    let install_dir = exe
        .parent()
        .ok_or_else(|| anyhow!("bad install path"))?
        .to_owned();
    if let Some(service) = &existing {
        stop_and_wait(service)?;
    }
    prepare_locked_folder(&install_dir, false)?;
    copy_exe(&exe)?;

    let info = ServiceInfo {
        name: wh::SERVICE_NAME.into(),
        display_name: wh::DISPLAY_NAME.into(),
        service_type: ServiceType::OWN_PROCESS,
        start_type: ServiceStartType::AutoStart,
        error_control: ServiceErrorControl::Normal,
        executable_path: exe.clone(),
        launch_arguments: vec!["helper-service".into()],
        dependencies: vec![],
        account_name: None, // LocalSystem
        account_password: None,
    };
    let service = match existing {
        Some(service) => {
            service
                .change_config(&info)
                .context("cannot update the helper service")?;
            service
        }
        None => manager
            .create_service(&info, service_access())
            .context("cannot create the helper service")?,
    };
    let _ = service.set_description(wh::DESCRIPTION);
    if let Err(error) = service.start::<&OsStr>(&[]) {
        if !is_os_error(&error, ERROR_SERVICE_ALREADY_RUNNING) {
            return Err(error).context("cannot start the helper service");
        }
    }
    wait_for(&service, ServiceState::Running, Duration::from_secs(20))?;
    Ok(json!({
        "installed": true,
        "running": true,
        "path": exe.to_string_lossy(),
        "owners": config.owners,
    }))
}

/// `helper update` (the installer, on upgrade): re-installs for the existing
/// owners when the helper is installed; nothing otherwise.
pub fn update() -> Result<Value> {
    if !service_exists() {
        return Ok(json!({ "installed": false, "updated": false }));
    }
    let mut value = install(None)?;
    value["updated"] = json!(true);
    Ok(value)
}

fn service_exists() -> bool {
    ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)
        .and_then(|m| m.open_service(wh::SERVICE_NAME, ServiceAccess::QUERY_STATUS))
        .is_ok()
}

fn remove_folder(folder: &Path) -> Result<()> {
    if std::fs::symlink_metadata(folder).is_err() {
        return Ok(());
    }
    if is_link(folder) {
        return std::fs::remove_dir(folder).context("cannot remove a link");
    }
    let started = Instant::now();
    loop {
        match std::fs::remove_dir_all(folder) {
            Ok(()) => return Ok(()),
            // The service's process may still hold its exe for a moment.
            Err(_) if started.elapsed() < Duration::from_secs(15) => {
                std::thread::sleep(Duration::from_millis(500))
            }
            Err(error) => {
                return Err(error).with_context(|| format!("cannot remove {}", folder.display()))
            }
        }
    }
}

/// `helper uninstall` (elevated): stops and deletes the service, removes
/// its folder and its config. Nothing to do is a success.
pub fn uninstall() -> Result<Value> {
    let manager = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)
        .context("cannot connect to the Service Control Manager")?;
    let was_installed = match manager.open_service(
        wh::SERVICE_NAME,
        ServiceAccess::QUERY_STATUS | ServiceAccess::STOP | ServiceAccess::DELETE,
    ) {
        Ok(service) => {
            stop_and_wait(&service)?;
            service
                .delete()
                .context("cannot delete the helper service")?;
            true
        }
        Err(error) if is_os_error(&error, ERROR_SERVICE_DOES_NOT_EXIST) => false,
        Err(_) => return Err(needs_admin("helper uninstall")),
    };
    let exe = wh::install_exe(&program_files()?);
    if let Some(dir) = exe.parent() {
        remove_folder(dir)?;
    }
    remove_folder(&wh::data_dir(&program_data()?))?;
    Ok(json!({ "installed": false, "wasInstalled": was_installed }))
}

/// `helper status` (no admin needed).
pub async fn status() -> Value {
    let (installed, running) =
        match ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)
            .and_then(|m| m.open_service(wh::SERVICE_NAME, ServiceAccess::QUERY_STATUS))
        {
            Ok(service) => (
                true,
                service
                    .query_status()
                    .is_ok_and(|s| s.current_state == ServiceState::Running),
            ),
            Err(_) => (false, false),
        };
    let ping = if running {
        wh::helper_call(&HelperRequest::Ping).await.ok()
    } else {
        None
    };
    let version = ping
        .as_ref()
        .and_then(|v| v.get("version").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_default();
    let owners = program_data()
        .map(|dir| load_config(&wh::data_dir(&dir)).owners)
        .unwrap_or_default();
    let mut value = wh::status_value(installed, running, &version, &owners);
    // Pre-sign-in presence, as the running service reports it.
    if let (Some(ping), Some(object)) = (ping.as_ref(), value.as_object_mut()) {
        for key in ["presence", "presenceLastSentAt", "presenceLastError"] {
            if let Some(field) = ping.get(key) {
                object.insert(key.into(), field.clone());
            }
        }
    }
    value
}
