//! Sandboxes (test environments): the agent's side of wecommander-sandboxd.
//! The service runs as its own account (scripts/install-linux-sandbox.sh)
//! and only answers this agent's account; the agent forwards each sandbox
//! action as one JSON line on its socket. Nothing here runs a command on the
//! machine itself. Design: docs/WECOMMANDER_SANDBOX_P0.md.

use anyhow::{anyhow, Result};
use serde_json::{json, Value};

use crate::protocol::{AgentAction, SandboxLimits};

pub const DEFAULT_SOCKET: &str = "/run/wecommander-sandbox/sandboxd.sock";

/// The socket path; WECOMMANDER_SANDBOX_SOCKET overrides it (tests).
pub fn socket_path() -> String {
    std::env::var("WECOMMANDER_SANDBOX_SOCKET").unwrap_or_else(|_| DEFAULT_SOCKET.to_string())
}

/// The request sandboxd gets for an action, or None for a non-sandbox action.
pub fn request(action: &AgentAction) -> Option<Value> {
    let limits = |l: &Option<SandboxLimits>| {
        l.as_ref().map(|l| {
            json!({ "cpus": l.cpus, "memoryMb": l.memory_mb, "diskGb": l.disk_gb, "pids": l.pids })
        })
    };
    Some(match action {
        AgentAction::SandboxStorageCandidates => json!({ "op": "storageCandidates" }),
        AgentAction::SandboxList => json!({ "op": "list" }),
        AgentAction::SandboxInspect { sandbox_id } => json!({ "op": "inspect", "id": sandbox_id }),
        AgentAction::SandboxCreate {
            name,
            image,
            storage_root,
            limits: l,
            network,
        } => {
            let mut v = json!({ "op": "create", "name": name, "image": image, "storageRoot": storage_root });
            if let Some(l) = limits(l) {
                v["limits"] = l;
            }
            if let Some(n) = network {
                v["network"] = json!(n);
            }
            v
        }
        AgentAction::SandboxStart { sandbox_id } => json!({ "op": "start", "id": sandbox_id }),
        AgentAction::SandboxStop { sandbox_id } => json!({ "op": "stop", "id": sandbox_id }),
        AgentAction::SandboxExec {
            sandbox_id,
            command,
            timeout_secs,
        } => {
            let mut v = json!({ "op": "exec", "id": sandbox_id, "command": command });
            if let Some(t) = timeout_secs {
                v["timeoutSecs"] = json!(t);
            }
            v
        }
        AgentAction::SandboxReset { sandbox_id } => json!({ "op": "reset", "id": sandbox_id }),
        AgentAction::SandboxDelete { sandbox_id } => json!({ "op": "delete", "id": sandbox_id }),
        _ => return None,
    })
}

pub async fn execute(action: AgentAction) -> Result<Value> {
    let request = request(&action).ok_or_else(|| anyhow!("not a sandbox action"))?;
    if let Some(bridge) = vm::bridge() {
        if vm::disabled_marker().is_some_and(|m| m.exists()) {
            return Err(anyhow!(
                "sandbox_unavailable: sandboxes are turned off on this machine"
            ));
        }
        let answer = bridge.call(&request).await;
        if answer.is_ok() {
            vm::keep_alive();
        }
        return answer;
    }
    call(&socket_path(), &request).await
}

/// Whether sandboxes are turned on here (hello's `sandbox` capability). On
/// Linux sandboxd must answer; on Windows and macOS the WECOMMANDER Linux
/// machine (WSL2 distro or Lima VM) must exist. It is not started for this:
/// the first sandbox action starts it.
pub async fn available() -> bool {
    if std::env::var_os("WECOMMANDER_SANDBOX_SOCKET").is_none() {
        if let Some(installed) = vm::installed().await {
            return installed;
        }
    }
    tokio::time::timeout(
        std::time::Duration::from_secs(3),
        call(&socket_path(), &json!({ "op": "hello" })),
    )
    .await
    .map(|r| r.is_ok())
    .unwrap_or(false)
}

/// Creating an image or resetting can take minutes; exec is capped by
/// sandboxd at an hour.
const ANSWER_MAX: u64 = 8 * 1024 * 1024;
const ANSWER_WAIT: std::time::Duration = std::time::Duration::from_secs(3700);

/// sandboxd's answer line: its data, or its error as the action's error.
fn parse_answer(answer: &[u8]) -> Result<Value> {
    if answer.iter().all(|b| b.is_ascii_whitespace()) {
        return Err(anyhow!(
            "sandbox_unavailable: the sandbox service closed the connection (this account may not be allowed)"
        ));
    }
    let answer: Value = serde_json::from_slice(answer).map_err(|_| {
        anyhow!("sandbox_failed: the sandbox service answered something unreadable")
    })?;
    if answer["ok"] == json!(true) {
        Ok(answer["data"].clone())
    } else {
        let error = answer["error"]
            .as_str()
            .unwrap_or("sandbox_failed: unknown error");
        Err(anyhow!("{}", error.chars().take(500).collect::<String>()))
    }
}

