// Batas waktu untuk panggilan yang bisa menggantung (Chromium kehabisan RAM).
function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => reject(new Error(`${label || 'Operasi'} melebihi batas waktu ${Math.round(ms / 1000)} detik`)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(t));
}

// File kunci Chromium yang tertinggal di volume setelah container mati ->
// "The browser is already running for <dir>". Aman dihapus sebelum start sendiri.
const fs = require('fs');
const path = require('path');
const LOCKS = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];
function clearChromiumLocks(dir) {
  let removed = 0;
  for (const name of LOCKS) {
    const p = path.join(dir, name);
    try { fs.rmSync(p, { force: true }); removed++; } catch (e) {}
  }
  return removed;
}
// lstat dipakai di tes: SingletonLock biasanya symlink rusak, jadi existsSync salah.
module.exports = { withTimeout, clearChromiumLocks, LOCKS };
