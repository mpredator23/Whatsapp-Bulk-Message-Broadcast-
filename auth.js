// Login: users in Postgres, stateless HMAC-signed token (Bearer header, or ?token= for PDF/links).
const crypto = require('crypto');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000;
const SECRET = process.env.AUTH_SECRET || '';
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: /sslmode=require/.test(process.env.DATABASE_URL) ? { rejectUnauthorized: false } : undefined
    })
  : null;
let dbReady = false;
const revokedTokens = new Set();   // logout server-side; token stateless tetap di-revoke di memory

const b64 = (b) => Buffer.from(b).toString('base64url');
const sign = (p) => crypto.createHmac('sha256', SECRET).update(p).digest('base64url');

function makeToken(user) {
  const payload = b64(JSON.stringify({ u: user.username, exp: Date.now() + TOKEN_TTL_MS }));
  return payload + '.' + sign(payload);
}
function readToken(t) {
  if (!t || !SECRET) return null;
  const raw = String(t);
  if (revokedTokens.has(raw)) return null;
  const [payload, sig] = raw.split('.');
  if (!payload || !sig) return null;
  const expected = sign(payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return d.exp > Date.now() ? d : null;
  } catch (e) { return null; }
}

async function init() {
  if (!pool || !SECRET) {
    console.warn('[AUTH] DATABASE_URL / AUTH_SECRET belum diset: semua API terkunci (503).');
    return;
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  const { ADMIN_USERNAME, ADMIN_PASSWORD } = process.env;
  if (ADMIN_USERNAME && ADMIN_PASSWORD) {
    const hash = await bcrypt.hash(ADMIN_PASSWORD, 12);
    // sinkronkan password admin dengan env setiap start (ganti password = ubah env lalu redeploy)
    await pool.query(
      `INSERT INTO users (username, password_hash) VALUES ($1, $2)
       ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash`,
      [ADMIN_USERNAME.trim().toLowerCase(), hash]);
    console.log('[AUTH] admin user siap:', ADMIN_USERNAME);
  }
  dbReady = true;
}

const attempts = new Map(); // ip -> {n, reset}
function throttled(ip) {
  const now = Date.now();
  const a = attempts.get(ip);
  if (!a || a.reset < now) { attempts.set(ip, { n: 0, reset: now + 15 * 60 * 1000 }); return false; }
  return a.n >= 10;
}

function requireAuth(req, res, next) {
  if (!dbReady) return res.status(503).json({ ok: false, error: 'Login belum dikonfigurasi di server.' });
  const d = readToken(tokenFrom(req));
  if (!d) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  req.user = d.u;
  next();
}

// Cookie hanya dipakai untuk membuka halaman (navigasi browser tidak bisa kirim header Bearer).
// API tetap hanya menerima Bearer/?token, jadi cookie tidak membuka celah CSRF ke /api.
const COOKIE = 'wa_session';
function cookieFrom(req) {
  const m = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(COOKIE + '='));
  return m ? decodeURIComponent(m.slice(COOKIE.length + 1)) : '';
}
function setSessionCookie(req, res, token) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.append('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TOKEN_TTL_MS / 1000}${secure ? '; Secure' : ''}`);
}

function requireWebAuth(req, res, next) {
  if (dbReady && (readToken(cookieFrom(req)) || readToken(tokenFrom(req)))) return next();
  res.redirect(302, '/login.html');
}

function install(app, express) {
  app.post('/api/auth/login', async (req, res) => {
    if (!dbReady) return res.status(503).json({ ok: false, error: 'Login belum dikonfigurasi di server.' });
    const ip = req.ip;
    if (throttled(ip)) return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan. Coba lagi nanti.' });
    const { username, password } = req.body || {};
    const fail = () => { attempts.get(ip).n++; return res.status(401).json({ ok: false, error: 'Username atau password salah.' }); };
    if (typeof username !== 'string' || typeof password !== 'string') return fail();
    try {
      const r = await pool.query('SELECT username, password_hash FROM users WHERE username = $1', [username.trim().toLowerCase()]);
      const row = r.rows[0];
      const ok = await bcrypt.compare(password, row ? row.password_hash : '$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvali');
      if (!row || !ok) return fail();
      attempts.delete(ip);
      const token = makeToken(row);
      setSessionCookie(req, res, token);
      res.json({ ok: true, token, username: row.username });
    } catch (e) {
      console.error('[AUTH] login error', e.message);
      res.status(500).json({ ok: false, error: 'Kesalahan server.' });
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    for (const t of [tokenFrom(req), cookieFrom(req)]) if (t) revokedTokens.add(String(t));
    res.append('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    res.json({ ok: true });
  });

  app.get('/api/auth/me', (req, res) => {
    const d = readToken(tokenFrom(req));
    if (!d) {
      res.append('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0`);
      return res.status(401).json({ ok: false });
    }
    // token di localStorage valid tapi cookie belum ada (login lama) -> pasang cookie agar / bisa dibuka
    if (!readToken(cookieFrom(req))) setSessionCookie(req, res, tokenFrom(req));
    res.json({ ok: true, username: d.u });
  });

  // semua /api lain wajib login (kecuali health & short link /s/:id)
  app.use('/api', (req, res, next) => {
    if (req.path === '/health' || req.method === 'OPTIONS') return next();
    return requireAuth(req, res, next);
  });
}

function tokenFrom(req) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) return h.slice(7);
  return req.query && req.query.token;
}

module.exports = { init, install, requireAuth, requireWebAuth };
