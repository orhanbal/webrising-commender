// WECOMMANDER Management Center window. All gateway calls go through the
// app's Rust commands; this page never holds the center token.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
let state = null;
let tab = "approvals";
let minutes = 60;
let confirmId = null;
let busy = false;

const kinds = {
  process_exec: "Komut çalıştır",
  process_kill: "İşlemi sonlandır",
  task_start: "Arka plan görevi başlat",
  task_cancel: "Görevi iptal et",
  terminal_start: "Terminal aç",
  terminal_stop: "Terminali kapat",
  fs_delete: "Dosya sil",
  fs_move: "Dosya taşı",
};

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children) if (child != null) node.append(child);
  return node;
}

function remaining(iso) {
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return "süresi doldu";
  const m = Math.floor(ms / 60000), s = Math.floor((ms % 60000) / 1000);
  return m >= 60 ? `${Math.round(m / 60)} sa` : m > 0 ? `${m} dk ${s} sn` : `${s} sn`;
}

function until(iso) {
  if (!iso) return "süresiz";
  return new Date(iso).toLocaleString("tr-TR", { dateStyle: "short", timeStyle: "short" }) + "'e kadar";
}

function minutesToMorning() {
  const now = new Date();
  const target = new Date(now);
  target.setHours(9, 0, 0, 0);
  if (target <= now) target.setDate(target.getDate() + 1);
  return Math.max(5, Math.round((target - now) / 60000));
}

function showError(message) {
  $("error").textContent = message || "";
  $("error").hidden = !message;
}

async function call(command, args) {
  if (busy) return null;
  busy = true;
  try {
    const next = await invoke(command, args);
    showError("");
    if (next && next.phase) render(next);
    return next;
  } catch (error) {
    showError(typeof error === "string" ? error : (error && error.message) || String(error));
    return null;
  } finally {
    busy = false;
  }
}

function renderPending() {
  const list = $("pendingList");
  list.replaceChildren();
  const items = state.pending;
  $("pendingEmpty").hidden = items.length > 0;
  $("pendingCount").hidden = items.length === 0;
  $("pendingCount").textContent = String(items.length);
  for (const item of items) {
    const expired = new Date(item.expiresAt).getTime() <= Date.now();
    const confirming = confirmId && confirmId.id === item.id;
    const actions = confirming
      ? el("div", { class: "row" },
          el("span", { class: "small" }, confirmId.approve ? "Yalnız bu işlem, bir kez." : "Yapay zekâ bunu çalıştıramaz."),
          el("button", { class: confirmId.approve ? "primary" : "danger", onclick: () => decide(item.id, confirmId.approve) },
            confirmId.approve ? "Evet, onayla" : "Evet, reddet"),
          el("button", { class: "ghost", onclick: () => { confirmId = null; renderPending(); } }, "Vazgeç"))
      : el("div", { class: "row" },
          el("button", { class: "primary", disabled: expired, onclick: () => { confirmId = { id: item.id, approve: true }; renderPending(); } }, "Onayla"),
          el("button", { class: "ghost", disabled: expired, onclick: () => { confirmId = { id: item.id, approve: false }; renderPending(); } }, "Reddet"));
    list.append(el("li", { class: "item" },
      el("div", { class: "meta" },
        el("strong", {}, item.deviceName),
        el("span", { class: "badge" }, kinds[item.kind] || item.kind),
        el("span", { class: "time", "data-expires": item.expiresAt }, remaining(item.expiresAt))),
      item.summary ? el("code", {}, item.summary) : null,
      actions));
  }
}

async function decide(id, approve) {
  confirmId = null;
  await call("decide", { id, approve });
}

function renderAutonomy() {
  const active = state.autonomy;
  $("autonomyActive").hidden = active.length === 0;
  $("autonomyList").replaceChildren(...active.map((d) => el("li", {}, `${d.name} · ${until(d.trustFullUntil)}`)));
  const box = $("scopeDevices");
  const checked = new Set([...box.querySelectorAll("input:checked")].map((i) => i.value));
  box.replaceChildren(...state.devices.map((d) =>
    el("label", { class: "inline" }, el("input", { type: "checkbox", value: d.id, checked: checked.has(d.id) }), ` ${d.name}`)));
  $("banner").hidden = active.length === 0;
  $("banner").textContent = active.length
    ? `Otonom mod açık: ${active.length} cihazda onay istenmiyor.`
    : "";
  updateStartButton();
}

function selectedDevices() {
  const scope = document.querySelector("input[name=scope]:checked").value;
  if (scope === "all") return null;
  return [...$("scopeDevices").querySelectorAll("input:checked")].map((i) => i.value);
}

function updateStartButton() {
  const devices = selectedDevices();
  $("startAutonomy").disabled = !$("password").value || (devices !== null && devices.length === 0);
}

function platformName(p) {
  return { windows: "Windows", macos: "macOS", linux: "Linux" }[p] || p || "";
}

