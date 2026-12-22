//! The sandbox operations behind the socket API. Podman is reached through
//! `Runner`, so the lifecycle logic is tested without containers and the real
//! runner is exercised by the CI end-to-end test.

use std::fs;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::time::Duration;

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::podman;
use crate::spec::{self, Limits, Network, State};
use crate::storage;
use crate::store::{now, Record, Store};

/// Output kept per stream of a sandbox command; the rest is dropped.
pub const OUTPUT_CAP: usize = 1024 * 1024;
pub const EXEC_DEFAULT_SECS: u64 = 60;
pub const EXEC_MAX_SECS: u64 = 3600;
pub const COMMAND_MAX: usize = 32_000;
const PODMAN_TIMEOUT: Duration = Duration::from_secs(600);

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RunOutput {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
    pub timed_out: bool,
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Runs `podman <args>`.
pub trait Runner: Send + Sync {
    fn run(&self, args: Vec<String>, timeout: Duration) -> BoxFuture<'_, Result<RunOutput>>;
}

/// The real runner: the podman binary, never a shell, killed on timeout.
pub struct Podman {
    pub binary: String,
    /// The only environment podman gets (see `Podman::new`).
    pub env: Vec<(String, String)>,
}

impl Podman {
    /// Podman with a clean environment for the account this runs as: its own
    /// home and runtime folder, a fixed PATH. Nothing inherited (another
    /// user's HOME, XDG_CONFIG_HOME or XDG_RUNTIME_DIR) can point podman at
    /// someone else's configuration or storage.
    pub fn new(binary: String) -> Self {
        let mut env = vec![(
            "PATH".to_string(),
            "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".to_string(),
        )];
        #[cfg(unix)]
        {
            let uid = unsafe { libc::geteuid() };
            if let Some((name, home)) = account(uid) {
                env.push(("HOME".into(), home));
                env.push(("USER".into(), name.clone()));
                env.push(("LOGNAME".into(), name));
            }
            let runtime = format!("/run/user/{uid}");
            if Path::new(&runtime).is_dir() {
                env.push(("XDG_RUNTIME_DIR".into(), runtime));
            }
        }
        env.push(("LANG".into(), "C.UTF-8".into()));
        Podman { binary, env }
    }
}

/// The account's name and home from the user database.
#[cfg(unix)]
fn account(uid: u32) -> Option<(String, String)> {
    let mut pwd: libc::passwd = unsafe { std::mem::zeroed() };
    let mut buf = vec![0 as libc::c_char; 16 * 1024];
    let mut result: *mut libc::passwd = std::ptr::null_mut();
    let rc = unsafe { libc::getpwuid_r(uid, &mut pwd, buf.as_mut_ptr(), buf.len(), &mut result) };
    if rc != 0 || result.is_null() {
        return None;
    }
    let text = |p: *const libc::c_char| {
        unsafe { std::ffi::CStr::from_ptr(p) }
            .to_string_lossy()
            .into_owned()
    };
    Some((text(pwd.pw_name), text(pwd.pw_dir)))
}

impl Runner for Podman {
    fn run(&self, args: Vec<String>, timeout: Duration) -> BoxFuture<'_, Result<RunOutput>> {
        Box::pin(async move {
            let mut child = tokio::process::Command::new(&self.binary)
                .args(&args)
                .env_clear()
                .envs(self.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .map_err(|e| anyhow!("runtime_unavailable: cannot start podman: {e}"))?;
            let stdout = child.stdout.take().expect("piped");
            let stderr = child.stderr.take().expect("piped");
            let reading = async {
                let (o, e) = tokio::join!(read_capped(stdout), read_capped(stderr));
                let status = child.wait().await;
                (o, e, status)
            };
            match tokio::time::timeout(timeout, reading).await {
                Ok(((stdout, t1), (stderr, t2), status)) => Ok(RunOutput {
                    code: status.ok().and_then(|s| s.code()),
                    stdout,
                    stderr,
                    truncated: t1 || t2,
                    timed_out: false,
                }),
                Err(_) => Ok(RunOutput {
                    timed_out: true,
                    ..RunOutput::default()
                }),
            }
        })
    }
}

async fn read_capped(mut stream: impl AsyncRead + Unpin) -> (String, bool) {
    let mut kept = Vec::new();
    let mut buf = [0u8; 16 * 1024];
    let mut truncated = false;
    loop {
        match stream.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let room = OUTPUT_CAP.saturating_sub(kept.len());
                if n > room {
                    truncated = true;
                }
                kept.extend_from_slice(&buf[..n.min(room)]);
            }
        }
    }
    (String::from_utf8_lossy(&kept).into_owned(), truncated)
}

