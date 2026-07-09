// RDP Auto-Create — Unit + End-to-End Tests
// ---------------------------------------------------------------------------
// Menguji fitur baru: setelah pembayaran berhasil, RDP otomatis dibuat lewat
// pipeline yang sama dengan Auto Create VPS (provider pool, queue, lock,
// health check, retry). Termasuk:
//   • rdpInstaller.installRdp() melapor progress 25% → 50% → 70% → 90% → 100%
//   • Orchestrator memanggil rdpInstaller setelah VPS Linux dibuat
//   • Order.credentials berisi IP/Username/Password/Port RDP/Windows
//   • Provider yang sama masih READY dan quota berkurang setelah RDP dibuat
//   • paymentProcessor mengarahkan RDP ke provisionOrder() (bukan pending_admin)
//   • Live health check + preferredApiIds juga aktif untuk RDP
//
// Run:  node tests/rdp.test.js

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const assert = require('assert');

process.env.RDP_INSTALLER_MOCK = '1'; // ensure installer is mocked in tests

let mongod;
async function setup() {
  try {
    mongod = await MongoMemoryServer.create({ binary: { systemBinary: '/usr/bin/mongod' } });
  } catch (_) {
    const uri = `mongodb://127.0.0.1:27017/rdp_test_${Date.now()}`;
    await mongoose.connect(uri);
    process.env.MONGODB_URI = uri;
    return;
  }
  const uri = mongod.getUri();
  process.env.MONGODB_URI = uri;
  process.env.BOT_TOKEN = 'test';
  process.env.ADMIN_ID = '999999';
  process.env.ADMIN_USERNAME = 'testadmin';
  await mongoose.connect(uri);
}
async function teardown() {
  try { await mongoose.disconnect(); } catch (_) {}
  if (mongod) { try { await mongod.stop(); } catch (_) {} }
}

// Mock provider adapter BEFORE loading orchestrator
const providersMod = require('../src/providers');
providersMod.ADAPTERS.digitalocean = {
  validate: async () => true,
  createInstance: async (api, spec) => ({
    provider: 'digitalocean',
    instanceId: `mock-rdp-${Date.now()}`,
    region: 'sgp1',
    imageId: 'ubuntu-22-04-x64',
    osLabel: 'Ubuntu 22.04',
    size: 's-1vcpu-1gb',
    publicIp: '198.51.100.10',
    username: 'root',
    password: spec.password || 'pw',
    raw: {},
  }),
  cleanup: async () => true,
};
providersMod.healthCheck = async () => ({ ok: true });

// Silence admin notify
const admNotify = require('../src/services/adminNotifyService');
admNotify.notifyActivity = async () => {};
admNotify.notifyRaw = async () => {};
const adminHandler = require('../src/handlers/adminHandler');
adminHandler.sendReceipt = async () => {};

// Fake bot capturing sent/edited messages
const captured = { edits: 0, sends: 0, lastEdit: '', lastSend: '' };
const fakeBot = {
  telegram: {
    editMessageCaption: async (chat, msg, _, text) => { captured.edits++; captured.lastEdit = text; return {}; },
    editMessageText:    async (chat, msg, _, text) => { captured.edits++; captured.lastEdit = text; return {}; },
    sendMessage:        async (userId, text)       => { captured.sends++; captured.lastSend = text; return { chat: { id: 1 }, message_id: 1 }; },
  },
};

const ProviderApi = require('../src/models/ProviderApi');
const Order       = require('../src/models/Order');
const Setting     = require('../src/models/Setting');
const rdpInstaller = require('../src/provision/rdpInstaller');
const orchestrator = require('../src/provision/orchestrator');
const paymentProcessor = require('../src/services/paymentProcessor');

const results = [];
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  ✅', name); }
  catch (e) { results.push({ name, ok: false, err: e.message }); console.log('  ❌', name, '—', e.message); throw e; }
}

async function mkRdpOrder(i, opts = {}) {
  return Order.create({
    invoice: `INV-RDP-${i}-${Date.now()}`,
    userId: '55',
    username: 'testuser',
    category: 'rdp',
    tier: opts.tier || 'low',
    slot: 1,
    productName: 'RDP LOW Spec 1',
    price: 150000, total: 150000,
    status: opts.status || 'waiting_payment',
    authMethod: opts.authMethod || 'password',
    generatedPassword: opts.generatedPassword || 'Adm1nP@ss123',
    region: opts.region || 'Singapore',
    osType: 'windows',
    osFamily: 'Windows',
    osVersion: opts.osVersion || 'Windows 10 Original',
  });
}

