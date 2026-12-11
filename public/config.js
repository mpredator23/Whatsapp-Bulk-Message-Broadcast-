// Konfigurasi frontend (diupdate otomatis oleh scripts/tunnel-sync.js)
//
window.WA_API_BASE = /github\.io$/.test(location.hostname)
  ? 'https://harvard-tuning-attention-import.trycloudflare.com'
  : '';
