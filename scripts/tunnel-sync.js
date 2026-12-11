// scripts/tunnel-sync.js
// Otomatisasi: capture URL Cloudflare Quick Tunnel + update public/config.js
// Push ke GitHub + aktifkan GitHub Pages via API.
// Opsional: update GitHub Gist.

const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');

const PROJECT_ROOT = path.resolve(__dirname, '..');

// Muat .env secara native (Node 20.12+)
try { process.loadEnvFile(path.join(PROJECT_ROOT, '.env')); } catch (e) {}
const CLOUDFLARED = path.join(PROJECT_ROOT, 'bin', 'cloudflared.exe');
const CONFIG_JS = path.join(PROJECT_ROOT, 'public', 'config.js');
const LOG_FILE = path.join(PROJECT_ROOT, 'logs', 'tunnel-sync.log');

const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const GIST_ID = process.env.GIST_ID || '';
const GIST_FILENAME = 'backend-url.json';
const AUTO_GIT_PUSH = process.env.AUTO_GIT_PUSH === 'true';
const REPO_OWNER = 'mpredator23';
const REPO_NAME = 'Whatsapp-Bulk-Message-Broadcast-';

function log(msg) {
  const ts = new Date().toISOString();
  const line = `[${ts}] ${msg}`;
  console.log(line);
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch (e) {}
}

function writeConfig(url) {
  const content = `// Konfigurasi frontend (diupdate otomatis oleh scripts/tunnel-sync.js)\n//
window.WA_API_BASE = /github\\.io$/.test(location.hostname)\n  ? '${url}'\n  : '';\n`;
  fs.writeFileSync(CONFIG_JS, content, 'utf8');
  log(`config.js diupdate: ${url}`);
}

function parseTunnelUrl(text) {
  const m = text.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
  return m ? m[0] : null;
}

