// Fleet view for the apps: live health of every device in the account
// (İzleme screen) and remote agent updates (Güncelle button).
//
// Health: one read-only health_snapshot per online device, in parallel,
// trimmed to the numbers a dashboard card needs. Not audited (the apps poll
// it every few seconds while the screen is open); cached briefly per
// account so several open apps share one round of requests.
//
// Updates have two routes:
// - "installer": a Linux server running the agent as a systemd service with
//   root allowed by the machine owner. The gateway starts the official
//   installer in its own transient systemd unit (systemd-run), so the
//   agent's restart does not cut the update off. The installer verifies
//   the package checksum and keeps the device identity and root setting.
// - "app": the agent belongs to a WECOMMANDER desktop app (Windows, macOS,
//   Linux tray). The gateway records the request on the device; the app on
//   that computer sees it in /api/devices and installs its own update. The
//   request clears itself when the device reconnects with a new version.
// - "needs_root": a standalone Linux agent without root; the machine owner
//   has to run the installer there (or allow root once).

import type { AgentAction } from "./protocol.js";
import { offlineTooLong, updateProgress, updateWaitsForDevice, type UpdateProgress, type UpdateRow } from "./device-update.js";
import { supersededBy } from "./device-identity.js";
import { presenceFields, type DeviceState, type PresenceRow, type PresenceView } from "./device-presence.js";
import type { PowerView } from "./machine-power.js";

export type FleetDeviceRow = {
  id: string;
  name: string;
  platform: string | null;
  agent_version: string | null;
  capabilities: unknown;
  root_capable: boolean;
  last_seen_at?: Date | string | null;
  /** P6b: "ok" | "corrupt" from the agent's hello (null: older agent). */
  operation_journal?: string | null;
  /** For `supersededBy` (device-identity.ts); optional for callers that do not need it. */
  hostname?: string | null;
  created_at?: Date | string | null;
  machine_key?: string | null;
} & Partial<UpdateRow> & PresenceRow;

export type FleetHealth = {
  cpuPercent: number | null;
  memoryPercent: number | null;
  memoryTotalBytes: number | null;
  diskPercent: number | null;
  diskMount: string | null;
  diskTotalBytes: number | null;
  diskAvailableBytes: number | null;
  networkReceivedBytes: number | null;
  networkTransmittedBytes: number | null;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  cpuCount: number | null;
  swapPercent: number | null;
  swapTotalBytes: number | null;
  /** Receive + transmit errors of the real interfaces since they came up. */
  networkErrors: number | null;
  /** Up to 4 addresses of the real interfaces (no loopback, no link-local). */
  addresses: string[];
  hostname: string | null;
  /** Operating system name and version as the agent reads it, e.g. "Linux 24.04 Ubuntu". */
  osVersion: string | null;
  uptimeSeconds: number | null;
  /** This boot's id (Linux agents and SSH servers): another one means it restarted. */
  bootId: string | null;
  /** When this boot started (ISO). */
  bootTime: string | null;
  processCount: number | null;
  observedAt: string | null;
  /** Graphics cards (P5d): NVIDIA through nvidia-smi, AMD through sysfs; [] when none or unknown (older agents too). At most 16. */
  gpus: FleetGpu[];
  /** The hottest CPU sensor in °C (Linux agents and SSH servers); null when unknown. */
  temperatures: { cpuC: number | null };
};

export type GpuVendor = "nvidia" | "amd" | "intel" | "apple" | "other";
export type FleetGpu = {
  index: number;
  name: string;
  vendor: GpuVendor;
  /** Percent busy, 0-100. */
  utilization: number | null;
  memoryUsedMb: number | null;
  memoryTotalMb: number | null;
  temperatureC: number | null;
  powerW: number | null;
};

