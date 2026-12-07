const express = require('express');
const cors = require('cors');
const auth = require('./auth');
const path = require('path');
const fs = require('fs');
const qrcode = require('qrcode');
const multer = require('multer');
const XLSX = require('xlsx');
let Puppeteer;
try { Puppeteer = require('puppeteer'); } catch (e) { Puppeteer = null; }
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
let LoadUtils;
try {
  ({ LoadUtils } = require('whatsapp-web.js/src/util/Injected/Utils'));
} catch (e) {
  LoadUtils = null;
}

const app = express();
app.use(cors({ origin: true }));   // allow GitHub Pages frontend to call backend API when backend is reachable
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// halaman utama hanya untuk user terautentikasi; halaman awal = login.
// Harus dipasang SEBELUM express.static agar `/index.html` tidak langsung disajikan.
const PUBLIC_DIR = path.join(__dirname, 'public');
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (req.path !== '/' && req.path !== '/index.html') return next();
  return auth.requireWebAuth(req, res, () => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
});
app.use(express.static(PUBLIC_DIR, { index: false }));
auth.install(app, express);   // /api/* wajib login (kecuali health & auth login)
auth.init().catch(e => console.error('[AUTH] init gagal:', e.message));
app.get('/login', (req, res) => res.redirect(302, '/login.html'));

const PORT = process.env.PORT || 3000;

// Chrome / Chromium executable. Railway Docker: /usr/bin/chromium. Lokal Windows fallback.
const CHROME_PATH = process.env.PUPPETEER_EXECUTABLE_PATH
  || process.env.CHROME_PATH
  || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

// Sesi WhatsApp persisten. Pasang volume (Railway /data) + set WA_AUTH_PATH, mis. /data/.wwebjs_auth.
// Railway Volume bisa otomatis terpakai lewat RAILWAY_VOLUME_MOUNT_PATH.
const WA_AUTH_PATH = process.env.WA_AUTH_PATH
  || (process.env.RAILWAY_VOLUME_MOUNT_PATH ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, '.wwebjs_auth') : null)
  || path.join(__dirname, '.wwebjs_auth');

// ---------- WhatsApp client state ----------
let waClient = null;
let waStatus = 'disconnected'; // disconnected | initializing | qr | authenticated | ready | auth_failure
let waQrDataUrl = null;
let waInfo = null;
let waLastDisconnect = null;
let waLastError = null;        // pesan error terakhir init/reconnect WhatsApp (untuk diagnosa QR tidak muncul)

// ----- Auto-reconnect (kalau WA terputus tak sengaja dari perangkat) -----
// Ketika user tidak sengaja memutuskan WA dari perangkatnya (unlink dari ponsel,
// sesi kedaluwarsa, auth_failure, dsb.), sistem mendeteksi koneksi terputus lalu
// secara otomatis mengulangi proses dari scan QR.
let waManualStop = false;        // user sengaja klik Putuskan/Logout di aplikasi ini
let waAutoReconnect = true;      // auto retry dari scan QR saat putus tak sengaja
let waReconnectTimer = null;
let waReconnectAttempts = 0;
let waDisconnectHandling = false;
const WA_RECONNECT_MAX_ATTEMPTS = 10;

