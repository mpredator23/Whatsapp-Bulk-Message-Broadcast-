// Aturan idle sesi WhatsApp (dipisah supaya bisa dites tanpa Chromium).
//  - sesi baru terkoneksi / baru dihubungkan: lastActivity = saat itu (masa tenggang idleMs)
//  - user punya job berstatus 'running': tidak pernah idle, berapa lama pun
//  - tidak ada aktivitas idleMs setelah aktivitas terakhir (termasuk job selesai): diputus
const PASSIVE_GET = ['/status', '/fotoprofil', '/profile-photo', '/health', '/auth/me'];

// Polling otomatis dari browser (status tiap 2 detik, progres job) BUKAN aktivitas user.
function isPassiveRequest(method, apiPath) {
  if (method !== 'GET') return false;
  if (PASSIVE_GET.includes(apiPath)) return true;
  return apiPath === '/jobs' || apiPath.startsWith('/jobs/');
}

function hasRunningJob(jobs, userId) {
  for (const j of jobs.values()) {
    if (j.userId === userId && j.status === 'running') return true;
  }
  return false;
}

function holdsBrowser(session) {
  return !!(session.client || session.reconnectTimer);
}

function findIdleSessions({ sessions, jobs, now, idleMs }) {
  const out = [];
  for (const s of sessions.values()) {
    if (!holdsBrowser(s)) continue;
    if (hasRunningJob(jobs, s.userId)) continue;
    if (now - (s.lastActivity || 0) >= idleMs) out.push(s);
  }
  return out;
}

function countActive(sessions) {
  let n = 0;
  for (const s of sessions.values()) if (holdsBrowser(s)) n++;
  return n;
}

module.exports = { isPassiveRequest, hasRunningJob, findIdleSessions, countActive };
