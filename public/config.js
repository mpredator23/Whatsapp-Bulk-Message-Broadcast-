// Konfigurasi frontend (diupdate otomatis oleh scripts/tunnel-sync.js)
//
// URL quick tunnel Cloudflare berubah setiap `cloudflared` dijalankan ulang.
// Setelah tunnel baru dibuat, skrip akan update file ini lalu push ke GitHub.
window.WA_API_BASE = /github\.io$/.test(location.hostname)
  ? 'https://hanging-facing-allocated-surrounded.trycloudflare.com'
  : '';