// Authenticated berarti sesi sudah lolos login dan sudah bisa dipakai untuk mengirim.
// Ready adalah status yang lebih matang, tetapi kita tidak boleh memblokir pengiriman
// hanya karena event 'ready' belum/tidak pernah terpanggil.
function isWaUsable() {
  return !!waClient && (waStatus === 'ready' || waStatus === 'authenticated');
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Event 'authenticated' bisa muncul sebelum window.WWebJS (LoadUtils) selesai di-inject.
// Mengirim sebelum itu menyebabkan: Cannot read properties of undefined (reading 'getChat').
async function pageHasSendSupport() {
  if (!waClient || !waClient.pupPage) return false;
  try {
    return await waClient.pupPage.evaluate(() => {
      return typeof window !== 'undefined'
        && typeof window.Store !== 'undefined'
        && typeof window.Store.WidFactory !== 'undefined'
        && typeof window.WWebJS !== 'undefined'
        && typeof window.WWebJS.getChat === 'function'
        && typeof window.WWebJS.sendMessage === 'function';
    });
  } catch (e) {
    return false;
  }
}

async function storeIsReady() {
  if (!waClient || !waClient.pupPage) return false;
  try {
    return await waClient.pupPage.evaluate(() => {
      return typeof window !== 'undefined' && typeof window.Store !== 'undefined' && typeof window.Store.WidFactory !== 'undefined';
    });
  } catch (e) {
    return false;
  }
}

async function ensureWaWebJsReady(maxMs = 30000) {
  if (!waClient || !waClient.pupPage) return false;
  const startedAt = Date.now();

  while (Date.now() - startedAt < maxMs) {
    if (await pageHasSendSupport()) {
      if (waStatus !== 'ready') {
        waStatus = 'ready';
        try { waInfo = waClient.info || waInfo; } catch (e) {}
      }
      return true;
    }

    // Kalau Store sudah ada tapi WWebJS belum di-inject, inject sendiri.
    // Ini fallback kalau event ready/LoadUtils dari whatsapp-web.js belum sempat jalan atau gagal.
    if (LoadUtils && await storeIsReady()) {
      try {
        await waClient.pupPage.evaluate(LoadUtils);
      } catch (e) {
        console.warn('[WA] gagal inject LoadUtils:', e.message);
      }
      await sleepMs(400);
      if (await pageHasSendSupport()) {
        if (waStatus !== 'ready') {
          waStatus = 'ready';
          try { waInfo = waClient.info || waInfo; } catch (e) {}
        }
        return true;
      }
    }

    await sleepMs(400);
  }

  return pageHasSendSupport();
}

function isWWebJsNotReadyError(e) {
  const msg = String((e && e.message) || e || '');
  // Hanya retry kalau komponen pengiriman belum di-inject / tidak ditemukan.
  // JANGAN match semua "window.WWebJS..." karena error di dalam sendSeen/markedUnread bukan "komponen belum siap".
  return /window\.WWebJS\.(getChat|sendMessage) is not a function/i.test(msg)
    || /window\.WWebJS is undefined/i.test(msg)
    || /Cannot read properties of undefined \(reading '(getChat|sendMessage)'\)/i.test(msg)
    || /Cannot read properties of undefined \(reading "(getChat|sendMessage)"\)/i.test(msg)
    || /reading 'getChat'/i.test(msg)
    || /reading "getChat"/i.test(msg)
    || /WWebJS\.getChat.*(not a function|undefined)/i.test(msg)
    || /WWebJS\.sendMessage.*(not a function|undefined)/i.test(msg)
    || /LoadUtils/i.test(msg);
}

function isMediaSenderError(e) {
  const msg = String((e && e.message) || e || '');
  return /Data passed to getter must include an id property/i.test(msg)
    || /got undefined/i.test(msg)
    || /getSender|getValidatedSender/i.test(msg);
}

async function installMediaSafePatch(client) {
  if (!client || !client.pupPage) return;
  try {
    await client.pupPage.evaluate(() => {
      const store = window.Store;
      const sendMessageStore = store && store.SendMessage;
      if (!sendMessageStore || typeof sendMessageStore.addAndSendMsgToChat !== 'function') return;

      // Kompatibilitas versi whatsapp-web.js lama dengan build WhatsApp Web baru.
      const userStoreForAlias = (store && store.User) || {};
      if (typeof userStoreForAlias.getMaybeMeUser !== 'function') {
        userStoreForAlias.getMaybeMeUser = function () {
          if (typeof userStoreForAlias.getMaybeMePnUser === 'function') return userStoreForAlias.getMaybeMePnUser();
          if (typeof userStoreForAlias.getMaybeMeLidUser === 'function') return userStoreForAlias.getMaybeMeLidUser();
          return null;
        };
      }

      if (sendMessageStore.__waBulkMediaSafePatched) return;

      // Beberapa build WhatsApp Web tidak mengembalikan Msg yang bisa di-serialize setelah send.
      // Pengiriman sudah dilakukan sebelum return; jangan gagalkan job hanya karena serialization response.
      try {
        if (window.WWebJS && typeof window.WWebJS.getMessageModel === 'function' && !window.WWebJS.__waBulkSafeGetMessageModelPatched) {
          const originalGetMessageModel = window.WWebJS.getMessageModel;
          window.WWebJS.getMessageModel = function (message) {
            try {
              if (!message || typeof message.serialize !== 'function') return null;
              return originalGetMessageModel.call(window.WWebJS, message);
            } catch (e) {
              return null;
            }
          };
          window.WWebJS.__waBulkSafeGetMessageModelPatched = true;
        }
      } catch (e) {}

      const originalAddAndSend = sendMessageStore.addAndSendMsgToChat;
      sendMessageStore.addAndSendMsgToChat = function (chat, message) {
        try {
          sendMessageStore.__waBulkLastMsgProps = message;
          const userStore = store.User || {};
          const me = (typeof userStore.getMaybeMePnUser === 'function' && userStore.getMaybeMePnUser())
            || (typeof userStore.getMaybeMeLidUser === 'function' && userStore.getMaybeMeLidUser())
            || (store.Conn && (store.Conn.me || store.Conn.wid))
            || null;

          if (message) {
            // Beberapa versi WhatsApp Web menaruh field media (mis. from/id) bernilai undefined
            // di dalam mediaOptions; pastikan field pengirim tidak tertimpa undefined.
            if (!message.from && me) message.from = me;
            if (!message.author && me) message.author = me;
            if (!message.to && chat && chat.id) message.to = chat.id;

            // window.WWebJS.sendMessage membuat type:'chat' dulu; untuk pesan media,
            // jangan biarkan objek akhirnya terlihat seperti teks biasa.
            const hasMedia = !!(message.mediaObject || message.mimetype || message.__x_mimetype || message.filehash || message.__x_filehash);
            if (hasMedia) {
              const mimetype = String(message.mimetype || message.__x_mimetype || '').toLowerCase();
              const outwardType = mimetype.indexOf('image/') === 0 ? 'image' : (message.type === 'sticker' ? 'sticker' : 'document');
              message.type = outwardType;
              message.__x_type = outwardType;
              if (message.body === undefined || message.body === null) message.body = '';
              if (message.caption === undefined || message.caption === null) message.caption = message.body;
            }
          }
        } catch (e) {}

        const result = originalAddAndSend.call(sendMessageStore, chat, message);
        try {
          if (Array.isArray(result) && result[1] && typeof result[1].then === 'function') {
            const wrappedSendResult = result[1].then((value) => {
              window.__waBulkLastSendResult = value;
              return value;
            }, (error) => {
              window.__waBulkLastSendError = String(error && error.message ? error.message : error);
              throw error;
            });
            return [result[0], wrappedSendResult];
          }
        } catch (e) {}
        return result;
      };

      sendMessageStore.__waBulkMediaSafePatched = true;

      // Patch WAWebMsgModelUtils.getValidatedSender sebagai fallback terakhir.
      // Pada beberapa build WhatsApp Web, getSender dipanggil saat field constructor belum lengkap;
      // kalau original throw, kembalikan pengirim yang pasti ada (message.from/author atau akun sendiri).
      try {
        const requireFn = typeof window.require === 'function' ? window.require : null;
        const msgModelUtils = requireFn ? requireFn('WAWebMsgModelUtils') : null;
        if (msgModelUtils && typeof msgModelUtils.getValidatedSender === 'function' && !msgModelUtils.__waBulkSafeSenderPatched) {
          const originalGetValidatedSender = msgModelUtils.getValidatedSender;
          msgModelUtils.getValidatedSender = function (message) {
            try {
              return originalGetValidatedSender.call(msgModelUtils, message);
            } catch (e) {
              const userStore = store.User || {};
              const me = (typeof userStore.getMaybeMePnUser === 'function' && userStore.getMaybeMePnUser())
                || (typeof userStore.getMaybeMeLidUser === 'function' && userStore.getMaybeMeLidUser())
                || (store.Conn && (store.Conn.me || store.Conn.wid))
                || null;

              if (message && message.from) return message.from;
              if (message && message.author) return message.author;
              if (message && message.id && message.id.remote) return message.id.remote;
              return me;
            }
          };
          msgModelUtils.__waBulkSafeSenderPatched = true;
        }

        const msgGetters = requireFn ? requireFn('WAWebMsgGetters') : null;
        if (msgGetters && typeof msgGetters.getSender === 'function' && !msgGetters.__waBulkSafeGetSenderPatched) {
          const originalGetSender = msgGetters.getSender;
          msgGetters.getSender = function (message) {
            try {
              return originalGetSender.call(msgGetters, message);
            } catch (e) {
              const userStore = store.User || {};
              const me = (typeof userStore.getMaybeMePnUser === 'function' && userStore.getMaybeMePnUser())
                || (typeof userStore.getMaybeMeLidUser === 'function' && userStore.getMaybeMeLidUser())
                || (typeof userStore.getMaybeMeUser === 'function' && userStore.getMaybeMeUser())
                || (store.Conn && (store.Conn.me || store.Conn.wid))
                || null;

              if (message && message.from) return message.from;
              if (message && message.author) return message.author;
              if (message && message.id && message.id.remote) return message.id.remote;
              return me;
            }
          };
          msgGetters.__waBulkSafeGetSenderPatched = true;
        }
      } catch (e) {}

      // Patch langsung constructor Msg sebagai lapisan terakhir sebelum error getValidatedSender.
      const msgStore = store.Msg;
      if (msgStore && typeof msgStore.modelClass === 'function' && !msgStore.__waBulkMsgSafePatched) {
        const OriginalMsgModel = msgStore.modelClass;
        msgStore.modelClass = function (message) {
          try {
            msgStore.__waBulkLastMsgArg = message;
            const userStore = store.User || {};
            const me = (typeof userStore.getMaybeMePnUser === 'function' && userStore.getMaybeMePnUser())
              || (typeof userStore.getMaybeMeLidUser === 'function' && userStore.getMaybeMeLidUser())
              || (store.Conn && (store.Conn.me || store.Conn.wid))
              || null;

            if (message) {
              if (!message.from && me) message.from = me;
              if (!message.author && me) message.author = me;
              if (!message.to) {
                message.to = (message.id && message.id.remote) || message.to;
              }
              if (!message.id && message.key) message.id = message.key;
            }
          } catch (e) {}

          return new OriginalMsgModel(message);
        };
        msgStore.__waBulkMsgSafePatched = true;
      }

      // Patch prototype.initialize pada kelas Msg, karena error terjadi di dalamnya
      // sebelum pemanggil addAndSendMsgToChat bisa lanjut.
      try {
        const MsgClass = msgStore && msgStore.modelClass;
        if (MsgClass && MsgClass.prototype && typeof MsgClass.prototype.initialize === 'function' && !MsgClass.prototype.__waBulkSafeInitializePatched) {
          const originalInitialize = MsgClass.prototype.initialize;
          const requireFn = typeof window.require === 'function' ? window.require : null;
          MsgClass.prototype.initialize = function (attributes, options) {
            const isMedia = !!(attributes && (
              attributes.mediaObject
              || attributes.mimetype
              || attributes.__x_mimetype
              || attributes.filehash
              || attributes.__x_filehash
              || attributes.type === 'image'
              || attributes.type === 'document'
              || attributes.type === 'sticker'
            ));

            if (!isMedia || !requireFn) {
              return originalInitialize.call(this, attributes, options);
            }

            const msgModelUtils = requireFn('WAWebMsgModelUtils');
            const originalGetValidatedSender = msgModelUtils.getValidatedSender;
            msgModelUtils.getValidatedSender = function () { return null; };
            try {
              return originalInitialize.call(this, attributes, options);
            } finally {
              msgModelUtils.getValidatedSender = originalGetValidatedSender;
            }
          };
          MsgClass.prototype.__waBulkSafeInitializePatched = true;
        }
      } catch (e) {}
    });
  } catch (e) {
    console.warn('[WA] gagal memasang media safe patch:', e.message);
  }
}

async function sendOneMessage(client, target, media, personalized, extraOptions = {}) {
  // sendSeen menyebabkan error di beberapa versi WhatsApp Web: markedUnread undefined.
  // Pengiriman pesan tidak perlu menandai chat sebagai sudah dibaca.
  const options = { sendSeen: false, waitUntilMsgSent: true, ...extraOptions };
  await installMediaSafePatch(client);
  if (client.pupPage) {
    try { await client.pupPage.evaluate(() => { window.__waBulkLastSendError = null; window.__waBulkLastSendResult = null; }); } catch (e) {}
  }

  if (media) {
    await client.sendMessage(target, media, { caption: personalized, ...options });
  } else {
    await client.sendMessage(target, personalized, options);
  }

  if (client.pupPage) {
    const sendError = await client.pupPage.evaluate(() => window.__waBulkLastSendError || null);
    if (sendError) throw new Error(sendError);
  }
}

async function sendOneMessageWithRetry(client, target, media, personalized) {
  try {
    await sendOneMessage(client, target, media, personalized);
    return;
  } catch (e) {
    if (isWWebJsNotReadyError(e)) {
      // window.WWebJS belum di-inject: coba inject + tunggu, lalu kirim ulang sekali.
      await ensureWaWebJsReady(10000);
      await sendOneMessage(client, target, media, personalized);
      return;
    }

    if (media && isMediaSenderError(e)) {
      // Fallback kalau WhatsApp Web gagal membuat pesan gambar inline.
      // Gambar tetap dikirim sebagai lampiran, hanya sebagai document/file.
      await installMediaSafePatch(client);
      await sendOneMessage(client, target, media, personalized, { sendMediaAsDocument: true });
      return;
    }

    throw e;
  }
}

function clearReconnectTimer() {
  if (waReconnectTimer) {
    clearTimeout(waReconnectTimer);
    waReconnectTimer = null;
  }
}

// Bersihkan sesi lokal yang kedaluwarsa supaya inisialisasi ulang menghasilkan QR baru
// (bukan mencoba memulihkan sesi yang sudah dilepas dari perangkat -> loop).
function clearStaleAuth() {
  const sessionPath = path.join(WA_AUTH_PATH, 'session-bulk');
  try { fs.rmSync(sessionPath, { recursive: true, force: true }); } catch (e) {}
}

function scheduleReconnect() {
  if (waManualStop || !waAutoReconnect) return;                 // putus manual / auto mati
  if (waReconnectTimer) return;                                 // sudah dijadwalkan
  if (waReconnectAttempts >= WA_RECONNECT_MAX_ATTEMPTS) {
    console.warn('[WA] auto-reconnect dihentikan setelah', waReconnectAttempts, 'percobaan. Klik Hubungkan untuk coba lagi.');
    return;
  }
  waReconnectAttempts++;
  const wait = Math.min(2000 * waReconnectAttempts, 15000);     // backoff, cap 15s
  console.log(`[WA] koneksi terputus tak sengaja -> auto mengulangi dari scan QR dalam ${wait}ms (percobaan ${waReconnectAttempts})`);
  waReconnectTimer = setTimeout(() => {
    waReconnectTimer = null;
    if (waManualStop) return;
    if (waClient) return;                                       // sudah tersambung kembali
    try {
      initWhatsApp();
    } catch (e) {
      console.error('[WA] auto-reconnect init error', e);
      scheduleReconnect();
    }
  }, wait);
}

async function restartFromQr(client) {
  // putus tak sengaja: hancurkan klien lama, bersihkan sesi, mulai ulang dari scan QR
  if (waClient === client) waClient = null;
  try { await client.destroy(); } catch (e) {}
  clearStaleAuth();
  scheduleReconnect();
}

function initWhatsApp() {
  if (waClient) return;
  clearReconnectTimer();
  waManualStop = false;
  waStatus = 'initializing';
  waQrDataUrl = null;
  waLastError = null;

  const client = new Client({
    authStrategy: new LocalAuth({ clientId: 'bulk', dataPath: WA_AUTH_PATH }),
    puppeteer: {
      executablePath: CHROME_PATH,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    }
  });
  waClient = client;

  client.on('qr', async (qr) => {
    waStatus = 'qr';
    waReconnectAttempts = 0;                                    // QR tampil: proses scan QR dimulai ulang
    try { waQrDataUrl = await qrcode.toDataURL(qr); waLastError = null; }
    catch (e) { waQrDataUrl = null; waLastError = 'Gagal render QR: ' + ((e && e.message) || e); }
    console.log('[WA] QR received');
  });
  client.on('authenticated', () => { waStatus = 'authenticated'; console.log('[WA] authenticated'); });
  client.on('ready', () => {
    waStatus = 'ready';
    waInfo = client.info;
    waReconnectAttempts = 0;
    waLastError = null;
    clearReconnectTimer();
    console.log('[WA] ready', waInfo && waInfo.wid && waInfo.wid.user);
  });
  client.on('auth_failure', async (m) => {
    waStatus = 'auth_failure';
    waLastError = String(m || 'auth_failure');
    console.log('[WA] auth_failure', m);
    if (waManualStop || !waAutoReconnect) return;
    if (waDisconnectHandling) return;
    waDisconnectHandling = true;
    try {
      if (waClient === client) waClient = null;
      try { await client.destroy(); } catch (e) {}
      clearStaleAuth();
      scheduleReconnect();
    } finally {
      waDisconnectHandling = false;
    }
  });
  client.on('disconnected', async (reason) => {
    // putus manual dari aplikasi: jangan auto-restart QR
    if (waManualStop) {
      waStatus = 'disconnected';
      waLastDisconnect = reason;
      waInfo = null;
      if (waClient === client) waClient = null;
      console.log('[WA] disconnected (manual)', reason);
      return;
    }
    if (waDisconnectHandling) return;                           // hindari double-handling (mis. dari destroy)
    waDisconnectHandling = true;
    try {
      waStatus = 'disconnected';
      waLastDisconnect = reason;
      waInfo = null;
      waQrDataUrl = null;
      console.log('[WA] disconnected (tak sengaja)', reason, '-> auto restart scan QR');
      await restartFromQr(client);                              // deteksi + auto ulangi dari scan QR
    } finally {
      waDisconnectHandling = false;
    }
  });

  client.initialize().catch(async (e) => {
    waStatus = 'disconnected';
    waLastError = String((e && e.message) || e || 'init error');   // tampilkan di frontend + /api/status
    console.error('[WA] init error', e);
    if (waClient === client) waClient = null;
    if (waManualStop || !waAutoReconnect) return;
    if (waDisconnectHandling) return;
    waDisconnectHandling = true;
    try {
      try { await client.destroy(); } catch (err) {}
      clearStaleAuth();
      scheduleReconnect();
    } finally {
      waDisconnectHandling = false;
    }
  });
}

// ---------- Jobs ----------
const jobs = new Map();
let jobCounter = 0;

// ---------- Personalisasi kode (placeholder) ----------
// Kode = {JudulKolom} atau {{JudulKolom}}.
// Ketika user ingin menyebutkan nama pemilik nomor, user HARUS menuliskan kode
// yang berisikan judul kolom nama pada tabel, mis. kolom "Nama" -> {Nama}.
// Saat dikirim, kode tersebut diganti dengan nama pemilik nomor (isi kolom nama).

function normalizeKey(s) {
  return String(s === null || s === undefined ? '' : s)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Regex untuk mengekstrak semua kode {X} / {{X}}.
const PLACEHOLDER_RE = /\{\{?\s*([^{}]+?)\s*\}\}?/g;

function extractPlaceholders(text) {
  const keys = [];
  const str = String(text === null || text === undefined ? '' : text);
  let m;
  PLACEHOLDER_RE.lastIndex = 0;
  while ((m = PLACEHOLDER_RE.exec(str)) !== null) {
    keys.push(m[1].trim());
  }
  return keys;
}

// Bangun regex pengganti untuk satu judul kolom.
// Boleh pakai huruf besar/kecil, spasi ganda, bentuk {X} atau {{X}}.
function placeholderRegexForKey(key) {
  const words = String(key).trim().split(/\s+/).map(escapeRegExp).join('\\s+');
  return new RegExp('\\{\\{?\\s*' + words + '\\s*\\}\\}?', 'gi');
}

function replacePlaceholder(text, key, value) {
  if (!key) return text;
  const replacement = String(value === null || value === undefined ? '' : value);
  // Pakai fungsi pengganti supaya nilai yang mengandung "$" tidak diinterpretasi.
  return String(text).replace(placeholderRegexForKey(key), () => replacement);
}

// Kode yang dikenali sistem.
// - nama kolom nama pada tabel (nameColumn), mis. "Nama" -> {Nama}
// - nama kolom nomor pada tabel (numberColumn), mis. "Nomor" -> {Nomor}
// - {number} untuk nomor pemilik nomor
// Judul kolom yang TAMPIL di tabel penerima (frontend) = kode pemanggilan pada pesan.
// Semua fungsi pemanggilan pada field pengisian pesan menyesuaikan dengan judul kolom pada tabel penerima.
function recipientColumnLabels() {
  return RECIPIENT_FIELDS.map(f => f.label);
}

// Kode yang dikenali = judul kolom yang tampil di tabel penerima.
// Kolom opsional hanya dikenali bila kolomnya tampil (sumber punya isi).
function buildKnownKeys(nameColumn, numberColumn, list) {
  const known = new Map(); // normalized -> judul kolom asli
  const add = (k, label) => {
    const norm = normalizeKey(k);
    if (norm && !known.has(norm)) known.set(norm, (label || String(k).trim()));
  };

  // Kolom dasar yang selalu tampil di tabel penerima.
  add(fieldLabel('name'));                 // "Nama"
  add(fieldLabel('number'));               // "Nomor Telpon"
  add('nomor');                            // alias nomor
  add('number');                           // alias number
  add('link');                              // kode pemanggilan link broadcast
  if (nameColumn) add(nameColumn);         // judul kolom nama pada sumber (kompatibel)
  if (numberColumn) add(numberColumn);     // judul kolom nomor pada sumber (kompatibel)

  // Kolom opsional + kolom temporary: hanya dikenali jika kolomnya TAMPIL di tabel penerima (ada isi).
  const rows = Array.isArray(list) ? list : [];
  for (const key of OPTIONAL_RECIPIENT_FIELDS) {
    const shown = rows.some(r => String((r && r[key]) ?? '').trim() !== '');
    if (shown) add(fieldLabel(key));
  }
  // Kolom temporary / kolom checked yang tampil di tabel penerima.
  const extraKeys = new Set();
  for (const r of rows) { if (r && typeof r === 'object') for (const k of Object.keys(r)) extraKeys.add(k); }
  for (const key of extraKeys) {
    if (key === 'number' || key === 'name' || key === 'raw' || key.startsWith('_')) continue;
    if (OPTIONAL_RECIPIENT_FIELDS.includes(key)) continue;
    const shown = rows.some(r => String((r && r[key]) ?? '').trim() !== '');
    if (!shown) continue;
    const label = findColumnLabel(rows, key, key);
    add(key, label);            // callable by key
    add(label, label);          // callable by displayed title
  }
  return known;
}

function findColumnLabel(rows, key, fallback) {
  for (const r of rows) {
    if (r && r._columns) { const c = r._columns.find(x => x.key === key); if (c && (c.label || c.key)) return c.label || c.key; }
  }
  return fallback;
}

// ---------- Link broadcast + auto shorten ----------
// `{link}` pada pesan diganti link dari kotak Link. URL panjang dipangkas jadi short URL lokal;
// URL asli disimpan penuh + query/hash; short URL `GET /s/:id` redirect ke URL asli. Fungsi URL tidak hilang.
const shortLinks = new Map();      // id -> original full URL
let shortLinkCounter = 0;
const LINK_SHORTEN_THRESHOLD = 200;

function makeShortUrl(originalUrl, baseUrl) {
  const s = String(originalUrl || '').trim();
  if (!s) return '';
  if (s.length <= LINK_SHORTEN_THRESHOLD) return s;   // tidak perlu dipangkas
  // Validasi tanpa menghilangkan query/hash. Kalau scheme kurang, coba infer https untuk menjaga fungsi URL.
  let parsed = null; let originalToStore = s;
  try { parsed = new URL(s); }
  catch (e) { try { parsed = new URL('https://' + s); originalToStore = parsed.href; } catch (e2) { return s; } }
  const id = 'u' + (++shortLinkCounter).toString(36) + Math.random().toString(36).slice(2, 8);
  shortLinks.set(id, originalToStore);   // simpan URL penuh apa adanya termasuk query & hash
  const root = String(baseUrl || '').replace(/\/$/, '');
  return `${root}/s/${id}`;
}

function appBaseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

// Pemanggilan kolom pada pesan: hasilnya terkirim dengan format BOLD (WhatsApp *...*).
// Data kosong -> pesan kosong (tanpa penanda bold).
function applyBold(v) {
  const s = String(v === null || v === undefined ? '' : v).trim();
  return s ? `*${s}*` : '';
}

// Footer yang SELALU ditambahkan di akhir setiap pesan (hanya pada pesan terkirim, tidak ditampilkan di web).
// Setelah isi pesan diberi 1 spasi untuk footer.
const MESSAGE_FOOTER = '\n\n> Ini adalah pesan otomatis, anda tidak perlu membalas pesan ini.';

// Header pesan broadcast (opsional, dari text box di web; tidak ditampilkan formatnya di web, hanya pada pesan terkirim).
// Format hasil: KAPITAL + BOLD (WhatsApp *...*), disertai simbol '=' di baris bawah,
// jumlahnya mengikuti panjang isi judul, lalu 1 spasi sebelum isi pesan.
function formatMessageHeader(title) {
  const t = String(title === null || title === undefined ? '' : title).trim();
  if (!t) return '';
  const upper = t.toUpperCase();
  const eq = '='.repeat(upper.length);   // jumlah '=' mengikuti panjang judul
  return `*${upper}*\n${eq}`;
}
const MESSAGE_HEADER_BODY_GAP = '\n\n';   // 1 spasi setelah judul menuju isi pesan

// Terapkan kode personalisasi. Kode disesuaikan dengan judul kolom pada tabel penerima.
function applyPersonalization(text, item, nameColumn, numberColumn, columns, linkValue) {
  let out = String(text === null || text === undefined ? '' : text);
  // Jika data pada kolom kosong (atau hanya spasi), pemanggilan kolom tersebut -> pesan kosong ('').
  const name = item && item.name ? String(item.name).trim() : '';
  const number = item && item.number ? String(item.number).trim() : '';

  // Nama -> judul kolom nama di tabel ("Nama"); kompatibel judul sumber & {nama}.
  // Pemanggilan kolom -> hasilnya terkirim BOLD.
  if (nameColumn) out = replacePlaceholder(out, nameColumn, applyBold(name));
  out = replacePlaceholder(out, fieldLabel('name'), applyBold(name));   // "Nama"
  out = replacePlaceholder(out, 'nama', applyBold(name));

  // Nomor -> judul kolom nomor di tabel ("Nomor Telpon"); kompatibel {nomor}/{number}/judul sumber.
  if (numberColumn) out = replacePlaceholder(out, numberColumn, applyBold(number));
  out = replacePlaceholder(out, fieldLabel('number'), applyBold(number)); // "Nomor Telpon"
  out = replacePlaceholder(out, 'nomor', applyBold(number));
  out = replacePlaceholder(out, 'number', applyBold(number));

  // Link broadcast khusus: {link} diganti isi kotak link.
  // Kalau link terlalu panjang, caller sudah memendekkan URL menjadi short URL; fungsi URL tetap utuh.
  out = replacePlaceholder(out, 'link', linkValue || '');

  // Kolom opsional -> judul kolom di tabel ("Invoice"/"Tagihan"/"Tempo Pembayaran").
  // Data kosong pada kolom -> pemanggilan menghasilkan pesan kosong ('').
  for (const key of OPTIONAL_RECIPIENT_FIELDS) {
    const raw = item && item[key] ? String(item[key]).trim() : '';
    out = replacePlaceholder(out, fieldLabel(key), applyBold(raw));
  }

  // Kolom temporary / kolom checked lainnya yang tampil di tabel penerima.
  const cols = Array.isArray(columns) ? columns : (item && Array.isArray(item._columns) ? item._columns : []);
  const keys = new Set(Object.keys(item || {}));
  for (const key of keys) {
    if (key === 'name' || key === 'number' || key === 'raw' || key.startsWith('_')) continue;
    if (OPTIONAL_RECIPIENT_FIELDS.includes(key)) continue;
    const raw = item[key] == null ? '' : String(item[key]).trim();
    out = replacePlaceholder(out, key, applyBold(raw));
  }
  for (const c of cols) {
    if (!c) continue;
    const key = typeof c === 'string' ? c : c.key;
    const label = typeof c === 'string' ? c : (c.label || c.key);
    const raw = item && item[key] != null ? String(item[key]).trim() : '';
    if (label && label !== key) out = replacePlaceholder(out, label, applyBold(raw));
    if (key) out = replacePlaceholder(out, key, applyBold(raw));
  }

  // Setiap pesan selalu berakhiran footer ini (ditanam di skrip, bukan ditampilkan di halaman web).
  return out + MESSAGE_FOOTER;
}

// Cari kode yang tidak dikenali pada pesan.
function findUnknownPlaceholders(text, knownKeys) {
  return extractPlaceholders(text).filter(k => !knownKeys.has(normalizeKey(k)));
}

function normalizeNumber(raw, countryCode) {
  if (raw === null || raw === undefined || raw === '') return null;
  let s = String(raw).trim();
  // handle scientific notation / numeric cells exported by sheets
  if (/e/i.test(s) || (s.includes('.') && /^\d+(\.\d+)(e[+-]?\d+)?$/i.test(s))) {
    const num = Number(s);
    if (Number.isFinite(num)) s = String(Math.trunc(num));
  }
  let n = s;
  // remove everything except digits and leading +
  n = n.replace(/[^\d+]/g, '');
  if (n.startsWith('+')) n = n.slice(1);
  if (n.startsWith('0')) {
    n = (countryCode || '62') + n.slice(1);
  }
  // if no country code (short), prepend
  if (!n.startsWith(countryCode || '62') && (countryCode || '62') && n.length <= 10) {
    n = (countryCode || '62') + n;
  }
  if (!/^\d{8,15}$/.test(n)) return null;
  return n;
}

function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim() !== '');
  const rows = lines.map(line => {
    // simple csv split (handles quotes minimally)
    const out = [];
    let cur = '', inQ = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') { inQ = !inQ; continue; }
      if (c === ',' && !inQ) { out.push(cur); cur = ''; continue; }
      cur += c;
    }
    out.push(cur);
    return out.map(x => x.trim());
  });
  return rows;
}

