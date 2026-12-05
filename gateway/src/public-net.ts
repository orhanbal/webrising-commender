import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

/**
 * Outbound HTTP to untrusted URLs (url_fetch, Client ID Metadata Documents).
 * The address is checked inside the socket's DNS lookup, so the address
 * that was checked is the address connected to (no DNS rebinding), and the
 * whole request has a hard deadline and a size limit (MSAG-22 F-1, F-2).
 */

const blocked = new net.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) blocked.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 96],          // unspecified, loopback and IPv4-compatible (::7f00:1)
  ["64:ff9b::", 96], ["64:ff9b:1::", 48], // NAT64: reaches IPv4 behind a translator
  ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], // discard, IETF/Teredo, docs, 6to4
  ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(network, prefix, "ipv6");

/** True only for globally routable unicast addresses. */
export function isPublicAddress(address: string) {
  const a = address.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const mapped = /^::ffff:(?:0:)?(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return isPublicAddress(mapped[1]!);
  if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(a)) return false; // mapped IPv4 in hex form
  if (net.isIPv4(a)) return !blocked.check(a, "ipv4");
  if (net.isIPv6(a)) return !blocked.check(a, "ipv6");
  return false;
}

/** A dns.lookup that only ever answers with public addresses. */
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

export type PinnedResponse = { status: number; headers: Record<string, string>; body: Buffer; truncated: boolean };
export type PinnedGet = (url: URL, opts: {
  maxBytes: number; deadlineMs: number; headers?: Record<string, string>; overflow?: "truncate" | "error";
  /** Tests only; production always uses publicLookup(). */
  lookup?: net.LookupFunction;
}) => Promise<PinnedResponse>;

/** Checks scheme, credentials and IP literals; DNS names are checked at connect time. */
export function assertFetchableUrl(raw: string | URL, protocols: string[] = ["http:", "https:"]) {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("invalid_url"); }
  if (!protocols.includes(url.protocol) || url.username || url.password) throw new Error("url_not_allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && !isPublicAddress(host)) throw new Error("private_address_refused");
  return url;
}

/** One GET without redirects, pinned to a public address, with a total deadline. */
export const pinnedGet: PinnedGet = (url, opts) => new Promise((resolve, reject) => {
  try { assertFetchableUrl(url); } catch (error) { return reject(error); }
  let done = false;
  const finish = (fn: () => void) => { if (!done) { done = true; clearTimeout(deadline); fn(); } };
  const client = url.protocol === "https:" ? https : http;
  const req = client.get(url, { lookup: opts.lookup ?? publicLookup(), agent: false, headers: opts.headers ?? {} }, (res) => {
    const chunks: Buffer[] = []; let size = 0; let truncated = false;
    res.on("data", (chunk: Buffer) => {
      if (truncated) return;
      if (size + chunk.length > opts.maxBytes) {
        if (opts.overflow === "error") { req.destroy(new Error("document_too_large")); return; }
        chunks.push(chunk.subarray(0, opts.maxBytes - size)); size = opts.maxBytes; truncated = true;
        finish(() => resolve(response(res, chunks, true)));
        req.destroy();
        return;
      }
      size += chunk.length; chunks.push(chunk);
    });
    res.on("end", () => finish(() => resolve(response(res, chunks, truncated))));
    res.on("error", (error) => finish(() => reject(error)));
  });
  const deadline = setTimeout(() => req.destroy(new Error("timeout")), opts.deadlineMs);
  req.on("error", (error) => finish(() => reject(error.message === "private_address_refused" || (error as NodeJS.ErrnoException).code === "EPRIVATE"
    ? new Error("private_address_refused") : error)));
});

function response(res: http.IncomingMessage, chunks: Buffer[], truncated: boolean): PinnedResponse {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(res.headers)) if (value !== undefined) headers[key] = Array.isArray(value) ? value.join(", ") : value;
  return { status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks), truncated };
}