function renderDevices() {
  const list = $("deviceList");
  $("devicesEmpty").hidden = state.devices.length > 0;
  list.replaceChildren(...state.devices.map((d) => el("li", { class: "item device" },
    el("span", { class: d.online ? "dot on" : "dot", title: d.online ? "Çevrimiçi" : "Çevrimdışı" }),
    el("div", { class: "grow" },
      el("strong", {}, d.name),
      el("div", { class: "small muted" },
        [platformName(d.platform), d.online ? "çevrimiçi" : "çevrimdışı",
         d.agentVersion ? "sürüm " + d.agentVersion : null,
         d.trustLevel === "full" ? `otonom (${until(d.trustFullUntil)})` : d.trustLevel === "strict" ? "sıkı" : "standart"]
          .filter(Boolean).join(" · ")),
      updateControls(d, progressFor(d.id))))));
}

// ---- remote agent update ("Güncelle") ----
let updateConfirm = null;   // device id awaiting "Evet"
const updateBusy = new Set();
const updateResults = {};   // device id → { ok, message, command }

function canUpdate() {
  const role = state && state.me && state.me.role;
  return role === "admin" || role === "owner";
}

function copyText(text, button, label = "Kopyala") {
  const done = () => { button.textContent = "Kopyalandı"; setTimeout(() => { button.textContent = label; }, 1500); };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text) && done());
  } else if (fallbackCopy(text)) done();
}

