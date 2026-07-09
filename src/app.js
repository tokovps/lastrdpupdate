const express = require('express');
const { config, validateConfig } = require('./config');
const { connectDB } = require('./config/database');
const { buildBot } = require('./Bot');
const { cancelStaleOrders } = require('./services/orderService');
const { getSettings } = require('./services/settingService');
const currencyService = require('./services/currencyService');
const paymentConfig = require('./services/paymentConfigService');
const i18n = require('./services/i18nService');
const providerHealth = require('./health/providerHealth');
const webhooks = require('./webhooks');

async function main() {
  const missing = validateConfig();
  if (missing.length) {
    console.error('❌ Missing env vars:', missing.join(', '));
    console.error('   Copy .env.example to .env and fill in your credentials.');
    process.exit(1);
  }

  await connectDB();

  // Seed defaults (idempotent, safe to run on every boot)
  await Promise.all([
    currencyService.ensureSeed(),
    paymentConfig.ensureSeed(),
    i18n.ensureSeed(),
  ]);

  const bot = buildBot();

  // Attach admin notify service so it can send to admin chats.
  require('./services/adminNotifyService').attachBot(bot);

  // Express keepalive + webhook endpoints
  const app = express();
  app.get('/', (_req, res) => res.send('🤖 Telegram VPS/RDP Store Bot (Enterprise) is running.'));
  app.get('/health', (_req, res) => res.json({ ok: true, ts: Date.now() }));

  // Payment webhooks (AutoGoPay, Binance Pay)
  app.use('/', webhooks.router(bot));

  if (config.webhookUrl) {
    const secretPath = `/tg/${bot.secretPathComponent ? bot.secretPathComponent() : 'webhook'}`;
    app.use(express.json());
    app.use(bot.webhookCallback(secretPath));
    await bot.telegram.setWebhook(`${config.webhookUrl}${secretPath}`);
    console.log('✅ Webhook set:', `${config.webhookUrl}${secretPath}`);
  } else {
    await bot.telegram.deleteWebhook().catch(() => {});
    bot.launch();
    console.log('✅ Bot started in long-polling mode');
  }

  app.listen(config.port, '0.0.0.0', () => {
    console.log(`✅ HTTP server listening on :${config.port}`);
  });

  // Periodic jobs
  setInterval(async () => {
    try {
      const s = await getSettings();
      const n = parseInt(s.autoCancelMinutes, 10) || 0;
      if (n > 0) {
        const r = await cancelStaleOrders(n);
        if (r.cancelled > 0) console.log(`⏰ Auto-cancelled ${r.cancelled} stale orders (>${n}min)`);
      }
    } catch (e) { console.error('Auto-cancel cron error:', e.message); }
  }, 60 * 1000);

  // Referral qualification cron — checks pending referrals every hour.
  const rewardService = require('./services/rewardService');
  setInterval(async () => {
    try {
      const r = await rewardService.qualifyPendingReferrals();
      if (r.qualified > 0 || r.rejected > 0) {
        console.log(`🏆 Referral qualification: checked=${r.checked} qualified=${r.qualified} rejected=${r.rejected}`);
      }
    } catch (e) { console.error('Referral qualifier error:', e.message); }
  }, 60 * 60 * 1000);
  rewardService.qualifyPendingReferrals().catch(() => {});
  rewardService.getConfig().catch((e) => console.error('RewardConfig seed:', e.message));

  providerHealth.attachBot(bot);
  providerHealth.startPeriodic(5 * 60 * 1000);
  // Catalog channel auto-updater
  const catalog = require('./services/catalogService');
  catalog.attachBot(bot);
  catalog.startPeriodic(5 * 60 * 1000);
  // First render on boot (in case bot was restarted after changes)
  setTimeout(() => catalog.refreshChannel(bot).catch(() => {}), 5000);
  // Promo scheduler — announce start/end to channel, auto-refresh catalog
  require('./services/promoService').startScheduler(bot, 60 * 1000);
  currencyService.startAutoSync(6 * 60 * 60 * 1000);

  // VPS Auto Health Check — interval read from Setting.healthCheckIntervalMinutes
  const vpsHealth = require('./health/vpsHealth');
  vpsHealth.attachBot(bot);
  await vpsHealth.start();

  process.once('SIGINT', () => { bot.stop('SIGINT'); process.exit(0); });
  process.once('SIGTERM', () => { bot.stop('SIGTERM'); process.exit(0); });
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
