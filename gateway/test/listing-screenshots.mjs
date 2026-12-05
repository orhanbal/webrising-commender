// Directory listing screenshots (Marketplace MR-15). Renders the built web
// dashboard with fixed demo data (no real account, no network) in headless
// Chrome and writes 1440×900 PNGs to docs/marketplace/listing/.
//
//   cd gateway && (cd ui && npm run build) && node test/listing-screenshots.mjs
//
// CHROME=/path/to/chrome overrides the browser. Logos are resized from
// desktop/icons/icon.png when Python with Pillow is available.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const root = resolve(new URL("../ui/dist/", import.meta.url).pathname);
const publicAssets = resolve(new URL("../public/assets/", import.meta.url).pathname);
const out = resolve(new URL("../../docs/marketplace/listing/", import.meta.url).pathname);
mkdirSync(out, { recursive: true });
assert.ok(existsSync(join(root, "index.html")), "Build the UI first: cd gateway/ui && npm run build");

const now = Date.now();
const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
const org = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
const demo = "3f9d2b17-8a4c-4e5b-b1d6-9c0e7a2f4b58";
const laptop = "7c2e9a41-5b3d-4f6a-9e1c-2d8b4a6f0e13";
const fixtures = {
  "/api/auth/me": { email: "alex@example.com", actor: "alex", role: "owner", authKind: "session", global: false, organizationId: org },
  "/api/auth/organizations": { items: [{ id: org, name: "Example Ops", role: "owner" }] },
  "/api/organization": { item: { id: org, name: "Example Ops", relay_region: null } },
  "/api/relay-regions": { enabled: false, items: [] },
  "/api/billing": { mode: "saas", entitled: true, plan: { key: "pro", name: "Pro" }, subscription: { status: "active", provider: "paddle", currentPeriodEnd: ago(-43200) }, usage: { devices: 2 } },
  "/api/devices": { items: [
    { id: demo, name: "demo-server", platform: "linux", agent_version: "1.0.4", online: true, last_seen_at: ago(0), trust_level: "standard", trust_full_until: null, safety_net: true },
    { id: laptop, name: "alex-macbook", platform: "macos", agent_version: "1.0.4", online: true, last_seen_at: ago(2), trust_level: "strict", trust_full_until: null, safety_net: true },
  ] },
  "/api/ssh-targets": { items: [] },
  "/api/centers": { items: [] },
  "/api/tokens": { items: [] },
  "/api/trust/autonomy": { items: [] },
  "/api/connections": { items: [
    { id: "c1", client: "Claude", kind: "claude", host: "claude.ai", user: "alex@example.com", mine: true, profile: "managed", createdAt: ago(60 * 24 * 3), lastUsedAt: ago(1) },
    { id: "c2", client: "ChatGPT", kind: "chatgpt", host: "chatgpt.com", user: "alex@example.com", mine: true, profile: "read_only", createdAt: ago(60 * 24 * 9), lastUsedAt: ago(60 * 5) },
  ] },
  "/api/approval-requests": { items: [
    { id: "22222222-2222-4222-8222-222222222222", device_id: demo, requested_by: "oauth:claude", action_kind: "fs_write",
      action: { kind: "fs_write", path: "/srv/demo/projects/shop-api/src/server.js", contentBase64: Buffer.from("// + GET /version\n").toString("base64") },
      status: "pending", expires_at: ago(-9), created_at: ago(0) },
    { id: "22222222-2222-4222-8222-222222222223", device_id: demo, requested_by: "oauth:claude", action_kind: "process_exec",
      action: { kind: "process_exec", command: "systemctl restart shop-api", timeoutMs: 30000 }, status: "pending", expires_at: ago(-8), created_at: ago(1) },
  ] },
  "/api/audit": { items: [
    { id: "1", actor: "oauth:claude", device_id: demo, tool: "fs_write", risk: "medium", outcome: "approval_pending", detail: null, via: "oauth:c1:claude:managed", created_at: ago(0) },
    { id: "2", actor: "oauth:claude", device_id: demo, tool: "log_query", risk: "low", outcome: "success", detail: null, via: "oauth:c1:claude:managed", created_at: ago(1) },
    { id: "3", actor: "oauth:claude", device_id: demo, tool: "fs_read", risk: "low", outcome: "success", detail: null, via: "oauth:c1:claude:managed", created_at: ago(2) },
    { id: "4", actor: "oauth:chatgpt", device_id: demo, tool: "fs_write", risk: "medium", outcome: "forbidden_by_profile", detail: null, via: "oauth:c2:chatgpt:read_only", created_at: ago(30) },
    { id: "5", actor: "oauth:chatgpt", device_id: demo, tool: "server_overview", risk: "low", outcome: "success", detail: null, via: "oauth:c2:chatgpt:read_only", created_at: ago(31) },
    { id: "6", actor: "user:alex@example.com", device_id: demo, tool: "approval_request.approve", risk: "high", outcome: "success", detail: "{}", via: null, created_at: ago(45) },
  ] },
  "/api/usage": { monthCalls: 412, limit: 5000, dailyAverage: 31, resetAt: ago(-43200), daily: [], months: [], topTools: [] },
  "/api/activity": { items: [] },
  [`/api/devices/${demo}/command-allowlist`]: { items: [{ id: "33333333-3333-4333-8333-333333333333", pattern: "df -h", created_at: ago(60 * 24) }] },
  [`/api/devices/${laptop}/command-allowlist`]: { items: [] },
  "/api/messages": { items: [] },
  "/api/public/site-content": { item: null },
  "/api/public/downloads": { available: false, releaseUrl: "https://wecommander.app/download", tagName: null, assets: [] },
};

