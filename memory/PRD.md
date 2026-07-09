# ServerSG9 — Telegram VPS/RDP Store Bot

## Original Problem Statement
Add professional Loading Animation via `answerCbQuery()` to every user & admin
callback button, plus realtime auto-deleting Admin Activity Notifications for
important events. Must be Minimal-Invasive: don't break Single-Message UI,
payments, queue, providers, auto-provision, AutoGoPay, Binance Pay, reward,
referral, badges, leaderboard, admin/user panels.

## Architecture
- Node.js 18+ / Telegraf 4.16 / MongoDB (Mongoose) / Express (payment webhooks)
- Single-Message UI via `utils/safeEdit.js` + `sessionStore` + `adminPanelStore`
- ~180 inline callbacks in `Bot.js`

## Implemented (2026-01)
- `src/services/loadingLabels.js` — prefix→label loading map (User, Admin, Enterprise, Reward)
- `src/middlewares/loadingFeedback.js` — global middleware; monkey-patches `ctx.answerCbQuery` so first pre-answer wins → no need to edit ~180 handlers
- `src/services/adminNotifyService.js` — `notifyActivity()` / `notifyRaw()` with auto-delete (default 30s) via Setting `adminNotifyTTL`
- Admin Panel: new `⚙️ Advanced → 🔔 Admin Notify TTL` (0/15/30/60/120/300s)
- Hooks (aksi penting saja):
  * 🛒 Mulai beli VPS/RDP — `orderHandler.handleSpecSelect`
  * 💳 Payment sukses — `services/paymentProcessor`
  * ☁️ VPS Provisioned / ❌ Gagal — `provision/orchestrator`
  * 🖥 RDP dikirim — `rdpOrdersHandler.confirmSend`
  * 🎁 Reward claim — `rewardHandler.startClaim` (biasa + special)
  * 👥 Referral qualified — `rewardService.qualifyPendingReferrals`
  * 🔑 Provider ditambah — `enterpriseHandler` finishAdd
  * ❤️ Health Check gagal — `health/providerHealth.checkOne`
  * 🚫 Blacklist toggle — `adminRewardHandler.toggleBlacklist`
  * 📢 Broadcast selesai — `adminHandler.doBroadcast`
- Skip-list untuk pre-answer (agar handler tetap bisa alert): `joingate:`, `menu:vps`, `menu:rdp`

## Compatibility
- Single-Message UI ✅ (semua render tetap via `safeEditText`/`safeEditMedia`)
- Payment / Queue / Auto-provision / Providers / Rewards ✅ (tidak ada schema breaking)
- Setting field baru `adminNotifyTTL` (default 30s) — otomatis di-seed via mongoose default

## Backlog / Future
- P2: WebSocket admin dashboard live stream
- P2: Per-admin TTL preference (per user setting)
