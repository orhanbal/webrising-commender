// Minimum app version (En düşük sürüm).
//
// The platform admin sets, in the console, the lowest agent build that may
// stay in use: one number for Windows and Linux (ubuntu-preview-N) and one
// for macOS (macos-preview-N). Every few minutes the gateway starts the
// usual remote update (the same one as the Güncelle button) on each online
// device below it, so nobody has to press anything. The apps also get
// `update_required` in the device list: a newer app installs such an update
// at once, even while the computer is in use or a terminal is open.
// Raising the minimum asks every device below it again at once, even one
// that was asked within the last six hours.
//
// Not covered: Microsoft Store copies (the Store updates them), Linux agents
// installed without root (they need the installer run by hand), devices that
// are offline (they are picked up when they come back), and a minimum above
// the newest published release (nothing to update to yet).

import { agentBuild, updateVia, type UpdateVia } from "./fleet.js";

export const MIN_VERSION_KEY = "min_agent_build";
/** How often the gateway looks for devices below the minimum. */
export const ENFORCE_INTERVAL_MS = 5 * 60_000;
/** A device that was asked is not asked again sooner than this. */
export const RETRY_AFTER_MS = 6 * 60 * 60_000;
/** At most this many updates are started per round. */
export const MAX_PER_ROUND = 25;

export type MinVersion = { build: number | null; macBuild: number | null; setAt?: number | null };

const positive = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;

export function parseMinVersion(value: unknown): MinVersion {
  const object = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  return { build: positive(object.build), macBuild: positive(object.macBuild) };
}

type DeviceRow = {
  id: string;
  platform: string | null;
  agent_version: string | null;
  capabilities?: unknown;
  root_capable?: boolean | null;
  app_store?: boolean | null;
  update_stage?: string | null;
  update_requested_at?: Date | string | null;
};

const isMac = (platform: string | null) => platform === "macos" || platform === "darwin";

/** The minimum that applies to this device's platform, or null. */
export function minimumFor(platform: string | null, min: MinVersion): number | null {
  return isMac(platform) ? min.macBuild : min.build;
}

/** True when the device's agent is older than the minimum for its platform. */
export function updateRequired(row: Pick<DeviceRow, "platform" | "agent_version" | "app_store">, min: MinVersion): boolean {
  if (row.app_store) return false;
  const floor = minimumFor(row.platform, min);
  const build = agentBuild(row.agent_version);
  return floor !== null && build !== null && build < floor;
}

const RUNNING = new Set(["waiting_app", "starting", "downloading", "installing", "restarting"]);

/** Whether this round should start an update on the device. */
export function shouldEnforce(
  row: DeviceRow,
  min: MinVersion,
  latest: { build: number | null; macBuild: number | null },
  online: boolean,
  now: number,
): boolean {
  if (!online || !updateRequired(row, min)) return false;
  // Nothing newer than the minimum is published yet for this platform.
  const newest = isMac(row.platform) ? latest.macBuild : latest.build;
  const floor = minimumFor(row.platform, min)!;
  if (newest === null || newest < floor) return false;
  const via: UpdateVia = updateVia(row as Parameters<typeof updateVia>[0]);
  if (via === "needs_root") return false;
  if (row.update_stage && RUNNING.has(row.update_stage)) return false;
  if (row.update_requested_at) {
    const at = new Date(row.update_requested_at).getTime();
    // Asked lately, and not since the admin last changed the minimum.
    const changedSince = typeof min.setAt === "number" && at < min.setAt;
    if (Number.isFinite(at) && now - at < RETRY_AFTER_MS && !changedSince) return false;
  }
  return true;
}

export type EnforceDeps = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }>;
  onlineStatuses: (ids: string[]) => Promise<Set<string>>;
  latest: () => { build: number | null; macBuild: number | null };
  start: (device: Record<string, any>) => Promise<{ status: number }>;
  now?: () => number;
};

export async function readMinVersion(query: EnforceDeps["query"]): Promise<MinVersion> {
  const row = await query("select value,updated_at from platform_settings where key=$1", [MIN_VERSION_KEY]);
  const setAt = row.rows[0]?.updated_at ? new Date(row.rows[0].updated_at).getTime() : null;
  return { ...parseMinVersion(row.rows[0]?.value), setAt: Number.isFinite(setAt) ? setAt : null };
}

/** One round: starts the update on each online device below the minimum. Returns how many were started. */
export async function enforceMinimumVersion(deps: EnforceDeps, updateColumns: string): Promise<number> {
  const min = await readMinVersion(deps.query);
  if (min.build === null && min.macBuild === null) return 0;
  const latest = deps.latest();
  const rows = (await deps.query(
    `select id,name,organization_id,platform,agent_version,capabilities,root_capable,app_store,
            update_requested_at,${updateColumns}
       from devices
      where revoked_at is null and coalesce(app_store,false)=false
        and last_seen_at > now() - interval '15 minutes'`,
  )).rows as Array<DeviceRow & Record<string, any>>;
  const candidates = rows.filter((row) => updateRequired(row, min));
  if (candidates.length === 0) return 0;
  const online = await deps.onlineStatuses(candidates.map((row) => row.id));
  const now = (deps.now ?? Date.now)();
  let started = 0;
  for (const row of candidates) {
    if (started >= MAX_PER_ROUND) break;
    if (!shouldEnforce(row, min, latest, online.has(row.id), now)) continue;
    const reply = await deps.start(row).catch(() => ({ status: 500 }));
    if (reply.status === 200) started += 1;
  }
  return started;
}
