# WECOMMANDER Ortaklık (Affiliate) Programı — Plan

- **Tarih:** 2026-11-30 · **Durum:** 1–5. adımlar uygulandı (aşağıda §9)
- **Karar:** Para ödenen, başvuruyla katılınan ortaklık programı. Paddle Billing canlı.
- **İlke:** Takip birinci taraf ve sunucu tarafında yapılır; üçüncü taraf script ve çerez kullanılmaz (`docs/GROWTH_ANALYTICS.md` ile uyumlu).

## 1. Paddle'ın rolü (önemli)

Paddle Billing tahsilatı yapar ve satıcı (Merchant of Record) olarak vergiyi yönetir,
ancak **ortaklara komisyon ödemesi yapmaz**. Paddle Classic'teki gelir paylaşımı
Billing'de yoktur. Bu yüzden:

- **Kaynak:** Komisyonun dayanağı Paddle verisidir. `transaction.completed` olayındaki
  net tutar kullanılır (vergi ve Paddle ücreti düşülmüş tutar, `details.totals` /
  `payout_totals`). İadeler `adjustment.created` / `adjustment.updated` olaylarından gelir.
- **Ödeme:** Komisyon Paddle'dan gelen satıcı ödemesinden sonra bizim tarafımızdan
  yapılır. Faz 1'de ayda bir Wise Business toplu ödeme veya PayPal ile elle yapılır,
  konsolda "ödendi" olarak işaretlenir. Faz 3'te Wise API ile otomatikleştirilir.
- **Alternatif:** Takibi bir SaaS araca devretmek (Tolt, Partnero, FirstPromoter gibi
  Paddle Billing destekleyenler). Ödeme otomasyonu hazır gelir, ama sayfaya
  çerez/JS ekler ve gizlilik çizgisini bozar. Önerilen yol: **kendi takibimiz + elle ödeme**,
  ortak sayısı 30–50'yi geçince yeniden değerlendirilir.

## 2. Program kuralları (önerilen varsayılanlar, konsoldan değiştirilebilir)

| Kural | Varsayılan |
|---|---|
| Komisyon | Net tutarın %30'u, ilk 12 ay (tekrarlayan) |
| Atıf penceresi | Tıklamadan sonra 60 gün, ilk dokunuş kazanır |
| Bekletme | Ödeme tarihinden itibaren 45 gün (iade süresi + Paddle ödeme döngüsü) |
| Minimum ödeme | 50 USD, altı bir sonraki aya devreder |
| Ödeme günü | Her ayın 15'i, önceki ayların onaylanmış komisyonları |
| Para birimi | USD |
| Katılım | Başvuru ve elle onay (super-admin) |
| Yasaklar | Kendi kendini davet, marka adına reklam (PPC brand bidding), sahte indirim sitesi, spam |

İade, chargeback veya `adjustment` gelirse ilgili komisyon `reversed` olur. Komisyon
zaten ödenmişse negatif bakiye olarak bir sonraki ödemeden düşülür.

## 3. Veri modeli (`gateway/src/db.ts`)

```sql
create table if not exists affiliates (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete restrict,
  code text not null unique,                -- link kodu: ?via=code
  status text not null default 'pending',   -- pending | active | suspended | rejected
  commission_bps int not null default 3000, -- 3000 = %30
  commission_months int not null default 12,
  payout_method text,                       -- wise | paypal
  payout_details_enc bytea,                 -- AES-256-GCM (mail outbox ile aynı anahtar düzeni)
  tax_form_status text,                     -- W-8BEN/W-9 veya fatura bilgisi alındı mı
  application jsonb not null default '{}',  -- kanal, kitle, URL'ler
  created_at timestamptz not null default now(),
  approved_at timestamptz
);

create table if not exists affiliate_referrals (
  organization_id uuid primary key references organizations(id) on delete cascade,
  affiliate_id uuid not null references affiliates(id),
  attributed_at timestamptz not null default now(),
  first_paid_at timestamptz,
  source text not null default 'link'       -- link | manual (konsoldan atama)
);

create table if not exists affiliate_commissions (
  id uuid primary key default gen_random_uuid(),
  affiliate_id uuid not null references affiliates(id),
  organization_id uuid not null references organizations(id),
  paddle_transaction_id text not null unique,
  currency text not null,
  net_amount_cents bigint not null,
  commission_cents bigint not null,
  status text not null default 'pending',   -- pending | approved | paid | reversed
  available_at timestamptz not null,        -- ödeme tarihi + bekletme süresi
  payout_id uuid,
  created_at timestamptz not null default now()
);

create table if not exists affiliate_payouts (
  id uuid primary key default gen_random_uuid(),
  affiliate_id uuid not null references affiliates(id),
  amount_cents bigint not null,
  currency text not null,
  method text not null,
  external_reference text,                  -- Wise/PayPal işlem no
  status text not null default 'draft',     -- draft | sent | failed
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
```