function fallbackCopy(text) {
  const area = el("textarea", { class: "offscreen" });
  area.value = text;
  document.body.append(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch (_) { ok = false; }
  area.remove();
  return ok;
}

function outcomeNode(outcome) {
  if (!outcome) return null;
  return el("div", { class: "small " + (outcome.ok ? "oktext" : "warntext") },
    el("div", {}, outcome.message),
    outcome.command ? el("div", { class: "cmd" },
      el("code", {}, outcome.command),
      el("button", { onclick: (e) => copyText(outcome.command, e.currentTarget) }, "Kopyala")) : null);
}

// The progress of a device's update: from the device list or the İzleme
// poll, whichever reported last.
function progressFor(id, fromCard) {
  const fromList = state && state.updates ? state.updates[id] : null;
  if (!fromList) return fromCard || null;
  if (!fromCard) return fromList;
  return (fromCard.updatedAt || "") > (fromList.updatedAt || "") ? fromCard : fromList;
}

// The bar under a machine and its status line ("Yeni sürüm indiriliyor… %35 · 1 dk 20 sn")
// while the update runs; after it, only the line ("Güncellendi: 1.0.1 → 1.0.2" in
// green, or the failure in red).
function progressNode(v) {
  if (!v) return null;
  if (!v.running) return el("div", { class: "uprog" }, el("div", { class: "small utext " + v.tone }, v.text));
  const indeterminate = v.running && v.percent == null;
  return el("div", { class: "uprog" },
    el("div", { class: "ubar " + v.tone + (indeterminate ? " indeterminate" : ""), role: "progressbar",
                "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": v.percent == null ? null : String(Math.round(v.percent)) },
      el("span", { style: indeterminate ? null : `width:${Math.max(0, Math.min(100, v.percent || 0))}%` })),
    el("div", { class: "small utext " + v.tone },
      v.text, v.elapsed ? el("span", { class: "muted" }, " · " + v.elapsed) : null));
}

function updateRunning(id) {
  const v = progressFor(id);
  return !!(v && v.running);
}

// One control per machine: "Güncelleme var" (opens the same confirmation the
// old "Güncelle" did), a muted "Güncel", or the progress bar while an update
// runs. update_available comes from the server (Mac builds included); null
// (unknown) shows nothing.
function updateControls(d, view) {
  const progress = progressNode(view);
  if (view && view.running) return el("div", { class: "update" }, progress);
  const result = outcomeNode(updateResults[d.id]);
  let action = null;
  if (d.updateAvailable === true) {
    // An older gateway without progress: the request is still open.
    const pending = !view && !!d.updateRequestedAt;
    if (pending) {
      action = el("button", { disabled: true }, "Güncelleme bekleniyor…");
    } else if (canUpdate() && updateConfirm === d.id) {
      action = el("div", { class: "confirm" },
        el("p", { class: "small" }, `${d.name} güncellensin mi? Cihazdaki WECOMMANDER kısa bir süre yeniden başlayacak.`),
        el("div", { class: "row" },
          el("button", { class: "primary", onclick: () => updateDevice(d) }, "Güncelle"),
          el("button", { class: "ghost", onclick: () => { updateConfirm = null; rerenderUpdates(); } }, "Vazgeç")));
    } else if (canUpdate()) {
      action = el("button", {
        class: "primary",
        disabled: updateBusy.has(d.id),
        onclick: () => { updateConfirm = d.id; rerenderUpdates(); },
      }, updateBusy.has(d.id) ? "Gönderiliyor…" : "Güncelleme var");
    } else {
      // No right to update: the same words, not clickable.
      action = el("button", { disabled: true, title: "Güncellemek için yönetici veya sahip rolü gerekir." }, "Güncelleme var");
    }
  } else if (d.updateAvailable === false) {
    action = el("button", { class: "ghost current", disabled: true }, "Güncel");
  }
  if (!progress && !action && !result) return null;
  return el("div", { class: "update" },
    progress,
    action ? el("div", { class: "row" }, action) : null,
    result);
}

function rerenderUpdates() {
  if (!state || state.phase !== "signedIn") return;
  renderDevices();
  renderMonitor();
}

async function postUpdate(d) {
  updateBusy.add(d.id);
  try {
    updateResults[d.id] = await invoke("device_update", { id: d.id });
  } catch (error) {
    updateResults[d.id] = { ok: false, message: typeof error === "string" ? error : String(error), command: null };
  } finally {
    updateBusy.delete(d.id);
  }
  return updateResults[d.id];
}

async function updateDevice(d) {
  updateConfirm = null;
  rerenderUpdates();
  await postUpdate(d);
  rerenderUpdates();
}

function updatableDevices() {
  return state.devices.filter((d) => d.updateAvailable === true && !updateRunning(d.id)
    && !(d.updateRequestedAt && !progressFor(d.id)));
}

$("monUpdateAll").addEventListener("click", () => {
  const all = updatableDevices();
  const offline = all.filter((d) => !d.online).length;
  $("monAllText").textContent = `${all.length} cihaz güncellensin mi? Cihazlardaki WECOMMANDER kısa bir süre yeniden başlayacak.`
    + (offline ? ` Çevrimdışı ${offline} cihaz atlanır.` : "");
  $("monAllConfirm").hidden = false;
});
$("monAllNo").addEventListener("click", () => { $("monAllConfirm").hidden = true; });
$("monAllYes").addEventListener("click", async () => {
  $("monAllConfirm").hidden = true;
  const targets = updatableDevices().filter((d) => d.online);
  const box = $("monAllResult");
  box.hidden = false;
  box.replaceChildren(el("p", { class: "small muted" }, "Güncelleme istekleri gönderiliyor…"));
  rerenderUpdates();
  const lines = [];
  for (const d of targets) lines.push(await postUpdate(d));
  const ok = lines.filter((o) => o.ok).length;
  box.replaceChildren(
    el("p", { class: "small" }, `${ok} / ${targets.length} cihaz için güncelleme başlatıldı ya da istendi.`),
    ...lines.filter((o) => !o.ok).map(outcomeNode));
  rerenderUpdates();
});

// ---- İzleme ----
let fleet = null;

function pct(v) { return v == null ? "—" : "%" + Math.round(v); }
function level(v) { return v == null ? "" : v >= 90 ? "danger" : v >= 75 ? "warn" : ""; }

function bytes(n) {
  if (n == null) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
  return n.toLocaleString("tr-TR", { maximumFractionDigits: n < 10 && i > 0 ? 1 : 0 }) + " " + units[i];
}

function rate(n) { return n == null ? "–" : bytes(n) + "/sn"; }

function uptime(seconds) {
  if (seconds == null) return "";
  const d = Math.floor(seconds / 86400), h = Math.floor((seconds % 86400) / 3600), m = Math.floor((seconds % 3600) / 60);
  return d > 0 ? `${d} g ${h} sa` : h > 0 ? `${h} sa ${m} dk` : `${m} dk`;
}

function meter(label, value, extra) {
  return el("div", { class: "meter" },
    el("div", { class: "meter-head" }, el("span", {}, label), el("strong", { class: level(value) }, pct(value))),
    el("div", { class: "bar" }, el("span", { class: level(value), style: `width:${Math.max(0, Math.min(100, value || 0))}%` })),
    extra ? el("div", { class: "small muted ellipsis" }, extra) : null);
}

const SVG = "http://www.w3.org/2000/svg";
function sparkline(cpu, memory) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 120 28");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("class", "spark");
  const n = Math.max(cpu.length, memory.length);
  for (const [values, cls] of [[memory, "mem"], [cpu, "cpu"]]) {
    // Gaps (no reading) split the line.
    let d = "", pen = false;
    values.forEach((v, i) => {
      if (v == null) { pen = false; return; }
      const x = n <= 1 ? 120 : (i / (n - 1)) * 120;
      const y = 27 - Math.max(0, Math.min(100, v)) * 0.26;
      d += `${pen ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)} `;
      pen = true;
    });
    if (!d) continue;
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", d.trim());
    path.setAttribute("class", cls);
    svg.append(path);
  }
  return svg;
}

