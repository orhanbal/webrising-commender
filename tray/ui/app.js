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
    el("div", {},
      el("strong", {}, d.name),
      el("div", { class: "small muted" },
        [platformName(d.platform), d.online ? "çevrimiçi" : "çevrimdışı",
         d.trustLevel === "full" ? `otonom (${until(d.trustFullUntil)})` : d.trustLevel === "strict" ? "sıkı" : "standart"]
          .filter(Boolean).join(" · "))))));
}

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
    ? "Bu bilgisayarda WECOMMANDER ajanı kurulu değil. Kurmak için wecommander.app panelindeki Cihazlar sayfasındaki Ubuntu komutunu kullan."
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

function render(next) {
  state = next;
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
})();