Tıklamalar kişi bazında saklanmaz. Mevcut `analytics_daily` tablosuna
`kind='aff_click', key=<code>` günlük sayacı eklenir.

## 4. Atıf akışı (çerezsiz)

1. Ziyaretçi `https://wecommander.app/?via=abc123` adresine gelir. Sunucu kodu
   doğrular ve `aff_click` sayacını artırır.
2. UI, `via` değerini sayfa içi navigasyonda URL'de taşır ve `/register`
   formuna gizli alan olarak geçirir. Depolama kullanılmaz.
   - Bilinen sınırlama: Ziyaretçi siteyi kapatıp 3 gün sonra doğrudan gelirse atıf
     kaybolur. Bunu telafi etmek için kayıt formunda isteğe bağlı bir
     "Davet/ortak kodu" alanı bulunur.
   - Atıf penceresini gerçekten 60 güne çıkarmak için birinci taraf, httpOnly ve
     sadece `via` varken yazılan tek bir çerez gerekir. Bu bir **karar noktasıdır**
     (§8). Gizlilik politikasına bir satır eklenmesi gerekir.
3. `/api/auth/signup` → `pending_signups.affiliate_code` kolonu eklenir.
4. `/api/auth/signup/verify` organizasyonu oluştururken kod aktif bir ortağa
   aitse `affiliate_referrals` satırını yazar. Ortağın kendi e-postası veya
   e-posta domaini aynıysa kayıt yazılmaz.

## 5. Paddle webhook değişiklikleri (`gateway/src/paddle.ts`)

- Paddle notification destination'a şu olaylar eklenir: `transaction.completed`,
  `adjustment.created`, `adjustment.updated`.
- `handlePaddleWebhook` şu an `subscription.*` dışındakileri yok sayıyor
  (`paddle.ts:159`). `transaction.*` ve `adjustment.*` için ayrı bir dal açılır.
  Aynı HMAC doğrulaması ve `billing_events` idempotency mantığı kullanılır.
- `transaction.completed` geldiğinde:
  1. `custom_data.organizationId` güvenilir kabul edilmez. Organizasyon,
     `subscription_id` üzerinden `organization_subscriptions` tablosundan bulunur.
  2. Organizasyonun `affiliate_referrals` kaydı varsa, `first_paid_at` + 12 ay
     içindeyse ve ortak aktifse bir `affiliate_commissions` satırı (pending) oluşur.
     `paddle_transaction_id` unique olduğu için tekrar gelen webhook çift komisyon
     yaratmaz.
- `adjustment.*` (refund, chargeback, credit) geldiğinde ilgili transaction'ın
  komisyonu oransal olarak düşürülür veya `reversed` yapılır.
- Günlük timer (`housekeeping` yanında) `available_at` tarihi geçen pending
  komisyonları `approved` yapar.

## 6. Ekranlar

**Ortak paneli — `/partner`** (giriş yapmış kullanıcı)
- Başvuru formu: kanal, kitle büyüklüğü, URL'ler, program şartlarını kabul.
- Onaydan sonra:
  - Link ve kopyala düğmesi.
  - 30/90 günlük tıklama, kayıt ve ücretli dönüşüm sayıları.
  - Pending, approved ve paid bakiye.
  - Ödeme geçmişi.
- Ödeme bilgisi (Wise e-posta veya PayPal) ve vergi formu durumu.
- Müşteri e-postaları ortağa **gösterilmez**. Sadece "Workspace #12, Pro, 2026-12" gibi anonim satırlar görünür.

**Konsol — Growth → Partners** (`gateway/ui/src/pages/Growth.tsx` yanında)
- Başvurular: onayla, reddet, oran özelleştir.
- Ortak listesi ve performans.
- Ödeme hazırlığı:
  - Bu ay ödenecekler listesi (eşik üstü approved bakiyeler).
  - Wise toplu ödeme için CSV dışa aktarma.
  - Gönderildikten sonra "ödendi" işaretleme ve referans no girme.
- Bir organizasyonu bir ortağa elle atama (destek vakaları için).
- Tüm işlemler `platform_admin_audit` tablosuna yazılır.

**Halka açık sayfa — `/partners`**
- Program şartları, komisyon oranı, SSS, başvuru düğmesi. `site-content` CMS üzerinden düzenlenir.