// Parse CSV/TSV sederhana untuk Import File (quoted field minimal).
function parseDelimited(text, delimiter) {
  const lines = text.split(/\r?\n/).filter(l => l.trim() !== '');
  const rows = lines.map(line => {
    const out = []; let cur = '', inQ = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') { inQ = !inQ; continue; }
      if (c === delimiter && !inQ) { out.push(cur); cur = ''; continue; }
      cur += c;
    }
    out.push(cur);
    return out.map(x => x.trim());
  });
  return rows;
}

function normalizeTableRows(rows) {
  return (rows || [])
    .map(r => (Array.isArray(r) ? r : [r]).map(c => cellStr(c)))
    .filter(r => r.some(c => c !== ''));
}

function parseImportedTable(buffer, originalname, sheetName) {
  const name = String(originalname || '').toLowerCase();
  // Excel (.xlsx/.xls) via xlsx. 1 file bisa punya beberapa sheet.
  if (/\.xlsx?$/i.test(name)) {
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const sheetNames = wb.SheetNames || [];
    const chosen = sheetName || sheetNames[0];
    const ws = wb.Sheets[chosen];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false, blankrows: false });
    return normalizeTableRows(rows);
  }
  // CSV/TSV/TXT
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const delimiter = name.endsWith('.tsv') ? '\t' : (text.includes('\t') && !text.includes(',') ? '\t' : ',');
  return normalizeTableRows(parseDelimited(text, delimiter));
}

