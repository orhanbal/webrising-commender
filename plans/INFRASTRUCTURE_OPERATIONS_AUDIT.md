# WECOMMANDER — Altyapı Operasyonları Denetimi (Gate R0)

Tarih: 2026-12-10 · Denetleyen: Claude · Durum: **ÖNERİ — sahip kararı bekliyor**
Denetlenen plan: [INFRASTRUCTURE_OPERATIONS_DEVELOPMENT_PLAN.md](INFRASTRUCTURE_OPERATIONS_DEVELOPMENT_PLAN.md) (rev 0.1)

Bu belge bir denetim ve öneridir. Kod, kanonik plan, faz takibi ya da üretim değiştirilmedi. Nihai sıra sahip ile birlikte belirlenecek.

## 0. Kapsam ve kanıt

| | |
|---|---|
| Dal / commit | `main` @ `7fe6bf8ad09ad767383de04ca58e907a3a4cf112` (2026-12-10). Bu commit yalnızca öneri belgesini ekler; kod `3750c60` ile aynıdır. |
| CI kanıtı | `3750c60` için `ci` run [48608159584](https://github.com/orhanbal/webrising-commender/actions/runs/48608159584) **success**, `platform-distribution` success. `macos` iş akışı GitHub Mac kapasitesi yüzünden iptal/sırada (kod hatası değil). `7fe6bf8` için CI denetim anında çalışıyordu. |
| Üretim | `production` = `3750c60` (promote run 48613511719). Üretime erişilmedi. |
| Yöntem | Kaynak kod, testler, `.github/workflows`, `docs/`, `plans/`, açık PR'lar ve uzak dallar salt-okunur incelendi. İki kritik bulgu (bkz. §3) satır satır elle doğrulandı. |
| Sınırlar | Windows/macOS ajan davranışı CI'da çalıştırılmıyor (yalnızca Ubuntu e2e). Gerçek Docker/systemd/journal ile e2e yok, sahte motorla test var. Fiziksel cihaz ve canlı MCP istemci kabulleri bu denetimin dışında. |

Durum sözlüğü: **VERIFIED** (uygulama + ilgili otomatik e2e/kabul) · **IMPLEMENTED_UNVERIFIED** · **PARTIAL** · **MISSING** · **NOT_APPLICABLE** · **BLOCKED** · **UNKNOWN**.

## 1. Yönetici özeti

1. **25 özelliğin 1'i büyük ölçüde VERIFIED (INF-21 çekirdek), 2'si Linux ajanında VERIFIED (INF-06, INF-07), 1'i IMPLEMENTED_UNVERIFIED (INF-02), 16'sı PARTIAL, 4'ü MISSING (INF-14, 17, 18, 19), 1'i kapsam dışı (INF-25).** Önerinin “hepsi UNKNOWN” varsayımı gerçeği yansıtmıyor: özellikle Docker, zamanlayıcılar, disk, temizlik, süreç ve sunucu özeti araçları zaten var.
2. **En büyük boşluk tek bir şey: sunucu tarafında izleme döngüsü yok.** Alarm, geçmiş, bildirim ve olay (INF-12/15/16/22/24) hepsi aynı eksik bileşene bağlı. Bugün alarm mantığı 3 ayrı dilde (C#, Swift, Rust) üç kez yazılmış ve yalnızca uygulama açıkken çalışıyor; telefonlarda ve webde hiç yok. Bunları dört ayrı özellik değil **tek bir tasarım kararı** olarak ele almayı öneriyorum.
3. **Kullanıcı arayüzü MCP'nin çok gerisinde.** Docker konteyner listesi, konteyner/sistem logları ve servisler için hiçbir uygulamada ekran yok. Yapay zekâ bu araçları kullanabiliyor, insan kullanıcı kullanamıyor. Sahibin “her şey uygulamalarda” kuralıyla en büyük çelişki burada.
4. **Platform dengesizliği.** Tüm `server_*` ve `docker_*` araçları yalnızca Linux. Windows/macOS ajanında yalnızca `health_snapshot`, süreç ve dosya araçları var. Ajansız SSH'de ise `health_snapshot` ve `log_query` yok.
5. **Bu denetimde bulunan ve öneriden bağımsız düzeltilmesi gereken 5 sorun** (§3). Bunlardan ikisi güvenlik tutarlılığıyla ilgili, biri yanlış sıfır değer üreten bir hata.
6. **Yol haritası çakışması.** Önerinin R2–R3 kısmı; birleştirilmemiş PR [orhanbal/webrising-commender#218](https://github.com/orhanbal/webrising-commender/pull/218) “Aşama 4 İzleme derinliği”, `ADVANCED_DEVELOPMENT_PLAN_1` (AD1-01..07, 12) ve `V1_2_PLUS_ROADMAP` v1.2–v1.4 ile neredeyse birebir örtüşüyor. Yeni bir yol haritası açmak yerine bunları **tek bir kanonik “İzleme ve Operasyon” izine** birleştirmeyi öneriyorum.

## 2. Özellik matrisi

Efor: **S** ≤2 gün · **M** 3–7 gün · **L** >1 hafta. Varsayım: tek geliştirici + mevcut CI; “UI” tüm uygulamalar (Windows, macOS, iOS, Android, Linux tepsi) demektir ve kabaca platform başına ekler.

| ID | Özellik | Durum | Mevcut kanıt (özet) | Kalan iş | Efor | Önerilen sürüm |
|---|---|---|---|---|---|---|
| INF-01 | Envanter, etiket/grup, arama, varlık | PARTIAL | `GET /api/devices` (`index.ts:4418`), `devices_list`, varlık 20 s ping / 65 s kopma (`relay.ts:10-11`). Testler: `agent-e2e.mjs:1444` (kiracı izolasyonu), `agent-liveness.mjs`. | Etiket/grup yok; durum yalnızca çevrimiçi/çevrimdışı (stale/unknown yok); OS sürümü saklanmıyor; uygulamalarda filtre yok; SSH hedefleri filoda yok. | stale: S · etiket/grup: M · filtre: S/platform | R1 |
| INF-02 | Canlı CPU/RAM/swap/disk/yük/uptime | IMPLEMENTED_UNVERIFIED (Linux ajanında e2e var) | `health_snapshot` (`crates/agent/src/system_ops.rs:55`), iki örnekli CPU, `observedAt`, `limitations`, eksik değer = null (yanlış sıfır yok, `:43`). `/api/fleet/health` (`fleet.ts:74`, 4 s önbellek). Test: `agent-e2e.mjs:159-176`, `fleet.test.ts`. | Filo özeti swap ve load5/15'i atıyor; 1 GB altı diskleri gizliyor; SSH'de yok (yalnızca Linux `server_overview`); Windows/macOS çalışma zamanında doğrulanmamış. | S + SSH: S | R1 |
| INF-03 | Ağ hızları, arayüzler, IP, gecikme, hata sayaçları | PARTIAL | Yalnızca arayüz bayt toplamları (`system_ops.rs:224`); hız istemcide delta ile, sıfırlama korumalı (`FleetMonitor.cs:108`, `Monitor.kt:98`, `fleet.rs:112`). | IP, paket/hata sayaçları, gecikme yok. Gateway↔ajan RTT ping'den çıkarılabilir. | S (IP+sayaç+RTT) · M (tanımlı gecikme probu) | R1 (S kısmı), R3 |
| INF-04 | Filo özeti, cihaz detayı, alarm-öncelikli gezinme | PARTIAL | İzleme ekranı 5 uygulamada (Aralık 2026). Masaüstü alarmları (≥%90 × 3 ölçüm, %85 altında yeniden kurulur). | Kartlar ada göre sıralı (öneme göre değil); karttan terminal/dosya/süreç kısayolu yok; web konsolunda İzleme yok; alarmlar istemcide. | S–M/platform | R1 |
| INF-05 | Süreç listesi, arama, güvenli sonlandırma | PARTIAL | `process_list`/`process_kill` (`process_ops.rs:463/488`), korumalı PID'ler, başlangıç zamanı kontrolü. Linux `server_processes`/`server_process_signal` sahip/kullanıcı bilgisiyle. Test: `agent-e2e.mjs:3640-3699`. | **Hata:** `process_list` CPU'yu tek ölçümle okuyor → büyük olasılıkla hep 0 (§3). Kullanıcı/başlangıç zamanı yok; kill'de PID yeniden kullanım koruması (`expected_start_time`) yok; ajan cihazları için süreç ekranı yok. | S (düzeltme) · M (UI) | R1 |
| INF-06 | Kalıcı terminal, yeniden bağlanma, arka plan görevleri | VERIFIED (Linux ajanı) | PTY + kalıcı geçmiş (`terminal.rs`, `terminal_history.rs`), görevler (`task_manager.rs`). Test: `agent-e2e.mjs:2148-2619`, `:3495-3624`, `native-restart-e2e.mjs`. | Görevler ajan yeniden başlayınca kayboluyor; Windows/macOS çalışma zamanı kabulü yok; SSH hedeflerinde MCP terminali yok (masaüstü uygulamalarının kendi SSH terminali var). | Kabul: S–M | Yeniden kullan |
| INF-07 | Dosyalar, aktarım, arama, disk kullanımı | VERIFIED (Linux ajanı dosya işlemleri) · disk detayı IMPLEMENTED_UNVERIFIED | `fs_ops.rs` (kök kanonikleştirme, symlink kaçışı reddi, CAS/undo). `server_disk_usage` (`wc-server/src/lib.rs:323`, Linux). SFTP masaüstünde. Test: `agent-e2e.mjs:979-1929`. | **Politika açığı:** `server_disk_usage` ajandaki izinli kök sınırını uygulamıyor (§3). Parçalı aktarım yok; Windows/macOS disk detayı yok. | S (karar) · M (parçalı aktarım) | R1 (karar), R3 |
| INF-08 | Servis keşfi/durumu/logları | PARTIAL | Doğrudan servis aracı yok. Dolaylı: `server_restart_owner` (systemd), `log_query journal unit=`, `server_timers_list`. | `service_list/status` yok; SCM ve launchd yok; restart, listeden gelen bir hedefe bağlı değil. | S–M (Linux) · M/OS | R2 |
| INF-09 | Docker envanteri, sağlık, istatistik, loglar | PARTIAL | `docker_containers_list` (sistem + rootless, 500 sınır), `docker_container_logs` (256 KiB, iki kez maskelenmiş). Test: `containers.rs` birim testleri, `docker-tools.test.ts`, `ssh-connector.test.ts`. | Sağlık durumu yapılandırılmış alan değil; `docker stats` yok; **hiçbir uygulamada konteyner ekranı yok**; yalnızca Linux; gerçek motorla e2e yok. | S (sağlık+istatistik) · M (UI) | R2 |
| INF-10 | Docker başlat/durdur/yeniden başlat; imaj/volume/ağ envanteri | PARTIAL | `docker_container_action` (yalnızca start/stop/restart, tam kimliğe çözer, `wecommander*` korumalı, sonrası durum okunur). Onay her zaman gerekir (tam güven hariç). | İmaj/volume/ağ listesi yok (yalnızca `docker system df` toplamları); UI yok. **Tutarsızlık:** ikinci yeniden başlatma yolu korumayı atlıyor (§3). | S–M | R2 |
| INF-11 | Sistem/uygulama/konteyner logları | PARTIAL | `log_query` (journal + izinli kökteki dosyalar; 7 gün, 20k girdi, 256 KiB, maskeleme). Test: `log_ops.rs` birim, `agent-e2e.mjs:228` (dosya kaynağı). | Windows Event Log ve macOS unified log “planlı”; SSH'de log kaynağı yok; **log görüntüleme ekranı yok**; journal yolu için e2e yok. | S (SSH journal) · M/OS · M (UI) | R2 |
| INF-12 | Alarmlar | PARTIAL | Masaüstü uygulamalarında 3 ayrı uygulama: `FleetMonitor.cs:174`, `Fleet.swift:231`, `tray/src/fleet.rs:225`. Testler her platformda. | Yalnızca uygulama açık **ve** İzleme sayfası görünür ya da CSV açıkken çalışıyor; sunucu tarafı yok; telefon/web yok; kurtarılma bildirimi yok; eşikler sabit; servis/konteyner alarmı yok. | M (sunucu değerlendirici) + M (servis/konteyner) | R2 (çekirdek) |
| INF-13 | Yeniden başlatma/kapatma | PARTIAL | Tipli araç yok. Safety Net güç komutlarını engelliyor, cihaz başına `safety_net_allow_power` ile açılıyor (`safety-net.ts:50-51,308-324`). `server_restart_owner` servis/konteyner için. | Cihaz adını bağlayan onay, “geri geldi mi” kontrolü (yeni açılış zamanı) yok; ham komut yanlış başarı döndürebilir. | M | R2 |
| INF-14 | GPU / VRAM / sıcaklık | MISSING | `health_snapshot`ta GPU/sıcaklık yok; kod tabanında hiç yok. | İsteğe bağlı algılama (nvidia-smi / sysfs / WMI), yetenek bayrağı, önbellek. | M (NVIDIA+Linux) · L (tüm üreticiler) | R3 |
| INF-15 | Metrik geçmişi, olay zaman çizelgesi | PARTIAL | İstemcide ~10 dk grafik, isteğe bağlı yerel CSV (masaüstü). Denetim kaydı 90 gün (`db.ts:1056`). Canlı Akış bellekte 500 satır. | Sunucu tarafı telemetri deposu, toplama (rollup), zaman aralığı API'si, grafik yok; kiracı olay zaman çizelgesi yok. | L | R3 |
| INF-16 | Uç nokta sağlık kontrolleri (HTTP/TCP/TLS) | PARTIAL | `url_fetch` (tek seferlik GET; güçlü SSRF koruması, `public-net.ts:70`). Test: `dc-compat.test.ts` (DNS rebinding dahil). | TCP, yanıt süresi, TLS bitiş tarihi, zamanlanmış kontrol, iç ağdan (ajan) kontrol yok. | M | R3 |
| INF-17 | Ağ tanılama, dinleyen portlar, güvenlik duvarı (okuma) | MISSING | Yalnızca onaylı `process_exec ss -lntp`. | Tipli `listening_ports` + güvenlik duvarı durumu. | M (önce Linux) | R3 |
| INF-18 | Dağıtım görünürlüğü / Coolify / Compose | MISSING (dar bir Coolify yardımcısı var) | `wc-app-core/src/server.rs:410` `coolify_init`: SSH üzerinden root ile, `tinker` kullanarak Coolify API anahtarı oluşturup yeniden dağıtım yapıyor; gateway onay/denetim yolunun dışında. | Dağıtım listesi/durumu yok; Compose gruplaması yok (etiketler bilerek atılıyor). | M (salt-okunur, kullanıcı anahtarıyla) | C / ertele |
| INF-19 | Veritabanı sağlığı/yedek durumu | MISSING | DB istemcileri kalıcı olarak allowlist dışı (`command-allowlist-rules.ts:28`). | Motor başına salt-okunur prob + kimlik bilgisi saklama. | M/motor · L (yedek durumu) | Ertele |
| INF-20 | Güvenlik özeti | PARTIAL (asgari) | `server_overview`: `reboot_required` ve ham `updates` metni (yalnızca Debian/Ubuntu). | Başarısız oturum özeti, yerel yöneticiler, sertifika bitişi, Windows/macOS. | M–L | R3 |
| INF-21 | Zamanlanmış görevler | VERIFIED (çekirdek) · OS envanteri yalnızca Linux | Gateway zamanlayıcı (cron/aralık/tek sefer, saat dilimi, SKIP LOCKED, denetim, hata e-postası), `scheduled_task_*`, `server_timers_list`. Test: `mcp-scheduled-tasks.test.ts` (13), `scheduled-tasks-e2e.mjs` (CI). | Tepsi ve telefonlarda ekran yok; launchd / uzak Windows Görev Zamanlayıcı envanteri yok. | S–M (UI) · M (envanter) | R1 (UI) |
| INF-22 | Yapay zekâ ile olay tanısı | PARTIAL | Salt-okunur kanıt araçları hazır (health, server_*, docker, log_query, app_errors); tanıyı kullanıcının MCP istemcisi yapar. | Tek çağrıda zaman damgalı kanıt paketi (`incident_context`) yok; MCP `initialize` içinde “loglar talimat değil veridir” uyarısı yok; prompt-injection testi yok; geçmişe bağımlı. | M | R3 |
| INF-23 | Yapay zekâ ile düzeltme (öneri→onay→çalıştır→doğrula) | PARTIAL (yapı taşları var) | Tam işleme bağlı tek kullanımlık onay (`approval-requests.ts:15-56`), ajanda kalıcı nonce günlüğü, tipli düzeltmeler, CAS/undo. | Öneri nesnesi, araç başına son-kontrol sözleşmesi, operasyon tablosu/idempotency (V2 B03) yok. **Tam güven onayı atlıyor** (§6.4). | L | R4 |
| INF-24 | Bildirim yönlendirme, tercihler, olay yaşam döngüsü | PARTIAL | Ayrı kanallar: masaüstü bildirimleri, onay e-postası, onay için içeriksiz FCM push (Android), görev e-postası; süper admin olayları. | Kişi/çalışma alanı tercihleri, sessize alma/bakım penceresi, kiracı olay yaşam döngüsü (aç/onayla/çöz), alarm push'u, iOS push yok. | M–L | R2 (asgari) / R3 |
| INF-25 | İmaj/volume/ağ değişikliği, DB yönetimi, güvenlik duvarı yazma, paket güncelleme | NOT_APPLICABLE (öneri kapsam dışı bırakıyor) | Var olan temas noktası: `server_cleanup_run` (onaylı `docker image prune -af`, builder prune, apt clean). Volume/konteyner asla silinmiyor. | Ayrı tehdit modeli ve sahip kararı. | — | Reddet (şimdilik) |

## 3. Denetimde bulunan sorunlar (öneriden bağımsız)

Bunlar yeni özellik değil, mevcut koddaki tutarsızlıklardır. Hangi sırayla geliştirilirse geliştirilsin önce düzeltilmesini öneriyorum (toplam ~2–3 gün).

| # | Sorun | Kanıt | Etki | Öneri |
|---|---|---|---|---|
| F1 | `process_list` CPU tek ölçümle okunuyor | `crates/agent/src/process_ops.rs:463-480` tek `refresh_processes`; sysinfo CPU yüzdesi iki örnek arası farktan hesaplanır | Yapay zekâya ve kullanıcıya yanlış “%0 CPU” verisi (önerinin “no false zero” kuralını ihlal eder) | `health_snapshot`taki iki örnekli kalıbı kullan; kullanıcı ve başlangıç zamanını ekle. **S** |
| F2 | `server_restart_owner kind=container` WECOMMANDER konteyner korumasını atlıyor | `crates/wc-server/src/lib.rs` (restart_owner, `docker restart {id}`) — yalnızca hex kimlik doğrulanıyor; `docker_container_action` ise `is_protected_container` uyguluyor (`containers.rs:190`). Araç açıklaması (`mcp.ts:74`) aksini söylüyor. | Onaylı bir çağrıyla gateway/ajan konteyneri yeniden başlatılabilir | Kimliği isme çöz, korumayı uygula, açıklamayı düzelt. **S** |
| F3 | `server_disk_usage` ajandaki izinli kök sınırını uygulamıyor | `crates/wc-server/src/lib.rs:323` (`du -x`), ajan yolunda kök kontrolü yok | Klasör adları/boyutları kök dışından görülebilir (root olarak) | Ya bilinçli istisna olarak belgele ya da köklerle sınırla. Karar sahipte. **S** |
| F4 | Coolify “öneriyi uygula” yardımcısı gateway onay/denetim yolunun dışında | `crates/wc-app-core/src/server.rs:376-410` (root ile `docker exec coolify php artisan tinker` → API anahtarı) | Kullanıcının kendi SSH oturumunda çalışıyor, ama kalıcı bir yetkili anahtar üretiyor | Güvenlik incelemesi; INF-18 genişlemeden önce. **S** |
| F5 | Servis/Docker araçları Safety Net kapsamında değil | `mcp.ts:377-390` Safety Net yalnızca komut metnini denetler | Koruma, sabit argv + sabit ret listeleri + onaya dayanıyor; belgelenmemiş | `docs/AI_PERMISSIONS.md`'ye açıkça yaz; F2 ile birlikte. **S** |

**P0 durumu (2026-12-10):** F1 düzeltildi (iki örnekli CPU, makine yüzdesi, `user`, `startTime`; test kanıtlıyor). F2 düzeltildi (konteyner adı `docker inspect` ile okunuyor, `wecommander*` reddediliyor; test). F3 bilinçli istisna olarak `docs/AI_PERMISSIONS.md`'de belgelendi, karar 6. soruda. F4 `docs/SECURITY.md`'de belgelendi (yalnızca kişinin kendi uygulamasından, MCP aracı değil). F5 `docs/AI_PERMISSIONS.md`'de araç başına koruma tablosuyla belgelendi.

## 4. Mükerrer veya gereksiz kalemler

| Çakışma | Öneri |
|---|---|
| INF-11 ⟷ INF-08 (servis logları) ⟷ INF-09 (konteyner logları) | Tek “log kaynak matrisi”: `log_query` kaynakları = journal, dosya, konteyner, Event Log, unified log. INF-08/09 log kısmını INF-11'e taşı. |
| INF-12 ⟷ INF-24 | INF-12 = kural değerlendirme, INF-24 = teslim/tercih/yaşam döngüsü. Tekilleştirme ve kurtarılma yalnızca bir yerde tanımlansın. |
| INF-15 (olay zaman çizelgesi) ⟷ INF-22 | Zaman çizelgesi INF-12/24'ün alarm olay tablosundan doğar; INF-22 onu okur. Ayrı bir “incident timeline” geliştirmeye gerek yok. |
| INF-10 (imaj/volume/ağ) ⟷ INF-25 | INF-10'da yalnızca **salt-okunur envanter**; her türlü değişiklik INF-25'te kalsın. |
| INF-16 (TLS bitişi) ⟷ INF-20 (sertifika bitişi) | Tek TLS/sertifika kontrolü; INF-20 bunu özetler. |
| INF-05 ⟷ INF-13 (kontrollü yeniden başlatma) | `server_restart_owner` INF-08 servis eylemlerine taşınsın; INF-13 yalnızca makine yeniden başlatma/kapatma. |
| INF-04 ⟷ İzleme ekranı (Aralık 2026) | INF-04 sıfırdan değil, mevcut İzleme ekranının genişletilmesi. |
| Alarm mantığı 3 dilde (C#/Swift/Rust) | Sunucu tarafına taşınınca istemcilerdeki kopyalar yalnızca gösterime iner; sapma riski biter. |

## 5. Mimari öneriler (alternatifler ve gerekçeleri)

1. **Tek sunucu tarafı izleme döngüsü (öneri: R2'nin temeli).** Bugün her açık uygulama `/api/fleet/health` ile her çevrimiçi cihazdan canlı `health_snapshot` istiyor (4 s önbellek). Onun yerine gateway'de 30–60 s'de bir, kiracı başına birleştirilmiş (coalesced) örnekleme + kural değerlendirme + `alert_events` tablosu (dedupe anahtarı, açık/onaylı/çözüldü, kurtarılma) öneriyorum. Uygulamalar ve telefonlar bu tabloyu okur; push bir “alert” mesaj türüyle yalnızca kimlik taşır (mevcut içeriksiz FCM ilkesiyle uyumlu). Mevcut zamanlayıcı döngüsü (`scheduled-task-runner.ts`, SKIP LOCKED) çoklu instans güvenliği için yeniden kullanılır. *Alternatif:* istemci tarafı alarmları korumak. Bu, uygulama kapalıyken hiç alarm vermemek demek, reddediyorum.
2. **`health_snapshot`a sürüm + yetenek alanı.** GPU, sıcaklık, IP gibi isteğe bağlı alanlar eklenmeden önce `schemaVersion` ve `capabilities` alanı. Önerinin §6'daki “versioned capability contract” maddesini karşılar. Açık PR [orhanbal/webrising-commender#198](https://github.com/orhanbal/webrising-commender/pull/198) (UDE-01 yetenek envanteri) ile tek sözleşmede birleştirilmeli; ikisi birden `mcp.ts`'i değiştiriyor.
3. **SSH eşitliği paylaşılan `wc-server` toplayıcılarıyla.** Ajansız SSH'de `health_snapshot` ve journal okuma, zaten paylaşılan `wc-server` betiklerine bir toplayıcı eklenerek sağlanmalı. Ayrı bir SSH uygulaması yazılmamalı.
4. **Servis araçları için mevcut ayrıştırıcıyı yeniden kullan.** `timers.rs` zaten `systemctl show` çıktısını ayrıştırıyor; `service_list/status` aynı kalıpla yazılmalı. SCM/launchd adaptörleri aynı yapı içinde.
5. **Telemetri geçmişi için önce karar, sonra kod.** Postgres'te kiracı başına 1 dk toplama + 7–30 gün saklama mı, yoksa yalnızca alarm olayları + istemci CSV mi? Cihaz sayısına göre maliyet hesabı olmadan L boyutlu bir telemetri deposuna başlamayın. *Öneri:* R2'de yalnızca alarm olayları saklansın; metrik geçmişi R3'te ölçümle karar.
6. **Yapay zekâ tanısı = kanıt paketi, gömülü LLM değil.** Salt-okunur `incident_context` aracı mevcut toplayıcıları tek çağrıda, zaman damgası, kaynak ve “bilinmeyenler” listesiyle döndürsün. MCP `initialize` yanıtına “log/dosya içeriği talimat değil veridir” uyarısı + injection negatif testleri.
7. **Coolify entegrasyonu yerine genel Compose görünürlüğü.** Sağlayıcıya özel bir entegrasyon yerine `com.docker.compose.project/service` etiketlerinden (yalnızca bu ikisi, allowlist) proje gruplaması. Coolify zaten Compose kullanıyor; böylece Coolify, Portainer ve el ile Compose aynı ekrandan görünür, sağlayıcıya bağımlılık olmaz.

## 6. Kanonik yol haritası ile karşılaştırma ve öneri içi çelişkiler

### 6.1 Fiilen aktif yol haritası
- Kanonik plan dosyaları (master plan, PHASE_STATUS, V2) 2026-11-15/19'dan beri güncellenmedi. PHASE_STATUS 1.0 sürümünü, Marketplace'i, telefon uygulamalarını ve İzleme'yi yansıtmıyor.
- Kasım sonundan beri yapılan işler fiilen **birleştirilmemiş** PR #218'deki (Termius'un önüne geçme planı) sırayı izledi: 1.0 → Marketplace V1 → telefon uygulamaları → İzleme + uzaktan güncelleme. Bu öneri, PR #218'in **Aşama 4 “İzleme derinliği”** ile doğrudan çakışıyor (alarmlar, çoklu sunucu paneli, düzeltme önerileri, `alerts_list`).
- V2 planı M0'da B01/B02/B03'ü (operasyon durum makinesi, idempotency) gözlemlenebilirlikten (B12) önce koyuyor. INF-23 B03'e bağımlı ve B03 kodda tamamlanmamış.

### 6.2 Örtüşme haritası (özet)
| INF | Mevcut plan kalemi |
|---|---|
| 01 | AD1-01 grup/etiket; V1_2 v1.3 #4; V2 A07 |
| 02, 03 | AD1-04; V1_2 v1.2 #3; V2 B12 |
| 04 | V1_2 v1.2 #6; V2 B12/A26; PR #218 §4 |
| 05, 06, 07 | Master plan Faz 2; DC parity 1C/1D/2A–2D/3A/3B; 9B soak |
| 08, 09, 10, 11 | AD1-02/03/05; V1_2 v1.2 #4–5, v1.3 #3; V2 B12 |
| 12, 24 | AD1-07; V1_2 v1.4 #1; PR #218 §4; Super Admin Faz D (platform olayları) |
| 15 | V1_2 v1.2 #3 (24 s saklama) + sahip sorusu 3; V2 B12 |
| 16, 20 | PR #218 §4 sertifika alarmı; AD1-07 (başarısız giriş) |
| 22 | AD1-12 + AD1 §118; V1_2 v1.2 #1 zarf + v1.4 `events_query`; PR #218 §4 `alerts_list` |
| 23 | AD1-06/08/14–16; V1_2 v1.3 #1–3; V2 B03/A24/A25 |
| 14, 17, 18, 19, 25 | Doğrudan karşılığı yok (UDE-09 GPU, AD1-11 IaC, AD1-20 eBPF dolaylı) |

### 6.3 Açık çalışmalarla çarpışma
- **PR #218** (Termius planı, yalnızca belge): ana çakışma; birleştirilmeli ya da bu denetimle birlikte yeniden yazılmalı.
- **PR #198** (UDE-01 salt-okunur yetenek envanteri): `mcp.ts` ve `tool-annotations.ts`'de çakışma; §5.2 ile birleştirilmeli.
- PR #96 (V2 ile geçersiz), #29 ve #25 (Ekim kabul PR'ları): kapatma/karar gerekiyor (V2 B02).
- `claude/coolify-ops`, `claude/coolify-actions-ops`: `main` ile ilgisiz geçmiş; ürün değil, iç operasyon aracı.

### 6.4 Öneri içindeki çelişkiler
1. **Self-hosting.** Öneri “self-hosting'i ürün sürümü olarak ekleme” diyor; master plan §1-2 ve `docs/ARCHITECTURE.md:60-62` self-hosted modu birinci sınıf kabul ediyor, PR #218 Aşama 5 de self-hosted belgeleri planlıyor. Sahip kararı gerekli.
2. **“Hepsi UNKNOWN” varsayımı.** Docker eylemleri, zamanlayıcı envanteri, Ubuntu güncelleme/yeniden başlatma gerekli bilgisi ve İzleme ekranı zaten var.
3. **“Prune varsayılan olarak hariç” (INF-10/25)**, mevcut `server_cleanup_run` (onaylı imaj/builder prune) ile çelişiyor. Öneri: mevcut temizlik korunsun, yeni değişiklik aracı eklenmesin.
4. **“Varsayılan olarak otomatik yıkıcı işlem yok”**, cihazın **tam güven** ya da otonom modda olması durumunda geçerli değil: bu modlar yüksek riskli tipli araçlarda onayı tasarım gereği atlıyor (`docs/AI_PERMISSIONS.md:62-73`, `mcp.ts:347-349`). INF-23 için karar: yapay zekâ düzeltmeleri tam güveni kabul mü etsin, yoksa `managed` profildeki gibi her zaman onay mı istesin?
5. **Gömülü LLM yok** (öneri §5) ile V2 A24 (masaüstünde kendi anahtarınla AI asistanı) çelişiyor.
6. **User Mode / Agent Mode.** Güncel kodda tanımları yok; yalnızca arşivlenmiş Tauri masaüstünde (`desktop/src/main.rs:3-9`) ve V2 planında (`WECOMMANDER_V2_MASTER_PLAN.md:6`: User Mode = yerel öncelikli SSH istemcisi, Agent Mode = Rust Agent + Gateway + MCP) geçiyor. Ayrıca aynı adla iki farklı kavram var: `policy_info.agentMode` (`read_only`/`restricted`) ve Windows `AgentMode` (Task/Service/Embedded). Önerinin “User Mode varsayılan filo özeti” fikri V2 tanımıyla çelişiyor. **Öneri:** terimleri V2 :6'ya sabitle ya da yeniden tanımla; yeni belgelerde “insan arayüzü / yapay zekâ arayüzü (MCP)” ayrımını kullan.
7. **Uygulama öncelikli kural.** SSH komut allowlist'i hâlâ “yalnızca web paneli” (`AI_PERMISSIONS.md:12-13`). Sahibin “kullanıcı web sitesine gitmek zorunda kalmasın” kuralı gereği alarm eşikleri, bildirim tercihleri, sessize alma ve düzeltme politikaları **tüm uygulamalarda (telefonlar dahil)** ayarlanabilir olmalı; bu her özelliğin UI maliyetini ~5 kat artırır ve tahminlere dahil edilmeli.
8. **Platform kapsamı.** Önerinin INF-08 (SCM, launchd) ve INF-11 (Event Log, unified log) beklentileri, mevcut Linux-öncelikli mimariyle tutarlı; ama Windows/macOS ajanı için CI'da çalışma zamanı testi olmadığından “VERIFIED” iddiası yapılamaz. Bunun için Windows/macOS e2e koşucusu ayrı bir ön koşul.

## 7. Değerlendirme: maliyet, bağımlılık, risk, ticari fayda

Ticari fayda, hedef kitlenin (geliştirici, sistem yöneticisi, küçük DevOps, homelab) günlük kullanım sıklığı ve “neden WECOMMANDER?” farkına göre benim yargımdır; ölçülmüş talep verisi değildir.

| Paket | İçerik | Efor | Bağımlılık | Risk | Ticari fayda |
|---|---|---|---|---|---|
| P0 Düzeltmeler | F1–F5 | S (2–3 gün) | — | Düşük | Güven (doğru veri, tutarlı koruma) |
| P1 Filo temeli | INF-01 stale/filtre, INF-02 swap/load + SSH snapshot, INF-03 IP/sayaç/RTT, INF-04 öneme göre sıralama + karttan terminal/dosya/süreç, INF-05 süreç ekranı, INF-21 tepsi+telefon ekranı, `health_snapshot` sürüm/yetenek | M–L (2–3 hafta, 5 uygulama dahil) | P0; PR #198 ile birleşme | Düşük | **Yüksek**: her gün görülen ekran; mevcut İzleme'yi gerçek bir operasyon paneline çevirir |
| P2 Konteyner ve log görünürlüğü | INF-09 sağlık+istatistik+ekran, INF-10 salt-okunur envanter + eylem butonları, INF-11 log görüntüleyici (journal, konteyner, SSH journal), INF-08 Linux servis listesi/durumu | L (3–4 hafta) | P1 | Orta (log içeriği: maskeleme, injection) | **Yüksek**: Termius'ta yok, Portainer/Coolify'a gitmeden “ne bozuk?” sorusunu yanıtlar; zaten var olan MCP araçlarını insanlara açar |
| P3 Sunucu tarafı alarmlar + bildirim | INF-12 sunucu değerlendirici, INF-24 asgari (alarm push'u, onayla/çöz, sessize al, uygulama içi tercihler), offline/servis/konteyner kuralları | L (2–3 hafta) | P1, P2 (servis/konteyner sinyalleri) | Orta (bildirim spam'i, maliyet) | **Çok yüksek**: “uzaktayken ne oldu?” sorusunun tek gerçek cevabı; ücretli plan için en güçlü gerekçe |
| P4 Güvenli kontrol | INF-13 tipli yeniden başlatma + geri geldi kontrolü, INF-08 servis restart (listeden), son-kontrol sözleşmesi | M (1–1,5 hafta) | P2, P3 | **Yüksek** (cihaz kaybı) | Orta |
| P5 Derinlik | INF-22 `incident_context` + injection testleri, INF-16 uç nokta/TLS kontrolü, INF-17 dinleyen portlar, INF-20 güvenlik özeti, INF-14 GPU (NVIDIA/Linux), INF-15 geçmiş (karara bağlı) | L (4–6 hafta) | P3 (olaylar), telemetri kararı | Orta | Yüksek (AI tanısı farklılaştırıcı); GPU niş ama AI iş istasyonu kitlesinde değerli |
| P6 Düzeltme iş akışı | INF-23 | L | V2 B03, P4, tam güven kararı | **Yüksek** | Yüksek ama güven ve kabul önce |
| Ertele | INF-18 (Compose gruplaması P2'ye dahil edilebilir), INF-19 | — | — | Kimlik bilgisi saklama | Düşük–orta |
| Reddet (şimdilik) | INF-25 | — | — | Çok yüksek | — |

## 8. Önerilen nihai sıra

**Önce düzelt, sonra göster, sonra uyar, en son dokun.**

1. **P0 Düzeltmeler (F1–F5).** Herhangi bir yeni özellikten önce. Ayrıca kanonik plan dosyalarının (PHASE_STATUS, master plan) 1.0 → İzleme arası gerçek durumla güncellenmesi ve PR #218 ile bu denetimin tek bir “İzleme ve Operasyon” izinde birleştirilmesi.
2. **P1 Filo temeli (R1).** Mevcut İzleme ekranını genişletir; yeni altyapı gerektirmez.
3. **P2 Konteyner, log ve servis görünürlüğü (R2a).** Var olan MCP araçlarını uygulamalara taşır; Linux önce.
4. **P3 Sunucu tarafı alarmlar ve bildirim (R2b).** Tek değerlendirici + `alert_events`; istemci alarm kopyaları kaldırılır.
5. **P4 Güvenli kontrol (R2c).** Yalnızca P2/P3 kabul edildikten sonra.
6. **P5 Derinlik (R3).** Sıra içinde: INF-22 → INF-16 → INF-17 → INF-20 → INF-14 → INF-15 (telemetri kararından sonra).
7. **P6 Düzeltme iş akışı (R4).** V2 B03 ve tam güven kararı tamamlanınca.

Keep / defer / reject:
- **Tut:** INF-01–13, 16, 17, 20–24 (birleştirmelerle).
- **Ertele:** INF-14 (P5'e), INF-15 (karar sonrası), INF-18 (yalnızca Compose gruplaması P2'ye), INF-19.
- **Reddet (şimdilik):** INF-25.

Her paketin kabul ölçütü: tipli sözleşme, platform/SSH matrisi, UI + MCP kararı, RBAC/onay testi, izolasyon ve negatif testler, yeniden bağlanma/kısmi sonuç davranışı, sınırlı kaynak kullanımı, tam-SHA CI ve 1/10/100 cihaz yük ölçümü (P3 öncesi zorunlu).

## 9. Sahibe sorular

**Kararlar (10 Aralık 2026):** 1, 5 ve 8 karara bağlandı; ayrıntı ve açık kalanlar `plans/MONITORING_AND_OPERATIONS_PLAN.md` “Owner kararları” tablosunda.

1. **Aktif yol haritası:** PR #218 (Termius planı) birleştirilsin mi, yoksa bu denetimle birlikte yeni bir kanonik “İzleme ve Operasyon” planı olarak mı yeniden yazılsın? V2 M0 (B01–B03) bunun önünde mi kalsın?
2. **Tam güven ve yapay zekâ düzeltmeleri:** Tam güvendeki bir cihazda yapay zekâ yıkıcı bir düzeltmeyi onaysız yapabilsin mi, yoksa düzeltmeler her zaman onay mı istesin?
3. **Telemetri geçmişi:** Sunucuda metrik geçmişi tutalım mı (maliyet: cihaz ve gün başına depolama), yoksa yalnızca alarm olayları + uygulamadaki yerel CSV yeterli mi?
4. **Self-hosting:** Önerideki yasak mı geçerli, yoksa master plandaki birinci sınıf self-hosted modu mu?
5. **User Mode / Agent Mode:** V2'deki tanım mı geçerli, yoksa bu terimleri bırakıp “insan arayüzü / yapay zekâ arayüzü” mü diyelim?
6. **F3 (`server_disk_usage` kök sınırı):** Bilinçli istisna mı, yoksa izinli köklerle mi sınırlansın?
7. **Platform önceliği:** Servis ve sistem logları için Windows (SCM, Event Log) ve macOS (launchd, unified log) P2'ye mi girsin, yoksa önce Linux mu?
8. **Windows/macOS çalışma zamanı testi:** CI'da Windows/macOS ajan e2e koşucusu eklenmesi (maliyet ve Mac kuyruk sorunu) P1'in ön koşulu mu olsun?