// The card's status, order, details and search text come from the app
// (fleet.rs); the window only filters on them.
function monitorCard(c) {
  const device = state.devices.find((d) => d.id === c.id) || {};
  const h = c.health;
  const mine = state.ownDeviceId && state.ownDeviceId === c.id;
  const stateName = c.state || (c.online ? "online" : "offline");
  const dot = { online: ["dot on", "Çevrimiçi"], unresponsive: ["dot warn", "Yanıt vermiyor"], offline: ["dot", "Çevrimdışı"] }[stateName] || ["dot", ""];
  const head = el("div", { class: "meta" },
    el("span", { class: dot[0], title: dot[1] }),
    el("strong", {}, c.name + (mine ? " (bu bilgisayar)" : "")),
    el("span", { class: "badge" }, [platformName(c.platform), c.agentVersion].filter(Boolean).join(" · ")),
    c.statusText ? el("span", { class: stateName === "unresponsive" ? "time warntext" : "time", title: c.error || null }, c.statusText) : null);
  const body = [];
  if (stateName === "online" && h) {
    const disk = [h.diskMount, h.diskAvailableBytes != null ? bytes(h.diskAvailableBytes) + " boş" : null].filter(Boolean).join(" · ");
    body.push(el("div", { class: "meters" },
      meter("İşlemci", h.cpuPercent),
      meter("Bellek", h.memoryPercent, h.memoryTotalBytes ? bytes(h.memoryTotalBytes) : null),
      meter("Disk", h.diskPercent, disk)));
    if ((c.cpuHistory || []).some((v) => v != null)) {
      body.push(el("div", { class: "sparkrow" }, sparkline(c.cpuHistory, c.memoryHistory),
        el("div", { class: "small muted legend" }, el("span", { class: "k cpu" }, "İşlemci"), el("span", { class: "k mem" }, "Bellek"), " · son 10 dk")));
    }
    body.push(el("div", { class: "small muted" },
      [`↓ ${rate(c.rxRate)}  ↑ ${rate(c.txRate)}`,
       h.uptimeSeconds != null ? "Açık " + uptime(h.uptimeSeconds) : null].filter(Boolean).join(" · ")));
  }
  const details = c.details || [];
  if (details.length || c.address) {
    body.push(el("div", { class: "small muted details" },
      c.address ? el("button", { class: "addr", title: "Kopyala", onclick: (e) => copyText(c.address, e.currentTarget, c.address) }, c.address) : null,
      ...details.map((d) => el("span", {}, d))));
  }
  return el("li", { class: "item mon" }, head, ...body,
    updateControls(Object.assign({ id: c.id, name: c.name, online: c.online }, device), progressFor(c.id, c.updateView)));
}

// "2 cihaz güncelleniyor" above İzleme.
function renderUpdating() {
  const ids = new Set(Object.keys((state && state.updates) || {}).filter(updateRunning));
  for (const c of (fleet && fleet.cards) || []) if (c.updateView && progressFor(c.id, c.updateView).running) ids.add(c.id);
  $("monUpdating").hidden = ids.size === 0;
  $("monUpdating").textContent = ids.size ? `${ids.size} cihaz güncelleniyor` : "";
}

// Filter chips (remembered in the settings) and the search box.
let monFilter = null;
const MON_FILTERS = ["all", "problem", "online", "offline"];

function currentMonFilter() {
  const saved = state && state.settings && state.settings.monitorFilter;
  return monFilter || (MON_FILTERS.includes(saved) ? saved : "all");
}

function cardShown(c, filter, query) {
  const stateName = c.state || (c.online ? "online" : "offline");
  const chip = filter === "problem" ? !!c.problem
    : filter === "online" ? stateName !== "offline"
    : filter === "offline" ? stateName === "offline"
    : true;
  return chip && (!query || (c.searchText || (c.name || "").toLowerCase()).includes(query));
}

function renderMonChips() {
  const filter = currentMonFilter();
  for (const b of document.querySelectorAll("#monChips .chip")) {
    const on = b.dataset.filter === filter;
    b.classList.toggle("active", on);
    b.setAttribute("aria-checked", on ? "true" : "false");
  }
}

document.querySelectorAll("#monChips .chip").forEach((b) => b.addEventListener("click", () => {
  monFilter = b.dataset.filter;
  if (state && state.settings) state.settings.monitorFilter = monFilter;
  invoke("set_monitor_filter", { filter: monFilter }).catch(() => {});
  renderMonitor();
}));
$("monSearch").addEventListener("input", () => renderMonitor());

function renderMonitor() {
  if (!state || state.phase !== "signedIn") return;
  const all = updatableDevices();
  $("monUpdateAll").hidden = !canUpdate() || all.length < 2;
  renderUpdating();
  renderMonChips();
  const view = fleet;
  const cards = view ? view.cards : [];
  const filter = currentMonFilter();
  const query = $("monSearch").value.trim().toLowerCase();
  const shown = cards.filter((c) => cardShown(c, filter, query));
  $("monList").replaceChildren(...shown.map(monitorCard));
  $("monEmpty").hidden = !view || view.loading || cards.length > 0;
  $("monNoMatch").hidden = !view || view.loading || cards.length === 0 || shown.length > 0;
  $("monStatus").classList.toggle("warntext", !!(view && view.error));
  $("monStatus").textContent = !view || view.loading
    ? "Cihazlar okunuyor…"
    : view.error
      ? view.error
      : view.observedAt ? "Son ölçüm: " + new Date(view.observedAt).toLocaleTimeString("tr-TR") : "";
}

function setMonitorOpen(open) {
  invoke("set_monitor_open", { open }).then((view) => { fleet = view; renderMonitor(); }).catch(() => {});
}

// ---- İzleme views: Cihazlar / Canlı Akış ----
let monView = "devices";

// Each view polls only while it is the one on screen.
function syncMonitorViews() {
  const onMonitor = tab === "monitor";
  setMonitorOpen(onMonitor && monView === "devices");
  invoke("set_live_open", { open: onMonitor && monView === "live" }).catch(() => {});
}