#[cfg(unix)]
async fn call(path: &str, request: &Value) -> Result<Value> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    let stream = tokio::net::UnixStream::connect(path).await.map_err(|e| {
        anyhow!("sandbox_unavailable: sandboxes are not turned on on this machine ({e})")
    })?;
    let (read, mut write) = stream.into_split();
    let mut line = serde_json::to_vec(request)?;
    line.push(b'\n');
    write.write_all(&line).await?;
    let mut answer = Vec::new();
    let mut reader = BufReader::new(read).take(ANSWER_MAX);
    let reading = reader.read_until(b'\n', &mut answer);
    tokio::time::timeout(ANSWER_WAIT, reading)
        .await
        .map_err(|_| anyhow!("sandbox_timeout: the sandbox service did not answer"))??;
    parse_answer(&answer)
}

#[cfg(not(unix))]
async fn call(_: &str, _: &Value) -> Result<Value> {
    Err(anyhow!(
        "sandbox_unavailable: sandboxes are not turned on on this machine"
    ))
}

/// Windows and macOS: sandboxd runs in a small Linux machine made by the
/// owner's installer (scripts/install-windows-sandbox.ps1: the WSL2 distro
/// WECOMMANDER-Sandbox; scripts/install-macos-sandbox.sh: the Lima VM
/// wecommander-sandbox). Each action runs `wecommander-sandboxd bridge` in
/// there as its account wcagent, which passes one request to the service's
/// socket; the service checks that account as it checks the agent on Linux.
mod vm {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::process::Command;

    pub const WSL_DISTRO: &str = "WECOMMANDER-Sandbox";
    pub const LIMA_VM: &str = "wecommander-sandbox";
    pub const ACCOUNT: &str = "wcagent";
    pub const SANDBOXD: &str = "/usr/local/bin/wecommander-sandboxd";

    pub struct Bridge {
        program: String,
        args: Vec<String>,
    }

    /// The bridge command for this system, or None on Linux.
    pub fn bridge() -> Option<Bridge> {
        if std::env::var_os("WECOMMANDER_SANDBOX_SOCKET").is_some() {
            return None;
        }
        if cfg!(windows) {
            Some(Bridge {
                program: "wsl.exe".into(),
                args: wsl_args(&[SANDBOXD, "bridge"]),
            })
        } else if cfg!(target_os = "macos") {
            Some(Bridge {
                program: limactl()?,
                args: lima_args(&[SANDBOXD, "bridge"]),
            })
        } else {
            None
        }
    }

