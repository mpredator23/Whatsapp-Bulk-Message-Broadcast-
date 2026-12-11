# Whatsapp Bulk Messages System

Website lokal untuk mengirim pesan WhatsApp secara massal (broadcast) satu klik, menggunakan daftar nomor dari Google Sheet, file Excel/CSV, atau input manual.

> Header Aplikasi: Whatsapp Bulk Messages System — Kirim pesan WhatsApp secara massal (broadcast) satu klik.

========================================================================
1. INSTALASI & MENJALANKAN APLIKASI
========================================================================

1. Buka terminal di folder proyek, lalu jalankan perintah berikut:
   npm install
   npm start
   (Dependensi utama termasuk multer dan xlsx untuk fitur impor file Excel/CSV.)
2. Buka browser dan akses alamat: http://localhost:3000

**GitHub Pages + Backend lokal + Cloudflare Tunnel**: halaman web repo dideploy ke https://mpredator23.github.io/Whatsapp-Bulk-Message-Broadcast-/ . GitHub Pages hanya menampilkan frontend statis `public/`. Untuk fungsi penuh (WhatsApp, Google Sheet, Import File, `/api/*`, kirim pesan, README PDF), backend Node.js harus berjalan di perangkat kamu dan terhubung lewat **Cloudflare Tunnel**. `public/config.js` menyimpan `window.WA_API_BASE`: di GitHub Pages diarahkan ke URL tunnel backend; saat diakses lokal (localhost) `WA_API_BASE=''`. Skrip `scripts/tunnel-sync.js` menyalakan `cloudflared`, menangkap URL `https://*.trycloudflare.com`, memperbarui `public/config.js`, push commit otomatis + update Gist bila konfigurasi aman di `.env`. **Tidak ada kredensial, token, password, atau data pribadi yang dicantumkan di README; kredensial lokal tersimpan di `.env` yang tidak di-commit; data penerima tidak ikut ter-push.**

========================================================================
2. PANDUAN PENGGUNAAN (ALUR KERJA)
========================================================================

**Akun Login / Register / Logout**: halaman awal `login.html`. Buka halaman login → **Masuk**, atau klik **Daftar** untuk membuat akun baru. Registrasi: username minimal 3 karakter, password minimal 8 karakter, konfirmasi password harus sama; password disimpan ter-hash. Pendaftaran publik bisa dimatikan backend. Tombol **Masuk dengan Google** hanya tampil bila backend mengonfigurasi Google OAuth; akun Google pertama kali otomatis terhubung atau terdaftar saat login pertama. Pemilihan akun Google tetap milik pengguna. Logout akun klik tombol **User** pojok kanan atas (sebelah kanan **Read Me**) → **Logout**. Logout `POST /api/auth/logout`, revoke token + hapus `wa_session`, kembali `login.html`. (Logout akun bukan Logout WhatsApp.)

**WhatsApp per user**: `waSessions`. `req.user`. `clientId`, `authPath`. `.wwebjs_auth`. **Job**. **Putuskan**.

Langkah 1: Hubungkan Akun WhatsApp
- Belum terhubung: Scan kode QR yang muncul di panel kiri menggunakan aplikasi WhatsApp di ponsel Anda. Klik **Hubungkan** jika QR belum tampil. 
- **Jika QR tidak muncul**: lihat `waError`, `GET /api/status`. `lastError`, `reconnectAttempts`. `POST /api/connect`. `waLastError`. `qr`. `authenticated`. `ready`. 
  - **Railway** `PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium`, `PUPPETEER_SKIP_DOWNLOAD=true`. `Dockerfile`. 
  - **Backend reachable**. API backend otomatis tersambung.
  - `.wwebjs_auth`. **Reset sesi** `Logout`. `WA_AUTH_PATH`.
- Sudah terhubung: Kode QR akan berganti menjadi nama akun dan foto profil WhatsApp Anda. Sesi tersimpan otomatis sehingga Anda tidak perlu scan ulang setiap kali membuka aplikasi.
- Kontrol Koneksi: Gunakan tombol vertikal di sisi kanan untuk Hubungkan, Putuskan (memutus koneksi sementara), atau Logout (reset sesi) (menghapus sesi tersimpan untuk mengganti akun).
- Auto-Reconnect: Jika koneksi terputus secara tidak sengaja dari ponsel (misalnya sesi kedaluwarsa atau perangkat dilepas), sistem otomatis membersihkan sesi lama dan menampilkan QR baru. Pemutusan manual lewat tombol Putuskan atau Logout tidak memicu koneksi ulang otomatis.
- Batas Pengguna Aktif + Antrian: maksimal **2 user aktif** bersamaan (`WA_MAX_SESSIONS=2`, hemat RAM karena tiap sesi menjalankan satu Chromium). Jika kuota penuh, user berikutnya masuk **antrian**; saat slot bocor (sesi idle 15 menit otomatis diputus, atau user lain menekan Putuskan/Logout), slot diberikan otomatis ke user paling depan antrian. Status antrian tampil di halaman, polling `GET /api/antrian-status`. Status koneksi juga disinkronkan saat halaman utama dimuat (refresh F5).

