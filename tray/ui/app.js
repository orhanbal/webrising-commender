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

// On, but no one signed in: the WECOMMANDER helper reports the computer
// before sign-in (docs/DEVICE_PRESENCE.md). Shown amber; nothing can run.
const BOOTED_TEXT = "Açık, oturum açılmadı";
const BOOTED_BANNER = "Bu bilgisayar açık ama oturum açılmadı. Dosya, komut ve hizmet işlemleri oturum açılınca kullanılabilir.";
function isBootedDevice(d) {
  return !d.online && d.state === "booted";
}
function bootedBanner() {
  return el("div", { class: "small warntext" }, BOOTED_BANNER);
}

function renderDevices() {
  const list = $("deviceList");
  $("devicesEmpty").hidden = state.devices.length > 0;
  list.replaceChildren(...state.devices.map((d) => el("li", { class: "item device" },
    el("span", isBootedDevice(d) ? { class: "dot warn", title: BOOTED_TEXT }
      : { class: d.online ? "dot on" : "dot", title: d.online ? "Çevrimiçi" : "Çevrimdışı" }),
    el("div", { class: "grow" },
      el("strong", {}, d.name),
      el("div", { class: "small muted" },
        [platformName(d.platform), d.online ? "çevrimiçi" : isBootedDevice(d) ? "açık, oturum açılmadı" : "çevrimdışı",
         d.agentVersion ? "sürüm " + d.agentVersion : null,
         d.trustLevel === "full" ? `otonom (${until(d.trustFullUntil)})` : d.trustLevel === "strict" ? "sıkı" : "standart"]
          .filter(Boolean).join(" · ")),
      isBootedDevice(d) ? bootedBanner() : null,
      actionRow([...(d.online ? deviceButtons(d) : []), permsButton({ kind: "device", id: d.id, name: d.name })]),
      journalNode(d),
      d.supersededBy ? supersededNode(d) : updateControls(d, progressFor(d.id))))));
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
  // Offline for more than 10 minutes: one muted line, no bar and no button (fleet.rs shown_update_view).
  if (view && (view.running || view.stage === "offline")) return el("div", { class: "update" }, progress);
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
    // A Microsoft Store copy: the Store reports no update.
    action = el("button", { class: "ghost current", disabled: true }, d.appStore ? "Store'da güncel" : "Güncel");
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

function meter(label, value, extra, note, noteTone) {
  return el("div", { class: "meter" },
    el("div", { class: "meter-head" }, el("span", {}, label),
      el("span", {},
        // "CPU 72 °C" next to the usage (orange from 90 °C).
        note ? el("span", { class: noteTone === "bad" ? "dangertext" : noteTone === "warn" ? "warn" : "muted" }, note + "  ") : null,
        el("strong", { class: level(value) }, pct(value)))),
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
  const dot = c.booted ? ["dot warn", BOOTED_TEXT]
    : { online: ["dot on", "Çevrimiçi"], unresponsive: ["dot warn", "Yanıt vermiyor"], offline: ["dot", "Çevrimdışı"] }[stateName] || ["dot", ""];
  const head = el("div", { class: "meta" },
    el("span", { class: dot[0], title: dot[1] }),
    el("strong", {}, c.name + (mine ? " (bu bilgisayar)" : "")),
    c.ssh ? el("span", { class: "rbadge", title: "SSH ile bağlanılan sunucu" }, "SSH") : null,
    el("span", { class: "badge" }, [platformName(c.platform), c.ssh ? null : c.agentVersion].filter(Boolean).join(" · ")),
    c.statusText ? el("span", { class: stateName === "unresponsive" || c.booted ? "time warntext" : "time", title: c.error || null }, c.statusText) : null);
  const body = [];
  if (c.booted) body.push(bootedBanner());
  if (c.viaText) body.push(el("div", { class: "small muted" }, c.viaText));
  // "Yeniden başlatılıyor…", "Geri geldi (açılış 12:03)", "15 dk içinde dönmedi" (red), "Kapatıldı".
  if (c.powerText) body.push(el("div", { class: "small power " + (c.powerTone || "warn") }, c.powerText));
  if (stateName === "online" && h) {
    const disk = [h.diskMount, h.diskAvailableBytes != null ? bytes(h.diskAvailableBytes) + " boş" : null].filter(Boolean).join(" · ");
    body.push(el("div", { class: "meters" },
      meter("İşlemci", h.cpuPercent, null, c.cpuTemp, c.cpuTempTone),
      meter("Bellek", h.memoryPercent, h.memoryTotalBytes ? bytes(h.memoryTotalBytes) : null),
      meter("Disk", h.diskPercent, disk)));
    // One line per graphics card (at most two, "+N GPU"); the temperature orange from 85 °C, red from 95 °C.
    const gpus = c.gpuLines || [];
    if (gpus.length) {
      body.push(el("div", { class: "small muted gpus" },
        ...gpus.map((g) => el("div", { class: "ellipsis", title: g.text },
          g.text,
          g.temp ? el("span", g.tone === "bad" ? { class: "dangertext" } : g.tone === "warn" ? { class: "warn" } : {}, " · " + g.temp) : null)),
        c.gpuMore ? el("div", {}, c.gpuMore) : null));
    }
    if ((c.cpuHistory || []).some((v) => v != null)) {
      body.push(el("div", { class: "sparkrow" }, sparkline(c.cpuHistory, c.memoryHistory),
        el("div", { class: "small muted legend" }, el("span", { class: "k cpu" }, "İşlemci"), el("span", { class: "k mem" }, "Bellek"), " · son 10 dk")));
    }
    // SSH servers have no network counters: no speed at all, never "–".
    const facts = [c.ssh ? null : `↓ ${rate(c.rxRate)}  ↑ ${rate(c.txRate)}`,
      h.uptimeSeconds != null ? "Açık " + uptime(h.uptimeSeconds) : null].filter(Boolean);
    if (facts.length) body.push(el("div", { class: "small muted" }, facts.join(" · ")));
  }
  const details = c.details || [];
  if (details.length || c.address) {
    body.push(el("div", { class: "small muted details" },
      c.address ? el("button", { class: "addr", title: "Kopyala", onclick: (e) => copyText(c.address, e.currentTarget, c.address) }, c.address) : null,
      ...details.map((d) => el("span", {}, d))));
  }
  // SSH servers have no agent: no Süreçler, no Güncelle; Konteynerler,
  // Servisler, Terminal, Dosyalar and the permissions are the SSH target's (the card id is its target_id).
  if (c.ssh) {
    const actions = actionRow([
      ...(stateName === "online" ? sshButtons({ id: c.id, name: c.name }) : []),
      ...sshWorkspaceButtons({ id: c.id, name: c.name }, canUpdate() && c.sshTerminal === true),
      historyButton({ kind: "ssh", id: c.id, name: c.name }),
      opsButton({ kind: "ssh", id: c.id, name: c.name }),
      permsButton({ kind: "ssh", id: c.id, name: c.name }),
      ...powerButtons(c, "ssh")]);
    if (actions) body.push(actions);
    return el("li", { class: "item mon" }, head, ...body);
  }
  const actions = actionRow([
    ...(stateName === "online" ? deviceButtons({ id: c.id, name: c.name, canEndProcesses: c.canEndProcesses === true }) : []),
    historyButton({ kind: "device", id: c.id, name: c.name }),
    opsButton({ kind: "device", id: c.id, name: c.name }),
    remButton({ id: c.id, name: c.name }),
    permsButton({ kind: "device", id: c.id, name: c.name }),
    ...powerButtons(c, "device")]);
  if (actions) body.push(actions);
  const journalWarning = journalNode({ id: c.id, name: c.name, operationJournal: c.operationJournal || device.operationJournal });
  if (journalWarning) body.push(journalWarning);
  const merged = Object.assign({ id: c.id, name: c.name, online: c.online }, device);
  if (c.supersededBy) merged.supersededBy = c.supersededBy;
  return el("li", { class: "item mon" }, head, ...body,
    merged.supersededBy ? supersededNode(merged) : updateControls(merged, progressFor(c.id, c.updateView)));
}

// ---- An old record of a machine that enrolled again (docs/DEVICE_IDENTITY.md) ----
// The gateway marks it (supersededBy: the newer record); nothing is removed
// automatically. Admins and owners remove it here after a confirmation (the
// gateway's normal revoke; an app may not revoke a connected device).
const oldRecord = { confirm: null, busy: new Set(), result: {} };

function supersededNode(d) {
  const node = el("div", { class: "update superseded", "data-superseded": d.id });
  const redraw = () => document.querySelectorAll(".superseded").forEach((n) => {
    if (n.dataset.superseded === d.id) n.replaceWith(supersededNode(d));
  });
  const result = oldRecord.result[d.id];
  const busyNow = oldRecord.busy.has(d.id);
  node.append(el("div", { class: "small warntext" }, "Bu cihaz yeniden kaydedilmiş — eski kayıt"));
  if (result) node.append(el("div", { class: "small " + (result.ok ? "oktext" : "dangertext") }, result.text));
  if (!canUpdate() || (result && result.ok)) return node;
  if (oldRecord.confirm === d.id) {
    node.append(el("p", { class: "small" }, `${d.name} eski kaydı kaldırılsın mı? Bilgisayar yeni kaydıyla bağlı; bu eski kayıt bir günden uzun süredir çevrimdışı. Kaldırınca eski kaydın erişimi iptal edilir (geçmişi denetim kaydında kalır). Bilgisayarın kendisi etkilenmez.`),
      el("div", { class: "row" },
        el("button", { class: "danger mini", disabled: busyNow, onclick: async () => {
          oldRecord.busy.add(d.id); delete oldRecord.result[d.id]; redraw();
          try {
            oldRecord.result[d.id] = { ok: true, text: await invoke("device_revoke", { id: d.id, name: d.name }) };
          } catch (error) {
            oldRecord.result[d.id] = { ok: false, text: errorText(error) };
          }
          oldRecord.busy.delete(d.id); oldRecord.confirm = null;
          redraw();
        } }, busyNow ? "Kaldırılıyor…" : "Eski kaydı kaldır"),
        el("button", { class: "mini", disabled: busyNow, onclick: () => { oldRecord.confirm = null; redraw(); } }, "Vazgeç")));
  } else {
    node.append(el("div", { class: "row" }, el("button", { class: "mini", disabled: busyNow,
      onclick: () => { oldRecord.confirm = d.id; redraw(); } }, busyNow ? "Kaldırılıyor…" : "Eski kaydı kaldır")));
  }
  return node;
}

// ---- Yeniden başlat / Kapat (power.rs) ----
// Admins only, for a card the app says can (canPower, online, nothing under
// way; never an SSH server shared read-only). The person types the exact
// name in a dialog (the button stays off until it matches); the click is the approval.
function powerMatches(typed, name) {
  const expected = String(name || "").trim();
  return expected.length > 0 && String(typed || "").trim() === expected;
}

function powerDelay(text) {
  const t = String(text == null ? "" : text).trim();
  if (t === "") return 5;
  if (!/^[0-9]{1,3}$/.test(t)) return null;
  const n = Number(t);
  return n <= 300 ? n : null;
}

function powerButtons(c, kind) {
  if (!canUpdate() || !c.powerMenu) return [];
  return [
    el("button", { class: "mini", title: "Makineyi yeniden başlat", onclick: () => openPowerDialog(c, kind, "restart") }, "Yeniden başlat…"),
    el("button", { class: "mini", title: "Makineyi kapat", onclick: () => openPowerDialog(c, kind, "shutdown") }, "Kapat…"),
  ];
}

function openPowerDialog(c, kind, action) {
  const shutdown = action === "shutdown";
  const name = c.name;
  const typed = el("input", { type: "text", placeholder: name, autocomplete: "off", spellcheck: "false" });
  const delay = el("input", { type: "text", value: "5", inputmode: "numeric", maxlength: "3", class: "short" });
  const error = el("p", { class: "small power bad", hidden: true });
  const go = el("button", { class: "danger", disabled: true }, shutdown ? "Makineyi kapat" : "Yeniden başlat");
  const cancel = el("button", { class: "ghost" }, "Vazgeç");
  const dialog = el("dialog", { class: "power-dialog" },
    el("h3", {}, shutdown ? `${name} kapatılsın mı?` : `${name} yeniden başlatılsın mı?`),
    el("p", { class: "small" }, "Bağlantı kesilecek; açık oturumlar ve kaydedilmemiş işler kaybolabilir."
      + (shutdown ? " Kapatılan makineyi buradan yeniden açamazsın." : "")),
    el("label", { class: "small" }, el("strong", {}, `Onaylamak için adını aynen yaz: ${name}`), typed),
    el("label", { class: "small" }, "Bekleme (saniye, 0-300)", delay),
    error,
    el("div", { class: "row" }, go, cancel));
  const check = () => { go.disabled = !powerMatches(typed.value, name) || powerDelay(delay.value) == null; };
  typed.addEventListener("input", check);
  delay.addEventListener("input", check);
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => dialog.remove());
  go.addEventListener("click", async () => {
    const seconds = powerDelay(delay.value);
    if (seconds == null || !powerMatches(typed.value, name)) return;
    go.disabled = true;
    error.hidden = true;
    try {
      const done = await invoke("machine_power", { id: c.id, kind, action, name, confirmName: typed.value, delaySeconds: seconds });
      dialog.close();
      showNotice(done);
      setMonitorOpen(true);
    } catch (e) {
      error.textContent = typeof e === "string" ? e : String(e);
      error.hidden = false;
      check();
    }
  });
  document.body.append(dialog);
  dialog.showModal();
  typed.focus();
}

function showNotice(text) {
  $("monStatus").classList.remove("warntext");
  $("monStatus").textContent = text;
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

// ---- Süreçler: one device's processes (procs.rs sorts, filters and words them) ----
const procs = { device: null, sort: "cpu", timer: null, view: null, loading: false, killing: false, confirm: null, notice: null };

function errorText(error) {
  return typeof error === "string" ? error : (error && error.message) || String(error);
}

function noticeNode(notice) {
  if (!notice) return null;
  return el("div", { class: "card small " + (notice.ok ? "oktext" : "warntext"), role: "status" }, notice.text);
}

function procsOpen() { return !!procs.device; }

const OLD_AGENT_HINT = "Bu cihazın ajanı eski; süreç sonlandırmak için ajanı güncelleyin.";

// Opened from an online device (İzleme card or Cihazlar list): the screen
// takes the whole panel until "←" or Esc. From İzleme the card says whether
// the agent can end a process safely (refuses a reused PID); when it cannot,
// every "Sonlandır" is off. From Cihazlar nothing is known: the buttons stay
// and the server's answer says if the agent is too old.
function openProcs(device) {
  procs.device = { id: device.id, name: device.name, oldAgent: device.canEndProcesses === false };
  procs.view = null; procs.confirm = null; procs.notice = null; procs.killing = false;
  $("procSearch").value = "";
  $("procSort").value = procs.sort;
  enterScreen("procScreen");
  renderProcs();
  loadProcs(false);
  restartProcTimer(5);
}

function closeProcs() {
  if (!procsOpen()) return;
  procs.device = null; procs.view = null; procs.confirm = null; procs.notice = null;
  clearInterval(procs.timer); procs.timer = null;
  invoke("processes_close").catch(() => {});
  leaveScreen("procScreen");
}

// A device screen (Süreçler, Konteynerler, Servisler, Ağ ve güvenlik, Geçmiş, Terminal, Dosyalar, Yapay zekâ yetkileri) takes the whole panel; only
// one is open at a time.
const SCREENS = ["procScreen", "ctrScreen", "svcScreen", "netScreen", "histScreen", "termScreen", "fileScreen", "permScreen", "opsScreen", "remScreen"];

function enterScreen(id) {
  if (id !== "procScreen") closeProcs();
  if (id !== "ctrScreen") closeCtrs();
  if (id !== "svcScreen") closeSvcs();
  if (id !== "netScreen") closeNet();
  if (id !== "histScreen") closeHistory();
  if (id !== "termScreen") closeTerm();
  if (id !== "fileScreen") closeFiles();
  if (id !== "permScreen") closePerms();
  if (id !== "opsScreen") closeOps();
  if (id !== "remScreen") closeRem();
  document.querySelector(".tabs").hidden = true;
  for (const panel of document.querySelectorAll(".tab")) panel.hidden = true;
  for (const screen of SCREENS) $(screen).hidden = screen !== id;
  // İzleme and Canlı Akış stop reading while they are not on screen.
  invoke("set_monitor_open", { open: false }).catch(() => {});
  invoke("set_live_open", { open: false }).catch(() => {});
}

function leaveScreen(id) {
  $(id).hidden = true;
  if (SCREENS.some((s) => !$(s).hidden)) return;
  document.querySelector(".tabs").hidden = false;
  selectTab(tab);
}

function restartProcTimer(seconds) {
  clearInterval(procs.timer);
  // Reads only while the screen is open and the panel on screen (the app
  // also skips a read while its window is hidden).
  procs.timer = setInterval(() => { if (procsOpen() && !document.hidden) loadProcs(true); }, Math.max(2, seconds) * 1000);
}

function procArgs() {
  return { id: procs.device.id, sort: $("procSort").value, query: $("procSearch").value };
}

async function loadProcs(auto) {
  if (!procsOpen() || procs.loading) return;
  procs.loading = true;
  const id = procs.device.id;
  try {
    const view = await invoke("processes_load", Object.assign(procArgs(), { auto }));
    if (procsOpen() && procs.device.id === id) {
      if (!procs.view || procs.view.refreshSecs !== view.refreshSecs) restartProcTimer(view.refreshSecs || 5);
      procs.view = view;
    }
  } catch (error) {
    if (procsOpen() && procs.device.id === id) procs.view = { error: errorText(error), rows: [], title: procs.device.name + " · Süreçler" };
  } finally {
    procs.loading = false;
  }
  renderProcs();
}

async function reviewProcs() {
  if (!procsOpen()) return;
  try { procs.view = await invoke("processes_view", procArgs()); } catch (_) { /* keep the last view */ }
  renderProcs();
}

function renderProcs() {
  if (!procsOpen()) return;
  const v = procs.view;
  $("procTitle").textContent = (v && v.title) || procs.device.name + " · Süreçler";
  const loading = !v || v.loading;
  $("procStatus").textContent = loading
    ? "Süreçler okunuyor…"
    : v.error ? "" : [v.countText, v.observedText].filter(Boolean).join(" · ");
  $("procOldAgent").hidden = !procs.device.oldAgent;
  $("procError").hidden = !(v && v.error);
  $("procError").textContent = (v && v.error) || "";
  const notice = noticeNode(procs.notice);
  $("procNotice").hidden = !notice;
  $("procNotice").replaceChildren(...(notice ? [notice] : []));
  const c = procs.confirm;
  $("procConfirm").hidden = !c;
  if (c) $("procConfirmText").textContent = `${c.name} (PID ${c.pid}) ve alt süreçleri sonlandırılsın mı?`;
  $("procConfirmYes").disabled = procs.killing;
  $("procConfirmYes").textContent = procs.killing ? "Sonlandırılıyor…" : "Sonlandır";
  const rows = (v && !v.error && v.rows) || [];
  $("procTable").hidden = rows.length === 0;
  $("procEmpty").hidden = loading || !!v.error || rows.length > 0;
  $("procEmpty").textContent = v && v.noMatch ? "Bu aramayla eşleşen süreç yok." : "Süreç yok.";
  const admin = canUpdate();
  $("procRows").replaceChildren(...rows.map((r) => el("tr", {},
    el("td", { class: "pname" },
      el("div", { class: "ellipsis", title: r.exe || r.name }, r.name),
      el("div", { class: "small muted ellipsis", title: r.startedAt ? "Başlangıç: " + r.startedAt : null },
        [r.user || "—", r.startedText].join(" · "))),
    el("td", { class: "num" }, r.pid == null ? "—" : String(r.pid)),
    el("td", { class: "num" }, r.cpuText),
    el("td", { class: "num" }, r.memoryText),
    el("td", { class: "num" }, el("button", {
      class: "ghost mini",
      disabled: procs.killing || !r.canKill || !admin || procs.device.oldAgent,
      title: procs.device.oldAgent ? OLD_AGENT_HINT
        : !admin ? "Süreç sonlandırmak için yönetici ya da sahip rolü gerekiyor." : !r.canKill ? "Bu süreç sonlandırılamaz." : null,
      onclick: () => { procs.confirm = r; procs.notice = null; renderProcs(); },
    }, "Sonlandır")))));
}

async function killProc() {
  const r = procs.confirm;
  if (!r || procs.killing || !procsOpen() || procs.device.oldAgent) return;
  procs.killing = true;
  renderProcs();
  try {
    const text = await invoke("process_kill", { id: procs.device.id, pid: r.pid, startTime: r.startTime, name: r.name });
    procs.notice = { ok: true, text };
  } catch (error) {
    procs.notice = { ok: false, text: errorText(error) };
  } finally {
    procs.killing = false;
    procs.confirm = null;
  }
  renderProcs();
  await loadProcs(false);
}

$("procBack").addEventListener("click", closeProcs);
$("procRefresh").addEventListener("click", () => loadProcs(false));
$("procSearch").addEventListener("input", reviewProcs);
$("procSort").addEventListener("change", () => { procs.sort = $("procSort").value; reviewProcs(); });
$("procConfirmNo").addEventListener("click", () => { procs.confirm = null; renderProcs(); });
$("procConfirmYes").addEventListener("click", killProc);

// ---- Konteynerler: one device's Docker containers (containers.rs groups, sorts and words them) ----
const ctrs = {
  device: null, timer: null, view: null, loading: false, busy: false, confirm: null, notice: null, noticeTimer: null,
  log: null, logView: null, logLoading: false,
};

function ctrsOpen() { return !!ctrs.device; }

// Opened from an online agent device (İzleme card or Cihazlar list), like
// Süreçler, or from a shared SSH server ({ kind: "ssh", id: target_id, name }:
// its İzleme card or the SSH tab): the screen takes the whole panel until "←" or Esc.
function openCtrs(device) {
  ctrs.device = { kind: device.kind === "ssh" ? "ssh" : "device", id: device.id, name: device.name || "" };
  ctrs.view = null; ctrs.confirm = null; ctrs.notice = null; ctrs.busy = false;
  ctrs.log = null; ctrs.logView = null;
  enterScreen("ctrScreen");
  renderCtrs();
  loadCtrs(false);
  restartCtrTimer(10);
}

function closeCtrs() {
  if (!ctrsOpen()) return;
  ctrs.device = null; ctrs.view = null; ctrs.confirm = null; ctrs.notice = null; ctrs.log = null; ctrs.logView = null;
  clearInterval(ctrs.timer); ctrs.timer = null;
  clearTimeout(ctrs.noticeTimer);
  invoke("containers_close").catch(() => {});
  leaveScreen("ctrScreen");
}

// Esc and "←": from the logs back to the list, then out.
function ctrsBack() {
  if (ctrs.log) { ctrs.log = null; ctrs.logView = null; renderCtrs(); return; }
  closeCtrs();
}

function restartCtrTimer(seconds) {
  clearInterval(ctrs.timer);
  // The list only; the logs are read on "Yenile".
  ctrs.timer = setInterval(() => { if (ctrsOpen() && !ctrs.log && !document.hidden) loadCtrs(true); }, Math.max(2, seconds) * 1000);
}

async function loadCtrs(auto) {
  if (!ctrsOpen() || ctrs.loading) return;
  ctrs.loading = true;
  const id = ctrs.device.id;
  try {
    const view = await invoke("containers_load", { id, auto, kind: ctrs.device.kind, name: ctrs.device.name });
    if (ctrsOpen() && ctrs.device.id === id) {
      if (!ctrs.view || ctrs.view.refreshSecs !== view.refreshSecs) restartCtrTimer(view.refreshSecs || 10);
      ctrs.view = view;
    }
  } catch (error) {
    if (ctrsOpen() && ctrs.device.id === id) ctrs.view = { error: errorText(error), groups: [], notices: [], title: "Konteynerler — " + ctrs.device.name };
  } finally {
    ctrs.loading = false;
  }
  renderCtrs();
}

const CTR_ACTION_LABELS = { start: "Başlat", stop: "Durdur", restart: "Yeniden başlat" };

function pill(text, kind) {
  return text ? el("span", { class: "pill " + (kind || "muted") }, text) : null;
}

function ctrRow(r, admin) {
  const buttons = [el("button", { class: "ghost mini", title: "Son log satırları", onclick: () => openCtrLog(r) }, "Loglar")];
  // Admins only (the server refuses the others with 403 anyway).
  if (admin) {
    for (const action of r.actions || []) {
      buttons.push(el("button", {
        class: "ghost mini", disabled: ctrs.busy,
        onclick: () => askCtrAction(r, action),
      }, CTR_ACTION_LABELS[action] || action));
    }
  }
  return el("div", { class: "ctrrow" },
    el("div", { class: "grow" },
      el("div", { class: "ellipsis", title: r.name },
        el("strong", {}, r.name), pill(r.stateText, r.stateClass), pill(r.healthText, r.healthClass)),
      el("div", { class: "small muted ellipsis", title: r.image }, r.image || "—"),
      r.detail ? el("div", { class: "small muted ellipsis", title: r.detail }, r.detail) : null),
    el("div", { class: "row tight" }, ...buttons));
}

function renderCtrs() {
  if (!ctrsOpen()) return;
  const inLog = !!ctrs.log;
  $("ctrList").hidden = inLog;
  $("ctrLogs").hidden = !inLog;
  if (inLog) { renderCtrLog(); return; }
  const v = ctrs.view;
  $("ctrTitle").textContent = (v && v.title) || "Konteynerler — " + ctrs.device.name;
  const loading = !v || v.loading;
  $("ctrStatus").textContent = loading
    ? "Konteynerler okunuyor…"
    : v.error ? "" : [v.summaryText, v.observedText].filter(Boolean).join(" · ");
  $("ctrWarn").hidden = !(v && !v.error && v.warnText);
  $("ctrWarn").textContent = (v && v.warnText) || "";
  $("ctrReadonly").hidden = !(v && !v.error && v.readonlyText);
  $("ctrReadonly").textContent = (v && v.readonlyText) || "";
  $("ctrNotices").replaceChildren(...((v && !v.error && v.notices) || []).map((n) => el("p", { class: "small warntext" }, n)));
  const notice = noticeNode(ctrs.notice);
  $("ctrNotice").hidden = !notice;
  $("ctrNotice").replaceChildren(...(notice ? [notice] : []));
  const c = ctrs.confirm;
  $("ctrConfirm").hidden = !c;
  if (c) {
    $("ctrConfirmTitle").firstElementChild.textContent = c.title;
    $("ctrConfirmText").textContent = c.text;
    $("ctrConfirmYes").className = c.danger ? "danger" : "primary";
    $("ctrConfirmYes").textContent = ctrs.busy ? c.busy : c.button;
  }
  $("ctrConfirmYes").disabled = ctrs.busy;
  $("ctrError").hidden = !(v && v.error);
  $("ctrError").textContent = (v && v.error) || "";
  const groups = (v && !v.error && v.groups) || [];
  $("ctrEmpty").hidden = loading || !!v.error || groups.length > 0;
  $("ctrEmpty").textContent = (v && v.emptyText) || "Bu cihazda konteyner yok.";
  // A read-only SSH share: containers.rs already left the actions out.
  const admin = canUpdate() && !(v && v.readonlyText);
  $("ctrGroups").replaceChildren(...groups.flatMap((g) => [
    el("div", { class: "ctrgroup ellipsis", title: g.compose ? "Compose projesi" : null }, g.title),
    ...g.rows.map((r) => ctrRow(r, admin))]));
}

async function askCtrAction(r, action) {
  if (ctrs.busy) return;
  ctrs.confirm = null;
  try {
    const texts = await invoke("container_confirm", { action, name: r.name });
    ctrs.confirm = Object.assign({ row: r, action }, texts);
    showCtrNotice(null);
  } catch (error) {
    showCtrNotice({ ok: false, text: errorText(error) });
  }
  renderCtrs();
}

function showCtrNotice(notice) {
  ctrs.notice = notice;
  clearTimeout(ctrs.noticeTimer);
  // A success shows briefly; a failure stays until the next action.
  if (notice && notice.ok) ctrs.noticeTimer = setTimeout(() => { if (ctrs.notice === notice) { ctrs.notice = null; renderCtrs(); } }, 6000);
}

async function runCtrAction() {
  const c = ctrs.confirm;
  if (!c || ctrs.busy || !ctrsOpen()) return;
  ctrs.busy = true;
  renderCtrs();
  try {
    const text = await invoke("container_action", {
      id: ctrs.device.id, daemon: c.row.daemon, container: c.row.id, action: c.action, name: c.row.name, kind: ctrs.device.kind,
    });
    showCtrNotice({ ok: true, text });
  } catch (error) {
    showCtrNotice({ ok: false, text: errorText(error) });
  } finally {
    ctrs.busy = false;
    ctrs.confirm = null;
  }
  renderCtrs();
  await loadCtrs(false);
}

// ---- Konteynerler: one container's logs ----
function openCtrLog(r) {
  ctrs.log = { daemon: r.daemon, container: r.id, name: r.name };
  ctrs.logView = null; ctrs.confirm = null;
  $("ctrLogSearch").value = "";
  $("ctrLogTail").value = "300";
  renderCtrs();
  loadCtrLog(true);
}

async function loadCtrLog(fresh) {
  const log = ctrs.log;
  if (!ctrsOpen() || !log || (fresh && ctrs.logLoading)) return;
  if (fresh) ctrs.logLoading = true;
  renderCtrLog();
  try {
    const view = await invoke("container_logs", {
      id: ctrs.device.id, daemon: log.daemon, container: log.container, name: log.name,
      tail: Number($("ctrLogTail").value) || 300, query: $("ctrLogSearch").value, fresh, kind: ctrs.device.kind,
    });
    if (ctrs.log === log) ctrs.logView = view;
  } catch (error) {
    if (ctrs.log === log) ctrs.logView = { title: "Loglar — " + log.name, error: errorText(error), text: "" };
  } finally {
    if (fresh) ctrs.logLoading = false;
  }
  renderCtrLog(fresh);
}

function renderCtrLog(scroll) {
  if (!ctrsOpen() || !ctrs.log) return;
  const v = ctrs.logView;
  $("ctrTitle").textContent = (v && v.title) || "Loglar — " + ctrs.log.name;
  $("ctrLogStatus").textContent = ctrs.logLoading ? "Loglar okunuyor…"
    : !v || v.error ? "" : v.empty ? "Bu konteynerin logu boş." : v.noMatch ? "Bu aramayla eşleşen satır yok." : v.countText;
  $("ctrLogTrunc").hidden = !(v && v.truncatedText);
  $("ctrLogTrunc").textContent = (v && v.truncatedText) || "";
  $("ctrLogError").hidden = !(v && v.error);
  $("ctrLogError").textContent = (v && v.error) || "";
  const pre = $("ctrLogText");
  pre.textContent = (v && !v.error && v.text) || "";
  pre.hidden = !pre.textContent;
  if (scroll) pre.scrollTop = pre.scrollHeight;
}

$("ctrBack").addEventListener("click", ctrsBack);
$("ctrRefresh").addEventListener("click", () => (ctrs.log ? loadCtrLog(true) : loadCtrs(false)));
$("ctrConfirmNo").addEventListener("click", () => { ctrs.confirm = null; renderCtrs(); });
$("ctrConfirmYes").addEventListener("click", runCtrAction);
$("ctrLogTail").addEventListener("change", () => loadCtrLog(true));
$("ctrLogSearch").addEventListener("input", () => loadCtrLog(false));
$("ctrLogCopy").addEventListener("click", (e) => copyText($("ctrLogText").textContent, e.currentTarget));

// ---- Servisler: one device's services, systemd or Windows (services.rs filters, sorts and words them) ----
const svcs = {
  device: null, timer: null, view: null, loading: false, busy: false, confirm: null, notice: null, noticeTimer: null,
  filter: "all", log: null, logView: null, logLoading: false,
};

function svcsOpen() { return !!svcs.device; }

// Opened from an online agent device (İzleme card or Cihazlar list) or a
// shared SSH server ({ kind: "ssh", … }), like Konteynerler: the screen takes
// the whole panel until "←" or Esc.
function openSvcs(device) {
  svcs.device = { kind: device.kind === "ssh" ? "ssh" : "device", id: device.id, name: device.name || "" };
  svcs.view = null; svcs.confirm = null; svcs.notice = null; svcs.busy = false;
  svcs.log = null; svcs.logView = null; svcs.filter = "all";
  $("svcSearch").value = "";
  enterScreen("svcScreen");
  renderSvcs();
  loadSvcs(false);
  restartSvcTimer(10);
}

function closeSvcs() {
  if (!svcsOpen()) return;
  svcs.device = null; svcs.view = null; svcs.confirm = null; svcs.notice = null; svcs.log = null; svcs.logView = null;
  clearInterval(svcs.timer); svcs.timer = null;
  clearTimeout(svcs.noticeTimer);
  invoke("services_close").catch(() => {});
  leaveScreen("svcScreen");
}

// Esc and "←": the logs first, then the screen.
function svcsBack() {
  if (svcs.log) { svcs.log = null; svcs.logView = null; renderSvcs(); return; }
  closeSvcs();
}

function restartSvcTimer(seconds) {
  clearInterval(svcs.timer);
  // Reads only while the list is on screen (the app also skips a read while its window is hidden).
  svcs.timer = setInterval(() => { if (svcsOpen() && !svcs.log && !document.hidden) loadSvcs(true); }, Math.max(2, seconds) * 1000);
}

function svcArgs() {
  return { id: svcs.device.id, filter: svcs.filter, query: $("svcSearch").value, kind: svcs.device.kind, name: svcs.device.name };
}

async function loadSvcs(auto) {
  if (!svcsOpen() || svcs.loading) return;
  svcs.loading = true;
  const id = svcs.device.id;
  try {
    const view = await invoke("services_load", Object.assign(svcArgs(), { auto }));
    if (svcsOpen() && svcs.device.id === id) {
      if (!svcs.view || svcs.view.refreshSecs !== view.refreshSecs) restartSvcTimer(view.refreshSecs || 10);
      svcs.view = view;
    }
  } catch (error) {
    if (svcsOpen() && svcs.device.id === id) svcs.view = { error: errorText(error), rows: [], title: "Servisler — " + svcs.device.name };
  } finally {
    svcs.loading = false;
  }
  renderSvcs();
}

// Another filter or search: the last answer again, no new read.
async function reviewSvcs() {
  if (!svcsOpen()) return;
  try { svcs.view = await invoke("services_view", svcArgs()); } catch (_) { /* keep the last view */ }
  renderSvcs();
}

const SVC_ACTION_LABELS = {
  start: "Başlat", stop: "Durdur", restart: "Yeniden başlat", enable: "Açılışta başlat", disable: "Açılışta başlatma",
};

function svcRow(r, admin) {
  // Loglar for a device and a shared SSH server alike (services.rs picks the route).
  const buttons = [el("button", { class: "ghost mini", title: "Servisin günlük kayıtları", onclick: () => openSvcLog(r) }, "Loglar")];
  // Admins only (the server refuses the others with 403 anyway); services.rs
  // already left out protected services and agents without root/sudo (or a
  // Windows administrator), and words the buttons for the device's system.
  if (admin) {
    (r.actions || []).forEach((action, i) => {
      buttons.push(el("button", {
        class: "ghost mini", disabled: svcs.busy,
        onclick: () => askSvcAction(r, action),
      }, (r.actionLabels && r.actionLabels[i]) || SVC_ACTION_LABELS[action] || action));
    });
  }
  return el("div", { class: "ctrrow" },
    el("div", { class: "grow" },
      el("div", { class: "ellipsis", title: r.unit },
        el("strong", {}, r.name), pill(r.stateText, r.stateClass), pill(r.fileText, "muted"),
        r.protected ? pill("Korunan", "warn") : null),
      r.description ? el("div", { class: "small muted ellipsis", title: r.description }, r.description) : null,
      r.detail ? el("div", { class: "small muted ellipsis", title: r.detail }, r.detail) : null),
    el("div", { class: "row tight" }, ...buttons));
}

function renderSvcs() {
  if (!svcsOpen()) return;
  const inLog = !!svcs.log;
  $("svcList").hidden = inLog;
  $("svcLogs").hidden = !inLog;
  if (inLog) { renderSvcLog(); return; }
  const v = svcs.view;
  $("svcTitle").textContent = (v && v.title) || "Servisler — " + svcs.device.name;
  const loading = !v || v.loading;
  $("svcStatus").textContent = loading ? "Servisler okunuyor…" : (!v.error && v.summaryText) || "";
  $("svcFailed").hidden = !(v && !v.error && v.failedText);
  $("svcFailed").textContent = (v && v.failedText) || "";
  $("svcObserved").hidden = !(v && !v.error && v.observedText);
  $("svcObserved").textContent = (v && v.observedText) || "";
  $("svcTrunc").hidden = !(v && !v.error && v.truncatedText);
  $("svcTrunc").textContent = (v && v.truncatedText) || "";
  // A read-only SSH share: services.rs already left the actions out.
  const admin = canUpdate() && !(v && v.readonlyText);
  $("svcPrivilege").hidden = !(admin && v && !v.error && v.privilegeNote);
  $("svcPrivilege").textContent = (v && v.privilegeNote) || "";
  $("svcReadonly").hidden = !(v && !v.error && v.readonlyText);
  $("svcReadonly").textContent = (v && v.readonlyText) || "";
  for (const b of $("svcFilter").querySelectorAll("button")) b.classList.toggle("active", b.dataset.filter === svcs.filter);
  const notice = noticeNode(svcs.notice);
  $("svcNotice").hidden = !notice;
  $("svcNotice").replaceChildren(...(notice ? [notice] : []));
  const c = svcs.confirm;
  $("svcConfirm").hidden = !c;
  if (c) {
    $("svcConfirmTitle").firstElementChild.textContent = c.title;
    $("svcConfirmText").textContent = c.text;
    $("svcConfirmYes").className = c.danger ? "danger" : "primary";
    $("svcConfirmYes").textContent = svcs.busy ? c.busy : c.button;
  }
  $("svcConfirmYes").disabled = svcs.busy;
  $("svcError").hidden = !(v && v.error);
  $("svcError").textContent = (v && v.error) || "";
  const rows = (v && !v.error && v.rows) || [];
  $("svcEmpty").hidden = loading || !!v.error || rows.length > 0;
  $("svcEmpty").textContent = (v && v.emptyText) || "Bu cihazda servis yok.";
  $("svcRows").replaceChildren(...rows.map((r) => svcRow(r, admin)));
}

async function askSvcAction(r, action) {
  if (svcs.busy) return;
  svcs.confirm = null;
  try {
    const texts = await invoke("service_confirm", { action, unit: r.unit, id: svcs.device.id, kind: svcs.device.kind });
    svcs.confirm = Object.assign({ row: r, action }, texts);
    showSvcNotice(null);
  } catch (error) {
    showSvcNotice({ ok: false, text: errorText(error) });
  }
  renderSvcs();
}

function showSvcNotice(notice) {
  svcs.notice = notice;
  clearTimeout(svcs.noticeTimer);
  // A success fades after a while; an error stays until the next action.
  if (notice && notice.ok) svcs.noticeTimer = setTimeout(() => { if (svcs.notice === notice) { svcs.notice = null; renderSvcs(); } }, 6000);
}

async function runSvcAction() {
  const c = svcs.confirm;
  if (!c || svcs.busy || !svcsOpen()) return;
  svcs.busy = true;
  renderSvcs();
  try {
    const text = await invoke("service_action", { id: svcs.device.id, unit: c.row.unit, action: c.action, kind: svcs.device.kind });
    showSvcNotice({ ok: true, text });
  } catch (error) {
    showSvcNotice({ ok: false, text: errorText(error) });
  } finally {
    svcs.busy = false;
    svcs.confirm = null;
  }
  renderSvcs();
  await loadSvcs(false);
}

// ---- Ağ ve güvenlik: read-only ports, firewall and security summary (netsec.rs words them) ----
// Opened from an online agent device or a shared SSH server ({ kind: "ssh", id: target_id, name }):
// the screen takes the whole panel until "←" or Esc. Read on open and on "Yenile" only.
const net = { device: null, view: null, loading: false, gen: 0 };

function netOpen() { return !!net.device; }

function openNet(device) {
  net.device = { kind: device.kind === "ssh" ? "ssh" : "device", id: device.id, name: device.name || "" };
  net.view = null;
  $("netExposedOnly").checked = false;
  enterScreen("netScreen");
  renderNet();
  loadNet();
}

function closeNet() {
  if (!netOpen()) return;
  net.device = null; net.view = null; net.gen += 1;
  leaveScreen("netScreen");
}

async function loadNet() {
  if (!netOpen() || net.loading) return;
  net.loading = true;
  const gen = net.gen;
  const d = net.device;
  renderNet();
  try {
    const view = await invoke("netsec_load", { id: d.id, kind: d.kind, name: d.name });
    if (netOpen() && net.gen === gen && net.device.id === d.id) net.view = view;
  } catch (error) {
    if (netOpen() && net.gen === gen && net.device.id === d.id) {
      const text = errorText(error);
      net.view = { title: "Ağ ve güvenlik — " + d.name, securityError: text, firewallError: text, checks: [], ports: [] };
    }
  } finally {
    net.loading = false;
  }
  renderNet();
}

function renderNet() {
  if (!netOpen()) return;
  const v = net.view;
  $("netTitle").textContent = (v && v.title) || "Ağ ve güvenlik — " + net.device.name;
  $("netRefresh").disabled = net.loading;
  $("netStatus").textContent = !v ? "Ağ ve güvenlik okunuyor…"
    : [v.observedText, v.readonlyNote].filter(Boolean).join(" · ");
  // Güvenlik özeti
  const warn = v && v.checksWarn;
  $("netChecksWarn").hidden = !warn;
  $("netChecksWarn").textContent = warn ? "· " + warn : "";
  $("netSecError").hidden = !(v && v.securityError);
  $("netSecError").textContent = (v && v.securityError) || "";
  const checks = (v && !v.securityError && v.checks) || [];
  $("netChecks").replaceChildren(...(v && !v.securityError && checks.length === 0
    ? [el("p", { class: "small muted" }, "Güvenlik özeti boş.")]
    : checks.map((c) => el("div", { class: "ctrrow" },
      el("div", { class: "grow" },
        el("div", {}, el("strong", {}, c.title), pill(c.statusText, c.statusClass)),
        c.detail ? el("div", { class: "small muted", title: c.detail }, c.detail) : null)))));
  // Güvenlik duvarı
  $("netFwError").hidden = !(v && v.firewallError);
  $("netFwError").textContent = (v && v.firewallError) || "";
  const fw = v && v.firewall;
  $("netFirewall").replaceChildren(...(fw ? [el("div", { class: "ctrrow" },
    el("div", { class: "grow" },
      el("div", {}, pill(fw.stateText, fw.stateClass), fw.detail ? el("span", { class: "small muted" }, " " + fw.detail) : null),
      fw.summary ? el("div", { class: "small" }, fw.summary) : null,
      ...(fw.profiles || []).map((p) => el("div", { class: "small" }, el("strong", {}, p.name), " · " + p.text)),
      fw.note ? el("div", { class: "small muted" }, fw.note) : null))] : []));
  // Dinleyen portlar
  const portsShown = !!(v && !v.portsError && v.portsText);
  $("netPortsCount").textContent = portsShown ? "· " + v.portsText : "";
  $("netPortsError").hidden = !(v && v.portsError);
  $("netPortsError").textContent = (v && v.portsError) || "";
  $("netPortsBody").hidden = !portsShown;
  $("netPortsNote").hidden = !(portsShown && v.portsNote);
  $("netPortsNote").textContent = (v && v.portsNote) || "";
  const exposedOnly = $("netExposedOnly").checked;
  const rows = portsShown ? (v.ports || []).filter((p) => !exposedOnly || p.exposed) : [];
  $("netPortsEmpty").hidden = !portsShown || rows.length > 0;
  $("netPortsEmpty").textContent = exposedOnly ? "Dışa açık port yok." : "Dinleyen port yok.";
  $("netPorts").replaceChildren(...rows.map((p) => el("div", { class: "ctrrow" },
    el("div", { class: "grow" },
      el("div", { class: "ellipsis", title: p.endpoint },
        el("span", { class: "small muted" }, p.proto.toUpperCase() + " "), el("strong", {}, p.endpoint),
        p.exposed ? pill("dışa açık", "warn") : null),
      el("div", { class: "small muted ellipsis", title: p.process }, p.process)))));
}

$("netBack").addEventListener("click", closeNet);
$("netRefresh").addEventListener("click", () => loadNet());
$("netExposedOnly").addEventListener("change", renderNet);

// ---- Geçmiş: the server's metric history (history.rs shapes the charts; plain SVG here) ----
// Opened from an İzleme card (in any state: the server keeps the history while the
// machine is off) or from an alert's Ayrıntılar, as { kind: "device"|"ssh", id, name }.
// Read on open, on a range chip and on "Yenile"; nothing here changes the machine.
const hist = { device: null, range: "24h", view: null, error: null, loading: false, gen: 0 };
const HIST_W = 1000, HIST_H = 100, HIST_PX = 90;

function histOpen() { return !!hist.device; }

function openHistory(device) {
  hist.device = { kind: device.kind === "ssh" ? "ssh" : "device", id: device.id, name: device.name || "" };
  hist.view = null; hist.error = null; hist.range = "24h";
  enterScreen("histScreen");
  renderHistory();
  loadHistory();
}

function closeHistory() {
  if (!histOpen()) return;
  hist.device = null; hist.view = null; hist.error = null; hist.loading = false; hist.gen += 1;
  leaveScreen("histScreen");
}

async function loadHistory() {
  if (!histOpen()) return;
  hist.gen += 1;
  const gen = hist.gen;
  const d = hist.device;
  hist.loading = true;
  renderHistory();
  try {
    const view = await invoke("metric_history", { id: d.id, kind: d.kind, name: d.name, range: hist.range });
    if (hist.gen === gen) { hist.view = view; hist.error = null; }
  } catch (error) {
    if (hist.gen === gen) { hist.view = null; hist.error = errorText(error); }
  }
  if (hist.gen !== gen) return;
  hist.loading = false;
  renderHistory();
}

function renderHistory() {
  if (!histOpen()) return;
  const v = hist.view;
  $("histTitle").textContent = (v && v.title) || "Geçmiş — " + hist.device.name;
  $("histRefresh").disabled = hist.loading;
  for (const b of document.querySelectorAll("#histRanges .chip")) {
    const on = b.dataset.range === hist.range;
    b.classList.toggle("active", on);
    b.setAttribute("aria-checked", on ? "true" : "false");
  }
  $("histError").hidden = !hist.error;
  $("histError").textContent = hist.error || "";
  $("histStatus").textContent = hist.loading ? "Okunuyor…" : (v && v.empty ? "Bu aralıkta ölçüm yok." : "");
  const nodes = v && !v.empty ? v.charts.map((c) => historyChart(v, c)) : [];
  if (v && !v.empty && v.offline.length) {
    nodes.push(el("div", { class: "small muted hlegend" }, el("i"), "Gölgeli: cihaz çevrimdışıydı"));
  }
  $("histCharts").replaceChildren(...nodes);
}

// One series: the average line (CPU and memory with their maximum as a faint line),
// offline bands, the value axis on the right, local times below; the pointer (or a
// finger) shows the value under it. Lines arrive already split at gaps.
function historyChart(v, c) {
  const span = Math.max(1, v.to - v.from);
  const x = (t) => Math.max(0, Math.min(1, (t - v.from) / span)) * HIST_W;
  const height = (c.hi - c.lo) || 1;
  const y = (value) => HIST_H * (1 - (Math.max(c.lo, Math.min(c.hi, value)) - c.lo) / height);
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", `0 0 ${HIST_W} ${HIST_H}`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", c.title);
  const add = (name, attrs) => {
    const node = document.createElementNS(SVG, name);
    for (const [k, value] of Object.entries(attrs)) node.setAttribute(k, String(value));
    svg.append(node);
    return node;
  };
  for (const [a, b] of v.offline) {
    const x0 = x(a), x1 = x(b);
    if (x1 > x0) add("rect", { class: "off", x: x0.toFixed(1), y: 0, width: Math.max(x1 - x0, 1).toFixed(1), height: HIST_H });
  }
  add("path", { class: "grid", d: c.axis.map((a) => `M0 ${y(a.value).toFixed(1)} L${HIST_W} ${y(a.value).toFixed(1)}`).join(" ") });
  const lineOf = (pieces) => pieces.filter((p) => p.length > 1)
    .map((p) => p.map(([t, value], i) => `${i ? "L" : "M"}${x(t).toFixed(1)} ${y(value).toFixed(1)}`).join(" ")).join(" ");
  // A lone point between gaps: a short round mark.
  const dotsOf = (pieces) => pieces.filter((p) => p.length === 1)
    .map(([[t, value]]) => `M${(x(t) - 2).toFixed(1)} ${y(value).toFixed(1)} L${(x(t) + 2).toFixed(1)} ${y(value).toFixed(1)}`).join(" ");
  if (c.maxLines.length) add("path", { class: "max", d: lineOf(c.maxLines) || "M0 0" });
  add("path", { class: "avg", d: lineOf(c.lines) || "M0 0" });
  const dots = dotsOf(c.lines);
  if (dots) add("path", { class: "dot", d: dots });
  const cursor = add("path", { class: "cursor", d: "M0 0" });
  const mark = add("path", { class: "dot", d: "M0 0" });
  cursor.style.display = "none";
  mark.style.display = "none";
  const value = el("span", { class: "hval" });
  const show = (clientX) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const t = v.from + Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) * span;
    const tolerance = Math.max(v.toleranceMs, (span / rect.width) * 6);
    let best = null;
    for (const p of c.hover) if (!best || Math.abs(p.at - t) < Math.abs(best.at - t)) best = p;
    if (!best || Math.abs(best.at - t) > tolerance) { hide(); return; }
    const px = x(best.at).toFixed(1);
    cursor.setAttribute("d", `M${px} 0 L${px} ${HIST_H}`);
    cursor.style.display = "";
    if (best.value != null) {
      const py = y(best.value).toFixed(1);
      mark.setAttribute("d", `M${(x(best.at) - 2).toFixed(1)} ${py} L${(x(best.at) + 2).toFixed(1)} ${py}`);
      mark.style.display = "";
    } else {
      mark.style.display = "none";
    }
    value.textContent = best.text;
  };
  const hide = () => { cursor.style.display = "none"; mark.style.display = "none"; value.textContent = ""; };
  svg.addEventListener("pointermove", (e) => show(e.clientX));
  svg.addEventListener("pointerdown", (e) => show(e.clientX));
  svg.addEventListener("pointerleave", hide);
  const yaxis = el("div", { class: "hyaxis", "aria-hidden": "true" },
    ...c.axis.map((a) => el("span", { style: `top:${Math.max(0, Math.min(HIST_PX - 12, (y(a.value) / HIST_H) * HIST_PX - 6)).toFixed(0)}px` }, a.text)));
  const n = v.ticks.length;
  const xaxis = el("div", { class: "hxaxis", "aria-hidden": "true" },
    ...v.ticks.map((tick, i) => el("span", {
      style: `left:${((x(tick.at) / HIST_W) * 100).toFixed(2)}%;transform:translateX(${i === 0 ? "0" : i === n - 1 ? "-100%" : "-50%"})`,
    }, tick.text)));
  return el("div", { class: "hchart" },
    el("div", { class: "hhead" }, el("strong", { class: "small" }, c.title), value),
    el("div", { class: "hplot" }, svg, yaxis),
    xaxis);
}

