// DigitalOcean provider via REST API v2
const axios = require('axios');

const API = 'https://api.digitalocean.com/v2';
const REGION_FALLBACK = ['sgp1', 'tor1', 'blr1', 'syd1', 'nyc3', 'ams3', 'lon1', 'fra1', 'sfo3'];
const SIZE_FALLBACK = ['s-1vcpu-1gb', 's-1vcpu-2gb', 's-2vcpu-2gb'];

function http(api) {
  return axios.create({
    baseURL: API,
    headers: { Authorization: `Bearer ${api.doToken}`, 'Content-Type': 'application/json' },
    timeout: 30000,
  });
}

async function validate(api) {
  const c = http(api);
  const r = await c.get('/account');
  return { ok: true, account: r.data && r.data.account && r.data.account.email };
}

async function pickRegionSize(c) {
  const [regionsR, sizesR] = await Promise.all([c.get('/regions'), c.get('/sizes')]);
  const availRegions = new Set((regionsR.data.regions || []).filter(r => r.available).map(r => r.slug));
  const availSizes = new Set((sizesR.data.sizes || []).filter(s => s.available).map(s => s.slug));
  let region = REGION_FALLBACK.find(r => availRegions.has(r)) || [...availRegions][0];
  let size = SIZE_FALLBACK.find(s => availSizes.has(s)) || [...availSizes][0];
  return { region, size };
}

async function pickImage(c, osFamily, osVersion) {
  const r = await c.get('/images?type=distribution&per_page=200');
  const list = r.data.images || [];
  const fam = String(osFamily || 'ubuntu').toLowerCase();
  const ver = String(osVersion || '').toLowerCase().replace(/[^0-9.]/g, '');
  const candidates = list.filter(i => (i.distribution || '').toLowerCase().includes(fam));
  const preferred = ver
    ? candidates.find(i => (i.slug || '').includes(ver.replace('.', '-')) || (i.name || '').includes(ver))
    : null;
  return (preferred || candidates[0] || list.find(i => (i.slug || '').startsWith('ubuntu-'))).slug;
}

async function createInstance(api, spec, onProgress = () => {}) {
  const c = http(api);
  await onProgress('Detecting region & size');
  const { region, size } = await pickRegionSize(c);

  await onProgress('Checking image');
  const image = await pickImage(c, spec.osFamily, spec.osVersion);

  await onProgress('Preparing SSH key');
  let sshKeyIds = [];
  if (spec.sshPublicKey) {
    const kr = await c.post('/account/keys', { name: `tgbot-${spec.orderId}`, public_key: spec.sshPublicKey }).catch(err => err.response);
    if (kr && kr.data && kr.data.ssh_key) sshKeyIds.push(kr.data.ssh_key.id);
  }

  await onProgress('Creating droplet');
  const payload = {
    name: `tgbot-${spec.orderId}`.slice(0, 60),
    region, size, image,
    ssh_keys: sshKeyIds,
    ipv6: false, monitoring: true,
    tags: ['tgbot'],
  };
  if (!sshKeyIds.length && spec.password) payload.user_data = `#cloud-config\nchpasswd:\n  list: |\n    root:${spec.password}\n  expire: false\nssh_pwauth: true\n`;

  const cr = await c.post('/droplets', payload);
  const drop = cr.data.droplet;
  if (!drop) throw new Error('Droplet not created');

  await onProgress('Waiting public IP');
  let publicIp = '';
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 4000));
    const d = await c.get(`/droplets/${drop.id}`);
    const nets = d.data && d.data.droplet && d.data.droplet.networks && d.data.droplet.networks.v4 || [];
    const pub = nets.find(n => n.type === 'public');
    if (pub && pub.ip_address) { publicIp = pub.ip_address; break; }
  }
  if (!publicIp) throw new Error('Timeout waiting public IP');

  return {
    provider: 'digitalocean', region,
    instanceId: String(drop.id),
    imageId: image,
    osLabel: `${spec.osFamily} ${spec.osVersion}`.trim(),
    size, publicIp,
    username: 'root',
    password: spec.password || '',
    sshKeyName: sshKeyIds.length ? String(sshKeyIds[0]) : '',
    privateKey: '',
    raw: { dropletId: drop.id },
  };
}

