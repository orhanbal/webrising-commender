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
    call(&socket_path(), &request).await
}

/// Whether sandboxd answers here (hello's `sandbox` capability).
pub async fn available() -> bool {
    tokio::time::timeout(
        std::time::Duration::from_secs(3),
        call(&socket_path(), &json!({ "op": "hello" })),
    )
    .await
    .map(|r| r.is_ok())
    .unwrap_or(false)
}

#[cfg(unix)]
async fn call(path: &str, request: &Value) -> Result<Value> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    // Creating an image or resetting can take minutes; exec is capped by
    // sandboxd at an hour.
    const ANSWER_MAX: u64 = 8 * 1024 * 1024;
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
    tokio::time::timeout(std::time::Duration::from_secs(3700), reading)
        .await
        .map_err(|_| anyhow!("sandbox_timeout: the sandbox service did not answer"))??;
    if answer.is_empty() {
        return Err(anyhow!(
            "sandbox_unavailable: the sandbox service closed the connection (this account may not be allowed)"
        ));
    }
    let answer: Value = serde_json::from_slice(&answer).map_err(|_| {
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

#[cfg(not(unix))]
async fn call(_: &str, _: &Value) -> Result<Value> {
    Err(anyhow!(
        "sandbox_unavailable: sandboxes on this system are not available yet"
    ))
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