$("histBack").addEventListener("click", closeHistory);
$("histRefresh").addEventListener("click", () => loadHistory());
document.querySelectorAll("#histRanges .chip").forEach((b) => b.addEventListener("click", () => {
  if (!histOpen() || hist.range === b.dataset.range) return;
  hist.range = b.dataset.range;
  hist.view = null;
  loadHistory();
}));

// ---- İşlemler (operations.rs): approved operations and their delivery ----
// Opened from Onaylar (every device) or from a device / SSH server's card (that one only, as
// { kind, id, name }). Read on open, on a chip, on "Yenile" and every 10 s while on screen.
// UNKNOWN / INTERRUPTED carry a warning; nothing here runs an operation again.
const ops = { device: null, filter: "all", view: null, error: null, loading: false, gen: 0, timer: null,
  detailId: null, detail: null, detailError: null, badge: 0 };
const OPS_TONES = { success: "ok", failure: "danger", warning: "warn", neutral: "muted", progress: "progress" };

function opsOpen() { return !$("opsScreen").hidden; }

function openOps(device) {
  ops.device = device && device.id ? { kind: device.kind === "ssh" ? "ssh" : "device", id: device.id, name: device.name || "" } : null;
  ops.view = null; ops.error = null; ops.filter = "all"; ops.detailId = null; ops.detail = null; ops.detailError = null;
  enterScreen("opsScreen");
  renderOps();
  loadOps();
  clearInterval(ops.timer);
  ops.timer = setInterval(() => {
    if (!opsOpen() || document.hidden) return;
    if (ops.detailId) loadOpDetail(); else loadOps();
  }, 10000);
}

