use crate::policy::PathPolicy;
use anyhow::{anyhow, Context, Result};
use serde_json::{json, Value};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::{process::Stdio, time::Duration};
use sysinfo::{Pid, ProcessesToUpdate, Signal, System};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};

const OUTPUT_LIMIT: usize = 1024 * 1024;

// Each shell is placed in its own Unix process group. Killing only the shell
// leaves background children alive, including after task cancellation. The
// guard also runs when Tokio aborts the executing future.
#[cfg(unix)]
struct ProcessGroupGuard {
    pgid: i32,
    /// The group leader is the Linux reaper, which cleans up the whole
    /// descendant tree (including members that left the group) on SIGTERM.
    reaper: bool,
    done: bool,
}

#[cfg(unix)]
impl ProcessGroupGuard {
    fn new(pid: u32, reaper: bool) -> Result<Self> {
        let pgid = i32::try_from(pid).context("invalid child process id")?;
        if pgid <= 0 {
            return Err(anyhow!("invalid child process group"));
        }
        Ok(Self {
            pgid,
            reaper,
            done: false,
        })
    }

    fn signal(&self, signal: i32) {
        // A negative PID addresses the child's private process group, never
        // the Agent's own group. ESRCH is expected after normal completion.
        unsafe {
            libc::kill(-self.pgid, signal);
        }
    }

    /// Final SIGKILL of the group once the command has been waited for.
    fn finish(&mut self) {
        self.signal(libc::SIGKILL);
        self.done = true;
    }
}

#[cfg(unix)]
impl Drop for ProcessGroupGuard {
    fn drop(&mut self) {
        if self.done {
            return;
        }
        if !self.reaper {
            self.signal(libc::SIGKILL);
            return;
        }
        // Aborted (task cancel, connection teardown): let the reaper kill the
        // descendants that left the group, then SIGKILL the group as backstop.
        self.signal(libc::SIGTERM);
        let pgid = self.pgid;
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(2_500));
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
        });
    }
}

/// macOS: `sh -c CD_THEN_RUN wecommander <dir> <command>` changes directory
/// inside the shell (see exec_with_timeout_bounds), then runs the command in
/// a login shell exactly as on Linux.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const CD_THEN_RUN: &str = r#"cd -- "$1" || exit 126; shift; exec /bin/sh -lc "$1""#;

/// First argument that starts the Agent binary in reaper mode (see reaper.rs).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub const REAPER_ARG: &str = "__wecommander-reaper";

/// The Agent binary itself, used as the Linux reaper. Never in unit tests: the
/// test harness binary would treat the reaper arguments as a test filter.
#[cfg(not(windows))]
fn reaper_executable() -> Option<std::path::PathBuf> {
    #[cfg(all(target_os = "linux", not(test)))]
    {
        std::env::current_exe().ok()
    }
    #[cfg(not(all(target_os = "linux", not(test))))]
    {
        None
    }
}

/// macOS has no child subreaper, so a descendant that leaves the process group
/// (POSIX setsid, double fork) and is orphaned to launchd would survive the
/// group kill. While the command runs, this tracker samples the process table
/// every 50 ms and records every process whose ancestry reaches the command
/// (or an already recorded process), with its start time. At completion,
/// timeout or abort every recorded process that still has the same start time
/// is SIGKILLed, so a recycled PID is never signalled. Best effort: a process
/// that is created and escapes between two samples is not seen.
#[cfg(target_os = "macos")]
struct DescendantTracker {
    seen: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<u32, u64>>>,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

#[cfg(target_os = "macos")]
impl DescendantTracker {
    fn start(root: u32) -> Self {
        use std::sync::atomic::Ordering;
        let seen = std::sync::Arc::new(std::sync::Mutex::new(std::collections::HashMap::new()));
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (seen_bg, stop_bg) = (seen.clone(), stop.clone());
        std::thread::spawn(move || {
            let mut system = System::new();
            while !stop_bg.load(Ordering::SeqCst) {
                system.refresh_processes(ProcessesToUpdate::All, true);
                let mut known = seen_bg.lock().unwrap();
                let mut changed = true;
                while changed {
                    changed = false;
                    for (pid, process) in system.processes() {
                        let pid = pid.as_u32();
                        if known.contains_key(&pid) || pid == root {
                            continue;
                        }
                        if let Some(parent) = process.parent().map(|p| p.as_u32()) {
                            if parent == root || known.contains_key(&parent) {
                                known.insert(pid, process.start_time());
                                changed = true;
                            }
                        }
                    }
                }
                drop(known);
                std::thread::sleep(Duration::from_millis(50));
            }
        });
        Self { seen, stop }
    }

