# WeCommander Sandbox — P0 keşif ve tasarım raporu

**Tarih:** 22 Aralık 2026
**Kapsam:** [WECOMMANDER_SANDBOX_PLAN.md](WECOMMANDER_SANDBOX_PLAN.md) §3'teki P0 adımı. Mevcut gateway ve ajan kodu incelendi; izolasyon altyapısı seçenekleri karşılaştırıldı; tehdit modeli, destek matrisi ve P1 için somut tasarım çıkarıldı.
**Durum:** öneriler 22 Aralık 2026'da sahibi tarafından onaylandı (§9). P1a (sandboxd) geliştirmesi başladı.

---

## 1. Özet

- **Bugünkü araçlarla "sandbox" yapılamaz.** `process_exec`, görevler ve terminaller yalnızca çalışma klasörünü (`cwd`) izinli klasörlere bağlar (`crates/agent/src/process_ops.rs:264`). Kabuk, ajan kullanıcısının erişebildiği her yere erişir. CPU, bellek ve disk sınırı da yoktur: rlimit veya cgroup kullanılmaz, Windows Job Object yalnız `KILL_ON_JOB_CLOSE` ayarlar. Gerçek bir izolasyon sınırı yeni bir çalışma zamanı ister.
- **Önerilen altyapı:** her işletim sisteminde *Linux konteyneri*, ama farklı bir kabuk içinde:
  - **Linux:** ayrı bir sandbox kullanıcısı altında rootless Podman. P1'de yalnız Linux.
  - **Windows:** kullanıcının seçtiği diskte kendi WSL2 dağıtımı, içinde rootless Podman. P3.
  - **macOS:** Virtualization.framework üzerinde hafif Linux VM. P4.

  Böylece sandbox içi araçlar (`sandbox_exec`, görevler, dosyalar) her platformda aynı Linux ortamını görür. Proje ve testler bir kez yazılır.
- **Ajan servisi sandbox'ı doğrudan yönetemez.** Linux kurulumu, root izni verilmemişse ajanı `NoNewPrivileges=yes`, `RestrictSUIDSGID=yes` ve boş `CapabilityBoundingSet` ile sertleştirir (`scripts/install-linux.sh:104-107`). Bu, rootless konteynerin ihtiyaç duyduğu setuid `newuidmap` aracını engeller. Çözüm, Windows Yönetici yardımcısındaki deseni izler (`windows_helper_host.rs`): ayrı bir `wecommander-sandboxd` servisi, sabit bir JSON API'si ve **komut satırı kabul etmeyen** bir unix soketi. Ajan bu sokete istek iletir.
- **Gateway tarafında altyapının büyük kısmı hazır, yeni katman ince olur:**
  - İşlem durum makinesi: idempotency ve ajan günlüğüyle uzlaştırma.
  - Tek kullanımlık imzalı onaylar, denetim kaydı ve yetenek (capability) kapısı.
  - Plan kotası ve tenant kapsamı.

  `scheduled_tasks` hem tablo hem REST/MCP modülü olarak birebir şablon. Eksik olanlar: sandbox'a özgü güven kapsamı, sandbox durum tablosu ve büyük dosya aktarımı.
- **Pilot cihaz uyarısı:** "Ubuntu Server" production sunucusu. Coolify ve tüm uygulamalar burada; 16 GB belleğin yaklaşık 12,6 GB'ı dolu. Sandbox pilotu burada yapılmamalı. Ayrı bir Linux test sunucusu ya da sanal makine gerekiyor (§9, karar 1).

## 2. Mevcut yapı — bulgular

### 2.1 Gateway (gateway/src)

