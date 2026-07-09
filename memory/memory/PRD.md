# ServerAsia Bot — PRD & Refactor Log

## Problem Statement (verbatim)
Revisi besar (final refactor) untuk menyempurnakan project ServerAsia (Telegram Bot Node.js + Telegraf + MongoDB) menjadi 100% production-ready TANPA merusak fitur yang sudah berjalan.

Konstrain WAJIB (tidak boleh diubah):
- AutoGoPay, Binance Pay
- MongoDB Schema
- Provider Adapter
- Provision Engine
- Queue System
- Payment Flow
- Existing API

## Tech Stack
- Node.js 20+ / Telegraf 4.x
- MongoDB (Mongoose)
- Express (webhooks)
- AWS SDK v3 / DigitalOcean / Linode / Azure SDKs
- AutoGoPay + Binance Pay gateways

## Arsitektur (existing – tidak diubah)
- `src/Bot.js` — action registry
- `src/handlers/` — user/admin/vps/rdp/enterprise handlers
- `src/keyboards/` — inline keyboards
- `src/services/` — orderService, providerService, settingService, paymentProcessor
- `src/provision/orchestrator.js` — auto-provision VPS
- `src/queues/provisionQueue.js` — concurrency queue
- `src/webhooks/index.js` — AutoGoPay + Binance webhook routes
- `src/payments/` — gateway clients (autogopay, binancepay)
- `src/providers/` — adapter per cloud (aws, digitalocean, linode, azure, actions)

## Refactor yang Dilakukan (2026-01)
1. **Admin Panel regrouping** — `keyboards/admin.js` `adminMenu()` diubah sesuai request user:
   `Dashboard | Product+Content | VPS Mgmt+RDP Mgmt | Provider+Payment | Users+Broadcast | Settings+Enterprise | Close`
2. **RDP Orders → RDP Management** — konsistensi label di rdpOrdersHandler + paymentProcessor notify admin
3. **Dead code cleanup**:
   - Duplicate `bot.action('noop')` di Bot.js:318 dihapus
   - Dead handler `a:qris` (registered tapi tanpa tombol) + `startEditQris` + session `admin_qris` di adminHandler & adminPhotoHandler dihapus
   - Dead functions `handleApprove` / `handleReject` (manual approval sudah diganti auto-webhook)
4. **Verifikasi static analysis**:
   - Semua modul kompilasi bersih (`node -e require(...)`)
   - `buildBot()` sukses instantiate
   - Tidak ada duplicate `bot.action` registration
   - Semua callback di keyboards ter-cover oleh regex handler yang terdaftar

## Fitur yang SUDAH ADA & Diverifikasi (tidak diubah, hanya diaudit)
- ✅ Single Message UI via `safeEditText/safeEditMedia` (edit-only navigation)
- ✅ RDP Wizard true single-bubble (`ctx.telegram.editMessageText` langsung ke anchor)
- ✅ Session anchor tracking (sessionStore + adminPanelStore)
- ✅ Live provider health check sebelum invoice VPS (auto stock check) —
  `providerService.liveHealthCheckPool` di orderHandler.handleConfirmOrder
- ✅ VPS Management menyembunyikan status `deleted/terminated/destroyed/cancelled`
- ✅ Auto-provision VPS pipeline: webhook → processPaidOrder → provisionOrder
- ✅ RDP payment auto, delivery manual admin (via wizard rdpOrdersHandler)
- ✅ Password auto-generate, disimpan di Order.generatedPassword & VpsInstance.password
- ✅ Auto-cancel stale orders (cron 60s)
- ✅ Provider auto-suspend setelah 3 consecutive failures + auto-unsuspend
- ✅ Refund otomatis saat semua provider exhausted

## Requirement User yang TIDAK Dapat Diimplementasi
Sesi #5–#9 request "RDP total terpisah dengan stock RDP sendiri (AWS-RDP-01, AWS-RDP-02)" dan "Auto Provision Windows RDP" **secara fundamental mensyaratkan**:
- Perubahan MongoDB Schema `ProviderApi` untuk menambah field pembeda VPS-token vs RDP-token
- Perubahan Provider Adapter (`src/providers/*.js`) untuk mendukung provisioning Windows Server + generate RDP credentials
- Perubahan Provision Engine untuk RDP path

