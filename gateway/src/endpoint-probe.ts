// Endpoint checks (P5b, INF-16): one HTTP, TCP or TLS check from the gateway.
//
// The gateway reaches public targets only, with url_fetch's rules
// (public-net.ts): every address is checked inside the socket's DNS lookup,
// so the address that was checked is the address connected to (no DNS
// rebinding), IP literals are checked before connecting, and every redirect
// hop is checked again. A check on an internal address runs on an agent
// device instead (endpoint-checks.ts, the agent's endpoint_check).
//
// Nothing of a response body is kept: an HTTP check reads at most 1 MiB to
// answer "contains", then only says whether it matched. TLS: the leaf
// certificate's expiry, issuer and subject; an untrusted chain is reported as
// error "tls_untrusted" but the expiry is still given (no request is sent
// over a connection whose certificate failed).

import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { assertFetchableUrl, isPublicAddress, publicLookup } from "./public-net.js";

export const CHECK_KINDS = ["http", "tcp", "tls"] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];
export type ExpectStatus = "2xx" | "2xx-3xx" | number;
export type HttpOptions = { method: "GET" | "HEAD"; expectStatus: ExpectStatus; contains?: string; followRedirects: boolean };
export type ProbeSpec = { kind: CheckKind; target: string; timeoutMs: number; http?: HttpOptions | undefined };
export type ProbeResult = {
  ok: boolean;
  latencyMs: number | null;
  status?: number;
  error?: string;
  tlsExpiresAt?: string;
  tlsIssuer?: string;
  tlsSubject?: string;
};

export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_REDIRECTS = 5;
const USER_AGENT = "WECOMMANDER-endpoint-check/1";

export type GatewayProbeDeps = {
  /** Tests only: production always uses publicLookup() (public addresses only). */
  lookup?: net.LookupFunction;
  /** Tests only: an extra trusted CA (a local test server's certificate). */
  ca?: string | Buffer;
};

// --- targets ---------------------------------------------------------------------

const HOSTNAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*\.?$/;

/** "host:port", "[v6]:port", or a bare host when `defaultPort` is given. */
export function parseHostPort(raw: string, defaultPort?: number): { host: string; port: number } | null {
  const text = raw.trim();
  let host: string, port: string | undefined;
  const v6 = /^\[([0-9A-Fa-f:.]+)\](?::(\d{1,5}))?$/.exec(text);
  if (v6) {
    host = v6[1]!;
    port = v6[2];
    if (net.isIPv6(host) === false) return null;
  } else {
    const m = /^([^:\s/]+)(?::(\d{1,5}))?$/.exec(text);
    if (!m) return null;
    host = m[1]!;
    port = m[2];
    if (!HOSTNAME.test(host)) return null;
  }
  const n = port === undefined ? defaultPort : Number(port);
  if (n === undefined || !Number.isInteger(n) || n < 1 || n > 65535) return null;
  return { host: host.replace(/\.$/, "") || host, port: n };
}

export function formatHostPort(host: string, port: number) {
  return net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
}

/** The host a check connects to (http: the URL's host). */
export function targetHost(kind: CheckKind, target: string): string | null {
  if (kind === "http") {
    try { return new URL(target).hostname.replace(/^\[|\]$/g, ""); } catch { return null; }
  }
  return parseHostPort(target, kind === "tls" ? 443 : undefined)?.host ?? null;
}

export function statusMatches(status: number, expect: ExpectStatus) {
  if (expect === "2xx") return status >= 200 && status < 300;
  if (expect === "2xx-3xx") return status >= 200 && status < 400;
  return status === expect;
}

// --- errors ----------------------------------------------------------------------

/** A network failure as a short code. */
export function networkError(error: unknown): string {
  const code = String((error as { code?: unknown })?.code ?? "");
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (message === "private_address_refused" || code === "EPRIVATE") return "target_not_public";
  if (message === "timeout" || code === "ETIMEDOUT") return "timeout";
  if (message === "url_not_allowed" || message === "invalid_url") return "invalid_target";
  if (code === "ECONNREFUSED") return "connection_refused";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_NONAME" || code === "ENODATA" || code === "EAI_FAIL") return "dns_failed";
  if (code === "ECONNRESET" || code === "EPIPE" || message === "socket hang up") return "connection_reset";
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "EHOSTDOWN" || code === "ENETDOWN") return "unreachable";
  if (code.startsWith("HPE_")) return "invalid_response";
  if (isCertError(code)) return tlsErrorCode(code);
  if (/^[A-Z0-9_]{2,40}$/.test(code)) return code.toLowerCase();
  return "connect_failed";
}

function isCertError(code: string) {
  return /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|ERR_TLS_CERT_ALTNAME/.test(code);
}

/** Node's certificate verification error as the check's error. */
export function tlsErrorCode(authorizationError: unknown): string {
  const code = String(authorizationError instanceof Error ? (authorizationError as NodeJS.ErrnoException).code ?? authorizationError.message : authorizationError ?? "");
  if (code === "CERT_HAS_EXPIRED") return "tls_expired";
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID" || /altname|hostname/i.test(code)) return "tls_name_mismatch";
  return "tls_untrusted";
}