async function updateGist(url) {
  if (!GITHUB_TOKEN || !GIST_ID) {
    log('Gist dilewati (GITHUB_TOKEN atau GIST_ID belum diset).');
    return;
  }
  const payload = JSON.stringify({
    files: {
      [GIST_FILENAME]: {
        content: JSON.stringify({ apiBaseUrl: url, updatedAt: new Date().toISOString() }, null, 2)
      }
    }
  });
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.github.com',
      path: `/gists/${GIST_ID}`,
      method: 'PATCH',
      headers: {
        'Authorization': `token ${GITHUB_TOKEN}`,
        'User-Agent': 'wa-bulk-tunnel-sync',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          log('Gist diupdate.');
          resolve();
        } else {
          reject(new Error(`Gist update gagal: ${res.statusCode} ${data}`));
        }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function gitPushConfig() {
  if (!AUTO_GIT_PUSH) {
    log('Auto-git push dilewati.');
    return;
  }
  if (!GITHUB_TOKEN) {
    log('Git push dilewati (GITHUB_TOKEN belum diset).');
    return;
  }
  try {
    // Push pakai URL ber-token sekali pakai ke HEAD:main; remote `origin` TETAP bersih (tanpa token).
    const repoUrl = `https://github.com/${REPO_OWNER}/${REPO_NAME}.git`;
    const authedUrl = `https://x-access-token:${GITHUB_TOKEN}@github.com/${REPO_OWNER}/${REPO_NAME}.git`;
    execSync('git add public/config.js', { cwd: PROJECT_ROOT, stdio: 'pipe' });
    // Cek apakah ada perubahan untuk di-commit
    const status = execSync('git status --porcelain', { cwd: PROJECT_ROOT, encoding: 'utf8' });
    if (status.trim()) {
      execSync(`git commit -m "chore: update backend tunnel URL ${new Date().toISOString()}"`, { cwd: PROJECT_ROOT, stdio: 'pipe' });
      execSync(`git push "${authedUrl}" HEAD:main`, { cwd: PROJECT_ROOT, stdio: 'pipe' });
      log('config.js di-push ke GitHub main.');
    } else {
      log('Tidak ada perubahan config.js untuk di-commit.');
    }
    // Safety: pastikan remote origin tidak pernah menyisakan token ter-tanam.
    try { execSync(`git remote set-url origin ${repoUrl}`, { cwd: PROJECT_ROOT, stdio: 'pipe' }); } catch (e) {}
  } catch (e) {
    log(`Git push gagal: ${sanitizeSensitive(e && e.message ? e.message : e)}`);
  }
}

function sanitizeSensitive(msg) {
  let s = String(msg || '');
  // Hapus token dari pesan error supaya tidak bocor ke log/console
  if (GITHUB_TOKEN) s = s.split(GITHUB_TOKEN).join('***');
  return s
    .replace(/x-access-token:[^@\s]+@/gi, 'x-access-token:***@')
    .replace(/ghp_[A-Za-z0-9]+/g, 'ghp_***');
}

async function enableGitHubPages() {
  if (!GITHUB_TOKEN) {
    log('Aktivasi GitHub Pages dilewati (GITHUB_TOKEN belum diset).');
    return;
  }
  const payload = JSON.stringify({
    source: {
      branch: 'main',
      path: '/'
    }
  });
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.github.com',
      path: `/repos/${REPO_OWNER}/${REPO_NAME}/pages`,
      method: 'PUT',
      headers: {
        'Authorization': `token ${GITHUB_TOKEN}`,
        'User-Agent': 'wa-bulk-tunnel-sync',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          log('GitHub Pages diaktifkan.');
          resolve();
        } else if (res.statusCode === 201 || res.statusCode === 202) {
          log('GitHub Pages sudah aktif atau sedang diproses.');
          resolve();
        } else {
          log(`GitHub Pages aktivasi: ${res.statusCode} ${data}`); // bisa sudah aktif
          resolve();
        }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function startTunnelAndWait(maxWaitMs = 45000) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(CLOUDFLARED)) {
      reject(new Error(`cloudflared.exe tidak ditemukan di ${CLOUDFLARED}`));
      return;
    }

    log('Menjalankan cloudflared...');
    const child = spawn(CLOUDFLARED, ['tunnel', '--no-autoupdate', '--url', 'http://localhost:3000'], {
      cwd: PROJECT_ROOT,
      windowsHide: false
    });

    let stdoutBuffer = '';
    let resolved = false;
    let timeoutId = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        child.kill();
        reject(new Error(`Timeout: URL tunnel tidak terdeteksi dalam ${maxWaitMs / 1000} detik.`));
      }
    }, maxWaitMs);

    function onOutput(txt) {
      stdoutBuffer += txt;
      const url = parseTunnelUrl(stdoutBuffer);
      if (url && !resolved) {
        resolved = true;
        clearTimeout(timeoutId);
        log(`URL tunnel terdeteksi: ${url}`);
        // JANGAN kill child — biarkan cloudflared tetap berjalan
        resolve({ url, child });
      }
    }

    child.stdout.on('data', (data) => {
      const txt = data.toString();
      process.stdout.write(txt);
      onOutput(txt);
    });

    child.stderr.on('data', (data) => {
      const txt = data.toString();
      process.stderr.write(txt);
      onOutput(txt);
    });

    child.on('error', (e) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeoutId);
        reject(e);
      }
    });

    child.on('close', (code) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeoutId);
        reject(new Error(`cloudflared keluar dengan kode ${code} sebelum URL terdeteksi.`));
      }
    });
  });
}

async function main() {
  let tunnelChild = null;
  try {
    // 1. Capture URL tunnel (cloudflared tetap berjalan setelah ini)
    const result = await startTunnelAndWait();
    const url = result.url;
    tunnelChild = result.child;

    // 2. Update config.js
    writeConfig(url);

    // 3. Update Gist (opsional)
    await updateGist(url).catch(e => log(`Gist error: ${e.message}`));

    // 4. Push ke GitHub
    gitPushConfig();

    // 5. Aktifkan GitHub Pages
    await enableGitHubPages().catch(e => log(`Pages error: ${e.message}`));

    log('========================================');
    log('SELESAI. Aplikasi dapat diakses via:');
    log(`  Frontend: https://${REPO_OWNER}.github.io/${REPO_NAME}/`);
    log(`  Backend:  ${url}`);
    log('========================================');
    log('Catatan: cloudflared tetap berjalan di background.');
    log('Jika tunnel URL berubah, jalankan ulang: node scripts/tunnel-sync.js');
    log('========================================');

    // Jangan exit — biarkan cloudflared (tunnelChild) tetap hidup
    // Proses akan tetap hidup karena tunnelChild masih terreferensi
  } catch (e) {
    log(`ERROR: ${e.message}`);
    if (tunnelChild) tunnelChild.kill();
    process.exit(1);
  }
}

main();