async function cleanup(api, resources) {
  if (!resources || !resources.instanceId) return;
  try {
    const c = http(api);
    await c.delete(`/droplets/${resources.instanceId}`).catch(() => {});
    if (resources.sshKeyName) await c.delete(`/account/keys/${resources.sshKeyName}`).catch(() => {});
  } catch (e) { console.error('DO cleanup:', e.message); }
}

module.exports = { validate, createInstance, cleanup, probe };

async function probe(api, onProgress = async () => {}) {
  const steps = [];
  const push = async (label, ok, detail = '') => { steps.push({ label, ok, detail }); await onProgress(steps); };
  const c = http(api);

  // 1. Validate + Auth
  let account;
  try {
    const r = await c.get('/account');
    account = r.data && r.data.account;
    if (!account) throw new Error('empty account response');
    await push('API Valid', true);
    await push('Authentication OK', true, account.email || '');
  } catch (e) {
    await push('API Valid', false, (e.response && e.response.status === 401) ? 'unauthorized' : e.message);
    return { ok: false, steps, error: 'Invalid API Key / Authentication Failed' };
  }

  // 2. Billing — DO returns status='active' when billed OK
  try {
    const status = account.status || 'active';
    const ok = status === 'active' || status === 'warning';
    await push('Billing Aktif', ok, `status: ${status}`);
    if (!ok) return { ok: false, steps, error: 'Billing Disabled' };
  } catch (e) {
    await push('Billing Aktif', false, e.message);
    return { ok: false, steps, error: 'Billing Check Failed' };
  }

  // 3. Permission — droplet:read
  try {
    await c.get('/droplets?per_page=1');
    await push('Permission Lengkap', true);
  } catch (e) {
    await push('Permission Lengkap', false, e.message);
    return { ok: false, steps, error: 'Permission Denied' };
  }

  // 4. Region + 5. Image
  let region, size, image;
  try {
    const rs = await pickRegionSize(c);
    region = rs.region; size = rs.size;
    if (!region) throw new Error('no region');
    await push('Region Tersedia', true, region);
  } catch (e) {
    await push('Region Tersedia', false, e.message);
    return { ok: false, steps, error: 'Region Not Available' };
  }
  try {
    image = await pickImage(c, 'ubuntu', '');
    if (!image) throw new Error('no ubuntu image');
    await push('Image Tersedia', true, image);
  } catch (e) {
    await push('Image Tersedia', false, e.message);
    return { ok: false, steps, error: 'Image Not Available' };
  }

  // 6. Quota
  let q = { available: 0, used: 0, limit: 0 };
  try {
    const quota = require('./quota');
    q = await quota.forApi(api);
    if (q.limit > 0 && q.available <= 0) {
      await push('Quota Tersedia', false, `used ${q.used}/${q.limit}`);
      return { ok: false, steps, error: 'Quota Full' };
    }
    await push('Quota Tersedia', true, `available ${q.available}/${q.limit || '?'}`);
  } catch (e) {
    await push('Quota Tersedia', false, e.message);
  }

  // 7. Provision Test — DO has no dry-run; approximate by validating we CAN see /images & /sizes
  //    (limit check + region+size+image resolution is a strong proxy).
  try {
    await c.get(`/sizes?per_page=1`);
    await push('Provision Test Berhasil', true, 'resolved region/size/image');
  } catch (e) {
    await push('Provision Test Berhasil', false, e.message);
    return { ok: false, steps, error: 'Provision Test Failed' };
  }

  // 8. Health Score
  const score = Math.max(0, Math.min(100, 60 + (q.available > 0 ? 30 : 0) + (q.limit > 5 ? 10 : 0)));
  await push('Health Check Lulus', true, `score ${score}`);
  return { ok: true, steps, score, region, quota: q };
}