function closeOps() {
  clearInterval(ops.timer);
  ops.timer = null;
  if (!opsOpen()) return;
  ops.device = null; ops.view = null; ops.error = null; ops.loading = false; ops.gen += 1;
  ops.detailId = null; ops.detail = null; ops.detailError = null;
  leaveScreen("opsScreen");
}

// Esc and ← leave the detail first, then the screen.
function opsBack() {
  if (ops.detailId) { ops.detailId = null; ops.detail = null; ops.detailError = null; renderOps(); loadOps(); return; }
  closeOps();
}

async function loadOps() {
  if (!opsOpen()) return;
  ops.gen += 1;
  const gen = ops.gen;
  ops.loading = true;
  renderOps();
  try {
    const view = await invoke("operations_list", { deviceId: ops.device ? ops.device.id : null, filter: ops.filter });
    if (ops.gen === gen) {
      ops.view = view; ops.error = null;
      if (!ops.device) setOpsBadge(view.attentionBadge);
    }
  } catch (error) {
    if (ops.gen === gen) ops.error = errorText(error);
  }
  if (ops.gen !== gen) return;
  ops.loading = false;
  renderOps();
}

async function loadOpDetail() {
  const id = ops.detailId;
  if (!id) return;
  ops.loading = true;
  renderOps();
  try {
    const detail = await invoke("operation_detail", { id });
    if (ops.detailId === id) { ops.detail = detail; ops.detailError = null; }
  } catch (error) {
    if (ops.detailId === id) ops.detailError = errorText(error);
  }
  ops.loading = false;
  renderOps();
}

function showOpDetail(id) {
  ops.detailId = id; ops.detail = null; ops.detailError = null;
  renderOps();
  loadOpDetail();
}

function opsStatePill(r) {
  return el("span", { class: "pill " + (OPS_TONES[r.tone] || "muted") }, r.stateText);
}

function renderOps() {
  if (!opsOpen()) return;
  const v = ops.view;
  $("opsTitle").textContent = ops.device ? "İşlemler — " + ops.device.name : "İşlemler";
  $("opsRefresh").disabled = ops.loading;
  const counts = (v && v.counts) || {};
  for (const b of document.querySelectorAll("#opsChips .chip")) {
    const on = b.dataset.filter === ops.filter;
    const n = counts[b.dataset.filter];
    b.textContent = b.dataset.label + (b.dataset.filter !== "all" && n ? ` (${n})` : "");
    b.classList.toggle("active", on);
    b.setAttribute("aria-checked", on ? "true" : "false");
  }
  const detail = !!ops.detailId;
  $("opsChips").hidden = detail;
  $("opsList").hidden = detail;
  $("opsDetail").hidden = !detail;
  const error = detail ? ops.detailError : ops.error;
  $("opsError").hidden = !error;
  $("opsError").textContent = error || "";
  if (detail) {
    $("opsStatus").textContent = ops.loading && !ops.detail ? "Okunuyor…" : "";
    renderOpDetail();
    return;
  }
  $("opsStatus").textContent = ops.loading && !v ? "Okunuyor…"
    : v && !v.rows.length ? (counts.all ? "Bu filtrede işlem yok." : "Henüz onaylı işlem yok.") : "";
  $("opsList").replaceChildren(...(v ? v.rows : []).map((r) => el("li", {
    class: "item opsrow", tabindex: "0", role: "button", title: "Ayrıntılar",
    onclick: () => showOpDetail(r.id),
    onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); showOpDetail(r.id); } },
  },
    el("div", { class: "meta" }, opsStatePill(r), el("strong", {}, r.action), el("span", { class: "time" }, r.time)),
    r.summary ? el("code", {}, r.summary) : null,
    el("div", { class: "small muted ellipsis" }, r.target + (r.requestedBy ? " · " + r.requestedBy : "")),
    r.warning ? el("div", { class: "small warntext" }, "⚠ " + r.warning) : null)));
}

function renderOpDetail() {
  const d = ops.detail;
  if (!d) { $("opsDetail").replaceChildren(); return; }
  const nodes = [
    el("div", { class: "meta" }, opsStatePill(d), el("strong", {}, d.action)),
  ];
  if (d.warning) nodes.push(el("div", { class: d.attention ? "banner" : "small muted" }, (d.attention ? "⚠ " : "") + d.warning));
  const fields = el("dl", { class: "opsfields" });
  for (const f of d.fields) fields.append(el("dt", {}, f.label), el("dd", { class: f.mono ? "mono" : "" }, f.value));
  nodes.push(fields);
  if (d.message) nodes.push(el("p", { class: "small muted" }, d.message));
  if (d.result) {
    const copy = el("button", { class: "mini" }, "Kopyala");
    copy.addEventListener("click", () => copyText(d.result, copy));
    nodes.push(el("div", { class: "meta" }, el("strong", { class: "small" }, "Sonuç"), copy),
      el("code", { class: "opsresult" }, d.result));
  }
  $("opsDetail").replaceChildren(...nodes);
}

// The count on Onaylar: UNKNOWN / INTERRUPTED operations of the last 24 hours.
function setOpsBadge(n) {
  ops.badge = n || 0;
  $("opsCount").hidden = !ops.badge;
  $("opsCount").textContent = String(ops.badge);
  $("opsAttention").hidden = !ops.badge;
  $("opsAttention").textContent = String(ops.badge);
  $("opsEntry").classList.toggle("warn", ops.badge > 0);
  $("opsEntryText").textContent = ops.badge
    ? `${ops.badge} işlem dikkat gerektiriyor: çalışmış olabilir.`
    : "Onaylanan işlemler ve cihaza ulaşıp ulaşmadıkları.";
}

async function refreshOpsBadge() {
  if (!state || state.phase !== "signedIn" || ops.device === null && opsOpen()) return;
  try {
    const view = await invoke("operations_list", { deviceId: null, filter: "all" });
    setOpsBadge(view.attentionBadge);
  } catch (_) { /* the screen shows errors; the badge keeps its count */ }
}

for (const b of document.querySelectorAll("#opsChips .chip")) b.dataset.label = b.textContent;
$("opsBack").addEventListener("click", opsBack);
$("opsRefresh").addEventListener("click", () => (ops.detailId ? loadOpDetail() : loadOps()));
$("opsOpen").addEventListener("click", () => openOps(null));
document.querySelectorAll("#opsChips .chip").forEach((b) => b.addEventListener("click", () => {
  if (!opsOpen() || ops.filter === b.dataset.filter) return;
  ops.filter = b.dataset.filter;
  loadOps();
}));
setInterval(() => { if (!document.hidden) refreshOpsBadge(); }, 30000);

// Öneriler of one agent device (a remediation proposal cannot target an SSH server).
function remButton(device) {
  return el("button", { class: "mini", title: "Bu cihaz için yapay zekânın önerdiği düzeltmeler.",
    onclick: () => openRem(null, device) }, "Öneriler");
}

function opsButton(subject) {
  return el("button", { class: "mini", title: "Bu cihazda onayla çalışan yüksek riskli işlemler ve cihaza ulaşıp ulaşmadıkları.",
    onclick: () => openOps(subject) }, "İşlemler");
}

// ---- Öneriler (remediations.rs): the AI's remediation proposals ----
// Opened from Onaylar. Pending ones come first; the chips filter. Onayla first lists every step
// (rem.confirm keeps the proposal as it was shown) and then sends that proposal's stepsHash, so the
// server refuses it if the steps are not those; Reddet takes an optional reason; İptal stops an
// approved or running proposal before its next step. Read every 5 s while on screen (not while a
// confirmation is open). Nothing runs without Onayla, also on a device with full trust.
// From a device card (remButton) it lists only that agent device's proposals (rem.device), without
// the device-removal section. Onayla shows only when the server lets this person approve (admin).
const rem = { device: null, filter: "all", view: null, error: null, loading: false, gen: 0, timer: null,
  detailId: null, detail: null, detailError: null, confirm: null, reason: "", working: false, notice: null, badge: 0, fixes: 0 };
const REM_FINAL = new Set(["REJECTED", "EXPIRED", "CANCELLED", "SUCCEEDED", "FAILED", "PARTIAL", "VERIFY_FAILED"]);
// The AI's proposals to remove a device record (removals.rs): shown above the list, read with it.
// "Onayla ve kaldır" only for admins and owners (canApprove), after a confirmation; the server
// checks again that the device is offline. "Reddet" takes an optional reason.
const rmv = { view: null, error: null, confirm: null, reason: "", working: false, notice: null, badge: 0 };

function remOpen() { return !$("remScreen").hidden; }

function openRem(id, device) {
  rem.device = device && device.id ? { id: device.id, name: device.name || "" } : null;
  rem.view = null; rem.error = null; rem.filter = "all"; rem.working = false;
  rem.detailId = id || null; rem.detail = null; rem.detailError = null; rem.confirm = null; rem.notice = null;
  rmv.error = null; rmv.confirm = null; rmv.notice = null; rmv.working = false;
  enterScreen("remScreen");
  renderRem();
  if (rem.detailId) loadRemDetail(); else loadRem();
  clearInterval(rem.timer);
  rem.timer = setInterval(() => {
    if (!remOpen() || document.hidden || rem.working || rem.confirm || rmv.working || rmv.confirm) return;
    if (!rem.detailId) loadRem();
    else if (!rem.detail || !REM_FINAL.has(rem.detail.state)) loadRemDetail();
  }, 5000);
}

function closeRem() {
  clearInterval(rem.timer);
  rem.timer = null;
  if (!remOpen()) return;
  rem.device = null; rem.view = null; rem.error = null; rem.loading = false; rem.gen += 1;
  rem.detailId = null; rem.detail = null; rem.detailError = null; rem.confirm = null; rem.notice = null;
  leaveScreen("remScreen");
}

// Esc and ← close a confirmation first, then the detail, then the screen.
function remBack() {
  if (rem.confirm) { rem.confirm = null; renderRem(); return; }
  if (rmv.confirm) { rmv.confirm = null; renderRem(); return; }
  if (rem.detailId) {
    rem.detailId = null; rem.detail = null; rem.detailError = null; rem.notice = null;
    renderRem(); loadRem(); return;
  }
  closeRem();
}

async function loadRem() {
  if (!remOpen()) return;
  rem.gen += 1;
  const gen = rem.gen;
  rem.loading = true;
  renderRem();
  // The device-removal proposals belong to the list of every device.
  if (!rem.device) {
    try {
      const view = await invoke("device_removals_list", {});
      if (rem.gen === gen) { rmv.view = view; rmv.error = null; setRmvBadge(view.pending); }
    } catch (error) {
      if (rem.gen === gen) rmv.error = errorText(error);
    }
  }
  try {
    const view = await invoke("remediations_list", { filter: rem.filter, deviceId: rem.device ? rem.device.id : null });
    if (rem.gen === gen) { rem.view = view; rem.error = null; setRemBadge(view.pendingBadge); }
  } catch (error) {
    if (rem.gen === gen) rem.error = errorText(error);
  }
  if (rem.gen !== gen) return;
  rem.loading = false;
  renderRem();
}

async function loadRemDetail() {
  const id = rem.detailId;
  if (!id) return;
  rem.loading = true;
  renderRem();
  try {
    const detail = await invoke("remediation_detail", { id });
    if (rem.detailId === id) { rem.detail = detail; rem.detailError = null; }
  } catch (error) {
    if (rem.detailId === id) rem.detailError = errorText(error);
  }
  rem.loading = false;
  renderRem();
}

function showRemDetail(id) {
  rem.detailId = id; rem.detail = null; rem.detailError = null; rem.confirm = null; rem.notice = null;
  renderRem();
  loadRemDetail();
}

function remPill(text, tone) {
  return el("span", { class: "pill " + (tone || "muted") }, text);
}

function renderRem() {
  if (!remOpen()) return;
  const v = rem.view;
  $("remRefresh").disabled = rem.loading || rem.working;
  const counts = (v && v.counts) || {};
  for (const b of document.querySelectorAll("#remChips .chip")) {
    const on = b.dataset.filter === rem.filter;
    const n = counts[b.dataset.filter];
    b.textContent = b.dataset.label + (b.dataset.filter !== "all" && n ? ` (${n})` : "");
    b.classList.toggle("active", on);
    b.setAttribute("aria-checked", on ? "true" : "false");
  }
  const detail = !!rem.detailId;
  $("remTitle").textContent = detail ? "Öneri" : rem.device ? "Öneriler — " + rem.device.name : "Öneriler";
  $("remChips").hidden = detail;
  $("remList").hidden = detail;
  renderRmv(detail);
  $("remDetail").hidden = !detail;
  const error = detail ? rem.detailError : rem.error;
  $("remError").hidden = !error;
  $("remError").textContent = error || "";
  if (detail) {
    $("remStatus").textContent = rem.loading && !rem.detail ? "Okunuyor…" : "";
    renderRemDetail();
    return;
  }
  $("remStatus").textContent = rem.loading && !v ? "Okunuyor…"
    : v && !v.rows.length ? (counts.all ? "Bu filtrede öneri yok." : "Henüz düzeltme önerisi yok.") : "";
  $("remList").replaceChildren(...(v ? v.rows : []).map((r) => el("li", {
    class: "item remrow", tabindex: "0", role: "button", title: "Ayrıntılar",
    onclick: () => showRemDetail(r.id),
    onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); showRemDetail(r.id); } },
  },
    el("div", { class: "meta" }, remPill(r.stateText, r.tone), el("strong", { class: "ellipsis" }, r.title), el("span", { class: "time" }, r.time)),
    el("div", { class: "small muted ellipsis" }, r.target, " · ", el("span", { class: "pill " + r.riskTone }, r.riskText),
      r.createdBy ? " · " + r.createdBy : ""),
    r.expiry ? el("div", { class: "small", style: "color: var(--accent)" }, r.expiry) : null,
    r.warning ? el("div", { class: "small warntext" }, "⚠ " + r.warning) : null)));
}

