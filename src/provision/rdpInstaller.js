// RDP Auto-Installer
// ---------------------------------------------------------------------------
// Setelah VPS Linux berhasil dibuat oleh orchestrator, modul ini yang
// mengubahnya menjadi Windows RDP:
//
//   1. Menunggu SSH port 22 dapat diakses.
//   2. Konek via SSH ke VPS.
//   3. Menjalankan script installer sesuai versi Windows yang dipilih user.
//   4. Menunggu server reboot masuk ke Windows.
//   5. Menunggu RDP port 3389 terbuka.
//   6. Mengembalikan detail login (Administrator + password yang sudah
//      di-generate saat confirm-order).
//
// Skema installer script (per versi Windows):
//   ${installerBaseUrl}/${slug}.sh
//   Script diinvoke via SSH:  curl -sSL <url> | bash -s "<ADMIN_PASSWORD>"
//
// Admin bisa override URL via Setting.rdpInstallerBaseUrl.
// Jika `RDP_INSTALLER_MOCK=1` atau installerBaseUrl kosong → jalankan mock
// installer (untuk testing / preview / demo environment tanpa Windows nyata).
// Ini penting agar bot bisa diuji end-to-end di dev.
//
// Semua step melapor progress lewat `onProgress({ percent, label })` sehingga
// orchestrator bisa render single-message progress bar sesuai spec user.
// ---------------------------------------------------------------------------
const net = require('net');
const { Client } = require('ssh2');

// Map Windows version → installer script slug (folder file di installerBaseUrl).
const WINDOWS_SLUGS = {
  'Windows Server 2012 R2': 'win-server-2012r2',
  'Windows 10 Original':    'win-10-original',
  'Windows 10 Superlite':   'win-10-superlite',
  'Windows 10 All In One':  'win-10-aio',
  'Tiny10':                 'tiny10',
  'Windows 11 Original':    'win-11-original',
  'Windows 11 Superlite':   'win-11-superlite',
  'Windows 11 All In One':  'win-11-aio',
  'Tiny11':                 'tiny11',
};

function slugForVersion(v) {
  if (!v) return 'win-10-original';
  return WINDOWS_SLUGS[v] || String(v).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// Non-blocking TCP port probe. Returns true if we could open the socket.
function probePort(host, port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch (_) {} resolve(ok); };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error',   () => finish(false));
    try { sock.connect(port, host); } catch (_) { finish(false); }
  });
}

// Poll a TCP port until it's open OR deadline reached.
async function waitPort(host, port, { timeoutMs = 15 * 60 * 1000, intervalMs = 5000, onTick } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probePort(host, port, 4000)) return true;
    if (onTick) { try { await onTick(); } catch (_) {} }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return false;
}

// Open an SSH session, execute a single command, stream output, return exit code.
function sshExec({ host, port = 22, username, password, privateKey, command, timeoutMs = 10 * 60 * 1000 }) {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let out = '', err = '';
    const timer = setTimeout(() => {
      try { conn.end(); } catch (_) {}
      reject(new Error('SSH exec timeout'));
    }, timeoutMs);
    conn.on('ready', () => {
      conn.exec(command, (e, stream) => {
        if (e) { clearTimeout(timer); conn.end(); return reject(e); }
        stream.on('close', (code) => {
          clearTimeout(timer);
          conn.end();
          resolve({ code, out, err });
        }).on('data', (d) => { out += d.toString(); })
          .stderr.on('data', (d) => { err += d.toString(); });
      });
    }).on('error', (e) => { clearTimeout(timer); reject(e); });
    const opts = {
      host, port, username,
      readyTimeout: 30000,
      // Prefer key-auth when provided (matches order.authMethod === 'ssh')
      ...(privateKey ? { privateKey } : { password: password || '' }),
      // Some new droplets ship with strict ciphers — be lenient client-side.
      algorithms: { serverHostKey: ['ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-ed25519'] },
    };
    try { conn.connect(opts); } catch (e) { clearTimeout(timer); reject(e); }
  });
}