function selectMonView(name) {
  monView = name;
  for (const b of document.querySelectorAll(".seg button")) b.classList.toggle("active", b.dataset.mon === name);
  $("monDevices").hidden = name !== "devices";
  $("monLive").hidden = name !== "live";
  if (name === "live") { renderLiveDevices(); renderLive(); }
  syncMonitorViews();
}
document.querySelectorAll(".seg button").forEach((b) => b.addEventListener("click", () => selectMonView(b.dataset.mon)));

// ---- Canlı Akış ----
const LIVE_MAX = 1000;
const live = { lines: [], paused: false, error: null, waiting: 0 };

function liveVisible() {
  const device = $("liveDevice").value;
  const errorsOnly = $("liveErrors").checked;
  return live.lines.filter((l) => (!device || l.deviceId === device) && (!errorsOnly || l.error));
}

function liveLineNode(l) {
  return el("div", { class: "ln" },
    el("span", { class: "t" }, l.time), "  ",
    el("span", { class: "d" }, l.device), "  ",
    el("span", { class: "m " + l.tone }, l.mark),
    // Start lines: only ▶ in colour; finished lines and update steps in their colour.
    el("span", { class: l.tone === "start" ? "" : l.tone }, " " + [l.tool, l.rest].filter(Boolean).join("  ")));
}

// The newest line is at the top; the view stays there unless the person
// scrolled down.
function termAtTop() {
  return $("liveTerm").scrollTop < 24;
}

function renderLiveStatus() {
  const status = $("liveStatus");
  status.classList.toggle("warntext", !!live.error);
  status.classList.toggle("muted", !live.error);
  status.textContent = live.error
    ? live.error
    : live.paused
      ? `Duraklatıldı${live.waiting ? ` · ${live.waiting} yeni satır bekliyor` : ""}`
      : `${live.lines.length} satır · canlı`;
}

function renderLive() {
  if ($("monLive").hidden) return;
  renderLiveStatus();
  if (live.paused) return;
  const term = $("liveTerm");
  const stick = termAtTop();
  const before = term.scrollHeight;
  const lines = liveVisible();
  term.replaceChildren(...(lines.length
    ? lines.slice().reverse().map(liveLineNode)
    : [el("div", { class: "empty-line" }, live.lines.length
        ? "Bu filtreye uyan satır yok."
        : "Henüz satır yok. Yapay zekâ bir cihazda işlem yaptığında burada anında görünür.")]));
  live.waiting = 0;
  if (stick) { term.scrollTop = 0; $("liveNew").hidden = true; }
  else {
    // Lines added above: keep what the person is reading in place.
    term.scrollTop += term.scrollHeight - before;
    if (lines.length && term.scrollHeight !== before) $("liveNew").hidden = false;
  }
}

function renderLiveDevices() {
  const select = $("liveDevice");
  const value = select.value;
  const devices = (state && state.devices) || [];
  select.replaceChildren(el("option", { value: "" }, "Tümü"),
    ...devices.map((d) => el("option", { value: d.id }, d.name)));
  select.value = devices.some((d) => d.id === value) ? value : "";
}

function onLive(batch) {
  if (batch.reset) { live.lines = []; live.waiting = 0; $("liveTerm").replaceChildren(); }
  live.error = batch.error || null;
  const lines = batch.lines || [];
  if (lines.length) {
    live.lines.push(...lines);
    if (live.lines.length > LIVE_MAX) live.lines.splice(0, live.lines.length - LIVE_MAX);
    if (live.paused) live.waiting += lines.length;
  }
  renderLive();
}

$("livePause").addEventListener("click", () => {
  live.paused = !live.paused;
  $("livePause").textContent = live.paused ? "Devam" : "Duraklat";
  renderLive();
});
$("liveClear").addEventListener("click", () => { live.lines = []; live.waiting = 0; $("liveTerm").replaceChildren(); $("liveNew").hidden = true; live.paused = false; $("livePause").textContent = "Duraklat"; renderLive(); });
$("liveDevice").addEventListener("change", () => { $("liveTerm").scrollTop = 0; renderLive(); });
$("liveErrors").addEventListener("change", () => { $("liveTerm").scrollTop = 0; renderLive(); });
$("liveCopy").addEventListener("click", (e) => copyText(liveVisible().map((l) => l.text).join("\n"), e.currentTarget));
$("liveNew").addEventListener("click", () => { $("liveTerm").scrollTop = 0; $("liveNew").hidden = true; });
$("liveTerm").addEventListener("scroll", () => { if (termAtTop()) $("liveNew").hidden = true; });

