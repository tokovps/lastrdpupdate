const { mainMenu } = require('../keyboards/user');
const { adminMenu } = require('../keyboards/admin');
const { getSettings } = require('../services/settingService');
const orderService = require('../services/orderService');
const userService = require('../services/userService');
const { isAdmin } = require('../middlewares/auth');
const { setPanel } = require('../handlers/adminPanelStore');
const User = require('../models/User');
const rewardService = require('../services/rewardService');

async function startCommand(ctx) {
  // Capture "isNew" indicator BEFORE we touch firstSeenAt below.
  let _isNewUser = false;
  try {
    const pre = await User.findOne({ telegramId: String(ctx.from.id) }, { firstSeenAt: 1 }).lean();
    _isNewUser = !pre || !pre.firstSeenAt;
  } catch (_) {}

  // ===== Referral capture (before anything else) =====
  try {
    const u = await User.findOne({ telegramId: String(ctx.from.id) });
    if (u) {
      if (!u.firstSeenAt) {
        u.firstSeenAt = u.createdAt || new Date();
        await u.save();
      }
      if (ctx.startPayload && !u.referredBy) {
        const r = await rewardService.tryAttachReferrer(u, ctx.startPayload);
        if (r.ok) {
          try { await ctx.reply(`✅ Anda bergabung melalui referral \`${ctx.startPayload}\``, { parse_mode: 'Markdown' }); } catch (_) {}
        }
      }
      await rewardService.ensureReferralCode(u);
    }
  } catch (e) { console.error('start:referral capture:', e.message); }

  // ===== Admin notify: user ran /start (auto-delete via adminNotifyService TTL) =====
  try {
    require('../services/adminNotifyService').notifyStart(ctx.from, _isNewUser);
  } catch (_) {}

  if (await isAdmin(ctx.from.id)) {
    const msg = await ctx.reply(
`👑 *ADMIN PANEL*

Selamat datang, Admin.
Pilih menu di bawah untuk mengelola toko.`,
      { parse_mode: 'Markdown', ...adminMenu() });
    setPanel(ctx.from.id, msg.chat.id, msg.message_id);
    return;
  }

  const s = await getSettings();
  const caption = await require('../services/homeCaptionService').buildHomeCaption(ctx);
  return ctx.replyWithPhoto(s.homeBanner, {
    caption, parse_mode: 'Markdown', ...mainMenu(),
  });
}

module.exports = { startCommand };