export type FleetItem = {
  /** agent: a device with the WECOMMANDER agent; ssh: a saved SSH server shared through the person's computer. */
  kind: "agent" | "ssh";
  id: string;
  name: string;
  platform: string | null;
  agentVersion: string | null;
  online: boolean;
  /**
   * online: answered just now; unresponsive: connected but the snapshot
   * failed or timed out; offline: not connected.
   */
  status: "online" | "unresponsive" | "offline";
  /** Last WebSocket ping round trip in ms (null when unknown). */
  rttMs: number | null;
  lastSeenAt: string | null;
  /**
   * The agent refuses a reused PID when ending a process (Süreçler →
   * Sonlandır). False on older agents: the apps disable the button and ask
   * for an agent update, and the gateway refuses the request.
   */
  canEndProcesses: boolean;
  /**
   * P6b: the agent's operation journal ("corrupt": high-risk actions are
   * refused until a person resets it, POST /api/devices/:id/operation-journal/reset).
   * Absent for older agents and SSH servers.
   */
  operationJournal?: "ok" | "corrupt";
  /**
   * The machine can be restarted or shut down from the apps (Yeniden
   * başlat / Kapat): an agent that supports machine_power, or an SSH server
   * not shared read-only. The apps also need the admin role.
   */
  canPower: boolean;
  /** The latest restart or shutdown from WECOMMANDER while it matters (machine-power.ts cardPower). */
  powerOperation: PowerView | null;
  health: FleetHealth | null;
  error: string | null;
  update: UpdateProgress | null;
  /**
   * Agent only: an update request waits for this device, offline for more
   * than 10 minutes ("Çevrimdışı — güncelleme bağlanınca yapılacak"; no bar).
   */
  updateOffline?: boolean;
  /**
   * Agent only: this is an old record of a machine that enrolled again (the
   * newer record's id); the apps offer "Eski kaydı kaldır". Null otherwise.
   */
  supersededBy?: string | null;
  /** ssh only: the computer (WECOMMANDER app) that reaches this server. */
  via?: string | null;
  /**
   * Agent only (device-presence.ts): "online" (connected), "booted" (on, no
   * one signed in: a fresh report from the Windows helper) or "offline".
   * `status` keeps its meaning for older apps.
   */
  state?: DeviceState;
  /** Agent only: the helper's report while "booted", else null. */
  presence?: PresenceView | null;
};

export type UpdateVia = "installer" | "app" | "needs_root";

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function capabilityList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** Whether the device's last hello advertised this capability. */
export function hasCapability(value: unknown, capability: string): boolean {
  return capabilityList(value).includes(capability);
}

export const MAX_GPUS = 16;
const GPU_VENDORS: readonly GpuVendor[] = ["nvidia", "amd", "intel", "apple", "other"];

/** The machine's `gpus`, checked and bounded (whatever an agent sends). */
export function gpusOf(raw: unknown): FleetGpu[] {
  if (!Array.isArray(raw)) return [];
  const out: FleetGpu[] = [];
  const range = (v: unknown, min: number, max: number) => { const n = num(v); return n !== null && n >= min && n <= max ? n : null; };
  for (const g of raw) {
    if (!g || typeof g !== "object") continue;
    const index = num(g.index);
    if (index === null || index < 0 || !Number.isInteger(index)) continue;
    const name = typeof g.name === "string" ? g.name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120) : "";
    out.push({
      index,
      name: name || "GPU",
      vendor: GPU_VENDORS.includes(g.vendor) ? g.vendor : "other",
      utilization: range(g.utilization, 0, 100),
      memoryUsedMb: range(g.memoryUsedMb, 0, 1e9),
      memoryTotalMb: range(g.memoryTotalMb, 0, 1e9),
      temperatureC: range(g.temperatureC, -50, 200),
      powerW: range(g.powerW, 0, 1e5),
    });
    if (out.length >= MAX_GPUS) break;
  }
  return out;
}