function renderAgent() {
  const a = state.agent;
  $("agentCard").hidden = !a;
  if (!a) return;
  $("agentState").textContent = state.agentBusy ? "İşleniyor…" : a.label;
  $("agentSwitch").checked = a.state === "running";
  $("agentSwitch").disabled = state.agentBusy || a.state === "notInstalled";
  $("agentUpdate").textContent = a.state === "notInstalled" ? "Ajanı kur" : "Ajanı güncelle";
  $("agentUpdate").disabled = state.agentBusy;
  $("agentVersion").textContent = state.agentVersion ? "Kurulu sürüm: " + state.agentVersion : "";
  $("agentHelp").textContent = a.state === "notInstalled"
    ? "Bu bilgisayarda WECOMMANDER ajanı kurulu değil. Kurmak için «Ajanı kur» düğmesine bas."
    : a.state === "running"
      ? "Ajan bir sistem hizmeti; durursa sistem onu yeniden başlatır. Kapatıp açmak yönetici şifresi ister."
      : "Ajan kapalıyken yapay zekâ bu bilgisayara erişemez. Açmak yönetici şifresi ister.";
}

// ---- folders the AI may use (the agent inside the app, Linux) ----
let folders = null;
let foldersLoaded = false;
let folderAction = null;

const folderWarnings = {
  whole_disk: "Bu, diskin tamamı: yapay zekâ bu diskteki her dosyaya ulaşabilir, parolaların ve anahtarların durduğu klasörler dahil.",
  system: "Bu, işletim sisteminin klasörü: içindeki bir değişiklik bilgisayarı bozabilir.",
  home: "Bu, kullanıcı klasörünün tamamı: tarayıcı verileri, SSH anahtarları ve uygulama ayarları da içinde.",
};

function folderWarningText(warnings) {
  return (warnings || []).map((w) => folderWarnings[w] || w).join(" ");
}

async function folderCall(command, args) {
  try {
    const result = await invoke(command, args);
    showError("");
    return { ok: true, result };
  } catch (error) {
    showError(typeof error === "string" ? error : (error && error.message) || String(error));
    return { ok: false };
  }
}

async function loadFolders() {
  foldersLoaded = true;
  const answer = await folderCall("allowed_folders");
  if (answer.ok) { folders = answer.result; renderFolders(); }
}

function renderFolders() {
  const card = $("foldersCard");
  card.hidden = !state || !state.folders;
  if (card.hidden) { foldersLoaded = false; return; }
  if (!foldersLoaded) { loadFolders(); }
  const list = folders || [];
  $("folderList").replaceChildren(...list.map((f) => el("li", { class: "folder" },
    el("div", {},
      el("code", {}, f.path),
      !f.exists ? el("div", { class: "small warntext" }, "Bu klasör artık yok; kaldırmazsan ajan başlayamaz.") : null,
      f.warnings && f.warnings.length ? el("div", { class: "small warntext" }, folderWarningText(f.warnings)) : null),
    el("button", {
      class: "ghost",
      disabled: list.length <= 1,
      title: list.length <= 1 ? "En az bir klasör kalmalı." : "",
      onclick: () => askFolder("remove", f),
    }, "Kaldır"))));
  $("folderAdd").disabled = folders === null;
  $("folderAll").hidden = folders === null || list.some((f) => f.path === "/");
}

function askFolder(kind, folder) {
  folderAction = { kind, folder };
  $("folderConfirmText").textContent = kind === "all"
    ? "Tüm bilgisayara (/) izin verilsin mi? Yapay zekâ bu disklerdeki tüm dosyaları okuyup değiştirebilir. WECOMMANDER'ın kendi ayarları ve anahtarları yine kapalı kalır; silme ve komut çalıştırma gibi işlemler yine onayına düşer."
    : kind === "remove"
    ? `${folder.path} kaldırılsın mı? Yapay zekâ bu klasöre artık erişemez. Klasörün kendisi ve içindekiler silinmez.`
    : `${folder.path} için izin verilsin mi? ${folderWarningText(folder.warnings)} Silme ve komut çalıştırma gibi işlemler yine onayına düşer.`;
  $("folderConfirmYes").textContent = kind === "remove" ? "Kaldır" : kind === "all" ? "Tüm bilgisayara izin ver" : "Yine de ekle";
  $("folderConfirm").hidden = false;
}

async function saveFolders(paths) {
  $("folderNote").hidden = true;
  const answer = await folderCall("set_allowed_folders", { folders: paths });
  if (!answer.ok) return;
  folders = answer.result;
  renderFolders();
  $("folderNote").textContent = "Klasörler kaydedildi. Yapay zekâ artık yalnız bu klasörleri kullanabilir.";
  $("folderNote").hidden = false;
}

$("folderAdd").addEventListener("click", async () => {
  $("folderConfirm").hidden = true;
  const answer = await folderCall("pick_folder");
  const picked = answer.ok && answer.result;
  if (!picked) return;
  if ((folders || []).some((f) => f.path === picked.path)) { showError("Bu klasör zaten listede."); return; }
  if (picked.warnings && picked.warnings.length) { askFolder("add", picked); return; }
  await saveFolders([...(folders || []).map((f) => f.path), picked.path]);
});
$("folderAll").addEventListener("click", () => askFolder("all", { path: "/" }));
$("folderConfirmNo").addEventListener("click", () => { folderAction = null; $("folderConfirm").hidden = true; });
$("folderConfirmYes").addEventListener("click", async () => {
  const action = folderAction;
  folderAction = null;
  $("folderConfirm").hidden = true;
  if (!action) return;
  const current = (folders || []).map((f) => f.path);
  await saveFolders(action.kind === "remove"
    ? current.filter((p) => p !== action.folder.path)
    : [...current, action.folder.path]);
});

