//! The socket answers the uids it trusts and closes on everyone else.
#![cfg(unix)]

use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use wecommander_sandboxd::{engine, server, store};

async fn start(allowed: Vec<u32>) -> (tempfile::TempDir, std::path::PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let socket = tmp.path().join("sandboxd.sock");
    let store = store::Store::open(&tmp.path().join("state")).unwrap();
    let engine = Arc::new(engine::Engine::new(
        store,
        engine::Podman {
            binary: "podman-not-used".into(),
        },
    ));
    let path = socket.clone();
    tokio::spawn(async move { server::serve(&path, allowed, engine).await });
    for _ in 0..50 {
        if socket.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    (tmp, socket)
}

async fn ask(socket: &std::path::Path, line: &str) -> Option<serde_json::Value> {
    let stream = UnixStream::connect(socket).await.unwrap();
    let (read, mut write) = stream.into_split();
    let _ = write.write_all(line.as_bytes()).await;
    let mut answer = String::new();
    let n = BufReader::new(read)
        .read_line(&mut answer)
        .await
        .unwrap_or(0);
    (n > 0).then(|| serde_json::from_str(&answer).unwrap())
}

fn me() -> u32 {
    unsafe { libc::geteuid() }
}

#[tokio::test]
async fn the_trusted_uid_gets_answers() {
    let (_tmp, socket) = start(vec![me()]).await;
    let hello = ask(&socket, "{\"op\":\"hello\"}\n").await.unwrap();
    assert_eq!(hello["ok"], true);
    assert_eq!(hello["data"]["service"], "wecommander-sandboxd");
    let bad = ask(&socket, "{\"op\":\"run\",\"args\":[\"--privileged\"]}\n")
        .await
        .unwrap();
    assert_eq!(bad["ok"], false);
    assert!(bad["error"]
        .as_str()
        .unwrap()
        .starts_with("invalid_request"));
    let list = ask(&socket, "{\"op\":\"list\"}\n").await.unwrap();
    assert_eq!(list["data"]["sandboxes"], serde_json::json!([]));
}

#[tokio::test]
async fn other_uids_are_disconnected() {
    let (_tmp, socket) = start(vec![me().wrapping_add(4242)]).await;
    assert!(ask(&socket, "{\"op\":\"hello\"}\n").await.is_none());
}

#[tokio::test]
async fn oversized_requests_are_refused() {
    let (_tmp, socket) = start(vec![me()]).await;
    let huge = format!(
        "{{\"op\":\"hello\",\"pad\":\"{}\"}}\n",
        "x".repeat(server::REQUEST_MAX + 10)
    );
    let answer = ask(&socket, &huge).await.unwrap();
    assert_eq!(answer["ok"], false);
    assert!(answer["error"].as_str().unwrap().contains("too large"));
}