/// A request on the socket. Fields are validated here; nothing is passed to
/// Podman as given.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Request {
    Hello,
    StorageCandidates,
    List,
    Inspect {
        id: Uuid,
    },
    Create {
        name: String,
        image: String,
        storage_root: String,
        #[serde(default)]
        limits: Option<Limits>,
        #[serde(default)]
        network: Option<Network>,
    },
    Start {
        id: Uuid,
    },
    Stop {
        id: Uuid,
    },
    Exec {
        id: Uuid,
        command: String,
        #[serde(default)]
        timeout_secs: Option<u64>,
    },
    Reset {
        id: Uuid,
    },
    Delete {
        id: Uuid,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    #[serde(flatten)]
    pub record: Record,
    pub disk_used_bytes: u64,
}

pub struct Engine<R: Runner> {
    pub store: Store,
    pub runner: R,
    /// One lifecycle change at a time; commands inside running sandboxes do
    /// not take this lock.
    lock: Mutex<()>,
}

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

impl<R: Runner> Engine<R> {
    pub fn new(store: Store, runner: R) -> Self {
        Engine {
            store,
            runner,
            lock: Mutex::new(()),
        }
    }

    pub async fn handle(&self, request: Request) -> Result<Value> {
        match request {
            Request::Hello => Ok(
                json!({ "service": "wecommander-sandboxd", "version": VERSION, "images": spec::IMAGES.iter().map(|(k, _)| *k).collect::<Vec<_>>() }),
            ),
            Request::StorageCandidates => Ok(json!({ "candidates": storage::candidates() })),
            Request::List => {
                let list: Vec<_> = self.store.list()?.into_iter().map(summary).collect();
                Ok(json!({ "sandboxes": list }))
            }
            Request::Inspect { id } => Ok(serde_json::to_value(summary(self.store.get(id)?))?),
            Request::Create {
                name,
                image,
                storage_root,
                limits,
                network,
            } => {
                let _guard = self.lock.lock().await;
                self.create(
                    name,
                    image,
                    storage_root,
                    limits.unwrap_or_default(),
                    network.unwrap_or(Network::None),
                )
                .await
            }
            Request::Start { id } => {
                let _guard = self.lock.lock().await;
                let mut r = self.store.get(id)?;
                expect(&r, &[State::Ready, State::Stopped, State::Running])?;
                if r.state != State::Running {
                    self.podman(podman::start_args(&spec::container_name(id)))
                        .await?;
                    self.set(&mut r, State::Running, None)?;
                }
                Ok(serde_json::to_value(summary(r))?)
            }
            Request::Stop { id } => {
                let _guard = self.lock.lock().await;
                let mut r = self.store.get(id)?;
                expect(&r, &[State::Running, State::Ready, State::Stopped])?;
                if r.state == State::Running {
                    self.podman(podman::stop_args(&spec::container_name(id)))
                        .await?;
                }
                self.set(&mut r, State::Stopped, None)?;
                Ok(serde_json::to_value(summary(r))?)
            }
            Request::Exec {
                id,
                command,
                timeout_secs,
            } => self.exec(id, command, timeout_secs).await,
            Request::Reset { id } => {
                let _guard = self.lock.lock().await;
                self.reset(id).await
            }
            Request::Delete { id } => {
                let _guard = self.lock.lock().await;
                self.delete(id).await
            }
        }
    }

    async fn podman(&self, args: Vec<String>) -> Result<RunOutput> {
        let out = self.runner.run(args, PODMAN_TIMEOUT).await?;
        if out.timed_out {
            return Err(anyhow!("runtime_timeout: podman did not answer in time"));
        }
        if out.code != Some(0) {
            let detail = out
                .stderr
                .lines()
                .last()
                .unwrap_or("")
                .trim()
                .chars()
                .take(300)
                .collect::<String>();
            return Err(anyhow!("runtime_failed: {detail}"));
        }
        Ok(out)
    }

