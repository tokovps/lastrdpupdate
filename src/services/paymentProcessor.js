// Central "order became paid" pipeline. Both the AutoGoPay/Binance webhook AND
// the manual "Cek Status" button funnel through this single function so the
// behaviour is guaranteed identical: no possible state where the user has paid
// but the VPS is never created.
//
// Contract:
//   processPaidOrder(bot, orderOrId, { gateway, gatewayRef, actor }) -> {
//     ok: bool, status: 'processed'|'already'|'not_found'|'not_waiting'|'error',
//     order?, error?,
//   }
//
// Idempotent: repeated calls for the same order return status='already' after
// the first successful invocation and never trigger a second provisioning run.
//
const Order = require('../models/Order');
const audit = require('./auditService');
const { tryLock, clearLock } = require('../utils/locks');
const { provisionOrder } = require('../provision/orchestrator');
const { config } = require('../config');

async function processPaidOrder(bot, orderOrId, opts = {}) {
  const id = typeof orderOrId === 'string' || typeof orderOrId === 'number'
    ? String(orderOrId)
    : String(orderOrId && orderOrId._id);
  if (!id) return { ok: false, status: 'not_found' };

  // Serialize per-order to prevent race between webhook & Cek Status.
  const lockKey = `paid:${id}`;
  if (!tryLock(lockKey, 15000)) {
    return { ok: false, status: 'busy' };
  }

  try {
    const order = await Order.findById(id);
    if (!order) return { ok: false, status: 'not_found' };

    if (order.status !== 'waiting_payment') {
      // Already processed once — this is normal for webhook retries or a
      // "Cek Status" click that arrives after the webhook.
      return { ok: true, status: 'already', order };
    }

    const patch = {
      status: 'processing',
      paidAt: new Date(),
    };
    if (opts.gateway)    patch.paymentGateway = opts.gateway;
    if (opts.gatewayRef) patch.paymentGatewayRef = opts.gatewayRef;

    await Order.findByIdAndUpdate(order._id, { $set: patch });
    await audit.log('payment.paid', {
      refId: order._id,
      message: opts.gateway || order.paymentGateway || 'unknown',
      actor: opts.actor || 'processPaidOrder',
    });

    const fresh = await Order.findById(order._id);
    console.log('[processPaidOrder] paid → provisioning', String(fresh._id),
      { gateway: fresh.paymentGateway, ref: fresh.paymentGatewayRef, via: opts.actor });

    // Admin activity notify — payment success (auto-delete)
    try {
      require('./adminNotifyService').notifyActivity(
        { telegramId: fresh.userId, username: fresh.username, firstName: fresh.userName || fresh.firstName },
        `Pembayaran BERHASIL (${(fresh.paymentGateway || opts.gateway || '-').toUpperCase()})`,
        { '🧾 Invoice:': `\`${fresh.invoice}\``, '📦 Paket:': fresh.productName, '💰 Total:': String(fresh.total) },
      );
    } catch (_) {}

    // ═══ RDP delivery — NOW FULL AUTO via SSH+installer script. ═══
    // Menggunakan flow Auto Create VPS yang sama:
    //   payment → provisionOrder() → orchestrator memilih provider,
    //   membuat VPS Linux, lalu (untuk RDP) menginstall Windows via
    //   src/provision/rdpInstaller.js sebelum mengirim detail login.
    //
    // Notifikasi admin "order RDP baru" tetap dikirim satu kali (event
    // penting) TANPA memblokir provisioning otomatis.
    if (order.category === 'rdp') {
      try {
        const adminMsg =
`━━━━━━━━━━━━━━━━━━
🖥 *ORDER RDP BARU (AUTO)*

🧾 Invoice : \`${fresh.invoice}\`
👤 User    : @${fresh.username || '-'} (\`${fresh.userId}\`)
📦 Paket   : ${fresh.productName}
🖥 Versi   : ${fresh.osVersion || '-'}
🌍 Region  : ${fresh.region || '-'}
💰 Total   : ${fresh.total}
━━━━━━━━━━━━━━━━━━

_Sistem sedang membuat RDP secara otomatis. Progress dapat dipantau di Enterprise → Queue Dashboard._`;
        if (config.adminId && bot) await bot.telegram.sendMessage(config.adminId, adminMsg, { parse_mode: 'Markdown' });
      } catch (_) {}
      try {
        const { sendReceipt } = require('../handlers/adminHandler');
        await sendReceipt(bot, fresh, 'paid');
      } catch (_) {}
      // Fall through to provisionOrder below — same pipeline as VPS.
    }

    // Fire-and-forget. The orchestrator sends the "VPS SIAP DIGUNAKAN" message
    // to the user on success and marks the order failed otherwise.
    if (bot) {
      provisionOrder(bot, fresh).catch((err) =>
        console.error('[processPaidOrder] provisionOrder error:', err && err.message));
    }
    return { ok: true, status: 'processed', order: fresh };
  } catch (err) {
    console.error('[processPaidOrder] error:', err && err.message);
    return { ok: false, status: 'error', error: err && err.message };
  } finally {
    clearLock(lockKey);
  }
}

module.exports = { processPaidOrder };