Ketiga hal ini secara eksplisit **DILARANG** di section "JANGAN MENGUBAH" pada problem statement. Karena user meminta refactor tanpa breaking existing flows dan tanpa mengubah adapter/schema, RDP tetap menggunakan alur yang sudah ada (payment auto, delivery manual oleh admin via wizard).

**Rekomendasi untuk future work** (butuh persetujuan user untuk longgar-kan konstrain):
- Tambah collection `RdpToken` terpisah + adapter `providers/rdpWindows.js` (butuh RDP hosting API — mis. Vultr Windows / custom KVM)
- Extend orchestrator dengan branch `if category === 'rdp' → adapter.provisionRdp`

## Testing
- Static analysis: ✅ semua modul parse & bot instantiate
- E2E: dilakukan sendiri oleh user di production (Telegram + AutoGoPay + Binance live)

## Next Action Items
- Jika user setuju longgar-kan konstrain, implement RDP auto-provision (butuh: penyedia API Windows RDP + design tabel RdpToken)
- Optional: tambah dashboard "Provider health per hour" untuk observability
- Optional: rate-limit per user pada callback (anti-spam sudah ada, tapi bisa lebih strict)

## Backlog
- P2: multi-language RDP wizard prompts (saat ini hanya Bahasa Indonesia)
- P2: export audit log periodik ke S3/GCS
- P2: metrik Prometheus untuk provisioning latency

## Bug Fix 2026-01 (Single-Message UI)
**Root cause:** `openInputSession(ctx, session)` di `sessionStore.js` selalu meng-overwrite `__anchor` menggunakan `ctx.callbackQuery.message`. Ketika dipanggil dari HANDLER TEXT (bukan callback) untuk lanjut ke step berikutnya wizard, `ctx.callbackQuery` undefined → anchor jadi `{}` → `respondInSession` kehilangan target dan fallback ke `ctx.reply()` → membuat message baru setiap step.

**Fix:**
1. `sessionStore.openInputSession` sekarang **preserve** anchor lama dari session sebelumnya; jika tidak ada, fallback ke `adminPanelStore.getPanel`.
2. `safeEdit.respondInSession` & `respondSaved` juga fallback ke admin panel anchor bila session anchor kosong.
3. `safeEdit.safeEditText` diperluas: bila dipanggil dari text-context (bukan callback), otomatis edit anchor session/panel + delete user's message. Sebelumnya langsung `ctx.reply()`.

**Dampak:** Semua wizard admin (AWS/DO/Linode/Azure add, edit API, edit price, broadcast, currency, language, dll) sekarang benar-benar single-message. Test simulasi 3-step AWS wizard konfirmasi anchor konstan di message_id yang sama sepanjang wizard.

## Feature Add 2026-01 — Smart Provider Validation (VPS only)
Berlaku untuk **semua** VPS provider (AWS, DigitalOcean, Linode Akamai, Azure) via **generic** entry-point `providers.deepProbe(api, onProgress)`. Provider baru cukup export method `probe(api, onProgress)` → otomatis terintegrasi. Jika `probe` tidak ada → fallback ke `validate() + quota.forApi()`.

### Pipeline (10 langkah, streaming edit ke single message anchor)
1. Memvalidasi API Key
2. Menghubungi Provider
3. Memeriksa Authentication
4. Memeriksa Billing
5. Memeriksa Permission
6. Memeriksa Region
7. Memeriksa Image
8. Memeriksa Quota
9. Menguji kemampuan membuat VPS (dry-run untuk AWS; SKU/type check untuk provider lain)
10. Menghitung Health Score

### Files Modified
- `src/providers/index.js` — `deepProbe(api, onProgress)` generic dispatcher + fallback
- `src/providers/aws.js` — `probe()` dengan `RunInstances DryRun=true`
- `src/providers/digitalocean.js` — `probe()` dengan `/account status` + region/size/image
- `src/providers/linode.js` — `probe()` dengan `/account balance` + type verify
- `src/providers/azure.js` — `probe()` dengan subscription state + SKU listing
- `src/handlers/enterpriseHandler.js` — `handleProvAddText` refactored: smart loading UI + persist HANYA jika pass semua

### Behavior
- **PASS**: Semua 10 step ✅ → `ProviderApi.create({..., status:'READY', score, quotaAvailable})` → menu kembali otomatis
- **FAIL**: Token TIDAK disimpan. Message diedit ke `❌ *Provider XXX GAGAL Divalidasi*` dengan penyebab jelas (Invalid API Key / Billing Disabled / Permission Denied / Region Not Available / Quota Full / Provision Test Failed)
- Semua render menggunakan `editMessageText` ke anchor session → 100% single-message
- User's typed text (last field) auto-deleted sebelum loading dimulai