/** The machine's `temperatures`, checked. */
export function temperaturesOf(raw: unknown): { cpuC: number | null } {
  const cpu = num((raw as { cpuC?: unknown } | null | undefined)?.cpuC);
  return { cpuC: cpu !== null && cpu >= -50 && cpu <= 200 ? cpu : null };
}

/** The sampler's GPU and CPU temperature numbers from one health reading. */
export function hardwareMetrics(h: Pick<FleetHealth, "gpus" | "temperatures"> | null | undefined) {
  const gpus = h?.gpus ?? [];
  const max = (values: Array<number | null>) => {
    const v = values.filter((x): x is number => x !== null);
    return v.length ? Math.max(...v) : null;
  };
  return {
    gpuTempMax: max(gpus.map((g) => g.temperatureC)),
    gpuUtilMax: max(gpus.map((g) => g.utilization)),
    gpuMemPct: max(gpus.map((g) => g.memoryUsedMb !== null && g.memoryTotalMb
      ? Math.round((g.memoryUsedMb / g.memoryTotalMb) * 1000) / 10 : null)),
    cpuTemp: h?.temperatures?.cpuC ?? null,
  };
}

const VIRTUAL_NET = /^(lo|lo0|loopback.*|container\/virtual interfaces)$/i;

/** The dashboard numbers from a health_snapshot reply. */
export function summarizeHealth(raw: unknown): FleetHealth {
  const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const cpu = s.cpu ?? {};
  const memory = s.memory ?? {};
  const disks: any[] = Array.isArray(s.disks) ? s.disks : [];
  const network: any[] = Array.isArray(s.network) ? s.network : [];
  // The system disk: "/" on Linux and macOS, C:\ on Windows; else the fullest real disk.
  const real = disks.filter((d) => num(d?.totalBytes) && (d.totalBytes as number) >= 1_000_000_000);
  const system = real.find((d) => d.mount === "/" || /^[Cc]:\\?$/.test(String(d.mount ?? "")))
    ?? [...real].sort((a, b) => (num(b.usedPercent) ?? 0) - (num(a.usedPercent) ?? 0))[0];
  let rx = 0, tx = 0, anyNet = false, errors = 0, anyErrors = false;
  const addresses: string[] = [];
  for (const n of network) {
    if (VIRTUAL_NET.test(String(n?.name ?? ""))) continue;
    const r = num(n?.receivedBytes), t = num(n?.transmittedBytes);
    if (Array.isArray(n?.addresses)) {
      for (const a of n.addresses) {
        if (typeof a === "string" && a.length <= 45 && addresses.length < 4 && !addresses.includes(a)) addresses.push(a);
      }
    }
    const re = num(n?.receiveErrors), te = num(n?.transmitErrors);
    if (re !== null || te !== null) {
      anyErrors = true;
      errors += (re ?? 0) + (te ?? 0);
    }
    if (r === null && t === null) continue;
    anyNet = true;
    rx += r ?? 0;
    tx += t ?? 0;
  }
  const swapTotal = num(memory.swapTotalBytes), swapUsed = num(memory.swapUsedBytes);
  return {
    cpuPercent: num(cpu.usagePercent),
    memoryPercent: num(memory.usedPercent),
    memoryTotalBytes: num(memory.totalBytes),
    diskPercent: system ? num(system.usedPercent) : null,
    diskMount: system && typeof system.mount === "string" ? system.mount.slice(0, 200) : null,
    diskTotalBytes: system ? num(system.totalBytes) : null,
    diskAvailableBytes: system ? num(system.availableBytes) : null,
    networkReceivedBytes: anyNet ? rx : null,
    networkTransmittedBytes: anyNet ? tx : null,
    load1: num(cpu.loadAverage?.one),
    load5: num(cpu.loadAverage?.five),
    load15: num(cpu.loadAverage?.fifteen),
    cpuCount: num(cpu.count),
    swapPercent: swapTotal && swapUsed !== null ? Math.round((swapUsed / swapTotal) * 1000) / 10 : null,
    swapTotalBytes: swapTotal,
    networkErrors: anyErrors ? errors : null,
    addresses,
    hostname: typeof s.hostname === "string" ? s.hostname.slice(0, 255) : null,
    osVersion: typeof s.os === "string" && s.os.trim() ? s.os.trim().slice(0, 120) : null,
    uptimeSeconds: num(s.uptimeSeconds),
    bootId: bootIdOf(s.bootId),
    bootTime: bootIso(s.bootTime),
    processCount: num(s.processCount),
    observedAt: typeof s.observedAt === "string" ? s.observedAt.slice(0, 40) : null,
    gpus: gpusOf(s.gpus),
    temperatures: temperaturesOf(s.temperatures),
  };
}

