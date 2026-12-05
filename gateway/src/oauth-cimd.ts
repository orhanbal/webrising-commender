import dns from "node:dns";
import https from "node:https";
import net from "node:net";
import { db } from "./db.js";
import { isPublicAddress } from "./dc-compat.js";
import { clientKind } from "./growth-classify.js";
import { redirectAllowed, validClientGrants, validClientResponses } from "./oauth-validation.js";

/**
 * OAuth Client ID Metadata Documents (MCP authorization 2025-11-25, MR-08).
 * A client may use an https URL as its client_id; we fetch the JSON document
 * at that URL, check it names itself, and keep it in oauth_clients like a
 * registered client until its cache lifetime ends.
 */

export const CIMD_MAX_BYTES = 16 * 1024;
export const CIMD_TIMEOUT_MS = 5_000;
const MIN_TTL_S = 5 * 60;
const MAX_TTL_S = 24 * 60 * 60;
const DEFAULT_TTL_S = 60 * 60;

export type CimdClient = { client_id: string; client_name: string; redirect_uris: string[] };
export type CimdFetch = (url: URL) => Promise<{ status: number; contentType: string; cacheControl: string; body: string }>;

/** A client_id that is a metadata document URL: https, a path, no credentials or fragment. */
export function isCimdClientId(value: string) {
  if (!value || value.length > 512 || !value.startsWith("https://")) return false;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !!u.hostname && !u.username && !u.password && !u.hash &&
      u.pathname.length > 1 && u.href === value;
  } catch { return false; }
}

/** Seconds the document may be cached: Cache-Control max-age clamped to 5 min…24 h. */
export function cimdTtl(cacheControl: string) {
  if (/\b(no-store|no-cache)\b/i.test(cacheControl)) return MIN_TTL_S;
  const m = /\bmax-age\s*=\s*(\d+)/i.exec(cacheControl);
  const seconds = m ? Number(m[1]) : DEFAULT_TTL_S;
  return Math.min(MAX_TTL_S, Math.max(MIN_TTL_S, seconds));
}

/** Validates a fetched document against the URL it came from. */
export function parseCimd(url: string, body: string): CimdClient {
  let doc: Record<string, unknown>;
  try { doc = JSON.parse(body) as Record<string, unknown>; } catch { throw new Error("invalid_json"); }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("invalid_json");
  if (doc.client_id !== url) throw new Error("client_id_mismatch");
  const name = typeof doc.client_name === "string" ? doc.client_name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100) : "";
  if (!name) throw new Error("client_name_required");
  const uris = doc.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 8 ||
      uris.some((u) => typeof u !== "string" || !redirectAllowed(u)) || new Set(uris).size !== uris.length) {
    throw new Error("invalid_redirect_uris");
  }
  // Only public PKCE clients: a document asking for secrets or keys is not one we can serve.
  if (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== "none") {
    throw new Error("unsupported_auth_method");
  }
  if (doc.client_secret !== undefined || doc.client_secret_expires_at !== undefined) throw new Error("secret_not_allowed");
  if (!validClientGrants(doc.grant_types) || !validClientResponses(doc.response_types)) throw new Error("invalid_grants");
  return { client_id: url, client_name: name, redirect_uris: uris as string[] };
}

/** Every redirect goes to this machine: anyone could publish such a document, so the consent page warns. */
export function localOnlyRedirects(uris: string[]) {
  return uris.length > 0 && uris.every((u) => {
    try { return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(u).hostname); } catch { return false; }
  });
}

/** Resolves only to public addresses; the checked address is the one connected to (no DNS rebinding). */
export function publicLookup(lookup: typeof dns.lookup = dns.lookup): net.LookupFunction {
  return ((hostname: string, options: dns.LookupOptions, callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void) => {
    lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, "");
      const list = addresses as dns.LookupAddress[];
      if (!list.length || !list.every((a) => isPublicAddress(a.address))) {
        return callback(Object.assign(new Error("private_address_refused"), { code: "EPRIVATE" }), "");
      }
      if (options.all) return callback(null, list);
      callback(null, list[0]!.address, list[0]!.family);
    });
  }) as net.LookupFunction;
}

/** Fetches a document over https: no redirects, no private addresses, 5 s, 16 KiB. */
export const defaultCimdFetch: CimdFetch = (url) => new Promise((resolve, reject) => {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && !isPublicAddress(host)) return reject(new Error("private_address_refused"));
  const req = https.get(url, {
    lookup: publicLookup(), timeout: CIMD_TIMEOUT_MS, agent: false,
    headers: { accept: "application/json", "user-agent": "WECOMMANDER OAuth" },
  }, (res) => {
    const chunks: Buffer[] = []; let size = 0;
    res.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > CIMD_MAX_BYTES) { req.destroy(new Error("document_too_large")); return; }
      chunks.push(chunk);
    });
    res.on("end", () => resolve({
      status: res.statusCode ?? 0, contentType: String(res.headers["content-type"] || ""),
      cacheControl: String(res.headers["cache-control"] || ""), body: Buffer.concat(chunks).toString("utf8"),
    }));
    res.on("error", reject);
  });
  req.on("timeout", () => req.destroy(new Error("timeout")));
  req.on("error", reject);
});

type Query = (text: string, values?: unknown[]) => Promise<{ rows: any[] }>;
const defaultQuery: Query = (text, values) => db.query(text, values);

/** Fetches and validates a document (no database). */
export async function fetchCimd(clientId: string, fetchImpl: CimdFetch = defaultCimdFetch) {
  if (!isCimdClientId(clientId)) throw new Error("invalid_client_id");
  const response = await fetchImpl(new URL(clientId));
  if (response.status !== 200) throw new Error("fetch_failed");
  if (!/^application\/([a-z0-9.+-]*\+)?json\b/i.test(response.contentType)) throw new Error("not_json");
  return { client: parseCimd(clientId, response.body), ttl: cimdTtl(response.cacheControl) };
}

/**
 * The client for a URL client_id: the stored copy while its cache lifetime
 * lasts, otherwise a fresh fetch stored for the token endpoint and the
 * Connections page. Returns null when the document cannot be used.
 */
export async function resolveCimdClient(clientId: string, opts: { fetchImpl?: CimdFetch; query?: Query } = {}): Promise<CimdClient | null> {
  if (!isCimdClientId(clientId)) return null;
  const query = opts.query ?? defaultQuery;
  const cached = await query(
    "select client_id,client_name,redirect_uris from oauth_clients where client_id=$1 and metadata_expires_at>now()", [clientId]);
  if (cached.rows[0]) return cached.rows[0] as CimdClient;
  let fetched: Awaited<ReturnType<typeof fetchCimd>>;
  try { fetched = await fetchCimd(clientId, opts.fetchImpl); } catch { return null; }
  const { client, ttl } = fetched;
  await query(
    "insert into oauth_clients(client_id,client_name,redirect_uris,client_kind,metadata_expires_at) " +
    "values($1,$2,$3::jsonb,$4,now()+make_interval(secs=>$5)) on conflict(client_id) do update set " +
    "client_name=excluded.client_name,redirect_uris=excluded.redirect_uris,client_kind=excluded.client_kind,metadata_expires_at=excluded.metadata_expires_at",
    [client.client_id, client.client_name, JSON.stringify(client.redirect_uris), clientKind(client.client_name, client.redirect_uris), ttl]);
  return client;
}
