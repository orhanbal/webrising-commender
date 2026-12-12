import test from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ??= "test-control-key-0123456789-0123456789";
process.env.APPROVAL_SIGNING_SECRET ??= "test-approval-secret-0123456789-012345";

import type { DeviceDeps, SshDeps, TlsCheckRow } from "./network-security.js";
const {
  clipDetail, deviceNetworkSecurity, endpointHost, hostMatches, maskSummary, matchNetworkSecurityRoute,
  NETWORK_SECURITY_CAPABILITY, NETWORK_SECURITY_KINDS, sshNetworkSecurity, tlsCertificatesCheck,
} = await import("./network-security.js");
const { actionRisk, parseAgentAction } = await import("./protocol.js");
const { toolAnnotations } = await import("./tool-annotations.js");
const { SSH_CHANGE_TOOLS, SSH_TARGET_TOOLS } = await import("./ssh-connector.js");
const { centerMayAccess } = await import("./center-link.js");

const dev = "0f8fad5b-d9cb-469f-a165-70867728950e";
const ssh = "ssh-0123456789abcdef01234567";

test("matches GET network and security routes only", () => {
  assert.deepEqual(matchNetworkSecurityRoute("GET", `/api/devices/${dev}/network`), { scope: "device", id: dev, op: "network" });
  assert.deepEqual(matchNetworkSecurityRoute("GET", `/api/devices/${dev.toUpperCase()}/security`), { scope: "device", id: dev, op: "security" });
  assert.deepEqual(matchNetworkSecurityRoute("GET", `/api/ssh-targets/${ssh}/network`), { scope: "ssh", id: ssh, op: "network" });
  assert.deepEqual(matchNetworkSecurityRoute("GET", `/api/ssh-targets/${ssh}/security`), { scope: "ssh", id: ssh, op: "security" });
  assert.equal(matchNetworkSecurityRoute("POST", `/api/devices/${dev}/network`), null);
  assert.equal(matchNetworkSecurityRoute("GET", `/api/devices/${dev}/network/x`), null);
  assert.equal(matchNetworkSecurityRoute("GET", `/api/devices/not-a-uuid/security`), null);
  assert.equal(matchNetworkSecurityRoute("GET", `/api/ssh-targets/ssh-xyz/security`), null);
});

test("the tools are read-only everywhere and run on SSH targets", () => {
  for (const kind of NETWORK_SECURITY_KINDS) {
    assert.equal(actionRisk(kind), "low", kind);
    assert.deepEqual(parseAgentAction({ kind }), { kind });
    assert.throws(() => parseAgentAction({ kind, extra: 1 }));
    assert.equal(toolAnnotations(kind).readOnlyHint, true, kind);
    assert.ok((SSH_TARGET_TOOLS as readonly string[]).includes(kind), kind);
    assert.ok(!SSH_CHANGE_TOOLS.has(kind), kind);
  }
});

test("center tokens may read them", () => {
  assert.equal(centerMayAccess("GET", `/api/devices/${dev}/network`), true);
  assert.equal(centerMayAccess("GET", `/api/ssh-targets/${ssh}/security`), true);
  assert.equal(centerMayAccess("POST", `/api/devices/${dev}/security`), false);
});

test("details are masked and cut", () => {
  const long = "x".repeat(400);
  const out = maskSummary({ checks: [{ id: "a", status: "ok", title: "T", detail: "token=abc\nnext" }, { id: "b", status: "ok", title: "T", detail: long }], generatedAt: "t" },
    (s) => s.replace("abc", "[REDACTED]")) as any;
  assert.equal(out.checks[0].detail, "token=[REDACTED] next");
  assert.equal([...out.checks[1].detail].length, 301);
  assert.equal(out.generatedAt, "t");
  assert.equal(clipDetail("  a\tb "), "a b");
});

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-12T12:00:00Z");
const row = (name: string, kind: string, target: string, days: number | null, warn = 14): TlsCheckRow => ({
  name, kind, target, tls_warn_days: warn, enabled: true,
  tls_expires_at: days === null ? null : new Date(NOW + days * DAY - 1000),
});

test("tls_certificates comes from the endpoint checks of this machine's host", () => {
  assert.equal(endpointHost("http", "https://web1.example.com/health"), "web1.example.com");
  assert.equal(endpointHost("tls", "web1.example.com:8443"), "web1.example.com");
  assert.equal(endpointHost("tls", "[fe80::1]:443"), "fe80::1");
  assert.equal(hostMatches("web1.example.com", ["web1"]), true);
  assert.equal(hostMatches("WEB1.example.com.", ["", "web1.example.com"]), true);
  assert.equal(hostMatches("web10.example.com", ["web1"]), false);
  const rows = [
    row("Site", "http", "https://web1.example.com/", 45),
    row("API", "tls", "web1.example.com:8443", 10),
    row("Plain http", "http", "http://web1.example.com/", 1),
    row("Other", "tls", "db.example.com:443", 1),
  ];
  const c = tlsCertificatesCheck(rows, ["web1", "web1.internal"], NOW)!;
  assert.equal(c.id, "tls_certificates");
  assert.equal(c.status, "warn");
  assert.equal(c.detail, "API: 10 days left; Site: 45 days left");
  assert.equal(tlsCertificatesCheck([row("x", "tls", "web1:443", 2)], ["web1"], NOW)!.status, "critical");
  assert.equal(tlsCertificatesCheck([row("x", "tls", "web1:443", -3)], ["web1"], NOW)!.detail, "x: expired");
  assert.equal(tlsCertificatesCheck([row("x", "tls", "web1:443", 90)], ["web1"], NOW)!.status, "ok");
  assert.equal(tlsCertificatesCheck([row("x", "tls", "web1:443", null)], ["web1"], NOW)!.status, "unknown");
  assert.equal(tlsCertificatesCheck(rows, ["mail"], NOW), null);
});

