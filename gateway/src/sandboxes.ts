// Sandboxes (test environments, docs/WECOMMANDER_SANDBOX_P0.md): the
// gateway's side. The sandbox itself lives on the device in
// wecommander-sandboxd (rootless Podman); the gateway keeps a record per
// sandbox (workspace, device, plan limits, autonomy) and decides approvals:
//   - create, reset and delete always need a person's approval (never full
//     trust, never autonomy);
//   - a command inside a sandbox needs one unless a person set that
//     sandbox's autonomy to "inside_sandbox" in an app;
//   - list, inspect and storage candidates are reads.
import { z } from "zod";
import { SANDBOX_IMAGES, type AgentAction } from "./protocol.js";

export type SandboxQuery = (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;

/** hello capability of agents whose wecommander-sandboxd answers. */
export const SANDBOX_CAPABILITY = "sandbox";
/** Never automatic: a person approves every one (full trust and autonomy do not skip it). */
export const SANDBOX_ALWAYS_ASK: ReadonlySet<string> = new Set(["sandbox_create", "sandbox_reset", "sandbox_delete"]);
/** Actions on one sandbox: it must be this workspace's, on this device. */
const ID_KINDS: ReadonlySet<string> = new Set([
  "sandbox_inspect", "sandbox_start", "sandbox_stop", "sandbox_exec", "sandbox_reset", "sandbox_delete",
]);
export const DEFAULT_SANDBOX_DISK_GB = 20;

export type SandboxAutonomy = "ask" | "inside_sandbox";
export type SandboxRecord = {
  id: string;
  organization_id: string;
  device_id: string;
  name: string;
  image: string;
  storage_root: string;
  disk_gb: number;
  autonomy: SandboxAutonomy;
  created_by: string;
  created_at: string | Date;
  updated_at: string | Date;
};
export type SandboxLimits = { count: number; diskGb: number };
export type SandboxRefusal = { error: string; message: string };

export function isSandboxKind(kind: string): boolean {
  return kind.startsWith("sandbox_");
}

/** Checks a sandbox call before any approval: the record for actions on one
 *  sandbox, the plan's limits for a new one. */
export async function sandboxPrecheck(
  q: SandboxQuery, orgId: string, deviceId: string, action: AgentAction, limits: () => Promise<SandboxLimits>,
): Promise<{ refused: SandboxRefusal } | { record: SandboxRecord | null }> {
  if (ID_KINDS.has(action.kind)) {
    const id = (action as { sandboxId: string }).sandboxId;
    const row = await q("select * from sandboxes where id=$1 and organization_id=$2 and device_id=$3", [id, orgId, deviceId]);
    if (!row.rowCount) {
      return { refused: { error: "sandbox_not_found", message: "No sandbox with this id on this device in this workspace; sandbox_list shows them." } };
    }
    return { record: row.rows[0] as SandboxRecord };
  }
  if (action.kind === "sandbox_create") {
    const limit = await limits();
    const used = await q("select count(*)::int as n from sandboxes where organization_id=$1", [orgId]);
    const n = Number(used.rows[0]?.n ?? 0);
    if (n >= limit.count) {
      return { refused: { error: "sandbox_limit_reached",
        message: limit.count === 0
          ? "This workspace's plan has no sandboxes; the owner can upgrade at /pricing."
          : `This workspace's plan allows ${limit.count} sandbox${limit.count === 1 ? "" : "es"} and all are in use; delete one or upgrade.` } };
    }
    const disk = action.limits?.diskGb ?? DEFAULT_SANDBOX_DISK_GB;
    if (disk > limit.diskGb) {
      return { refused: { error: "sandbox_disk_limit", message: `This workspace's plan allows at most ${limit.diskGb} GB per sandbox.` } };
    }
  }
  return { record: null };
}

/** Whether the gateway gives the approval itself: a command inside a sandbox
 *  whose autonomy a person set to inside_sandbox. Never create/reset/delete. */
export function autonomyApproves(action: AgentAction, record: SandboxRecord | null): boolean {
  return action.kind === "sandbox_exec" && record?.autonomy === "inside_sandbox";
}

/** After the device answered: keep the gateway's record in step. */
export async function recordSandboxResult(
  q: SandboxQuery, orgId: string, deviceId: string, actor: string, action: AgentAction, data: unknown,
): Promise<void> {
  if (action.kind === "sandbox_create") {
    const id = String((data as { id?: unknown })?.id ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) return;
    await q(
      `insert into sandboxes(id,organization_id,device_id,name,image,storage_root,disk_gb,created_by)
       values($1,$2,$3,$4,$5,$6,$7,$8) on conflict (id) do nothing`,
      [id, orgId, deviceId, action.name, action.image, action.storageRoot, action.limits?.diskGb ?? DEFAULT_SANDBOX_DISK_GB, actor]);
  } else if (action.kind === "sandbox_delete") {
    await q("delete from sandboxes where id=$1 and organization_id=$2 and device_id=$3", [action.sandboxId, orgId, deviceId]);
  } else if (action.kind === "sandbox_reset" || action.kind === "sandbox_start" || action.kind === "sandbox_stop") {
    await q("update sandboxes set updated_at=now() where id=$1 and organization_id=$2", [action.sandboxId, orgId]);
  }
}

/** sandbox_list / sandbox_inspect as the AI sees them: the device's state with
 *  the workspace's autonomy. Sandboxes this workspace did not make are left out. */
export async function withAutonomy(q: SandboxQuery, orgId: string, deviceId: string, action: AgentAction, data: unknown): Promise<unknown> {
  if (action.kind !== "sandbox_list" && action.kind !== "sandbox_inspect") return data;
  const rows = await q("select id,autonomy,created_by from sandboxes where organization_id=$1 and device_id=$2", [orgId, deviceId]);
  const autonomy = new Map(rows.rows.map((r) => [String(r.id), r.autonomy as SandboxAutonomy]));
  const creator = new Map(rows.rows.map((r) => [String(r.id), r.created_by == null ? null : String(r.created_by)]));
  const view = (s: any) => (s && typeof s === "object"
    ? { ...s, autonomy: autonomy.get(String(s.id)) ?? "ask", createdBy: creator.get(String(s.id)) ?? null } : s);
  if (action.kind === "sandbox_inspect") return view(data);
  const list = Array.isArray((data as any)?.sandboxes) ? (data as any).sandboxes : [];
  return { sandboxes: list.filter((s: any) => autonomy.has(String(s?.id))).map(view) };
}

/** The workspace's sandboxes for the apps (GET /api/sandboxes). */
export async function listSandboxRecords(q: SandboxQuery, orgId: string, deviceId?: string): Promise<SandboxRecord[]> {
  const result = deviceId
    ? await q("select * from sandboxes where organization_id=$1 and device_id=$2 order by created_at", [orgId, deviceId])
    : await q("select * from sandboxes where organization_id=$1 order by created_at", [orgId]);
  return result.rows as SandboxRecord[];
}

/** A person's change of a sandbox's autonomy (PUT /api/sandboxes/:id/autonomy). */
export async function setSandboxAutonomy(q: SandboxQuery, orgId: string, id: string, autonomy: SandboxAutonomy): Promise<SandboxRecord | null> {
  const result = await q("update sandboxes set autonomy=$3, updated_at=now() where id=$1 and organization_id=$2 returning *", [id, orgId, autonomy]);
  return (result.rows[0] as SandboxRecord) ?? null;
}

// ---- Apps (Test ortamları screen) over REST --------------------------------
// The apps never send people to the web panel, so every app lists, creates,
// starts, stops, resets and deletes sandboxes through these routes. A
// person's click is the approval of that one action (as for containers):
// create, reset and delete need an admin; start and stop an operator.

export const SANDBOX_SIZES = {
  small: { cpus: 1, memoryMb: 2048, diskGb: 10, pids: 256 },
  medium: { cpus: 2, memoryMb: 4096, diskGb: 20, pids: 512 },
} as const;
export type SandboxSize = keyof typeof SANDBOX_SIZES;

const ROUTE_UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SANDBOX_ROUTE = new RegExp(`^/api/devices/(${ROUTE_UUID})/sandboxes(?:/(storage)|/(${ROUTE_UUID})/(start|stop|reset|delete))?$`, "i");

export type SandboxRoute =
  | { op: "list" }
  | { op: "storage" }
  | { op: "create" }
  | { op: "start" | "stop" | "reset" | "delete"; sandboxId: string };

export function matchSandboxRoute(method: string, pathname: string): { deviceId: string; route: SandboxRoute } | null {
  const m = SANDBOX_ROUTE.exec(pathname);
  if (!m) return null;
  const deviceId = m[1]!.toLowerCase();
  if (m[2]) return method === "GET" ? { deviceId, route: { op: "storage" } } : null;
  if (m[3]) return method === "POST" ? { deviceId, route: { op: m[4]!.toLowerCase() as "start", sandboxId: m[3]!.toLowerCase() } } : null;
  if (method === "GET") return { deviceId, route: { op: "list" } };
  if (method === "POST") return { deviceId, route: { op: "create" } };
  return null;
}

export function sandboxRouteRole(route: SandboxRoute): "viewer" | "operator" | "admin" {
  if (route.op === "list" || route.op === "storage") return "viewer";
  if (route.op === "start" || route.op === "stop") return "operator";
  return "admin";
}

/** The agent action a route asks for; body is the create form. Throws on a bad body. */
export function sandboxRouteAction(route: SandboxRoute, body: unknown): AgentAction {
  switch (route.op) {
    case "list": return { kind: "sandbox_list" };
    case "storage": return { kind: "sandbox_storage_candidates" };
    case "create": {
      const b = createBody.parse(body);
      return { kind: "sandbox_create", name: b.name.trim(), image: b.image, storageRoot: b.storageRoot,
        limits: { ...SANDBOX_SIZES[b.size] }, network: b.network };
    }
    case "start": return { kind: "sandbox_start", sandboxId: route.sandboxId };
    case "stop": return { kind: "sandbox_stop", sandboxId: route.sandboxId };
    case "reset": return { kind: "sandbox_reset", sandboxId: route.sandboxId };
    case "delete": return { kind: "sandbox_delete", sandboxId: route.sandboxId };
  }
}

const createBody = z.object({
  name: z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/),
  image: z.enum(SANDBOX_IMAGES),
  storageRoot: z.string().min(2).max(4096).regex(/^\/[^\n\0]*$/),
  size: z.enum(["small", "medium"]).default("medium"),
  network: z.enum(["none", "packages"]).default("none"),
}).strict();