| Konu | Bugün | Sandbox için anlamı |
|---|---|---|
| MCP araçları | `mcp.ts:62-457` dizisi. Risk sınıfı `tool-annotations.ts:27` ve `protocol.ts:444 actionRisk`; testler (`risk-parity`) her yeni aracı zorunlu kılar. | `sandbox_*` araçları aynı yoldan eklenir; risk sınıfları testle kilitlenir. |
| Yönlendirme | `callTool` (mcp.ts:821): kota → gateway araçları → SSH hedefi → org kapsamlı cihaz → rol → yetenek → güvenlik ağı → onay → `requestOperation`. | Sandbox araçları ayrı bir dal: önce `sandbox_id` → cihaz çözümlenir, sonra aynı zincir. Bir host komutu hiçbir yoldan sandbox komutuna dönüşemez (ayrı action türü). |
| Güven | Cihaz ya da SSH hedefi başına `trust_level` (strict/standard/full, süreli full), izinli komutlar, güvenlik ağı, iki anahtarlı root. AI uygulaması profili `read_only/managed/trusted` (`mcp-call-context.ts`). | **Kaynak başına güven yok.** Sandbox için ayrı bir `sandbox_autonomy` alanı gerekir (§5.3). |
| İşlem durum makinesi | `operations.ts` (APPROVED→DISPATCHED→RUNNING→SUCCEEDED/FAILED/INTERRUPTED/UNKNOWN/NOT_EXECUTED_PROVEN). Org başına benzersiz `idempotency_key`. `reconcileOperations` hello'da ve 30 sn'de bir çalışır. | create/reset/delete/import, birer ajan action'ı olarak `requestOperation` ile gider: günlük, tekrar etmeme ve kopma sonrası uzlaştırma bedava gelir. |
| Öneriler | `remediation.ts`: adım listesinin hash'i, uygulamada insan onayı. | "İçeriği sıfırla" ve "projeyi içe aktar" kapsam özetleri aynı desenle hash'lenip onaylanır. |
| Şablon tablo | `scheduled_tasks` (db.ts:820-876), `scheduled-tasks-api.ts` (dryRun, checkTarget, kota), `mcp-scheduled-tasks.ts` (dry run → WorkspaceAction → onay → gerçek çağrı). | `sandboxes` ve `sandbox_jobs` aynı yapıda. |
| Kota | `billing.ts:627` `scheduledTaskLimit` (plan metadata, 402/409). | `maxSandboxes` ve sandbox başına disk tavanı aynı yoldan. |
| Yetenek kapısı | Hello'daki `capabilities` → `hasCapability`; yoksa `agent_update_required`. Asgari sürüm zorlaması var. | `sandbox` yeteneği; eski ajanlar dürüstçe "güncelleme gerekli" der. |
| Uygulamalar | Web, Windows ve macOS aynı REST'i kullanır (ScheduledTasks/Remediations .cs/.swift). | Her ayar ve işlem uygulamalarda da olmalı (ürün kuralı: hiçbir şey yalnız web'de değil). |

### 2.2 Ajan (crates/agent, crates/wc-server)

