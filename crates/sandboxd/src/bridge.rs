//! `wecommander-sandboxd bridge`: one request from stdin to the service's
//! socket and its answer to stdout. On Windows (a WSL2 distro) and macOS (a
//! Lima VM) the agent runs outside the Linux machine that hosts sandboxd; it
//! starts this inside that machine as the agent's account there (wcagent), so
//! the service still checks the caller's uid on its socket exactly as on
//! Linux. The machine may still be booting when the bridge starts, so it
//! waits for the socket for a while.

use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

use crate::server::REQUEST_MAX;

/// The largest answer passed back (as the agent reads it).
pub const ANSWER_MAX: u64 = 8 * 1024 * 1024;

pub async fn run<I, O>(socket: &Path, wait: Duration, input: I, mut output: O) -> Result<()>
where
    I: AsyncRead + Unpin,
    O: AsyncWrite + Unpin,
{
    let mut request = Vec::new();
    BufReader::new(input)
        .take(REQUEST_MAX as u64 + 1)
        .read_until(b'\n', &mut request)
        .await?;
    if request.is_empty() {
        return Err(anyhow!("no request on stdin"));
    }
    if request.len() > REQUEST_MAX {
        return Err(anyhow!("the request is too large"));
    }
    if request.last() != Some(&b'\n') {
        request.push(b'\n');
    }
    let stream = connect(socket, wait).await?;
    let (read, mut write) = stream.into_split();
    write.write_all(&request).await?;
    let mut answer = Vec::new();
    BufReader::new(read)
        .take(ANSWER_MAX)
        .read_until(b'\n', &mut answer)
        .await?;
    // An empty answer means the service refused this account; the agent
    // reports that itself.
    output.write_all(&answer).await?;
    output.flush().await?;
    Ok(())
}

async fn connect(socket: &Path, wait: Duration) -> Result<UnixStream> {
    let started = Instant::now();
    loop {
        match UnixStream::connect(socket).await {
            Ok(s) => return Ok(s),
            Err(e) if started.elapsed() >= wait => {
                return Err(anyhow!(
                    "sandbox_unavailable: the sandbox service is not running ({e})"
                ))
            }
            Err(_) => tokio::time::sleep(Duration::from_millis(250)).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::UnixListener;

    #[tokio::test]
    async fn forwards_one_request_and_its_answer() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("s.sock");
        let path = socket.clone();
        // The service appears a little after the bridge starts (a booting VM).
        let server = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(400)).await;
            let listener = UnixListener::bind(&path).unwrap();
            let (stream, _) = listener.accept().await.unwrap();
            let (read, mut write) = stream.into_split();
            let mut line = Vec::new();
            BufReader::new(read)
                .read_until(b'\n', &mut line)
                .await
                .unwrap();
            assert_eq!(line, b"{\"op\":\"hello\"}\n");
            write
                .write_all(b"{\"ok\":true,\"data\":{}}\n")
                .await
                .unwrap();
        });
        let mut out = Vec::new();
        run(
            &socket,
            Duration::from_secs(5),
            &b"{\"op\":\"hello\"}"[..],
            &mut out,
        )
        .await
        .unwrap();
        server.await.unwrap();
        assert_eq!(out, b"{\"ok\":true,\"data\":{}}\n");
    }

    #[tokio::test]
    async fn gives_up_when_the_service_never_appears() {
        let dir = tempfile::tempdir().unwrap();
        let mut out = Vec::new();
        let e = run(
            &dir.path().join("none.sock"),
            Duration::from_millis(300),
            &b"{}\n"[..],
            &mut out,
        )
        .await
        .unwrap_err();
        assert!(e.to_string().starts_with("sandbox_unavailable"));
        assert!(out.is_empty());
    }

    #[tokio::test]
    async fn refuses_an_empty_request() {
        let dir = tempfile::tempdir().unwrap();
        let mut out = Vec::new();
        assert!(run(
            &dir.path().join("x.sock"),
            Duration::ZERO,
            &b""[..],
            &mut out
        )
        .await
        .is_err());
    }
}