    fn set(&self, r: &mut Record, state: State, detail: Option<String>) -> Result<()> {
        r.state = state;
        r.state_detail = detail;
        r.updated_at = now();
        self.store.save(r)
    }

    async fn create(
        &self,
        name: String,
        image: String,
        root: String,
        limits: Limits,
        network: Network,
    ) -> Result<Value> {
        let name = spec::validate_name(&name).map_err(|e| anyhow!("invalid_request: {e}"))?;
        let reference =
            spec::image_reference(&image).ok_or_else(|| anyhow!("image_not_allowed: {image}"))?;
        limits
            .validate()
            .map_err(|e| anyhow!("invalid_request: {e}"))?;
        let root = storage::validate_root(&root)?;
        storage::sandbox_base(&root)?;
        if let Some((_, free)) = storage::space(&root) {
            if free < limits.disk_gb as u64 * 1024 * 1024 * 1024 {
                return Err(anyhow!(
                    "storage_full: not enough free space for {} GB",
                    limits.disk_gb
                ));
            }
        }
        let id = Uuid::new_v4();
        let mut r = Record {
            id,
            name,
            image,
            baseline_image_id: String::new(),
            storage_root: root,
            limits,
            network,
            state: State::Creating,
            state_detail: None,
            created_at: now(),
            updated_at: now(),
        };
        self.store.save(&r)?;
        match self.build(&mut r, reference).await {
            Ok(()) => {
                self.set(&mut r, State::Ready, None)?;
                Ok(serde_json::to_value(summary(r))?)
            }
            Err(e) => {
                self.set(&mut r, State::Error, Some(e.to_string()))?;
                Err(e)
            }
        }
    }

    /// Pulls the image (first create) and makes the container with an empty workspace.
    async fn build(&self, r: &mut Record, reference: &str) -> Result<()> {
        make_private_dir(&r.dir())?;
        make_private_dir(&r.workspace())?;
        if r.baseline_image_id.is_empty() {
            self.podman(podman::pull_args(reference)).await?;
            let id = self
                .podman(podman::image_id_args(reference))
                .await?
                .stdout
                .trim()
                .to_string();
            if id.is_empty() {
                return Err(anyhow!("runtime_failed: the image has no id"));
            }
            r.baseline_image_id = id;
            self.store.save(r)?;
        }
        let args = podman::create_args(
            &spec::container_name(r.id),
            &r.id.to_string(),
            &r.baseline_image_id,
            &r.workspace(),
            &r.limits,
            r.network,
        );
        self.podman(args).await?;
        Ok(())
    }

    async fn exec(&self, id: Uuid, command: String, timeout_secs: Option<u64>) -> Result<Value> {
        let r = self.store.get(id)?;
        if r.state != State::Running {
            return Err(anyhow!("sandbox_not_running: start the sandbox first"));
        }
        if command.trim().is_empty() || command.len() > COMMAND_MAX {
            return Err(anyhow!(
                "invalid_request: the command must be 1 to {COMMAND_MAX} bytes"
            ));
        }
        let used = storage::usage(&r.workspace());
        if used > r.limits.disk_gb as u64 * 1024 * 1024 * 1024 {
            return Err(anyhow!(
                "sandbox_disk_full: the sandbox uses more than {} GB; free space or reset it",
                r.limits.disk_gb
            ));
        }
        let secs = timeout_secs
            .unwrap_or(EXEC_DEFAULT_SECS)
            .clamp(1, EXEC_MAX_SECS);
        let out = self
            .runner
            .run(
                podman::exec_args(&spec::container_name(id), &command, secs),
                Duration::from_secs(secs + 15),
            )
            .await?;
        // timeout -s KILL inside the container exits with 137.
        let timed_out = out.timed_out || out.code == Some(137);
        Ok(json!({
            "exitCode": out.code,
            "stdout": out.stdout,
            "stderr": out.stderr,
            "truncated": out.truncated,
            "timedOut": timed_out,
        }))
    }