// "Bu cihazda kur" in the apps: the owner's (or an admin's) click starts the
// platform's sandbox installer on the device as an agent background task.
// The command is fixed here; the apps cannot send one. Windows and macOS
// only (the agent runs as the signed-in user there, as the installers
// expect); Linux needs root and keeps its one-line command.
const SANDBOX_INSTALL = /^\/api\/devices\/([0-9a-f-]{36})\/sandboxes\/install(?:\/([0-9a-f-]{36}))?$/i;

export function matchSandboxInstallRoute(method: string, pathname: string): { deviceId: string; taskId?: string } | null {
  const m = SANDBOX_INSTALL.exec(pathname);
  if (!m) return null;
  const deviceId = m[1]!.toLowerCase();
  if (m[2]) return method === "GET" ? { deviceId, taskId: m[2].toLowerCase() } : null;
  return method === "POST" ? { deviceId } : null;
}

/** An installer run may download Ubuntu and Podman: allow 45 minutes. */
export const SANDBOX_INSTALL_TIMEOUT_MS = 45 * 60_000;

export type SandboxInstallPlatform = "windows" | "macos";
export function sandboxInstallPlatform(platform: string | null | undefined): SandboxInstallPlatform | null {
  const p = (platform ?? "").toLowerCase();
  if (/mac|darwin/.test(p)) return "macos";
  if (p.includes("windows")) return "windows";
  return null;
}