// --- certificates ----------------------------------------------------------------

const DN_ORDER = ["CN", "O", "OU", "L", "ST", "C"];

/** "CN=example.com, O=Example" from Node's certificate subject or issuer. */
export function formatDn(dn: unknown): string | undefined {
  if (!dn || typeof dn !== "object") return undefined;
  const parts: string[] = [];
  const entries = Object.entries(dn as Record<string, unknown>)
    .sort(([a], [b]) => (DN_ORDER.indexOf(a) + 1 || 99) - (DN_ORDER.indexOf(b) + 1 || 99));
  for (const [key, value] of entries) {
    if (!/^[A-Za-z]{1,20}$/.test(key)) continue;
    for (const v of Array.isArray(value) ? value : [value]) {
      if (typeof v === "string" && v) parts.push(`${key}=${v}`);
    }
  }
  const text = parts.join(", ").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300);
  return text || undefined;
}

export function certInfo(cert: tls.PeerCertificate | null | undefined): Pick<ProbeResult, "tlsExpiresAt" | "tlsIssuer" | "tlsSubject"> {
  if (!cert || typeof cert !== "object" || !("valid_to" in cert)) return {};
  const out: Pick<ProbeResult, "tlsExpiresAt" | "tlsIssuer" | "tlsSubject"> = {};
  const t = Date.parse(cert.valid_to);
  if (Number.isFinite(t)) out.tlsExpiresAt = new Date(t).toISOString();
  const issuer = formatDn(cert.issuer);
  if (issuer) out.tlsIssuer = issuer;
  const subject = formatDn(cert.subject);
  if (subject) out.tlsSubject = subject;
  return out;
}

// --- the probes ------------------------------------------------------------------

const elapsed = (started: number) => Math.max(0, Math.round(performance.now() - started));

function lookupOf(deps: GatewayProbeDeps) {
  return deps.lookup ?? publicLookup();
}

/** IP literals are not looked up: check them here. */
function literalRefused(host: string) {
  return net.isIP(host) !== 0 && !isPublicAddress(host);
}

export function probeTcp(host: string, port: number, timeoutMs: number, deps: GatewayProbeDeps = {}): Promise<ProbeResult> {
  if (literalRefused(host)) return Promise.resolve({ ok: false, latencyMs: null, error: "target_not_public" });
  return new Promise((resolve) => {
    const started = performance.now();
    let done = false;
    const finish = (result: ProbeResult) => { if (!done) { done = true; clearTimeout(timer); socket.destroy(); resolve(result); } };
    const socket = net.connect({ host, port, lookup: lookupOf(deps) });
    const timer = setTimeout(() => finish({ ok: false, latencyMs: null, error: "timeout" }), timeoutMs);
    socket.once("connect", () => finish({ ok: true, latencyMs: elapsed(started) }));
    socket.once("error", (error) => finish({ ok: false, latencyMs: null, error: networkError(error) }));
  });
}

/** A TLS handshake: the leaf certificate, whether it is trusted for `host`. Nothing is sent. */
export function probeTls(host: string, port: number, timeoutMs: number, deps: GatewayProbeDeps = {}): Promise<ProbeResult> {
  if (literalRefused(host)) return Promise.resolve({ ok: false, latencyMs: null, error: "target_not_public" });
  return new Promise((resolve) => {
    const started = performance.now();
    let done = false;
    const finish = (result: ProbeResult) => { if (!done) { done = true; clearTimeout(timer); socket.destroy(); resolve(result); } };
    const socket = tls.connect({
      host, port, lookup: lookupOf(deps),
      ...(net.isIP(host) ? {} : { servername: host }),
      // Verified below: an untrusted chain still gives the expiry.
      rejectUnauthorized: false,
      ...(deps.ca ? { ca: [...tls.rootCertificates, String(deps.ca)] } : {}),
    });
    const timer = setTimeout(() => finish({ ok: false, latencyMs: null, error: "timeout" }), timeoutMs);
    socket.once("secureConnect", () => {
      const latencyMs = elapsed(started);
      const info = certInfo(socket.getPeerCertificate());
      if (socket.authorized) finish({ ok: true, latencyMs, ...info });
      else finish({ ok: false, latencyMs, error: tlsErrorCode(socket.authorizationError), ...info });
    });
    socket.once("error", (error) => finish({ ok: false, latencyMs: null, error: networkError(error) }));
  });
}

type Hop = { status: number; location: string | null; matched: boolean | null; tls: ReturnType<typeof certInfo> };

