// Real-agent smoke for every desktop platform (Windows and macOS in CI; it
// also runs on Linux). A short, platform-neutral subset of agent-e2e.mjs:
// enrollment, presence, the İzleme numbers (health_snapshot and
// /api/fleet/health), process_list CPU, file write/read and an approved
// command. agent-e2e.mjs stays the full Linux suite.
//
// Needs a running gateway (TEST_BASE_URL, CONTROL_API_KEY) started with a
// short AGENT_PING_INTERVAL_MS so the ping round trip is measured quickly.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const base = process.env.TEST_BASE_URL || "http://127.0.0.1:8787";
const apiKey = process.env.CONTROL_API_KEY;
if (!apiKey) throw new Error("CONTROL_API_KEY is required");

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const windows = process.platform === "win32";
const agentBinary = process.env.AGENT_BINARY
  || path.join(repoRoot, "target", "debug", windows ? "webrising-commender.exe" : "webrising-commender");
const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "commender-platform-e2e-")));
const configPath = path.join(tempRoot, "agent.json");
const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };

async function jsonFetch(route, options = {}) {
  const response = await fetch(base + route, { headers, ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${options.method || "GET"} ${route} -> ${response.status}: ${JSON.stringify(body)}`);
  return body;
}

let nextId = 1;
async function tool(name, args) {
  const response = await jsonFetch("/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = response?.result?.content?.[0]?.text;
  assert.equal(typeof text, "string", JSON.stringify(response).slice(0, 400));
  return JSON.parse(text);
}

async function waitFor(what, predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await predicate();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${what}: timeout; last=${last instanceof Error ? last.message : JSON.stringify(last)}`);
}

let agent;
let agentLog = "";
// The agent ALWAYS runs with the power dry run: machine_power answers as if
// it scheduled the restart, and nothing is ever restarted or shut down. The
// fake boot id stands in for the machine's; a new one simulates a reboot.
const BOOT_A = "0e2e0000-0000-4000-8000-00000000000a";
const BOOT_B = "0e2e0000-0000-4000-8000-00000000000b";
function startAgent(bootId) {
  const child = spawn(agentBinary, ["--config", configPath, "run"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env, RUST_LOG: "info", XDG_DATA_HOME: path.join(tempRoot, "xdg-data"),
      WECOMMANDER_POWER_DRY_RUN: "1", WECOMMANDER_POWER_DRY_RUN_BOOT_ID: bootId,
    },
  });
  child.stdout.on("data", (chunk) => { agentLog += chunk; });
  child.stderr.on("data", (chunk) => { agentLog += chunk; });
  return child;
}
try {
  const pairing = await jsonFetch("/api/pairing", { method: "POST", body: "{}" });
  const enroll = spawnSync(agentBinary, [
    "--config", configPath, "enroll", "--control-url", base,
    "--pairing-code", pairing.pairingCode, "--allowed-root", tempRoot,
  ], { encoding: "utf8" });
  if (enroll.status !== 0) throw new Error(`enrollment failed: ${enroll.stderr || enroll.stdout}`);
  const deviceId = JSON.parse(fs.readFileSync(configPath, "utf8")).deviceId;
  assert.equal(typeof deviceId, "string");

  agent = startAgent(BOOT_A);

  await waitFor("agent online", async () =>
    (await jsonFetch("/api/devices")).items.some((item) => item.id === deviceId && item.online));
  console.log(`platform-e2e (${process.platform}): agent enrolled and online`);

  // health_snapshot: the numbers the İzleme cards are built from.
  const health = await tool("health_snapshot", { device_id: deviceId, top: 3 });
  assert.match(health.observedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.ok(health.cpu.count >= 1 && health.memory.totalBytes > 0, JSON.stringify(health).slice(0, 400));
  assert.equal(typeof health.cpu.usagePercent, "number");
  assert.ok(health.memory.usedPercent > 0 && health.memory.usedPercent <= 100, `memory ${health.memory.usedPercent}`);
  assert.ok(health.disks.length > 0, "at least one disk");
  if (windows) assert.equal(health.cpu.loadAverage, null, "no load average on Windows");
  else assert.equal(typeof health.cpu.loadAverage.five, "number");
  const real = health.network.filter((n) => n.name !== "container/virtual interfaces");
  assert.ok(real.every((n) => Array.isArray(n.addresses) && typeof n.receiveErrors === "number"),
    JSON.stringify(health.network).slice(0, 400));
  assert.ok(real.flatMap((n) => n.addresses).every((a) => a !== "127.0.0.1" && a !== "::1" && !/^fe80:/i.test(a)));
  assert.equal(typeof health.agentVersion, "string", "the snapshot names the agent version");
  assert.ok(typeof health.os === "string" && health.os.length > 0, `os ${health.os}`);
  console.log(`platform-e2e: health_snapshot ok (cpu ${health.cpu.usagePercent}%, mem ${health.memory.usedPercent}%)`);

  // /api/fleet/health: status, ping round trip and the summary fields.
  const fleetItem = await waitFor("fleet item with ping round trip", async () => {
    const fleet = await jsonFetch("/api/fleet/health");
    const item = fleet.items.find((i) => i.id === deviceId);
    return item?.status === "online" && item.health && item.rttMs !== null ? item : null;
  }, 60_000);
  assert.ok(fleetItem.rttMs >= 0 && fleetItem.rttMs < 5_000, `rtt ${fleetItem.rttMs}`);
  assert.equal(typeof fleetItem.health.cpuPercent, "number");
  assert.equal(fleetItem.health.cpuCount, health.cpu.count);
  assert.ok(Array.isArray(fleetItem.health.addresses));
  assert.equal(fleetItem.canEndProcesses, true, "this agent checks the start time when ending a process");
  assert.ok(typeof fleetItem.health.osVersion === "string" && fleetItem.health.osVersion.length > 0);
  assert.equal(typeof fleetItem.health.hostname === "string" || fleetItem.health.hostname === null, true);
  if (windows) assert.equal(fleetItem.health.load5, null);
  console.log(`platform-e2e: fleet status online, ping ${fleetItem.rttMs} ms`);

  // process_list: CPU measured over two samples, with owner and start time.
  const processes = await tool("process_list", { device_id: deviceId });
  assert.ok(processes.items.length > 3);
  const self = processes.items.find((p) => p.pid === agent.pid);
  assert.ok(self, `agent pid ${agent.pid} listed`);
  assert.equal(typeof self.cpu, "number");
  assert.ok(self.startTime > 0, JSON.stringify(self));
  assert.ok(processes.items.every((p) => p.cpu >= 0 && p.cpu <= 100.5), "cpu is a percent of the machine");
  assert.ok(processes.items.some((p) => typeof p.user === "string" && p.user.length > 0), "some process names its user");
  console.log("platform-e2e: process_list ok");

  // Süreçler screen: the apps list a device's processes and end one over REST.
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  try {
    const listed = await waitFor("sleeper listed", async () => {
      const body = await jsonFetch(`/api/devices/${deviceId}/processes`);
      return body.items.find((p) => p.pid === sleeper.pid) ?? null;
    });
    const kill = (startTime) => fetch(`${base}/api/devices/${deviceId}/processes/kill`, {
      method: "POST", headers, body: JSON.stringify({ pid: sleeper.pid, startTime, name: listed.name }),
    });
    const stale = await kill(listed.startTime + 1);
    assert.equal(stale.status, 422, "a different start time (reused PID) is refused");
    assert.match((await stale.json()).error, /no longer the one/);
    assert.equal(sleeper.exitCode, null, "the process was left alone");
    const ended = await kill(listed.startTime);
    assert.equal(ended.status, 200, JSON.stringify(await ended.clone().json()));
    await waitFor("sleeper ended", async () => sleeper.exitCode !== null || sleeper.signalCode !== null);
    const audit = await jsonFetch("/api/audit?limit=20");
    assert.ok(audit.items.some((row) => row.tool === "app.process_kill" && row.outcome === "success"));
    console.log("platform-e2e: Süreçler list and end (PID reuse refused) ok");
  } finally {
    if (sleeper.exitCode === null && sleeper.signalCode === null) sleeper.kill();
  }

  // Files inside the allowed root.
  const file = path.join(tempRoot, "platform.txt");
  const written = await tool("fs_write", {
    device_id: deviceId, path: file, content_base64: Buffer.from("platform-ok").toString("base64"), create_parents: true,
  });
  assert.equal(written.ok, true, JSON.stringify(written));
  const read = await tool("fs_read", { device_id: deviceId, path: file });
  assert.equal(read.content, "platform-ok");
  const outside = await tool("fs_read", { device_id: deviceId, path: path.join(os.homedir(), "never-allowed.txt") });
  assert.equal(typeof outside.error, "string", "a path outside the allowed root is refused");
  console.log("platform-e2e: file write/read and root boundary ok");

  // An approved command.
  const command = windows ? "cmd /c echo platform-exec-ok" : "echo platform-exec-ok";
  const action = { kind: "process_exec", command, cwd: tempRoot, timeoutMs: 20_000 };
  const { approvalToken } = await jsonFetch("/api/approvals", {
    method: "POST", body: JSON.stringify({ deviceId, action, ttlSeconds: 120 }),
  });
  const executed = await tool("process_exec", {
    device_id: deviceId, command, cwd: tempRoot, timeout_ms: 20_000, approval_token: approvalToken,
  });
  assert.equal(executed.success, true, JSON.stringify(executed).slice(0, 400));
  assert.match(executed.stdout, /platform-exec-ok/);
  const unapproved = await tool("process_exec", { device_id: deviceId, command, cwd: tempRoot });
  assert.equal(unapproved.error, "approval_required", JSON.stringify(unapproved).slice(0, 300));
  console.log("platform-e2e: approved command ok, unapproved refused");

  // Files and Terminal screens in the apps, over REST.
  {
    const dev = `/api/devices/${deviceId}`;
    const roots = await jsonFetch(`${dev}/files`);
    // Compare real paths: Windows may give an 8.3 short name or other case.
    const real = (p) => { try { return fs.realpathSync.native(p).toLowerCase(); } catch { return p.toLowerCase(); } };
    assert.ok(roots.roots.some((r) => real(r) === real(tempRoot)), JSON.stringify({ roots, tempRoot }));
    assert.ok(roots.roots.every((r) => !r.startsWith("\\\\?\\")), "plain paths, not verbatim");
    const folder = path.join(tempRoot, "app-files");
    const send = (route, method, body) => fetch(base + route, { method, headers, body: JSON.stringify(body) });
    assert.equal((await send(`${dev}/files/mkdir`, "POST", { path: folder })).status, 200);
    const note = path.join(folder, "note.txt");
    const saved = await send(`${dev}/files/content`, "PUT", { path: note, contentBase64: Buffer.from("from-app").toString("base64") });
    assert.equal(saved.status, 200, JSON.stringify(await saved.clone().json()));
    const listed = await jsonFetch(`${dev}/files?path=${encodeURIComponent(folder)}`);
    assert.deepEqual(listed.items.map((i) => i.name), ["note.txt"]);
    const opened = await jsonFetch(`${dev}/files/content?path=${encodeURIComponent(note)}`);
    assert.equal(opened.content, "from-app");
    const edited = await send(`${dev}/files/content`, "PUT",
      { path: note, contentBase64: Buffer.from("edited").toString("base64"), expectedSha256: opened.sha256 });
    assert.equal(edited.status, 200, JSON.stringify(await edited.clone().json()));
    const stale = await send(`${dev}/files/content`, "PUT",
      { path: note, contentBase64: Buffer.from("stale").toString("base64"), expectedSha256: opened.sha256 });
    assert.equal(stale.status, 422, "a file changed since it was opened is not overwritten");
    assert.equal(fs.readFileSync(note, "utf8"), "edited");
    const renamed = path.join(folder, "renamed.txt");
    assert.equal((await send(`${dev}/files/move`, "POST", { source: note, destination: renamed })).status, 200);
    assert.equal((await send(`${dev}/files/delete`, "POST", { path: renamed })).status, 200);
    assert.equal(fs.existsSync(renamed), false, "deleted from the app");
    const outsideApp = await fetch(`${base}${dev}/files/content?path=${encodeURIComponent(path.join(os.homedir(), "never-allowed.txt"))}`, { headers });
    assert.equal(outsideApp.status, 422, "outside the allowed root is refused in the app too");

    const started = await send(`${dev}/terminal`, "POST", { cols: 100, rows: 30, cwd: tempRoot });
    const session = await started.json();
    assert.equal(started.status, 200, JSON.stringify(session));
    const sid = session.sessionId;
    try {
      // The command text never contains the marker itself (cmd's ^ and the
      // POSIX shell's '' vanish), so seeing it proves the shell ran it.
      const marker = "app-terminal-ok";
      const command = windows ? "echo app-terminal^-ok\r" : "echo app-terminal''-ok\n";
      const type = (text) => send(`${dev}/terminal/${sid}/input`, "POST", { dataBase64: Buffer.from(text).toString("base64") });
      let output = "";
      let answered = 0;
      let typedCommand = false;
      // Strip escape sequences: ConPTY repaints the screen with them.
      const plain = (t) => t.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b./g, "");
      try {
        await waitFor("terminal output", async () => {
          const chunk = await jsonFetch(`${dev}/terminal/${sid}`);
          output += chunk.dataBase64 ? Buffer.from(chunk.dataBase64, "base64").toString("utf8") : (chunk.text ?? "");
          // ConPTY asks the client for the cursor position (CSI 6 n) and
          // waits for the reply before cmd prints its prompt; every app's
          // terminal answers it, as this does.
          const queries = output.split("\x1b[6n").length - 1;
          for (; answered < queries; answered++) assert.equal((await type("\x1b[1;1R")).status, 200);
          if (!typedCommand && (!windows || plain(output).includes(">"))) {
            const typed = await type(command);
            assert.equal(typed.status, 200, JSON.stringify(await typed.clone().json()));
            typedCommand = true;
          }
          return plain(output).includes(marker);
        });
      } catch (error) {
        console.error("terminal output so far:", JSON.stringify(output.slice(-2000)));
        throw error;
      }
      assert.equal((await send(`${dev}/terminal/${sid}/resize`, "POST", { cols: 120, rows: 40 })).status, 200);
      const sessions = await jsonFetch(`${dev}/terminal`);
      assert.ok(sessions.items.some((s) => String(s.sessionId ?? s.id) === sid), JSON.stringify(sessions));
    } finally {
      const stopped = await fetch(`${base}${dev}/terminal/${sid}`, { method: "DELETE", headers });
      assert.equal(stopped.status, 200);
    }
    const audit = await jsonFetch("/api/audit?limit=40");
    for (const name of ["app.terminal_start", "app.terminal_stop", "app.fs_write", "app.fs_delete"]) {
      assert.ok(audit.items.some((row) => row.tool === name && row.outcome === "success"), `${name} audited`);
    }
    console.log("platform-e2e: Files and Terminal screens over REST ok");
  }

  // Konteynerler screen in the apps, over REST. Docker containers are Linux
  // only; elsewhere the agent says so and the app shows that.
  {
    const dev = `/api/devices/${deviceId}`;
    const list = await fetch(`${base}${dev}/containers`, { headers });
    const listed = await list.json();
    if (process.platform === "linux") {
      assert.equal(list.status, 200, JSON.stringify(listed));
      assert.equal(typeof listed.dockerInstalled, "boolean");
      assert.ok(Array.isArray(listed.daemons));
      assert.equal(typeof listed.summary?.total, "number");
      assert.equal(typeof listed.observedAt, "string");
    } else {
      assert.equal(list.status, 422, JSON.stringify(listed));
      assert.equal(listed.ok, false);
    }
    const badRef = await fetch(`${base}${dev}/containers/logs?container=-rm`, { headers });
    assert.equal(badRef.status, 400);
    const missing = "wecommander-e2e-missing-container";
    const logs = await fetch(`${base}${dev}/containers/logs?container=${missing}&tail=10`, { headers });
    assert.equal(logs.status, 422, await logs.text());
    // The click in the app is the approval: the agent runs the action (and
    // reports the missing container) instead of asking for an approval.
    const action = await fetch(`${base}${dev}/containers/action`, {
      method: "POST", headers, body: JSON.stringify({ container: missing, action: "restart", name: missing }),
    });
    const acted = await action.json();
    assert.equal(action.status, 422, JSON.stringify(acted));
    assert.doesNotMatch(String(acted.error), /approval/i);
    const badAction = await fetch(`${base}${dev}/containers/action`, {
      method: "POST", headers, body: JSON.stringify({ container: missing, action: "rm" }),
    });
    assert.equal(badAction.status, 400);
    const audit = await jsonFetch("/api/audit?limit=40");
    assert.ok(audit.items.some((row) => row.tool === "app.docker_action" && row.outcome === "error"), "docker action audited");
    console.log("platform-e2e: Containers screen over REST ok");
  }

  // Servisler screen in the apps, over REST. Linux lists systemd services (a
  // sandbox or CI container may have no systemd as PID 1, and then the agent
  // says so with 422 instead of listing); Windows lists the Service Control
  // Manager's services in the same shape and reads a service's Event Log;
  // macOS lists launchd's system-domain daemons in the same shape and reads
  // a daemon's unified log.
  {
    const dev = `/api/devices/${deviceId}`;
    const list = await fetch(`${base}${dev}/services`, { headers });
    const listed = await list.json();
    if (process.platform === "linux") {
      if (list.status === 200) {
        assert.ok(Array.isArray(listed.items), JSON.stringify(listed).slice(0, 500));
        assert.equal(typeof listed.summary?.total, "number");
        assert.equal(typeof listed.summary?.running, "number");
        assert.equal(typeof listed.summary?.failed, "number");
        assert.equal(typeof listed.truncated, "boolean");
        assert.equal(typeof listed.observedAt, "string");
        for (const item of listed.items.slice(0, 20)) {
          assert.match(item.unit, /\.service$/);
          assert.equal(typeof item.activeState, "string");
          assert.equal(typeof item.unitFileState, "string");
          assert.equal(typeof item.protected, "boolean");
        }
      } else {
        assert.equal(list.status, 422, JSON.stringify(listed));
        assert.equal(listed.ok, false);
        assert.match(String(listed.error), /systemd|systemctl/i);
      }
    } else if (windows) {
      assert.equal(list.status, 200, JSON.stringify(listed).slice(0, 500));
      assert.ok(Array.isArray(listed.items) && listed.items.length > 10, JSON.stringify(listed).slice(0, 500));
      assert.equal(typeof listed.summary?.total, "number");
      assert.ok(listed.summary.running > 0, JSON.stringify(listed.summary));
      assert.equal(listed.summary.failed, 0);
      assert.equal(typeof listed.truncated, "boolean");
      assert.equal(typeof listed.observedAt, "string");
      assert.ok(listed.privilege === "admin" || listed.privilege === "", `privilege ${listed.privilege}`);
      for (const item of listed.items.slice(0, 20)) {
        assert.equal(typeof item.unit, "string");
        assert.doesNotMatch(item.unit, /\.service$/);
        assert.equal(item.loadState, "loaded");
        assert.equal(typeof item.activeState, "string");
        assert.equal(typeof item.subState, "string");
        assert.equal(typeof item.unitFileState, "string");
        assert.equal(typeof item.protected, "boolean");
        assert.equal(item.memoryBytes, null);
      }
      for (const name of ["EventLog", "Winmgmt"]) {
        const svc = listed.items.find((item) => item.unit.toLowerCase() === name.toLowerCase());
        assert.ok(svc, `${name} listed`);
        assert.equal(svc.protected, true, `${name} protected`);
        assert.equal(svc.activeState, "active", `${name} running`);
        assert.equal(svc.subState, "running");
        assert.equal(typeof svc.mainPid, "number");
      }
      // A service's logs: the Windows Event Log, in log_query's shape.
      const logs = await fetch(`${base}${dev}/services/logs?unit=EventLog&sinceMinutes=10080&limit=20`, { headers });
      const read = await logs.json();
      assert.equal(logs.status, 200, JSON.stringify(read).slice(0, 500));
      assert.equal(read.source, "eventlog");
      assert.equal(read.order, "newest_first");
      assert.ok(Array.isArray(read.entries), JSON.stringify(read).slice(0, 500));
      assert.ok(read.entries.length <= 20);
      for (const entry of read.entries) {
        assert.ok(["error", "warning", "info", "debug"].includes(entry.level), JSON.stringify(entry));
        assert.equal(typeof entry.message, "string");
        assert.ok(entry.time === null || /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(entry.time), entry.time);
      }
      assert.ok(Array.isArray(read.limitations));
      // Stopping a protected service is refused by the agent; a missing one too.
      const stop = await fetch(`${base}${dev}/services/action`, {
        method: "POST", headers, body: JSON.stringify({ unit: "EventLog", action: "stop" }),
      });
      const stopped = await stop.json();
      assert.equal(stop.status, 422, JSON.stringify(stopped));
      assert.match(String(stopped.error), /protected/);
      // WECOMMANDER's own services (any wecommander* name) are refused by name.
      const own = await fetch(`${base}${dev}/services/action`, {
        method: "POST", headers, body: JSON.stringify({ unit: "WecommanderE2e", action: "start" }),
      });
      const owned = await own.json();
      assert.equal(own.status, 422, JSON.stringify(owned));
      assert.match(String(owned.error), /protected/);
      const missing = await fetch(`${base}${dev}/services/action`, {
        method: "POST", headers, body: JSON.stringify({ unit: "WcE2eMissingService", action: "start" }),
      });
      const missed = await missing.json();
      assert.equal(missing.status, 422, JSON.stringify(missed));
      assert.match(String(missed.error), /bulunamadı/);
    } else if (process.platform === "darwin") {
      assert.equal(list.status, 200, JSON.stringify(listed).slice(0, 500));
      assert.ok(Array.isArray(listed.items) && listed.items.length > 10, JSON.stringify(listed).slice(0, 500));
      assert.equal(typeof listed.summary?.total, "number");
      assert.ok(listed.summary.running > 0, JSON.stringify(listed.summary));
      assert.equal(typeof listed.summary.failed, "number");
      assert.equal(typeof listed.truncated, "boolean");
      assert.equal(typeof listed.observedAt, "string");
      assert.ok(["root", "sudo", ""].includes(listed.privilege), `privilege ${listed.privilege}`);
      for (const item of listed.items.slice(0, 40)) {
        assert.match(item.unit, /^[A-Za-z0-9_.@-]+$/);
        assert.ok(["loaded", "not-loaded"].includes(item.loadState), JSON.stringify(item));
        assert.ok(["active", "inactive", "failed"].includes(item.activeState), JSON.stringify(item));
        assert.match(item.subState, /^(running|stopped|exited--?\d+)$/);
        assert.ok(["enabled", "disabled", "static"].includes(item.unitFileState), JSON.stringify(item));
        assert.equal(typeof item.protected, "boolean");
        assert.equal(item.memoryBytes, null);
        if (item.unit.toLowerCase().startsWith("com.apple.")) assert.equal(item.protected, true, item.unit);
      }
      // Apple's log daemon always runs and is protected.
      const logd = listed.items.find((item) => item.unit === "com.apple.logd");
      assert.ok(logd, "com.apple.logd listed");
      assert.equal(logd.protected, true);
      assert.equal(logd.loadState, "loaded");
      assert.equal(logd.activeState, "active");
      assert.equal(logd.subState, "running");
      assert.equal(typeof logd.mainPid, "number");
      // A daemon's logs: the unified log, in log_query's shape.
      const logs = await fetch(`${base}${dev}/services/logs?unit=com.apple.logd&sinceMinutes=10&limit=20&level=debug`, { headers });
      const read = await logs.json();
      assert.equal(logs.status, 200, JSON.stringify(read).slice(0, 500));
      assert.equal(read.source, "unifiedlog");
      assert.equal(read.order, "newest_first");
      assert.ok(Array.isArray(read.entries), JSON.stringify(read).slice(0, 500));
      assert.ok(read.entries.length <= 20);
      for (const entry of read.entries) {
        assert.ok(["error", "warning", "info", "debug"].includes(entry.level), JSON.stringify(entry));
        assert.equal(typeof entry.message, "string");
        assert.ok(entry.time === null || /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(entry.time), entry.time);
      }
      assert.ok(Array.isArray(read.limitations));
      // Stopping a protected daemon is refused by the agent; WECOMMANDER's own and a missing one too.
      for (const [unit, error] of [["com.apple.logd", /protected/], ["com.webrising.wecommander.e2e", /protected/],
        ["org.wce2e.missing", /bulunamadı/]]) {
        const res = await fetch(`${base}${dev}/services/action`, {
          method: "POST", headers, body: JSON.stringify({ unit, action: unit === "org.wce2e.missing" ? "start" : "stop" }),
        });
        const body = await res.json();
        assert.equal(res.status, 422, `${unit}: ${JSON.stringify(body)}`);
        assert.match(String(body.error), error, unit);
      }
    } else {
      assert.equal(list.status, 422, JSON.stringify(listed));
      assert.equal(listed.ok, false);
    }
    const badUnit = await fetch(`${base}${dev}/services/logs?unit=-rm.service`, { headers });
    assert.equal(badUnit.status, 400);
    const notService = await fetch(`${base}${dev}/services/logs?unit=${encodeURIComponent("a;id")}`, { headers });
    assert.equal(notService.status, 400);
    // A protected service is refused by the agent itself (not by a missing
    // approval: the click in the app is the approval).
    const action = await fetch(`${base}${dev}/services/action`, {
      method: "POST", headers, body: JSON.stringify({ unit: "sshd.service", action: "stop" }),
    });
    const acted = await action.json();
    assert.equal(action.status, 422, JSON.stringify(acted));
    assert.equal(acted.ok, false);
    assert.doesNotMatch(String(acted.error), /approval/i);
    if (process.platform === "linux") assert.match(String(acted.error), /korunan/);
    const badAction = await fetch(`${base}${dev}/services/action`, {
      method: "POST", headers, body: JSON.stringify({ unit: "sshd.service", action: "mask" }),
    });
    assert.equal(badAction.status, 400);
    const audit = await jsonFetch("/api/audit?limit=40");
    assert.ok(audit.items.some((row) => row.tool === "app.service_action" && row.outcome === "error"), "service action audited");
    console.log("platform-e2e: Services screen over REST ok");
  }

  // Ağ ve güvenlik (P5c): listening ports, the firewall and the security
  // summary over REST and MCP, read on this platform by the agent. A TCP
  // listener of this test process on all interfaces must show up as exposed.
  {
    const listener = net.createServer((socket) => socket.end());
    const port = await new Promise((resolve) => listener.listen(0, "0.0.0.0", () => resolve(listener.address().port)));
    try {
      const statuses = ["ok", "warn", "critical", "unknown"];
      const network = await jsonFetch(`/api/devices/${deviceId}/network`);
      assert.ok(Array.isArray(network.ports?.ports), JSON.stringify(network).slice(0, 600));
      assert.equal(typeof network.ports.partial, "boolean");
      const mine = network.ports.ports.find((p) => p.proto === "tcp" && p.port === port);
      assert.ok(mine, `listener ${port} not listed: ${JSON.stringify(network.ports).slice(0, 800)}`);
      assert.equal(mine.exposed, true);
      if (mine.pid !== null) assert.equal(mine.pid, process.pid);
      const ports = network.ports.ports.map((p) => p.port);
      assert.deepEqual(ports, [...ports].sort((a, b) => a - b), "sorted by port");
      assert.ok(network.ports.ports.every((p) => typeof p.exposed === "boolean" && (p.proto === "tcp" || p.proto === "udp")));
      const fw = network.firewall;
      assert.ok(typeof fw.summary === "string" || typeof fw.error === "string", JSON.stringify(fw));
      if (fw.summary !== undefined) assert.ok(fw.active === null || typeof fw.active === "boolean", JSON.stringify(fw));
      if (windows && fw.profiles) assert.ok(fw.profiles.every((p) => typeof p.enabled === "boolean"), JSON.stringify(fw));

      const summary = await jsonFetch(`/api/devices/${deviceId}/security`);
      assert.match(summary.generatedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      const ids = summary.checks.map((c) => c.id);
      for (const id of ["local_admins", "firewall", "exposed_ports"]) assert.ok(ids.includes(id), `${id} in ${ids}`);
      assert.ok(summary.checks.every((c) => statuses.includes(c.status) && typeof c.title === "string" && typeof c.detail === "string" && c.detail.length <= 301),
        JSON.stringify(summary).slice(0, 800));
      // At least this test's listener is exposed (the detail names up to 10).
      assert.match(summary.checks.find((c) => c.id === "exposed_ports").detail, /\d+ exposed ports?: /);

      const viaMcp = await tool("listening_ports", { device_id: deviceId });
      assert.ok(viaMcp.ports.some((p) => p.port === port), JSON.stringify(viaMcp).slice(0, 400));
      const fwMcp = await tool("firewall_status", { target: deviceId });
      assert.equal(typeof fwMcp.summary, "string", JSON.stringify(fwMcp));
      const sumMcp = await tool("security_summary", { device_id: deviceId });
      assert.ok(sumMcp.checks.some((c) => c.id === "firewall"), JSON.stringify(sumMcp).slice(0, 400));
      console.log(`platform-e2e: network and security ok (${network.ports.ports.length} ports, partial=${network.ports.partial}; firewall ${fw.product ?? "?"} active=${fw.active}; ${ids.join(",")})`);
    } finally {
      listener.close();
    }
  }

  // Yeniden başlat / Kapat (machine_power) from the apps, in the dry run.
  const dev = `/api/devices/${deviceId}`;
  const power = (body) => fetch(`${base}${dev}/power`, { method: "POST", headers, body: JSON.stringify(body) });
  {
    const name = (await jsonFetch("/api/devices")).items.find((item) => item.id === deviceId).name;
    assert.ok(typeof name === "string" && name.length > 0);
    assert.deepEqual(await jsonFetch(`${dev}/power`), { operation: null });
    const wrong = await power({ action: "restart", confirmName: `${name}-x` });
    const wrongBody = await wrong.json();
    assert.equal(wrong.status, 422, JSON.stringify(wrongBody));
    assert.equal(wrongBody.error, "confirm_name_mismatch");
    assert.equal((await power({ action: "reboot", confirmName: name })).status, 400);
    assert.equal((await power({ action: "restart", confirmName: name, delaySeconds: 301 })).status, 400);
    const viaMcp = await tool("machine_power", { device_id: deviceId, action: "restart", confirm_name: `${name}-x` });
    assert.match(JSON.stringify(viaMcp), /confirm_name_mismatch/);
    const noApproval = await tool("machine_power", { device_id: deviceId, action: "restart", confirm_name: name });
    assert.equal(noApproval.error, "approval_required", JSON.stringify(noApproval).slice(0, 300));

    const res = await power({ action: "restart", confirmName: ` ${name} `, delaySeconds: 0 });
    const done = await res.json();
    assert.equal(res.status, 200, JSON.stringify(done));
    assert.equal(done.ok, true);
    assert.equal(done.data.dryRun, true, "the e2e agent never restarts anything");
    assert.equal(done.data.action, "restart");
    assert.equal(done.data.bootId, BOOT_A);
    assert.equal(done.operation.state, "scheduled");
    assert.equal(done.operation.action, "restart");
    assert.equal((await power({ action: "shutdown", confirmName: name })).status, 409, "one operation at a time");
    assert.equal((await jsonFetch(`${dev}/power`)).operation.state, "scheduled");
    const card = await waitFor("fleet card shows the restart", async () => {
      const item = (await jsonFetch("/api/fleet/health")).items.find((i) => i.id === deviceId);
      return item?.powerOperation?.state === "scheduled" ? item : null;
    });
    assert.equal(card.canPower, true);
    const health = await tool("health_snapshot", { device_id: deviceId, top: 1 });
    assert.equal(health.bootId, BOOT_A);
    assert.match(String(health.bootTime), /^\d{4}-\d\d-\d\dT/);
    const audit = await jsonFetch("/api/audit?limit=40");
    assert.ok(audit.items.some((row) => row.tool === "app.machine_power" && row.outcome === "success"), "power audited");
    assert.ok(audit.items.some((row) => row.tool === "app.machine_power" && row.outcome === "denied"), "mismatch audited");
    console.log("platform-e2e: machine_power (dry run) scheduled; wrong name and second request refused");
  }

  // Offline: the fleet view says so once the agent stops (the "reboot").
  agent.kill();
  await waitFor("fleet item offline", async () => {
    const item = (await jsonFetch("/api/fleet/health")).items.find((i) => i.id === deviceId);
    return item?.status === "offline" && item.rttMs === null ? item : null;
  }, 60_000);
  console.log("platform-e2e: offline after the agent stopped");
  await jsonFetch("/api/power/watch-round", { method: "POST", body: "{}" });
  assert.equal((await jsonFetch(`${dev}/power`)).operation.state, "went_down");

  // Back with a new boot id: the restart is done.
  agent = startAgent(BOOT_B);
  await waitFor("agent online again", async () =>
    (await jsonFetch("/api/devices")).items.some((item) => item.id === deviceId && item.online));
  const back = await waitFor("restart seen as back", async () => {
    await jsonFetch("/api/power/watch-round", { method: "POST", body: "{}" });
    const op = (await jsonFetch(`${dev}/power`)).operation;
    return op?.state === "back" ? op : null;
  });
  assert.equal(back.bootId, BOOT_B);
  const backCard = (await jsonFetch("/api/fleet/health")).items.find((i) => i.id === deviceId);
  assert.equal(backCard.powerOperation?.state, "back");
  const alerts = await jsonFetch("/api/alerts?state=open").catch(() => ({ items: [] }));
  assert.ok(!(alerts.items ?? []).some((a) => a.deviceId === deviceId && a.rule === "restart_failed"), "no restart_failed");
  console.log("platform-e2e: machine_power went_down then back on a new boot");
  agent.kill();
  console.log(`platform-e2e (${process.platform}): all checks passed`);
} catch (error) {
  console.error(agentLog.slice(-4000));
  throw error;
} finally {
  if (agent && agent.exitCode === null) agent.kill();
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