const contentType = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };
const server = createServer((req, res) => {
  const pathname = new URL(req.url, "http://localhost").pathname;
  const respond = (code, body, type = "application/json") => { res.writeHead(code, { "content-type": type }); res.end(body); };
  if (pathname.startsWith("/api/public/brand/")) {
    const name = { logo_light: "wecommander-white.svg", logo_dark: "wecommander-black.svg", favicon: "wecommander-favicon.svg" }[pathname.split("/").at(-1)];
    const file = name && join(publicAssets, name);
    return file && existsSync(file) ? respond(200, readFileSync(file), "image/svg+xml") : respond(404, "");
  }
  if (pathname.startsWith("/api/")) return respond(fixtures[pathname] ? 200 : 404, JSON.stringify(fixtures[pathname] || { error: "not_found" }));
  if (pathname.startsWith("/modern/assets/")) {
    const file = resolve(root, "assets", pathname.slice("/modern/assets/".length));
    if (!file.startsWith(join(root, "assets") + "/") || !existsSync(file)) return respond(404, "");
    return respond(200, readFileSync(file), contentType[extname(file)] || "application/octet-stream");
  }
  if (pathname.startsWith("/assets/wecommander-")) {
    const file = join(publicAssets, pathname.split("/").at(-1));
    return existsSync(file) ? respond(200, readFileSync(file), "image/svg+xml") : respond(404, "");
  }
  return respond(200, readFileSync(join(root, "index.html")), "text/html; charset=utf-8");
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));

const chrome = process.env.CHROME || ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].find((bin) => spawnSync("which", [bin]).status === 0)
  || (existsSync("/opt/pw-browsers") ? spawnSync("sh", ["-c", "ls -d /opt/pw-browsers/chromium-*/chrome-linux/chrome | head -n1"]).stdout.toString().trim() : "");
assert.ok(chrome, "Chrome or Chromium is needed (set CHROME=/path/to/chrome)");
const profile = mkdtempSync(join(tmpdir(), "wc-listing-"));
const proc = spawn(chrome, ["--headless=new", "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--hide-scrollbars", "--remote-allow-origins=*",
  "--remote-debugging-port=0", "--user-data-dir=" + profile, "--lang=en-US", "about:blank"], { stdio: "ignore" });
const pending = new Map(); let id = 0; let ws;
try {
  let port = 0;
  for (let i = 0; i < 600 && !port; i++) { try { port = Number(readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]); } catch { await sleep(100); } }
  assert.ok(port, "Chrome DevTools did not start");
  const list = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
  ws = new WebSocket(list.find((x) => x.type === "page").webSocketDebuggerUrl);
  await new Promise((ok, fail) => { ws.addEventListener("open", ok, { once: true }); ws.addEventListener("error", fail, { once: true }); });
  ws.addEventListener("message", (event) => { const m = JSON.parse(event.data); const p = pending.get(m.id); if (p) { pending.delete(m.id); m.error ? p.reject(Error(JSON.stringify(m.error))) : p.resolve(m.result); } });
  const call = (method, params = {}) => new Promise((resolve, reject) => { const key = ++id; pending.set(key, { resolve, reject }); ws.send(JSON.stringify({ id: key, method, params })); });
  const evalJs = async (expression) => { const r = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); return r.result?.value; };
  await call("Page.enable"); await call("Runtime.enable");
  await call("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  // English UI, light theme, no first-visit prompts.
  await call("Page.addScriptToEvaluateOnNewDocument", { source: "try{localStorage.setItem('wecommander-theme','light');localStorage.setItem('wecommander-locale','en');localStorage.setItem('wecommander-lang','en')}catch{}" });
  const shots = [
    ["/connections", "Claude", "01-connections"],
    ["/approvals", "systemctl restart shop-api", "02-approvals"],
    ["/devices", "demo-server", "03-devices"],
    ["/mcp", "/mcp", "04-mcp"],
    ["/audit", "forbidden_by_profile", "05-audit"],
  ];
  for (const [page, keyword, name] of shots) {
    await call("Page.navigate", { url: "http://127.0.0.1:" + server.address().port + page + "?lang=en" });
    let text = "";
    for (let i = 0; i < 300 && !text.includes(keyword); i++) { await sleep(100); text = await evalJs("document.querySelector('#root')?.textContent||''"); }
    assert.ok(text.includes(keyword), `${page} did not show "${keyword}"`);
    // Show the production address instead of this local server's.
    await evalJs(`(()=>{const w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);for(let n;(n=w.nextNode());)if(n.nodeValue.includes(location.origin))n.nodeValue=n.nodeValue.split(location.origin).join("https://wecommander.app")})()`);
    await sleep(400);
    const image = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    writeFileSync(join(out, name + ".png"), Buffer.from(image.data, "base64"));
    console.log("wrote", join("docs/marketplace/listing", name + ".png"));
  }
} finally {
  ws?.close(); server.close();
  const exited = new Promise((ok) => proc.once("exit", ok));
  proc.kill();
  await Promise.race([exited, sleep(5000)]);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const icon = resolve(new URL("../../desktop/icons/icon.png", import.meta.url).pathname);
const resize = spawnSync("python3", ["-I", "-c",
  "import sys\nfrom PIL import Image\nsrc=Image.open(sys.argv[1]).convert('RGBA')\nfor n in (512,256,128,64): src.resize((n,n),Image.LANCZOS).save(f'{sys.argv[2]}/logo-{n}.png',optimize=True)",
  icon, out], { encoding: "utf8" });
console.log(resize.status === 0 ? "wrote docs/marketplace/listing/logo-{512,256,128,64}.png" : "logos skipped (needs Python with Pillow): " + (resize.stderr || "").trim().split("\n").at(-1));