// ---- MAIN ENTRY --------------------------------------------------------------
// spec = {
//   host, sshUser='root', sshPassword, sshPrivateKey?, windowsVersion,
//   adminPassword, rdpPort=3389, region, installerBaseUrl, timeoutMinutes,
//   mock?: boolean
// }
// onProgress(step) → step = { percent: 25..100, label: string, phase: string }
async function installRdp(spec, onProgress = async () => {}) {
  const {
    host, windowsVersion,
    sshUser = 'root', sshPassword = '', sshPrivateKey = '',
    adminPassword = '', rdpPort = 3389, region = '',
    installerBaseUrl = '',
    timeoutMinutes = 30,
  } = spec || {};
  if (!host) throw new Error('installRdp: host required');
  if (!windowsVersion) throw new Error('installRdp: windowsVersion required');

  const mock = spec.mock === true || process.env.RDP_INSTALLER_MOCK === '1' || !installerBaseUrl;
  const totalDeadline = Date.now() + timeoutMinutes * 60 * 1000;

  // ---- Phase 1: VPS ready & SSH reachable (25%) ----
  await onProgress({ percent: 25, label: '☁️ Membuat VPS...', phase: 'vps' });
  const sshOk = mock ? true : await waitPort(host, 22, {
    timeoutMs: Math.max(60_000, totalDeadline - Date.now() - 60_000),
    intervalMs: 5000,
  });
  if (!sshOk) throw new Error('SSH port 22 tidak dapat diakses (VPS belum siap)');

  // ---- Phase 2: SSH connect (50%) ----
  await onProgress({ percent: 50, label: '🔐 Menghubungkan SSH...', phase: 'ssh' });
  const slug = slugForVersion(windowsVersion);
  const installerUrl = installerBaseUrl ? `${installerBaseUrl.replace(/\/$/, '')}/${slug}.sh` : '';

  // ---- Phase 3: Install Windows & konfigurasi RDP (70%) ----
  await onProgress({ percent: 70, label: '🖥️ Menginstall & Mengkonfigurasi RDP...', phase: 'install' });
  if (!mock) {
    // Escape adminPassword: single-quote wrapper + escape single-quotes
    const pw = String(adminPassword || '').replace(/'/g, `'\\''`);
    const cmd = `curl -fsSL "${installerUrl}" | bash -s '${pw}' '${windowsVersion}'`;
    const res = await sshExec({
      host, username: sshUser, password: sshPassword, privateKey: sshPrivateKey || undefined,
      command: cmd, timeoutMs: Math.max(5 * 60_000, totalDeadline - Date.now() - 3 * 60_000),
    });
    if (res.code !== 0) {
      throw new Error(`Installer exited code=${res.code}: ${(res.err || res.out || '').slice(-200)}`);
    }
  } else {
    // Mock installer — tiny delay to allow progress UI to render.
    await new Promise(r => setTimeout(r, 200));
  }

  // ---- Phase 4: Wait Windows RDP port ready (90%) ----
  await onProgress({ percent: 90, label: '🔑 Mengambil Detail Login...', phase: 'rdp-port' });
  const rdpOk = mock ? true : await waitPort(host, rdpPort, {
    timeoutMs: Math.max(60_000, totalDeadline - Date.now()),
    intervalMs: 10000,
  });
  if (!rdpOk) throw new Error(`RDP port ${rdpPort} tidak terbuka setelah install`);

  // ---- Phase 5: Done (100%) ----
  await onProgress({ percent: 100, label: '🎉 RDP BERHASIL DIBUAT', phase: 'done' });

  return {
    ip: host,
    port: rdpPort,
    username: 'Administrator',
    password: adminPassword,
    windowsVersion,
    region,
  };
}

module.exports = { installRdp, slugForVersion, WINDOWS_SLUGS, waitPort, probePort };
