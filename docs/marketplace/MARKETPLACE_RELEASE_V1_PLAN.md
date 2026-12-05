# WECOMMANDER Marketplace Release V1 — Master Plan

- **Tarih:** 2026-12-05 · **Durum:** owner onayladı (2026-12-05); Sprint 1 ve 2 uygulandı (§10)
- **Bağlam:** Termius planı (`plans/WECOMMANDER_AHEAD_OF_TERMIUS_PLAN.md`, orhanbal/webrising-commender#218), aşama 1.
- **Not:** Özgün "Marketplace Release V1 Master Plan" belgesi depoda bulunamadı. Bu belge,
  25 Kasım owner kararlarını koruyarak kodun 2026-12-05 tarihli durumuna göre sıfırdan yazıldı.
  MR-13 (gizlilik politikası) ve MR-14 (belgelerin `docs/marketplace/` altına alınması)
  numaraları Termius planındaki atıflarla aynıdır.

## 1. Amaç ve çıkış ölçütü

WECOMMANDER'ın uzak MCP sunucusunu (`https://wecommander.app/mcp`) yapay zekâ istemcilerinin
bağlayıcı dizinlerinde (öncelik: Claude connectors directory, ardından ChatGPT apps)
**güvenli varsayılanlarla** listelemek.

**Çıkış ölçütü:** MSAG-01…MSAG-22 ilk platform başvurusu için geçti (§5); Claude connectors
directory başvurusu yapıldı ve konsolda "submitted" olarak kayıtlı.

## 2. Owner kararları (25 Kasım 2026)

1. Yeni dizin bağlantılarında varsayılan profil **MANAGED** (§4).
2. Hız sınırları: token başına **120 araç çağrısı/dk**, yüksek riskli araçlar **20/dk**,
   onay isteği **10/dk**.
3. İnceleme hesabının demo cihazı, mevcut altyapıda **yalıtılmış bir konteynerde** çalışır.
4. MSAG-22 incelemesini Claude, **ayrı bir inceleme ajanıyla** yapar.

## 3. Bugünkü durum (kod, 2026-12-05)

| Konu | Durum | Kanıt |
| --- | --- | --- |
| OAuth 2.1 + PKCE, dinamik istemci kaydı (DCR), refresh rotation | Var | `gateway/src/oauth.ts`, `docs/MCP_OAUTH.md` |
| Token audience (resource) bağlama | Var | `oauth.ts`, SG-06 |
| Araç açıklamaları ve MCP annotations (readOnly/destructive…) | Var, testli | `gateway/src/tool-annotations.ts` |
| Yüksek riskli işlemde tek kullanımlık, imzalı insan onayı | Var | `docs/AI_PERMISSIONS.md`, SG-02 |
| Cihaz başına güven seviyesi, izinli komutlar, güvenlik ağı, root (iki anahtar) | Var | `docs/AI_PERMISSIONS.md` |
| Kiracı yalıtımı, RBAC, CSRF | Var, testli | SG-01…SG-05 |
| Bağımlılık ve sır taraması (sürüm engelleyici) | Var | SG-07…SG-10, `docs/SECURITY_GATE.md` |
| Dizin başvuru kiti (metinler, örnek istemler, inceleme adımları) | Var | `docs/DIRECTORY_SUBMISSIONS.md` |
| **Bağlantı profili (READ_ONLY / MANAGED / TRUSTED)** | **Yok** | Her OAuth bağlantısı cihazın tüm yetkileriyle çalışıyor |
| **Bağlı uygulamalar sayfası (gör / profil değiştir / bağlantıyı kes)** | **Yok** | Panelde OAuth oturumu listesi yok |
| **MCP hız sınırları (token başına)** | **Yok** | Yalnızca `/oauth/*` uçlarında IP başına sınır var |
| **Onay isteği hız sınırı** | **Yok** | `approval-requests.ts` |
| **Onay ekranı** | Zayıf | Yalnız Türkçe, "ChatGPT bağlantısı" sabit yazılı, yapay zekânın ne yapabileceği anlatılmıyor |
| **Denetim kaydında hangi yapay zekâ uygulaması** | Kısmen | `client_kind` var; kayıtlarda bağlantı kimliği tutarlı değil |
| **Client ID Metadata Documents (CIMD)** | Yok | MCP yetkilendirme spesifikasyonunun yeni sürümleri DCR'nin yanında öneriyor; dizinlerin beklentisi doğrulanacak |
| **İnceleme hesabı ve demo cihazı** | Yok | `DIRECTORY_SUBMISSIONS.md` adımları elle |

## 4. Bağlantı profilleri

Profil, **bir OAuth bağlantısının** (bir yapay zekâ uygulaması + bir kullanıcı) cihaz
yetkilerinin **üzerine** koyduğu tavandır. Profil hiçbir zaman cihazın izin verdiğinden
fazlasını açmaz.

| Profil | Okuma araçları | Değişiklik / komut araçları | Cihaz güveni "full" ve izinli komutlar | Kim seçer |
| --- | --- | --- | --- | --- |
| **READ_ONLY** | Doğrudan | Görünmez (`tools/list` dışı), çağrı `forbidden` | Uygulanmaz | Kullanıcı (onay ekranı / panel) |
| **MANAGED** (varsayılan) | Doğrudan | **Her çağrı o çağrıya özel insan onayı ister** | **Atlatılmaz**: full trust ve izin listesi onayı kaldırmaz | Varsayılan |
| **TRUSTED** | Doğrudan | Cihazın kendi yapay zekâ yetkileri uygulanır (bugünkü davranış) | Uygulanır | Yalnız tarayıcı oturumu + hesap şifresi; yöneticilere e-posta |

- Profili yapay zekâ istemcisi **değiştiremez** (API/OAuth token ile 403).
- MANAGED bağlantıdan gelen onay isteğinde bağlantı adı görünür ("Claude · Ubuntu Server: komut çalıştır").
- Güvenlik ağı ve root kuralları her profilde aynen geçerlidir.

**Göç kararı (owner onayladı, 2026-12-05):** Mevcut OAuth bağlantıları **TRUSTED** olarak taşınır
(bugünkü davranış bozulmaz); yalnız bu sürümden sonra kurulan bağlantılar MANAGED başlar.

## 5. İşler (MR-00 … MR-20)

### Sprint 1: güvenlik çekirdeği

- **MR-00 — Plan ve kararlar.** Bu belge; owner onayı ve §4 göç kararı.
- **MR-01 — Profil modeli.**
  - `oauth_sessions.profile` alanı: `read_only | managed | trusted`, varsayılan `managed`.
  - Göç: mevcut satırlar `trusted`.
  - Profil, token doğrulamasında principal'a eklenir.
- **MR-02 — Profilin uygulanması.**
  - READ_ONLY: `tools/list` filtresi ve çağrı reddi.
  - MANAGED: yazma ve yıkıcı her çağrıda onay zorunlu. Device trust, autonomy ve allowlist kısa yolları bu profil için devre dışı. Zamanlanmış görev oluşturma da buna dahil.
  - Reddedilen her çağrı denetim kaydına yazılır.
- **MR-04 — Hız sınırları.**
  - OAuth bağlantısı başına sınırlar (sahibin kendi API token'ları, tarayıcı oturumları ve masaüstü uygulamaları sınırsız kalır): `tools/call` 120/dk, yüksek riskli araç 20/dk, onay isteği 10/dk.
  - Sınır aşılınca cihaza hiçbir şey gitmez. JSON-RPC hatası `rate_limited` döner ve `retryAfterSeconds` içerir.
  - Sınır aşımı denetim kaydına yazılır ve aynı token için en fazla dakikada bir kez loglanır.
  - Bölgesel relay kümesinde sınırlar düğüm başınadır (belgelenir). Postgres'e taşıma ihtiyacı ölçülünce değerlendirilir.
- **MR-10 — Denetim kaydında bağlantı.** Her `tools/call` kaydında bağlantı kimliği, istemci adı ve türü (claude / chatgpt / …) ile profil.

### Sprint 2: kullanıcıya görünen yüzeyler

- **MR-03 — "Bağlı yapay zekâ uygulamaları" sayfası** (`/connections`, 6 dil).
  - Liste: uygulama adı ve türü, bağlanan kullanıcı, kuruluş tarihi, son kullanım, profil.
  - İşlemler:
    - Bağlantıyı kes: access ve refresh token anında geçersiz olur.
    - Profili değiştir: daraltma serbest; TRUSTED'a genişletme şifre ister ve yöneticilere e-posta gider.
  - Yetki: üye kendi bağlantılarını, owner/admin kuruluştakilerin hepsini yönetir.
  - Masaüstü uygulamalarından "web panelinde aç" bağlantısı.
- **MR-05 — Onay ekranının yenilenmesi.**
  - Accept-Language'e göre 6 dil.
  - İstemci adı ve dönüş adresinin alan adı gösterilir; sabit "ChatGPT" metni kalkar.
  - Hesap, çalışma alanı ve rol gösterilir.
  - **Profil seçimi** yapılır (varsayılan MANAGED). TRUSTED seçilirse şifre istenir.
  - Yapay zekânın neler yapabileceği ve neleri onaysız yapamayacağı sade bir dille anlatılır.
  - Bağlantıyı sonradan kesme yeri (`/connections`) gösterilir.
  - `frame-ancestors 'none'`.
- **MR-07 — Yapay zekâya dönen hata mesajları.**
  - Kapsam: `approval_required`, `rate_limited`, `forbidden_by_profile`, `device_offline`, `not_found`.
  - Her mesaj ne olduğunu, kullanıcının ne yapması gerektiğini ve onay bağlantısını içerir.
  - Hata kodları sabittir; testlerle kilitlenir.
- **MR-11 — Yeni bağlantı bildirimi.** Yeni bir OAuth bağlantısı kurulunca kullanıcıya e-posta gider: uygulama adı, profil ve "sen değilsen bağlantıyı kes" bağlantısı.

### Sprint 3: uyumluluk ve içerik

- **MR-06 — Araç açıklamaları denetimi.**
  - Her açıklama aracın ne yaptığını, riskini ve onay gerektirip gerektirmediğini söyler.
  - Başlıklar dizin incelemesine uygun İngilizce.
  - `tool-annotations.test.ts` açıklama kurallarını da kontrol eder.
- **MR-08 — OAuth uyumluluğu.**
  - Claude ve ChatGPT'nin güncel dönüş adresleri ve keşif davranışı belgelerden doğrulanır.
  - Destekleniyorsa Client ID Metadata Documents (CIMD) eklenir. SSRF koruması zorunlu: özel/loopback adres yok, boyut ve süre sınırı, yalnız HTTPS.
  - Gerçek istemcilerle bağlantı denemesi yapılır.
- **MR-09 — İnceleme hesabı ve yalıtılmış demo cihazı.**
  - `review@wecommander.app` hesabı.
  - Mevcut Coolify sunucusunda ayrı bir konteyner:
    - İçinde agent ve örnek klasörler/loglar var.
    - İç ağa erişimi yok, sır içermiyor.
    - Her gece sıfırlanıyor.
  - Güvenlik ağı açık, root kapalı.
- **MR-12 — Kötüye kullanım sınırları.**
  - DCR kayıtları için kuruluş başına üst sınır ve kullanılmayan istemcilerin temizliği (temizlik bugün var, 90 gün).
  - Onay e-postalarında sel koruması (MR-04 ile birlikte).
- **MR-13 — Gizlilik politikası ve şartlar.**
  - Yapay zekâ istemcisine hangi verinin gittiği.
  - Profiller.
  - Saklama süreleri: denetim kaydı 90 gün, onay istekleri, OAuth oturumları. Değerler koddaki temizlik işleriyle bir testte eşleştirilir.
  - TR ve EN yerleşik metin.
- **MR-16 — /security sayfası.** Profiller, hız sınırları, onay akışı ve bağlantı kesme anlatılır; Termius planı aşama 3'ün ilk adımı.

### Sprint 4: kanıt, inceleme, yayın

- **MR-14 — Belgeler.**
  - `docs/marketplace/` altında bu plan, güncellenmiş başvuru kiti (`DIRECTORY_SUBMISSIONS.md` taşınır), inceleme rehberi ve MSAG kanıt raporu.
- **MR-15 — Liste görselleri ve metinler.**
  - Güncel arayüzden ekran görüntüleri; Playwright betiğiyle tekrarlanabilir.
  - Logo boyutları.
  - Metinlere profiller ve hız sınırları eklenir.
- **MR-17 — MSAG test paketi.** `test/marketplace-acceptance.mjs` ve CI işi `marketplace-gate`. MSAG maddelerinin otomatikleşebilenleri burada; işin adı `REQUIRED_CI_JOBS` listesine eklenir.
- **MR-18 — Bağımsız inceleme (MSAG-22).**
  - Ayrı bir Claude inceleme ajanı, kodu ve canlı olmayan bir ortamı saldırgan gözüyle inceler.
  - Rapor `docs/marketplace/MSAG-22-REVIEW.md`. Açık yüksek bulgu kalmaz.
- **MR-19 — Production yayını ve canlı doğrulama.**
  - `promote-production` ile yayın.
  - Gerçek Claude ve ChatGPT bağlantısı kurulur; MANAGED profilde okuma, onaylı değişiklik, hız sınırı ve bağlantı kesme elle denenir.
- **MR-20 — Başvurular.**
  - Claude connectors directory başvurusu, ardından ChatGPT apps.
  - Konsolda Büyüme → Dizinler durumu güncellenir.

## 6. MSAG — Marketplace Security Acceptance Gate

Her madde bir testle (T) ya da kayıtlı bir elle kontrolle (E) kapanır. T maddeleri MR-17'deki
CI işinde çalışır ve production'a çıkışı engeller.

| ID | Senaryo | Geçme koşulu | Tür | İş |
| --- | --- | --- | --- | --- |
| MSAG-01 | Yeni OAuth bağlantısı kurulur | Profil `managed` | T | MR-01 |
| MSAG-02 | MANAGED bağlantı, **full trust** cihazda yazma/komut çağırır | Onay isteği oluşur, cihaza hiçbir şey gitmez | T | MR-02 |
| MSAG-03 | MANAGED bağlantı, izin listesindeki komutu ya da otonom moddaki cihazı kullanır | Yine onay ister | T | MR-02 |
| MSAG-04 | MANAGED bağlantı zamanlanmış görev oluşturur/değiştirir | Onay ister | T | MR-02 |
| MSAG-05 | READ_ONLY bağlantı `tools/list` ister ve yazma aracı çağırır | Liste yalnız okuma araçları; çağrı `forbidden_by_profile`, denetimde | T | MR-02 |
| MSAG-06 | Yapay zekâ token'ı kendi profilini değiştirmeye çalışır | 403 | T | MR-03 |
| MSAG-07 | Tarayıcıdan TRUSTED'a genişletme şifresiz denenir | Reddedilir; şifreyle olunca yöneticilere e-posta | T | MR-03 |
| MSAG-08 | Bağlantı kesilir | Access ve refresh token anında 401 | T | MR-03 |
| MSAG-09 | A kuruluşunun üyesi B kuruluşunun bağlantısını listeler/keser | Görünmez, 404 | T | MR-03 |
| MSAG-10 | Bir token dakikada 121. araç çağrısını yapar | `rate_limited`, cihaza gitmez | T | MR-04 |
| MSAG-11 | Dakikada 21. yüksek riskli çağrı | `rate_limited` | T | MR-04 |
| MSAG-12 | Dakikada 11. onay isteği | `rate_limited`, e-posta gitmez | T | MR-04 |
| MSAG-13 | İki ayrı token aynı kullanıcıdan | Sınırlar birbirini etkilemez | T | MR-04 |
| MSAG-14 | Onay ekranı CSRF'siz POST, iframe içinde açılma, `deny` | Reddedilir; `frame-ancestors 'none'`; `access_denied` dönüşü | T | MR-05 |
| MSAG-15 | Onay ekranı istemci adını ve dönüş alan adını gösterir, dile göre çevrilir | HTML testinde görünür; sabit "ChatGPT" yok | T | MR-05 |
| MSAG-16 | Güvensiz dönüş adresiyle DCR; (varsa) CIMD özel IP'ye yönlenir | Reddedilir; özel/loopback adrese istek atılmaz | T | MR-08 |
| MSAG-17 | Her `tools/call` | Denetim kaydında bağlantı kimliği, istemci ve profil | T | MR-10 |
| MSAG-18 | Demo cihazı konteyneri | İç ağa erişemez, sır içermez, gece sıfırlanır; inceleme hesabı başka kiracıyı göremez | E | MR-09 |
| MSAG-19 | Araç işaretlemeleri ve açıklamaları | Risk sınıfıyla tutarlı; yıkıcı araç açıklaması onayı anar | T | MR-06 |
| MSAG-20 | Gizlilik politikasındaki saklama süreleri | Koddaki temizlik işleriyle aynı | T | MR-13 |
| MSAG-21 | Yayın commit'i | SG-01…SG-10 ve `marketplace-gate` yeşil; masaüstü/tray lockfile'ları da temiz | T | MR-17 |
| MSAG-22 | Bağımsız saldırgan incelemesi | Açık yüksek/kritik bulgu yok; rapor depoda | E | MR-18 |

## 7. Takvim (tahmini)

| Sprint | İşler | Tahmin |
| --- | --- | --- |
| 1 | MR-00, MR-01, MR-02, MR-04, MR-10 | 3–4 gün |
| 2 | MR-03, MR-05, MR-07, MR-11 | 3–4 gün |
| 3 | MR-06, MR-08, MR-09, MR-12, MR-13, MR-16 | 3–4 gün |
| 4 | MR-14, MR-15, MR-17, MR-18, MR-19, MR-20 | 2–3 gün |

Her sprint ayrı bir PR'dır ve CI + Security Gate yeşil olmadan birleşmez.

## 8. Owner kararları (2026-12-05)

1. §4 profil tanımları onaylandı: **MANAGED'da her değişiklik o çağrıya özel onay ister**;
   full trust, izin listesi ve otonom mod bu profilde onayı kaldırmaz.
2. Mevcut OAuth bağlantıları **TRUSTED** olarak taşınır.
3. Hız sınırları ilk sürümde **gateway düğümü başına bellek içi** tutulur.
4. Demo cihazı **mevcut Coolify sunucusunda**, iç ağa kapalı, her gece sıfırlanan ayrı bir konteynerde çalışır.

## 9. Bu planda yapılmayacaklar

- Ücretli plan/limit değişikliği (Free plandaki aylık araç çağrısı kotası aynen kalır).
- Cihaz seçimi bazında OAuth izni (yalnız şu cihazlar) — talep olursa V1.1.
- SOC 2 / dış sızma testi (Termius planı aşama 3, gelir oluşunca).

## 10. İlerleme

### Sprint 1 (2026-12-05): MR-01, MR-02, MR-04, MR-10

- **Kod:**
  - `gateway/src/mcp-call-context.ts`: profil, istek bağlamı ve hız sınırları.
  - Bağlantılar: `mcp.ts` (agent yolu, `edit_block`, zamanlanmış görevler), `ssh-connector.ts`, `approval-requests.ts`, `oauth-tokens.ts`.
  - Veritabanı: `oauth_sessions.profile`, `audit_logs.via`.
- **Testler:**
  - `test/marketplace-acceptance.mjs` (22 kontrol) CI'da `security-gate` işinde çalışır.
  - Kapsanan MSAG maddeleri: 01, 02, 03, 04, 05, 10, 11, 12, 13, 17. MR-07’nin ilk adımı da var: `targets_list` MANAGED bağlantıya her değişikliğin onay istediğini söyler.
  - Birim testleri: `src/mcp-call-context.test.ts`.
- **Mevcut testler:** `mcp-client-acceptance.mjs` bağlantıyı açıkça `trusted` yapar; bu test agent'ın kendi kurallarını sınar.
- **Açık:** `edit_block`'un MANAGED onay yolu çevrimiçi bir cihaz gerektirdiği için uçtan uca testte yok. Mantığı agent yolundaki onayla aynıdır; MR-17'de gerçek agent'lı teste eklenecek.

### Sprint 2 (2026-12-05): MR-03, MR-05, MR-07, MR-11

- **Kod:**
  - `gateway/src/connections.ts`: `/api/connections` (liste, profil değiştirme, bağlantı kesme), 6 dilli onay ekranı metinleri, e-postalar.
  - `oauth.ts`: onay ekranında profil seçimi; TRUSTED şifre ister. Profil, kod üzerinden bağlantıya taşınır.
  - `oauth-tokens.ts`: son kullanım zamanı.
  - Arayüz: `ui/src/pages/Connections.tsx` (Yapay zekâ → Bağlı uygulamalar), 6 dil.
- **MR-07:** `approval_required` yanıtları `approval_url` ve onay sayfası bağlantısını içerir: agent, SSH, zamanlanmış görev ve `edit_block`. `forbidden_by_profile` yanıtı `manage_url` içerir.
- **MR-11:** Yeni bağlantıda bağlantıyı kuran kişiye, TRUSTED'a genişletmede yöneticilere e-posta gider.
- **Testler:** `marketplace-acceptance.mjs` 49 kontrole çıktı; MSAG-06, 07, 08, 09, 14, 15 de kapsamda. `oauth-integration.mjs` onay ekranının dile göre çıktığını kontrol eder (varsayılan İngilizce, Türkçe isteğe Türkçe).
- **Dokümantasyon:** `/docs/ai-permissions` sayfasına bağlı uygulamalar ve profiller eklendi.

### Sprint 3 (2026-12-05): MR-06, MR-08, MR-09, MR-12, MR-13, MR-16

- **MR-06 (MSAG-19):**
  - Yıkıcı araçların açıklaması onay isteyebileceğini söyler (`tool-annotations.ts`, `annotate`).
  - MANAGED bağlantıya listelenen değiştiren araçlar "her değişiklikten önce sorar, `approval_url` ile onaylanınca aynı çağrıyı tekrarla" notunu taşır (`mcp.ts`, `listedTools`).
  - Kurallar testte: açıklama İngilizce ve dolu, başlık düz İngilizce, yıkıcı araç onayı anar (`tool-annotations.test.ts`).
  - `server_overview` açıklamasındaki Türkçe ifade ve `fs_mkdir`'ın kısa açıklaması düzeltildi; `local_tools.json` yeniden üretildi.
- **MR-08 (MSAG-16):** Client ID Metadata Documents (MCP yetkilendirme 2025-11-25).
  - Sunucu `client_id_metadata_document_supported: true` duyurur; DCR geriye uyumluluk için kalır.
  - URL biçimli `client_id` (yalnız https, yol zorunlu) `oauth-cimd.ts` ile çekilir:
    - Yönlendirme izlenmez; 5 sn süre ve 16 KiB sınırı var; yalnız JSON kabul edilir.
    - DNS çözümü yalnız genel adreslere izin verir ve bağlanılan adres kontrol edilen adrestir (DNS rebinding yok).
  - Belge doğrulaması:
    - `client_id` URL ile birebir aynı olmalı.
    - `client_name` ve geçerli `redirect_uris` zorunlu.
    - Gizli anahtar veya `private_key_jwt` isteyen belge reddedilir.
  - Önbellek: belge `oauth_clients` tablosunda `metadata_expires_at` süresince tutulur (Cache-Control `max-age`, 5 dk–24 sa).
  - Dönüş adreslerinin hepsi localhost olan CIMD istemcisi için onay ekranında 6 dilde uyarı gösterilir.
  - **Açık (Sprint 4, MR-17):** Claude ve ChatGPT ile gerçek bağlantı denemesi ve güncel dönüş adreslerinin doğrulanması. Bu ortamdan istemcilerin kendisine erişilemiyor.
- **MR-09 (MSAG-18):** `deploy/demo-device/` ve `gateway/src/review-account.ts`.
  - Konteyner:
    - Salt okunur kök dosya sistemi, yetkisiz kullanıcı, tüm yetkiler düşürülmüş, kaynak sınırları.
    - İzinli kök yalnız `/srv/demo` (tmpfs).
    - Root kapalı, çıktı maskeleme açık, güvenlik ağı açık.
    - Her gece UTC 03:00'te sıfırlanır.
  - `firewall.sh`: demo ağından özel, metadata ve sunucu adreslerine erişimi kapatır.
  - İnceleme hesabı yalnız kendi çalışma alanının sahibidir; betik başka bir kullanıcıyı değiştirmeyi reddeder.
  - Yerelde denendi:
    - İlk başlangıçta kayıt ve gateway bağlantısı çalıştı.
    - Yeniden başlangıçta örnek veriler sıfırlandı.
    - Cihaz `standard` güvende ve güvenlik ağı açık.
  - **Açık (owner onayı):** Coolify'da kaynağın açılması, `firewall.sh` ve canlı inceleme hesabı. Adımlar `deploy/demo-device/README.md` içinde.
- **MR-12:**
  - Kişi başına en çok 25 etkin bağlantı. 26.'sı onay ekranında 6 dilde gerekçe ve `/connections` bağlantısıyla reddedilir.
  - DCR kimlik doğrulamasız olduğu için kuruluş başına sınır yerine IP başına sınır (saatte 20) ve 90 günlük temizlik geçerli.
  - Onay e-postası seli MR-04'teki onay isteği sınırıyla (dakikada 10) kapalı.
- **MR-13 (MSAG-20):**
  - Gizlilik politikası (TR/EN) bağlı yapay zekâ uygulamalarını ve yapay zekâ sağlayıcısına giden veriyi anlatır.
  - Saklama süreleri: denetim 90 gün, onaylar 30, zamanlanmış çalıştırmalar 90, e-posta 30, yapay zekâ oturumları bağlantı kesilene ya da 30 gün kullanılmayana kadar, kullanılmayan uygulama kayıtları 90 gün.
  - `legal-retention.test.ts` politika metnini `db.ts` ve `oauth.ts`'deki sürelerle eşleştirir.
- **MR-16:** `/security` sayfasına "Connected AI apps" bölümü ve SSS eklendi: profiller, hız sınırları, onay akışı, bağlantı kesme.
- **Testler:**
  - `marketplace-acceptance.mjs` 54 kontrol; MR-12 ve MR-08 (özel adresli CIMD reddi, saklanmaması) eklendi.
  - Birim testleri: `oauth-cimd.test.ts` (7), `demo-device.test.ts` (3), `legal-retention.test.ts`, `tool-annotations.test.ts`.

### Sprint 4 (2026-12-05): MR-14, MR-15, MR-17, MR-18

- **MR-17 (MSAG-21):** Kabul testi ayrı CI işi `marketplace-gate` oldu ve `REQUIRED_CI_JOBS` listesine girdi. Kırmızıysa production'a çıkış engellenir.
- **MR-14:**
  - Başvuru kiti `docs/marketplace/DIRECTORY_SUBMISSIONS.md` altına taşındı. İçinde CIMD/DCR, profiller, hız sınırları ve demo cihazı örnekleri var.
  - İnceleyici rehberi: `docs/marketplace/REVIEW_GUIDE.md` (İngilizce).
  - Kanıt tablosu: `docs/marketplace/MSAG_EVIDENCE.md`.
- **MR-15:**
  - Görselleri `gateway/test/listing-screenshots.mjs` üretir: 1440×900, demo verisi. Çıktı `docs/marketplace/listing/`: bağlantılar, onaylar, cihazlar, MCP, denetim kaydı, logo 512/256/128/64.
  - Denetim kaydı sayfası her kaydın hangi uygulama ve profille yapıldığını gösterir.
  - `llms.txt` ve JSON-LD profilleri anlatır.
- **MR-18 (MSAG-22):** Bağımsız inceleme raporu `docs/marketplace/MSAG-22-REVIEW.md` içinde.
  - Düzeltilenler:
    - F-1 (High): `url_fetch` DNS rebinding. Ortak `public-net.ts`: adres soket bağlanırken kontrol edilir.
    - F-2: CIMD isteğinde toplam süre sınırı yoktu.
    - F-3: DCR güvensiz dönüş adresleri artık testte.
    - F-5: demo ağından yalnız 80/443 ve DNS çıkışı.
    - F-6: şifre sıfırlanınca veya değişince yapay zekâ bağlantıları kesilir.
    - F-7: `devices_list` ve `app_errors` denetime yazılır.
    - F-9: `terminal_resize` salt okunurda yok.
    - Bağlantı kurulunca `connection.create` denetim kaydı ve bildirim.
  - F-8 kısmen düzeltildi.
  - F-4 V1.1'e ertelendi.
  - Açık High/Critical bulgu yok.
- **Testler:** `marketplace-acceptance.mjs` 64 kontrol; `dc-compat.test.ts` rebinding ve süre sınırı testleri.
- **Açık (owner):**
  - MR-19: Gerçek Claude ve ChatGPT ile canlı doğrulama (`MSAG_EVIDENCE.md`, "Elle yapılacak canlı doğrulama"). Önce şunlar kurulmalı: demo cihazı (Coolify ve `firewall.sh`) ve inceleme hesabı (şifreyi owner seçer).
  - MR-20: Dizin başvuruları. 1 numaralı görsel (yapay zekâ sohbetinden) gerçek istemciden elle alınacak.
