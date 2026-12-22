//! The unix socket: one JSON request per line, one JSON answer per line.
//! Only the uids it was told to trust (the agent's service user) may talk to
//! it; everyone else is disconnected before a byte is read.

use std::path::Path;
use std::sync::Arc;

use anyhow::{Context, Result};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};

use crate::engine::{Engine, Request, Runner};

/// The largest request line accepted.
pub const REQUEST_MAX: usize = 64 * 1024;

pub async fn serve<R: Runner + 'static>(
    socket: &Path,
    allowed_uids: Vec<u32>,
    engine: Arc<Engine<R>>,
) -> Result<()> {
    if socket.exists() {
        std::fs::remove_file(socket)
            .with_context(|| format!("cannot remove the old socket {}", socket.display()))?;
    }
    let listener = UnixListener::bind(socket)
        .with_context(|| format!("cannot listen on {}", socket.display()))?;
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o660))?;
    }
    eprintln!(
        "wecommander-sandboxd {} listening on {}",
        crate::engine::VERSION,
        socket.display()
    );
    loop {
        let (stream, _) = listener.accept().await?;
        let uid = stream.peer_cred().map(|c| c.uid()).ok();
        if !uid.is_some_and(|u| allowed_uids.contains(&u)) {
            eprintln!("wecommander-sandboxd: refused a connection from uid {uid:?}");
            drop(stream);
            continue;
        }
        let engine = engine.clone();
        tokio::spawn(async move {
            if let Err(e) = connection(stream, engine).await {
                eprintln!("wecommander-sandboxd: connection ended: {e}");
            }
        });
    }
}

async fn connection<R: Runner>(stream: UnixStream, engine: Arc<Engine<R>>) -> Result<()> {
    let (read, mut write) = stream.into_split();
    let mut reader = BufReader::new(read);
    loop {
        let mut line = Vec::new();
        let n = (&mut reader)
            .take(REQUEST_MAX as u64 + 1)
            .read_until(b'\n', &mut line)
            .await?;
        if n == 0 {
            return Ok(());
        }
        let answer = if line.len() > REQUEST_MAX {
            failure("invalid_request: the request is too large")
        } else {
            answer(&engine, &line).await
        };
        let mut bytes = serde_json::to_vec(&answer)?;
        bytes.push(b'\n');
        write.write_all(&bytes).await?;
        if line.len() > REQUEST_MAX {
            return Ok(());
        }
    }
}

pub async fn answer<R: Runner>(engine: &Engine<R>, line: &[u8]) -> Value {
    match serde_json::from_slice::<Request>(line) {
        Err(e) => failure(&format!("invalid_request: {e}")),
        Ok(request) => match engine.handle(request).await {
            Ok(data) => json!({ "ok": true, "data": data }),
            Err(e) => failure(&e.to_string()),
        },
    }
}

fn failure(error: &str) -> Value {
    json!({ "ok": false, "error": error })
}
