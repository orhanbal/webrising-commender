import test from "node:test";
import assert from "node:assert/strict";
import type { CimdFetch } from "./oauth-cimd.js";

process.env.DATABASE_URL ||= "postgres://commender:unit-test@localhost:5432/commender";
const { cimdTtl, fetchCimd, isCimdClientId, localOnlyRedirects, parseCimd, publicLookup, resolveCimdClient } = await import("./oauth-cimd.js");
const { consentPage } = await import("./connections.js");

const URL_ID = "https://app.example.com/oauth/client.json";
const doc = (extra: Record<string, unknown> = {}) => JSON.stringify({
  client_id: URL_ID, client_name: "Example AI", redirect_uris: ["https://app.example.com/callback"], ...extra,
});
const served = (body: string, headers: { contentType?: string; cacheControl?: string; status?: number } = {}): CimdFetch =>
  async () => ({ status: headers.status ?? 200, contentType: headers.contentType ?? "application/json", cacheControl: headers.cacheControl ?? "", body });

test("MR-08: only https URLs with a path are metadata-document client ids", () => {
  assert.equal(isCimdClientId(URL_ID), true);
  for (const id of ["wrcoc_abc", "http://app.example.com/c.json", "https://app.example.com", "https://app.example.com/",
    "https://u:p@app.example.com/c.json", "https://app.example.com/c.json#x", "https://APP.example.com/c.json", ""]) {
    assert.equal(isCimdClientId(id), false, id);
  }
});

test("MR-08: the document must name itself, a client name and allowed redirect URIs", () => {
  assert.deepEqual(parseCimd(URL_ID, doc()), { client_id: URL_ID, client_name: "Example AI", redirect_uris: ["https://app.example.com/callback"] });
  const bad: Array<[string, string]> = [
    ["not json", "invalid_json"],
    ["[]", "invalid_json"],
    [doc({ client_id: "https://evil.example/c.json" }), "client_id_mismatch"],
    [doc({ client_name: "  " }), "client_name_required"],
    [doc({ redirect_uris: [] }), "invalid_redirect_uris"],
    [doc({ redirect_uris: ["http://evil.example/cb"] }), "invalid_redirect_uris"],
    [doc({ redirect_uris: ["https://a.example/cb", "https://a.example/cb"] }), "invalid_redirect_uris"],
    [doc({ token_endpoint_auth_method: "private_key_jwt" }), "unsupported_auth_method"],
    [doc({ client_secret: "x" }), "secret_not_allowed"],
    [doc({ grant_types: ["client_credentials"] }), "invalid_grants"],
  ];
  for (const [body, error] of bad) assert.throws(() => parseCimd(URL_ID, body), new RegExp(error), body);
});

test("MR-08: cache lifetime follows Cache-Control within 5 minutes and 24 hours", () => {
  assert.equal(cimdTtl(""), 3600);
  assert.equal(cimdTtl("public, max-age=7200"), 7200);
  assert.equal(cimdTtl("max-age=10"), 300);
  assert.equal(cimdTtl("max-age=9999999"), 86400);
  assert.equal(cimdTtl("no-store"), 300);
});

test("MR-08: fetch refuses non-200 and non-JSON responses", async () => {
  await assert.rejects(fetchCimd(URL_ID, served(doc(), { status: 302 })), /fetch_failed/);
  await assert.rejects(fetchCimd(URL_ID, served(doc(), { contentType: "text/html" })), /not_json/);
  const ok = await fetchCimd(URL_ID, served(doc(), { contentType: "application/json; charset=utf-8", cacheControl: "max-age=600" }));
  assert.equal(ok.ttl, 600);
  assert.equal(ok.client.client_name, "Example AI");
});

test("MR-08: lookups that reach private addresses are refused (SSRF, DNS rebinding)", async () => {
  const fake = (address: string) => ((_h: string, _o: unknown, cb: (e: null, a: Array<{ address: string; family: number }>) => void) =>
    cb(null, [{ address, family: address.includes(":") ? 6 : 4 }])) as never;
  const run = (address: string) => new Promise<string>((resolve, reject) =>
    publicLookup(fake(address))("x.example", {}, (err, addr) => err ? reject(err) : resolve(String(addr))));
  for (const ip of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "192.168.1.1", "::1", "fd00::1"]) {
    await assert.rejects(run(ip), /private_address_refused/, ip);
  }
  assert.equal(await run("93.184.216.34"), "93.184.216.34");
});

test("MR-08: resolve uses the stored copy while fresh and stores a fetched one", async () => {
  const calls: Array<{ text: string; values?: unknown[] }> = [];
  let stored: unknown = null;
  const query = async (text: string, values?: unknown[]) => {
    calls.push({ text, ...(values ? { values } : {}) });
    if (text.startsWith("select")) return { rows: stored ? [stored] : [] };
    stored = { client_id: values![0], client_name: values![1], redirect_uris: JSON.parse(String(values![2])) };
    return { rows: [] };
  };
  let fetches = 0;
  const fetchImpl: CimdFetch = async (u) => { fetches++; return served(doc())(u); };
  const first = await resolveCimdClient(URL_ID, { query, fetchImpl });
  assert.equal(first?.client_name, "Example AI");
  assert.match(calls[1]!.text, /on conflict\(client_id\) do update/);
  assert.equal(calls[1]!.values![4], 3600);
  const second = await resolveCimdClient(URL_ID, { query, fetchImpl });
  assert.equal(second?.client_name, "Example AI");
  assert.equal(fetches, 1);
  assert.equal(await resolveCimdClient(URL_ID.replace("client", "other"), { query: async () => ({ rows: [] }), fetchImpl }), null);
  assert.equal(await resolveCimdClient("wrcoc_x", { query, fetchImpl }), null);
});

test("MR-08: consent warns when a metadata-document client only returns to localhost", () => {
  assert.equal(localOnlyRedirects(["http://127.0.0.1:3000/cb", "http://localhost/cb"]), true);
  assert.equal(localOnlyRedirects(["http://127.0.0.1:3000/cb", "https://app.example.com/cb"]), false);
  const page = (localOnly: boolean) => consentPage({ locale: "en", client: "Tool", host: "127.0.0.1:3000", email: "a@b.c", role: "owner",
    base: "https://wecommander.app", hidden: {}, localOnly });
  assert.match(page(true), /only returns to this computer \(<code>127\.0\.0\.1:3000<\/code>\)/);
  assert.doesNotMatch(page(false), /only returns to this computer/);
});
