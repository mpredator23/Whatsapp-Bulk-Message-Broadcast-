const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { withTimeout, clearChromiumLocks } = require('../util');

test('withTimeout rejects a hanging promise', async () => {
  const t0 = Date.now();
  await assert.rejects(withTimeout(new Promise(() => {}), 80, 'Tes'), /Tes melebihi batas waktu/);
  assert.ok(Date.now() - t0 < 1000);
});
test('withTimeout passes through results and errors', async () => {
  assert.equal(await withTimeout(Promise.resolve(7), 500), 7);
  await assert.rejects(withTimeout(Promise.reject(new Error('x')), 500), /x/);
});
test('clearChromiumLocks removes stale (dangling symlink) locks and keeps other files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chr-'));
  fs.symlinkSync('host-123', path.join(dir, 'SingletonLock'));   // symlink rusak, seperti yang ditinggalkan Chromium
  fs.writeFileSync(path.join(dir, 'SingletonCookie'), 'x');
  fs.mkdirSync(path.join(dir, 'Default'));
  clearChromiumLocks(dir);
  assert.throws(() => fs.lstatSync(path.join(dir, 'SingletonLock')));
  assert.throws(() => fs.lstatSync(path.join(dir, 'SingletonCookie')));
  assert.ok(fs.existsSync(path.join(dir, 'Default')));
  clearChromiumLocks(path.join(dir, 'tidak-ada'));   // folder belum ada: tidak error
});
