// Progress of a remote agent update, per device, for the progress bar under
// each machine in the apps.
//
// Stages (percent shown in the apps):
//   waiting_app  5   the request waits for the desktop app on that computer
//   starting     5   the gateway is starting the Linux installer
//   downloading  10–60  the app reports its download (percent from the app)
//   installing   30–85  the installer / app is putting the new version in place
//   restarting   85   the agent disconnected to restart
//   done         100  the agent came back with a different version
//   failed       –    with a reason (message)
//
// Timeouts are applied when read: an app that never answers within 3 min
// ("app_not_responding": the app on that computer is too old or closed), and
// any update still running after 15 min ("timeout"). A finished update shows
// for 2 min (the apps show it as a short note, no bar); a failed one for 30 min.
//
// A device offline for more than 10 minutes never shows a running stage (no
// "waiting for the app" bar that can never move): `update` is null and the
// listings set `updateOffline` while a request made in the last day waits
// for the device ("Çevrimdışı — güncelleme bağlanınca yapılacak"). When the
// device connects again, its hello restarts the wait (relay.ts), so the app
// on that computer picks the request up.

import { publishLive } from "./live-activity.js";

export type UpdateStage =
  | "waiting_app" | "starting" | "downloading" | "installing" | "restarting" | "done" | "failed";

export type UpdateRow = {
  update_stage: string | null;
  update_percent: number | null;
  update_message: string | null;
  update_started_at: Date | string | null;
  update_progress_at: Date | string | null;
  update_from_version: string | null;
  agent_version?: string | null;
};

export type UpdateProgress = {
  stage: UpdateStage;
  percent: number | null;
  message: string | null;
  startedAt: string;
  updatedAt: string;
  fromVersion: string | null;
  toVersion: string | null;
};

export const APP_STAGES = new Set(["downloading", "installing", "restarting", "failed"]);
const ACTIVE = new Set(["waiting_app", "starting", "downloading", "installing", "restarting"]);
const STAGES = new Set([...ACTIVE, "done", "failed"]);

const APP_WAIT_MS = 3 * 60_000;
const RUN_LIMIT_MS = 15 * 60_000;
const SHOW_DONE_MS = 2 * 60_000;
const SHOW_FAILED_MS = 30 * 60_000;
/** Offline longer than this: no running stage is shown (see `offlineTooLong`). */
export const OFFLINE_UPDATE_MS = 10 * 60_000;
/** A request older than this is not carried over to the device's next connection. */
export const OFFLINE_REQUEST_KEEP_MS = 24 * 60 * 60_000;

