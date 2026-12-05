# MSAG kanıt raporu (Marketplace Release V1)

Her MSAG maddesi bir testle (T) ya da kayıtlı bir elle kontrolle (E) kapanır
(plan §6). T maddeleri her PR'da ve `main`'e her push'ta çalışır. CI işi
`marketplace-gate` `REQUIRED_CI_JOBS` listesinde olduğu için kırmızıysa
production'a çıkış engellenir (`scripts/release-gate.mjs`).

- **Kabul testi:** `gateway/test/marketplace-acceptance.mjs`. Canlı bir gateway ve PostgreSQL'e karşı 64 kontrol yapar (e-posta ayarlıysa; CI'da ayarlı). Kontrol adları aşağıdaki kimlikle başlar.
- **Birim testleri:** `gateway/src/*.test.ts` (`npm test`, CI işi `gateway`).

Durum tarihi: 2026-12-05.

| ID | Kapatan test / kontrol | Durum |
| --- | --- | --- |
| MSAG-01 | Kabul: "a new OAuth connection starts with the managed profile" | T, geçiyor |
| MSAG-02 | Kabul: full trust cihazda MANAGED bağlantının `process_exec` ve `fs_write` çağrıları onay ister; TRUSTED kontrol örneği onaysız çalışır | T, geçiyor |
| MSAG-03 | Kabul: izin listesindeki komut ve otonom moddaki cihaz MANAGED'da yine onay ister (kontrol: TRUSTED ikisini de kullanır) | T, geçiyor |
| MSAG-04 | Kabul: MANAGED bağlantıyla zamanlanmış görev oluşturmak onay ister | T, geçiyor |
| MSAG-05 | Kabul: READ_ONLY `tools/list` yalnız okuma araçları; `fs_write` → `forbidden_by_profile`; ret denetimde | T, geçiyor |
| MSAG-06 | Kabul: OAuth token'ı `/api/connections`'a erişemez (401) | T, geçiyor |
| MSAG-07 | Kabul: TRUSTED'a şifresiz/yanlış şifreyle genişletme reddedilir; şifreyle olur, yöneticilere e-posta kuyruğa girer; onay ekranında şifresiz TRUSTED kod vermez | T, geçiyor |
| MSAG-08 | Kabul: bağlantı kesilince token 401 | T, geçiyor |
| MSAG-09 | Kabul: başka çalışma alanı listeleyemez, kesemez, profil değiştiremez (404) | T, geçiyor |
| MSAG-10 | Kabul: 121. çağrı `rate_limited`, `retry_after_seconds` var | T, geçiyor |
| MSAG-11 | Kabul: 21. yüksek riskli çağrı `rate_limited` | T, geçiyor |
| MSAG-12 | Kabul: 11. onay isteği `rate_limited`, yalnız 10 istek saklanır | T, geçiyor |
| MSAG-13 | Kabul: aynı kişinin başka bağlantısı sınırdan etkilenmez | T, geçiyor |
| MSAG-14 | Kabul: CSRF'siz POST reddedilir, `frame-ancestors 'none'`, `deny` → `access_denied` | T, geçiyor |
| MSAG-15 | Kabul: istemci adı ve dönüş alan adı görünür, TR/EN çeviri, `managed` seçili; `connections.test.ts` 6 dil ve kaçış | T, geçiyor |
| MSAG-16 | Kabul: güvensiz dönüş adresli DCR reddedilir; özel/loopback/metadata adresli CIMD reddedilir ve saklanmaz. `oauth-cimd.test.ts`: DNS çözümünde özel adres reddi (rebinding), belge doğrulaması | T, geçiyor |
| MSAG-17 | Kabul: her denetim kaydında `via` = bağlantı, istemci, profil; bağlantı kurulunca `connection.create` kaydı yazılır. Arayüzde denetim kaydı uygulamayı ve profili gösterir | T, geçiyor |
| MSAG-18 | `demo-device.test.ts` (statik: salt okunur, yetkisiz, sırsız, root kapalı, gece sıfırlama, güvenlik duvarı kuralları). Ağ yalıtımı ve kiracı ayrımı sunucuda elle: `deploy/demo-device/README.md` adım 5 | T + E. Elle kontrol, demo cihazı kurulunca yapılacak |
| MSAG-19 | `tool-annotations.test.ts`: işaretlemeler risk sınıfıyla tutarlı, açıklamalar İngilizce ve dolu, yıkıcı araç onayı anar; `mcp-call-context.test.ts`: MANAGED notu | T, geçiyor |
| MSAG-20 | `legal-retention.test.ts`: gizlilik politikasındaki süreler `db.ts`/`oauth.ts` temizlik işleriyle aynı | T, geçiyor |
| MSAG-21 | `scripts/release-gate.mjs`: `security-gate` (SG-01…06), `security-dependencies` (SG-07…10) ve `marketplace-gate` yeşil değilse yayın yok; `release-gate.test.mjs` | T, geçiyor |
| MSAG-22 | Bağımsız güvenlik incelemesi: `docs/marketplace/MSAG-22-REVIEW.md`. Düzeltmelerin testleri: `dc-compat.test.ts` (F-1 rebinding, F-2 süre sınırı), kabul testi (F-6: şifre değişince OAuth token 401), `demo-device.test.ts` (F-5 yalnız 80/443 çıkış) | E, kapandı. Açık High/Critical yok; F-4 V1.1'e ertelendi |

## Elle yapılacak canlı doğrulama (MR-19)

Gerçek Claude ve ChatGPT istemcileriyle, inceleme hesabıyla, yayından sonra:

1. Claude: Settings → Connectors → Add custom connector → `https://wecommander.app/mcp`. ChatGPT: geliştirici modunda aynı adres.
2. Onay ekranında istemci adı ve dönüş alan adı doğru (Claude: `claude.ai`, ChatGPT: `chatgpt.com`). Profil "Ask before every change".
3. Okuma: `devices_list`, `log_query` onaysız çalışır.
4. Değişiklik: `edit_block` önce `approval_required` ve `approval_url` döner. Onaydan sonra aynı çağrı çalışır.
5. `/connections` sayfasında "Read only" seçilince değiştiren araçlar listeden kalkar ve çağrıları reddedilir.
6. Bağlantıyı kes: sonraki çağrı 401 alır, istemci yeniden giriş ister.
7. Denetim kaydında her çağrı uygulama ve profille görünür.

Sonuçlar tarihle birlikte bu bölüme yazılır.