// list sheet pada file + rows. 1 file beberapa sheet -> `sheets`.
function parseImportedTables(buffer, originalname, sheetName, countryCode) {
  const name = String(originalname || '').toLowerCase();
  if (/\.xlsx?$/i.test(name)) {
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const sheetNames = wb.SheetNames || [];
    const chosen = sheetName || sheetNames[0];
    const sheetsData = sheetNames.map((t, index) => {
      const ws = wb.Sheets[t];
      const rows = normalizeTableRows(XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false, blankrows: false }));
      const processed = processTableRows(rows, countryCode || '62');
      return { title: t, index, sheetName: t, ...processed, title: t, sheetName: t, index };
    });
    const active = sheetsData.find(s => s.title === chosen) || sheetsData[0] || null;
    return {
      rows: active ? active.rawRows : [],
      sheets: sheetNames.map((t, index) => ({ title: t, index })),
      sheetsData,                                  // per sheet: kolom terdeteksi + isi tabel
      sheetName: chosen,
      needsSheetSelection: sheetNames.length > 1 && !sheetName
    };
  }
  const rows = parseImportedTable(buffer, originalname, sheetName);
  const processed = processTableRows(rows, countryCode || '62');
  return {
    rows,
    sheets: [],
    sheetsData: [{ title: 'Sheet1', index: 0, sheetName: 'Sheet1', ...processed, title: 'Sheet1', sheetName: 'Sheet1' }],
    sheetName: null,
    needsSheetSelection: false
  };
}

// ---------- Deteksi kolom otomatis (Daftar Penerima) ----------
// Sistem otomatisasi: judul kolom pada sumber dicocokkan dengan kolom tabel backend.
// Jika maksudnya sama, kolom otomatis tersambung & diisi isinya.
// Backend kolom dasar: Nama, Nomor Telpon (Nomor). Opsional: Invoice, Tagihan, Tempo Pembayaran.

// Normalisasi judul kolom untuk pencocokan (lowercase, hapus diakritik, samakan pemisah, rapikan spasi).
function normalizeHeader(s) {
  return String(s === null || s === undefined ? '' : s)
    .toLowerCase()
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[._,\/\\()\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Kolom backend + sinonim/alias judul kolom yang punya maksud sama.
const RECIPIENT_FIELDS = [
  {
    key: 'name',
    label: 'Nama',
    aliases: [
      'nama', 'name', 'nama pemilik', 'nama pemilik nomor', 'nama pemilik hp', 'nama pemilik telepon',
      'nama pemilik nomor telepon', 'nama kontak', 'nama contact', 'kontak', 'contact', 'nama penerima',
      'penerima', 'nama customer', 'customer name', 'nama pelanggan', 'pelanggan', 'nama lengkap',
      'full name', 'nama wa', 'nama whatsapp', 'pemilik', 'pemilik nomor', 'nama pemilik nomor hp'
    ]
  },
  {
    key: 'number',
    label: 'Nomor Telpon',
    aliases: [
      'nomor', 'nomor telpon', 'nomor telepon', 'nomor tlp', 'nomor telp', 'nomor hp', 'nomor handphone',
      'nomor ponsel', 'nomor seluler', 'nomor wa', 'nomor whatsapp', 'nomor mobile', 'nomor telepon',
      'no hp', 'no telpon', 'no telepon', 'no tlp', 'no telp', 'no wa', 'no whatsapp', 'no nomor',
      'no handphone', 'no ponsel', 'no nomor hp', 'no nomor telpon', 'no nomor telepon',
      'number', 'phone', 'phone number', 'telpon', 'telepon', 'tel', 'tlp', 'hp', 'handphone',
      'ponsel', 'seluler', 'wa', 'whatsapp', 'mobile', 'mobile number', 'nomor kontak', 'nomor pemilik',
      'nomor pemilik hp', 'nomor pemilik nomor', 'nomor pemilik telepon'
    ]
  },
  {
    key: 'invoice',
    label: 'Invoice',
    aliases: [
      'invoice', 'no invoice', 'nomor invoice', 'kode invoice', 'no kode invoice', 'nomor kode invoice',
      'invoice no', 'invoice number', 'invoice id', 'no faktur', 'nomor faktur', 'kode faktur',
      'no kode faktur', 'faktur', 'nomor tagihan invoice', 'kode tagihan invoice'
    ]
  },
  {
    key: 'tagihan',
    label: 'Tagihan',
    aliases: [
      'tagihan', 'total tagihan', 'jumlah tagihan', 'nominal tagihan', 'nilai tagihan', 'tagihan total',
      'tagihan rp', 'rp tagihan', 'tagihan invoice', 'billing', 'billing amount', 'bill', 'amount',
      'nominal', 'jumlah', 'total', 'harga', 'biaya', 'jumlah rp', 'total rp', 'rp'
    ]
  },
  {
    key: 'tempoPembayaran',
    label: 'Tempo Pembayaran',
    aliases: [
      'tempo pembayaran', 'tempo', 'jatuh tempo', 'jatuh tempo pembayaran', 'tanggal jatuh tempo',
      'tgl jatuh tempo', 'tanggal jatuh tempo pembayaran', 'due date', 'payment due', 'payment due date',
      'tenggat', 'tenggat waktu', 'deadline', 'tanggal tempo', 'tgl tempo', 'tempo pembayaran hari',
      'tempo hari', 'tanggal pembayaran', 'tgl pembayaran', 'due', 'tanggal pembayaran', 'tempo pembayaran (hari)'
    ]
  }
];

// kolom opsional (di luar Nama/Nomor) yang tampil hanya jika sumber punya isi.
const OPTIONAL_RECIPIENT_FIELDS = ['invoice', 'tagihan', 'tempoPembayaran'];

// Peta alias ter-normalisasi -> key backend.
const FIELD_ALIAS_MAP = (() => {
  const m = new Map();
  for (const f of RECIPIENT_FIELDS) {
    for (const a of f.aliases) {
      const norm = normalizeHeader(a);
      if (norm && !m.has(norm)) m.set(norm, f.key);
    }
  }
  return m;
})();

// Cocokkan judul kolom sumber dengan kolom backend. Kembalikan key backend atau null.
function matchBackendField(header) {
  const norm = normalizeHeader(header);
  if (!norm) return null;
  return FIELD_ALIAS_MAP.get(norm) || null;
}

function fieldLabel(key) {
  const f = RECIPIENT_FIELDS.find(x => x.key === key);
  return f ? f.label : key;
}

function findHeaderIndex(headerRow, fieldKey) {
  for (let i = 0; i < headerRow.length; i++) {
    if (matchBackendField(headerRow[i]) === fieldKey) return i;
  }
  return -1;
}

function cellStr(v) {
  return String(v === null || v === undefined ? '' : v).trim();
}

// fetch numbers from google sheet
// ---------- Deteksi struktur tabel (jangan baca data di luar tabel sebagai kolom) ----------
function tableCell(c) { return cellStr(c); }
function rowHasData(r) { return Array.isArray(r) && r.some(c => tableCell(c) !== ''); }
function isNumericCell(c) { const s = tableCell(c); return s !== '' && /^[\d.,\s]+$/.test(s); }

// cari baris header terbaik + rentang kolom/baris tabel kontigu.
function detectTableRegion(rows) {
  const grid = (rows || []).map(r => (Array.isArray(r) ? r.map(tableCell) : []));
  // pad ragged rows
  const maxW = grid.reduce((m, r) => Math.max(m, r.length), 0);
  const g = grid.map(r => Array.from({ length: maxW }, (_, i) => (r[i] !== undefined ? r[i] : '')));
  const n = g.length;
  if (n === 0 || maxW === 0) return { hasHeader: false, startRow: 0, endRow: -1, startCol: 0, endCol: -1, header: [], dataRows: [], columns: [], regionRows: [] };

  // kandidat header: baris non-kosong, banyak sel, diikuti data, bukan numeric, skor +match backend
  function headerScore(ri) {
    const r = g[ri]; if (!rowHasData(r)) return -1;
    const nonEmpty = r.filter(c => c !== '').length;
    if (nonEmpty === 0) return -1;
    // jangan pilih baris numerik sebagai header
    const numericCount = r.filter(c => isNumericCell(c)).length;
    if (numericCount === nonEmpty) return -1;
    let score = nonEmpty;
    for (const c of r) if (matchBackendField(c)) score += 3;
    // baris berikutnya punya data dalam kolom sama
    for (let k = ri + 1; k < n && k <= ri + 5; k++) { if (rowHasData(g[k])) { score += 1; break; } }
    // header khas: sel pendek, tidak ada normalisasi nomor
    if (r.every(c => c === '' || !normalizeNumber(c, '62'))) score += 1;
    return score;
  }

  let headerRowIdx = -1, bestScore = -1;
  for (let ri = 0; ri < n; ri++) { const sc = headerScore(ri); if (sc > bestScore) { bestScore = sc; headerRowIdx = ri; } }
  const hasHeader = headerRowIdx !== -1 && bestScore >= 2;
  const startRow = hasHeader ? headerRowIdx : 0;

  // rentang kolom: hanya kolom dalam tabel. abaikan data di luar tabel (kiri/kanan).
  const spanRows = hasHeader ? [g[startRow]] : [];
  for (let ri = startRow + (hasHeader ? 1 : 0); ri < n; ri++) { if (rowHasData(g[ri])) spanRows.push(g[ri]); else if (spanRows.length && hasHeader && ri > startRow) break; }
  const colMinMax = (() => {
    let min = maxW, max = -1;
    // kolom header harus dihitung
    if (hasHeader) { g[startRow].forEach((c, i) => { if (c !== '') { min = Math.min(min, i); max = Math.max(max, i); } }); }
    for (const r of spanRows) { r.forEach((c, i) => { if (c !== '') { min = Math.min(min, i); max = Math.max(max, i); } }); }
    // jika tidak ada data sama sekali, ambil dari baris pertama
    if (max < min) { min = 0; max = Math.max(0, maxW - 1); }
    return { min, max };
  })();
  const startCol = colMinMax.min, endCol = colMinMax.max;

  // baris data kontigu di bawah header; blank row memutus tabel. abaikan data di luar rentang kolom.
  const dataRows = []; let endRow = hasHeader ? startRow : -1;
  for (let ri = startRow + (hasHeader ? 1 : 0); ri < n; ri++) {
    const r = g[ri];
    const sliced = r.slice(startCol, endCol + 1);
    if (!rowHasData(sliced)) {
      // jangan baca data di luar tabel; hentikan pada blank row kalau sudah ada data
      if (dataRows.length) break;
      if (hasHeader) { endRow = Math.max(endRow, startRow); continue; }
      break;
    }
    dataRows.push(sliced);
    endRow = ri;
  }

  // no-header: data kontigu dari baris awal dalam rentang kolom
  if (!hasHeader) {
    dataRows.length = 0; endRow = -1;
    for (let ri = 0; ri < n; ri++) {
      const sliced = g[ri].slice(startCol, endCol + 1);
      if (!rowHasData(sliced)) { if (dataRows.length) break; continue; }
      dataRows.push(sliced); endRow = ri;
    }
  }

  const header = hasHeader ? g[startRow].slice(startCol, endCol + 1) : [];
  const columns = hasHeader
    ? Array.from({ length: endCol - startCol + 1 }, (_, i) => header[i] || `Kolom ${i + 1}`)
    : Array.from({ length: endCol - startCol + 1 }, (_, i) => `Kolom ${i + 1}`);

  return { hasHeader, startRow, endRow, startCol, endCol, header, dataRows, columns, regionRows: hasHeader ? [header, ...dataRows] : dataRows };
}

function processTableRows(rows, countryCode) {
  if (!rows || rows.length === 0) return { numbers: [], header: null, rows: [], rawRows: [], hasHeader: false, nameColumn: null, numberColumn: null, columns: [], visibleColumns: ['number'], optionalColumns: [], tableRegion: null };

  // DETEKSI STRUKTUR TABEL: jangan baca data di luar tabel sebagai kolom.
  const region = detectTableRegion(rows);
  const hasHeader = region.hasHeader;
  const columns = region.columns;                 // judul kolom dalam tabel
  const headerRowRaw = region.header;
  const dataRows = region.dataRows;               // hanya baris dalam tabel, kolom dalam rentang tabel
  const width = columns.length;

  // cocokkan judul kolom sumber dengan kolom backend (otomatis)
  const phoneIdx = findHeaderIndex(columns, 'number');
  const nameIdx = findHeaderIndex(columns, 'name');
  const invoiceIdx = findHeaderIndex(columns, 'invoice');
  const tagihanIdx = findHeaderIndex(columns, 'tagihan');
  const tempoIdx = findHeaderIndex(columns, 'tempoPembayaran');

  // Jika tabel tidak memiliki kolom No. HP (nomor), sistem TIDAK membuatkan daftar penerima
  // meskipun kolom lain terdeteksi. `pIdx=-1`.
  const pIdx = phoneIdx;   // -1 jika tidak ada kolom nomor
  const nIdx = hasHeader ? nameIdx : -1;

  // index kolom opsional hanya jika header cocok (kolom sumber dikenali)
  const optionalIdx = {
    invoice: hasHeader ? invoiceIdx : -1,
    tagihan: hasHeader ? tagihanIdx : -1,
    tempoPembayaran: hasHeader ? tempoIdx : -1
  };

  // Judul kolom pada tabel sumber (baris header), dipakai untuk kode personalisasi.
  const numberColumn = hasHeader && pIdx >= 0 ? (headerRowRaw[pIdx] || null) : null;
  const hasPhoneColumn = pIdx >= 0;
  const nameColumn = hasHeader && nIdx >= 0 ? (headerRowRaw[nIdx] || null) : null;

  const numbers = [];
  for (const r of dataRows) {
    if (pIdx < 0) break;   // tidak ada kolom No. HP -> jangan buat penerima dari kolom lain (mis. ID)
    const raw = r[pIdx];
    const num = normalizeNumber(raw, countryCode);
    if (!num) continue;
    const name = nIdx >= 0 ? cellStr(r[nIdx]) : '';
    // avoid duplicates
    if (numbers.find(x => x.number === num)) continue;
    const rec = { number: num, name, raw: cellStr(raw) };
    // isi kolom opsional yang terdeteksi
    for (const key of OPTIONAL_RECIPIENT_FIELDS) {
      const idx = optionalIdx[key];
      rec[key] = idx >= 0 ? cellStr(r[idx]) : '';
    }
    numbers.push(rec);
  }

  // Kolom opsional muncul HANYA jika sumber memiliki kolom yang cocok DAN ada isi.
  const optionalColumns = OPTIONAL_RECIPIENT_FIELDS.filter(key => {
    const idx = optionalIdx[key];
    if (idx < 0) return false;
    return dataRows.some(r => cellStr(r[idx]) !== '');
  });

  return {
    numbers,
    header: hasHeader ? headerRowRaw : null,
    totalRows: dataRows.length,
    rawRows: dataRows,          // baris data mentah (tanpa header), kolom dalam rentang tabel
    hasHeader,
    nameColumn,
    numberColumn,
    columns,                    // semua judul kolom DALAM tabel (tidak termasuk data di luar tabel)
    nameColumnLabel: fieldLabel('name'),
    numberColumnLabel: fieldLabel('number'),
    visibleColumns: ['name', 'number', ...optionalColumns],
    optionalColumns,
    tableRegion: {              // rentang tabel terdeteksi
      startRow: region.startRow, endRow: region.endRow, startCol: region.startCol, endCol: region.endCol, hasHeader
    }
  };
}

// list sheets/tabs pada 1 spreadsheet (Google Sheets API spreadsheets.get).
async function listGoogleSheets(sheetId, apiKey) {
  try {
    const keyQ = apiKey ? `?key=${encodeURIComponent(apiKey)}` : '';
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}${keyQ}`;
    const res = await fetch(url);
    if (!res.ok) return [];
    const data = await res.json();
    if (data && Array.isArray(data.sheets)) {
      return data.sheets.map(s => ({
        title: (s.properties && s.properties.title) || '',
        sheetId: s.properties && s.properties.sheetId,
        index: s.properties && s.properties.index,
        gid: s.properties && s.properties.sheetId
      })).filter(s => s.title);
    }
  } catch (e) {}
  return [];
}

function sheetsFromWorkbook(wb) {
  return (wb && Array.isArray(wb.SheetNames) ? wb.SheetNames : []).map((title, index) => ({ title, index, sheetId: index, gid: index })).filter(s => s.title);
}

// export seluruh spreadsheet publik sebagai XLSX lalu baca semua sheet (fallback kalau Sheets API tak bisa list sheet).
async function fetchGoogleSheetWorkbook(sheetId) {
  try {
    const url = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=xlsx`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) return null;
    return XLSX.read(buf, { type: 'buffer' });
  } catch (e) { return null; }
}