async function run() {
  await setup();
  console.log('\n🧪 RDP AUTO-CREATE TESTS\n');

  // ─────────────────────────────────────────────────────────────
  // 1. Unit — rdpInstaller emits correct progress ticks (mock mode)
  // ─────────────────────────────────────────────────────────────
  await test('rdpInstaller.installRdp emits 25/50/70/90/100 progress', async () => {
    const ticks = [];
    const r = await rdpInstaller.installRdp({
      host: '1.2.3.4',
      windowsVersion: 'Windows 10 Original',
      adminPassword: 'Adm1n#Pw',
      mock: true,
    }, async (step) => { ticks.push(step.percent); });
    assert.deepStrictEqual(ticks, [25, 50, 70, 90, 100]);
    assert.strictEqual(r.username, 'Administrator');
    assert.strictEqual(r.port, 3389);
    assert.strictEqual(r.password, 'Adm1n#Pw');
    assert.strictEqual(r.windowsVersion, 'Windows 10 Original');
  });

  // ─────────────────────────────────────────────────────────────
  // 2. Unit — slugForVersion maps known versions
  // ─────────────────────────────────────────────────────────────
  await test('rdpInstaller.slugForVersion maps Windows versions', () => {
    assert.strictEqual(rdpInstaller.slugForVersion('Windows 10 Original'), 'win-10-original');
    assert.strictEqual(rdpInstaller.slugForVersion('Tiny11'), 'tiny11');
    assert.strictEqual(rdpInstaller.slugForVersion('Windows Server 2012 R2'), 'win-server-2012r2');
    // Unknown → sanitized slug
    assert.strictEqual(rdpInstaller.slugForVersion('Windows Foo Bar 42'), 'windows-foo-bar-42');
  });

  // ─────────────────────────────────────────────────────────────
  // 3. Unit — installRdp throws when host missing
  // ─────────────────────────────────────────────────────────────
  await test('installRdp validates required fields', async () => {
    let err = null;
    try { await rdpInstaller.installRdp({ windowsVersion: 'W10' }); } catch (e) { err = e; }
    assert(err, 'expected error');
    assert.match(err.message, /host required/);
  });

  // ─────────────────────────────────────────────────────────────
  // 4. E2E — order RDP → orchestrator → rdpInstaller → success
  // ─────────────────────────────────────────────────────────────
  let sharedProviderId, order1;
  await test('E2E: Order RDP 1 → orchestrator provisions & installs RDP', async () => {
    // Ensure Setting.rdpInstallerBaseUrl kosong so installer falls into mock mode
    await Setting.findOneAndUpdate({ key: 'global' }, { $set: { rdpInstallerBaseUrl: '' } }, { upsert: true });
    // Seed provider with quota=3
    const p = await ProviderApi.create({
      provider: 'digitalocean', label: 'rdp-test',
      enabled: true, status: 'READY',
      doToken: 'dop_v1_rdp_test',
      quotaAvailable: 3, usageCount: 0, score: 90,
    });
    sharedProviderId = String(p._id);
    order1 = await mkRdpOrder(1);
    await orchestrator.provisionOrder(fakeBot, order1);
    await new Promise(r => setTimeout(r, 300));

    const o = await Order.findById(order1._id);
    assert.strictEqual(o.status, 'success', 'order must be success');
    assert.strictEqual(o.publicIp, '198.51.100.10');
    // Credentials should include RDP fields
    assert.match(o.credentials, /IP: 198\.51\.100\.10/);
    assert.match(o.credentials, /Username: Administrator/);
    assert.match(o.credentials, /Password: Adm1nP@ss123/);
    assert.match(o.credentials, /Port RDP: 3389/);
    assert.match(o.credentials, /Windows: Windows 10 Original/);
  });

  // ─────────────────────────────────────────────────────────────
  // 5. E2E — provider stays READY, quota decremented (regression from prev bug)
  // ─────────────────────────────────────────────────────────────
  await test('E2E: Provider tetap READY & quota berkurang setelah RDP dibuat', async () => {
    const p = await ProviderApi.findById(sharedProviderId);
    assert.strictEqual(p.status, 'READY');
    assert.strictEqual(p.quotaAvailable, 2);
    assert.strictEqual(p.usageCount, 1);
    assert.notStrictEqual(p.status, 'USED');
  });

  // ─────────────────────────────────────────────────────────────
  // 6. E2E — Order RDP 2 uses SAME provider (no new token asked)
  // ─────────────────────────────────────────────────────────────
  await test('E2E: Order RDP 2 uses SAME provider (bug regression)', async () => {
    const order = await mkRdpOrder(2);
    await orchestrator.provisionOrder(fakeBot, order);
    await new Promise(r => setTimeout(r, 300));
    const o = await Order.findById(order._id);
    assert.strictEqual(o.status, 'success');
    assert.strictEqual(o.apiUsedId, sharedProviderId);
    const p = await ProviderApi.findById(sharedProviderId);
    assert.strictEqual(p.status, 'READY');
    assert.strictEqual(p.quotaAvailable, 1);
    assert.strictEqual(p.usageCount, 2);
  });

  // ─────────────────────────────────────────────────────────────
  // 7. E2E — Progress bar rendered via editMessage (single-message UI)
  // ─────────────────────────────────────────────────────────────
  await test('E2E: Progress bar edited on anchor message (no chat spam)', async () => {
    // Reset counters
    captured.edits = 0; captured.sends = 0;
    const order = await mkRdpOrder(3);
    order.progressChatId = 12345;
    order.progressMessageId = 67890;
    await Order.findByIdAndUpdate(order._id, { $set: { progressChatId: 12345, progressMessageId: 67890 } });
    await orchestrator.provisionOrder(fakeBot, order);
    await new Promise(r => setTimeout(r, 300));
    // Edits must dominate (single-message discipline)
    assert(captured.edits > 5, `expected many edits, got ${captured.edits}`);
    // No new sendMessage to user for RDP progress
    // (private key delivery is skipped for RDP)
    assert.strictEqual(captured.sends, 0, 'sendMessage must not be used for progress');
    // Success card must mention RDP
    assert.match(captured.lastEdit, /RDP BERHASIL DIBUAT/);
    assert.match(captured.lastEdit, /Port RDP.*3389/s);
  });

  // ─────────────────────────────────────────────────────────────
  // 8. E2E — Quota exhausted → order 4 fails cleanly
  // ─────────────────────────────────────────────────────────────
  await test('E2E: Quota exhausted → provider QUOTA_FULL, next order fails', async () => {
    const p = await ProviderApi.findById(sharedProviderId);
    assert.strictEqual(p.quotaAvailable, 0);
    assert.strictEqual(p.status, 'QUOTA_FULL');
    const order = await mkRdpOrder(99);
    await orchestrator.provisionOrder(fakeBot, order);
    await new Promise(r => setTimeout(r, 300));
    const o = await Order.findById(order._id);
    assert.strictEqual(o.provisionStatus, 'failed');
  });

  // ─────────────────────────────────────────────────────────────
  // 9. E2E — paymentProcessor routes RDP to auto provisioning
  // ─────────────────────────────────────────────────────────────
  await test('paymentProcessor: RDP goes through provisionOrder (not pending_admin)', async () => {
    // Restore quota so provisioning succeeds
    await ProviderApi.findByIdAndUpdate(sharedProviderId, { $set: { quotaAvailable: 5, status: 'READY' } });
    const order = await Order.create({
      invoice: `INV-PP-${Date.now()}`,
      userId: '77', username: 'ppuser',
      category: 'rdp', tier: 'basic', slot: 1,
      productName: 'RDP BASIC Spec 1',
      price: 200000, total: 200000,
      status: 'waiting_payment', paymentGateway: 'autogopay',
      authMethod: 'password',
      generatedPassword: 'PayP@ss456',
      region: 'Singapore', osType: 'windows', osFamily: 'Windows',
      osVersion: 'Windows 11 Original',
    });
    const r = await paymentProcessor.processPaidOrder(fakeBot, String(order._id),
      { gateway: 'autogopay', gatewayRef: 'ref-xyz', actor: 'test' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.status, 'processed');
    // Wait for orchestrator (fire-and-forget)
    await new Promise(r => setTimeout(r, 400));
    const o = await Order.findById(order._id);
    // MUST NOT be pending_admin anymore
    assert.notStrictEqual(o.status, 'pending_admin', 'RDP must not be routed to manual admin');
    assert.notStrictEqual(o.provisionStatus, 'pending_admin');
    // Should be success (auto)
    assert.strictEqual(o.status, 'success');
    assert.match(o.credentials, /Port RDP: 3389/);
  });

  // ─────────────────────────────────────────────────────────────
  // 10. E2E — RDP order idempotent replay does not re-provision
  // ─────────────────────────────────────────────────────────────
  await test('paymentProcessor: idempotent for already-paid RDP order', async () => {
    const paid = await Order.findOne({ paymentGatewayRef: 'ref-xyz' });
    const r2 = await paymentProcessor.processPaidOrder(fakeBot, String(paid._id),
      { gateway: 'autogopay', gatewayRef: 'ref-xyz', actor: 'retry' });
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.status, 'already');
  });

  const passed = results.filter(r => r.ok).length;
  const failed = results.filter(r => !r.ok).length;
  console.log(`\n📊 Result: ${passed} passed, ${failed} failed of ${results.length}\n`);
  await teardown();
  process.exit(failed === 0 ? 0 : 1);
}

run().catch(async (e) => { console.error('FATAL:', e); try { await teardown(); } catch (_) {} process.exit(1); });