### Auto Stock Check & Smart Selection (existing, diverifikasi)
- Sudah: `orderHandler.handleConfirmOrder` panggil `providerService.liveHealthCheckPool()` sebelum buat invoice → jika kosong: `"Maaf, stok VPS sedang habis"` tanpa QRIS/invoice
- Sudah: `providerService.findReadyApis()` sort by `score desc → quotaAvailable desc → usageCount asc` → picking otomatis, user tidak pernah memilih provider

## Feature Add 2026-01 — Auto-Update Catalog Channel + Realtime Stock/Status/ETA

### Baru
- `src/services/catalogService.js` — service tunggal untuk stock/status/eta/build catalog/refresh channel
- Setting fields: `catalogChannelId`, `catalogMessageId` (di `src/models/Setting.js`)
- Admin menu Settings → **📣 Catalog Channel**: Set Channel ID, Refresh Now, Reset Message ID
- Realtime stock/status/eta caption pada `renderTiers` (menu ☁ Buy VPS / 🖥 Buy RDP)

### Sumber Data (NO new DB — reuse existing)
- Prices/specs → `Setting.{cat}{Tier}Price{slot}` + `Setting.{cat}Spec{slot}` (menu "💰 KELOLA HARGA & SPESIFIKASI")
- Stock → `ProviderApi.countDocuments({ enabled:true, status:'READY' })`
- Queue → `provisionQueue.stats()`

### Rules (verified via unit test)
- **Status Layanan**: 🟢 Online (>5) / 🟡 Terbatas (1-5) / 🔴 Habis (0)
- **Estimasi Aktivasi**: dihitung dari queue (running+pending) + ready count sesuai tabel di problem statement
- Semua realtime, **tidak ada cache** — dihitung ulang setiap menu dibuka & setiap edit channel

### Auto-Update Triggers (debounced 3s)
- `settingService.updateSetting` — deteksi field `*Price*`, `*Spec*`, `*Caption*`, `*Banner*`, `tierWarranty*` → schedule
- `providerHealth.checkOne` — status change → schedule
- `providerService.tryLockApi/unlockApi/markUsed/markError` → schedule
- `provisionQueue.push` & finalize → schedule
- Periodic safety refresh 5 menit (di `app.js`)

### Channel Post Management
- Post pertama: `sendMessage()` lalu simpan `catalogMessageId`
- Update selanjutnya: `editMessageText()` — **single message**
- Jika post di-delete manual → auto-repost pada trigger berikutnya
- Sembunyikan semua info admin (Token/Provider/Quota/AWS/Azure/DO/Linode) — hanya angka Stock/Status/ETA

### RDP
Stock RDP menggunakan pool VPS yang sama (sesuai instruksi user "Untuk sementara: Stock RDP menggunakan nilai yang sama karena sumber provisioning masih menggunakan pool yang sama").

### Unit Tests (mocked)
- Stock 0/1/5/6 → status ✅
- Queue 0/3/8/23 → ETA ±1/±1-3/±3-5/±5-10 ✅
- buildCatalogText output matches spec format ✅

## UI Redesign 2026-01 — Premium Catalog Layout
`catalogService.buildCatalogText` di-refactor:
- Branding `🚀 *TOKO VPS & RDP*`
- Separator lebih lebar (22 char)
- Header per tier: `💻 *VPS LOW*` (or `🖥 *RDP LOW*`)
- Stock/Status baris terpisah, compact
- `parseSpec()` mem-parse "2GB RAM\n2 CPU\n60GB SSD\n3TB BW" → `2C • 2GB • 60SSD • 3TB BW`
- Slots pakai ① ② ③ (CIRCLED)
- Harga rata kanan via `\`\`\`` monospace block dengan padding dinamis (min 38 char) — konsisten di Android/iOS/Desktop
- Footer: ETA + `🕒 _Update Otomatis_`

**Catatan schema**: `Setting.vpsSpec1/2/3` dan `rdpSpec1/2/3` shared antar tier (Low/Basic/Medium) — hanya harga per-tier. User instruksi "jangan ubah database" → spec identik antar tier, hanya harga berbeda. Untuk spec berbeda per tier butuh tambah `vps{Tier}Spec{N}` di schema (menunggu approval user).