export type FleetDeps = {
  devices(organizationId: string): Promise<FleetDeviceRow[]>;
  online(ids: string[]): Promise<Set<string>>;
  rttMs?(id: string): number | null;
  snapshot(deviceId: string, signal: AbortSignal): Promise<unknown>;
  now(): number;
  /** Bounds how many devices are asked at once (the alert sampler's global limit). */
  limit?<T>(run: () => Promise<T>): Promise<T>;
};

const CACHE_MS = 4_000;
const SNAPSHOT_TIMEOUT_MS = 8_000;
const cache = new Map<string, { at: number; value: Promise<FleetItem[]> }>();

function bootIso(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return new Date(value * 1000).toISOString();
  if (typeof value === "string" && value.trim()) {
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  return null;
}

function bootIdOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 64) : null;
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function shortError(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  if (/abort|cancel/i.test(text)) return "timeout";
  if (/offline/i.test(text)) return "offline";
  return text.replace(/[\r\n]+/g, " ").slice(0, 160);
}

/** One uncached round over the workspace's devices (the alert sampler calls it without an HTTP request). */
export async function collectFleet(organizationId: string, deps: FleetDeps): Promise<FleetItem[]> {
  const rows = await deps.devices(organizationId);
  const online = await deps.online(rows.map((r) => r.id));
  const now = deps.now();
  const superseded = supersededBy(rows, online, now);
  return Promise.all(rows.map(async (row): Promise<FleetItem> => {
    const stored: UpdateRow = {
      update_stage: row.update_stage ?? null, update_percent: row.update_percent ?? null,
      update_message: row.update_message ?? null, update_started_at: row.update_started_at ?? null,
      update_progress_at: row.update_progress_at ?? null, update_from_version: row.update_from_version ?? null,
      agent_version: row.agent_version,
    };
    const offlineLong = offlineTooLong(online.has(row.id), row.last_seen_at, now);
    const base = {
      kind: "agent" as const,
      id: row.id, name: row.name, platform: row.platform, agentVersion: row.agent_version,
      online: online.has(row.id),
      rttMs: online.has(row.id) ? deps.rttMs?.(row.id) ?? null : null,
      lastSeenAt: isoOrNull(row.last_seen_at),
      canEndProcesses: hasCapability(row.capabilities, "process-kill-start-time"),
      canPower: hasCapability(row.capabilities, "machine-power"),
      ...(row.operation_journal === "ok" || row.operation_journal === "corrupt"
        ? { operationJournal: row.operation_journal as "ok" | "corrupt" } : {}),
      powerOperation: null,
      update: updateProgress(stored, now, offlineLong),
      updateOffline: updateWaitsForDevice(stored, offlineLong, now),
      supersededBy: superseded.get(row.id) ?? null,
      ...presenceFields(online.has(row.id), row, now),
    };
    if (!base.online) return { ...base, status: "offline", health: null, error: null };
    const ask = async (): Promise<FleetItem> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), SNAPSHOT_TIMEOUT_MS);
      try {
        const data = await deps.snapshot(row.id, controller.signal);
        return { ...base, status: "online", health: summarizeHealth(data), error: null };
      } catch (error) {
        return { ...base, status: "unresponsive", health: null, error: shortError(error) };
      } finally {
        clearTimeout(timer);
      }
    };
    return deps.limit ? deps.limit(ask) : ask();
  }));
}

