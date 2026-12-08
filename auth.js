// Login: users in Postgres, stateless HMAC-signed token (Bearer header, or ?token= for PDF/links).
const crypto = require('crypto');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const { google } = require('googleapis');

const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000;
const SECRET = process.env.AUTH_SECRET || '';

// Google OAuth (opsional). Set GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET (+ GOOGLE_CALLBACK_URL di production).
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || process.env.GOOGLE_OAUTH_CLIENT_SECRET || '';
const GOOGLE_CALLBACK_URL = process.env.GOOGLE_CALLBACK_URL || process.env.GOOGLE_REDIRECT_URI || '';
const oauthStates = new Map();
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
  await pool.query(`CREATE TABLE IF NOT EXISTS drafts (
    username TEXT PRIMARY KEY,
    wid TEXT,
    data JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id TEXT`);
  try { await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS users_google_id_unique ON users(google_id) WHERE google_id IS NOT NULL`); } catch (e) {}
  try { await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users(email) WHERE email IS NOT NULL`); } catch (e) {}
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

function appOrigin(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host') || `localhost:${process.env.PORT || 3000}`;
  return `${proto}://${host}`;
}

function safeReturnTo(req, value) {
  const fallback = process.env.GOOGLE_RETURN_URL || req.get('referer') || appOrigin(req) + '/login.html';
  const raw = String(value || fallback).trim();
  try {
    const u = new URL(raw, appOrigin(req));
    const own = new URL(appOrigin(req));
    const allowedHosts = [own.hostname, 'localhost', '127.0.0.1'];
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return fallback;
    if (u.hostname.endsWith('.github.io') || allowedHosts.includes(u.hostname)) return u.toString();
  } catch (e) {}
  return fallback;
}

function install(app, express) {
  // Daftar akun baru (username/email + password).
  app.post('/api/auth/register', async (req, res) => {
    if (!dbReady) return res.status(503).json({ ok: false, error: 'Login belum dikonfigurasi di server.' });
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string') return res.status(400).json({ ok: false, error: 'Username & password wajib.' });
    const uname = username.trim().toLowerCase();
    if (uname.length < 3) return res.status(400).json({ ok: false, error: 'Username minimal 3 karakter.' });
    if (password.length < 8) return res.status(400).json({ ok: false, error: 'Password minimal 8 karakter.' });
    try {
      const exists = await pool.query('SELECT 1 FROM users WHERE username = $1 OR email = $1', [uname]);
      if (exists.rows.length) return res.status(409).json({ ok: false, error: 'Akun sudah terdaftar.' });
      const hash = await bcrypt.hash(password, 12);
      const email = uname.includes('@') ? uname : null;
      const r = await pool.query(
        'INSERT INTO users (username, password_hash, email) VALUES ($1, $2, $3) RETURNING username',
        [uname, hash, email]);
      const row = r.rows[0];
      const token = makeToken(row);
      setSessionCookie(req, res, token);
      res.status(201).json({ ok: true, token, username: row.username });
    } catch (e) {
      console.error('[AUTH] register error', e.message);
      res.status(500).json({ ok: false, error: 'Kesalahan server.' });
    }
  });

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

  // Google login + register
  app.get('/api/auth/config', (req, res) => res.json({ ok: true, google: !!(dbReady && GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) }));

  app.get('/api/auth/google', (req, res) => {
    if (!dbReady || !GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return res.status(503).send('Login Google belum dikonfigurasi.');
    const returnTo = safeReturnTo(req, req.query.returnTo);
    const state = crypto.randomBytes(24).toString('hex');
    oauthStates.set(state, { returnTo, createdAt: Date.now() });
    // cleanup
    for (const [k, v] of oauthStates) if (Date.now() - v.createdAt > 10 * 60 * 1000) oauthStates.delete(k);
    const client = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_CALLBACK_URL || appOrigin(req) + '/api/auth/google/callback');
    const url = client.generateAuthUrl({
      scope: ['openid', 'email', 'profile'],
      access_type: 'online',
      prompt: 'select_account',
      state
    });
    res.redirect(url);
  });

  app.get('/api/auth/google/callback', async (req, res) => {
    const saved = oauthStates.get(String(req.query.state || ''));
    if (saved) oauthStates.delete(String(req.query.state || ''));
    const returnTo = (saved && saved.returnTo) || safeReturnTo(req);
    const fail = (msg) => { const sep = returnTo.includes('?') ? '&' : '?'; return res.redirect(returnTo + sep + 'msg=' + encodeURIComponent(msg)); };
    if (!dbReady || !GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return fail('Login Google belum dikonfigurasi.');
    if (!saved || Date.now() - saved.createdAt > 10 * 60 * 1000) return fail('Sesi Google kedaluwarsa. Coba lagi.');
    if (req.query.error) return fail('Login Google dibatalkan.');
    if (!req.query.code) return fail('Kode login Google tidak ada.');
    try {
      const client = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_CALLBACK_URL || appOrigin(req) + '/api/auth/google/callback');
      const tokenResponse = await client.getToken(String(req.query.code));
      client.setCredentials(tokenResponse.tokens);
      const oauth2 = google.oauth2({ version: 'v2', auth: client });
      const { data } = await oauth2.userinfo.get();
      const googleId = String(data.id || data.sub || '');
      const email = String(data.email || '').trim().toLowerCase();
      const name = String(data.name || '').trim();
      if (!googleId || !email) return fail('Email Google tidak tersedia.');
      if (data.verified_email === false) return fail('Email Google belum terverifikasi.');

      let r = await pool.query('SELECT username FROM users WHERE google_id = $1', [googleId]);
      let row = r.rows[0];
      if (!row) {
        r = await pool.query('SELECT username FROM users WHERE email = $1 OR username = $1', [email]);
        row = r.rows[0];
        if (row) await pool.query('UPDATE users SET google_id = $1, email = COALESCE(email, $2) WHERE username = $3', [googleId, email, row.username]);
      }
      if (!row) {
        let username = email || `google-${googleId}`;
        const clash = await pool.query('SELECT 1 FROM users WHERE username = $1', [username]);
        if (clash.rows.length) username = `google-${googleId}`;
        const randomPasswordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
        r = await pool.query(
          'INSERT INTO users (username, password_hash, email, google_id) VALUES ($1, $2, $3, $4) RETURNING username',
          [username, randomPasswordHash, email, googleId]);
        row = r.rows[0];
      }
      const token = makeToken(row);
      setSessionCookie(req, res, token);
      const sep = returnTo.includes('?') ? '&' : '?';
      // returnTo login.html -> cek token & lanjut index. name tidak perlu disimpan.
      return res.redirect(returnTo + sep + 'token=' + encodeURIComponent(token) + (name ? '&name=' + encodeURIComponent(name) : ''));
    } catch (e) {
      console.error('[AUTH] Google OAuth error', e.message);
      return fail('Login Google gagal.');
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

module.exports = { init, install, requireAuth, requireWebAuth, pool: () => pool };