function renderRmv(detail) {
  const box = $("remRemovals");
  const rows = (rmv.view && rmv.view.rows) || [];
  box.hidden = detail || !!rem.device || (!rows.length && !rmv.error && !rmv.notice);
  if (box.hidden) { box.replaceChildren(); return; }
  const nodes = [el("div", { class: "remsection" }, "Cihaz kaldırma önerileri")];
  if (rmv.error) nodes.push(el("p", { class: "error" }, rmv.error));
  if (rmv.notice) nodes.push(noticeNode(rmv.notice));
  for (const r of rows) {
    const confirm = rmv.confirm && rmv.confirm.id === r.id ? rmv.confirm : null;
    let actions;
    if (confirm && confirm.kind === "approve") {
      actions = el("div", { class: "card warn remconfirm" },
        el("strong", {}, `${r.name} kaldırılsın mı?`),
        el("p", { class: "small muted" }, "Bu cihaz kaydı kaldırılır: erişimi iptal edilir, geçmişi denetim kaydında kalır. Cihaz bu arada yeniden bağlandıysa kaldırılmaz."),
        el("div", { class: "row" },
          el("button", { class: "danger", disabled: rmv.working,
            onclick: () => rmvDecide("device_removal_approve", { id: r.id }) }, "Onayla ve kaldır"),
          el("button", { onclick: () => { rmv.confirm = null; renderRem(); } }, "Vazgeç")));
    } else if (confirm && confirm.kind === "reject") {
      const input = el("input", { type: "text", maxlength: "500", placeholder: "Gerekçe (isteğe bağlı)", "aria-label": "Gerekçe (isteğe bağlı)" });
      input.value = rmv.reason;
      input.addEventListener("input", () => { rmv.reason = input.value; });
      actions = el("div", { class: "card warn remconfirm" },
        el("strong", {}, "Öneri reddedilsin mi?"),
        input,
        el("div", { class: "row" },
          el("button", { class: "danger", disabled: rmv.working,
            onclick: () => rmvDecide("device_removal_reject", { id: r.id, reason: rmv.reason.trim() || null }) }, "Evet, reddet"),
          el("button", { onclick: () => { rmv.confirm = null; renderRem(); } }, "Vazgeç")));
    } else {
      const buttons = [];
      // Only admins see Onayla (never a button that ends in a 403).
      if (rmv.view.canApprove) {
        buttons.push(el("button", { class: "primary", disabled: rmv.working,
          onclick: () => { rmv.confirm = { kind: "approve", id: r.id }; renderRem(); } }, "Onayla ve kaldır"));
      }
      buttons.push(el("button", { disabled: rmv.working,
        onclick: () => { rmv.confirm = { kind: "reject", id: r.id }; rmv.reason = ""; renderRem(); } }, "Reddet"));
      actions = el("div", { class: "row" }, ...buttons);
    }
    nodes.push(el("div", { class: "card remremoval" },
      el("div", { class: "meta" }, remPill("Onay bekliyor", "warn"), el("strong", { class: "ellipsis" }, r.name)),
      el("div", { class: "small muted" }, r.lastSeen),
      el("p", { class: "remtext" }, r.reason),
      el("div", { class: "small muted" }, [r.createdBy, r.expiry].filter(Boolean).join(" · ")),
      actions,
      rmv.view.adminNote ? el("div", { class: "small muted" }, rmv.view.adminNote) : null));
  }
  box.replaceChildren(...nodes);
}

async function rmvDecide(command, args) {
  if (rmv.working) return;
  rmv.working = true; rmv.notice = null; rmv.confirm = null; rmv.reason = "";
  renderRem();
  try {
    rmv.notice = { ok: true, text: await invoke(command, args) };
  } catch (error) {
    rmv.notice = { ok: false, text: errorText(error) };
  }
  rmv.working = false;
  await loadRem();
  refreshRemBadge();
}

function renderRemDetail() {
  const d = rem.detail;
  if (!d) { $("remDetail").replaceChildren(); return; }
  const nodes = [
    el("div", { class: "meta" }, remPill(d.stateText, d.tone), remPill(d.riskText, d.riskTone)),
    el("div", { class: "remtitle" }, d.title),
  ];
  if (d.warning) {
    nodes.push(el("div", { class: d.warningKind === "danger" ? "error" : d.warningKind === "warn" ? "banner" : "small muted" },
      (d.warningKind === "info" ? "" : "⚠ ") + d.warning));
  }
  if (rem.notice) nodes.push(noticeNode(rem.notice));
  const actions = remActions(d);
  if (actions) nodes.push(actions);
  const fields = el("dl", { class: "opsfields" });
  for (const f of d.fields) fields.append(el("dt", {}, f.label), el("dd", { class: f.mono ? "mono" : "" }, f.value));
  nodes.push(fields);
  if (d.alertId) {
    nodes.push(el("div", { class: "row small" }, "Bağlı alarm: ", el("code", {}, d.alertId.slice(0, 8)),
      el("button", { class: "mini", onclick: () => { closeRem(); selectTab("alerts"); } }, "Alarmlar'da aç")));
  }
  if (d.diagnosis) nodes.push(el("div", { class: "remsection" }, "Teşhis"), el("p", { class: "remtext" }, d.diagnosis));
  if (d.steps.length) {
    nodes.push(el("div", { class: "remsection" }, "Adımlar"));
    for (const s of d.steps) {
      nodes.push(el("div", { class: "remstep" },
        el("div", { class: "meta" }, el("strong", {}, `${s.number}. ${s.toolText}`),
          s.resultText ? remPill(s.resultText, s.resultTone) : remPill(s.riskText, s.riskTone)),
        s.args.length ? el("code", {}, s.args.join("\n")) : null,
        s.why ? el("div", { class: "small muted" }, "Neden: " + s.why) : null,
        s.error ? el("div", { class: "small dangertext" }, s.error) : null,
        s.warning ? el("div", { class: "small warntext" }, "⚠ " + s.warning) : null));
    }
  }
  if (d.verify.length) {
    nodes.push(el("div", { class: "remsection" }, "Doğrulama"));
    if (d.waitText) nodes.push(el("div", { class: "small muted" }, d.waitText));
    for (const c of d.verify) {
      nodes.push(el("div", { class: "remcheck" },
        el("div", { class: "meta" }, el("strong", { class: "small" }, c.text),
          c.ok == null ? null : remPill(c.ok ? "Geçti" : "Geçmedi", c.ok ? "ok" : "danger")),
        c.args ? el("code", {}, c.args) : null,
        c.expect ? el("div", { class: "small muted" }, c.expect) : null,
        c.observed ? el("div", { class: "small " + (c.ok === false ? "dangertext" : "muted") }, c.observed) : null));
    }
  }
  if (d.message) nodes.push(el("p", { class: "small muted" }, d.message));
  $("remDetail").replaceChildren(...nodes);
}

function remActions(d) {
  if (rem.confirm && rem.confirm.id === d.id) return remConfirmNode(rem.confirm);
  if (d.roleNote) return el("p", { class: "small muted" }, d.roleNote);
  const buttons = [];
  if (d.canReject) {
    // Only a person the server lets approve (admin) sees Onayla: never a button that ends in a 403.
    if (!d.approveHidden) {
      buttons.push(el("button", { class: "primary", disabled: rem.working || !d.canApprove,
        title: "Önce her adımı gösterir; onaylarsan yalnız bu adımlar çalışır.",
        // The confirmation keeps this proposal as shown: its steps and its stepsHash.
        onclick: () => { rem.confirm = { kind: "approve", id: d.id, hash: d.stepsHash, shown: d }; renderRem(); } }, "Onayla"));
    }
    buttons.push(el("button", { disabled: rem.working,
      onclick: () => { rem.confirm = { kind: "reject", id: d.id }; rem.reason = ""; renderRem(); } }, "Reddet"));
  }
  if (d.canCancel) {
    buttons.push(el("button", { disabled: rem.working, title: "Sonraki adım başlamadan durdurur.",
      onclick: () => { rem.confirm = { kind: "cancel", id: d.id }; renderRem(); } }, "İptal"));
  }
  if (!buttons.length) return null;
  const row = el("div", { class: "row" }, ...buttons);
  return d.adminNote ? el("div", {}, row, el("p", { class: "small muted" }, d.adminNote)) : row;
}

function remConfirmNode(c) {
  const back = el("button", { onclick: () => { rem.confirm = null; renderRem(); } }, "Vazgeç");
  if (c.kind === "approve") {
    const shown = c.shown;
    return el("div", { class: "card warn remconfirm" },
      el("strong", {}, shown.approvalTitle),
      el("ol", {}, ...shown.approvalSteps.map((line) => el("li", {}, line.replace(/^\d+\.\s*/, "")))),
      el("p", { class: "small muted" }, shown.approvalNote),
      el("div", { class: "row" },
        el("button", { class: "primary", disabled: rem.working || !c.hash,
          onclick: () => remDecide("remediation_approve", { id: c.id, stepsHash: c.hash }, "Onaylandı; adımlar sırayla çalışıyor.") }, "Evet, onayla"),
        back));
  }
  if (c.kind === "reject") {
    const input = el("input", { type: "text", maxlength: "500", placeholder: "Gerekçe (isteğe bağlı)", "aria-label": "Gerekçe (isteğe bağlı)" });
    input.value = rem.reason;
    input.addEventListener("input", () => { rem.reason = input.value; });
    return el("div", { class: "card warn remconfirm" },
      el("strong", {}, "Öneri reddedilsin mi?"),
      el("p", { class: "small muted" }, "Hiçbir adım çalışmaz. Yapay zekâ gerekirse yeni bir öneri yapabilir."),
      input,
      el("div", { class: "row" },
        el("button", { class: "danger", disabled: rem.working,
          onclick: () => remDecide("remediation_reject", { id: c.id, reason: rem.reason.trim() || null }, "Öneri reddedildi; hiçbir adım çalışmadı.") }, "Evet, reddet"),
        back));
  }
  return el("div", { class: "card warn remconfirm" },
    el("strong", {}, "Öneri iptal edilsin mi?"),
    el("p", { class: "small muted" }, "Şu an çalışan adım biter; sonraki adımlar çalışmaz. Çalışmış adımlar geri alınmaz."),
    el("div", { class: "row" },
      el("button", { class: "danger", disabled: rem.working,
        onclick: () => remDecide("remediation_cancel", { id: c.id }, "İptal edildi; sonraki adımlar çalışmayacak.") }, "Evet, iptal et"),
      back));
}

async function remDecide(command, args, done) {
  if (rem.working) return;
  rem.working = true; rem.notice = null; rem.confirm = null; rem.reason = "";
  renderRem();
  try {
    const detail = await invoke(command, args);
    if (rem.detailId === args.id) rem.detail = detail;
    rem.notice = { ok: true, text: done };
  } catch (error) {
    rem.notice = { ok: false, text: errorText(error) };
    // Expired, already decided or changed: show what the server has now.
    rem.working = false;
    await loadRemDetail();
  }
  rem.working = false;
  renderRem();
  refreshRemBadge();
}

// The count on Onaylar: proposals waiting for a decision. The 30-second read also notifies a new
// pending proposal and the end of one seen running (remediations.rs, when notifications are on).
function setRmvBadge(n) {
  rmv.badge = n || 0;
  setRemBadge(rem.fixes);
}

function setRemBadge(n) {
  rem.fixes = n || 0;
  rem.badge = rem.fixes + rmv.badge;
  $("remCount").hidden = !rem.badge;
  $("remCount").textContent = String(rem.badge);
  $("remPending").hidden = !rem.badge;
  $("remPending").textContent = String(rem.badge);
  $("remEntry").classList.toggle("accent", rem.badge > 0);
  $("remEntryText").textContent = rem.badge
    ? `${rem.badge} öneri onayını bekliyor.`
    : "Yapay zekânın önerdiği düzeltmeler; sen onaylamadan çalışmaz.";
}

async function refreshRemBadge() {
  if (!state || state.phase !== "signedIn") return;
  try {
    const view = await invoke("device_removals_list", { notify: true });
    rmv.badge = view.pending || 0;
    if (remOpen() && !rmv.working && !rmv.confirm) { rmv.view = view; renderRem(); }
  } catch (_) { /* a network error: the badge keeps its count */ }
  try {
    const view = await invoke("remediations_list", { filter: "all", notify: true });
    setRemBadge(view.pendingBadge);
  } catch (_) { setRemBadge(rem.fixes); /* an older server or a network error: the badge keeps its count */ }
}

for (const b of document.querySelectorAll("#remChips .chip")) b.dataset.label = b.textContent;
$("remBack").addEventListener("click", remBack);
$("remRefresh").addEventListener("click", () => (rem.detailId ? loadRemDetail() : loadRem()));
$("remOpen").addEventListener("click", () => openRem(null));
document.querySelectorAll("#remChips .chip").forEach((b) => b.addEventListener("click", () => {
  if (!remOpen() || rem.filter === b.dataset.filter) return;
  rem.filter = b.dataset.filter;
  loadRem();
}));
// Also while the panel is hidden: a new proposal is notified within 30 seconds.
setInterval(refreshRemBadge, 30000);

// ---- "İşlem günlüğü bozuk" on a device card (İzleme and Cihazlar) ----
// The agent refuses new high-risk operations until a person resets its journal here (operators and
// up; a confirmation explains it first). The cards are drawn again every few seconds: the state
// lives in `journal`, and the warning redraws only itself.
const journal = { confirm: null, busy: new Set(), result: {} };

function journalNode(d) {
  if (d.operationJournal !== "corrupt" || d.ssh === true || d.kind === "ssh") return null;
  const node = el("div", { class: "journal", "data-journal": d.id });
  // Both lists may show this device: redraw every copy of the warning.
  const redraw = () => document.querySelectorAll(".journal").forEach((n) => {
    if (n.dataset.journal === d.id) n.replaceWith(journalNode(d) || el("span"));
  });
  const result = journal.result[d.id];
  const busyNow = journal.busy.has(d.id);
  node.append(el("strong", { class: "small dangertext" }, "⚠ İşlem günlüğü bozuk"));
  node.append(result
    ? el("div", { class: "small " + (result.ok ? "oktext" : "dangertext") }, result.text)
    : el("div", { class: "small muted" }, "Cihazın işlem günlüğü okunamıyor. Ajan, günlük sıfırlanana kadar yeni yüksek riskli işlemleri reddeder."));
  if (role() === "viewer" || (result && result.ok)) return node;
  if (journal.confirm === d.id) {
    node.append(el("p", { class: "small" }, "İşlem günlüğü sıfırlansın mı? Bozuk günlük silinmez: cihazda yanına taşınır (en çok 3 kopya saklanır) ve yeni, boş bir günlük başlar. Cihaz eski işlemlerin durumunu bu günlükten artık okuyamaz; sunucudaki İşlemler listesi kalır. Tekrar kullanım koruması olduğu gibi kalır."),
      el("div", { class: "row" },
        el("button", { class: "danger mini", disabled: busyNow, onclick: async () => {
          journal.busy.add(d.id); delete journal.result[d.id]; redraw();
          try {
            const text = await invoke("operation_journal_reset", { deviceId: d.id });
            journal.result[d.id] = { ok: true, text };
          } catch (error) {
            journal.result[d.id] = { ok: false, text: errorText(error) };
          }
          journal.busy.delete(d.id); journal.confirm = null;
          redraw();
        } }, busyNow ? "Sıfırlanıyor…" : "Günlüğü sıfırla"),
        el("button", { class: "mini", disabled: busyNow, onclick: () => { journal.confirm = null; redraw(); } }, "Vazgeç")));
  } else {
    node.append(el("div", { class: "row" }, el("button", { class: "mini", disabled: busyNow,
      onclick: () => { journal.confirm = d.id; redraw(); } }, busyNow ? "Sıfırlanıyor…" : "Günlüğü sıfırla")));
  }
  return node;
}

function historyButton(subject) {
  return el("button", { class: "mini", title: "Sunucunun kaydettiği işlemci, bellek, disk ve sıcaklık geçmişi: 1 saatten 1 yıla.",
    onclick: () => openHistory(subject) }, "Geçmiş");
}

// ---- Servisler: one service's journal (a Windows service's Event Log lines, a Mac daemon's unified log) ----
function openSvcLog(r) {
  svcs.log = { unit: r.unit };
  svcs.logView = null; svcs.confirm = null;
  $("svcLogSearch").value = "";
  $("svcLogMinutes").value = "60";
  $("svcLogLevel").value = "";
  renderSvcs();
  loadSvcLog(true);
}

async function loadSvcLog(fresh) {
  const log = svcs.log;
  if (!svcsOpen() || !log || (fresh && svcs.logLoading)) return;
  if (fresh) svcs.logLoading = true;
  renderSvcLog();
  try {
    const view = await invoke("service_logs", {
      id: svcs.device.id, unit: log.unit, minutes: Number($("svcLogMinutes").value) || 60,
      level: $("svcLogLevel").value, query: $("svcLogSearch").value, fresh, kind: svcs.device.kind,
    });
    if (svcs.log === log) svcs.logView = view;
  } catch (error) {
    if (svcs.log === log) svcs.logView = { title: svcLogTitle(log.unit), error: errorText(error), lines: [], text: "" };
  } finally {
    if (fresh) svcs.logLoading = false;
  }
  renderSvcLog(true);
}

// Until services.rs answers (it knows the device's platform): ".service" is the journal,
// a dotted launchd label (org.nginx.nginx) the unified log, a bare Windows name the Event Log.
function svcLogTitle(unit) {
  if (/\.service$/i.test(unit)) return "Loglar — " + unit;
  return (unit.includes(".") ? "Birleşik Günlük — " : "Olay Günlüğü — ") + unit;
}

function renderSvcLog(scroll) {
  if (!svcsOpen() || !svcs.log) return;
  const v = svcs.logView;
  const ok = v && !v.error;
  $("svcTitle").textContent = (v && v.title) || svcLogTitle(svcs.log.unit);
  $("svcLogSource").hidden = !(v && v.sourceText);
  $("svcLogSource").textContent = (v && v.sourceText) || "";
  $("svcLogStatus").textContent = svcs.logLoading ? "Loglar okunuyor…"
    : !ok ? "" : v.empty ? "Bu aralıkta kayıt yok." : v.noMatch ? "Bu aramayla eşleşen kayıt yok." : v.countText;
  $("svcLogRepeated").replaceChildren(...((ok && v.repeated) || []).map((t) => el("p", { class: "small warntext ellipsis", title: t }, t)));
  $("svcLogTrunc").hidden = !(ok && v.truncatedText);
  $("svcLogTrunc").textContent = (v && v.truncatedText) || "";
  $("svcLogLimits").replaceChildren(...((ok && v.limitations) || []).map((t) => el("p", { class: "small muted" }, t)));
  $("svcLogError").hidden = !(v && v.error);
  $("svcLogError").textContent = (v && v.error) || "";
  const box = $("svcLogText");
  const lines = (ok && v.lines) || [];
  box.replaceChildren(...lines.map((l) => el("div", { class: l.levelClass || null },
    el("span", { class: "t" }, l.timeText), l.message)));
  box.hidden = lines.length === 0;
  if (scroll) box.scrollTop = box.scrollHeight;
}

$("svcBack").addEventListener("click", svcsBack);
$("svcRefresh").addEventListener("click", () => (svcs.log ? loadSvcLog(true) : loadSvcs(false)));
$("svcSearch").addEventListener("input", reviewSvcs);
for (const b of $("svcFilter").querySelectorAll("button")) {
  b.addEventListener("click", () => { svcs.filter = b.dataset.filter; reviewSvcs(); });
}
$("svcConfirmNo").addEventListener("click", () => { svcs.confirm = null; renderSvcs(); });
$("svcConfirmYes").addEventListener("click", runSvcAction);
$("svcLogMinutes").addEventListener("change", () => loadSvcLog(true));
$("svcLogLevel").addEventListener("change", () => loadSvcLog(true));
$("svcLogSearch").addEventListener("input", () => loadSvcLog(false));
$("svcLogCopy").addEventListener("click", (e) => copyText((svcs.logView && svcs.logView.text) || "", e.currentTarget));

// ---- Yapay zekâ yetkileri: a device's or shared SSH server's AI permissions ----
// perms.rs reads the subject, decides what needs the password, builds the
// requests and words the errors; this page only keeps the controls.
const perms = { subject: null, view: null, form: null, plan: null, busy: false, checkGen: 0 };

function permsOpen() { return !!perms.subject; }

// subject: { kind: "device" | "ssh", id, name }. Also used by hybrid.js.
function openPerms(subject) {
  perms.subject = { kind: subject.kind, id: subject.id, name: subject.name || "" };
  perms.view = null; perms.form = null; perms.plan = null; perms.busy = false;
  $("permPassword").value = "";
  $("permPattern").value = "";
  enterScreen("permScreen");
  renderPerms();
  loadPerms();
}
window.openAiPermissions = openPerms;

function closePerms() {
  if (!permsOpen()) return;
  perms.subject = null; perms.view = null; perms.form = null; perms.plan = null;
  $("permPassword").value = "";
  invoke("permissions_close").catch(() => {});
  leaveScreen("permScreen");
}

async function loadPerms() {
  const subject = perms.subject;
  try {
    const view = await invoke("permissions_open", subject);
    if (perms.subject !== subject) return;
    setPermView(view);
  } catch (error) {
    if (perms.subject !== subject) return;
    perms.view = { error: errorText(error), title: "Yapay zekâ yetkileri — " + subject.name };
    renderPerms();
  }
}

// A fresh view from the app: the controls start from the current values.
function setPermView(view) {
  perms.view = view;
  perms.form = view.form ? Object.assign({ duration: null }, view.form) : null;
  perms.plan = null;
  renderPerms();
  if (perms.form) checkPerms();
}

async function checkPerms() {
  if (!perms.form) return;
  const gen = ++perms.checkGen;
  try {
    const plan = await invoke("permissions_check", { form: perms.form });
    if (gen === perms.checkGen && permsOpen()) { perms.plan = plan; renderPerms(); }
  } catch (_) { /* the screen closed */ }
}

function setPermForm(changes) {
  Object.assign(perms.form, changes);
  if (perms.view) perms.view.notice = null;
  renderPerms();
  checkPerms();
}