function rowsFromWorkbookSheet(wb, sheetName) {
  if (!wb) return [];
  const chosen = sheetName || wb.SheetNames[0];
  const ws = wb.Sheets[chosen];
  if (!ws) return [];
  return normalizeTableRows(XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false, blankrows: false }));
}

async function fetchSheetNumbers({ sheetId, range, apiKey, countryCode, sheetName }) {
  sheetId = extractSheetId(sheetId);
  let rows = [];

  // DETEKSI SHEET OTOMATIS (Sheet1..SheetN). Google Sheets API + fallback export XLSX (public, tanpa API key).
  let sheets = await listGoogleSheets(sheetId, apiKey);
  let workbook = null;
  if (sheets.length === 0 || !apiKey) workbook = await fetchGoogleSheetWorkbook(sheetId);
  if (sheets.length === 0 && workbook) sheets = sheetsFromWorkbook(workbook);
  // kalau API list ada tapi workbook juga ada, gabungkan (judul asli) & dedup
  if (workbook) {
    const wbSheets = sheetsFromWorkbook(workbook);
    const byTitle = new Map(sheets.map(s => [s.title, s]));
    for (const s of wbSheets) if (!byTitle.has(s.title)) { sheets.push(s); byTitle.set(s.title, s); }
    sheets.sort((a, b) => (a.index || 0) - (b.index || 0));
  }

  const selectedSheet = sheetName || null;
  const chosenTitle = selectedSheet || (sheets[0] && sheets[0].title) || null;

  // Prioritas data: workbook XLSX export (semua sheet, akurat, tanpa API key) > Sheets API values > CSV export.
  if (workbook && !range) {
    rows = rowsFromWorkbookSheet(workbook, chosenTitle);
  } else if (apiKey) {
    let effectiveRange = range;
    if (!effectiveRange) effectiveRange = `'${String(chosenTitle || 'Sheet1').replace(/'/g, "''")}'!A:Z`;
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(effectiveRange)}?key=${apiKey}`;
    const res = await fetch(url);
    const data = await res.json();
    if (data.error) throw new Error(data.error.message || 'Sheets API error');
    rows = data.values || [];
  } else {
    let url = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv`;
    const sheet = sheets.find(s => s.title === chosenTitle);
    if (sheet && sheet.gid !== undefined && sheet.gid !== null) url += `&gid=${sheet.gid}`;
    else if (chosenTitle) url += `&sheet=${encodeURIComponent(chosenTitle)}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error('Gagal mengambil sheet. Pastikan sheet bersifat publik (Anyone with link can view).');
    const text = await res.text();
    rows = parseCsv(text);
  }

  // per-sheet kolom + isi tabel untuk popup multi-sheet.
  let sheetsData = [];
  if (workbook && !range) {
    sheetsData = sheets.map(s => {
      const srows = rowsFromWorkbookSheet(workbook, s.title);
      const p = processTableRows(srows, countryCode);
      return { ...s, ...p, title: s.title, sheetName: s.title, index: s.index };
    });
  }

  const result = processTableRows(rows, countryCode);
  if (sheetsData.length === 0) {
    sheetsData = sheets.map(s => ({ ...s, title: s.title, sheetName: s.title })).concat();
    // current sheet full data
    const currentIdx = sheets.findIndex(s => s.title === chosenTitle);
    const cur = { title: chosenTitle, sheetName: chosenTitle, index: currentIdx >= 0 ? currentIdx : 0, ...result };
    if (currentIdx >= 0) sheetsData[currentIdx] = { ...sheetsData[currentIdx], ...result };
    else sheetsData = [cur, ...sheetsData];
  }

  return {
    ...result,
    sheets,                                         // sheet/tab terdeteksi dalam 1 spreadsheet (Sheet1..SheetN)
    sheetsData,                                     // per sheet kolom terdeteksi + isi tabel untuk popup
    sheetName: chosenTitle,
    selectedSheet: chosenTitle,
    needsSheetSelection: sheets.length > 1 && !selectedSheet   // jika >1 sheet, user pilih tabel
  };
}

function extractSheetId(input) {
  if (!input) return '';
  const m = String(input).match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (m) return m[1];
  const m2 = String(input).match(/^[a-zA-Z0-9-_]{20,}$/);
  if (m2) return input.trim();
  // maybe id with query
  return String(input).trim();
}

// ---------- Image / failure helpers ----------
const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB

function parseImageDataUrl(dataUrl, filename) {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
  if (!m) return null;
  const mimetype = m[1].toLowerCase();
  if (!/^image\/(jpeg|jpg|png|webp|gif)$/.test(mimetype)) return null;
  const data = m[2].replace(/\s/g, '');
  const size = Buffer.byteLength(data, 'base64');
  if (size === 0) return null;
  if (size > MAX_IMAGE_BYTES) {
    const err = new Error('Ukuran gambar terlalu besar (maksimal 8 MB).');
    err.statusCode = 400;
    throw err;
  }
  return {
    mimetype: mimetype === 'image/jpg' ? 'image/jpeg' : mimetype,
    data,
    filename: filename ? String(filename) : 'gambar'
  };
}

function classifySendError(e) {
  const msg = String((e && e.message) || e || 'Unknown error');
  if (/not registered|isn't on whatsapp|is not on whatsapp|no whatsapp account|invalid wid|not a valid whatsapp/i.test(msg)) {
    return 'Nomor tidak terdaftar di WhatsApp';
  }
  if (/timeout|timed out|etimedout/i.test(msg)) {
    return 'Timeout saat mengirim';
  }
  if (/window\.WWebJS\.(getChat|sendMessage) is not a function/i.test(msg)
    || /window\.WWebJS is undefined/i.test(msg)
    || /Cannot read properties of undefined \(reading '(getChat|sendMessage)'\)/i.test(msg)
    || /Cannot read properties of undefined \(reading "(getChat|sendMessage)"\)/i.test(msg)
    || /reading 'getChat'/i.test(msg)
    || /reading "getChat"/i.test(msg)
    || /WWebJS\.getChat.*(not a function|undefined)/i.test(msg)
    || /WWebJS\.sendMessage.*(not a function|undefined)/i.test(msg)
    || /LoadUtils/i.test(msg)) {
    return 'Komponen pengiriman WhatsApp belum siap';
  }
  if (/detached|not ready|session|target closed|protocol error|socket/i.test(msg)) {
    return 'Sesi WhatsApp bermasalah';
  }
  if (/media|image|upload|attachment/i.test(msg)) {
    return 'Gagal mengirim gambar/pesan: ' + msg;
  }
  return 'Gagal: ' + msg;
}

// ---------- PDF report ----------
function formatDateTime(ts) {
  try {
    return new Date(ts || Date.now()).toLocaleString('id-ID', {
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
  } catch (e) {
    return new Date(ts || Date.now()).toISOString();
  }
}

function pdfEscape(text) {
  return String(text === null || text === undefined ? '' : text)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapText(text, maxChars) {
  const clean = String(text === null || text === undefined ? '' : text)
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return [''];
  const words = clean.split(' ');
  const lines = [];
  let cur = '';
  for (const word of words) {
    const candidate = cur ? cur + ' ' + word : word;
    if (candidate.length <= maxChars) {
      cur = candidate;
    } else {
      if (cur) lines.push(cur);
      if (word.length > maxChars) {
        let rest = word;
        while (rest.length > maxChars) {
          lines.push(rest.slice(0, maxChars));
          rest = rest.slice(maxChars);
        }
        cur = rest;
      } else {
        cur = word;
      }
    }
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

function buildReportPdf(job) {
  const W = 595, H = 842, M = 40, CW = W - M * 2;
  const cols = [
    { label: 'ID', w: 36 },
    { label: 'Nama', w: 120 },
    { label: 'Nomor Telpon', w: 105 },
    { label: 'Status Pengiriman', w: 85 },
    { label: 'Keterangan', w: 169 }
  ];
  const fontSize = 9, lineHeight = 12;
  const maxChars = cols.map(c => Math.max(4, Math.floor(c.w / (fontSize * 0.5))));
  const results = Array.isArray(job.results) ? job.results : [];
  const pages = [];
  let cur = '';
  let y = 0;
  let pageNo = 0;

  function text(font, size, x, yy, value) {
    cur += `BT /${font} ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${yy.toFixed(2)} Tm (${pdfEscape(value)}) Tj ET\n`;
  }
  function line(x1, y1, x2, y2) {
    cur += `0.82 0.82 0.82 RG 0.6 w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S 0 0 0 RG\n`;
  }
  function fillRect(x, yy, w, h) {
    cur += `0.93 0.95 0.94 rg ${x.toFixed(2)} ${yy.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f 0 0 0 rg\n`;
  }
  function finishPage() {
    if (!cur) return;
    text('F1', 8, M, 24, `Halaman ${pageNo}`);
    pages.push(cur);
    cur = '';
  }

  function drawTableHeader() {
    const headerH = 20;
    fillRect(M, y - headerH, CW, headerH);
    let x = M;
    cols.forEach((c, idx) => {
      text('F2', fontSize, x + 4, y - headerH + 7, c.label);
      x += c.w;
    });
    y -= headerH;
    line(M, y, M + CW, y);
  }

  function startPage() {
    finishPage();
    pageNo++;
    y = H - M;
    text('F2', 16, M, y, 'Laporan Pengiriman WhatsApp');
    y -= 22;
    text('F1', 9, M, y, 'Dibuat: ' + formatDateTime(Date.now()));
    y -= 14;
    const summary = `Job: ${job.id} | Status: ${job.status} | Total: ${job.total} | Terkirim: ${job.sent} | Gagal: ${job.failed}`;
    wrapText(summary, Math.floor(CW / (fontSize * 0.5))).forEach(ln => {
      text('F1', fontSize, M, y, ln);
      y -= lineHeight;
    });
    const reasons = Object.entries(job.failureReasons || {});
    if (reasons.length) {
      const reasonText = 'Rincian kegagalan: ' + reasons.map(([k, v]) => `${k} (${v})`).join('; ');
      wrapText(reasonText, Math.floor(CW / (fontSize * 0.5))).forEach(ln => {
        text('F1', fontSize, M, y, ln);
        y -= lineHeight;
      });
    }
    y -= 6;
    drawTableHeader();
  }

  startPage();

  if (results.length === 0) {
    text('F1', fontSize, M + 4, y - 14, 'Tidak ada data pengiriman.');
    y -= 24;
    line(M, y, M + CW, y);
  }

  for (const r of results) {
    const idLines = wrapText(r.id, maxChars[0]);
    const nameLines = wrapText(r.name || '-', maxChars[1]);
    const numberLines = wrapText(r.number || '-', maxChars[2]);
    const statusLines = wrapText(r.status === 'sent' ? 'Terkirim' : 'Gagal', maxChars[3]);
    const ketLines = wrapText(r.reason || '', maxChars[4]);
    const rowLines = Math.max(idLines.length, nameLines.length, numberLines.length, statusLines.length, ketLines.length, 1);
    const rowH = Math.max(18, rowLines * lineHeight + 6);

    if (y - rowH < M + 20) startPage();

    let x = M;
    const baseY = y - 13;
    idLines.forEach((ln, k) => text('F1', fontSize, x + 4, baseY - k * lineHeight, ln));
    x += cols[0].w;
    nameLines.forEach((ln, k) => text('F1', fontSize, x + 4, baseY - k * lineHeight, ln));
    x += cols[1].w;
    numberLines.forEach((ln, k) => text('F1', fontSize, x + 4, baseY - k * lineHeight, ln));
    x += cols[2].w;
    statusLines.forEach((ln, k) => text('F1', fontSize, x + 4, baseY - k * lineHeight, ln));
    x += cols[3].w;
    ketLines.forEach((ln, k) => text('F1', fontSize, x + 4, baseY - k * lineHeight, ln));

    y -= rowH;
    line(M, y, M + CW, y);
  }

  finishPage();

  return assemblePdf(pages);
}

function assemblePdf(pageStreams) {
  const objs = {};
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  const pageNums = [];
  const contentNums = [];
  let next = 5;
  for (let i = 0; i < pageStreams.length; i++) {
    pageNums.push(next);
    contentNums.push(next + 1);
    next += 2;
  }
  objs[2] = `<< /Type /Pages /Kids [${pageNums.map(n => n + ' 0 R').join(' ')}] /Count ${pageStreams.length} >>`;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  pageStreams.forEach((stream, i) => {
    const pageNum = pageNums[i];
    const contentNum = contentNums[i];
    objs[pageNum] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentNum} 0 R >>`;
    objs[contentNum] = `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`;
  });

  const maxObj = next - 1;
  let out = '%PDF-1.4\n';
  const offsets = [];
  for (let i = 1; i <= maxObj; i++) {
    offsets[i] = Buffer.byteLength(out, 'latin1');
    out += `${i} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${maxObj + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= maxObj; i++) {
    out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  out += `trailer\n<< /Size ${maxObj + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

// ---------- API ----------
// GET foto profil akun WhatsApp terhubung. `GET_fotoprofil` (alias /api/profile-photo).
async function getProfilePhotoUrl() {
  if (!waClient || !waInfo) return null;
  try {
    const wid = waInfo.wid || {};
    const chatId = wid._serialized || (wid.user && wid.server ? `${wid.user}@${wid.server}` : (wid.user ? `${wid.user}@c.us` : null));
    if (!chatId) return null;
    if (typeof waClient.getProfilePicUrl === 'function') {
      const url = await waClient.getProfilePicUrl(chatId);
      return url || null;
    }
  } catch (e) {}
  return null;
}

app.get('/api/status', async (req, res) => {
  let photo = null;
  if (isWaUsable()) { try { photo = await getProfilePhotoUrl(); } catch (e) {} }
  res.json({
    status: waStatus,
    canSend: isWaUsable(),
    qr: waQrDataUrl,
    info: waInfo ? {
      user: waInfo.wid && waInfo.wid.user,
      name: waInfo.pushname || waInfo.name || null,
      photo, profilePhoto: photo, profilePicUrl: photo
    } : null,
    photo, profilePhoto: photo,
    lastDisconnect: waLastDisconnect,
    lastError: waLastError,          // diagnosa kenapa QR tidak muncul
    reconnectAttempts: waReconnectAttempts
  });
});

// GET_fotoprofil
app.get('/api/fotoprofil', async (req, res) => {
  try {
    const url = await getProfilePhotoUrl();
    res.json({ ok: true, url, photo: url, profilePhoto: url });
  } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});
app.get('/api/profile-photo', async (req, res) => {
  try { const url = await getProfilePhotoUrl(); res.json({ ok: true, url, photo: url, profilePhoto: url }); }
  catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});

app.post('/api/connect', (req, res) => {
  if (waStatus === 'ready' || waStatus === 'qr' || waStatus === 'initializing' || waStatus === 'authenticated') {
    return res.json({ ok: true, status: waStatus });
  }
  waManualStop = false;        // izinkan auto-reconnect lagi
  clearReconnectTimer();
  waReconnectAttempts = 0;     // tombol Hubungkan: coba QR dari awal
  waLastError = null;
  initWhatsApp();
  res.json({ ok: true, status: waStatus });
});

app.post('/api/disconnect', async (req, res) => {
  try {
    // putus MANUAL dari aplikasi: jangan auto-restart scan QR
    waManualStop = true;
    clearReconnectTimer();
    const client = waClient;
    waClient = null;
    waStatus = 'disconnected';
    waQrDataUrl = null;
    waInfo = null;
    if (client) {
      try { await client.destroy(); } catch (e) {}
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/logout', async (req, res) => {
  try {
    // logout MANUAL: jangan auto-restart scan QR
    waManualStop = true;
    clearReconnectTimer();
    const client = waClient;
    waClient = null;
    waStatus = 'disconnected';
    waQrDataUrl = null;
    if (client) {
      try { await client.logout(); } catch (e) {}
      try { await client.destroy(); } catch (e) {}
    }
    // remove auth folder
    const authPath = WA_AUTH_PATH;
    try { fs.rmSync(authPath, { recursive: true, force: true }); } catch (e) {}
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

const importUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

// Import File: CSV/TSV/TXT/XLSX/XLS -> tabel sumber + popup kolom + sistem deteksi sama seperti Google Sheet.
app.post('/api/import/file', importUpload.single('file'), async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) return res.status(400).json({ ok: false, error: 'File belum dipilih.' });
    const sheetName = (req.body && (req.body.sheetName || req.body.sheet)) || null;
    const countryCode = (req.body && req.body.countryCode) || '62';
    const parsed = parseImportedTables(req.file.buffer, req.file.originalname, sheetName, countryCode);
    if (!parsed.rows || parsed.rows.length === 0) return res.status(400).json({ ok: false, error: 'Tabel kosong / tidak terbaca.', sheets: parsed.sheets, sheetsData: parsed.sheetsData });
    const result = processTableRows(parsed.rows, countryCode);
    res.json({
      ok: true,
      sourceType: 'import-file',
      fileName: req.file.originalname,
      ...result,
      sheets: parsed.sheets,                 // sheet terdeteksi dalam 1 file
      sheetsData: parsed.sheetsData,         // per sheet kolom terdeteksi + isi tabel
      sheetName: parsed.sheetName || result.sheetName || null,
      selectedSheet: parsed.sheetName || null,
      needsSheetSelection: parsed.needsSheetSelection   // 1 file beberapa sheet -> user pilih
    });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Metode GET untuk mengambil data tabel (query params).
app.get('/api/sheet/fetch', async (req, res) => {
  try {
    const { sheetId, range, apiKey, countryCode, sheetName } = req.query || {};
    const result = await fetchSheetNumbers({ sheetId, range, apiKey, countryCode, sheetName });
    res.json({ ok: true, method: 'GET', ...result });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// kompatibilitas POST (tetap didukung).
app.post('/api/sheet/fetch', async (req, res) => {
  try {
    const { sheetId, range, apiKey, countryCode, sheetName } = req.body || {};
    const result = await fetchSheetNumbers({ sheetId, range, apiKey, countryCode, sheetName });
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/send', async (req, res) => {
  if (!isWaUsable()) {
    return res.status(400).json({ ok: false, error: 'WhatsApp belum terhubung. Hubungkan dan scan QR terlebih dahulu.' });
  }
  // Beri kesempatan untuk mencapai 'ready'; kalau event ready tidak muncul,
  // pastikan komponen pengiriman di halaman WhatsApp Web sudah di-inject.
  // Kalau tetap di 'authenticated', tidak kita blokir hanya karena nama statusnya.
  const waReadyInternal = await ensureWaWebJsReady(30000);
  if (!isWaUsable()) {
    return res.status(400).json({ ok: false, error: 'WhatsApp terputus sebelum pengiriman dimulai.' });
  }
  if (!waReadyInternal) {
    console.warn('[WA] internal readiness check belum penuh, tetap mencoba kirim pada status', waStatus);
  }

  const { numbers, message, messageHeader, messageLink, delayMin = 5, delayMax = 15, countryCode, image, imageName, nameColumn, numberColumn, recipientColumns } = req.body || {};
  if (!Array.isArray(numbers) || numbers.length === 0) {
    return res.status(400).json({ ok: false, error: 'Daftar nomor kosong.' });
  }

  const textMessage = message === null || message === undefined ? '' : String(message);
  const rawLink = messageLink === null || messageLink === undefined ? '' : String(messageLink).trim();

  // Judul kolom nama & nomor pada tabel (dari Google Sheet atau dikirim langsung).
  const nameColumnTitle = (nameColumn === null || nameColumn === undefined) ? null : (String(nameColumn).trim() || null);
  const numberColumnTitle = (numberColumn === null || numberColumn === undefined) ? null : (String(numberColumn).trim() || null);

  // normalize numbers list (accept array of strings or objects).
  // Pertahankan isi semua kolom penerima (Nama, Nomor, Invoice, Tagihan, Tempo Pembayaran, ...)
  // supaya kode pemanggilan pada pesan bisa mengambilnya sesuai judul kolom pada tabel penerima.
  const hasLinkCode = extractPlaceholders(textMessage).some(k => normalizeKey(k) === 'link');
  const linkToInsert = hasLinkCode && rawLink ? makeShortUrl(rawLink, appBaseUrl(req)) : rawLink;

  const recColumns = Array.isArray(recipientColumns) ? recipientColumns : [];
  const list = numbers.map(n => {
    if (typeof n === 'string') return { number: normalizeNumber(n, countryCode) || n, name: '', invoice: '', tagihan: '', tempoPembayaran: '' };
    const base = (n && typeof n === 'object') ? { ...n } : {};
    return {
      ...base,
      number: normalizeNumber(n.number || n, countryCode) || (n.number || n),
      name: n.name || '',
      invoice: n.invoice || '',
      tagihan: n.tagihan || '',
      tempoPembayaran: n.tempoPembayaran || '',
      _columns: recColumns
    };
  }).filter(x => x.number);
  if (list.length === 0) {
    return res.status(400).json({ ok: false, error: 'Tidak ada nomor valid untuk dikirim.' });
  }

  // Ketentuan personalisasi pada field pengisian pesan:
  // Semua kode pemanggilan menyesuaikan dengan JUDUL KOLOM pada tabel penerima (frontend).
  // Kolom dasar: {Nama}, {Nomor Telpon} (kompatibel {nomor}/{number} & judul kolom sumber).
  // Kolom opsional yang tampil: {Invoice}, {Tagihan}, {Tempo Pembayaran}.
  // Kode yang tidak dikenali ditolak agar tidak ada pesan terkirim dengan kode mentah.
  const knownKeys = buildKnownKeys(nameColumnTitle, numberColumnTitle, list);
  for (const c of recColumns) { if (c && (c.label || c.key)) knownKeys.set(normalizeKey(c.label || c.key), c.label || c.key); if (c && c.key) knownKeys.set(normalizeKey(c.key), c.label || c.key); }
  const unknownCodes = findUnknownPlaceholders(textMessage, knownKeys);
  if (unknownCodes.length) {
    const nameHint = 'Tulis kode yang sesuai JUDUL KOLOM pada tabel penerima. Jika kolom web hanya "Nama", cukup panggil {Nama}. Kolom lain yang tampil (mis. {Nomor Telpon}, {Invoice}, {Tagihan}, {Tempo Pembayaran}) bisa dipanggil dengan judul kolomnya.';
    const knownList = Array.from(knownKeys.values()).map(k => `{${k}}`).join(', ');
    return res.status(400).json({
      ok: false,
      error: `Kode tidak dikenal: ${unknownCodes.map(u => `{${u}}`).join(', ')}. ${nameHint}${knownList ? ` Kode yang tersedia: ${knownList}.` : ''}`
    });
  }

  let imageData = null;
  try {
    imageData = parseImageDataUrl(image, imageName);
  } catch (e) {
    return res.status(e.statusCode || 400).json({ ok: false, error: e.message });
  }
  if (image && !imageData) {
    return res.status(400).json({ ok: false, error: 'Lampiran harus berupa gambar (JPG/PNG/WEBP/GIF).' });
  }
  if (!textMessage.trim() && !imageData) {
    return res.status(400).json({ ok: false, error: 'Pesan atau gambar tidak boleh kosong.' });
  }

  // normalize delay range so max is never lower than min (0 is a valid value)
  const rawMin = Number(delayMin);
  const rawMax = Number(delayMax);
  const dMin = Math.max(0, Math.min(Number.isFinite(rawMin) ? rawMin : 5, 3600));
  const dMax = Math.max(dMin, Math.min(Number.isFinite(rawMax) ? rawMax : 15, 3600));

  const jobId = 'job_' + (++jobCounter);
  const job = {
    id: jobId,
    userId: req.user || null,     // pemisahan job per akun login
    status: 'running', // running | done | stopped | error
    total: list.length,
    sent: 0,
    failed: 0,
    failureReasons: {},
    current: null,
    process: 'Memulai pengiriman...',   // proses yang sedang dikerjakan sistem (1 baris log)
    startedAt: Date.now(),
    endedAt: null,
    results: [],
    hasImage: !!imageData,
    stopRequested: false
  };
  jobs.set(jobId, job);

  const media = imageData ? new MessageMedia(imageData.mimetype, imageData.data, imageData.filename) : null;
  const client = waClient;

  // run async
  (async () => {
    try {
      for (let i = 0; i < list.length; i++) {
        if (job.stopRequested) { job.status = 'stopped'; job.process = 'Dihentikan.'; break; }
        const item = list[i];
        job.current = item.number;
        job.process = `Menyusun pesan (${i + 1}/${list.length}) untuk ${item.number}`;
        const headerBlock = formatMessageHeader(messageHeader);
        const bodyWithFooter = applyPersonalization(textMessage, item, nameColumnTitle, numberColumnTitle, recColumns, linkToInsert);
        const personalized = headerBlock ? (headerBlock + MESSAGE_HEADER_BODY_GAP + bodyWithFooter) : bodyWithFooter;
        try {
          // check registration first so "nomor tidak terdaftar" has a clear reason
          job.process = `Memeriksa nomor (${i + 1}/${list.length}) ${item.number}`;
          const numberId = await client.getNumberId(item.number);
          if (!numberId) {
            const err = new Error('Nomor tidak terdaftar di WhatsApp');
            err.reason = 'Nomor tidak terdaftar di WhatsApp';
            throw err;
          }
          const target = numberId._serialized || ((numberId.user || item.number) + '@' + (numberId.server || 'c.us'));

          job.process = `Mengirim pesan (${i + 1}/${list.length}) ke ${item.number}`;
          await sendOneMessageWithRetry(client, target, media, personalized);

          job.sent++;
          job.process = `Terkirim (${i + 1}/${list.length}) ${item.number}`;
          job.results.push({
            id: i + 1,
            name: item.name || '',
            number: item.number,
            status: 'sent',
            reason: media ? 'Berhasil terkirim (dengan gambar)' : 'Berhasil terkirim',
            time: Date.now()
          });
        } catch (e) {
          const reason = (e && e.reason) || classifySendError(e);
          job.failed++;
          job.failureReasons[reason] = (job.failureReasons[reason] || 0) + 1;
          job.process = `Gagal (${i + 1}/${list.length}) ${item.number}: ${reason}`;
          job.results.push({
            id: i + 1,
            name: item.name || '',
            number: item.number,
            status: 'failed',
            reason,
            error: String((e && e.message) || e || ''),
            time: Date.now()
          });
        }

        // delay between messages
        if (i < list.length - 1) {
          const d = (Math.random() * (dMax - dMin) + dMin) * 1000;
          if (d > 0) { job.process = `Menunggu ${(d / 1000).toFixed(1)} detik sebelum pesan berikutnya`; await new Promise(r => setTimeout(r, d)); }
        }
      }
    } catch (e) {
      job.status = 'error';
      job.error = String((e && e.message) || e);
      job.process = 'Error: ' + job.error;
    } finally {
      if (job.status === 'running') job.status = 'done';
      if (job.status === 'done') job.process = `Selesai. Terkirim ${job.sent}/${job.total}, gagal ${job.failed}.`;
      else if (job.status === 'stopped') job.process = `Dihentikan. Terkirim ${job.sent}/${job.total}, gagal ${job.failed}.`;
      job.endedAt = Date.now();
      job.current = null;
    }
  })();

  res.json({ ok: true, jobId, total: list.length });
});

function getOwnedJob(req, id) {
  const job = jobs.get(id);
  if (!job) return null;
  if (job.userId && req.user && job.userId !== req.user) return null;
  return job;
}

app.post('/api/jobs/:id/stop', (req, res) => {
  const job = getOwnedJob(req, req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: 'job not found' });
  job.stopRequested = true;
  res.json({ ok: true });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = getOwnedJob(req, req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: 'job not found' });
  res.json({ ok: true, job: {
    id: job.id, status: job.status, total: job.total, sent: job.sent,
    failed: job.failed, failureReasons: job.failureReasons || {},
    current: job.current, process: job.process || '',
    startedAt: job.startedAt,
    endedAt: job.endedAt, hasImage: !!job.hasImage,
    logs: (job.results || []).slice(-50)
  }});
});

app.get('/api/jobs/:id/report', (req, res) => {
  const job = getOwnedJob(req, req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: 'job not found' });
  res.json({ ok: true, job: {
    id: job.id, status: job.status, total: job.total, sent: job.sent,
    failed: job.failed, failureReasons: job.failureReasons || {},
    startedAt: job.startedAt, endedAt: job.endedAt, hasImage: !!job.hasImage,
    results: job.results || []
  }});
});

app.get('/api/jobs/:id/report.pdf', (req, res) => {
  const job = getOwnedJob(req, req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: 'job not found' });
  try {
    const pdf = buildReportPdf(job);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="laporan-wa-${job.id}.pdf"`);
    res.setHeader('Content-Length', pdf.length);
    res.end(pdf);
  } catch (e) {
    res.status(500).json({ ok: false, error: 'Gagal membuat PDF: ' + e.message });
  }
});

app.get('/api/jobs', (req, res) => {
  res.json({ ok: true, jobs: Array.from(jobs.values())
    .filter(j => !j.userId || j.userId === req.user)
    .map(j => ({ id: j.id, status: j.status, total: j.total, sent: j.sent, failed: j.failed, startedAt: j.startedAt, endedAt: j.endedAt })) });
});

// short URL redirect (link panjang dipangkas; fungsi URL asli dipertahankan termasuk query/hash)
app.get('/s/:id', (req, res) => {
  const original = shortLinks.get(req.params.id);
  if (!original) return res.status(404).send('Short URL tidak ditemukan.');
  res.redirect(302, original);   // Location URL asli penuh (query + hash)
});

// health
app.get('/api/health', (req, res) => res.json({ ok: true }));

// Read Me: serve README.md (dibuka dari tombol Read Me di pojok kanan atas frontend).
app.get('/api/readme', (req, res) => {
  try {
    const readmePath = path.join(__dirname, 'README.md');
    const content = fs.readFileSync(readmePath, 'utf8');
    res.type('text/markdown; charset=utf-8').send(content);
  } catch (e) {
    res.status(500).type('text/plain').send('Gagal membaca README.md: ' + e.message);
  }
});

// Read Me PDF: README.md -> PDF -> open inline `application/pdf`.
app.get('/api/readme.pdf', async (req, res) => {
  let browser = null; let owned = false;
  try {
    if (!Puppeteer) throw new Error('puppeteer tidak tersedia');
    const readmePath = path.join(__dirname, 'README.md');
    const content = fs.readFileSync(readmePath, 'utf8');
    const escaped = String(content).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    // setiap teks yang dibuka `**` dan diakhiri `**` ditampilkan Bold.
    const rendered = escaped.replace(/\*\*([\s\S]+?)\*\*/g, '<strong>$1</strong>');
    const html = `<!DOCTYPE html><html lang="id"><head><meta charset="utf-8"><title>README</title>
      <style>
        @page { margin: 18mm; }
        body { font-family: 'Segoe UI', Arial, sans-serif; color:#111; }
        pre { white-space:pre-wrap; word-break:break-word; font-family:Consolas, monospace; font-size:10pt; line-height:1.35; }
        pre strong { font-weight:700; }
      </style></head><body><pre>${rendered}</pre></body></html>`;

    if (waClient && waClient.pupBrowser) { browser = waClient.pupBrowser; owned = false; }
    else {
      browser = await Puppeteer.launch({
        executablePath: CHROME_PATH,
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
      });
      owned = true;
    }
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    const pdf = await page.pdf({ format: 'A4', printBackground: true, margin: { top: '18mm', right: '18mm', bottom: '18mm', left: '18mm' } });
    try { await page.close(); } catch (e) {}
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="README.pdf"');   // otomatis buka sebagai PDF
    res.setHeader('Content-Length', pdf.length);
    res.end(pdf);
  } catch (e) {
    res.status(500).type('text/plain').send('Gagal membuat README PDF: ' + e.message);
  } finally {
    if (owned && browser) { try { await browser.close(); } catch (e) {} }
  }
});

// Debug read-only last message untuk memverifikasi apakah media benar-benar tersimpan di chat.
app.get('/api/debug/last-message', async (req, res) => {
  try {
    if (!waClient) return res.status(400).json({ ok: false, error: 'waClient tidak tersedia' });
    const number = String(req.query.number || '').replace(/[^\d]/g, '');
    if (!number) return res.status(400).json({ ok: false, error: 'number query wajib diisi' });

    const chatId = number + '@c.us';
    const picked = await waClient.pupPage.evaluate((id) => {
      const store = window.Store || {};
      const number = id.replace(/[^\d]/g, '');
      const wid = store.WidFactory.createWid(id);
      const chats = typeof store.Chat.getModelsArray === 'function' ? store.Chat.getModelsArray() : [];
      const chat = store.Chat.get(wid)
        || chats.find((c) => c && c.id && c.id.user === number)
        || null;
      const models = chat && chat.msgs && chat.msgs.models ? chat.msgs.models : [];
      return models.slice(-3).map((m) => ({
        id: m.id,
        type: m.type,
        body: m.body,
        caption: m.caption,
        mimetype: m.mimetype,
        mediaObject: !!m.mediaObject,
        filehash: m.filehash,
        mediaKey: m.mediaKey,
        directPath: m.directPath,
        fromMe: m.fromMe,
        t: m.t,
        ack: m.ack
      }));
    }, chatId);
    res.json({ ok: true, picked });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Debug read-only internals untuk mendiagnosis kompatibilitas WhatsApp Web.
app.get('/api/debug/wa-internals', async (req, res) => {
  try {
    if (!waClient || !waClient.pupPage) return res.status(400).json({ ok: false, error: 'waClient/pupPage tidak tersedia' });
    const data = await waClient.pupPage.evaluate(() => {
      const Store = window.Store || {};
      const Msg = Store.Msg || {};
      const SendMessage = Store.SendMessage || {};
      const User = Store.User || {};
      const summarize = (obj) => {
        if (!obj) return obj;
        const out = {};
        let names = [];
        try { names = Object.getOwnPropertyNames(obj); } catch (e) { return '[tidak bisa baca properti]'; }
        for (const key of names) {
          try {
            const v = obj[key];
            out[key] = typeof v === 'function' ? '[function]' : (v === undefined ? '[undefined]' : (v === null ? null : typeof v));
          } catch (e) { out[key] = '[error]'; }
        }
        return out;
      };
      let mePn = null, meLid = null;
      try { mePn = typeof User.getMaybeMePnUser === 'function' ? User.getMaybeMePnUser() : null; } catch (e) { mePn = { error: e.message }; }
      try { meLid = typeof User.getMaybeMeLidUser === 'function' ? User.getMaybeMeLidUser() : null; } catch (e) { meLid = { error: e.message }; }
      return {
        storeKeys: Object.keys(Store),
        msgKeys: Object.keys(Msg),
        msgModelClassType: typeof Msg.modelClass,
        msgModelClassSource: Msg.modelClass && Msg.modelClass.toString ? Msg.modelClass.toString().slice(0, 5000) : null,
        msgConstructorSource: typeof Msg === 'function' && Msg.toString ? Msg.toString().slice(0, 2000) : null,
        sendMessageKeys: Object.keys(SendMessage),
        addAndSendMsgToChatSource: SendMessage.addAndSendMsgToChat && SendMessage.addAndSendMsgToChat.toString ? SendMessage.addAndSendMsgToChat.toString().slice(0, 5000) : null,
        userKeys: Object.keys(User),
        mePn: summarize(mePn),
        meLid: summarize(meLid),
        connMe: summarize(Store.Conn && Store.Conn.me),
        connWid: summarize(Store.Conn && Store.Conn.wid),
        lastMsgProps: SendMessage.__waBulkLastMsgProps ? summarize(SendMessage.__waBulkLastMsgProps) : null,
        lastMsgPropsType: SendMessage.__waBulkLastMsgProps ? SendMessage.__waBulkLastMsgProps.type : null,
        lastMsgPropsMimetype: SendMessage.__waBulkLastMsgProps ? (SendMessage.__waBulkLastMsgProps.mimetype || SendMessage.__waBulkLastMsgProps.__x_mimetype || null) : null,
        lastMsgPropsCaption: SendMessage.__waBulkLastMsgProps ? (SendMessage.__waBulkLastMsgProps.caption || null) : null,
        lastMsgPropsMediaType: SendMessage.__waBulkLastMsgProps ? (SendMessage.__waBulkLastMsgProps.mediaType || null) : null,
        lastMsgPropsHasMediaObject: !!(SendMessage.__waBulkLastMsgProps && SendMessage.__waBulkLastMsgProps.mediaObject),
        lastSendResult: window.__waBulkLastSendResult ? summarize(window.__waBulkLastSendResult) : null,
        lastSendResultMessageSendResult: window.__waBulkLastSendResult ? (window.__waBulkLastSendResult.messageSendResult || null) : null,
        lastSendError: window.__waBulkLastSendError || null,
        lastMsgPropsFrom: SendMessage.__waBulkLastMsgProps ? summarize(SendMessage.__waBulkLastMsgProps.from) : null,
        lastMsgPropsAuthor: SendMessage.__waBulkLastMsgProps ? summarize(SendMessage.__waBulkLastMsgProps.author) : null,
        lastMsgPropsTo: SendMessage.__waBulkLastMsgProps ? summarize(SendMessage.__waBulkLastMsgProps.to) : null,
        lastMsgPropsId: SendMessage.__waBulkLastMsgProps ? summarize(SendMessage.__waBulkLastMsgProps.id) : null,
        lastMsgArg: Msg.__waBulkLastMsgArg ? summarize(Msg.__waBulkLastMsgArg) : null,
        lastMsgArgFrom: Msg.__waBulkLastMsgArg ? summarize(Msg.__waBulkLastMsgArg.from) : null,
        lastMsgArgAuthor: Msg.__waBulkLastMsgArg ? summarize(Msg.__waBulkLastMsgArg.author) : null,
        lastMsgArgTo: Msg.__waBulkLastMsgArg ? summarize(Msg.__waBulkLastMsgArg.to) : null,
        lastMsgArgId: Msg.__waBulkLastMsgArg ? summarize(Msg.__waBulkLastMsgArg.id) : null,
        patched: { send: !!SendMessage.__waBulkMediaSafePatched, msg: !!Msg.__waBulkMsgSafePatched }
      };
    });
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.listen(PORT, () => {
  console.log(`Whatsapp Bulk Messages System running at http://localhost:${PORT}`);
  // auto-init WhatsApp so an existing session reconnects and QR shows up
  setTimeout(() => { try { initWhatsApp(); } catch (e) { console.error(e); } }, 1000);
});