function ms(value: Date | string | null | undefined) {
  if (!value) return null;
  const t = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

/** Not connected, and last seen (or never seen) more than `OFFLINE_UPDATE_MS` ago. */
export function offlineTooLong(online: boolean, lastSeenAt: Date | string | null | undefined, now = Date.now()) {
  if (online) return false;
  const seen = ms(lastSeenAt);
  return seen === null || now - seen > OFFLINE_UPDATE_MS;
}

/**
 * True when the apps should say "Çevrimdışı — güncelleme bağlanınca yapılacak":
 * the device has been offline too long and an update request from an app
 * (waiting_app) made in the last day waits for it.
 */
export function updateWaitsForDevice(row: UpdateRow, offlineLong: boolean, now = Date.now()) {
  if (!offlineLong || row.update_stage !== "waiting_app") return false;
  const started = ms(row.update_started_at);
  return started !== null && now - started <= OFFLINE_REQUEST_KEEP_MS;
}

/**
 * What the apps show for this device's update, or null when there is nothing to show.
 * `offlineLong` (see offlineTooLong): a running stage is not shown at all.
 */
export function updateProgress(row: UpdateRow, now = Date.now(), offlineLong = false): UpdateProgress | null {
  const stage = row.update_stage;
  const started = ms(row.update_started_at);
  if (!stage || !STAGES.has(stage) || started === null) return null;
  if (offlineLong && ACTIVE.has(stage)) return null;
  const updated = ms(row.update_progress_at) ?? started;
  const base = {
    startedAt: new Date(started).toISOString(),
    updatedAt: new Date(updated).toISOString(),
    fromVersion: row.update_from_version,
    toVersion: stage === "done" ? row.agent_version ?? null : null,
  };
  if (!ACTIVE.has(stage)) {
    if (now - updated > (stage === "done" ? SHOW_DONE_MS : SHOW_FAILED_MS)) return null;
    return {
      ...base, stage: stage as UpdateStage,
      percent: stage === "done" ? 100 : null,
      message: row.update_message,
    };
  }
  if (stage === "waiting_app" && now - started > APP_WAIT_MS) {
    return { ...base, stage: "failed", percent: null, message: "app_not_responding" };
  }
  if (now - started > RUN_LIMIT_MS) {
    return { ...base, stage: "failed", percent: null, message: "timeout" };
  }
  const fallback: Record<string, number> = { waiting_app: 5, starting: 5, downloading: 10, installing: 40, restarting: 85 };
  const percent = typeof row.update_percent === "number" ? Math.max(0, Math.min(99, Math.round(row.update_percent))) : fallback[stage]!;
  return { ...base, stage: stage as UpdateStage, percent, message: row.update_message };
}

/** True while an update is running (so a second request is refused). */
export function updateRunning(row: UpdateRow, now = Date.now()) {
  const progress = updateProgress(row, now);
  return progress !== null && ACTIVE.has(progress.stage);
}

/** Map an app's progress report to stored values; null when the report is invalid. */
export function appReport(body: { stage?: unknown; percent?: unknown; message?: unknown }) {
  const stage = typeof body.stage === "string" ? body.stage : "";
  if (!APP_STAGES.has(stage)) return null;
  let percent: number | null = null;
  if (typeof body.percent === "number" && Number.isFinite(body.percent)) {
    const p = Math.max(0, Math.min(100, body.percent));
    // Keep the bar inside its stage's band so it never jumps back.
    if (stage === "downloading") percent = Math.round(10 + p * 0.5);
    else if (stage === "installing") percent = Math.round(60 + p * 0.25);
  }
  if (stage === "restarting") percent = 85;
  const message = typeof body.message === "string" ? body.message.replace(/[\r\n]+/g, " ").slice(0, 200) : null;
  return { stage, percent, message };
}

/** SQL fragments used by index.ts and relay.ts. */
export const UPDATE_COLUMNS =
  "update_stage,update_percent,update_message,update_started_at,update_progress_at,update_from_version";

const STAGE_TEXT: Record<string, string> = {
  waiting_app: "güncelleme istendi, o bilgisayardaki uygulamanın alması bekleniyor",
  starting: "güncelleme başlatılıyor",
  downloading: "yeni sürüm indiriliyor",
  installing: "yeni sürüm kuruluyor",
  restarting: "ajan yeniden başlıyor",
  done: "güncellendi",
  failed: "güncelleme başarısız",
};

/**
 * Canlı Akış: one line for a remote update's step (requested, each new stage,
 * done or failed), so the person sees what happens on every machine.
 */
export function publishUpdateLine(
  organizationId: string,
  device: { id: string; name?: string | null },
  stage: string,
  extra: { actor?: string; detail?: string | null; percent?: number | null; from?: string | null; to?: string | null } = {},
) {
  const name = device.name?.trim() || device.id.slice(0, 8);
  let text = `${name}: ${STAGE_TEXT[stage] ?? stage}`;
  if (stage === "done" && (extra.from || extra.to)) text += ` (${extra.from ?? "?"} → ${extra.to ?? "?"})`;
  else if (typeof extra.percent === "number" && stage !== "failed") text += ` · %${Math.round(extra.percent)}`;
  if (extra.detail) text += ` · ${extra.detail}`;
  publishLive(organizationId, {
    kind: "event",
    callId: null,
    deviceId: device.id,
    tool: "agent_update",
    outcome: stage === "done" ? "success" : stage === "failed" ? "error" : stage,
    risk: null,
    summary: text,
    durationMs: null,
    actor: extra.actor ?? "system",
    via: null,
  });
}

/** A Store check older than this is not trusted (the app checks every 6 h). */
const STORE_CHECK_FRESH_MS = 24 * 60 * 60_000;

/**
 * "Update available" for a Microsoft Store copy: what the app last read from
 * the Store (GitHub releases reach the Store only after certification).
 */
export function storeUpdateAvailable(available: boolean | null | undefined, checkedAt: Date | string | null | undefined, now = Date.now()) {
  const at = ms(checkedAt);
  if (typeof available !== "boolean" || at === null || now - at > STORE_CHECK_FRESH_MS) return null;
  return available;
}