function renderPerms() {
  if (!permsOpen()) return;
  const v = perms.view;
  $("permTitle").textContent = (v && v.title) || "Yapay zekâ yetkileri — " + perms.subject.name;
  $("permStatus").hidden = !!v;
  $("permStatus").textContent = v ? "" : "Okunuyor…";
  $("permLoadError").hidden = !(v && v.error);
  $("permLoadError").textContent = (v && v.error) || "";
  const ready = !!(v && !v.error && perms.form);
  $("permBody").hidden = !ready;
  if (!ready) return;
  const f = perms.form;
  const p = perms.plan || {};
  $("permDescription").textContent = v.description;
  $("permReadonly").hidden = !v.readonly;
  $("permBadges").replaceChildren(...v.badges.map((b) => el("span", { class: "permbadge" + (b.warn ? " warn" : "") }, b.text)));
  $("permUntil").hidden = !v.untilText;
  $("permUntil").textContent = v.untilText || "";

  $("permTrust").replaceChildren(...v.trustOptions.map((o) => {
    const input = el("input", { type: "radio", name: "permTrust", value: o.key, checked: f.trust === o.key, disabled: perms.busy });
    input.addEventListener("change", () => setPermForm({ trust: o.key, duration: null }));
    return el("label", { class: "permopt" + (f.trust === o.key ? " selected" : "") }, input,
      el("span", {}, el("strong", {}, o.title), o.current ? el("span", { class: "muted" }, " · şu an") : null,
        el("span", { class: "small muted block" }, o.text)));
  }));
  $("permDurations").hidden = f.trust !== "full";
  const chosen = p.durationIndex == null ? null : p.durationIndex;
  $("permDurationButtons").replaceChildren(...v.durations.map((label, i) => el("button", {
    class: "mini", "aria-pressed": chosen === i ? "true" : "false", disabled: perms.busy,
    onclick: () => setPermForm({ duration: i }),
  }, label)));
  $("permNoLimit").hidden = !p.noLimitWarning;

  $("permUser").checked = f.runAs !== "root";
  $("permRoot").checked = f.runAs === "root";
  $("permUser").disabled = perms.busy;
  $("permRoot").disabled = perms.busy || !v.rootCapable;
  $("permUser").closest("label").classList.toggle("selected", f.runAs !== "root");
  $("permRootOpt").classList.toggle("selected", f.runAs === "root");
  $("permRootOpt").classList.toggle("disabled", !v.rootCapable);
  $("permUserText").textContent = v.userText;
  $("permRootText").textContent = v.rootText;
  $("permRootOff").hidden = !v.rootOffTitle;
  $("permRootOffTitle").textContent = v.rootOffTitle || "";
  $("permRootOffText").textContent = v.rootOffText || "";
  $("permRootCmd").hidden = !v.rootCommand;
  $("permRootCmdText").textContent = v.rootCommand || "";
  // Linux: the SSH tab already has "Yapay zekâya root izni ver" for saved servers.
  const sshTab = !!(state && state.hybrid);
  $("permRootSsh").hidden = !v.rootCommand || !sshTab;
  $("permRootHint").hidden = !v.rootCommand || sshTab;
  $("permRootWarn").hidden = !p.rootWarning;

  $("permSafety").checked = f.safety;
  $("permSafety").disabled = perms.busy;
  $("permPowerOpt").hidden = !f.safety;
  $("permPower").checked = f.power;
  $("permPower").disabled = perms.busy;
  $("permSafetyWarn").hidden = !p.safetyWarning;

  $("permAllowError").hidden = !v.allowError;
  $("permAllowError").textContent = v.allowError || "";
  $("permAllowList").replaceChildren(...v.allow.map((a) => el("li", {},
    el("code", {}, a.pattern),
    el("button", { class: "ghost mini", disabled: perms.busy, onclick: () => removePattern(a.id) }, "Kaldır"))));
  $("permAllowEmpty").hidden = v.allow.length > 0 || !!v.allowError;
  $("permAllowEmpty").textContent = v.allowEmptyText;
  const pattern = $("permPattern").value.trim();
  const password = $("permPassword").value;
  // A widening change needs the password; adding a command does not.
  $("permPasswordBox").hidden = !p.needsPassword;
  $("permAdd").disabled = perms.busy || !pattern;
  $("permSave").disabled = perms.busy || !p.changed || (p.needsPassword && !password);
  $("permSave").textContent = perms.busy ? "Kaydediliyor…" : "Kaydet";
  const notice = noticeNode(v.notice);
  $("permNotice").hidden = !notice;
  $("permNotice").replaceChildren(...(notice ? [notice] : []));
}

// Runs one change; returns the fresh view (null on a refusal, shown as the notice).
async function permCall(command, args) {
  if (perms.busy || !permsOpen()) return null;
  const subject = perms.subject;
  perms.busy = true;
  renderPerms();
  try {
    const view = await invoke(command, args);
    return perms.subject === subject ? view : null;
  } catch (error) {
    if (perms.subject === subject && perms.view) perms.view.notice = { ok: false, text: errorText(error) };
    return null;
  } finally {
    perms.busy = false;
    if (perms.subject === subject) renderPerms();
  }
}

// Shows a fresh view; the choices stay when `keep` (a refusal, or an
// allowlist change while other choices are pending).
function showPermResult(view, keep) {
  const form = perms.form;
  setPermView(view);
  if (keep && form && perms.form) { perms.form = Object.assign({}, form); renderPerms(); checkPerms(); }
}

async function savePerms() {
  const view = await permCall("permissions_save", { form: perms.form, password: $("permPassword").value });
  if (!view) return;
  const ok = !!(view.notice && view.notice.ok);
  if (ok) $("permPassword").value = "";
  showPermResult(view, !ok);
}

async function addPattern() {
  const pattern = $("permPattern").value.trim();
  if (!pattern) return;
  const view = await permCall("permissions_allow_add", { pattern });
  if (!view) return;
  $("permPattern").value = "";
  showPermResult(view, true);
}

async function removePattern(entry) {
  const view = await permCall("permissions_allow_remove", { entry });
  if (view) showPermResult(view, true);
}

$("permBack").addEventListener("click", closePerms);
$("permUser").addEventListener("change", () => setPermForm({ runAs: "user" }));
$("permRoot").addEventListener("change", () => setPermForm({ runAs: "root" }));
$("permSafety").addEventListener("change", () => setPermForm({ safety: $("permSafety").checked }));
$("permPower").addEventListener("change", () => setPermForm({ power: $("permPower").checked }));
$("permPassword").addEventListener("input", renderPerms);
$("permPattern").addEventListener("input", renderPerms);
$("permPattern").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addPattern(); } });
$("permAdd").addEventListener("click", addPattern);
$("permSave").addEventListener("click", savePerms);
$("permRootCopy").addEventListener("click", (e) => copyText($("permRootCmdText").textContent, e.currentTarget));
$("permRootSsh").addEventListener("click", () => { closePerms(); selectTab("ssh"); });

// "Yapay zekâ yetkileri" on a device row or an İzleme card (admins only:
// the routes need the admin or owner role).
function permsButton(subject) {
  if (!canUpdate()) return null;
  return el("button", { class: "mini", title: "Yapay zekânın burada ne yapabileceği", onclick: () => openPerms(subject) }, "Yapay zekâ yetkileri");
}

// The buttons under a device or card; nothing when there are none.
function actionRow(buttons) {
  const shown = buttons.filter(Boolean);
  return shown.length ? el("div", { class: "row cardactions" }, ...shown) : null;
}

function procsButton(device) {
  return el("button", { class: "mini", title: "Bu cihazda çalışan süreçler", onclick: () => openProcs(device) }, "Süreçler");
}

// Süreçler, Konteynerler, Servisler, Ağ ve güvenlik, Terminal and Dosyalar for an online agent device.
function deviceButtons(device) {
  return [
    procsButton(device),
    el("button", { class: "mini", title: "Bu cihazdaki Docker konteynerleri", onclick: () => openCtrs(device) }, "Konteynerler"),
    el("button", { class: "mini", title: "Bu cihazdaki servisler", onclick: () => openSvcs(device) }, "Servisler"),
    el("button", { class: "mini", title: "Dinleyen portlar, güvenlik duvarı ve güvenlik özeti", onclick: () => openNet(device) }, "Ağ ve güvenlik"),
    el("button", { class: "mini", title: "Bu cihazda bir kabuk aç", onclick: () => openTerm(device) }, "Terminal"),
    el("button", { class: "mini", title: "Bu cihazın izin verilen klasörleri", onclick: () => openFiles(device) }, "Dosyalar"),
  ];
}

// Konteynerler, Servisler and Ağ ve güvenlik for a shared SSH server ({ id: target_id, name });
// also used by hybrid.js (the SSH tab) through window.openContainers / openServices.
function sshButtons(server) {
  const subject = { kind: "ssh", id: server.id, name: server.name };
  return [
    el("button", { class: "mini", title: "Bu sunucudaki Docker konteynerleri", onclick: () => openCtrs(subject) }, "Konteynerler"),
    el("button", { class: "mini", title: "Bu sunucudaki systemd servisleri", onclick: () => openSvcs(subject) }, "Servisler"),
    el("button", { class: "mini", title: "Dinleyen portlar, güvenlik duvarı ve güvenlik özeti", onclick: () => openNet(subject) }, "Ağ ve güvenlik"),
  ];
}
window.openContainers = openCtrs;
window.openServices = openSvcs;

// Terminal and Dosyalar for a shared SSH server's card: Dosyalar always (a
// read-only share browses and reads only); Terminal for admins while the
// server is online and not shared read-only (`terminal`, from the card's sshTerminal).
function sshWorkspaceButtons(server, terminal) {
  const subject = { kind: "ssh", id: server.id, name: server.name };
  return [
    terminal ? el("button", { class: "mini", title: "Bu sunucuda bir kabuk aç (SSH kullanıcısı olarak)", onclick: () => openTerm(subject) }, "Terminal") : null,
    el("button", { class: "mini", title: "Bu sunucunun dosyaları (SSH kullanıcısı olarak)", onclick: () => openFiles(subject) }, "Dosyalar"),
  ].filter(Boolean);
}

function role() { return (state && state.me && state.me.role) || ""; }

// ---- Terminal: a shell on the device or shared SSH server (workspace.rs reads it as plain text) ----
const SESSION_CLOSED = "Oturum kapandı.";
const term = {
  device: null, sid: null, gen: 0, starting: false, closed: false, error: null,
  timer: null, pollGen: null, kick: false,
  typed: "", flushTimer: null, outbox: [], sending: false,
  size: null, resizeTimer: null,
};

function termOpen() { return !!term.device; }

// device: { kind: "device" | "ssh" (none: device), id, name }.
function openTerm(device) {
  term.device = { kind: device.kind === "ssh" ? "ssh" : "device", id: device.id, name: device.name };
  enterScreen("termScreen");
  $("termTitle").textContent = "Terminal — " + device.name;
  startTerm();
}

function closeTerm() {
  if (!termOpen()) return;
  const { id, kind } = term.device;
  const sid = term.sid;
  stopTerm();
  term.device = null;
  // Best effort: the screen closes at once.
  if (sid) invoke("terminal_close", { id, kind, sessionId: sid }).catch(() => {});
  leaveScreen("termScreen");
}

function stopTerm() {
  term.gen++;
  clearTimeout(term.timer); term.timer = null;
  clearTimeout(term.flushTimer); term.flushTimer = null;
  clearTimeout(term.resizeTimer); term.resizeTimer = null;
  term.sid = null; term.typed = ""; term.outbox = []; term.kick = false;
}

// Columns and rows that fit the output area.
function termSize() {
  const out = $("termOut");
  const probe = el("span", {}, "M".repeat(10));
  out.append(probe);
  const rect = probe.getBoundingClientRect();
  probe.remove();
  const charWidth = rect.width / 10 || 7.2, lineHeight = rect.height || 16;
  const style = getComputedStyle(out);
  const width = out.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const height = out.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  return {
    cols: Math.min(500, Math.max(10, Math.floor(width / charWidth) || 80)),
    rows: Math.min(300, Math.max(5, Math.floor(height / lineHeight) || 24)),
  };
}

async function startTerm() {
  if (!termOpen()) return;
  const old = term.sid;
  stopTerm();
  if (old) invoke("terminal_close", { id: term.device.id, kind: term.device.kind, sessionId: old }).catch(() => {});
  const gen = term.gen, id = term.device.id, kind = term.device.kind;
  term.starting = true; term.closed = false; term.error = null;
  $("termOut").textContent = "";
  renderTerm();
  const size = termSize();
  try {
    const started = await invoke("terminal_open", { id, kind, name: term.device.name, cols: size.cols, rows: size.rows });
    if (gen !== term.gen || !termOpen()) {
      invoke("terminal_close", { id, kind, sessionId: started.sessionId }).catch(() => {});
      return;
    }
    term.sid = started.sessionId;
    term.size = size;
    $("termTitle").textContent = started.title;
    schedulePoll(0);
  } catch (error) {
    if (gen !== term.gen) return;
    term.error = errorText(error);
  } finally {
    if (gen === term.gen) term.starting = false;
  }
  renderTerm();
  if (term.sid) $("termInput").focus();
}

function schedulePoll(ms) {
  if (term.pollGen === term.gen) { if (ms < 100) term.kick = true; return; }
  clearTimeout(term.timer);
  term.timer = setTimeout(pollTerm, ms);
}

// Every ~400 ms, at once while more is waiting, every 1.5 s after 10 s of
// quiet (workspace.rs decides; it also skips reads while the panel is hidden).
async function pollTerm() {
  if (!termOpen() || !term.sid || term.pollGen === term.gen) return;
  const gen = term.gen, id = term.device.id, kind = term.device.kind, sid = term.sid;
  term.pollGen = gen; term.kick = false;
  let next = 1500;
  try {
    const read = await invoke("terminal_poll", { id, kind, sessionId: sid });
    if (gen !== term.gen) return;
    if (read.text != null) showTermText(read.text);
    term.error = read.error || null;
    if (read.closed) { term.sid = null; term.closed = true; term.error = null; }
    else next = read.nextMs;
  } catch (error) {
    if (gen !== term.gen) return;
    term.error = errorText(error);
  } finally {
    if (term.pollGen === gen) term.pollGen = null;
  }
  renderTerm();
  if (term.sid && gen === term.gen) {
    clearTimeout(term.timer);
    term.timer = setTimeout(pollTerm, term.kick ? 0 : document.hidden ? Math.max(next, 1500) : next);
  }
}

function showTermText(text) {
  const out = $("termOut");
  const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 24;
  out.textContent = text;
  if (atBottom) out.scrollTop = out.scrollHeight;
}

function renderTerm() {
  if (!termOpen()) return;
  $("termStatus").hidden = !term.starting;
  $("termStatus").textContent = term.starting ? "Terminal açılıyor…" : "";
  $("termError").hidden = !term.error;
  $("termError").textContent = term.error || "";
  const idle = !term.sid && !term.starting;
  $("termClosed").hidden = !idle;
  $("termClosedText").textContent = term.closed ? SESSION_CLOSED : "";
  $("termInput").disabled = !term.sid;
  $("termSend").disabled = !term.sid;
  for (const key of $("termKeys").querySelectorAll("button")) key.disabled = !term.sid;
}

// Keystrokes within ~30 ms go as one request; one request at a time, in order.
function sendKeys(data) {
  if (!term.sid || !data) return;
  term.typed += data;
  if (!term.flushTimer) term.flushTimer = setTimeout(flushKeys, 30);
}

function flushKeys() {
  term.flushTimer = null;
  if (!term.typed) return;
  term.outbox.push(term.typed);
  term.typed = "";
  pumpKeys();
}

async function pumpKeys() {
  if (term.sending || !term.outbox.length || !term.sid) return;
  const gen = term.gen, id = term.device.id, kind = term.device.kind, sid = term.sid;
  const data = term.outbox.shift();
  term.sending = true;
  try {
    await invoke("terminal_send", { id, kind, sessionId: sid, data });
    if (gen === term.gen) schedulePoll(50);
  } catch (error) {
    if (gen === term.gen) {
      const text = errorText(error);
      if (text === SESSION_CLOSED) { term.sid = null; term.closed = true; term.outbox = []; }
      else term.error = text;
      renderTerm();
    }
  } finally {
    term.sending = false;
  }
  pumpKeys();
}

function sendTermLine() {
  const input = $("termInput");
  sendKeys(input.value + "\n");
  input.value = "";
}

const TERM_KEYS = { esc: "\u001b", up: "\u001b[A", down: "\u001b[B" };

$("termBack").addEventListener("click", closeTerm);
$("termRestart").addEventListener("click", startTerm);
$("termSend").addEventListener("click", () => { sendTermLine(); $("termInput").focus(); });
$("termInput").addEventListener("keydown", (event) => {
  if (event.key === "Enter") { event.preventDefault(); sendTermLine(); }
  else if (event.key === "Tab") { event.preventDefault(); sendKeys($("termInput").value + "\t"); $("termInput").value = ""; }
  else if (event.ctrlKey && (event.key === "c" || event.key === "C") && !$("termInput").value) { event.preventDefault(); sendKeys("\u0003"); }
  else if (event.ctrlKey && (event.key === "d" || event.key === "D") && !$("termInput").value) { event.preventDefault(); sendKeys("\u0004"); }
  else if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !$("termInput").value) {
    event.preventDefault();
    sendKeys(event.key === "ArrowUp" ? TERM_KEYS.up : TERM_KEYS.down);
  }
});
$("termKeys").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-key]");
  if (!button) return;
  const key = button.dataset.key;
  sendKeys(TERM_KEYS[key] || key);
  $("termInput").focus();
});
// The shell learns the new size when the view changes (debounced).
new ResizeObserver(() => {
  if (!term.sid) return;
  clearTimeout(term.resizeTimer);
  term.resizeTimer = setTimeout(() => {
    if (!term.sid || $("termScreen").hidden) return;
    const size = termSize();
    if (term.size && size.cols === term.size.cols && size.rows === term.size.rows) return;
    term.size = size;
    invoke("terminal_resize", { id: term.device.id, kind: term.device.kind, sessionId: term.sid, cols: size.cols, rows: size.rows }).catch(() => {});
  }, 300);
}).observe($("termOut"));
window.addEventListener("beforeunload", () => {
  if (termOpen() && term.sid) invoke("terminal_close", { id: term.device.id, kind: term.device.kind, sessionId: term.sid }).catch(() => {});
});

// ---- Dosyalar: the device's allowed folders, or a shared SSH server's home and "/" (workspace.rs) ----
const files = {
  device: null, gen: 0, roots: null, fileWrites: false, root: null, folder: null, listing: null,
  loading: false, busy: false, error: null, notice: null, prompt: null, confirm: null,
  file: null, dirty: false,
};

function filesOpen() { return !!files.device; }

// Saving, a new folder and a rename are the operator's; deleting the admin's.
function filesCanWrite() { return files.fileWrites && ["operator", "admin", "owner"].includes(role()); }
function filesCanDelete() { return files.fileWrites && ["admin", "owner"].includes(role()); }

// device: { kind: "device" | "ssh" (none: device), id, name }.
function openFiles(device) {
  Object.assign(files, {
    device: { kind: device.kind === "ssh" ? "ssh" : "device", id: device.id, name: device.name }, gen: files.gen + 1, roots: null, fileWrites: false,
    root: null, folder: null, listing: null, loading: false, busy: false, error: null, notice: null,
    prompt: null, confirm: null, file: null, dirty: false,
  });
  enterScreen("fileScreen");
  loadRoots();
}

function closeFiles() {
  if (!filesOpen()) return;
  files.device = null; files.gen++; files.file = null; files.listing = null;
  leaveScreen("fileScreen");
}

async function loadRoots() {
  const gen = files.gen, id = files.device.id, kind = files.device.kind;
  files.loading = true; files.error = null;
  renderFiles();
  try {
    const roots = await invoke("files_roots", { id, kind });
    if (gen !== files.gen) return;
    files.roots = roots.roots; files.fileWrites = roots.fileWrites;
  } catch (error) {
    if (gen !== files.gen) return;
    files.error = errorText(error);
  }
  files.loading = false;
  renderFiles();
}

async function goTo(path, root) {
  if (!filesOpen()) return;
  const gen = ++files.gen, id = files.device.id, kind = files.device.kind;
  files.loading = true; files.error = null; files.prompt = null; files.confirm = null;
  renderFiles();
  try {
    const listing = await invoke("files_list", { id, kind, path, root });
    if (gen !== files.gen) return;
    files.root = root; files.folder = path; files.listing = listing;
  } catch (error) {
    if (gen !== files.gen) return;
    files.error = errorText(error);
  }
  files.loading = false;
  renderFiles();
}

function refreshFiles() {
  if (files.folder) goTo(files.folder, files.root);
  else loadRoots();
}

function goUp() {
  if (!files.listing) return;
  if (files.listing.parent) goTo(files.listing.parent, files.root);
  else { files.gen++; files.listing = null; files.folder = null; files.root = null; files.error = null; files.loading = false; renderFiles(); }
}

// "←" / Esc: an open prompt, then the editor, then the folder above, then out.
function filesBack() {
  if (files.prompt || files.confirm) { files.prompt = null; files.confirm = null; renderFiles(); return; }
  if (files.file) { closeEditor(); return; }
  if (files.listing) { goUp(); return; }
  closeFiles();
}

async function openFile(item) {
  const gen = ++files.gen, id = files.device.id, kind = files.device.kind;
  files.busy = true; files.error = null; files.notice = null;
  renderFiles();
  try {
    const file = await invoke("file_open", { id, kind, path: item.path });
    if (gen !== files.gen) return;
    showFile(file);
  } catch (error) {
    if (gen !== files.gen) return;
    files.error = errorText(error);
  } finally {
    if (gen === files.gen) files.busy = false;
  }
  renderFiles();
}

function showFile(file) {
  files.file = file; files.dirty = false;
  $("fileText").value = file.text == null ? "" : file.text;
}

function closeEditor(force) {
  if (files.dirty && !force) {
    files.confirm = { kind: "discard" };
    renderFiles();
    return;
  }
  files.file = null; files.dirty = false; files.confirm = null;
  renderFiles();
}