Langkah 2: Masukkan Sumber Data Penerima
Pilih salah satu dari tiga tab pada kontainer Sumber Data:
1. Google Sheet: Tempelkan link atau ID Google Sheet (pastikan akses share disetel ke "Anyone with link can view", atau masukkan API Key). Klik Ambil Data. Jika file memiliki lebih dari satu sheet, pilih tab sheet yang diinginkan pada jendela popup.
2. Import File: Unggah file berformat .xlsx, .xls, .csv, .tsv, atau .txt.
3. Input Manual: Ketik langsung data penerima pada tabel bawaan (tersedia tombol + Baris, - Baris, + Kolom, - Kolom untuk mengatur tabel). Klik Tampilkan ke Penerima untuk memasukkannya ke daftar kirim.

Aturan Penting Sumber Data:
- Wajib Ada Kolom Nomor HP: Tabel wajib memiliki kolom nomor telepon/WhatsApp. Jika tidak ditemukan, data tidak akan dimasukkan ke Daftar Penerima. Nomor otomatis dinormalisasi ke kode negara Indonesia (62).
- Penggabungan Data (Agregasi): Menambahkan data dari sumber baru akan digabungkan dengan daftar yang sudah ada (tidak menimpa data lama). Jika ada nomor duplikat, sistem hanya melengkapi kolom yang masih kosong.

Langkah 3: Pilih Kolom & Kelola Daftar Penerima
- Popup Pilih Kolom: Centang kolom yang ingin ditampilkan di Daftar Penerima. Sistem otomatis mencocokkan nama kolom umum (misalnya No HP -> Nomor Telpon, Name -> Nama, No Invoice -> Invoice, Total Tagihan -> Tagihan, Jatuh Tempo -> Tempo Pembayaran). Kolom tambahan lain tetap bisa dicentang sebagai kolom kustom.
- Manajemen Tabel: Tabel menampilkan maksimal 10 baris per layar dengan scroll internal. Anda dapat mengedit isi sel/nomor per baris (Edit), menghapus baris tertentu (Hapus), atau mengosongkan seluruh daftar (Reset Tabel).

Langkah 4: Tulis Pesan & Lampiran
1. Header Pesan (Opsional): Isi kotak Header pesan broadcast jika ingin menambahkan judul. Pada pesan terkirim, judul akan otomatis dicetak KAPITAL TEBAL (*JUDUL*) dengan garis bawah = di atas isi pesan.
2. Isi Pesan & Variabel Kolom: Tulis isi pesan Anda. Gunakan kode {JudulKolom} (atau {{JudulKolom}}, tidak peka huruf besar/kecil) sesuai judul kolom yang tampil di Daftar Penerima untuk memanggil data masing-masing penerima.
   - Contoh: Halo {Nama}, tagihan sebesar {Tagihan} jatuh tempo pada {Tempo Pembayaran}.
   - Catatan: Kode variabel yang tidak sesuai judul kolom / tidak dikenal akan ditolak. Kolom kosong: memanggil kolom yang tampil tetapi sel penerima kosong akan menghasilkan pesan kosong; kode kolom kosong tidak ditolak hanya karena datanya kosong.
3. Lampirkan Gambar (Opsional): Unggah satu file gambar (JPG, PNG, WEBP, atau GIF, maksimal 8 MB) yang akan dikirim bersama teks sebagai caption. Tombol **Hapus gambar** membatalkan lampiran.
4. Sisipkan Link (Opsional): Masukkan URL pada kotak Link dan tulis {link} di dalam isi pesan. Jika URL terlalu panjang (> 200 karakter), sistem otomatis meringkasnya menjadi short URL lokal (/s/:id) tanpa menghilangkan fungsi dan parameter asli URL.
5. Footer Otomatis: Setiap pesan terkirim akan otomatis ditambahkan catatan kaki di bagian paling bawah:
   > Ini adalah pesan otomatis, anda tidak perlu membalas pesan ini.

Langkah 5: Atur Jeda (Delay) & Rentang Pengiriman
- Range Penerima: Tentukan urutan nomor yang akan dikirimi pesan melalui kolom Dari dan Sampai (bawaan: 1 sampai 200).
- Delay Min/Max (Detik): Atur rentang jeda acak antar pengiriman pesan (bawaan: 5 hingga 15 detik) untuk meminimalkan risiko pemblokiran akun WhatsApp.

