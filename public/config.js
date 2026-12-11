// Konfigurasi frontend.
//
// Halaman ini dipakai di dua tempat:
// 1. Langsung dari server Node (http://localhost:3000 atau URL tunnel) -> same-origin, apiBase kosong.
// 2. Dari GitHub Pages (https://...github.io) -> backend ada di origin lain, jadi diisi URL backend.
//
// URL quick tunnel Cloudflare berubah setiap `cloudflared` dijalankan ulang.
// Setelah tunnel baru dibuat (npm run tunnel), ganti nilai di bawah lalu push ke GitHub
// agar halaman GitHub Pages memakai backend yang benar.
window.WA_API_BASE = /github\.io$/.test(location.hostname)
  ? 'https://packard-keyword-specific-operational.trycloudflare.com'
  : '';