    async fn reset(&self, id: Uuid) -> Result<Value> {
        let mut r = self.store.get(id)?;
        expect(
            &r,
            &[State::Ready, State::Running, State::Stopped, State::Error],
        )?;
        if r.baseline_image_id.is_empty() {
            return Err(anyhow!(
                "sandbox_incomplete: this sandbox was never built; delete it instead"
            ));
        }
        self.set(&mut r, State::Resetting, None)?;
        let result: Result<()> = async {
            self.podman(podman::remove_args(&spec::container_name(id)))
                .await
                .ok();
            remove_tree(&self.runner, &r.workspace()).await?;
            let reference = spec::image_reference(&r.image).unwrap_or("");
            self.build(&mut r, reference).await
        }
        .await;
        match result {
            Ok(()) => {
                self.set(&mut r, State::Ready, None)?;
                Ok(serde_json::to_value(summary(r))?)
            }
            Err(e) => {
                self.set(&mut r, State::Error, Some(e.to_string()))?;
                Err(e)
            }
        }
    }

    async fn delete(&self, id: Uuid) -> Result<Value> {
        let mut r = self.store.get(id)?;
        self.set(&mut r, State::Deleting, None)?;
        self.podman(podman::remove_args(&spec::container_name(id)))
            .await
            .ok();
        remove_tree(&self.runner, &r.dir()).await?;
        self.store.remove(id)?;
        Ok(json!({ "id": id, "deleted": true }))
    }
}

fn summary(record: Record) -> Summary {
    let disk_used_bytes = storage::usage(&record.workspace());
    Summary {
        record,
        disk_used_bytes,
    }
}

fn expect(r: &Record, allowed: &[State]) -> Result<()> {
    if allowed.contains(&r.state) {
        Ok(())
    } else {
        Err(anyhow!("sandbox_busy: the sandbox is {:?}", r.state))
    }
}