async function saveFile() {
  const f = files.file;
  if (!f || f.text == null || files.busy || !filesCanWrite()) return;
  const gen = files.gen, id = files.device.id, kind = files.device.kind;
  files.busy = true; files.error = null; files.notice = null;
  renderFiles();
  try {
    const saved = await invoke("file_save", { id, kind, path: f.path, text: $("fileText").value, sha256: f.sha256 || null });
    if (gen !== files.gen) return;
    files.file = saved; files.dirty = false;
    files.notice = { ok: true, text: `${saved.name} kaydedildi.` };
  } catch (error) {
    if (gen !== files.gen) return;
    files.error = errorText(error);
  } finally {
    if (gen === files.gen) files.busy = false;
  }
  renderFiles();
}

function askName(kind, item) {
  files.prompt = { kind, item };
  files.confirm = null; files.notice = null; files.error = null;
  renderFiles();
  const input = $("filePromptInput");
  input.value = item ? item.name : "";
  input.focus();
  input.select();
}

async function filesChange(command, args, after) {
  if (files.busy || !filesOpen()) return;
  const gen = files.gen;
  files.busy = true; files.error = null; files.notice = null;
  renderFiles();
  let result;
  try {
    result = await invoke(command, Object.assign({ id: files.device.id, kind: files.device.kind }, args));
    if (gen !== files.gen) return;
    files.prompt = null; files.confirm = null;
    if (after) after(result);
    else if (result) files.notice = { ok: true, text: result };
  } catch (error) {
    if (gen !== files.gen) return;
    files.error = errorText(error);
  } finally {
    if (gen === files.gen) files.busy = false;
  }
  renderFiles();
  // Refresh after each change.
  if (gen === files.gen && files.folder && !files.error) goTo(files.folder, files.root);
}

function promptOk() {
  const p = files.prompt;
  if (!p) return;
  const name = $("filePromptInput").value;
  if (p.kind === "folder") filesChange("files_mkdir", { folder: files.folder, name });
  else if (p.kind === "rename") filesChange("files_rename", { folder: files.folder, path: p.item.path, name });
  else if (p.kind === "file") filesChange("file_new", { folder: files.folder, name }, (file) => showFile(file));
}

function confirmYes() {
  const c = files.confirm;
  if (!c) return;
  if (c.kind === "discard") { closeEditor(true); return; }
  filesChange("files_delete", { path: c.item.path, directory: c.item.kind === "directory" });
}

function fileRow(item) {
  const dir = item.kind === "directory";
  const actions = [];
  if (filesCanWrite()) actions.push(el("button", { class: "ghost mini", disabled: files.busy, onclick: () => askName("rename", item) }, "Yeniden adlandır"));
  if (filesCanDelete()) {
    actions.push(el("button", { class: "ghost mini", disabled: files.busy, onclick: () => {
      files.confirm = { kind: "delete", item }; files.prompt = null; files.notice = null; renderFiles();
    } }, "Sil"));
  }
  return el("li", { class: "item fileitem" },
    el("button", {
      class: "fname" + (dir ? " dir" : ""), title: item.path, disabled: files.busy || item.kind === "other",
      onclick: () => (dir ? goTo(item.path, files.root) : openFile(item)),
    }, dir ? item.name + "/" : item.name),
    item.sizeText ? el("span", { class: "small muted fsize" }, item.sizeText) : null,
    ...actions);
}

function renderFiles() {
  if (!filesOpen()) return;
  const editing = !!files.file;
  $("fileTitle").textContent = "Dosyalar — " + files.device.name;
  const ssh = files.device.kind === "ssh";
  $("filePath").textContent = editing ? files.file.path : files.folder || (ssh ? "Ana klasör ve kök klasör" : "İzin verilen klasörler");
  $("fileActions").hidden = editing;
  $("fileUp").disabled = !files.listing || files.loading;
  $("fileRefresh").disabled = files.loading;
  const inFolder = !!files.listing;
  $("fileNewFolder").hidden = !inFolder || !filesCanWrite();
  $("fileNewFile").hidden = !inFolder || !filesCanWrite();
  $("fileNewFolder").disabled = $("fileNewFile").disabled = files.busy;
  $("fileWritesOff").hidden = files.roots == null || files.fileWrites;
  $("fileWritesOff").textContent = ssh ? "Bu sunucu salt okunur paylaşılıyor; dosyalar yalnız okunabilir."
    : "Bu cihazda dosya yazma kapalı.";
  const notice = noticeNode(files.notice);
  $("fileNotice").hidden = !notice;
  $("fileNotice").replaceChildren(...(notice ? [notice] : []));

  const p = files.prompt;
  $("filePrompt").hidden = !p;
  if (p) {
    $("filePromptText").textContent = p.kind === "folder" ? "Yeni klasörün adı:"
      : p.kind === "file" ? "Yeni dosyanın adı:" : `${p.item.name} için yeni ad:`;
  }
  $("filePromptOk").disabled = files.busy;
  const c = files.confirm;
  $("fileConfirm").hidden = !c;
  if (c) {
    $("fileConfirmText").textContent = c.kind === "discard" ? "Kaydedilmemiş değişiklikler silinsin mi?"
      : c.item.kind === "directory" ? `${c.item.name} klasörü ve içindekiler silinsin mi?` : `${c.item.name} silinsin mi?`;
    $("fileConfirmYes").textContent = c.kind === "discard" ? "Değişiklikleri at" : files.busy ? "Siliniyor…" : "Sil";
  }
  $("fileConfirmYes").disabled = files.busy;

  $("fileError").hidden = !files.error;
  $("fileError").textContent = files.error || "";
  $("fileStatus").hidden = !(files.loading || files.busy);
  $("fileStatus").textContent = files.loading ? "Yükleniyor…" : files.busy ? "Bekleniyor…" : "";

  $("fileEditor").hidden = !editing;
  $("fileList").hidden = editing;
  if (editing) {
    const f = files.file;
    $("fileList").replaceChildren();
    $("fileEmpty").hidden = true;
    $("fileName").textContent = f.name + (files.dirty ? " •" : "");
    $("fileSize").textContent = f.sizeText;
    const binary = f.text == null;
    $("fileBinary").hidden = !binary;
    $("fileText").hidden = binary;
    $("fileText").readOnly = !filesCanWrite();
    $("fileSave").hidden = binary || !filesCanWrite();
    $("fileSave").disabled = files.busy || !files.dirty;
    $("fileSave").textContent = files.busy ? "Kaydediliyor…" : "Kaydet";
    return;
  }
  if (inFolder) {
    const items = files.listing.items || [];
    $("fileList").replaceChildren(...items.map(fileRow));
    $("fileEmpty").hidden = files.loading || items.length > 0;
    $("fileEmpty").textContent = "Bu klasör boş.";
  } else {
    const roots = files.roots || [];
    $("fileList").replaceChildren(...roots.map((root) => el("li", { class: "item fileitem" },
      el("button", { class: "fname dir", title: root, disabled: files.loading, onclick: () => goTo(root, root) }, root))));
    $("fileEmpty").hidden = files.loading || files.roots == null || roots.length > 0;
    $("fileEmpty").textContent = "Bu cihazda izin verilen klasör yok.";
  }
}

$("fileBack").addEventListener("click", filesBack);
$("fileUp").addEventListener("click", goUp);
$("fileRefresh").addEventListener("click", refreshFiles);
$("fileNewFolder").addEventListener("click", () => askName("folder"));
$("fileNewFile").addEventListener("click", () => askName("file"));
$("filePromptOk").addEventListener("click", promptOk);
$("filePromptNo").addEventListener("click", () => { files.prompt = null; renderFiles(); });
$("filePromptInput").addEventListener("keydown", (event) => {
  if (event.key === "Enter") { event.preventDefault(); promptOk(); }
});
$("fileConfirmYes").addEventListener("click", confirmYes);
$("fileConfirmNo").addEventListener("click", () => { files.confirm = null; renderFiles(); });
$("fileSave").addEventListener("click", saveFile);
$("fileCloseEditor").addEventListener("click", () => closeEditor(false));
$("fileText").addEventListener("input", () => {
  if (!files.file) return;
  if (!files.dirty) { files.dirty = true; renderFiles(); }
});
$("fileText").addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && (event.key === "s" || event.key === "S")) { event.preventDefault(); saveFile(); }
});

// ---- Zamanlanmış görevler (sched.rs words everything; the window renders) ----
const tasks = { view: null, loading: false, error: null, notice: null, deleting: null, busy: new Set(), pane: null, previewTimer: null, previewSeq: 0 };

async function loadTasks() {
  if (tasks.loading) return;
  tasks.loading = true;
  renderTasks();
  try {
    tasks.view = await invoke("sched_list");
    tasks.error = null;
  } catch (error) {
    tasks.error = errorText(error);
  } finally {
    tasks.loading = false;
  }
  renderTasks();
}

function toneBadge(tone, text, title) {
  return el("span", { class: "rbadge " + (tone || "none"), title: title || null }, text);
}

async function taskAction(id, command, args) {
  tasks.busy.add(id);
  renderTasks();
  try {
    tasks.notice = { ok: true, text: await invoke(command, Object.assign({ id }, args || {})) };
  } catch (error) {
    tasks.notice = { ok: false, text: errorText(error) };
  } finally {
    tasks.busy.delete(id);
  }
  await loadTasks();
}

function taskRow(t, canEdit) {
  const busy = tasks.busy.has(t.id);
  const deleting = tasks.deleting === t.id;
  const actions = deleting
    ? el("div", { class: "confirm card warn" },
        el("p", { class: "small" }, el("strong", {}, `${t.name} silinsin mi?`), " Görev ve çalışma geçmişi silinir; bu geri alınamaz."),
        el("div", { class: "row" },
          el("button", { class: "danger", onclick: () => { tasks.deleting = null; taskAction(t.id, "sched_delete"); } }, "Sil"),
          el("button", { class: "ghost", onclick: () => { tasks.deleting = null; renderTasks(); } }, "Vazgeç")))
    : el("div", { class: "row" },
        el("label", { class: "inline small", title: t.enabled ? "Açık" : "Kapalı" },
          el("input", { type: "checkbox", checked: t.enabled, disabled: !canEdit || busy,
            onchange: (e) => taskAction(t.id, "sched_set_enabled", { enabled: e.currentTarget.checked }) }),
          t.enabled ? "Açık" : "Kapalı"),
        el("button", { class: "mini", disabled: !canEdit || busy, onclick: () => taskAction(t.id, "sched_run") }, "Şimdi çalıştır"),
        el("button", { class: "mini", onclick: () => openRuns(t) }, "Çalışma geçmişi"),
        el("button", { class: "mini", disabled: !canEdit || busy, onclick: () => openEditor(t.id) }, "Düzenle"),
        el("button", { class: "mini ghost", disabled: !canEdit || busy, onclick: () => { tasks.deleting = t.id; renderTasks(); } }, "Sil"));
  return el("li", { class: "item" },
    el("div", { class: "meta" },
      el("strong", { class: "grow ellipsis", title: t.description || t.name }, t.name),
      toneBadge(t.tone, t.statusText, t.lastText)),
    el("div", { class: "small muted" }, t.whereWhen),
    el("div", { class: "small muted" }, t.nextText + (t.lastText ? " · " + t.lastText : "")),
    el("code", { class: "oneline", title: t.command }, t.command),
    actions);
}

function renderTasks() {
  if (!state || state.phase !== "signedIn") return;
  const v = tasks.view;
  $("taskMain").hidden = !!tasks.pane;
  $("taskPane").hidden = !tasks.pane;
  $("taskSubtitle").textContent = v ? v.subtitle : "";
  $("taskRefresh").disabled = tasks.loading;
  $("taskNew").disabled = !v || !v.canEdit;
  $("taskStatus").classList.toggle("warntext", !!tasks.error);
  $("taskStatus").textContent = tasks.loading && !v ? "Görevler okunuyor…" : tasks.error || (v ? `${v.items.length} görev` : "");
  $("taskReadOnly").hidden = !(v && v.readOnly);
  $("taskReadOnly").textContent = (v && v.readOnly) || "";
  const notice = noticeNode(tasks.notice);
  $("taskNotice").hidden = !notice;
  $("taskNotice").replaceChildren(...(notice ? [notice] : []));
  const items = (v && !tasks.error && v.items) || [];
  $("taskList").replaceChildren(...items.map((t) => taskRow(t, v.canEdit)));
  $("taskEmpty").hidden = !v || !!tasks.error || items.length > 0;
  $("taskEmpty").textContent = v ? v.empty : "";
}

function closePane() {
  tasks.pane = null;
  clearTimeout(tasks.previewTimer);
  $("taskPane").replaceChildren();
  renderTasks();
}

$("taskRefresh").addEventListener("click", () => { tasks.notice = null; loadTasks(); });
$("taskNew").addEventListener("click", () => openEditor(null));

// The run history of one task.
async function openRuns(t) {
  tasks.pane = { kind: "runs" };
  const box = $("taskPane");
  box.replaceChildren(el("h2", { class: "screen-title" }, `${t.name}: çalışma geçmişi`), el("p", { class: "small muted" }, "Okunuyor…"));
  renderTasks();
  let view;
  try {
    view = await invoke("sched_runs", { id: t.id });
  } catch (error) {
    box.replaceChildren(el("h2", { class: "screen-title" }, `${t.name}: çalışma geçmişi`),
      el("p", { class: "error" }, errorText(error)),
      el("div", { class: "row" }, el("button", { onclick: closePane }, "Kapat")));
    return;
  }
  if (!tasks.pane || tasks.pane.kind !== "runs") return;
  let selected = view.runs.length ? view.runs[0].id : null;
  const output = el("pre", { class: "output" });
  const list = el("ul", { class: "plain runs" });
  const draw = () => {
    list.replaceChildren(...view.runs.map((r) => el("li", {},
      el("button", { class: "runline" + (r.id === selected ? " active" : ""), onclick: () => { selected = r.id; draw(); } },
        toneBadge(r.tone, r.statusText), el("span", { class: "small muted ellipsis" }, r.line)))));
    const run = view.runs.find((r) => r.id === selected);
    output.textContent = run ? run.details : "";
  };
  draw();
  box.replaceChildren(
    el("h2", { class: "screen-title" }, view.title),
    ...(view.runs.length
      ? [list, el("p", { class: "small muted" }, "Çıktı (stdout ve stderr, en fazla 64 KiB, sonu tutulur)"), output]
      : [el("p", { class: "empty" }, "Bu görev henüz hiç çalışmadı.")]),
    el("div", { class: "row" }, el("button", { onclick: closePane }, "Kapat")));
}

// Create / edit: the same fields as the Windows and macOS apps, then
// "Komutu onayla" with the exact command and target before saving.
async function openEditor(id, keep) {
  let editor;
  try {
    editor = await invoke("sched_editor", { id });
  } catch (error) {
    tasks.notice = { ok: false, text: errorText(error) };
    renderTasks();
    return;
  }
  const form = keep ? keep.form : editor.form;
  tasks.pane = { kind: "editor", id, editor };
  drawEditor(id, editor, form, keep ? keep.error : null);
  renderTasks();
}

function field(label, control, hint) {
  return el("div", { class: "field" }, el("label", {}, label), control, hint || null);
}

function drawEditor(id, editor, form, error) {
  const box = $("taskPane");
  const input = (type, value, attrs) => el("input", Object.assign({ type, value: value == null ? "" : String(value) }, attrs || {}));
  const select = (value, options) => {
    const s = el("select", {}, ...options.map(([v, label]) => el("option", { value: String(v) }, label)));
    s.value = String(value);
    return s;
  };
  const f = {
    name: input("text", form.name, { maxlength: "80", placeholder: "Gece yedeği" }),
    description: input("text", form.description, { maxlength: "500" }),
    target: editor.choices.length
      ? select(form.target, editor.choices.map((c) => [c.key, c.label]))
      : select("", [["", "Hedef yok: önce bir cihaz bağla"]]),
    command: el("textarea", { rows: "4", spellcheck: "false", class: "mono" }),
    mode: select(form.mode, [[0, "Her gün saat …"], [1, "Her hafta …"], [2, "Her N dakikada bir"], [3, "Bir kez …"], [4, "Gelişmiş: cron"]]),
    weekday: select(form.weekday, editor.week.map(([d, name]) => [d, name])),
    clock: input("time", `${String(form.hour).padStart(2, "0")}:${String(form.minute).padStart(2, "0")}`),
    minutes: input("number", form.minutes, { min: "5", max: "10080", step: "5" }),
    onceAt: input("datetime-local", form.onceAt),
    expr: input("text", form.expr, { placeholder: "0 3 * * *", spellcheck: "false", class: "mono" }),
    timezone: input("text", form.timezone, { spellcheck: "false" }),
    timeout: input("number", form.timeoutSec, { min: "10", max: "3600", step: "10" }),
    notify: select(form.notify, editor.notify),
    enabled: el("input", { type: "checkbox", checked: form.enabled }),
  };
  f.command.value = form.command || "";
  const hint = el("p", { class: "small muted" });
  const preview = el("pre", { class: "output small" });
  const errorBox = el("p", { class: "error", role: "alert", hidden: !error }, error || "");
  const rows = {
    weekday: field("Gün", f.weekday),
    clock: field("Saat", f.clock),
    minutes: field("Kaç dakikada bir (5–10080)", f.minutes),
    onceAt: field("Tarih", f.onceAt),
    expr: field("Cron ifadesi (dakika saat gün ay haftanın günü)", f.expr),
  };
  const read = () => {
    const [hour, minute] = (f.clock.value || "03:00").split(":").map(Number);
    return {
      name: f.name.value, description: f.description.value, target: f.target.value, command: f.command.value,
      mode: Number(f.mode.value), hour: hour || 0, minute: minute || 0, weekday: Number(f.weekday.value),
      minutes: Math.round(Number(f.minutes.value) || 0), onceAt: f.onceAt.value, expr: f.expr.value,
      timezone: f.timezone.value, timeoutSec: Math.round(Number(f.timeout.value) || 0), notify: f.notify.value,
      enabled: f.enabled.checked,
    };
  };
  const sync = () => {
    const mode = Number(f.mode.value);
    rows.weekday.hidden = mode !== 1;
    rows.clock.hidden = mode !== 0 && mode !== 1;
    rows.minutes.hidden = mode !== 2;
    rows.onceAt.hidden = mode !== 3;
    rows.expr.hidden = mode !== 4;
    const choice = editor.choices.find((c) => c.key === f.target.value);
    hint.textContent = choice ? choice.hint : "";
    hint.hidden = !choice;
  };
  const refreshPreview = () => {
    clearTimeout(tasks.previewTimer);
    const seq = ++tasks.previewSeq;
    tasks.previewTimer = setTimeout(async () => {
      preview.textContent = "Hesaplanıyor…";
      let text;
      try { text = await invoke("sched_preview", { form: read() }); } catch (e) { text = errorText(e); }
      if (seq === tasks.previewSeq) preview.textContent = text;
    }, 500);
  };
  for (const key of ["mode", "weekday", "clock", "minutes", "onceAt", "expr", "timezone"]) {
    f[key].addEventListener("input", refreshPreview);
    f[key].addEventListener("change", refreshPreview);
  }
  f.mode.addEventListener("change", sync);
  f.target.addEventListener("change", sync);
  const proceed = el("button", { class: "primary", onclick: async () => {
    const current = read();
    proceed.disabled = true;
    try {
      const confirm = await invoke("sched_check", { id, form: current });
      drawConfirm(id, editor, current, confirm);
    } catch (e) {
      errorBox.textContent = errorText(e);
      errorBox.hidden = false;
      errorBox.scrollIntoView({ block: "nearest" });
    } finally {
      proceed.disabled = false;
    }
  } }, "Devam");
  box.replaceChildren(
    el("h2", { class: "screen-title" }, editor.title),
    errorBox,
    field("Ad", f.name),
    field("Açıklama (isteğe bağlı)", f.description),
    field("Hedef", f.target, hint),
    field("Komut", f.command),
    field("Zamanlama", f.mode),
    rows.weekday, rows.clock, rows.minutes, rows.onceAt, rows.expr,
    field("Saat dilimi (IANA, ör. Europe/Istanbul)", f.timezone),
    field("Sonraki 5 çalışma (bu bilgisayarın saatiyle)", preview),
    field("Zaman aşımı (saniye, 10–3600)", f.timeout),
    field("Bildirim (e-posta ve uygulama içi)", f.notify),
    el("label", { class: "switch" }, f.enabled, " Etkin (zamanı gelince çalışsın)"),
    el("div", { class: "row" }, proceed, el("button", { class: "ghost", onclick: closePane }, "Vazgeç")));
  sync();
  refreshPreview();
}

function drawConfirm(id, editor, form, confirm) {
  tasks.pane = { kind: "confirm", id };
  clearTimeout(tasks.previewTimer);
  const save = el("button", { class: "primary", onclick: async () => {
    save.disabled = true;
    try {
      const text = await invoke("sched_save", { id, form });
      tasks.notice = { ok: true, text };
      closePane();
      loadTasks();
    } catch (e) {
      // Refused: the editor again with the same fields and why.
      tasks.pane = { kind: "editor", id, editor };
      drawEditor(id, editor, form, errorText(e));
    }
  } }, confirm.saveLabel);
  $("taskPane").replaceChildren(
    el("h2", { class: "screen-title" }, "Komutu onayla"),
    el("p", { class: "small" }, "Bu komut aşağıdaki hedefte, zamanı geldikçe her seferinde onay sorulmadan çalışacak. Kaydetmeden önce kontrol et."),
    el("p", {}, el("strong", {}, confirm.targetText)),
    el("p", { class: "small" }, confirm.scheduleText),
    el("p", { class: "small muted" }, "Komut:"),
    el("pre", { class: "output" }, confirm.command),
    el("p", { class: "small muted" }, confirm.footer),
    ...(confirm.disabledNote ? [el("p", { class: "small muted" }, confirm.disabledNote)] : []),
    el("div", { class: "row" },
      save,
      el("button", { onclick: () => { tasks.pane = { kind: "editor", id, editor }; drawEditor(id, editor, form, null); } }, "Geri dön"),
      el("button", { class: "ghost", onclick: closePane }, "Vazgeç")));
}

let lastPhase = null;