## 7. Uygulama sırası

| Adım | İçerik | Tahmini |
|---|---|---|
| 1 | Şema, `affiliates` CRUD, konsol başvuru onayı, `/partner` başvuru formu | 1–2 gün |
| 2 | `?via=` atıfı, signup/verify entegrasyonu, `aff_click` sayacı + testler | 1 gün |
| 3 | `transaction.completed` / `adjustment.*` işleme, komisyon hesabı + testler (`paddle.test.ts`) | 1–2 gün |
| 4 | Ortak paneli istatistik/bakiye, konsol ödeme ekranı + CSV | 1–2 gün |
| 5 | `/partners` sayfası, şartlar metni, gizlilik politikası güncellemesi | 0,5 gün |
| 6 | Paddle sandbox'ta uçtan uca test, ardından canlıda webhook olaylarının eklenmesi | 0,5 gün |

## 8. Kararlar (2026-11-30)

1. **Çerez:** Evet. `via` ile gelindiğinde tek bir birinci taraf, httpOnly çerez
   (`wc_via`, 60 gün, sadece ortak kodu) yazılır. Gizlilik politikasına bir satır eklenir.
2. **Komisyon:** %30, ilk 12 ay.
3. **Müşteriye indirim:** Ortak linkiyle gelen müşteriye ilk ay %20 indirim.
   Tek bir Paddle discount (`PADDLE_AFFILIATE_DISCOUNT_ID`) checkout'a otomatik
   eklenir. Komisyon indirim sonrası net tutardan hesaplanır.
4. **Ödeme aracı:** Açık. Hedef, Paddle'ın satıcı ödemesini doğrudan ortaklara
   ödeme yapılacak hesaba almak (PayPal Business veya Payoneer). Böylece aracıya
   ayrıca para yüklenmez. Paddle panelinde hangi yöntemlerin açık olduğu doğrulanacak.
5. **Vergi:** Muhasebeciyle netleştirilecek (yurt dışı hizmet alımı, olası stopaj ve
   KDV sorumluluğu, çifte vergilendirmeyi önleme anlaşmaları). Kod her ortak için
   aylık **komisyon dökümü** (PDF/CSV) üretir: dönem, işlem listesi, tutar, ödeme
   referansı. Bu belge muhasebeye kayıt dayanağı olarak verilir.

## 9. Uygulama durumu (2026-11-30)

Yapılanlar:
- **Kod:**
  - `gateway/src/affiliates.ts`: atıf, komisyon, iade, bakiye, ödeme ve CSV mantığı.
  - Tablolar `gateway/src/db.ts` içinde.
  - Testler `gateway/src/affiliates.test.ts` içinde.
- **Plandan sapmalar:**
  - Komisyonlar tek bir `affiliate_ledger` tablosunda tutulur. Her kaydın durumu
    (bekliyor / ödenebilir / ödeme hazırlanıyor / ödendi) tarihinden ve
    ödemesinden hesaplanır; ayrı bir timer yoktur.
  - Ödeme e-postası şifrelenmeden saklanır (kullanıcı e-postalarıyla aynı düzey).
- **Ekranlar:**
  - Ortak paneli `/partner`.
  - Tanıtım sayfası `/partners`.
  - Kayıt formunda "Ortak kodu" alanı.
  - Konsolda Büyüme → Ortaklar.
- **E-posta:** Başvuru onaylanınca veya reddedilince ortağa e-posta gider.
- **Kurulum adımları:** `docs/PADDLE_SETUP.md` → "Partner (affiliate) program".

Canlıya alma (2026-12-01):
1. Paddle bildirim hedefine (WECOMMANDER Production Webhook) `transaction.completed`, `adjustment.created` ve `adjustment.updated` olayları eklendi.
2. Paddle'da indirim oluşturuldu: `dsc_01m8rwxyxxg1ydx9ggh9q83c2p`.
   - %20, yalnızca ilk ödeme.
   - Sadece Wecommander Pro ve Team ürünlerinde geçerli; checkout'ta kodla kullanılamaz.
   - Coolify'a `PADDLE_AFFILIATE_DISCOUNT_ID` olarak girildi.
3. Gizlilik politikasının yerleşik metnine `wc_via` çerezi ve ortaklık verileri eklendi. Hukuki CMS'te yayımlanmış bir sürüm olursa oraya da eklenmeli.
4. Açık: Muhasebeciyle vergi ve belge düzeni (§8.5) ve Paddle ödeme yöntemi (§8.4) netleşmeli.
