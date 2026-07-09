const mongoose = require('mongoose');

const ORDER_STATUS = ['waiting_payment', 'waiting_review', 'processing', 'success', 'cancelled', 'rejected',
  'pending_admin', 'rdp_processing', 'rdp_completed', 'rdp_cancelled'];

const orderSchema = new mongoose.Schema({
  invoice: { type: String, required: true, unique: true, index: true },
  userId: { type: String, required: true, index: true },
  username: { type: String, default: '' },
  name: { type: String, default: '' },

  // Slot-based (no more Product collection)
  category: { type: String, enum: ['vps', 'rdp'], required: true },
  tier: { type: String, enum: ['low', 'basic', 'medium'], required: true },
  slot: { type: Number, min: 1, max: 3, required: true },

  productName: { type: String, required: true },
  description: { type: String, default: '' },
  // New: customer selections
  region: { type: String, default: '' },
  osType: { type: String, default: '' },     // RDP only: 'windows' | 'linux'
  osFamily: { type: String, default: '' },   // VPS: Ubuntu/Debian/... ; RDP: same as osType label
  osVersion: { type: String, default: '' },
  warranty: { type: String, default: '' },
  replace: { type: String, default: '' },
  price: { type: Number, required: true },
  qty: { type: Number, default: 1 },
  total: { type: Number, required: true },

  status: { type: String, enum: ORDER_STATUS, default: 'waiting_payment', index: true },
  paymentProof: { type: String, default: '' },
  paymentProofUid: { type: String, default: '', index: true },
  paymentMethod: { type: String, default: 'qris' },
  credentials: { type: String, default: '' },
  rejectReason: { type: String, default: '' },

  // ===== VPS Auto Provisioning extensions (Extend, Never Replace) =====
  autoProvision: { type: Boolean, default: false }, // true when this order should auto-create VPS
  provisionStatus: { type: String, default: '' },   // '' | queued | selecting_provider | checking | creating | waiting_ip | success | failed
  provisionSteps: { type: [String], default: [] },  // append-only progress log for edit-message UX
  providerUsed: { type: String, default: '' },      // aws | digitalocean | linode | azure
  apiUsedId: { type: String, default: '' },         // ProviderApi._id
  vpsInstanceId: { type: String, default: '' },     // VpsInstance._id
  publicIp: { type: String, default: '' },
  provisionRetryCount: { type: Number, default: 0 },
  provisionError: { type: String, default: '' },
  progressMessageId: { type: Number, default: 0 },  // Telegram message id used to editMessage progress
  progressChatId: { type: Number, default: 0 },

  // Payment webhook linkage
  paymentGatewayRef: { type: String, default: '', index: true }, // external invoice/ref id
  paymentGateway: { type: String, default: '' },                 // 'autogopay' | 'binancepay' | 'manual'
  paidAt: { type: Date, default: null },

  // Dynamic-invoice artefacts returned by auto gateways (AutoGoPay QRIS, Binance Pay link, …)
  paymentQrUrl: { type: String, default: '' },        // AutoGoPay: dynamic QRIS image URL
  paymentCheckoutUrl: { type: String, default: '' },  // AutoGoPay checkout link / Binance checkoutUrl
  paymentExpiryTime: { type: String, default: '' },   // Human-readable expiry from gateway

  // Currency snapshot at time of order (base is USD; totalUsd is canonical)
  currencyCode: { type: String, default: 'IDR' },
  currencyRate: { type: Number, default: 1 },   // 1 USD => rate <currencyCode>
  totalUsd: { type: Number, default: 0 },

  // Auth choice for VPS creation
  authMethod: { type: String, enum: ['password', 'ssh'], default: 'password' },
  sshPublicKey: { type: String, default: '' },
  // Password Mode: pre-generated password (BEFORE provisioning) so the same
  // string is injected into the provider AND delivered to the user.
  generatedPassword: { type: String, default: '' },
  // Provider pool vetted by live health check at buy time (VPS only).
  // Orchestrator will try these first before falling back to global pool.
  preferredApiIds: { type: [String], default: [] },
  // ===== Reward Ecosystem markers =====
  isRewardOrder: { type: Boolean, default: false },
  rewardKind: { type: String, default: '' },
  rewardThreshold: { type: Number, default: 0 },
  loyaltyCounted: { type: Boolean, default: false },
}, { timestamps: true });

module.exports = mongoose.model('Order', orderSchema);
module.exports.ORDER_STATUS = ORDER_STATUS;