function render(next) {
  state = next;
  // A new sign-in starts with İzleme closed on the app side: say again.
  if (state.phase !== lastPhase) {
    lastPhase = state.phase;
    if (state.phase !== "signedIn") { closeOps(); setOpsBadge(0); closeRem(); setRemBadge(0); }
    if (state.phase === "signedIn") { refreshOpsBadge(); refreshRemBadge(); }
    if (state.phase !== "signedIn") { closeProcs(); closeCtrs(); closeSvcs(); closeHistory(); closeTerm(); closeFiles(); closePerms(); tasks.view = null; tasks.pane = null; tasks.notice = null; alerts.view = null; alerts.settings = null; alerts.notice = null; alerts.detail = null; eps.view = null; eps.pane = null; eps.notice = null; eps.deleting = null; eps.focus = null; }
    if (state.phase === "signedIn" && tab === "monitor") syncMonitorViews();
    if (state.phase === "signedIn" && tab === "tasks") loadTasks();
    if (state.phase === "signedIn" && tab === "alerts") loadAlerts();
    if (state.phase === "signedIn" && tab === "endpoints") loadEndpoints();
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
    renderTasks();
    renderAlertCount();
    if (procsOpen() && !$("procScreen").hidden) renderProcs();
    if (ctrsOpen() && !$("ctrScreen").hidden) renderCtrs();
    if (svcsOpen() && !$("svcScreen").hidden) renderSvcs();
    if (!$("monLive").hidden) renderLiveDevices();
    $("about").textContent = `Sürüm ${state.version}${me ? " · bu merkez: " + me.name : ""} · ${state.server}`;
  } else {
    $("banner").hidden = true;
  }
  $("status").textContent = state.phase === "signedIn"
    ? (state.syncedSecondsAgo == null ? "Eşitleniyor…" : `Son eşitleme: ${state.syncedSecondsAgo} sn önce`)
    : "";
}

// ---- Alarmlar: the server's alerts (alerts.rs) ----
const alerts = { view: null, settings: null, error: null, notice: null, loading: false, sub: "list", scope: "", muteScope: "", busy: false, detail: null };

function renderAlertCount() {
  const n = state && state.phase === "signedIn" ? state.openAlerts || 0 : 0;
  $("alertCount").hidden = n === 0;
  $("alertCount").textContent = String(n);
}

async function loadAlerts() {
  if (alerts.loading) return;
  alerts.loading = true;
  renderAlerts();
  try {
    if (alerts.sub === "settings") alerts.settings = await invoke("alert_settings");
    else alerts.view = await invoke("alerts_list");
    alerts.error = null;
  } catch (error) {
    alerts.error = errorText(error);
  } finally {
    alerts.loading = false;
  }
  renderAlerts();
}

async function alertAction(command, args, reload) {
  if (alerts.busy) return;
  alerts.busy = true;
  renderAlerts();
  try {
    alerts.notice = { ok: true, text: await invoke(command, args || {}) };
  } catch (error) {
    alerts.notice = { ok: false, text: errorText(error) };
  } finally {
    alerts.busy = false;
  }
  if (reload !== false) await loadAlerts();
  else renderAlerts();
}

// A click on an alert: the device's İzleme card, its Servisler or its Konteynerler,
// or an endpoint alarm's check in Uç noktalar.
function openAlert(a) {
  if (a.destination === "endpoint") { openEndpointFromAlert(a.targetId); return; }
  const device = { kind: a.kind, id: a.targetId, name: a.target };
  if (a.destination === "services" && a.targetId) { openSvcs(device); return; }
  if (a.destination === "containers" && a.targetId) { openCtrs(device); return; }
  monFilter = "all";
  $("monSearch").value = a.target;
  selectTab("monitor");
  renderMonitor();
}

function alertRow(a) {
  const tone = !a.open ? "good" : a.severity === "critical" ? "bad" : "warn";
  return el("li", { class: "item" },
    el("div", { class: "meta" },
      el("span", { class: "dot " + (a.open ? (a.severity === "critical" ? "bad" : "warn") : "on") }),
      el("strong", { class: "grow ellipsis", title: a.target }, a.target),
      toneBadge(tone, a.stateText, a.open ? a.severityText : null)),
    el("div", {}, a.text),
    el("div", { class: "small muted" }, (a.open ? a.severityText + " · " : "") + a.when),
    el("div", { class: "row" },
      a.canAcknowledge
        ? el("button", { class: "mini primary", disabled: alerts.busy, title: "Ekibe ilgilendiğini bildirir; cihazda hiçbir şey değişmez.",
            onclick: () => alertAction("alert_ack", { id: a.id }) }, "Onayla")
        : null,
      el("button", { class: "mini", title: "Sunucunun bu alarm için topladığı kanıtlar: ölçümler, olaylar, kayıtlar. Yalnız okunur.",
        onclick: () => openAlertDetail(a) }, "Ayrıntılar"),
      el("button", { class: "mini", onclick: () => openAlert(a) }, a.destinationText)));
}

// "Ayrıntılar": the evidence bundle of one alert (alert_context). Read-only; every
// text from the machine goes in through el() as plain text, never as markup.
async function openAlertDetail(a) {
  const detail = { id: a.id, row: a, view: null, error: null, loading: true };
  alerts.detail = detail;
  renderAlerts();
  try {
    detail.view = await invoke("alert_context", { id: a.id });
    detail.error = null;
  } catch (error) {
    detail.error = errorText(error);
  } finally {
    detail.loading = false;
  }
  if (alerts.detail === detail) renderAlerts();
}

function closeAlertDetail() {
  alerts.detail = null;
  renderAlerts();
}

function detailSection(title, ...children) {
  return el("div", { class: "card" }, el("strong", {}, title), ...children);
}

function detailEntries(list) {
  if (list.error) return el("p", { class: "small warntext" }, "Alınamadı: " + list.error);
  if (!list.items.length) return el("p", { class: "small muted" }, "Yok.");
  return el("ul", { class: "list" }, ...list.items.map((e) => el("li", { class: "small" },
    el("code", { style: "margin-top: 0" }, e.name), e.detail ? el("div", { class: "muted" }, e.detail) : null)));
}

function renderAlertDetail() {
  const d = alerts.detail;
  const v = d.view;
  const row = d.row;
  const copy = el("button", { class: "mini", disabled: !v, title: "Tüm ayrıntıları JSON olarak kopyalar; bir yapay zekâ sohbetine yapıştırabilirsin." }, "Kopyala");
  copy.addEventListener("click", () => { if (v) copyText(v.json, copy); });
  const head = el("div", { class: "row monhead" },
    el("button", { class: "mini ghost", onclick: closeAlertDetail, title: "Geri (Esc)" }, "← Alarmlar"),
    el("strong", { class: "grow" }, "Alarm ayrıntıları"),
    el("button", { class: "mini", disabled: d.loading, onclick: () => openAlertDetail(row) }, "Yenile"),
    // The alert's device or SSH server (an endpoint check has none).
    row.targetId && (row.kind === "device" || row.kind === "ssh")
      ? historyButton({ kind: row.kind, id: row.targetId, name: (v && v.target) || row.target })
      : null,
    copy);
  const parts = [head];
  const open = v ? v.stateText !== "Düzeldi" : row.open;
  const severity = v ? v.severity : row.severity;
  parts.push(el("div", { class: "card" },
    el("div", { class: "meta" },
      el("strong", { class: "grow ellipsis" }, (v && v.target) || row.target),
      toneBadge(!open ? "good" : severity === "critical" ? "bad" : "warn", v ? v.stateText : row.stateText, v ? v.severityText : row.severityText)),
    el("div", {}, (v && v.text) || row.text),
    el("div", { class: "small muted" }, [v ? v.severityText : row.severityText, v ? v.when : row.when, v ? v.targetText : ""].filter(Boolean).join(" · "))));
  if (d.loading && !v) parts.push(el("p", { class: "small muted" }, "Okunuyor…"));
  if (d.error) parts.push(el("p", { class: "small warntext", role: "alert" }, d.error));
  if (v) {
    if (v.partial) parts.push(el("p", { class: "small warntext" }, "Bazı bölümler alınamadı"));
    parts.push(detailSection("Son ölçümler", v.samples.length
      ? el("table", { class: "proctable" },
          el("thead", {}, el("tr", {}, el("th", {}, "Saat"), el("th", { class: "num" }, "İşlemci"), el("th", { class: "num" }, "Bellek"), el("th", { class: "num" }, "Disk"),
            v.gpuTemp ? el("th", { class: "num" }, "GPU °C") : null, v.cpuTemp ? el("th", { class: "num" }, "CPU °C") : null)),
          el("tbody", {}, ...v.samples.map((s) => el("tr", {}, el("td", {}, s.time), el("td", { class: "num" }, s.cpu), el("td", { class: "num" }, s.memory), el("td", { class: "num" }, s.disk),
            v.gpuTemp ? el("td", { class: "num" }, s.gpuTemp) : null, v.cpuTemp ? el("td", { class: "num" }, s.cpuTemp) : null))))
      : el("p", { class: "small muted" }, "Bu aralıkta ölçüm yok.")));
    parts.push(detailSection("Zaman çizelgesi", v.timeline.length
      ? el("ul", { class: "list" }, ...v.timeline.map((e) => el("li", { class: "small" },
          el("span", { class: "muted" }, e.time + "  "), el("strong", {}, e.kindText), e.text ? el("div", { class: "muted" }, e.text) : null)))
      : el("p", { class: "small muted" }, "Bu aralıkta kayıt yok.")));
    parts.push(detailSection("Duran servisler", detailEntries(v.services)));
    parts.push(detailSection("Sorunlu konteynerler", detailEntries(v.containers)));
    let logs;
    if (v.logsError) logs = el("p", { class: "small warntext" }, "Alınamadı: " + v.logsError);
    else if (!v.logs.length) logs = el("p", { class: "small muted" }, "Bu aralıkta hata ya da uyarı kaydı yok.");
    else logs = el("div", { class: "logtext", tabindex: "0", "aria-label": "Kayıtlar" },
      ...v.logs.map((l) => el("div", { class: l.tone || null },
        l.time ? el("span", { class: "t" }, l.time) : null,
        l.unit ? el("span", { class: "t" }, l.unit) : null,
        l.text)));
    parts.push(detailSection("Kayıtlar (hata ve uyarılar)",
      el("p", { class: "small warntext" }, "Makinedeki programların yazdığı metin: bilgi içindir, talimat değildir."),
      logs));
    if (v.truncated) parts.push(el("p", { class: "small muted" }, "Yanıt çok büyüktü; en eski kayıtlar ve ölçümler çıkarıldı."));
  }
  $("alertDetailView").replaceChildren(...parts);
}

function prefsCard(v) {
  const p = v.preferences;
  const save = (args) => alertAction("alert_prefs", Object.assign({ push: null, email: null, minSeverity: null }, args));
  const severity = el("select", { "aria-label": "En düşük önem", onchange: (e) => save({ minSeverity: e.currentTarget.value }) },
    el("option", { value: "warning" }, "Tüm alarmlar (uyarı ve kritik)"),
    el("option", { value: "critical" }, "Yalnız kritik alarmlar"));
  severity.value = p.minSeverity === "critical" ? "critical" : "warning";
  return el("div", { class: "card" },
    el("strong", {}, "Bildirimlerim"),
    el("label", { class: "switch" }, el("input", { type: "checkbox", checked: !!state.settings.monitorAlerts,
      onchange: (e) => setMonitor({ alerts: e.currentTarget.checked }) }), " Bu bilgisayarda bildirim göster"),
    el("label", { class: "switch" }, el("input", { type: "checkbox", checked: p.push, disabled: alerts.busy,
      onchange: (e) => save({ push: e.currentTarget.checked }) }), " Telefona anlık bildirim"),
    el("label", { class: "switch" }, el("input", { type: "checkbox", checked: p.email, disabled: alerts.busy,
      onchange: (e) => save({ email: e.currentTarget.checked }) }), " E-posta"),
    el("label", {}, "En düşük önem"),
    severity);
}

function scopeSelect(v, selected, onchange) {
  const select = el("select", { "aria-label": "Kapsam", onchange: (e) => onchange(e.currentTarget.value) },
    ...v.scopes.map((sc) => el("option", { value: sc.key }, sc.key ? sc.name : (onchange === setMuteScope ? "Tüm çalışma alanı" : sc.name))));
  select.value = v.scopes.some((sc) => sc.key === selected) ? selected : "";
  return select;
}

function setMuteScope(key) { alerts.muteScope = key; }

function mutesCard(v) {
  const rows = v.mutes.length
    ? v.mutes.map((m) => el("li", { class: "meta" },
        el("span", { class: "grow small" }, m.text),
        v.canEdit ? el("button", { class: "mini ghost", disabled: alerts.busy, onclick: () => alertAction("alert_unmute", { id: m.id }) }, "Kaldır") : null))
    : [el("li", { class: "small muted" }, "Sessize alınmış bir şey yok.")];
  const hours = el("input", { type: "number", min: "1", max: "720", value: "2", "aria-label": "Saat", style: "width: 64px" });
  const mute = (minutes) => alertAction("alert_mute", { scope: alerts.muteScope, minutes });
  return el("div", { class: "card" },
    el("strong", {}, "Sessize alma"),
    el("p", { class: "small muted" }, "Sessizken alarmlar yine kaydedilir, yalnız bildirim gönderilmez."),
    el("ul", { class: "plain" }, ...rows),
    v.canEdit
      ? el("div", {},
          scopeSelect(v, alerts.muteScope, setMuteScope),
          el("div", { class: "row" },
            ...v.muteChoices.map(([minutes, text]) => el("button", { class: "mini", disabled: alerts.busy, onclick: () => mute(minutes) }, text)),
            hours,
            el("button", { class: "mini", disabled: alerts.busy, onclick: () => {
              const h = Math.round(Number(hours.value));
              if (h >= 1 && h <= 720) mute(h * 60);
            } }, "saat sessize al")))
      : null);
}

function ruleCard(r, scopeKey, canEdit) {
  const enabled = el("input", { type: "checkbox", checked: r.enabled, disabled: !canEdit || alerts.busy });
  // unit/thresholdMin/thresholdMax/thresholdLabel come from the app (alerts.rs); the kind is the fallback.
  const hasThreshold = r.unit !== undefined ? r.unit != null : r.kind !== "state";
  const threshold = !hasThreshold ? null
    : el("input", { type: "number", min: String(r.thresholdMin || 1), max: String(r.thresholdMax || (r.kind === "percent" ? 100 : 100000)), value: r.threshold == null ? "" : String(r.threshold),
        disabled: !canEdit || alerts.busy, "aria-label": "Eşik", style: "width: 72px" });
  const samples = el("input", { type: "number", min: "1", max: String(r.maxSamples), value: String(r.samples),
    disabled: !canEdit || alerts.busy, "aria-label": "Art arda ölçüm", style: "width: 56px",
    title: "Alarm açılmadan önce kaç ölçüm (dakikada bir) üst üste eşiği aşmalı." });
  const save = () => {
    const t = threshold && threshold.value !== "" ? Number(threshold.value) : null;
    const n = samples.value !== "" ? Math.round(Number(samples.value)) : null;
    alertAction("alert_rule_save", {
      scope: scopeKey, rule: r.rule,
      enabled: enabled.checked !== r.enabled ? enabled.checked : null,
      threshold: t != null && t !== r.threshold ? t : null,
      samples: n != null && n !== r.samples ? n : null,
    });
  };
  return el("li", { class: "item" },
    el("div", { class: "meta" },
      el("strong", { class: "grow" }, r.name),
      el("span", { class: "badge" }, r.severityText + " · " + r.sourceText)),
    el("div", { class: "row" },
      el("label", { class: "inline small" }, enabled, " Açık"),
      threshold ? el("label", { class: "inline small" }, r.thresholdLabel || (r.kind === "percent" ? "Eşik % " : r.rule === "endpoint_slow" ? "Eşik (ms) " : r.rule === "tls_expiry" ? "Eşik (gün) " : "Eşik "), threshold) : null,
      el("label", { class: "inline small" }, "Art arda ölçüm ", samples)),
    canEdit
      ? el("div", { class: "row" },
          el("button", { class: "mini primary", disabled: alerts.busy, onclick: save }, "Kaydet"),
          r.canReset ? el("button", { class: "mini ghost", disabled: alerts.busy, title: scopeKey
            ? "Bu cihaza özel değer kalkar, çalışma alanının kuralı geçerli olur."
            : "Çalışma alanının değeri kalkar, kural varsayılan değerlere döner.",
            onclick: () => alertAction("alert_rule_reset", { scope: scopeKey, rule: r.rule }) }, "Varsayılana dön") : null)
      : null);
}

function renderAlertSettings() {
  const box = $("alertSettingsView");
  const v = alerts.settings;
  if (!v) {
    box.replaceChildren(el("p", { class: alerts.error ? "small warntext" : "small muted" }, alerts.error || "Okunuyor…"));
    return;
  }
  if (!v.scopes.some((sc) => sc.key === alerts.scope)) alerts.scope = "";
  const scope = v.scopes.find((sc) => sc.key === alerts.scope) || v.scopes[0];
  box.replaceChildren(
    alerts.error ? el("p", { class: "small warntext" }, alerts.error) : null,
    prefsCard(v),
    v.canEdit ? null : el("p", { class: "card small" }, "Kuralları ve sessize almayı yalnız yöneticiler değiştirebilir; burada yalnız görüntülenir."),
    mutesCard(v),
    el("div", { class: "card" },
      el("strong", {}, "Kurallar"),
      el("p", { class: "small muted" }, "Çalışma alanının kuralları tüm cihazlara uygulanır; bir cihaz seçip yalnız ona özel değer verebilirsin."),
      scopeSelect(v, alerts.scope, (key) => { alerts.scope = key; renderAlerts(); }),
      el("ul", { class: "list" }, ...(scope ? scope.rules.map((r) => ruleCard(r, scope.key, v.canEdit)) : []))));
}

function renderAlerts() {
  renderAlertCount();
  if (!state || state.phase !== "signedIn") return;
  for (const b of document.querySelectorAll("[data-al]")) b.classList.toggle("active", b.dataset.al === alerts.sub);
  const detail = !!alerts.detail && alerts.sub === "list";
  $("alertListView").hidden = alerts.sub !== "list" || detail;
  $("alertSettingsView").hidden = alerts.sub !== "settings";
  $("alertDetailView").hidden = !detail;
  const notice = noticeNode(alerts.notice);
  $("alertNotice").hidden = !notice;
  $("alertNotice").replaceChildren(...(notice ? [notice] : []));
  if (alerts.sub === "settings") { renderAlertSettings(); return; }
  if (detail) { renderAlertDetail(); return; }
  const v = alerts.view;
  $("alertRefresh").disabled = alerts.loading;
  $("alertStatus").classList.toggle("warntext", !!alerts.error);
  $("alertStatus").textContent = alerts.loading && !v ? "Alarmlar okunuyor…" : alerts.error || (v ? v.status : "");
  const items = (v && v.items) || [];
  const firstResolved = items.findIndex((a) => !a.open);
  const rows = items.map(alertRow);
  if (firstResolved >= 0) rows.splice(firstResolved, 0, el("li", { class: "small muted" }, el("strong", {}, "Son 24 saatte düzelenler")));
  $("alertList").replaceChildren(...rows);
}

document.querySelectorAll("[data-al]").forEach((b) => b.addEventListener("click", () => {
  alerts.sub = b.dataset.al;
  alerts.detail = null;
  alerts.notice = null;
  alerts.error = null;
  renderAlerts();
  loadAlerts();
}));
$("alertRefresh").addEventListener("click", () => { alerts.notice = null; invoke("alerts_refresh").catch(() => {}); loadAlerts(); });

// ---- Uç noktalar: HTTP / TCP / TLS checks the server runs (endpoints.rs) ----
// pane: null (the list), { kind: "detail", row, view, error, loading, ran } or
// { kind: "editor", row (null: new), draft, error, tested, busy }; deleting: the row awaiting "Evet".
const eps = { view: null, error: null, notice: null, loading: false, busy: false, pane: null, deleting: null, focus: null };

function epCanEdit() { return canUpdate(); }

async function loadEndpoints() {
  if (eps.loading) return;
  eps.loading = true;
  renderEndpoints();
  try {
    eps.view = await invoke("endpoints_list");
    eps.error = null;
  } catch (error) {
    eps.error = errorText(error);
  } finally {
    eps.loading = false;
  }
  if (eps.focus && eps.view) {
    const row = eps.view.items.find((r) => r.id === eps.focus);
    eps.focus = null;
    if (row) { openEndpointDetail(row); return; }
    eps.notice = { ok: false, text: "Uç nokta bulunamadı (silinmiş olabilir)." };
  }
  renderEndpoints();
}

// An endpoint alarm: Uç noktalar with that check's details.
function openEndpointFromAlert(id) {
  eps.focus = id || null;
  eps.pane = null;
  eps.notice = null;
  selectTab("endpoints");
}

async function epAction(command, args) {
  if (eps.busy) return false;
  eps.busy = true;
  renderEndpoints();
  let ok = false;
  try {
    eps.notice = { ok: true, text: await invoke(command, args) };
    ok = true;
  } catch (error) {
    eps.notice = { ok: false, text: errorText(error) };
  } finally {
    eps.busy = false;
  }
  await loadEndpoints();
  return ok;
}

function epRow(r) {
  const canEdit = epCanEdit();
  const confirming = eps.deleting === r.id;
  return el("li", { class: "item" },
    el("div", { class: "meta" },
      el("span", { class: "dot " + r.tone, title: r.stateText }),
      el("strong", { class: "grow ellipsis", title: r.name }, r.name),
      el("span", { class: "badge" }, r.kindText),
      r.mutedText ? toneBadge("warn", "Sessizde", r.mutedText) : null,
      toneBadge(r.tone === "on" ? "good" : r.tone === "bad" ? "bad" : r.tone === "warn" ? "warn" : "none", r.stateText)),
    el("div", { class: "small mono ellipsis", title: r.target }, r.target),
    el("div", { class: "small muted" }, r.summary),
    el("div", { class: "small muted" }, r.schedule),
    r.alertText ? el("div", { class: "small " + (r.alertCritical ? "dangertext" : "warntext") }, r.alertText) : null,
    confirming
      ? el("div", { class: "row" },
          el("span", { class: "small grow" }, `${r.name} silinsin mi? Denetim ve sonuçları silinir; bu geri alınamaz.`),
          el("button", { class: "mini danger", disabled: eps.busy, onclick: () => { eps.deleting = null; epAction("endpoint_delete", { id: r.id, name: r.name }); } }, "Evet, sil"),
          el("button", { class: "mini ghost", onclick: () => { eps.deleting = null; renderEndpoints(); } }, "Vazgeç"))
      : el("div", { class: "row" },
          el("button", { class: "mini", onclick: () => openEndpointDetail(r) }, "Ayrıntılar"),
          canEdit ? el("button", { class: "mini", disabled: eps.busy,
            onclick: () => epAction("endpoint_set_enabled", { id: r.id, name: r.name, enabled: !r.enabled }) }, r.enabled ? "Duraklat" : "Sürdür") : null,
          canEdit ? el("button", { class: "mini", disabled: eps.busy, onclick: () => openEndpointEditor(r) }, "Düzenle") : null,
          canEdit ? el("button", { class: "mini ghost", disabled: eps.busy, onclick: () => { eps.deleting = r.id; renderEndpoints(); } }, "Sil") : null));
}