function oneRequest(url: URL, method: "GET" | "HEAD", contains: string | undefined, timeoutMs: number, deps: GatewayProbeDeps): Promise<Hop> {
  return new Promise((resolve, reject) => {
    let done = false;
    let tlsInfo: ReturnType<typeof certInfo> = {};
    const finish = (fn: () => void) => { if (!done) { done = true; clearTimeout(timer); fn(); } };
    const secure = url.protocol === "https:";
    const req = (secure ? https : http).request(url, {
      method, agent: false, lookup: lookupOf(deps),
      headers: { "user-agent": USER_AGENT, accept: "*/*", "accept-encoding": "identity" },
      ...(secure && deps.ca ? { ca: [...tls.rootCertificates, String(deps.ca)] } : {}),
    }, (res) => {
      const status = res.statusCode ?? 0;
      const location = typeof res.headers.location === "string" ? res.headers.location : null;
      if (!contains || method === "HEAD" || (location && status >= 300 && status < 400)) {
        finish(() => resolve({ status, location, matched: null, tls: tlsInfo }));
        res.destroy();
        req.destroy();
        return;
      }
      // At most 1 MiB is read; only whether `contains` appeared is kept.
      const chunks: Buffer[] = [];
      let size = 0;
      const check = () => Buffer.concat(chunks).toString("utf8").includes(contains);
      res.on("data", (chunk: Buffer) => {
        if (done) return;
        const room = MAX_BODY_BYTES - size;
        chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
        size += Math.min(chunk.length, room);
        if (size >= MAX_BODY_BYTES) {
          const matched = check();
          finish(() => resolve({ status, location, matched, tls: tlsInfo }));
          res.destroy();
          req.destroy();
        }
      });
      res.on("end", () => finish(() => resolve({ status, location, matched: check(), tls: tlsInfo })));
      res.on("error", (error) => finish(() => reject(error)));
    });
    req.on("socket", (socket) => {
      socket.once("secureConnect", () => { tlsInfo = certInfo((socket as tls.TLSSocket).getPeerCertificate()); });
    });
    const timer = setTimeout(() => { finish(() => reject(new Error("timeout"))); req.destroy(); }, Math.max(1, timeoutMs));
    req.on("error", (error) => finish(() => reject(error)));
    req.end();
  });
}

export async function probeHttp(target: string, options: HttpOptions, timeoutMs: number, deps: GatewayProbeDeps = {}): Promise<ProbeResult> {
  const started = performance.now();
  let url: URL;
  try { url = assertFetchableUrl(target); } catch (error) { return { ok: false, latencyMs: null, error: networkError(error) }; }
  let tlsInfo: ReturnType<typeof certInfo> = {};
  for (let hop = 0; ; hop++) {
    const remaining = timeoutMs - (performance.now() - started);
    if (remaining <= 0) return { ok: false, latencyMs: null, error: "timeout", ...tlsInfo };
    let result: Hop;
    try {
      result = await oneRequest(url, options.method, options.contains, remaining, deps);
    } catch (error) {
      const code = String((error as { code?: unknown })?.code ?? "");
      if (url.protocol === "https:" && isCertError(code)) {
        // The certificate failed: read it without sending anything, for the expiry.
        const port = Number(url.port || 443);
        const host = url.hostname.replace(/^\[|\]$/g, "");
        const probe = await probeTls(host, port, Math.max(1000, timeoutMs - (performance.now() - started)), deps);
        return { ...probe, ok: false, error: probe.ok ? tlsErrorCode(code) : probe.error ?? tlsErrorCode(code) };
      }
      return { ok: false, latencyMs: null, error: networkError(error), ...tlsInfo };
    }
    if (url.protocol === "https:" && Object.keys(result.tls).length) tlsInfo = result.tls;
    const latencyMs = elapsed(started);
    if (options.followRedirects && result.location && [301, 302, 303, 307, 308].includes(result.status)) {
      if (hop >= MAX_REDIRECTS) return { ok: false, latencyMs, status: result.status, error: "too_many_redirects", ...tlsInfo };
      try {
        url = assertFetchableUrl(new URL(result.location, url));
      } catch (error) {
        return { ok: false, latencyMs, status: result.status, error: networkError(error) === "target_not_public" ? "target_not_public" : "redirect_not_allowed", ...tlsInfo };
      }
      continue;
    }
    const out: ProbeResult = { ok: true, latencyMs, status: result.status, ...tlsInfo };
    if (!statusMatches(result.status, options.expectStatus)) return { ...out, ok: false, error: "unexpected_status" };
    if (options.contains && options.method === "GET" && result.matched === false) return { ...out, ok: false, error: "content_mismatch" };
    return out;
  }
}

/** One check from the gateway (public targets only). */
export async function probeFromGateway(spec: ProbeSpec, deps: GatewayProbeDeps = {}): Promise<ProbeResult> {
  try {
    if (spec.kind === "http") {
      return await probeHttp(spec.target, spec.http ?? { method: "GET", expectStatus: "2xx", followRedirects: true }, spec.timeoutMs, deps);
    }
    const hp = parseHostPort(spec.target, spec.kind === "tls" ? 443 : undefined);
    if (!hp) return { ok: false, latencyMs: null, error: "invalid_target" };
    return spec.kind === "tcp" ? await probeTcp(hp.host, hp.port, spec.timeoutMs, deps) : await probeTls(hp.host, hp.port, spec.timeoutMs, deps);
  } catch (error) {
    return { ok: false, latencyMs: null, error: networkError(error) };
  }
}