// ---- local AI operation log ("Kayıtlar") ----
function localTime(iso) {
  return new Date(iso).toLocaleString("tr-TR", { dateStyle: "short", timeStyle: "medium" });
}

function renderOplog() {
  const s = state.settings;
  const log = state.oplog || {};
  $("oplogSwitch").checked = s.oplogEnabled;
  $("oplogFolder").textContent = s.oplogFolder || `Seçilmedi · öneri: ${state.oplogSuggested}`;
  $("oplogOpen").disabled = !s.oplogFolder;
  if (document.activeElement !== $("oplogRetention")) $("oplogRetention").value = String(s.oplogRetentionDays);
  const status = $("oplogStatus");
  status.hidden = !s.oplogEnabled;
  status.classList.toggle("warntext", !!log.error);
  status.classList.toggle("muted", !log.error);
  status.textContent = log.error
    ? log.error
    : log.lastWrite
      ? `Son yazma: ${localTime(log.lastWrite)} · ${log.lastCount} yeni işlem`
      : log.lastCheck
        ? `Son kontrol: ${localTime(log.lastCheck)} · yeni işlem yok`
        : "Kayıtlar okunuyor…";
}

function renderMonitorSettings() {
  const s = state.settings;
  const log = state.monitorLog || {};
  $("setMonitorAlerts").checked = s.monitorAlerts;
  $("monHistorySwitch").checked = s.monitorHistory;
  const status = $("monHistoryStatus");
  status.hidden = !s.monitorHistory;
  status.classList.toggle("warntext", !!log.error);
  status.classList.toggle("muted", !log.error);
  status.textContent = log.error
    ? log.error
    : log.lastWrite
      ? `Son yazma: ${localTime(log.lastWrite)} · ${log.lastCount} cihaz`
      : log.lastCheck
        ? `Son kontrol: ${localTime(log.lastCheck)} · çevrimiçi cihaz yok`
        : "İlk kayıt bir dakika içinde yazılır.";
}

function setMonitor(changes) {
  const s = state.settings;
  return call("set_monitor", Object.assign({
    alerts: s.monitorAlerts,
    history: s.monitorHistory,
    folder: s.oplogFolder,
  }, changes));
}

$("setMonitorAlerts").addEventListener("change", () => setMonitor({ alerts: $("setMonitorAlerts").checked }));
$("monHistorySwitch").addEventListener("change", async () => {
  const on = $("monHistorySwitch").checked;
  if (!on) { await setMonitor({ history: false }); renderMonitorSettings(); return; }
  let folder = state.settings.oplogFolder;
  // Same folder as the AI log; none yet opens the picker first.
  if (!folder) folder = await pickLogFolder();
  if (!folder) { $("monHistorySwitch").checked = false; return; }
  await setMonitor({ history: true, folder });
  renderMonitorSettings();
});

function setOplog(changes) {
  const s = state.settings;
  return call("set_oplog", Object.assign({
    enabled: s.oplogEnabled,
    folder: s.oplogFolder,
    retentionDays: s.oplogRetentionDays,
  }, changes));
}

async function pickLogFolder() {
  try {
    return await invoke("oplog_pick_folder");
  } catch (error) {
    showError(typeof error === "string" ? error : String(error));
    return null;
  }
}

$("oplogSwitch").addEventListener("change", async () => {
  const on = $("oplogSwitch").checked;
  if (!on) { await setOplog({ enabled: false }); renderOplog(); return; }
  let folder = state.settings.oplogFolder;
  // Turning it on with no folder opens the picker first.
  if (!folder) folder = await pickLogFolder();
  if (!folder) { $("oplogSwitch").checked = false; return; }
  await setOplog({ enabled: true, folder });
  renderOplog();
});
$("oplogPick").addEventListener("click", async () => {
  const folder = await pickLogFolder();
  if (folder) await setOplog({ folder });
});
$("oplogOpen").addEventListener("click", () => invoke("open_oplog_folder").catch((e) => showError(String(e))));
$("oplogRetention").addEventListener("change", async () => {
  await setOplog({ retentionDays: Number($("oplogRetention").value) });
  renderOplog();
});

let lastPhase = null;