/** Live health of every (not revoked) device in the account. */
export function fleetHealth(organizationId: string, deps: FleetDeps): Promise<FleetItem[]> {
  const now = deps.now();
  for (const [key, entry] of cache) if (now - entry.at > 60_000) cache.delete(key);
  const hit = cache.get(organizationId);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  const value = collectFleet(organizationId, deps);
  cache.set(organizationId, { at: now, value });
  value.catch(() => cache.delete(organizationId));
  return value;
}

export function resetFleetCache() {
  cache.clear();
  sshCache.clear();
}

/** The dashboard numbers from a server_overview reply (an SSH server, via the person's computer). */
export function summarizeOverview(raw: unknown, observedAt: string): FleetHealth {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const kb = (v: unknown) => { const n = num(v); return n === null ? null : n * 1024; };
  const memTotal = kb(o.memTotalKb), memAvail = kb(o.memAvailableKb);
  const swapTotal = kb(o.swapTotalKb), swapFree = kb(o.swapFreeKb);
  const disks: any[] = Array.isArray(o.disks) ? o.disks : [];
  const real = disks.filter((d) => (num(d?.sizeKb) ?? 0) * 1024 >= 1_000_000_000);
  const pct = (d: any) => { const size = num(d?.sizeKb), used = num(d?.usedKb);
    return size && used !== null ? Math.round((used / size) * 1000) / 10 : null; };
  const system = real.find((d) => d.mount === "/") ?? [...real].sort((a, b) => (pct(b) ?? 0) - (pct(a) ?? 0))[0];
  const load: unknown[] = Array.isArray(o.load) ? o.load : [];
  const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
  return {
    cpuPercent: num(o.cpuPercent),
    memoryPercent: memTotal && memAvail !== null ? Math.round(((memTotal - memAvail) / memTotal) * 1000) / 10 : null,
    memoryTotalBytes: memTotal,
    diskPercent: system ? pct(system) : null,
    diskMount: system && typeof system.mount === "string" ? system.mount.slice(0, 200) : null,
    diskTotalBytes: system ? kb(system.sizeKb) : null,
    diskAvailableBytes: system ? kb(system.availKb) : null,
    networkReceivedBytes: null,
    networkTransmittedBytes: null,
    load1: num(load[0]),
    load5: num(load[1]),
    load15: num(load[2]),
    cpuCount: num(o.cpus) || null,
    swapPercent: swapTotal && swapFree !== null ? Math.round(((swapTotal - swapFree) / swapTotal) * 1000) / 10 : null,
    swapTotalBytes: swapTotal,
    networkErrors: null,
    addresses: [],
    hostname: text(o.hostname, 255),
    osVersion: text(o.os, 120),
    uptimeSeconds: num(o.uptimeSecs),
    bootId: bootIdOf(o.bootId),
    bootTime: bootIso(o.bootTime),
    processCount: num(o.processes),
    observedAt,
    gpus: gpusOf(o.gpus),
    temperatures: temperaturesOf(o.temperatures),
  };
}

export type SshFleetTarget = { target_id: string; name: string; center_name: string; online: boolean;
  /** readonly or approval: a read-only server cannot be restarted from the apps. */
  preset?: string };

export type SshFleetDeps = {
  /** The SSH servers this person shared through their own computers (personal). */
  targets(): Promise<SshFleetTarget[]>;
  /** server_overview on that server, through the person's computer. */
  overview(targetId: string): Promise<{ ok: true; data: unknown } | { ok: false; error: string }>;
  now(): number;
  limit?<T>(run: () => Promise<T>): Promise<T>;
};