fn make_private_dir(path: &Path) -> Result<()> {
    match fs::create_dir(path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => {
            return Err(anyhow!(
                "storage_failed: cannot create {}: {e}",
                path.display()
            ))
        }
    }
    let meta = fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(anyhow!(
            "storage_failed: {} is not a plain folder",
            path.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Removes a sandbox folder. `remove_dir_all` never follows symlinks; files a
/// container wrote under another mapped uid are removed inside the user
/// namespace with `podman unshare`.
async fn remove_tree<R: Runner>(runner: &R, path: &Path) -> Result<()> {
    if fs::symlink_metadata(path).is_err() {
        return Ok(());
    }
    if fs::remove_dir_all(path).is_ok() {
        return Ok(());
    }
    let out = runner
        .run(
            vec![
                "unshare".into(),
                "rm".into(),
                "-rf".into(),
                "--one-file-system".into(),
                "--".into(),
                path.display().to_string(),
            ],
            PODMAN_TIMEOUT,
        )
        .await?;
    if out.code == Some(0) && fs::symlink_metadata(path).is_err() {
        Ok(())
    } else {
        Err(anyhow!("storage_failed: cannot remove {}", path.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    /// Records every podman call and answers like a working podman.
    #[derive(Default)]
    struct Fake {
        calls: StdMutex<Vec<Vec<String>>>,
        fail_on: Option<&'static str>,
    }

    impl Runner for Fake {
        fn run(&self, args: Vec<String>, _: Duration) -> BoxFuture<'_, Result<RunOutput>> {
            self.calls.lock().unwrap().push(args.clone());
            let fail = self.fail_on.is_some_and(|f| args[0] == f);
            Box::pin(async move {
                if fail {
                    return Ok(RunOutput {
                        code: Some(125),
                        stderr: "Error: boom".into(),
                        ..RunOutput::default()
                    });
                }
                let stdout = if args[0] == "image" {
                    "sha256:feed\n".to_string()
                } else {
                    "ok".to_string()
                };
                Ok(RunOutput {
                    code: Some(0),
                    stdout,
                    ..RunOutput::default()
                })
            })
        }
    }

    fn engine(fake: Fake) -> (tempfile::TempDir, String, Engine<Fake>) {
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        fs::create_dir(root.join("WECOMMANDER-Sandboxes")).unwrap();
        let store = Store::open(&root.join("state")).unwrap();
        (
            tmp,
            root.to_str().unwrap().to_string(),
            Engine::new(store, fake),
        )
    }

    fn create(root: &str) -> Request {
        Request::Create {
            name: "Yerel Test Ortamım".into(),
            image: "node-lts".into(),
            storage_root: root.into(),
            limits: Some(Limits {
                disk_gb: 1,
                ..Limits::default()
            }),
            network: None,
        }
    }

    #[tokio::test]
    async fn create_start_exec_reset_delete() {
        let (_tmp, root, e) = engine(Fake::default());
        let created = e.handle(create(&root)).await.unwrap();
        assert_eq!(created["state"], "ready");
        assert_eq!(created["baselineImageId"], "sha256:feed");
        let id: Uuid = serde_json::from_value(created["id"].clone()).unwrap();
        let r = e.store.get(id).unwrap();
        assert!(r.workspace().is_dir());

        assert!(e
            .handle(Request::Exec {
                id,
                command: "ls".into(),
                timeout_secs: None
            })
            .await
            .unwrap_err()
            .to_string()
            .starts_with("sandbox_not_running"));
        assert_eq!(
            e.handle(Request::Start { id }).await.unwrap()["state"],
            "running"
        );
        let out = e
            .handle(Request::Exec {
                id,
                command: "npm test".into(),
                timeout_secs: Some(99_999),
            })
            .await
            .unwrap();
        assert_eq!(out["exitCode"], 0);
        let last = e.runner.calls.lock().unwrap().last().unwrap().clone();
        assert!(
            last.windows(2).any(|w| w[0] == "KILL" && w[1] == "3600"),
            "timeout is clamped"
        );

        fs::write(r.workspace().join("leftover"), b"x").unwrap();
        assert_eq!(
            e.handle(Request::Reset { id }).await.unwrap()["state"],
            "ready"
        );
        assert!(r.workspace().is_dir() && !r.workspace().join("leftover").exists());
        let pulls = e
            .runner
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c[0] == "pull")
            .count();
        assert_eq!(pulls, 1, "a reset reuses the baseline image");

        e.handle(Request::Delete { id }).await.unwrap();
        assert!(!r.dir().exists());
        assert!(e.store.get(id).is_err());
    }

    #[tokio::test]
    async fn bad_requests_never_reach_podman() {
        let (_tmp, root, e) = engine(Fake::default());
        let bad_image = Request::Create {
            name: "x".into(),
            image: "alpine".into(),
            storage_root: root.clone(),
            limits: None,
            network: None,
        };
        assert!(e
            .handle(bad_image)
            .await
            .unwrap_err()
            .to_string()
            .starts_with("image_not_allowed"));
        let bad_root = Request::Create {
            name: "x".into(),
            image: "node-lts".into(),
            storage_root: "/etc".into(),
            limits: None,
            network: None,
        };
        assert!(e.handle(bad_root).await.is_err());
        let huge = Request::Create {
            name: "x".into(),
            image: "node-lts".into(),
            storage_root: root,
            limits: Some(Limits {
                memory_mb: 10_000_000,
                ..Limits::default()
            }),
            network: None,
        };
        assert!(e.handle(huge).await.is_err());
        assert!(e.runner.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_failed_create_is_kept_as_an_error() {
        let (_tmp, root, e) = engine(Fake {
            fail_on: Some("create"),
            ..Fake::default()
        });
        assert!(e
            .handle(create(&root))
            .await
            .unwrap_err()
            .to_string()
            .starts_with("runtime_failed"));
        let list = e.store.list().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].state, State::Error);
    }

    #[test]
    fn unknown_fields_and_ops_are_refused() {
        assert!(serde_json::from_str::<Request>(r#"{"op":"exec","id":"6b1f7a3e-1111-4222-8333-944455556666","command":"ls","privileged":true}"#).is_err());
        assert!(
            serde_json::from_str::<Request>(r#"{"op":"run","args":["--privileged"]}"#).is_err()
        );
        assert!(serde_json::from_str::<Request>(
            r#"{"op":"create","name":"a","image":"node-lts","storageRoot":"/srv","network":"host"}"#
        )
        .is_err());
        assert!(serde_json::from_str::<Request>(r#"{"op":"create","name":"a","image":"node-lts","storageRoot":"/srv","limits":{"cpus":1,"memoryMb":512,"diskGb":5,"pids":64}}"#).is_ok());
    }
}
