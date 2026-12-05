import assert from "node:assert/strict";
import test from "node:test";
import { assertPublicUrl, fetchUrl, isPublicAddress, planEdit, translateAlias } from "./dc-compat.js";

test("edit_block: exact match replaces exactly expected_replacements", () => {
  const plan = planEdit("a = 1\nb = 2\n", "b = 2", "b = 3");
  assert.deepEqual(plan, { ok: true, content: "a = 1\nb = 3\n", replacements: 1, mode: "exact" });
  const twice = planEdit("x\nx\n", "x", "y");
  assert.equal(twice.ok, false);
  assert.equal((twice as any).error, "match_count_mismatch");
  assert.equal((twice as any).matches, 2);
  assert.equal(planEdit("x\nx\n", "x", "y", 2).ok, true);
});

test("edit_block: whitespace-tolerant match only when unique", () => {
  const src = "function f() {\n    if (a)   {\r\n        return 1;\n    }\n}\n";
  const plan = planEdit(src, "if (a) {\n  return 1;\n}", "if (a) {\n  return 2;\n}");
  assert.equal(plan.ok, true);
  assert.equal((plan as any).mode, "whitespace");
  assert.match((plan as any).content, /return 2;/);
  assert.doesNotMatch((plan as any).content, /return 1;/);
  const dup = planEdit("a  b\na b\n", "a\tb", "c");
  assert.equal(dup.ok, false);
  assert.equal((dup as any).matches, 2);
});

test("edit_block: no match reports the closest line and changes nothing", () => {
  const plan = planEdit("const timeout = 30;\nconst retries = 5;\n", "const timeOut = 30;", "x");
  assert.equal(plan.ok, false);
  assert.equal((plan as any).error, "no_match");
  assert.equal((plan as any).closest_line, 1);
  assert.equal(planEdit("abc", "", "x").ok, false);
  assert.equal(planEdit("abc", "abc", "x", 0).ok, false);
});

test("aliases map to native tools", () => {
  assert.deepEqual(translateAlias("read_file", { path: "/a" }), { name: "fs_read", args: { path: "/a" } });
  assert.deepEqual(translateAlias("read_file", { path: "/a", offset: -10, length: 5, device_id: "d" }),
    { name: "fs_read_lines", args: { device_id: "d", path: "/a", offset_lines: -10, limit_lines: 5 } });
  assert.deepEqual(translateAlias("write_file", { path: "/a", content: "hé" }),
    { name: "fs_write", args: { path: "/a", content_base64: Buffer.from("hé").toString("base64"), create_parents: true } });
  assert.equal(translateAlias("write_file", { path: "/a", content: "x", mode: "append" })!.name, "fs_append");
  assert.deepEqual(translateAlias("create_directory", { path: "/d" }), { name: "fs_mkdir", args: { path: "/d", recursive: true } });
  assert.deepEqual(translateAlias("read_file", { path: "/r/A.PDF", offset: 0, length: 3 }),
    { name: "pdf_read", args: { path: "/r/A.PDF", start_page: 1, page_count: 3 } });
  assert.deepEqual(translateAlias("read_file", { path: "/r/a.pdf", offset: -2 }),
    { name: "pdf_read", args: { path: "/r/a.pdf", start_page: -2 } });
  assert.equal(translateAlias("edit_block", {}), null);
});

test("url_fetch refuses private, loopback, link-local and odd schemes", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::7f00:1", "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::1", "fec0::1", "192.0.0.8", "198.18.0.1", "240.0.0.1"])
    assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ["1.1.1.1", "148.135.181.148", "2606:4700::1111", "2a00:1450:4001::1"]) assert.equal(isPublicAddress(ip), true, ip);
  await assert.rejects(assertPublicUrl("http://127.0.0.1:8787/"), /private_address_refused/);
  await assert.rejects(assertPublicUrl("http://[::ffff:169.254.169.254]/"), /private_address_refused/);
  await assert.rejects(assertPublicUrl("file:///etc/passwd"), /url_not_allowed/);
  await assert.rejects(assertPublicUrl("https://u:p@example.com"), /url_not_allowed/);
  assert.equal((await assertPublicUrl("https://example.com/x")).hostname, "example.com");
});

test("url_fetch re-checks redirects and bounds the body", async () => {
  const reply = (status: number, headers: Record<string, string>, body: Buffer | string = "", truncated = false) =>
    (async () => ({ status, headers, body: Buffer.from(body), truncated })) as never;
  await assert.rejects(fetchUrl("https://example.com/", reply(302, { location: "http://10.0.0.5/admin" })), /private_address_refused/);
  await assert.rejects(fetchUrl("https://example.com/", reply(302, { location: "file:///etc/passwd" })), /url_not_allowed/);
  const big = await fetchUrl("https://example.com/", reply(200, { "content-type": "text/plain" }, "a".repeat(10), true));
  assert.equal(big.truncated, true);
  assert.equal((await fetchUrl("https://example.com/", reply(200, { "content-type": "image/png" }, Buffer.from([1, 2, 3]))) as any).error, "binary_content_not_returned");
});

test("MSAG-22 F-1: the connection is pinned to the checked address (no DNS rebinding)", async () => {
  const { pinnedGet, publicLookup } = await import("./public-net.js");
  const http = await import("node:http");
  let hits = 0;
  const server = http.createServer((_req, res) => { hits++; res.end("internal secret"); });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as any).port;
  try {
    // "localhost" resolves to loopback: refused at connect time, nothing reaches the server.
    await assert.rejects(pinnedGet(new URL(`http://localhost:${port}/`), { maxBytes: 100, deadlineMs: 2000 }), /private_address_refused/);
    // A resolver that answers public first and private later (rebinding) is checked on the answer used.
    let calls = 0;
    const rebinding = ((_h: string, _o: unknown, cb: (e: null, a: Array<{ address: string; family: number }>) => void) =>
      cb(null, [{ address: calls++ === 0 ? "93.184.216.34" : "127.0.0.1", family: 4 }])) as never;
    calls = 1;
    await assert.rejects(pinnedGet(new URL(`http://rebind.example:${port}/`), { maxBytes: 100, deadlineMs: 2000, lookup: publicLookup(rebinding) }), /private_address_refused/);
    assert.equal(hits, 0);
  } finally { server.close(); }
});

test("MSAG-22 F-2: a slow server cannot hold a fetch past the total deadline", async () => {
  const { pinnedGet } = await import("./public-net.js");
  const http = await import("node:http");
  const server = http.createServer((_req, res) => { res.writeHead(200); const t = setInterval(() => res.write("x"), 200); res.on("close", () => clearInterval(t)); });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as any).port;
  const toLocal = ((_h: string, o: { all?: boolean }, cb: (e: null, a: unknown, f?: number) => void) =>
    o?.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4)) as never;
  try {
    const started = Date.now();
    await assert.rejects(pinnedGet(new URL(`http://slow.example:${port}/`), { maxBytes: 10_000, deadlineMs: 800, lookup: toLocal }), /timeout/);
    assert.ok(Date.now() - started < 2000);
    const capped = await pinnedGet(new URL(`http://slow.example:${port}/`), { maxBytes: 3, deadlineMs: 5000, lookup: toLocal });
    assert.equal(capped.truncated, true);
    assert.equal(capped.body.length, 3);
    await assert.rejects(pinnedGet(new URL(`http://slow.example:${port}/`), { maxBytes: 3, deadlineMs: 5000, lookup: toLocal, overflow: "error" }), /document_too_large/);
  } finally { server.closeAllConnections(); server.close(); }
});