| Konu | Bugün | Sandbox için anlamı |
|---|---|---|
| Protokol | `AgentAction` tek bir serde enum'u. Yeni aile: enum varyantı, `kind_name`, `risk`, yetenek kapısı, `ops::execute` kolu ve hello yeteneği (protocol.rs:72-531, ops.rs). | `Sandbox{op,...}` ailesi; ekleme yolu net. |
| Yol güvenliği | `PathPolicy`: kanonik yol, `..` reddi, Unix'te O_NOFOLLOW + openat, Windows'ta reparse-point kontrolü; WECOMMANDER'ın kendi dosyaları her zaman korunur. | Depolama kökü seçimi bu politikayla doğrulanır. Sandbox içi dosya araçları host yolunu hiç görmez (konteyner içi yol). |
| Süreçler | `sh -lc`, 30 sn ile 10 dk arası; görevler en çok 24 saat, en çok 16 eşzamanlı; çıktı 1 MiB; görevler **yalnız bellekte**, ajan yeniden başlayınca kaybolur. | Sandbox görevleri konteyner içinde çalışır; durumları diskte (`sandbox_jobs`) tutulmalı. |
| Maskeleme | `redact.rs` düzenli ifadeleri (anahtarlar, token'lar, JWT, password=…). | İçe aktarmadaki sır taramasında da kullanılır. |
| Docker | Yalnız Linux, CLI ile; list/logs/start/stop/restart; create/rm/volume yok; adı "wecommander" ile başlayan container'lar korunur. | Mevcut Docker araçları kullanıcının daemon'ı içindir; sandbox **ayrı runtime** (Podman, ayrı kullanıcı). Kullanıcının Docker'ına dokunmaz, Docker socket'i hiçbir zaman sandbox'a verilmez. |
| İşlem günlüğü | `operation_journal.rs`: append-only, fsync, 7 gün. Açılışta yarım kalan işler `interrupted` olur. | Sandbox yaşam döngüsü işlemleri bu günlükten geçer. |
| Disk bilgisi | `health_snapshot` tüm bağlama noktalarını, boyut ve boş alanla verir; "yazılabilir mi / seçilebilir mi" aracı yok. | Yeni `sandbox_storage_candidates`: birimler, boş alan, yazılabilirlik, mevcut yedek klasörü çakışması. |
| Dosya aktarımı | `fs_read` en çok 4 MiB, `fs_write` en çok 8 MiB; parçalı aktarım, arşiv ya da manifest yok; ajandan ajana kopya yok. SFTP yalnız masaüstü çekirdeğinde. | P2 için yeni, parçalı ve manifestli aktarım gerekir (§6). |
| Linux sertleştirmesi | Root kapalıyken NoNewPrivileges ve boş capability seti. | Ajan rootless runtime başlatamaz; ayrı `wecommander-sandboxd` servisi gerekir (§4.1). |

## 3. İzolasyon altyapısı seçenekleri

| Seçenek | İzolasyon | Linux | Windows | macOS | Kalıcılık, sıfırlama | Lisans ve dağıtım | Karar |
|---|---|---|---|---|---|---|---|
| Rootless **Podman** (ayrı kullanıcı) | user namespace + seccomp + cgroup v2; daemon yok | ✔ | WSL2 içinde | VM içinde | named volume + taban imaj; sıfırlama = volume'u yeniden kur | Apache-2.0, dağıtım paketlerinden | **Seçilen (çekirdek)** |
| Rootless Docker | Benzer; her kullanıcı için daemon | ✔ | Docker Desktop (büyük şirketlere ücretli) | Docker Desktop | aynı | Engine Apache-2.0, Desktop ticari | Yedek seçenek; Desktop bağımlılığı istenmez |
| Kullanıcının mevcut Docker'ı | Kullanıcının daemon'ı (çoğu zaman root) | ✔ | ✔ | ✔ | — | — | **Reddedildi:** production container'larıyla aynı daemon, socket erişimi root'a eşdeğer |
| **WSL2 özel dağıtımı** | Hyper-V tabanlı hafif VM; `wsl --import` ile seçilen diske (ör. D:\) vhdx | — | ✔ (Windows 10 2004+ / 11) | — | vhdx; dışa aktarma ve içe alma; içinde Podman | Microsoft bileşeni, ücretsiz; WSL kurulu değilse kullanıcı onayıyla kurulur | **Windows için seçilen (P3)** |
| Windows Sandbox | Hyper-V, tek kullanımlık | — | Pro/Enterprise | — | **Kalıcı değil** | Home'da yok | Reddedildi (plan kalıcı ortam istiyor) |
| Apple **Virtualization.framework** (Lima veya Apple `container`) | Tam VM | — | — | ✔ (Apple Silicon öncelikli) | VM diski + içinde Podman | Lima Apache-2.0; Apple `container` macOS 26+ | **macOS için seçilen (P4)** |
| Firecracker / Kata | microVM | ✔ (KVM gerekir) | — | — | iyi | Apache-2.0 | P4: "güçlü izolasyon" seçeneği; birçok VPS'te iç içe KVM yok |
| gVisor (runsc) | Kullanıcı alanında çekirdek | ✔ | — | — | Podman ile birlikte | Apache-2.0 | P4: Linux'ta ek sertleştirme seçeneği |

**Gerekçe:**
- Tek bir iç ortam (Linux konteyneri) üç işletim sisteminde aynı araçları ve aynı test komutlarını verir.
- Kullanıcının kendi Docker'ına dokunmamak, planın "canlı altyapıya dokunmadan" hedefinin doğrudan karşılığıdır.
- Konteynerin VM kadar güçlü bir sınır olmadığı açıkça belirtilir:
  - Windows ve macOS'ta dış katman zaten bir VM'dir.
  - Linux'ta isteğe bağlı gVisor veya Kata katmanı P4'te gelir.

## 4. Mimari (P1 hedefi, Linux)

### 4.1 Bileşenler

```
AI istemcisi / uygulama
   │ MCP sandbox_* · REST /api/sandboxes
   ▼
Gateway ──► sandboxes, sandbox_jobs, operations, approvals, audit
   │ WSS (mevcut ajan bağlantısı)
   ▼
Ajan (webrising-commender, sertleştirilmiş, root yok)
   │ unix soketi /run/wecommander-sandbox/sock (yalnız ajan kullanıcısı)
   ▼
wecommander-sandboxd (ayrı systemd servisi, kullanıcı: wcsandbox, subuid aralığı)
   │ podman (rootless, graphroot = seçilen depolama kökü)
   ▼
Sandbox konteyneri: kullanıcı uid 1000, cap-drop=ALL, no-new-privileges,
read-only rootfs, /workspace = sandbox volume, ayrı ağ, cgroup sınırları
```

- **`wecommander-sandboxd`**
  - **Kurulum:** yalnız sahibin açık onayıyla kurulur, sessiz kurulum yok. Windows Yönetici yardımcısıyla aynı yaklaşım.
    - Kurulum komutu `install-linux.sh --enable-sandbox`; ya da uygulamadaki "Sandbox altyapısını kur" düğmesi, sahibin bir kez çalıştıracağı tek bir komut verir.
    - Ayrı sistem kullanıcısını (`wcsandbox`) ve onun subuid/subgid aralığını oluşturur.
  - **API:** soket üzerinden sabit bir JSON API sunar: `create`, `inspect`, `start`, `stop`, `exec`, `cp-in`, `cp-out`, `reset`, `delete`, `storage-candidates`, `snapshot`.
    - Rastgele `podman` argümanı ya da host komutu kabul etmez.
    - İmaj, ağ, sınır ve bağlama listesini kendisi kurar.
    - Host yolu bağlamaz; yalnız kendi oluşturduğu named volume'ları bağlar.
  - **Kimlik doğrulama:** `SO_PEERCRED` ile yalnız ajan kullanıcısının uid'ini kabul eder.
  - **Güvenlik:** Bir saldırgan ajanı ele geçirse bile host'ta ek bir yetki kazanmaz. Yalnız sandbox'ları yönetebilir.
- **Ajan:**
  - Yeni `AgentAction::Sandbox{op, sandbox_id, ...}` ailesi; işi sokete iletir.
  - Hello'da `sandbox` yeteneğini, servis yoksa `sandbox:unavailable` durumunu bildirir.
  - Uzun işler (create, import, reset, exec görevi) `requestOperation` ile işlem günlüğünden geçer.

### 4.2 Sandbox içi varsayılanlar (konteyner profili)

- **Konteyner güvenliği:**
  - `--userns=keep-id` yerine ayrı uid eşlemesi: konteyner içi uid 1000, host'ta wcsandbox'ın subuid'i.
  - `--cap-drop=ALL`, `--security-opt no-new-privileges`, varsayılan seccomp, `--read-only` rootfs.
  - Yazılabilir alanlar: `/workspace` (volume), `/tmp`, `/home/dev` (tmpfs ya da volume).
- **Kaynak sınırları:** `--pids-limit` ve cgroup v2 üzerinden `--memory`, `--cpus`, `--pids-limit`, disk kotası.
  - Disk kotası, volume'un bulunduğu dosya sisteminde xfs/ext4 proje kotası varsa onunla uygulanır; yoksa sandboxd periyodik `du` ölçümüyle aşımda durdurur. Bu, P1 için kabul edilen zayıflıktır.
- **Ağ:**
  - Varsayılan `--network=none`.
  - "Paket indirme" açılınca ayrı bir podman ağı kurulur ve dış trafik yalnız sandboxd'nin egress proxy'sinden geçer (allowlist: npm, PyPI, crates.io, apt yansıları, GitHub). Allowlist P2'de gelir; P1'de yalnız kapalı/açık.
  - Host ağı, host PID, privileged mod, Docker/Podman socket ve `/dev` cihazları **hiçbir zaman** açılmaz.
- **Taban imajlar:** sabit digest'li küçük bir set: `node-lts`, `python`, `rust`, `generic-debian`. Sandboxd yalnız allowlist'teki imajları çeker.

### 4.3 Gateway veri modeli (taslak)

```sql
create table sandboxes (
  id uuid primary key,
  organization_id uuid not null references organizations on delete cascade,
  device_id uuid not null references devices on delete cascade,
  name text not null,                       -- (organization_id, lower(name)) benzersiz
  image text not null,                      -- allowlist anahtarı, digest ajan tarafında
  storage_root text not null,               -- seçilen kök (görünen ad; host yolu dışarı verilmez)
  limits jsonb not null,                    -- {cpus, memoryMb, diskGb, pids}
  network text not null default 'none',     -- none | packages | (P2) allowlist
  autonomy text not null default 'ask',     -- ask | inside_sandbox (bkz. §5.3)
  state text not null,                      -- creating|ready|running|stopped|resetting|deleting|error
  state_detail text,
  baseline_ref text,                        -- sıfırlamada dönülecek taban (imaj digest + opsiyonel snapshot)
  attached_project jsonb,                   -- {source, ref, manifestSha256, importedAt}; sır içermez
  last_seen_at timestamptz,
  created_by uuid, created_at timestamptz, updated_at timestamptz
);
create table sandbox_jobs (                 -- import, exec görevi, export, reset; diskte kalıcı
  id uuid primary key, sandbox_id uuid references sandboxes on delete cascade,
  kind text, operation_id uuid, status text, summary jsonb, created_at timestamptz, finished_at timestamptz
);
```

- **Durum ve "offline" ayrımı:** Durum makinesi plandaki gibidir. "offline" bir durum değil, `devices.online` bilgisinden türetilen bir görünümdür. Bu sayede cihaz geri gelince kayıtlı durum bozulmaz.
- **Uzlaştırma:** Ajan hello'da sandboxd'nin envanterini (id, durum, boyut) gönderir. Gateway bunu `sandboxes` ile karşılaştırır. Kayıtta olup diskte olmayan ortam `error/missing` olur. Kayıtta olmayan konteyner bildirilir, ama kendiliğinden silinmez.

### 4.4 MCP ve REST

| Araç | Risk | Onay |
|---|---|---|
| `sandbox_list`, `sandbox_get`, `sandbox_storage_candidates`, `sandbox_job_status`, `sandbox_read_file`, `sandbox_list_dir` | read | yok |
| `sandbox_create` | write | **her zaman insan onayı** (disk ve kaynak ayırır). Onay ekranı ad, cihaz, depolama kökü, sınırlar ve ağı gösterir |
| `sandbox_start`, `sandbox_stop` | control | `autonomy=inside_sandbox` ise onaysız, değilse onay |
| `sandbox_exec`, `sandbox_task_start`, `sandbox_write_file` | write (yalnız sandbox içi) | `autonomy=inside_sandbox` ise onaysız, değilse çağrı başına onay. Güvenlik ağı listesi burada da uygulanır |
| `sandbox_import_project` | write | **her zaman** onay. Kapsam özeti (dosya listesi, boyut, dışlanan sırlar) hash'lenir ve hash eşleşmezse çalışmaz |
| `sandbox_export_results` | read (sonuç gateway'e) | yok. Çıktı yalnız onu isteyen kullanıcıya ve org'a görünür |
| `sandbox_reset`, `sandbox_delete` | destructive | **her zaman** onay. Neyin silineceği listelenir; delete için ad yazılarak onaylanır (machine_power deseni) |

- **Kimlik çözümleme:** Araçlar `sandbox_id` alır. Bir ad verilirse ve tek eşleşme varsa id'ye çözülür; birden çok eşleşme varsa liste döner, tahmin yapılmaz.
- **Host komutlarından ayrım:** Hiçbir `sandbox_*` aracı host yolu, host komutu ya da `device_id` ile host'a dokunan bir işlem almaz. Host araçları (`process_exec` vb.) sandbox'a hiç yönlenmez.
- **REST:** `/api/sandboxes` (GET/POST/PATCH/DELETE), `/api/sandboxes/:id/{start,stop,reset,import,export,jobs}`. `scheduled-tasks-api.ts` deseni izlenir: dryRun, checkTarget, kota, audit. Masaüstü uygulamalarının (center) bu rotaları kullanmasına `centerMayUseScheduledTasks` benzeri bir kural izin verir.

## 5. Tehdit modeli

### 5.1 Varlıklar
- Host'taki dosyalar ve kimlik bilgileri.
- Kullanıcının production container'ları ve Docker daemon'ı.
- Diğer tenant'lar.
- Diğer sandbox'lar.
- İçe aktarılan proje içindeki sırlar.
- Gateway'deki onay anahtarları.
- Disk, CPU ve bellek; aynı makinede production iş yükü varsa özellikle.

### 5.2 Tehditler ve önlemler

| # | Tehdit | Önlem |
|---|---|---|
| T1 | Sandbox içinden host'a kaçış (çekirdek açığı, yanlış bağlama) | Rootless + ayrı uid aralığı + cap-drop + seccomp + read-only rootfs; host yolu bağlanmaz. Windows/macOS'ta dış katman VM. Linux'ta gVisor/Kata seçeneği P4. Kalan risk açıkça belgelenir. |
| T2 | AI, sandbox aracı sanarak host'ta komut çalıştırır | Ayrı action türü ve ayrı araç adları. Sandbox araçları host'a yönlenemez; host araçları sandbox güvenini kullanamaz. Risk eşleşme testleri (`risk-parity`) bunu kilitler. |
| T3 | Ele geçirilmiş ajan veya AI, sandboxd üzerinden host'a erişir | sandboxd komut satırı kabul etmez, sabit API'li ve allowlist imajlıdır, host bağlaması yoktur; `SO_PEERCRED` kontrolü yapar. |
| T4 | Kaynak tüketimi production'ı yavaşlatır | cgroup sınırları, kota, oluşturma öncesi boş kaynak kontrolü ("bu makinede production var" uyarısı), varsayılan küçük sınırlar (2 CPU, 4 GB, 20 GB). |
| T5 | İçe aktarmada sır veya müşteri verisi sızar | Varsayılan dışlama listesi (`.env*`, `*.pem`, `id_*`, `*.key`, `credentials*`, `*.sqlite` ve veri dökümleri) ve `redact.rs` ile gitleaks benzeri içerik taraması. Bulunanlar kapsam özetinde gösterilir ve dışarıda kalır. Kullanıcı tek tek dahil edebilir, ama bu ayrı bir onay ister. |
| T6 | Sandbox'tan dışarıya istenmeyen çağrılar (ödeme, e-posta, canlı veritabanı) | Ağ varsayılan kapalı. Açıkken yalnız paket kaynakları allowlist'tedir. Production kimlik bilgileri hiçbir zaman otomatik taşınmaz. |
| T7 | Tenant veya sandbox karışması | Her sorgu `organization_id` ile filtrelenir; sandbox başına ayrı volume ve ağ. Sıfırlama yalnız kendi volume'una dokunur. |
| T8 | Yanlış ortamı sıfırlama veya silme | id tabanlı çağrılar. Silmede ad yazılır. Onay hash'i `sandbox_id`'yi ve kapsamı içerir. Önce dışa aktarma önerilir. |
| T9 | Depolama kökü seçimi mevcut veriyi ezer | Kök altında yalnız yeni ve boş bir `WECOMMANDER-Sandboxes/<id>` oluşturulur. Mevcut yedek klasörleri ve WECOMMANDER'ın kendi dosyaları reddedilir. Seçim `PathPolicy` ile doğrulanır. |
| T10 | AI kendi onayını verir | Mevcut kural: onay yalnız insanın uygulama veya web oturumundan gelir; AI profili `managed` iken tam güven yok sayılır. |

### 5.3 Sandbox güveni (yeni)

Planın "tam otomasyon yalnız sandbox kapsamında" ilkesi için yeni bir alan gerekiyor: `sandboxes.autonomy`.

- **`ask` (varsayılan):** sandbox içi her komut onay ister.
- **`inside_sandbox`:** sandbox içi komutlar, dosya yazma ve başlatma/durdurma onaysız çalışır.
  - Ağ açma, içe aktarma, sıfırlama, silme ve sınırları büyütme yine onay ister.
  - Bu alan cihazın `trust_level`'ından **bağımsızdır**. Strict bir cihazdaki sandbox özerk olabilir; full trust bir cihaz da sandbox'ı otomatik olarak özerk yapmaz.
  - AI uygulaması profili `read_only` ise sandbox'ta da hiçbir şey yazılamaz. Profil `managed` ise `inside_sandbox` geçerli olur. Bu bilinçli bir istisnadır ve belgelenir.
  - Değiştirmek, cihaz izinlerindeki gibi admin + şifre ister.

## 6. Proje içe aktarma (P2 tasarım ön notu)

Bugün parçalı ya da manifestli bir aktarım yok (`fs_read` en çok 4 MiB). İki yol öneriliyor:

1. **Git ya da artefakt (önce):** sandbox içinde `git clone`; repo ve ref onay ekranında görünür.
   - Kimlik bilgisi gerekiyorsa yalnız okuma izinli bir deploy anahtarı sandbox'a geçici olarak verilir ve işlemden sonra silinir.
   - Ağ, yalnız o git sunucusuna açılır.
2. **Cihazdan kopya:**
   - **Kaynak tarafı:** kaynak ajan bir manifest üretir (yollar, boyutlar, sha256) ve dışlamaları uygular. Kullanıcı manifesti onaylar.
   - **Aktarım:** dosyalar 4 MiB'lık parçalar halinde gateway üzerinden hedef ajana gider. Gateway parçaları saklamaz, yalnız aktarır. Her parça hash'le, bütün dosya manifestle doğrulanır.
   - **Hedef tarafı:** sandboxd dosyaları `cp-in` ile volume'a yazar.
   - **Sınırlar:** işlem başına üst sınır (öneri 2 GiB) ve plan kotası.
   - **Aynı cihaz:** kaynak ve hedef aynı cihazsa gateway'e çıkmadan yerel kopya yapılır, aynı manifest ve dışlama kurallarıyla.

## 7. Destek matrisi (hedef)

| Platform | Altyapı | Aşama | Gereksinim | Desteklenmediğinde |
|---|---|---|---|---|
| Linux (Ubuntu 22.04+/Debian 12+, cgroup v2) | rootless Podman + sandboxd | P1 | podman ≥ 4.4, `newuidmap`, subuid; kurulum `--enable-sandbox` | `sandbox_storage_candidates` gerekçeyle "desteklenmiyor" döner |
| Windows 10 2004+/11 | Özel WSL2 dağıtımı (seçilen diskte vhdx) + Podman | P3 | WSL2 ve sanallaştırma açık; gerekiyorsa kullanıcı onayıyla `wsl --install` | Gerekçe: "WSL2 kapalı" ya da "sanallaştırma BIOS'ta kapalı" |
| macOS 14+ (Apple Silicon öncelikli) | Virtualization.framework VM (Lima ya da Apple `container`) + Podman | P4 | Apple Silicon; Intel'de performans düşük | P4'e kadar "yakında" |
| Hybrid Access SSH sunucuları | Kapsam dışı (ajan yok) | — | — | Ajan kurulması önerilir |

**Mevcut cihazlarınız (22 Aralık):**
- **venture:** Windows 11, 12 çekirdek, 24 GB. P3 Windows pilotu için uygun.
- **content:** Windows, şu an çevrimdışı.
- **MacOS:** şu an çevrimdışı.
- **Ubuntu Server:** production, %75 bellek dolu. Pilot için uygun değil.
- **Sonuç:** P1 için ayrı bir Linux test makinesi gerekiyor.

## 8. Aşama planı ve tahmini iş

| Aşama | İçerik | Kabul | Tahmin |
|---|---|---|---|
| P1a | sandboxd (Rust, `crates/sandboxd`), Podman profili, kurulum bayrağı, soket API, envanter | Linux CI'da rootless podman ile e2e: create/exec/stop/reset/delete; kaçış testleri (host dosyası, socket, privileged, ağ) reddedilir | ~1,5 hafta |
| P1b | Ajan `Sandbox` action ailesi, yetenek, işlem günlüğü entegrasyonu | Kopma ve yeniden bağlanma uzlaştırması; ajan yeniden başlasa da sandbox durumu korunur | ~1 hafta |
| P1c | Gateway: tablolar, REST, MCP araçları, risk kayıtları, kota, audit, `autonomy` | Tenant dışı ve yetkisiz cihaz reddi; onay hash'leri; risk-parity testleri | ~1,5 hafta |
| P1d | Uygulamalar: web, Windows ve macOS "Sandbox'lar" ekranı (liste, oluşturma sihirbazı, durum, sıfırla, sil); Linux yönetim merkezi en az liste | Her işlem üç uygulamada; Türkçe ve 5 dil | ~1,5 hafta |
| P2 | Git ve cihazdan içe aktarma, sır taraması, egress allowlist, dışa aktarma | WeTalks örneği ve ardından Maxiom'la reset ve yeniden kullanım; sır taşınmadığının kanıtı | ~2 hafta |
| P3 | Windows WSL2 altyapısı, D:\ seçimi | venture'da pilot | ~2 hafta |
| P4 | macOS VM, Kata/gVisor seçeneği, snapshot, ekip paylaşımı, üretime aktarım tasarımı | Ayrı güvenlik incelemesi | Ayrıca planlanır |

Bu tahminler kabaca; P1 bitince yeniden değerlendirilir.

## 9. Sahibinin kararları

**22 Aralık 2026:** sahibi aşağıdaki önerileri onayladı. Pilot makine (madde 1), P1 pilotundan önce seçilecek; o zamana kadar gerçek konteyner testleri CI'da GitHub'ın Linux makinelerinde çalışır.


1. **P1 test makinesi:** production sunucusu yerine ayrı bir Linux makine. Öneri: küçük bir VPS (4 CPU, 8 GB, 80 GB disk) ya da venture'da Hyper-V üzerinde bir Ubuntu VM. CI'daki e2e testleri GitHub'ın Linux makinelerinde çalışır; pilot için gerçek bir cihaz gerekir.
2. **Altyapı seçimi:**
   - Linux'ta Podman (ayrı kullanıcı + sandboxd). Öneri: evet.
   - Windows'ta WSL2. Öneri: evet, P3'te.
   - macOS'ta P4'e kadar "desteklenmiyor" yazılması. Öneri: evet.
3. **Sandbox güveni:** §5.3'teki `inside_sandbox` özerkliği. Öneri: evet, varsayılanı `ask` olarak.
4. **Paketleme:** Free planda 0 ya da 1 sandbox; Pro'da 3; Team'de 10. Sandbox başına disk tavanı 20/50/100 GB. Fiyatlama ve pazarlama, pilot ölçümlerinden sonra kesinleşir; o zamana kadar landing'de yetenek iddiası yok.
5. **Kurulum onayı:** sandboxd, sahibin açık onayı olmadan kurulmaz. Uygulama bir kez çalıştırılacak komutu gösterir. Bu, planın "sessiz kurulum yok" ilkesiyle uyumlu.

## 10. Kaynaklar (kod)

- **Gateway:**
  - `gateway/src/mcp.ts` (callTool zinciri, :821-1410), `tool-annotations.ts`, `protocol.ts:136,444`.
  - `approval-requests.ts`, `security.ts:38-120`, `operations.ts`, `remediation.ts`.
  - `scheduled-tasks-api.ts`, `mcp-scheduled-tasks.ts`, `db.ts:316-350,820-876,1196`, `billing.ts:613-639`, `fleet.ts:165`, `min-version.ts`.
- **Ajan:**
  - `crates/agent/src/protocol.rs`, `ops.rs`, `policy.rs`, `process_ops.rs:248-461`, `task_manager.rs`.
  - `operation_journal.rs`, `windows_helper_host.rs`, `privilege.rs`, `redact.rs`.
  - `crates/wc-server/src/{docker,containers}.rs`.
- **Kurulum:** `scripts/install-linux.sh:100-107`.
- **Belgeler:** `docs/OPERATION_STATE_MACHINE.md`, `docs/REMEDIATION.md`, `docs/HYBRID_ACCESS.md`, `docs/SECURITY.md`.

## 11. P3 (Windows) ve P4 (macOS) uygulaması

- **Ortak çekirdek:** Her iki platformda da test ortamları, Linux'takiyle aynı `wecommander-sandboxd` ve rootless Podman ile küçük bir Linux makinesinde çalışır. Kurulum, Linux kurulum betiğini (`install-linux-sandbox.sh`) o makinenin içinde çalıştırır. Ajan hesabı orada `wcagent`'tır.
- **Köprü:** Windows ve macOS ajanı her işlem için makinenin içinde `wecommander-sandboxd bridge` çalıştırır (`wcagent` olarak). Köprü tek isteği servisin soketine iletir. Servis çağıranın uid'ini Linux'taki gibi `SO_PEERCRED` ile denetler. Makine açılıyorsa köprü soketi 60 saniye bekler.
- **Windows (P3):** Kullanıcının seçtiği diskte `WECOMMANDER-Sandbox` WSL2 dağıtımı (Ubuntu 24.04 rootfs, Canonical SHA256SUMS ile doğrulanır).
  - `/etc/wsl.conf`: systemd açık, Windows sürücüleri bağlanmaz (`automount` kapalı), Windows programları çalıştırılamaz (`interop` kapalı).
  - WSL, son `wsl.exe` bitince dağıtımı durdurur. Ajan bu yüzden bir `flock`'lu `sleep` ile dağıtımı açık tutar.
  - cgroup v2 yoksa betik, onay alarak `.wslconfig`'e `kernelCommandLine = cgroup_no_v1=all` ekler.
  - Kurulum: `irm https://wecommander.app/install/sandbox.ps1 | iex`.
- **macOS (P4):** Lima ile Apple Virtualization (vz) üzerinde `wecommander-sandbox` VM'i.
  - Mac klasörü bağlanmaz (`mounts: []`), hiçbir port Mac'e yönlendirilmez, containerd kapalıdır.
  - Durmuş VM'i ajan ilk test ortamı işleminde başlatır.
  - Kurulum: `curl -fsSL https://wecommander.app/install/sandbox-macos.sh | bash`. Lima yoksa Homebrew ile kurulur.
- **Linux:** `curl -fsSL https://wecommander.app/install/sandbox.sh | sudo bash`.
- **Kit:** `sandbox-latest` sürümündeki `WECOMMANDER-Sandbox-linux-{x86_64,aarch64}.tar.gz`. platform-distribution her main sürümünde yeniler; betikler SHA256SUMS.txt ile doğrular.
- **Kapatma:** `disable`, makineyi diskte tutar. Windows'ta `%LOCALAPPDATA%\WECOMMANDER\sandbox-disabled`, macOS'ta `~/Library/Application Support/WECOMMANDER/sandbox-disabled` işaretini bırakır. Ajan bu işaret varken test ortamlarını kapalı sayar ve makineyi başlatmaz. `purge` makineyi ve tüm test ortamlarını siler.
- **Yetenek:** Ajan `sandbox` yeteneğini Windows'ta dağıtım, macOS'ta VM varsa bildirir (makineyi açmadan). Kurulum ya da kapatma sonrası değişikliği en geç iki dakikada fark eder ve yeniden bağlanır.
