# WECOMMANDER İzleme ve Operasyon Planı (kanonik)

Tarih: 10 Aralık 2026 · Durum: **kanonik**, owner kararıyla (“teknik birleştirme ve
sorumluluk Claude'da”) kabul edildi.

Bu belge izleme, alarm ve uzak sunucu yönetimi için **tek** yol haritasıdır. Şu
kaynakları birleştirir ve onların yerine geçer:

| Kaynak | Ne alındı | Durumu |
|---|---|---|
| `plans/INFRASTRUCTURE_OPERATIONS_DEVELOPMENT_PLAN.md` (INF-01..25) | Özellik listesi | Girdi belgesi; kararlar burada |
| `plans/INFRASTRUCTURE_OPERATIONS_AUDIT.md` | Kod kanıtı, paketler P0–P6, sıra | Kanıt belgesi; güncel kalır |
| PR #218 `WECOMMANDER_AHEAD_OF_TERMIUS_PLAN.md`, Aşama 4 “İzleme derinliği” | Alarm kuralları, bildirim, pano, öneri, `alerts_list`, AI etkinlik raporu, kabul ölçütleri | Bu plana taşındı (aşağıda P3/P5/P6) |
| PR #218, Aşama 1–3, 5, 6 | Marketplace V1, mobil, güvenlik sayfası, self-hosted, talebe bağlı işler | Kendi planlarında kalır; bu plan yalnızca izleme/operasyonu kapsar |

Strateji (PR #218'den, değişmeden): klasik SSH istemcisi olarak Termius'la
yarışmıyoruz; **yapay zekâ ile kontrollü sunucu yönetimi** kategorisini
büyütüyoruz. Sıra ilkesi (denetimden): **önce düzelt, sonra göster, sonra uyar,
en son dokun.**

## Owner kararları

| # | Konu | Karar |
|---|---|---|
| 1 | PR #218 ile birleştirme | Bu belge kanonik; PR #218'in izleme bölümü buraya taşındı, PR #218 kapatıldı. V2 M0 (B01–B03) yalnızca P6'nın önünde. |
| 5 | User Mode / Agent Mode | Ürün arayüzünde ad değişikliği yok. Terimler V2 tanımıyla kalır (`WECOMMANDER_V2_MASTER_PLAN.md:6`). Bu planda “insan arayüzü” (uygulamalar) ve “AI arayüzü” (MCP) denir; `policy_info.agentMode` ve Windows `AgentMode` ayrı kavramlardır, karıştırılmaz. |
| 8 | Windows/macOS çalışma zamanı testi | P1'in parçası: CI'a Windows ajan e2e işi eklenir ve sürüm kapısına girer. macOS ajan e2e işi eklenir ama Mac koşucu kuyruğu yüzünden kapıya girmez (bilgi amaçlı). |
| 6 | `server_disk_usage` kök sınırı | Açık. Şimdilik bilinçli istisna (`docs/AI_PERMISSIONS.md`). |
| 7 | Windows/macOS servis ve log önceliği | **Karar (11 Aralık 2026, teknik karar Claude'da):** P2 önce Linux (systemd + journald), sonra Windows (Hizmetler + Olay Günlüğü), en son macOS (launchd + unified log). Gerekçe: izlenen sunucuların çoğu Linux; Windows/macOS cihazları çoğunlukla masaüstü. |
| 3 | Metrik geçmişi | **Karar (12 Aralık 2026, teknik karar Claude'da):** gateway cihazları kendisi örnekler (dakikada bir, tek gateway örneği; `ALERT_SAMPLE_SECONDS`, en az 30 sn). Ham 1 dakikalık örnekler `device_metric_samples` tablosunda 7 gün tutulur (CPU, bellek, disk ve bağlama noktası, load1, swap, çevrimiçi); alarmlar bunlardan değerlendirilir. Daha uzun geçmiş, özetleme (rollup) ve grafikler P5'te (INF-15). |
| 4 | Self-hosting | Açık; hiçbir paketi bloke etmez. |
| 2 | Tam güven + AI düzeltme | Açık; P6'dan önce. |

## Paketler ve durum

| Paket | İçerik | Durum |
|---|---|---|
| **P0 Düzeltmeler** | F1 süreç CPU'su, F2 korunan konteynerler, F3–F5 belgeler | **BİTTİ**: PR #237, canlıda a5a8c42 |
| **P1 Filo temeli** | INF-01 bayat/filtre, INF-02 swap/load + SSH anlık görüntüsü, INF-03 IP/sayaç/RTT, INF-04 öneme göre sıralama + karttan terminal/dosya/süreç, INF-05 süreç ekranı, INF-21 tepsi + telefon, `health_snapshot` sürüm/yetenek; Windows ajan e2e (karar 8) | **SÜRÜYOR**: PR #238 (durum/IP/RTT/sıralama), PR #239 (Süreçler 5 uygulamada, zamanlanmış görevler her yerde, Windows/macOS gerçek ajan testi). PR #240 (işletim sistemi sürümü, paylaşılan SSH sunucuları İzleme'de, eski ajanlarda güvenli Sonlandır); bu PR: ajan cihazları için uygulama içi Terminal ve Dosyalar (5 uygulama, web paneli bağlantıları kaldırıldı). Kalan: SSH kartlarından terminal/dosya (P2 ile). |
| P2 Konteyner, log, servis görünürlüğü | INF-09, INF-10, INF-11, INF-08 (Linux önce; karar 7) | **TAMAMLANDI**: P2a Konteynerler (ajan cihazları; liste + sağlık özeti + Compose gruplama, maskeli loglar, uygulamadaki tıklamayla onaylı başlat/durdur/yeniden başlat, 5 uygulamada). P2b Linux servisleri (systemd liste/durum/başlat-durdur-yeniden başlat-açılışta başlat, servis journal logu; MCP `service_list`/`service_action`, SSH hedeflerinde de; 5 uygulamada Servisler ekranı). P2c: paylaşılan SSH sunucuları için aynı Konteynerler ve Servisler ekranları (5 uygulamada; uygulamadaki tıklama onay, salt okunur paylaşımda değişiklik yok; SSH üzerinden servis logları da okunur). P2d Windows Hizmetler + Olay Günlüğü (ajan cihazları; Hizmet Denetimi Yöneticisi'nden aynı biçimde liste/durum/başlat-durdur-yeniden başlat-açılışta başlat, korunan Windows hizmetleri ve WECOMMANDER'ın kendi hizmeti değiştirilmez, yönetici/LocalSystem gerekir; servis logları ve `log_query` `eventlog` kaynağıyla System + Application Olay Günlüğü, maskeli; MCP `service_logs` Windows hizmet adında Olay Günlüğü'nü okur; Windows gerçek ajan testi). P2e macOS launchd + birleşik günlük (ajan cihazları; system alanındaki launchd servisleri aynı biçimde liste/durum (yüklü olanlar ve /Library ile /System/Library LaunchDaemons'taki yüklenmemişler, kullanıcı ajanları hariç), `launchctl` ile başlat-durdur-yeniden başlat-açılışta başlat; Apple'ın `com.apple.*` servisleri, OpenSSH ve WECOMMANDER'ın kendisi değiştirilmez, root ya da şifresiz sudo gerekir; servis logları ve `log_query` `unifiedlog` kaynağıyla birleşik günlük (`log show`, maskeli); gateway ve MCP `service_logs` log kaynağını cihazın platformuna göre seçer; 5 uygulamada Mac'te "Birleşik Günlük" başlığı, Linux sözcükleri; macOS gerçek ajan testi bilgi amaçlı). |
| P3 Sunucu tarafı alarmlar + bildirim | INF-12 tek değerlendirici + `alert_events`, INF-24 asgari; istemcilerdeki alarm kopyaları kaldırılır | **SÜRÜYOR (P3a + P3b bitti; kapanış doğrulaması kaldı)**: P3a gateway tarafı bitti (karar 3): örnekleyici (dakikada bir, tek örnek, advisory lock; İzleme'nin `fleetHealth`/`sshFleetHealth` kod yolu, en çok 16 cihaz aynı anda; çevrimdışı cihaza sorulmaz; her hedefin servisleri, konteynerleri ve zombi sayısı 5 dakikada bir, turlara yayılarak), tek değerlendirici ve varsayılan kurallar (disk %90 2 örnek → kritik, %85 altında düzelir; CPU/bellek %90 5 örnek → uyarı; çevrimdışı 2 örnek → kritik ve geri gelince düzeldi bildirimi; yeni başarısız servis, yeni sağlıksız/durmuş konteyner, zombi ≥20 ya da +10 → uyarı), çalışma alanı ve cihaz/SSH sunucusu bazında kural değişikliği, sessize alma (bakım penceresi), kişi bazında bildirim tercihleri; `alert_events` (açık olay tekil, çözülenler 90 gün), telefon push'u içeriksiz (`{type:"alert", id, state}`; kişi başına 10 dakikada en çok 5, fazlası tek "N yeni alarm"), isteğe bağlı e-posta (TR + EN); REST `/api/alerts` (`?since=` ile ucuz yoklama), onayla (her üye; makinede hiçbir şey değişmez, denetim kaydına yazılır), `/api/alert-settings` (kurallar ve sessize alma yönetici, tercihler kişinin kendisi); MCP `alerts_list` (salt okunur; alarmdan tetiklenen hiçbir işlem onaysız çalışmaz); `/docs/alerts`. Yük ölçümü: 100 sahte cihaz, 2 sn gecikme, eşzamanlılık 16 → düz tur 14 sn, normal tur en çok 22 sn. P3b uygulamalar bitti (Windows, macOS, iOS, Android, tepsi): **Alarmlar ekranı** (açık ve onaylanmış alarmlar önce, kritik önce, en yeni önce; ardından son 24 saatte düzelenler; satırda önem rengi, hedef adı, kural ve konudan yerelleştirilmiş metin ("Disk %92 dolu", "Servis durdu: nginx.service", "Çevrimdışı", "Konteyner durdu: web"), açılma zamanı (göreli) ve durum; açık alarmda "Onayla"; dokununca cihazın ilgili ekranı: disk/CPU/bellek/çevrimdışı/zombi → İzleme, duran servis → Servisler, duran konteyner → Konteynerler; açık alarm sayısı gezinme girişinde rozet: Windows CenterPanel/ServersWindow, macOS kenar çubuğu/FleetPage, iOS sekmesi, Android alt çubuğu, tepsi). **Alarm ayarları** uygulamanın içinde (web sitesine gidilmez): çalışma alanı kuralları (aç/kapa, eşik, art arda ölçüm), cihaz ya da paylaşılan SSH sunucusu seçip ona özel kural ve "Varsayılana dön", bir cihazı ya da tüm çalışma alanını 1 / 8 / 24 saat ya da özel süre sessize alma, sessize almaları listeleme ve kaldırma, kişinin kendi tercihleri (telefon bildirimi, e-posta, en düşük önem); kurallar ve sessize alma yönetici/sahip, izleyici salt okur. **Bildirimler:** masaüstü uygulamaları (Windows, macOS, tepsi) istemci tarafı alarm değerlendiricilerini bıraktı; uygulama çalıştığı sürece (yalnız İzleme açıkken değil) 30 sn'de bir `/api/alerts?state=all&since=` yoklar (10 sn örtüşme, kimliğe göre tekilleştirme), yeni açılan ve düzelen alarm için işletim sistemi bildirimi gösterir; en düşük önem ve sessize almalar 5 dakikada bir okunan `/api/alert-settings`'ten uygulanır. Android FCM `alert` / `alert_digest` veri mesajlarını işler: push içeriksizdir, alarm `/api/alerts/:id` ile telefonun kendi bağlantısından okunur ve "Kritik · web-01 / Disk %92 dolu" ya da "N yeni alarm" bildirimi çıkar, dokununca Alarmlar açılır (Firebase'siz derlemede uygulama açıkken yoklamadan yerel bildirim). iOS'ta APNs henüz yok (mağaza aşamasıyla): uygulama açıkken 30 sn'de bir yoklar, yeni ve düzelen alarm için yerel bildirim (tercih, önem ve sessize alma süzgeciyle), sekme rozeti, bildirime dokununca Alarmlar. Yeni metinler her uygulamanın tüm dillerinde. Testler her uygulamanın test projesinde: alarm ve ayar ayrıştırma, kural metni, sıralama, yoklama farkı (yeni / düzelen, tekilleştirme), sessize alma ve en düşük önem süzgeci, ayar istek gövdeleri (iOS'un test hedefi yok; mantığı Android'dekiyle aynı ve orada test edildi). **P3 kapanış ölçütleri:** varsayılan kurallar ✓; alarmlar MCP'den (`alerts_list`) ✓; alarmdan tetiklenen onaysız işlem yok ✓; tüm ayarlar uygulamalarda ✓; 50 sunucu: P3a yük ölçümü 100 sahte cihazla yapıldı (düz tur 14 sn, normal tur en çok 22 sn), 50 sunucuyu kapsar ✓. Açık: "disk eşiği aşılınca 2 dakika içinde telefona ve masaüstüne bildirim" gerçek cihazlarla uçtan uca ölçülmedi (varsayılan disk kuralı 2 örnek × 1 dk, masaüstü yoklaması 30 sn); iOS'ta uygulama kapalıyken bildirim APNs ile mağaza aşamasında. Bu ölçüm yapılınca P3 TAMAMLANDI işaretlenir. |
| P4 Güvenli kontrol | INF-13 tipli yeniden başlatma + geri geldi kontrolü, servis restart | Bekliyor |
| P5 Derinlik | INF-22 `incident_context` → INF-16 → INF-17 → INF-20 → INF-14 → INF-15 | Bekliyor |
| P6 Düzeltme iş akışı | INF-23 | Bekliyor (V2 B03, karar 2) |
| Ertele | INF-18 (yalnız Compose gruplaması P2'ye), INF-19 | — |
| Reddet (şimdilik) | INF-25 | — |

Ayrıntılı kanıt, maliyet, risk ve ticari değer: `INFRASTRUCTURE_OPERATIONS_AUDIT.md` §2–§8.

## PR #218'den taşınan kabul ölçütleri

P3 (alarmlar) şu ölçütlerle kapanır:

- Varsayılan kurallar hazır gelir: disk doluluğu, CPU/RAM eşiği, cihaz çevrimdışı,
  servis veya konteyner durması, zombi süreç artışı. Sertifika süresi P5'te
  (INF-16), yedek başarısızlığı talebe bağlı.
- Disk eşiği aşılınca **2 dakika içinde** telefona ve masaüstüne bildirim gelir.
- Alarmlar MCP'den okunur (`alerts_list`); AI yalnızca profil ve onaya göre işlem yapar.
- Alarmdan tetiklenen hiçbir işlem onaysız çalışmaz.
- Pano **50 sunucuda** akıcı çalışır (P1'de ölçülür; 1/10/100 cihaz yük ölçümü P3'ten önce zorunlu).
- Tüm ayarlar uygulamalardan yapılır; kullanıcı web sitesine gitmek zorunda kalmaz.

P5/P6'ya taşınanlar: her alarm için önerilen düzeltme (ör. “disk %92 → temizlik
taraması”, “zombiler → `--init`”), tek tıkla onay ekranından uygulama; günlük
ve haftalık AI etkinlik raporu (denetim kaydından).

## Her paketin kabul ölçütü

Tipli sözleşme, platform/SSH matrisi, UI + MCP kararı, RBAC/onay testi,
izolasyon ve negatif testler, yeniden bağlanma ve kısmi sonuç davranışı, sınırlı
kaynak kullanımı ve tam-SHA CI.