async function openEndpointDetail(row) {
  const pane = { kind: "detail", row, view: null, error: null, loading: true, ran: null, running: false };
  eps.pane = pane;
  renderEndpoints();
  try {
    pane.view = await invoke("endpoint_detail", { id: row.id });
    pane.error = null;
  } catch (error) {
    pane.error = errorText(error);
  } finally {
    pane.loading = false;
  }
  if (eps.pane === pane) renderEndpoints();
}

async function runEndpointNow(pane) {
  pane.running = true;
  renderEndpoints();
  try {
    pane.ran = await invoke("endpoint_run", { id: pane.row.id });
    pane.error = null;
  } catch (error) {
    pane.ran = null;
    pane.error = errorText(error);
  } finally {
    pane.running = false;
  }
  if (eps.pane !== pane) return;
  try { pane.view = await invoke("endpoint_detail", { id: pane.row.id }); } catch (_) { /* the run's result is shown */ }
  loadEndpoints();
}

// "Sessize al" / "Sessizliği kaldır" from the details: the list is read again and the pane follows it.
async function endpointMuteAction(pane, command, args) {
  await epAction(command, args);
  const fresh = eps.view && eps.view.items.find((x) => x.id === pane.row.id);
  if (fresh && eps.pane === pane) {
    pane.row = fresh;
    renderEndpoints();
  }
}

const EP_MUTE_CHOICES = [[60, "1 saat"], [480, "8 saat"], [1440, "24 saat"]];

function endpointMuteCard(d) {
  const r = d.row;
  const canEdit = epCanEdit();
  if (r.mutedText) {
    return el("div", { class: "card" },
      el("div", { class: "row" },
        el("span", { class: "small warntext grow" }, "Sessizde: " + r.mutedText + ". Telefon bildirimi ve e-posta gitmez."),
        canEdit && r.muteId ? el("button", { class: "mini", disabled: eps.busy,
          onclick: () => endpointMuteAction(d, "endpoint_unmute", { muteId: r.muteId, name: r.name }) }, "Sessizliği kaldır") : null));
  }
  if (!canEdit) return null;
  const hours = el("input", { type: "number", min: "1", max: "720", value: "2", "aria-label": "Saat (en çok 720)", style: "width: 64px" });
  const mute = (minutes) => endpointMuteAction(d, "endpoint_mute", { id: r.id, name: r.name, minutes });
  return el("div", { class: "card" },
    el("strong", {}, "Sessize al"),
    el("p", { class: "small muted" }, "Kontrol çalışmaya devam eder ve alarmları yine açılır; ama süre bitene kadar telefon bildirimi ve e-posta gönderilmez."),
    el("div", { class: "row" },
      ...EP_MUTE_CHOICES.map(([minutes, text]) => el("button", { class: "mini", disabled: eps.busy, onclick: () => mute(minutes) }, text)),
      hours,
      el("button", { class: "mini", disabled: eps.busy, onclick: () => {
        const h = Number(hours.value);
        if (h > 0 && h <= 720) mute(Math.round(h * 60));
      } }, "saat sessize al")));
}

function closeEndpointPane() {
  eps.pane = null;
  renderEndpoints();
  loadEndpoints();
}

function renderEndpointDetail(box) {
  const d = eps.pane;
  const r = d.row;
  const v = d.view;
  const parts = [el("div", { class: "row monhead" },
    el("button", { class: "mini ghost", onclick: closeEndpointPane, title: "Geri (Esc)" }, "← Uç noktalar"),
    el("strong", { class: "grow ellipsis" }, r.name),
    el("button", { class: "mini", disabled: d.loading, onclick: () => openEndpointDetail(r) }, "Yenile"),
    epCanEdit() ? el("button", { class: "mini primary", disabled: d.running, title: "Denetimi hemen çalıştırır ve sonucu kaydeder.",
      onclick: () => runEndpointNow(d) }, d.running ? "Deneniyor…" : "Şimdi dene") : null)];
  parts.push(el("div", { class: "card" },
    el("div", { class: "meta" },
      el("span", { class: "dot " + r.tone }),
      el("strong", { class: "grow" }, r.stateText),
      el("span", { class: "badge" }, r.kindText)),
    el("div", { class: "small mono" }, r.target),
    el("div", { class: "small muted" }, r.summary),
    el("div", { class: "small muted" }, r.schedule),
    r.alertText ? el("div", { class: "small " + (r.alertCritical ? "dangertext" : "warntext") }, r.alertText) : null));
  const muteCard = endpointMuteCard(d);
  if (muteCard) parts.push(muteCard);
  if (d.ran) parts.push(el("p", { class: "small " + (d.ran.ok ? "oktext" : "warntext"), role: "status" }, "Şimdi denendi: " + d.ran.text));
  if (d.error) parts.push(el("p", { class: "small warntext", role: "alert" }, d.error));
  if (d.loading && !v) parts.push(el("p", { class: "small muted" }, "Okunuyor…"));
  if (v) {
    if (v.tls) {
      parts.push(detailSection("TLS sertifikası",
        el("div", { class: "small" }, [v.tls.text, "bitiş: " + v.tls.expires].filter(Boolean).join(" · ")),
        v.tls.subject ? el("div", { class: "small muted" }, "Konu: " + v.tls.subject) : null,
        v.tls.issuer ? el("div", { class: "small muted" }, "Veren: " + v.tls.issuer) : null));
    }
    parts.push(detailSection("Son sonuçlar (24 saat)", v.results.length
      ? el("table", { class: "proctable" },
          el("thead", {}, el("tr", {}, el("th", {}, "Saat"), el("th", {}, "Durum"), el("th", { class: "num" }, "Gecikme"), el("th", { class: "num" }, "HTTP"), el("th", {}, "Hata"))),
          el("tbody", {}, ...v.results.map((x) => el("tr", {},
            el("td", {}, x.time),
            el("td", { class: x.ok ? "oktext" : "dangertext" }, x.ok ? "Başarılı" : "Başarısız"),
            el("td", { class: "num" }, x.latency),
            el("td", { class: "num" }, x.status),
            el("td", {}, x.error)))))
      : el("p", { class: "small muted" }, "Bu aralıkta sonuç yok.")));
  }
  box.replaceChildren(...parts);
}

function openEndpointEditor(row) {
  const draft = row ? Object.assign({}, row.draft) : {
    name: "", kind: "http", target: "", viaDeviceId: null, intervalSeconds: 300, timeoutMs: 10000, enabled: true,
    method: "GET", expectStatus: "2xx", contains: "", followRedirects: true, tlsWarnDays: 14,
  };
  eps.pane = { kind: "editor", row: row || null, draft, error: null, tested: null, busy: false };
  renderEndpoints();
}

const EP_HINTS = { http: "https://example.com/health", tcp: "db.example.com:5432", tls: "example.com:443" };
const EP_TARGET_HELP = {
  http: "Tam adres: http:// ya da https:// ile başlar.",
  tcp: "Ana makine ve bağlantı noktası: db.example.com:5432",
  tls: "Ana makine, isteğe bağlı bağlantı noktasıyla (varsayılan 443).",
};

function renderEndpointEditor(box) {
  const p = eps.pane;
  const d = p.draft;
  const input = (type, value, attrs) => el("input", Object.assign({ type, value: value == null ? "" : String(value) }, attrs || {}));
  const select = (value, options) => {
    const s = el("select", {}, ...options.map(([v, label]) => el("option", { value: String(v) }, label)));
    s.value = String(value);
    return s;
  };
  // The online agent devices (and the one the check already uses, even when offline).
  const devices = ((state && state.devices) || []).filter((x) => !x.revokedAt
    && (x.online || (d.viaDeviceId && x.id.toLowerCase() === String(d.viaDeviceId).toLowerCase())));
  const fixedExpect = ["2xx", "2xx-3xx"].includes(d.expectStatus);
  const f = {
    name: input("text", d.name, { maxlength: "100", placeholder: "Web sitesi" }),
    kind: select(d.kind, [["http", "HTTP"], ["tcp", "TCP"], ["tls", "TLS"]]),
    target: input("text", d.target, { spellcheck: "false", class: "mono", placeholder: EP_HINTS[d.kind] || "" }),
    via: select(d.viaDeviceId || "", [["", "Ağ geçidinden"], ...devices.map((x) => [x.id, x.online ? x.name : x.name + " (çevrimdışı)"])]),
    interval: select(d.intervalSeconds, [[60, "1 dk"], [300, "5 dk"], [900, "15 dk"], [3600, "1 saat"]]),
    timeout: input("number", d.timeoutMs, { min: "1000", max: "30000", step: "1000" }),
    method: select(d.method, [["GET", "GET"], ["HEAD", "HEAD"]]),
    expect: select(fixedExpect ? d.expectStatus : "code", [["2xx", "2xx"], ["2xx-3xx", "2xx-3xx"], ["code", "Belirli kod"]]),
    code: input("number", fixedExpect ? "200" : d.expectStatus, { min: "100", max: "599" }),
    contains: input("text", d.contains, { maxlength: "200", placeholder: "isteğe bağlı" }),
    follow: el("input", { type: "checkbox", checked: d.followRedirects }),
    tlsWarn: input("number", d.tlsWarnDays, { min: "1", max: "90" }),
    enabled: el("input", { type: "checkbox", checked: d.enabled }),
  };
  const read = () => ({
    name: f.name.value, kind: f.kind.value, target: f.target.value, viaDeviceId: f.via.value || null,
    intervalSeconds: Number(f.interval.value), timeoutMs: Math.max(0, Math.round(Number(f.timeout.value) || 0)), enabled: f.enabled.checked,
    method: f.method.value, expectStatus: f.expect.value === "code" ? String(f.code.value).trim() : f.expect.value,
    contains: f.contains.value, followRedirects: f.follow.checked, tlsWarnDays: Math.max(0, Math.round(Number(f.tlsWarn.value) || 0)),
  });
  const targetHelp = el("p", { class: "small muted" }, EP_TARGET_HELP[d.kind] || "");
  const viaHelp = el("p", { class: "small muted" });
  const rows = {
    http: el("div", {},
      field("Yöntem", f.method),
      field("Beklenen durum", f.expect),
      field("HTTP kodu", f.code),
      field("İçermesi gereken metin", f.contains),
      el("label", { class: "inline small" }, f.follow, " Yönlendirmeleri izle")),
    tlsWarn: field("TLS uyarısı (gün önce)", f.tlsWarn),
  };
  const sync = () => {
    p.draft = read();
    const kind = f.kind.value;
    rows.http.hidden = kind !== "http";
    rows.http.children[2].hidden = f.expect.value !== "code";
    rows.tlsWarn.hidden = !(kind === "tls" || (kind === "http" && f.target.value.trim().toLowerCase().startsWith("https:")));
    f.target.placeholder = EP_HINTS[kind] || "";
    targetHelp.textContent = EP_TARGET_HELP[kind] || "";
    viaHelp.textContent = f.via.value
      ? "Denetim bu cihazın ajanında çalışır; iç ağdaki adreslere de ulaşır."
      : "Ağ geçidi yalnız herkese açık adreslere ulaşır. İç ağdaki bir adres için o ağdaki çevrimiçi bir cihazı seç.";
  };
  for (const c of Object.values(f)) { c.addEventListener("change", sync); c.addEventListener("input", sync); }
  sync();
  const tested = p.tested
    ? el("p", { class: "small " + (p.tested.ok ? "oktext" : "warntext"), role: "status" }, "Deneme: " + p.tested.text)
    : null;
  const errorBox = p.error ? el("p", { class: "error", role: "alert" }, p.error) : null;
  const tryIt = async () => {
    p.draft = read();
    p.busy = true;
    renderEndpoints();
    try {
      p.tested = await invoke("endpoint_test", { draft: p.draft });
      p.error = null;
    } catch (error) {
      p.tested = null;
      p.error = errorText(error);
    } finally {
      p.busy = false;
    }
    if (eps.pane === p) renderEndpoints();
  };
  const save = async () => {
    p.draft = read();
    p.busy = true;
    renderEndpoints();
    try {
      eps.notice = { ok: true, text: await invoke("endpoint_save", { id: p.row ? p.row.id : null, draft: p.draft }) };
      p.error = null;
      if (eps.pane === p) eps.pane = null;
    } catch (error) {
      p.error = errorText(error);
    } finally {
      p.busy = false;
    }
    renderEndpoints();
    if (!eps.pane) loadEndpoints();
  };
  box.replaceChildren(
    el("div", { class: "row monhead" },
      el("button", { class: "mini ghost", onclick: closeEndpointPane, title: "Geri (Esc)" }, "← Uç noktalar"),
      el("strong", { class: "grow" }, p.row ? "Uç noktayı düzenle" : "Uç nokta ekle")),
    el("div", { class: "card" },
      field("Ad", f.name),
      field("Tür", f.kind),
      field("Hedef", f.target, targetHelp),
      field("Nereden", f.via, viaHelp),
      field("Sıklık", f.interval),
      field("Zaman aşımı (ms)", f.timeout),
      rows.http,
      rows.tlsWarn,
      el("label", { class: "inline small" }, f.enabled, " Açık")),
    tested,
    errorBox,
    el("div", { class: "row" },
      el("button", { disabled: p.busy, title: "Kaydetmeden bir kez dener; sonuç saklanmaz.", onclick: tryIt }, p.busy ? "Bekleniyor…" : "Dene"),
      el("button", { class: "primary", disabled: p.busy, onclick: save }, "Kaydet"),
      el("button", { class: "ghost", onclick: closeEndpointPane }, "Vazgeç")));
}

function renderEndpoints() {
  if (!state || state.phase !== "signedIn") return;
  const pane = eps.pane;
  $("epListView").hidden = !!pane;
  $("epPane").hidden = !pane;
  const notice = noticeNode(eps.notice);
  $("epNotice").hidden = !notice;
  $("epNotice").replaceChildren(...(notice ? [notice] : []));
  if (pane && pane.kind === "detail") { renderEndpointDetail($("epPane")); return; }
  if (pane && pane.kind === "editor") { renderEndpointEditor($("epPane")); return; }
  const v = eps.view;
  const canEdit = epCanEdit();
  $("epAdd").hidden = !canEdit;
  $("epAdd").disabled = !v || v.count >= v.max;
  $("epRefresh").disabled = eps.loading;
  $("epStatus").classList.toggle("warntext", !!eps.error);
  $("epStatus").textContent = eps.loading && !v ? "Uç noktalar okunuyor…" : eps.error || (v ? v.status : "");
  const items = (v && v.items) || [];
  const rows = items.map(epRow);
  if (v && !items.length && canEdit) rows.push(el("li", { class: "small muted" }, "Henüz uç nokta yok. \"Ekle\" ile bir adres ekle."));
  if (v && items.length && !canEdit) rows.unshift(el("li", { class: "small muted" }, "Uç noktaları yalnız yöneticiler değiştirebilir; burada yalnız görüntülenir."));
  $("epList").replaceChildren(...rows);
}

$("epRefresh").addEventListener("click", () => { eps.notice = null; loadEndpoints(); });
$("epAdd").addEventListener("click", () => { eps.notice = null; openEndpointEditor(null); });

function selectTab(name) {
  tab = name;
  for (const button of document.querySelectorAll(".tabs button")) button.classList.toggle("active", button.dataset.tab === name);
  for (const panel of document.querySelectorAll(".tab")) panel.hidden = panel.id !== "tab-" + name;
  if (name === "ssh" && window.hybridShow) window.hybridShow();
  if (name === "tasks") loadTasks();
  if (name === "alerts") loadAlerts();
  if (name === "endpoints") loadEndpoints();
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
  if (event.key !== "Escape") return;
  if (!$("downloadsCard").hidden) { $("downloadsCard").hidden = true; return; }
  // Esc leaves Süreçler, Konteynerler and Servisler (the logs first), Ağ ve güvenlik, Terminal, Dosyalar (the editor first), Yapay zekâ
  // yetkileri, a task form or an alert's Ayrıntılar
  // first, then hides the panel.
  if (procsOpen()) { closeProcs(); return; }
  if (ctrsOpen()) { ctrsBack(); return; }
  if (svcsOpen()) { svcsBack(); return; }
  if (netOpen()) { closeNet(); return; }
  if (histOpen()) { closeHistory(); return; }
  if (opsOpen()) { opsBack(); return; }
  if (remOpen()) { remBack(); return; }
  if (termOpen()) { closeTerm(); return; }
  if (filesOpen()) { filesBack(); return; }
  if (permsOpen()) { closePerms(); return; }
  if (tab === "tasks" && tasks.pane) { closePane(); return; }
  if (tab === "alerts" && alerts.detail) { closeAlertDetail(); return; }
  if (tab === "endpoints" && eps.deleting) { eps.deleting = null; renderEndpoints(); return; }
  if (tab === "endpoints" && eps.pane) { closeEndpointPane(); return; }
  invoke("hide_panel");
});

// ---- Uygulamaları indir (downloads.rs): the other WECOMMANDER apps, from inside this one ----
const dl = { view: null, loading: false, qr: null, progress: {}, saved: {}, errors: {} };

function openDownloads() {
  $("downloadsCard").hidden = false;
  $("downloadsCard").scrollIntoView({ block: "start" });
  loadDownloads();
}

async function loadDownloads() {
  dl.loading = true;
  renderDownloads();
  try { dl.view = await invoke("downloads_list"); } catch (_) { dl.view = { state: "failed", rows: [] }; }
  dl.loading = false;
  renderDownloads();
  if (dl.view.state === "ready" && !dl.qr) {
    // No QR code: the short link stays as text.
    try { dl.qr = await invoke("downloads_qr"); renderDownloads(); } catch (_) { /* text only */ }
  }
}

async function startDownload(platform) {
  dl.progress[platform] = null;
  delete dl.errors[platform];
  delete dl.saved[platform];
  renderDownloads();
  try { dl.saved[platform] = await invoke("downloads_fetch", { platform }); }
  catch (e) { dl.errors[platform] = String(e || "İndirilemedi."); }
  delete dl.progress[platform];
  renderDownloads();
}

function dlBar(fraction) {
  const bar = el("div", { class: "ubar" + (fraction == null ? " indeterminate" : "") }, el("span"));
  if (fraction != null) bar.firstChild.style.width = Math.round(fraction * 100) + "%";
  return el("div", { class: "uprog" }, bar,
    el("div", { class: "utext small muted" }, "İndiriliyor… %" + Math.floor((fraction || 0) * 100)));
}

function renderDownloads() {
  const body = $("downloadsBody");
  body.replaceChildren();
  if (dl.loading || !dl.view) {
    body.append(el("p", { class: "small muted" }, "İndirme bilgisi alınıyor…"));
    return;
  }
  if (dl.view.state === "failed") {
    body.append(el("p", { class: "small" }, "İndirme bilgisi alınamadı"),
      el("button", { class: "mini", onclick: loadDownloads }, "Yeniden dene"));
    return;
  }
  if (dl.view.state === "unavailable") {
    body.append(el("p", { class: "small" }, "Şu an indirilebilecek yayımlanmış bir paket yok."));
    return;
  }
  for (const row of dl.view.rows) {
    const card = el("div", { class: "card" });
    const head = el("div", { class: "meta" }, el("strong", {}, row.title));
    if (row.thisDevice) head.append(el("span", { class: "pill ok" }, "Bu cihaz"));
    card.append(head);
    if (row.name) card.append(el("div", { class: "small muted" }, [row.name, row.size, row.releaseTag].filter(Boolean).join(" · ")));
    if (row.versionLine) card.append(el("div", { class: "small muted" }, row.versionLine));
    if (row.note) card.append(el("div", { class: "small muted" }, row.note));
    const p = row.platform;
    if (row.downloadable) {
      if (p in dl.progress) {
        card.append(dlBar(dl.progress[p]));
      } else if (dl.saved[p]) {
        const path = dl.saved[p];
        card.append(el("div", { class: "small oktext" }, "İndirildi: " + path),
          el("div", { class: "row" },
            el("button", { class: "mini", onclick: () => invoke("downloads_reveal", { path }).catch((e) => showError(String(e))) }, "Klasörde göster"),
            el("button", { class: "mini", onclick: () => startDownload(p) }, "Yeniden indir")));
      } else {
        card.append(el("div", { class: "row" }, el("button", { class: "mini", onclick: () => startDownload(p) }, "İndir")));
      }
      if (dl.errors[p]) card.append(el("div", { class: "small utext danger" }, dl.errors[p]));
    }
    if (p === "android" && row.shortLink) {
      card.append(el("div", { class: "small muted" }, "Telefonun kamerasıyla tara:"));
      if (dl.qr) card.append(el("img", { class: "qr", src: dl.qr, alt: "QR: " + row.shortLink, width: "140", height: "140" }));
      card.append(el("code", {}, row.shortLink));
    }
    body.append(card);
  }
}

$("downloadsClose").addEventListener("click", () => { $("downloadsCard").hidden = true; });
$("openDownloads").addEventListener("click", openDownloads);
$("openDownloadsOut").addEventListener("click", openDownloads);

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
  // "Uygulamaları indir" in the tray menu, and the progress of a download.
  await listen("open-downloads", () => openDownloads());
  await listen("download-progress", (event) => {
    const { platform, fraction } = event.payload || {};
    if (platform in dl.progress) { dl.progress[platform] = fraction; renderDownloads(); }
  });
  // The background poll found something new: the list on screen follows.
  await listen("alerts", () => {
    if (tab === "alerts" && alerts.sub === "list" && !alerts.busy) loadAlerts();
    // Uç noktalar follows the same 30 s beat while its list is on screen.
    if (tab === "endpoints" && !eps.pane && !eps.busy && !eps.deleting) loadEndpoints();
  });
})();
