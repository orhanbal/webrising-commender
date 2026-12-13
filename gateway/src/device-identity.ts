// One machine, one device record (docs/DEVICE_IDENTITY.md).
//
// The agent sends a `machineKey` on enroll and in its hello: the SHA-256 (hex)
// of the OS machine id (Windows MachineGuid, Linux /etc/machine-id, macOS
// IOPlatformUUID) salted with a fixed app string, so the raw id never leaves
// the machine. It is a hint from the agent, not proof of anything: the
// gateway only uses it to reuse a device record of the SAME account during an
// enrollment that a human already approved (a valid pairing code), never
// across accounts.
//
// Records enrolled before the key existed have none. For those the device
// listings carry a computed `supersededBy`: the id of a newer record of the
// same account, host name and platform, while this one has been offline for
// more than a day. Nothing is deleted automatically; the apps offer
// "Eski kaydı kaldır" (the normal revoke).

/** A record offline longer than this, with a newer twin, is shown as an old record. */
export const SUPERSEDED_OFFLINE_MS = 24 * 60 * 60_000;

/** A valid machine key (64 lowercase hex characters) or null. */
export function parseMachineKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(key) ? key : null;
}

export type IdentityRow = {
  id: string;
  hostname?: string | null;
  platform?: string | null;
  created_at?: Date | string | null;
  last_seen_at?: Date | string | null;
  revoked_at?: Date | string | null;
  machine_key?: string | null;
};

function time(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const t = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function norm(value: string | null | undefined) {
  return (value ?? "").trim().toLowerCase();
}

/**
 * Old record → the id of the newer record that replaced it. A record is
 * superseded when it is not revoked, not connected, last seen (or, never
 * seen, enrolled) more than `SUPERSEDED_OFFLINE_MS` ago, and another
 * non-revoked record of the same list (one account) has the same host name
 * and platform and was enrolled later. Two records whose machine keys are both
 * known and differ are different machines and never match.
 */
export function supersededBy(rows: IdentityRow[], online: Set<string>, now = Date.now()): Map<string, string> {
  const live = rows.filter((r) => !r.revoked_at && norm(r.hostname) && norm(r.platform));
  const result = new Map<string, string>();
  for (const old of live) {
    if (online.has(old.id)) continue;
    const created = time(old.created_at);
    const seen = time(old.last_seen_at) ?? created;
    if (created === null || seen === null || now - seen <= SUPERSEDED_OFFLINE_MS) continue;
    let best: { id: string; created: number } | null = null;
    for (const other of live) {
      if (other.id === old.id) continue;
      if (norm(other.hostname) !== norm(old.hostname) || norm(other.platform) !== norm(old.platform)) continue;
      const otherCreated = time(other.created_at);
      if (otherCreated === null || otherCreated <= created) continue;
      const a = old.machine_key ?? null;
      const b = other.machine_key ?? null;
      if (a && b && a !== b) continue;
      if (!best || otherCreated > best.created) best = { id: other.id, created: otherCreated };
    }
    if (best) result.set(old.id, best.id);
  }
  return result;
}