// An overview runs a script over SSH from the person's computer: read every
// 30 s at most, whoever asks, and never two at once for the same person.
const SSH_CACHE_MS = 30_000;
const sshCache = new Map<string, { at: number; value: Promise<FleetItem[]> }>();

/** One uncached round over the person's shared SSH servers. */
export async function collectSshFleet(deps: SshFleetDeps): Promise<FleetItem[]> {
  const targets = await deps.targets();
  return Promise.all(targets.map(async (t): Promise<FleetItem> => {
    const base = {
      kind: "ssh" as const, id: t.target_id, name: t.name, platform: "linux", agentVersion: null,
      online: t.online, rttMs: null, lastSeenAt: null, canEndProcesses: false,
      canPower: t.preset !== undefined && t.preset !== "readonly", powerOperation: null, update: null, via: t.center_name,
    };
    if (!t.online) return { ...base, status: "offline", health: null, error: "connector_offline" };
    const read = () => deps.overview(t.target_id).catch((e) => ({ ok: false as const, error: shortError(e) }));
    const reply = await (deps.limit ? deps.limit(read) : read());
    if (!reply.ok) return { ...base, status: "unresponsive", health: null, error: shortError(reply.error) };
    return { ...base, status: "online", health: summarizeOverview(reply.data, new Date(deps.now()).toISOString()), error: null };
  }));
}

/** Live health of the person's shared SSH servers (cached per person for 30 s). */
export function sshFleetHealth(personKey: string, deps: SshFleetDeps): Promise<FleetItem[]> {
  const now = deps.now();
  for (const [key, entry] of sshCache) if (now - entry.at > 5 * 60_000) sshCache.delete(key);
  const hit = sshCache.get(personKey);
  if (hit && now - hit.at < SSH_CACHE_MS) return hit.value;
  const value = collectSshFleet(deps);
  sshCache.set(personKey, { at: now, value });
  value.catch(() => sshCache.delete(personKey));
  return value;
}

/** The build number of an agent version ("1.0.2146" → 2146, "0.1.2052" → 2052). */
export function agentBuild(version: string | null | undefined): number | null {
  const match = /(\d+)\s*$/.exec(version ?? "");
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : null;
}

/** The build of the newest published release tag ("ubuntu-preview-2146" → 2146). */
export function releaseBuild(tag: string | null | undefined): number | null {
  const match = /^ubuntu-preview-(\d+)$/.exec(tag ?? "");
  return match ? Number(match[1]) : null;
}

export function updateAvailable(version: string | null | undefined, latest: number | null): boolean | null {
  const build = agentBuild(version);
  if (build === null || latest === null) return null;
  return build < latest;
}

/** How this device's agent can be updated from the apps. */
export function updateVia(row: Pick<FleetDeviceRow, "platform" | "capabilities" | "root_capable">): UpdateVia {
  const caps = capabilityList(row.capabilities);
  if (caps.includes("app-managed")) return "app";
  if (row.platform === "linux") return row.root_capable ? "installer" : "needs_root";
  return "app";
}

/** The fixed command that updates a Linux agent: the official installer, detached from the agent's service. */
export function installerCommand(baseUrl: string, now: number): string {
  let origin = "https://wecommander.app";
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol === "https:" && /^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(parsed.host)) origin = parsed.origin;
  } catch {
    // keep the default
  }
  const unit = `wecommander-agent-update-${Math.floor(now / 1000)}`;
  const script = "/run/wecommander-agent-update.sh";
  const inner = `curl --proto =https --tlsv1.2 --fail --silent --show-error --max-time 120 ` +
    `-o ${script} ${origin}/install/ubuntu.sh && exec bash ${script}`;
  return `systemd-run --quiet --collect --unit=${unit} /bin/bash -c '${inner}'`;
}

export function installerAction(baseUrl: string, now: number): AgentAction {
  return { kind: "process_exec", command: installerCommand(baseUrl, now), timeoutMs: 30_000, runAs: "root" };
}