    pub fn wsl_args(command: &[&str]) -> Vec<String> {
        let mut args: Vec<String> = ["-d", WSL_DISTRO, "-u", ACCOUNT, "--exec"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        args.extend(command.iter().map(|s| s.to_string()));
        args
    }

    pub fn lima_args(command: &[&str]) -> Vec<String> {
        let mut args: Vec<String> = [
            "shell",
            "--workdir",
            "/",
            LIMA_VM,
            "sudo",
            "-n",
            "-u",
            ACCOUNT,
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        args.extend(command.iter().map(|s| s.to_string()));
        args
    }

    /// limactl from Homebrew (Apple Silicon, then Intel) or PATH.
    pub fn limactl() -> Option<String> {
        for p in ["/opt/homebrew/bin/limactl", "/usr/local/bin/limactl"] {
            if std::path::Path::new(p).is_file() {
                return Some(p.into());
            }
        }
        std::env::var_os("PATH").and_then(|path| {
            std::env::split_paths(&path)
                .map(|d| d.join("limactl"))
                .find(|p| p.is_file())
                .map(|p| p.to_string_lossy().into_owned())
        })
    }

    fn command(program: &str) -> Command {
        let mut c = Command::new(program);
        // wsl.exe prints UTF-16 unless told otherwise.
        c.env("WSL_UTF8", "1")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            c.creation_flags(CREATE_NO_WINDOW);
        }
        c
    }

    /// A short command's stdout (text), or None when it did not succeed.
    async fn output(program: &str, args: &[&str], secs: u64) -> Option<String> {
        let out = tokio::time::timeout(
            std::time::Duration::from_secs(secs),
            command(program).args(args).output(),
        )
        .await
        .ok()?
        .ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).replace('\0', ""))
    }

    /// Some(true/false) on Windows and macOS: whether the WECOMMANDER Linux
    /// machine exists. None elsewhere.
    pub async fn installed() -> Option<bool> {
        if (cfg!(windows) || cfg!(target_os = "macos"))
            && disabled_marker().is_some_and(|m| m.exists())
        {
            return Some(false);
        }
        if cfg!(windows) {
            let list = output("wsl.exe", &["--list", "--quiet"], 15)
                .await
                .unwrap_or_default();
            Some(lists(&list, WSL_DISTRO))
        } else if cfg!(target_os = "macos") {
            let Some(lima) = limactl() else {
                return Some(false);
            };
            let list = output(&lima, &["list", "--quiet"], 15)
                .await
                .unwrap_or_default();
            Some(lists(&list, LIMA_VM))
        } else {
            None
        }
    }

    /// Left by the installer's `disable`, removed by `enable`: the machine
    /// stays on disk but the agent treats sandboxes as off (and so does not
    /// start it). Windows: %LOCALAPPDATA%\WECOMMANDER\sandbox-disabled;
    /// macOS: ~/Library/Application Support/WECOMMANDER/sandbox-disabled.
    pub fn disabled_marker() -> Option<std::path::PathBuf> {
        if cfg!(windows) {
            std::env::var_os("LOCALAPPDATA").map(|d| {
                std::path::PathBuf::from(d)
                    .join("WECOMMANDER")
                    .join("sandbox-disabled")
            })
        } else {
            std::env::var_os("HOME").map(|h| {
                std::path::PathBuf::from(h)
                    .join("Library/Application Support/WECOMMANDER/sandbox-disabled")
            })
        }
    }

    /// Whether a one-name-per-line list holds `name` (WSL names ignore case).
    pub fn lists(list: &str, name: &str) -> bool {
        list.lines().any(|l| {
            l.trim()
                .trim_start_matches('\u{feff}')
                .eq_ignore_ascii_case(name)
        })
    }

    /// macOS: start the Lima VM when it is stopped (after a restart of the Mac).
    async fn ensure_running(lima: &str) -> Result<()> {
        let status = output(lima, &["list", "--format", "{{.Status}}", LIMA_VM], 30)
            .await
            .unwrap_or_default();
        match status.trim() {
            "Running" => Ok(()),
            "" => Err(anyhow!(
                "sandbox_unavailable: the WECOMMANDER sandbox machine is not set up on this Mac"
            )),
            _ => {
                let started = tokio::time::timeout(
                    std::time::Duration::from_secs(600),
                    command(lima)
                        .args(["start", "--tty=false", LIMA_VM])
                        .output(),
                )
                .await
                .map_err(|_| {
                    anyhow!("sandbox_timeout: the sandbox machine did not start in time")
                })??;
                if started.status.success() {
                    Ok(())
                } else {
                    Err(anyhow!(
                        "sandbox_unavailable: the sandbox machine did not start: {}",
                        first_line(&started.stderr)
                    ))
                }
            }
        }
    }

    fn first_line(bytes: &[u8]) -> String {
        String::from_utf8_lossy(bytes)
            .replace('\0', "")
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("no details")
            .chars()
            .take(300)
            .collect()
    }

    impl Bridge {
        pub async fn call(&self, request: &Value) -> Result<Value> {
            if cfg!(target_os = "macos") {
                ensure_running(&self.program).await?;
            }
            let mut child = command(&self.program)
                .args(&self.args)
                .stdin(std::process::Stdio::piped())
                .spawn()
                .map_err(|e| {
                    anyhow!(
                        "sandbox_unavailable: sandboxes are not turned on on this machine ({e})"
                    )
                })?;
            let mut line = serde_json::to_vec(request)?;
            line.push(b'\n');
            let mut stdin = child
                .stdin
                .take()
                .ok_or_else(|| anyhow!("sandbox_failed: no stdin"))?;
            stdin.write_all(&line).await?;
            drop(stdin);
            let mut stdout = child
                .stdout
                .take()
                .ok_or_else(|| anyhow!("sandbox_failed: no stdout"))?;
            let mut stderr = child
                .stderr
                .take()
                .ok_or_else(|| anyhow!("sandbox_failed: no stderr"))?;
            let work = async {
                let mut answer = Vec::new();
                let mut errors = Vec::new();
                let mut out_reader = (&mut stdout).take(ANSWER_MAX);
                let mut err_reader = (&mut stderr).take(64 * 1024);
                let (a, b) = tokio::join!(
                    out_reader.read_to_end(&mut answer),
                    err_reader.read_to_end(&mut errors)
                );
                a?;
                b.ok();
                let status = child.wait().await?;
                Ok::<_, anyhow::Error>((answer, errors, status))
            };
            let (answer, errors, status) = tokio::time::timeout(ANSWER_WAIT, work)
                .await
                .map_err(|_| anyhow!("sandbox_timeout: the sandbox service did not answer"))??;
            if answer.iter().all(|b| b.is_ascii_whitespace()) && !status.success() {
                let detail = first_line(&errors);
                return Err(if detail.starts_with("sandbox_") {
                    anyhow!("{detail}")
                } else {
                    anyhow!("sandbox_unavailable: the sandbox machine did not answer ({detail})")
                });
            }
            parse_answer(&answer)
        }
    }

    /// Windows: WSL stops a distro soon after its last wsl.exe ends, which
    /// would stop every running sandbox. One background `sleep` keeps it up
    /// while the agent runs; flock makes a second one (after an agent
    /// restart) end at once instead of piling up.
    pub fn keep_alive() {
        if !cfg!(windows) {
            return;
        }
        static KEEPER: std::sync::Mutex<Option<tokio::process::Child>> =
            std::sync::Mutex::new(None);
        let Ok(mut keeper) = KEEPER.lock() else {
            return;
        };
        if let Some(child) = keeper.as_mut() {
            if matches!(child.try_wait(), Ok(None)) {
                return;
            }
        }
        let args = wsl_args(&[
            "flock",
            "-n",
            "/tmp/wecommander-keepalive.lock",
            "sleep",
            "infinity",
        ]);
        *keeper = command("wsl.exe").args(&args).spawn().ok();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    fn action(v: Value) -> AgentAction {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn actions_map_to_sandboxd_requests() {
        let id = "6b1f7a3e-1111-4222-8333-944455556666";
        assert_eq!(
            request(&action(
                json!({ "kind": "sandbox_exec", "sandboxId": id, "command": "npm test", "timeoutSecs": 120 })
            )),
            Some(json!({ "op": "exec", "id": id, "command": "npm test", "timeoutSecs": 120 }))
        );
        assert_eq!(
            request(&action(json!({
                "kind": "sandbox_create", "name": "Test", "image": "node-lts", "storageRoot": "/srv",
                "limits": { "cpus": 2.0, "memoryMb": 2048, "diskGb": 10, "pids": 256 }, "network": "packages"
            }))),
            Some(json!({
                "op": "create", "name": "Test", "image": "node-lts", "storageRoot": "/srv",
                "limits": { "cpus": 2.0, "memoryMb": 2048, "diskGb": 10, "pids": 256 }, "network": "packages"
            }))
        );
        assert_eq!(
            request(&action(json!({ "kind": "sandbox_list" }))),
            Some(json!({ "op": "list" }))
        );
        assert_eq!(request(&AgentAction::SystemInfo), None);
    }

    #[test]
    fn vm_commands_and_lists() {
        assert_eq!(
            vm::wsl_args(&["/usr/local/bin/wecommander-sandboxd", "bridge"]),
            [
                "-d",
                "WECOMMANDER-Sandbox",
                "-u",
                "wcagent",
                "--exec",
                "/usr/local/bin/wecommander-sandboxd",
                "bridge"
            ]
        );
        assert_eq!(
            vm::lima_args(&["x"]),
            [
                "shell",
                "--workdir",
                "/",
                "wecommander-sandbox",
                "sudo",
                "-n",
                "-u",
                "wcagent",
                "x"
            ]
        );
        assert!(vm::lists(
            "Ubuntu\r\n\u{feff}WECOMMANDER-Sandbox\r\n",
            "WECOMMANDER-Sandbox"
        ));
        assert!(vm::lists("wecommander-sandbox\n", "WECOMMANDER-Sandbox"));
        assert!(!vm::lists(
            "WECOMMANDER-Sandbox-old\n",
            "WECOMMANDER-Sandbox"
        ));
        assert!(parse_answer(b"\n")
            .unwrap_err()
            .to_string()
            .starts_with("sandbox_unavailable"));
    }

    #[tokio::test]
    async fn answers_and_errors_come_back() {
        let dir = std::env::temp_dir().join(format!("wc-sbx-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("s.sock");
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        tokio::spawn(async move {
            for answer in [
                r#"{"ok":true,"data":{"sandboxes":[]}}"#,
                r#"{"ok":false,"error":"sandbox_not_found"}"#,
            ] {
                let (stream, _) = listener.accept().await.unwrap();
                let (read, mut write) = stream.into_split();
                let mut line = String::new();
                BufReader::new(read).read_line(&mut line).await.unwrap();
                write
                    .write_all(format!("{answer}\n").as_bytes())
                    .await
                    .unwrap();
            }
        });
        let p = path.to_str().unwrap();
        assert_eq!(
            call(p, &json!({ "op": "list" })).await.unwrap(),
            json!({ "sandboxes": [] })
        );
        assert_eq!(
            call(p, &json!({ "op": "inspect" }))
                .await
                .unwrap_err()
                .to_string(),
            "sandbox_not_found"
        );
        let missing = dir.join("missing.sock");
        assert!(call(missing.to_str().unwrap(), &json!({}))
            .await
            .unwrap_err()
            .to_string()
            .starts_with("sandbox_unavailable"));
        std::fs::remove_dir_all(&dir).ok();
    }
}