    fn kill_all(&self) {
        use std::sync::atomic::Ordering;
        self.stop.store(true, Ordering::SeqCst);
        let tracked: Vec<(u32, u64)> = self
            .seen
            .lock()
            .unwrap()
            .iter()
            .map(|(p, s)| (*p, *s))
            .collect();
        if tracked.is_empty() {
            return;
        }
        let mut system = System::new();
        system.refresh_processes(ProcessesToUpdate::All, true);
        for (pid, start) in tracked {
            if let Some(process) = system.process(Pid::from_u32(pid)) {
                if process.start_time() == start {
                    unsafe {
                        libc::kill(pid as i32, libc::SIGKILL);
                    }
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
impl Drop for DescendantTracker {
    fn drop(&mut self) {
        self.kill_all();
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub async fn exec(
    policy: &PathPolicy,
    command: &str,
    cwd: Option<&str>,
    timeout_ms: Option<u64>,
) -> Result<Value> {
    exec_as(policy, command, cwd, timeout_ms, false).await
}

/// process_exec; `as_root` (checked by ops.rs against the device's ceiling)
/// runs it through `sudo -n` unless the agent already is root.
pub async fn exec_as(
    policy: &PathPolicy,
    command: &str,
    cwd: Option<&str>,
    timeout_ms: Option<u64>,
    as_root: bool,
) -> Result<Value> {
    exec_with_timeout_bounds(
        policy,
        command,
        cwd,
        timeout_ms,
        30_000,
        10 * 60_000,
        as_root,
    )
    .await
}

pub async fn exec_task(
    policy: &PathPolicy,
    command: &str,
    cwd: Option<&str>,
    timeout_ms: Option<u64>,
    as_root: bool,
) -> Result<Value> {
    exec_with_timeout_bounds(
        policy,
        command,
        cwd,
        timeout_ms,
        60 * 60_000,
        24 * 60 * 60_000,
        as_root,
    )
    .await
}

/// `/bin/sh`, or `sudo -n -- /bin/sh` for a root command.
#[cfg(not(windows))]
fn shell(sudo: bool) -> Command {
    if sudo {
        let mut cmd = Command::new(crate::privilege::sudo_program());
        cmd.arg("-n").arg("--").arg("/bin/sh");
        cmd
    } else {
        Command::new("/bin/sh")
    }
}

async fn exec_with_timeout_bounds(
    policy: &PathPolicy,
    command: &str,
    cwd: Option<&str>,
    timeout_ms: Option<u64>,
    default_timeout_ms: u64,
    max_timeout_ms: u64,
    as_root: bool,
) -> Result<Value> {
    if command.trim().is_empty() {
        return Err(anyhow!("command cannot be empty"));
    }
    if command.len() > 32_000 {
        return Err(anyhow!("command is too long"));
    }

    let workdir = match cwd {
        Some(raw) => Some(policy.resolve_existing(raw)?),
        None => policy.roots().first().cloned(),
    };

    #[cfg(windows)]
    if as_root {
        return Err(anyhow!(
            "device_policy_denied: running as root is not supported on Windows"
        ));
    }
    // A root command goes through sudo (unless the agent already is root).
    // sudo stays the process-group leader the agent can signal: it relays
    // SIGTERM to the root command, so teardown is graceful like the reaper's.
    #[cfg(not(windows))]
    let sudo = as_root && crate::privilege::needs_sudo();
    #[cfg(windows)]
    let sudo = false;

    #[cfg(windows)]
    let mut process = {
        let mut cmd = Command::new("cmd.exe");
        cmd.arg("/D").arg("/S").arg("/C").arg(command);
        cmd
    };

    #[cfg(not(windows))]
    let reaper = reaper_executable();
    #[cfg(not(windows))]
    let uses_reaper = reaper.is_some();
    #[cfg(windows)]
    let uses_reaper = false;
    // Graceful teardown (SIGTERM, then SIGKILL) for the reaper and for sudo.
    let graceful = uses_reaper || sudo;
    #[cfg(not(windows))]
    let mut process = {
        let mut cmd = match reaper {
            // Linux: run under the Agent's own subreaper so descendants that
            // leave the process group (setsid, double fork) are still killed.
            // As root the reaper itself runs under sudo, so it can kill the
            // root command's whole tree.
            Some(exe) if sudo => {
                let mut cmd = Command::new(crate::privilege::sudo_program());
                cmd.arg("-n")
                    .arg("--")
                    .arg(exe)
                    .arg(REAPER_ARG)
                    .arg("--")
                    .arg("/bin/sh");
                cmd
            }
            Some(exe) => {
                let mut cmd = Command::new(exe);
                cmd.arg(REAPER_ARG).arg("--").arg("/bin/sh");
                cmd
            }
            None => shell(sudo),
        };
        cmd.arg("-lc").arg(command);
        cmd
    };

    // macOS: a privacy-protected working directory (~/Documents, ~/Desktop,
    // ~/Downloads, iCloud Drive) makes the kernel hold the child's chdir until
    // the person answers a permission dialog. With current_dir() that happens
    // inside spawn(), before the timeout below starts, so the request hangs.
    // Change directory inside the shell instead, so the wait is covered by
    // the timeout and reported.
    #[cfg(target_os = "macos")]
    let workdir = {
        let mut workdir = workdir;
        if let Some(dir) = workdir.take() {
            let mut cmd = shell(sudo);
            cmd.arg("-c")
                .arg(CD_THEN_RUN)
                .arg("wecommander")
                .arg(&dir)
                .arg(command);
            process = cmd;
        }
        workdir
    };
    if let Some(dir) = workdir {
        process.current_dir(dir);
    }
    #[cfg(unix)]
    process.as_std_mut().process_group(0);
    process
        // With the reaper, SIGKILL on drop would kill it before it can clean
        // up detached descendants; ProcessGroupGuard handles teardown instead.
        .kill_on_drop(!graceful)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    // Windows: create the command suspended so it can be placed in a
    // kill-on-close Job Object before any of its code runs (2C). Every
    // descendant then inherits the job and dies with it.
    #[cfg(windows)]
    process.creation_flags(windows_sys::Win32::System::Threading::CREATE_SUSPENDED);

    let mut child = process.spawn().context("failed to start command")?;
    #[cfg(target_os = "macos")]
    let tracker = DescendantTracker::start(
        child
            .id()
            .ok_or_else(|| anyhow!("spawned process has no pid"))?,
    );
    #[cfg(windows)]
    let job = {
        let handle = child
            .raw_handle()
            .ok_or_else(|| anyhow!("spawned process has no handle"))?;
        let pid = child
            .id()
            .ok_or_else(|| anyhow!("spawned process has no pid"))?;
        crate::windows_job::contain_suspended(handle as _, pid)?
    };
    #[cfg(unix)]
    let mut group = ProcessGroupGuard::new(
        child
            .id()
            .ok_or_else(|| anyhow!("spawned process has no pid"))?,
        graceful,
    )?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("failed to capture process stdout"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| anyhow!("failed to capture process stderr"))?;

    let stdout_task = tokio::spawn(read_capped(stdout, OUTPUT_LIMIT));
    let stderr_task = tokio::spawn(read_capped(stderr, OUTPUT_LIMIT));

    let timeout = Duration::from_millis(
        timeout_ms
            .unwrap_or(default_timeout_ms)
            .clamp(100, max_timeout_ms),
    );
    let status = match tokio::time::timeout(timeout, child.wait()).await {
        Ok(result) => result.context("failed while waiting for command")?,
        Err(_) => {
            #[cfg(unix)]
            {
                group.signal(libc::SIGTERM);
                // The Linux reaper SIGKILLs its whole descendant tree on
                // SIGTERM; give it time to finish before killing the group.
                let grace = if graceful { 2_000 } else { 250 };
                let _ = tokio::time::timeout(Duration::from_millis(grace), child.wait()).await;
                group.finish();
            }
            #[cfg(target_os = "macos")]
            tracker.kill_all();
            #[cfg(windows)]
            let _ = job.terminate();
            let _ = child.kill().await;
            stdout_task.abort();
            stderr_task.abort();
            #[cfg(target_os = "macos")]
            return Err(anyhow!(
                "process execution timed out (on macOS this also happens while a privacy permission dialog is waiting on the Mac's screen; allow it, or use an allowed folder outside Documents, Desktop and Downloads)"
            ));
            #[cfg(not(target_os = "macos"))]
            return Err(anyhow!("process execution timed out"));
        }
    };

    // A successful shell can still have background children holding its pipes.
    // Reap those descendants before joining stdout/stderr readers.
    #[cfg(target_os = "macos")]
    tracker.kill_all();
    #[cfg(unix)]
    group.finish();

    // A finished command must not leave background descendants behind.
    // Closing the kill-on-close job ends them without waiting and releases
    // pipes they may still hold before the readers are joined.
    #[cfg(windows)]
    drop(job);

    let stdout = stdout_task
        .await
        .map_err(|error| anyhow!("stdout capture task failed: {error}"))??;
    let stderr = stderr_task
        .await
        .map_err(|error| anyhow!("stderr capture task failed: {error}"))??;

    Ok(json!({
        "exitCode": status.code(),
        "success": status.success(),
        "stdout": String::from_utf8_lossy(&stdout.data),
        "stderr": String::from_utf8_lossy(&stderr.data),
        "stdoutTruncated": stdout.truncated,
        "stderrTruncated": stderr.truncated
    }))
}

pub fn list() -> Result<Value> {
    // sysinfo measures CPU between two refreshes: a single refresh reports 0
    // for every process. Two samples ~250 ms apart, as health_snapshot does.
    // The default refresh leaves out the owner: ask for it explicitly.
    let kind = sysinfo::ProcessRefreshKind::everything()
        .without_environ()
        .without_cmd()
        .with_user(sysinfo::UpdateKind::OnlyIfNotSet);
    let mut system = System::new();
    system.refresh_cpu_usage();
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, kind);
    std::thread::sleep(
        sysinfo::MINIMUM_CPU_UPDATE_INTERVAL.max(std::time::Duration::from_millis(250)),
    );
    system.refresh_cpu_usage();
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, kind);
    let cpus = system.cpus().len().max(1) as f32;
    let users = sysinfo::Users::new_with_refreshed_list();

    let items: Vec<Value> = system
        .processes()
        .iter()
        .take(5000)
        .map(|(pid, process)| {
            json!({
                "pid": pid.as_u32(),
                "name": process.name().to_string_lossy(),
                "exe": process.exe().map(|p| p.to_string_lossy().to_string()),
                // Percent of the whole machine (0-100), like health_snapshot.
                "cpu": (process.cpu_usage() / cpus * 10.0).round() / 10.0,
                "memory": process.memory(),
                "user": process
                    .user_id()
                    .and_then(|uid| users.get_user_by_id(uid))
                    .map(|u| u.name().to_string()),
                "startTime": process.start_time()
            })
        })
        .collect();

    Ok(json!({ "items": items, "cpuSampleMs": 250 }))
}

// process_kill is a HIGH-risk, approval-gated operation. Never allow it to
// terminate the Agent, its supervisors, or PID 1. Snapshot descendants before
// sending signals so a parent cannot orphan its still-running children.
pub fn kill(pid: u32, expected_start_time: Option<u64>) -> Result<Value> {
    if pid <= 1 {
        return Err(anyhow!("protected process cannot be terminated"));
    }

    let target = Pid::from_u32(pid);
    let mut system = System::new();
    system.refresh_processes(ProcessesToUpdate::All, true);

    // An Agent may be started by a service manager or interactive shell.
    // Killing any ancestor would sever the Agent's own control plane.
    let mut ancestor = Some(Pid::from_u32(std::process::id()));
    let mut ancestors_seen = std::collections::HashSet::new();
    while let Some(current) = ancestor {
        if current == target {
            return Err(anyhow!("protected process cannot be terminated"));
        }
        if !ancestors_seen.insert(current) {
            break;
        }
        ancestor = system.process(current).and_then(|process| process.parent());
    }

    let original = system
        .process(target)
        .ok_or_else(|| anyhow!("process not found"))?;
    let target_start = original.start_time();
    if expected_start_time.is_some_and(|expected| expected != target_start) {
        return Err(anyhow!(
            "process {pid} is no longer the one that was listed (it restarted or the PID was reused)"
        ));
    }

    let mut children: std::collections::HashMap<Pid, Vec<Pid>> = std::collections::HashMap::new();
    for (child_pid, process) in system.processes() {
        if let Some(parent) = process.parent() {
            children.entry(parent).or_default().push(*child_pid);
        }
    }

    // Postorder ensures descendants are signaled before their parent.
    // Refuse excessively large trees rather than partially terminating one.
    let mut stack = vec![(target, false)];
    let mut seen = std::collections::HashSet::new();
    let mut order = Vec::new();
    while let Some((current, visited)) = stack.pop() {
        if visited {
            order.push(current);
            continue;
        }
        if !seen.insert(current) {
            continue;
        }
        if seen.len() > 4096 {
            return Err(anyhow!("process tree exceeds safe termination limit"));
        }
        stack.push((current, true));
        if let Some(descendants) = children.get(&current) {
            for child in descendants {
                stack.push((*child, false));
            }
        }
    }

    let snapshot: Vec<(Pid, u64)> = order
        .into_iter()
        .filter_map(|id| system.process(id).map(|process| (id, process.start_time())))
        .collect();

    // Reject a reused root PID and skip descendants whose PID was recycled
    // between snapshots. This is best-effort tree termination, not an atomic
    // OS-level process-tree guarantee (Windows Job Objects remain pending).
    let mut current = System::new();
    current.refresh_processes(ProcessesToUpdate::All, true);
    if current.process(target).map(|process| process.start_time()) != Some(target_start) {
        return Err(anyhow!("process changed before termination"));
    }

    // Unix: freeze the whole identified tree before signalling. Signalling a
    // child first lets its still-running parent react to the child's death
    // (a shell continues with its next command) before the parent's own
    // signal arrives. With every member stopped, TERM/KILL are delivered to
    // all of them before any of them runs again.
    #[cfg(unix)]
    let signal_tree = |signal: i32, current: &System| {
        for (id, start_time) in &snapshot {
            if let Some(process) = current.process(*id) {
                if process.start_time() == *start_time {
                    unsafe {
                        libc::kill(id.as_u32() as i32, signal);
                    }
                }
            }
        }
    };
    #[cfg(unix)]
    signal_tree(libc::SIGSTOP, &current);

    let mut terminated_descendants = 0usize;
    for (id, start_time) in &snapshot {
        let Some(process) = current.process(*id) else {
            continue;
        };
        if process.start_time() != *start_time {
            continue;
        }
        // Windows has no POSIX SIGTERM; terminate the identified process
        // directly. Unix keeps the bounded TERM -> KILL escalation below.
        #[cfg(windows)]
        let killed = process.kill();
        #[cfg(not(windows))]
        let killed = process
            .kill_with(Signal::Term)
            .unwrap_or_else(|| process.kill());
        if *id == target && !killed {
            // On Windows, terminating a child can make the waiting root exit
            // before its own termination call. Defer the decision to the
            // bounded PID/start-time exit verification below instead of
            // treating an already-exited root as a failed tree termination.
            #[cfg(not(windows))]
            {
                // Never leave the frozen tree stopped on failure.
                signal_tree(libc::SIGCONT, &current);
                return Err(anyhow!("process could not be terminated"));
            }
        }
        if *id != target && killed {
            terminated_descendants += 1;
        }
    }

    // SIGTERM is advisory: shells and descendants can ignore it. After a
    // bounded grace period, escalate only the original, still-identifiable
    // process-tree snapshot. Never sweep unrelated new descendants or PIDs
    // whose recorded start time changed. This is best-effort, not pidfd-based
    // atomic process ownership.
    let mut escalated_processes = 0usize;
    #[cfg(unix)]
    {
        // Let every member handle its pending TERM at once.
        signal_tree(libc::SIGCONT, &current);
        std::thread::sleep(Duration::from_millis(250));
        current.refresh_processes(ProcessesToUpdate::All, true);
        // Freeze survivors again so the KILL escalation is not observable
        // by any member before it applies to all of them.
        signal_tree(libc::SIGSTOP, &current);
        for (id, start_time) in &snapshot {
            let Some(process) = current.process(*id) else {
                continue;
            };
            if process.start_time() != *start_time {
                continue;
            }
            if process
                .kill_with(Signal::Kill)
                .unwrap_or_else(|| process.kill())
            {
                escalated_processes += 1;
            }
        }

        // A successful signal delivery is not proof of termination. Wait
        // briefly for the original PID/start-time snapshot to become exited
        // or zombie; never claim success while a resistant process remains
        // runnable. Zombies are already dead and await their own parent.
        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        loop {
            current.refresh_processes(ProcessesToUpdate::All, true);
            let remaining = snapshot
                .iter()
                .filter(|(id, started)| {
                    current.process(*id).is_some_and(|process| {
                        process.start_time() == *started
                            && process.status() != sysinfo::ProcessStatus::Zombie
                    })
                })
                .count();
            if remaining == 0 {
                break;
            }
            if std::time::Instant::now() >= deadline {
                return Err(anyhow!(
                    "process tree termination not confirmed for {remaining} processes"
                ));
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    // Windows does not provide POSIX process groups. Confirm that every
    // PID/start-time entry from the original snapshot has exited before
    // acknowledging success. This is best-effort: children spawned after the
    // snapshot still require Job Object ownership (separate 2C gate).
    #[cfg(windows)]
    {
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        loop {
            current.refresh_processes(ProcessesToUpdate::All, true);
            let remaining = snapshot
                .iter()
                .filter(|(id, started)| {
                    current
                        .process(*id)
                        .is_some_and(|process| process.start_time() == *started)
                })
                .count();
            if remaining == 0 {
                break;
            }
            if std::time::Instant::now() >= deadline {
                return Err(anyhow!(
                    "process tree termination not confirmed for {remaining} processes"
                ));
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    Ok(json!({
        "ok": true,
        "pid": pid,
        "signaledDescendants": terminated_descendants,
        "escalatedProcesses": escalated_processes,
        "terminationConfirmed": true
    }))
}

struct CapturedOutput {
    data: Vec<u8>,
    truncated: bool,
}

async fn read_capped<R>(mut reader: R, limit: usize) -> Result<CapturedOutput>
where
    R: AsyncRead + Unpin,
{
    let mut data = Vec::with_capacity(limit.min(64 * 1024));
    let mut truncated = false;
    let mut chunk = [0_u8; 8192];

    loop {
        let size = reader.read(&mut chunk).await?;
        if size == 0 {
            break;
        }

        let remaining = limit.saturating_sub(data.len());
        let keep = remaining.min(size);
        if keep > 0 {
            data.extend_from_slice(&chunk[..keep]);
        }
        if keep < size {
            truncated = true;
        }
    }

    Ok(CapturedOutput { data, truncated })
}

#[cfg(test)]
mod tests {

    #[cfg(unix)]
    #[test]
    fn macos_cd_wrapper_keeps_arguments_intact() {
        let dir = std::env::temp_dir().join(format!("wc cd 'test' {}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(CD_THEN_RUN)
            .arg("wecommander")
            .arg(&dir)
            .arg(r#"pwd; printf '%s|' "a b" '$HOME' "q\"uote""#)
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        let canonical = std::fs::canonicalize(&dir).unwrap();
        assert!(
            text.starts_with(&format!("{}\n", canonical.display()))
                || text.starts_with(&format!("{}\n", dir.display())),
            "{text}"
        );
        assert!(text.ends_with(r#"a b|$HOME|q"uote|"#), "{text}");
        let missing = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(CD_THEN_RUN)
            .arg("wecommander")
            .arg(dir.join("missing"))
            .arg("echo should-not-run")
            .output()
            .unwrap();
        assert_eq!(missing.status.code(), Some(126));
        assert!(!String::from_utf8_lossy(&missing.stdout).contains("should-not-run"));
        std::fs::remove_dir_all(&dir).ok();
    }

    use super::*;
    use tokio::io::AsyncWriteExt;

    #[tokio::test]
    async fn capture_is_bounded_and_marks_truncation() {
        let (mut writer, reader) = tokio::io::duplex(64);
        let write = tokio::spawn(async move {
            writer.write_all(b"0123456789").await.unwrap();
        });

        let captured = read_capped(reader, 4).await.unwrap();
        write.await.unwrap();

        assert_eq!(captured.data, b"0123");
        assert!(captured.truncated);
    }

    #[test]
    #[cfg(unix)]
    fn process_kill_refuses_a_reused_pid() {
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let err = kill(child.id(), Some(1)).unwrap_err().to_string();
        assert!(err.contains("no longer the one"), "{err}");
        assert!(
            child.try_wait().unwrap().is_none(),
            "the process was not touched"
        );
        let mut system = System::new();
        system.refresh_processes(ProcessesToUpdate::All, true);
        let start = system
            .process(Pid::from_u32(child.id()))
            .unwrap()
            .start_time();
        assert_eq!(
            kill(child.id(), Some(start)).unwrap()["terminationConfirmed"],
            true
        );
        let _ = child.wait();
    }

    #[test]
    fn process_kill_rejects_agent_and_system_processes() {
        assert!(kill(1, None).unwrap_err().to_string().contains("protected"));
        assert!(kill(std::process::id(), None)
            .unwrap_err()
            .to_string()
            .contains("protected"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_process_kill_confirms_snapshot_exit() {
        // The root shell and its ping child are disposable CI-owned processes.
        // Confirmation is limited to the observed tree, not future children.
        let mut child = std::process::Command::new("cmd.exe")
            .args(["/D", "/C", "ping -n 30 127.0.0.1 > NUL"])
            .spawn()
            .expect("spawn disposable Windows process");
        let pid = Pid::from_u32(child.id());
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            let mut system = System::new();
            system.refresh_processes(ProcessesToUpdate::All, true);
            // Do not exercise a trivial single-process kill: the child must
            // actually exist in the OS process snapshot before termination.
            let ping_ready = system.processes().values().any(|process| {
                process.parent() == Some(pid)
                    && process
                        .name()
                        .to_string_lossy()
                        .eq_ignore_ascii_case("ping.exe")
            });
            if system.process(pid).is_some() && ping_ready {
                break;
            }
            if std::time::Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("Windows test shell and descendant were not visible");
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let result = kill(child.id(), None);
        if result.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let result = result.expect("Windows process tree termination");
        assert_eq!(result["terminationConfirmed"], true);
        assert!(result["signaledDescendants"].as_u64().unwrap_or(0) >= 1);
        assert!(child.try_wait().unwrap().is_some(), "root child not reaped");
        let _ = child.wait();
    }

    #[cfg(unix)]
    #[test]
    fn process_kill_escalates_term_ignoring_descendants() {
        let root = std::env::temp_dir().join(format!("wc-kill-term-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let ready = root.join("ready");
        let marker = root.join("leaked");
        let command = format!(
            "trap '' TERM; (sleep 2; printf leaked > '{}') & printf ready > '{}'; wait",
            marker.display(),
            ready.display()
        );
        let mut child = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(command)
            .spawn()
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !ready.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(ready.exists(), "TERM-ignoring child did not start");
        // The parent writes "ready" immediately after spawning its
        // background shell. On loaded CI runners the background shell may
        // not yet have exec'd "sleep"; a tree snapshot taken in that gap
        // cannot include a process that does not exist yet. Wait until the
        // actual grandchild is visible before testing snapshot termination.
        let sleep_observed = loop {
            let mut processes = System::new();
            processes.refresh_processes(ProcessesToUpdate::All, true);
            let descendant = processes.processes().values().any(|process| {
                if process.name().to_string_lossy() != "sleep" {
                    return false;
                }
                let mut parent = process.parent();
                for _ in 0..16 {
                    match parent {
                        Some(id) if id == Pid::from_u32(child.id()) => return true,
                        Some(id) => parent = processes.process(id).and_then(|p| p.parent()),
                        None => break,
                    }
                }
                false
            });
            if descendant {
                break true;
            }
            if std::time::Instant::now() >= deadline {
                break false;
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        assert!(sleep_observed, "TERM-ignoring grandchild was not ready");
        let result = kill(child.id(), None).unwrap();
        assert!(result["escalatedProcesses"].as_u64().unwrap_or(0) >= 1);
        assert_eq!(result["terminationConfirmed"], true);
        assert!(
            child.try_wait().unwrap().is_some(),
            "process_kill returned before the direct child exited"
        );
        std::thread::sleep(Duration::from_millis(2300));
        assert!(!marker.exists(), "SIGTERM-ignoring descendant survived");
        let _ = child.kill();
        let _ = child.wait();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn timeout_kills_background_process_group() {
        let root = std::env::temp_dir().join(format!("wc-proc-timeout-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let marker = root.join("orphaned");
        let policy = PathPolicy::new(std::slice::from_ref(&root)).unwrap();
        let command = format!("(sleep 1; printf leaked > '{}') & wait", marker.display());
        let result = exec(&policy, &command, None, Some(150)).await;
        assert!(result.unwrap_err().to_string().contains("timed out"));
        tokio::time::sleep(Duration::from_millis(1200)).await;
        assert!(!marker.exists(), "timed-out descendant survived");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn abort_kills_background_process_group() {
        let root = std::env::temp_dir().join(format!("wc-proc-cancel-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let ready = root.join("ready");
        let marker = root.join("orphaned");
        let policy = PathPolicy::new(std::slice::from_ref(&root)).unwrap();
        let command = format!(
            "printf ready > '{}'; (sleep 1; printf leaked > '{}') & wait",
            ready.display(),
            marker.display()
        );
        let job =
            tokio::spawn(
                async move { exec_task(&policy, &command, None, Some(10_000), false).await },
            );
        let started = tokio::time::timeout(Duration::from_secs(5), async {
            while !ready.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        assert!(started.is_ok(), "shell did not start");
        job.abort();
        let _ = job.await;
        tokio::time::sleep(Duration::from_millis(1200)).await;
        assert!(!marker.exists(), "canceled descendant survived");
        std::fs::remove_dir_all(root).unwrap();
    }
}

// 2C (Windows): process_exec runs inside a kill-on-close Job Object assigned
// while the command is still suspended, so background descendants started
// with `start /b` cannot outlive a finished or timed-out command.
#[cfg(all(test, windows))]
mod windows_exec_job_tests {
    use super::*;
    use sysinfo::{ProcessRefreshKind, UpdateKind};

    fn ping_with_marker_alive(marker: &str) -> bool {
        let mut system = System::new();
        system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always),
        );
        system
            .processes()
            .values()
            .any(|p| p.cmd().iter().any(|arg| arg.to_string_lossy() == marker))
    }

    fn policy() -> PathPolicy {
        let root = std::env::temp_dir().join(format!("wc-win-exec-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        PathPolicy::new(std::slice::from_ref(&root)).unwrap()
    }

    async fn assert_gone(marker: &str) {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while ping_with_marker_alive(marker) {
            assert!(
                std::time::Instant::now() < deadline,
                "background descendant {marker} survived"
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    #[tokio::test]
    async fn windows_exec_job_kills_start_b_descendant_after_success() {
        let policy = policy();
        let marker = "127.0.0.37";
        let command = format!("start /b ping -n 40 {marker} > NUL & echo done");
        let result = exec(&policy, &command, None, Some(20_000)).await.unwrap();
        assert_eq!(result["exitCode"], 0, "{result}");
        assert!(result["stdout"].as_str().unwrap().contains("done"));
        assert_gone(marker).await;
    }

    #[tokio::test]
    async fn windows_exec_job_kills_start_b_descendant_on_timeout() {
        let policy = policy();
        let marker = "127.0.0.39";
        let command = format!("start /b ping -n 40 {marker} > NUL & ping -n 30 127.0.0.1 > NUL");
        let error = exec(&policy, &command, None, Some(1_500))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("timed out"), "{error}");
        assert_gone(marker).await;
    }

    #[tokio::test]
    async fn windows_exec_job_keeps_output_and_exit_code() {
        let policy = policy();
        let result = exec(&policy, "echo hello& exit /b 3", None, Some(20_000))
            .await
            .unwrap();
        assert_eq!(result["exitCode"], 3, "{result}");
        assert!(result["stdout"].as_str().unwrap().contains("hello"));
    }
}

// 2C (macOS): a descendant that calls setsid() must still be killed after the
// command finishes or times out (best-effort tracker; no subreaper on macOS).
#[cfg(all(test, target_os = "macos"))]
mod macos_descendant_tests {
    use super::*;
    use sysinfo::{ProcessRefreshKind, UpdateKind};

    fn alive(marker: &str) -> bool {
        let mut system = System::new();
        system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always),
        );
        system
            .processes()
            .values()
            .any(|p| p.cmd().iter().any(|a| a.to_string_lossy() == marker))
    }

    async fn assert_gone(marker: &str) {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while alive(marker) {
            assert!(
                std::time::Instant::now() < deadline,
                "setsid descendant {marker} survived"
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    fn policy() -> PathPolicy {
        let root = std::env::temp_dir().join(format!("wc-mac-exec-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        PathPolicy::new(std::slice::from_ref(&root)).unwrap()
    }

    fn detached(marker: &str) -> String {
        format!("perl -MPOSIX -e 'POSIX::setsid(); sleep 40' {marker} >/dev/null 2>&1 &")
    }

    #[tokio::test]
    async fn macos_setsid_descendant_killed_after_success() {
        let marker = "wc-macos-after-success";
        let command = format!("{} sleep 1; echo done", detached(marker));
        let result = exec(&policy(), &command, None, Some(20_000)).await.unwrap();
        assert_eq!(result["exitCode"], 0, "{result}");
        assert_gone(marker).await;
    }

    #[tokio::test]
    async fn macos_setsid_descendant_killed_on_timeout() {
        let marker = "wc-macos-after-timeout";
        let command = format!("{} sleep 30", detached(marker));
        let error = exec(&policy(), &command, None, Some(1_500))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("timed out"), "{error}");
        assert_gone(marker).await;
    }
}

// 2C: process_kill must not let a parent run its next command after its
// child was killed but before its own signal arrives (children-first race).
// The race window is microseconds, so this test is probabilistic: it repeats
// the scenario several times. The pre-fix code failed it intermittently
// (also seen in CI as process_kill_escalates_term_ignoring_descendants).
#[cfg(all(test, unix))]
mod kill_freeze_tests {
    use super::*;

    fn round(index: usize) {
        let root =
            std::env::temp_dir().join(format!("wc-kill-freeze-{index}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let ready = root.join("ready");
        let marker = root.join("next-command-ran");
        let command = format!(
            "trap '' TERM; i=0; while [ $i -lt 200 ]; do sleep 30 & i=$((i+1)); done; printf ready > '{}'; sleep 30; printf ran > '{}'",
            ready.display(),
            marker.display()
        );
        let mut child = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(command)
            .spawn()
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !ready.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(ready.exists(), "shell did not start its children");
        std::thread::sleep(Duration::from_millis(200));
        let result = kill(child.id(), None).unwrap();
        assert_eq!(result["terminationConfirmed"], true, "{result}");
        let _ = child.wait();
        std::thread::sleep(Duration::from_millis(200));
        assert!(
            !marker.exists(),
            "round {index}: the shell ran its next command after its child was killed"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn killed_shell_does_not_run_its_next_command() {
        for index in 0..5 {
            round(index);
        }
    }

    #[test]
    fn list_measures_cpu_and_names_the_owner() {
        // A thread that keeps one core busy: this test process must show CPU
        // above zero (a single refresh reported 0 for every process).
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let busy = {
            let stop = stop.clone();
            std::thread::spawn(move || {
                let mut x = 0u64;
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    x = std::hint::black_box(x.wrapping_add(1));
                }
            })
        };
        std::thread::sleep(std::time::Duration::from_millis(100));
        let out = list().unwrap();
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        busy.join().unwrap();
        let me = std::process::id();
        let mine = out["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["pid"] == me)
            .expect("own process listed");
        assert!(mine["cpu"].as_f64().unwrap() > 0.0, "{mine}");
        assert!(mine["startTime"].as_u64().unwrap() > 0, "{mine}");
        // The owner is named wherever the platform can say who it is.
        #[cfg(unix)]
        assert!(
            mine["user"].as_str().is_some_and(|u| !u.is_empty()),
            "{mine}"
        );
    }
}