Langkah 6: Kirim Pesan & Unduh Laporan
1. Klik tombol **Kirim ke Semua (1 Klik)** dan konfirmasi jumlah penerima pada jendela peringatan. Jika proses sedang berjalan, tombol **Berhenti** menghentikan pengiriman; penerima yang sudah terkirim tetap tercatat, sisanya tidak dikirim.
2. Pantau Log Proses: Kotak log satu baris akan menampilkan status proses secara real-time (Memeriksa nomor..., Mengirim..., Terkirim... berwarna hijau, atau Gagal... berwarna merah). Nomor yang tidak terdaftar di WhatsApp akan otomatis dilewati dan dicatat gagal.
3. Laporan PDF: Setelah proses selesai, tabel laporan lengkap (ID, Nama, Nomor Telpon, Status, dan Keterangan) akan muncul. Klik Download Laporan PDF untuk menyimpan hasilnya.

========================================================================
3. FITUR ANTARMUKA TAMBAHAN
========================================================================

- Tema Gelap / Terang: Klik tombol ikon bulan/matahari di pojok kanan atas untuk mengganti tema tampilan (pilihan tersimpan otomatis di browser).
- Tombol Read Me: Klik tombol Read Me di samping tombol tema untuk membuka dokumen panduan ini dalam format PDF langsung di tab browser.
- Desain Responsif: Tampilan menyesuaikan ukuran layar perangkat desktop maupun smartphone secara otomatis.

========================================================================
4. BATASAN WAJAR PENGIRIMAN WHATSAPP
========================================================================

Untuk menjaga keamanan akun dari pemblokiran, perhatikan standar batasan pengiriman WhatsApp berikut:
- Aplikasi WhatsApp Biasa & WhatsApp Business (Gratis): Fitur broadcast bawaan dibatasi maksimal 256 kontak per daftar siaran, dan pesan hanya masuk jika penerima sudah menyimpan nomor pengirim. Pengiriman massal otomatis sebaiknya diberi jeda yang wajar.
- WhatsApp Business Platform (API Resmi): Menggunakan sistem tingkatan (tier) penerima unik per 24 jam: Akun Baru (250/hari), Tier 1 (2.000/hari), Tier 2 (10.000/hari), Tier 3 (100.000/hari), dan Tier 4 (tanpa batas).

========================================================================
4a. DEPLOY RAILWAY / DOCKER
========================================================================

- `Dockerfile`. Node **20**. **Chromium** (`apt chromium`, `/usr/bin/chromium`). 
- `PUPPETEER_SKIP_DOWNLOAD=true`. `PUPPETEER_EXECUTABLE_PATH`. **lokal Windows fallback**. **`.dockerignore`.** 
- **`PUPPETEER_EXECUTABLE_PATH`.** `CHROME_PATH`. Railway Docker `/usr/bin/chromium`. 
- **Port** `PORT`. `npm start`. 
- **Sesi WhatsApp persisten**: `WA_AUTH_PATH`. `.wwebjs_auth`. **Railway Volume** `/data`. `WA_AUTH_PATH=/data/.wwebjs_auth`. `RAILWAY_VOLUME_MOUNT_PATH`. **Tanpa volume persistent**, `.wwebjs_auth`. **Scan QR lagi**. `clearStaleAuth`, `/api/logout`. 
- **Railway** `PUPPETEER_SKIP_DOWNLOAD`. 

========================================================================
5. CATATAN TEKNIS PENGEMBANGAN (DEVELOPER NOTES)
========================================================================

- Endpoint API Utama:
  * GET /api/sheet/fetch (dan POST untuk kompatibilitas) — Mengambil & memetakan struktur tabel Google Sheet (detectTableRegion, listGoogleSheets dengan fallback ekspor .xlsx).
  * POST /api/import/file — Parsing file spreadsheet/teks menggunakan multer + xlsx.
  * POST /api/send — Memproses antrean pengiriman, injeksi fallback window.WWebJS, pengiriman dengan opsi sendSeen: false (mencegah error markedUnread), pemetaan variabel (applyPersonalization), dan pemendek URL (makeShortUrl).
  * GET /api/status, GET /api/fotoprofil, POST /api/disconnect, POST /api/logout — Manajemen status koneksi & sesi .wwebjs_auth.
  * GET /api/readme.pdf — Merender README.md menjadi PDF menggunakan Puppeteer/Chrome.
- Aturan Pemeliharaan: Selalu perbarui file README.md ini setiap kali ada perubahan fitur atau struktur kode di proyek ini.
