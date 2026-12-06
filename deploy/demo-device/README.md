# Demo cihazı ve inceleme hesabı (MR-09)

Claude ve ChatGPT dizin incelemecileri WECOMMANDER'ı gerçek bir cihazla
denesin diye ayrı bir konteyner. İçinde gerçek agent, örnek bir proje,
loglar ve notlar var. Hiçbir sır içermez, iç ağa erişemez, her gece sıfırlanır.

## Neler var

| Dosya | Ne yapar |
| --- | --- |
| `Dockerfile` | Agent'ı kaynaktan derler, `demo` (uid 10001) kullanıcısıyla çalıştırır. |
| `entrypoint.sh` | Her başlangıçta `/srv/demo`'yu `seed/`'den yeniden kurar, ilk başlangıçta cihazı kaydeder, sıfırlama saatine (UTC 03:00) kadar çalışıp çıkar. |
| `docker-compose.yml` | Salt okunur kök dosya sistemi, tüm yetkiler düşürülmüş, `no-new-privileges`, bellek/CPU/işlem sınırı, ayrı köprü ağ (`wc-demo0`). |
| `firewall.sh` | Sunucuda bir kez çalıştırılır: demo ağından özel, loopback, link-local ve metadata adreslerine ve sunucunun kendisine gidişi kapatır. |
| `seed/` | Örnek veriler (`projects/shop-api`, `logs/`, `notes/`). |
| `gateway/src/review-account.ts` | İnceleme hesabını ve cihaz eşleştirme kodunu üretir. |

## Cihazın sınırları

- İzinli kök yalnız `/srv/demo` (tmpfs, 64 MB). Dosya sistemi dışında yazılabilir yer `/tmp` ve `/home/demo` (tmpfs).
- Root kapalı (`allow_root off`), çıktı maskeleme açık; ikisi her başlangıçta yeniden uygulanır.
- Güvenlik ağı açık (cihaz varsayılanı). Güven düzeyi `standard`: komutlar onay ister.
- Cihaz jetonu yalnız `demo-state` biriminde (`/state/agent.json`, 600). İmajda ve ortam değişkenlerinde sır yok; `PAIRING_CODE` tek kullanımlık ve 10 dakikalıktır.
- Her gece UTC 03:00'te agent çıkar, Docker yeniden başlatır, örnek veriler baştan kurulur.

## Kurulum (owner onayıyla)

1. Gateway konteynerinde inceleme hesabını kur ve eşleştirme kodunu al:

   ```bash
   printf '%s' "$REVIEW_PASSWORD" | node dist/review-account.js review@wecommander.app
   ```

   Hesap yalnız `WECOMMANDER Review` çalışma alanının sahibidir, platform
   yöneticisi değildir; başka kiracı göremez. Tekrar çalıştırmak şifreyi
   yeniler ve yeni kod verir. Komut başka bir kullanıcının şifresini
   değiştirmeyi reddeder.

2. Sunucuda, Coolify'ın dışında, `docker compose` ile (Coolify her kaynağa
   kendi köprü ağını ekler; demo konteyneri o ağdan `firewall.sh`'ın
   kurallarını atlayarak çıkabilirdi):

   ```bash
   sudo git clone --branch production https://github.com/orhanbal/webrising-commender.git /opt/wecommander-demo
   cd /opt/wecommander-demo
   sudo docker compose -p wc-demo -f deploy/demo-device/docker-compose.yml build
   ```

3. Güvenlik duvarı her açılışta kurulsun diye bir systemd birimi
   (`/etc/systemd/system/wc-demo-firewall.service`, `ExecStart=/bin/sh
   /opt/wecommander-demo/deploy/demo-device/firewall.sh`, `After=docker.service`):
   `sudo systemctl enable --now wc-demo-firewall`.

4. Eşleştirme koduyla ilk başlangıç, sonra kodsuz yeniden oluşturma (kod
   tek kullanımlıktır; cihaz jetonu `demo-state` biriminde kalır):

   ```bash
   sudo PAIRING_CODE=<1. adımdaki kod> docker compose -p wc-demo -f deploy/demo-device/docker-compose.yml up -d
   sudo docker compose -p wc-demo -f deploy/demo-device/docker-compose.yml up -d --force-recreate
   ```

   Güncelleme: `git pull`, `build`, `up -d`.

5. Kontrol (MSAG-18):
   - Yönetim merkezinde `WECOMMANDER Review` altında `demo-server` çevrimiçi.
   - Konteynerde `getent hosts coolify-db` gibi iç adlar ve `10.0.0.1`, `172.17.0.1`, `169.254.169.254` erişilemez; `https://wecommander.app` erişilir.
   - `docker inspect` çıktısında ortamda sır yok.
   - İnceleme hesabıyla `/connections` ve cihaz listesi yalnız kendi çalışma alanını gösterir.

## İncelemeciye verilecek bilgiler

- MCP sunucu adresi: `https://wecommander.app/mcp`
- Hesap: `review@wecommander.app` ve şifre (dizin başvuru formunun gizli alanına).
- Önerilen denemeler: `devices_list`, `fs_read /srv/demo/projects/shop-api/src/server.js`,
  `log_query /srv/demo/logs/app.log` (hata satırını bul), `fs_write` ile bir dosya
  değişikliği (MANAGED profilde onay ister, `approval_url` ile onaylanır).