function render(next) {
  state = next;
  // A new sign-in starts with İzleme closed on the app side: say again.
  if (state.phase !== lastPhase) {
    lastPhase = state.phase;
    if (state.phase === "signedIn" && tab === "monitor") syncMonitorViews();
  }
  $("signedOut").hidden = state.phase !== "signedOut";
  $("linking").hidden = state.phase !== "linking";
  $("signedIn").hidden = state.phase !== "signedIn";
  if (state.error) showError(state.error);
  if (state.phase === "signedOut" && document.activeElement !== $("server")) $("server").value = state.server;
  const me = state.me;
  $("who").textContent = state.phase === "signedIn" && me
    ? `${me.email || ""}${me.organizationName ? " · " + me.organizationName : ""}`
    : "";
  $("signOutTop").hidden = state.phase !== "signedIn";
  $("sshTabButton").hidden = !state.hybrid;
  if (window.hybridTabName) $("sshTabButton").textContent = window.hybridTabName;
  if (state.phase !== "signedIn") $("signOutConfirm").hidden = true;
  if (state.phase === "signedIn") {
    renderPending();
    renderAutonomy();
    renderDevices();
    renderAgent();
    renderFolders();
    $("setNotify").checked = state.settings.notifications;
    $("setOpen").checked = state.settings.openOnRequest;
    $("setAutostart").checked = state.autostart;
    renderOplog();
    renderMonitorSettings();
    renderMonitor();
    if (!$("monLive").hidden) renderLiveDevices();
    $("about").textContent = `Sürüm ${state.version}${me ? " · bu merkez: " + me.name : ""} · ${state.server}`;
  } else {
    $("banner").hidden = true;
  }
  $("status").textContent = state.phase === "signedIn"
    ? (state.syncedSecondsAgo == null ? "Eşitleniyor…" : `Son eşitleme: ${state.syncedSecondsAgo} sn önce`)
    : "";
}

function selectTab(name) {
  tab = name;
  for (const button of document.querySelectorAll(".tabs button")) button.classList.toggle("active", button.dataset.tab === name);
  for (const panel of document.querySelectorAll(".tab")) panel.hidden = panel.id !== "tab-" + name;
  if (name === "ssh" && window.hybridShow) window.hybridShow();
  syncMonitorViews();
}

document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => selectTab(b.dataset.tab)));
$("connect").addEventListener("click", () => call("connect", { server: $("server").value, name: $("centerName").value }));
$("openLink").addEventListener("click", () => invoke("open_link").catch((e) => showError(String(e))));
$("cancelLink").addEventListener("click", () => call("cancel_connect"));
document.querySelectorAll("input[name=scope]").forEach((r) => r.addEventListener("change", () => {
  $("scopeDevices").hidden = selectedDevices() === null;
  updateStartButton();
}));
$("scopeDevices").addEventListener("change", updateStartButton);
$("password").addEventListener("input", updateStartButton);
$("durations").addEventListener("click", (event) => {
  const chip = event.target.closest(".chip");
  if (!chip) return;
  document.querySelectorAll("#durations .chip").forEach((c) => c.classList.toggle("active", c === chip));
  minutes = chip.dataset.minutes === "morning" ? "morning" : chip.dataset.minutes === "" ? null : Number(chip.dataset.minutes);
});
$("startAutonomy").addEventListener("click", async () => {
  const value = minutes === "morning" ? minutesToMorning() : minutes;
  const ok = await call("autonomy_start", { minutes: value, deviceIds: selectedDevices(), password: $("password").value });
  if (ok) $("password").value = "";
  updateStartButton();
});
$("stopAll").addEventListener("click", () => call("autonomy_stop", { deviceIds: null }));
$("setNotify").addEventListener("change", () => call("set_settings", { notifications: $("setNotify").checked, openOnRequest: $("setOpen").checked }));
$("setOpen").addEventListener("change", () => call("set_settings", { notifications: $("setNotify").checked, openOnRequest: $("setOpen").checked }));
$("setAutostart").addEventListener("change", () => call("set_autostart", { enabled: $("setAutostart").checked }));
$("openDashboard").addEventListener("click", () => invoke("open_dashboard", { page: null }));
// Inline confirmation: a native dialog would take the focus and close the panel.
$("disconnect").addEventListener("click", () => { $("disconnectConfirm").hidden = false; });
$("disconnectNo").addEventListener("click", () => { $("disconnectConfirm").hidden = true; });
$("disconnectYes").addEventListener("click", async () => { $("disconnectConfirm").hidden = true; await call("disconnect"); });
$("signOutTop").addEventListener("click", () => { $("signOutConfirm").hidden = false; });
$("signOutNo").addEventListener("click", () => { $("signOutConfirm").hidden = true; });
$("signOutYes").addEventListener("click", async () => { $("signOutConfirm").hidden = true; await call("disconnect"); });
$("agentSwitch").addEventListener("change", () => {
  if ($("agentSwitch").checked) { call("set_agent", { enabled: true }); return; }
  $("agentSwitch").checked = true;
  $("agentConfirm").hidden = false;
});
$("agentUpdate").addEventListener("click", () => call("update_agent"));
$("agentOffNo").addEventListener("click", () => { $("agentConfirm").hidden = true; });
$("agentOffYes").addEventListener("click", async () => { $("agentConfirm").hidden = true; await call("set_agent", { enabled: false }); });
$("closePanel").addEventListener("click", () => invoke("hide_panel"));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") invoke("hide_panel");
});

// Countdown text updates without a round trip.
setInterval(() => {
  for (const node of document.querySelectorAll("[data-expires]")) node.textContent = remaining(node.dataset.expires);
}, 1000);

(async () => {
  $("centerName").value = await invoke("default_name");
  render(await invoke("get_state"));
  await listen("state", (event) => render(event.payload));
  await listen("fleet", (event) => { fleet = event.payload; renderMonitor(); });
  await listen("live", (event) => onLive(event.payload));
})();