/** The agent action that runs the installer from this gateway's origin. */
export function sandboxInstallAction(platform: SandboxInstallPlatform, origin: string): AgentAction {
  if (!/^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?$/.test(origin)) throw new Error("invalid_origin");
  if (platform === "windows") {
    // -EncodedCommand: no quoting through cmd.exe /C. -Unattended asks
    // nothing (the drive with the most free space); -AllowWslConfig lets it
    // turn on cgroup v2 in .wslconfig when WSL lacks it.
    const script = `[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072; `
      + `& ([scriptblock]::Create((Invoke-RestMethod -UseBasicParsing '${origin}/install/sandbox.ps1'))) -Unattended -AllowWslConfig`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    return { kind: "task_start", command: `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`,
      timeoutMs: SANDBOX_INSTALL_TIMEOUT_MS };
  }
  return { kind: "task_start", command: `curl -fsSL '${origin}/install/sandbox-macos.sh' | bash`, timeoutMs: SANDBOX_INSTALL_TIMEOUT_MS };
}

export type SandboxInstallProgress = { state: "running" | "succeeded" | "failed"; exitCode?: number; output: string; error?: string };

/** The installer task's state for the apps, from the agent's task_status. */
export function sandboxInstallProgress(data: unknown, outputMax = 6000): SandboxInstallProgress {
  const d = (data ?? {}) as { status?: string; result?: { exitCode?: number; stdout?: string; stderr?: string } | null; error?: string | null };
  const clean = (t: unknown) => typeof t === "string" ? t.replace(/\u0000/g, "").replace(/\r\n?/g, "\n") : "";
  // Windows PowerShell writes progress records as CLIXML on stderr; they are not output.
  const stderr = clean(d.result?.stderr).replace(/#< CLIXML\n?<Objs[\s\S]*?<\/Objs>/g, "").trim();
  const output = [clean(d.result?.stdout).trim(), stderr].filter(Boolean).join("\n");
  const tail = output.length > outputMax ? "…" + output.slice(-outputMax) : output;
  if (d.status === "running") return { state: "running", output: tail };
  const exitCode = typeof d.result?.exitCode === "number" ? d.result.exitCode : undefined;
  if (d.status === "completed" && exitCode === 0) return { state: "succeeded", exitCode, output: tail };
  return { state: "failed", ...(exitCode === undefined ? {} : { exitCode }), output: tail, ...(d.error ? { error: clean(d.error) } : {}) };
}