function deviceDeps(over: Partial<DeviceDeps> = {}): DeviceDeps {
  return {
    device: async () => ({ name: "web1", hostname: "web1.example.com", capabilities: [NETWORK_SECURITY_CAPABILITY] }),
    isOnline: async () => true,
    hasCapability: (caps, cap) => Array.isArray(caps) && caps.includes(cap),
    request: async (kind) => {
      if (kind === "listening_ports") return { ports: [{ proto: "tcp", address: "0.0.0.0", port: 22, exposed: true, pid: 1, process: "sshd", user: "root" }], partial: false };
      if (kind === "firewall_status") throw new Error("firewall read failed");
      return { checks: [{ id: "firewall", status: "warn", title: "Firewall", detail: "secret=hunter2" }], generatedAt: "2026-12-12T12:00:00Z" };
    },
    tlsRows: async () => [row("Site", "http", "https://web1.example.com/", 2)],
    mask: (s) => s.replace("hunter2", "[REDACTED]"),
    redactError: (e) => (e instanceof Error ? e.message : String(e)),
    ...over,
  };
}

test("device: network reads both halves, one failing becomes {error}", async () => {
  const r = await deviceNetworkSecurity("network", deviceDeps());
  assert.equal(r.status, 200);
  const body = r.body as any;
  assert.equal(body.ports.ports[0].port, 22);
  assert.deepEqual(body.firewall, { error: "firewall read failed" });
});

test("device: security adds tls_certificates and masks", async () => {
  const r = await deviceNetworkSecurity("security", deviceDeps());
  const body = r.body as any;
  assert.equal(r.status, 200);
  assert.deepEqual(body.checks.map((c: any) => c.id), ["firewall", "tls_certificates"]);
  assert.equal(body.checks[0].detail, "secret=[REDACTED]");
  assert.equal(body.checks[1].status, "critical");
  const noTls = await deviceNetworkSecurity("security", deviceDeps({ tlsRows: async () => { throw new Error("db"); } }));
  assert.deepEqual((noTls.body as any).checks.map((c: any) => c.id), ["firewall"]);
});

test("device: not found, offline, old agent, failed read", async () => {
  assert.deepEqual(await deviceNetworkSecurity("network", deviceDeps({ device: async () => null })), { status: 404, body: { error: "device_not_found" } });
  assert.deepEqual(await deviceNetworkSecurity("security", deviceDeps({ isOnline: async () => false })), { status: 409, body: { error: "device_offline" } });
  const old = await deviceNetworkSecurity("network", deviceDeps({ device: async () => ({ name: "x", hostname: "", capabilities: ["machine-power"] }) }));
  assert.equal(old.status, 422);
  assert.equal((old.body as any).error, "agent_update_required");
  const broken = await deviceNetworkSecurity("security", deviceDeps({ request: async () => { throw new Error("boom"); } }));
  assert.deepEqual(broken, { status: 422, body: { ok: false, error: "boom" } });
});

function sshDeps(answer: (tool: string) => { data: unknown; isError: boolean }, over: Partial<SshDeps> = {}): SshDeps {
  return {
    targetName: async () => "web1",
    call: async (tool) => answer(tool),
    tlsRows: async () => [],
    mask: (s) => s,
    ...over,
  };
}

test("ssh: halves, target-level errors and the summary", async () => {
  const net = await sshNetworkSecurity("network", sshDeps((tool) => tool === "listening_ports"
    ? { data: { ports: [], partial: true, note: "run as root to see all processes" }, isError: false }
    : { data: { error: "server_error", message: "firewall failed" }, isError: true }));
  assert.equal(net.status, 200);
  assert.deepEqual((net.body as any).firewall, { error: "firewall failed" });
  assert.equal((net.body as any).ports.partial, true);
  const offline = await sshNetworkSecurity("network", sshDeps(() => ({ data: { error: "connector_offline", message: "off" }, isError: true })));
  assert.equal(offline.status, 409);
  assert.equal((offline.body as any).code, "connector_offline");
  const missing = await sshNetworkSecurity("security", sshDeps(() => ({ data: { error: "target_not_found", message: "no" }, isError: true })));
  assert.equal(missing.status, 404);
  const sum = await sshNetworkSecurity("security", sshDeps(() => ({ data: { checks: [], generatedAt: "t" }, isError: false }),
    { tlsRows: async () => [row("Site", "tls", "web1:443", 100)] }));
  assert.deepEqual((sum.body as any).checks.map((c: any) => [c.id, c.status]), [["tls_certificates", "ok"]]);
});
