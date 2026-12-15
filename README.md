# Whatsapp Bulk Messages System v1.19

Website lokal untuk mengirim pesan WhatsApp secara massal (**broadcast**) hanya dengan satu klik, menggunakan daftar nomor dari **Google Sheet**, file **Excel/CSV**, atau **input manual**.

---

## 1. Instalasi & Menjalankan Aplikasi

Untuk menjalankan aplikasi ini di komputer Anda secara lokal, ikuti langkah berikut:

1. Buka aplikasi **Terminal** (atau Command Prompt) di dalam folder proyek ini, lalu jalankan perintah berikut untuk memasang komponen aplikasi (termasuk fitur baca file Excel/CSV):
   ```bash
   npm install
   npm start
   ```
2. Buka browser Anda (seperti Google Chrome) dan akses alamat: **`http://localhost:3000`**

### Akses Online (GitHub Pages & Cloudflare Tunnel)
* Halaman web proyek ini juga tersedia secara online di: `https://mpredator23.github.io/Whatsapp-Bulk-Message-Broadcast-/`
* **Cara Kerja:** Halaman GitHub Pages hanya menampilkan antarmuka web saja. Agar semua fitur berfungsi penuh (koneksi WhatsApp, baca Google Sheet, impor file, kirim pesan, dan unduh PDF), aplikasi di komputer Anda harus tetap menyala dan terhubung ke internet menggunakan **Cloudflare Tunnel**.
* **Keamanan Data:** Semua kata sandi, token rahasia, dan daftar nomor penerima disimpan secara lokal di komputer Anda (file `.env`) dan tidak pernah diunggah ke server publik.

---

## 2. Panduan Penggunaan (Alur Kerja)

### Akun Login, Daftar & Keluar (Logout)
* **Masuk / Daftar:** Saat pertama kali membuka aplikasi (`login.html`), silakan **Masuk** menggunakan akun Anda, atau klik **Daftar** untuk membuat akun baru (username minimal 3 karakter, password minimal 8 karakter dan tersimpan aman secara terenkripsi).
* **Login dengan Google:** Jika tersedia, Anda dapat masuk praktis menggunakan akun Google Anda.
* **Keluar Akun (Logout):** Klik tombol **User** di pojok kanan atas (di sebelah tombol *Read Me*), lalu pilih **Logout**. *(Catatan: Keluar dari akun aplikasi tidak akan memutus koneksi WhatsApp Anda).*

### Langkah 1: Hubungkan Akun WhatsApp
* **Belum Terhubung:** Arahkan kamera WhatsApp di ponsel Anda (*Perangkat Tertaut*) ke **Kode QR** yang muncul di panel kiri layar. Klik tombol **Hubungkan** jika QR belum tampil.
* **Sudah Terhubung:** Kode QR akan berubah menjadi nama akun dan foto profil WhatsApp Anda. Sesi akan tersimpan otomatis sehingga Anda tidak perlu melakukan scan ulang setiap kali membuka aplikasi.
* **Kontrol Koneksi:** Gunakan tombol di sisi kanan untuk mengatur koneksi:
  * **Hubungkan:** Menyambungkan kembali akun WhatsApp.
  * **Putuskan:** Memutus koneksi sementara tanpa menghapus data login.
  * **Logout (Reset Sesi):** Menghapus sesi akun yang tersimpan agar Anda bisa menggantinya dengan nomor WhatsApp lain.
* **Koneksi Ulang Otomatis:** Jika koneksi terputus secara tidak sengaja dari ponsel, sistem akan otomatis membersihkan sesi lama dan memunculkan QR baru. *(Pemutusan manual lewat tombol Putuskan/Logout tidak akan memicu koneksi ulang otomatis).*
* **Batas Pengguna & Sistem Antrian:** Aplikasi membatasi maksimal **2 pengguna aktif** secara bersamaan agar kinerja komputer tetap ringan. Jika penuh, pengguna berikutnya akan masuk ke daftar antrian otomatis dan akan langsung terhubung begitu ada slot kosong (atau jika ada sesi yang tidak aktif selama 15 menit).

### Langkah 2: Masukkan Sumber Data Penerima
Pilih salah satu dari tiga tab pada kotak **Sumber Data**:

1. **Google Sheet:** Tempelkan link atau ID Google Sheet Anda *(pastikan pengaturan berbagi file sudah diubah menjadi "Anyone with link can view" / Siapa saja yang memiliki link dapat melihat)*, lalu klik **Ambil Data**. Jika file memiliki banyak halaman (sheet), pilih tab yang diinginkan pada jendela yang muncul.
2. **Import File:** Unggah file daftar kontak dari komputer Anda (mendukung format `.xlsx`, `.xls`, `.csv`, `.tsv`, atau `.txt`).
3. **Input Manual:** Ketik langsung data penerima pada tabel yang tersedia (gunakan tombol `+ Baris`, `- Baris`, `+ Kolom`, `- Kolom` untuk menyesuaikan ukuran tabel), lalu klik **Tampilkan ke Penerima**.

**Aturan Penting Sumber Data:**
* **Wajib Ada Kolom Nomor HP:** Tabel wajib memiliki kolom nomor telepon/WhatsApp. Nomor yang berawalan `0`, `+62`, spasi `' '`, `00`, atau `.`, mis. `08...`, `+62...`, ` 8...`, `00...`, `.8...`, akan otomatis dinormalisasi ke kode negara Indonesia **`62...`**; format `0062...` juga diterima. Nomor lokal pendek `8...` tetap ditambahi `62`.
* **Penggabungan Data Otomatis:** Menambahkan data dari sumber baru akan digabungkan dengan daftar yang sudah ada (tidak menghapus data lama). Jika ada nomor yang sama (duplikat), sistem hanya akan melengkapi kolom data yang masih kosong.

### Langkah 3: Pilih Kolom & Kelola Daftar Penerima
* **Pilih Kolom:** Centang kolom mana saja yang ingin ditampilkan. Sistem otomatis mengenali nama kolom umum (seperti *No HP*, *Nama*, *Invoice*, *Tagihan*, *Jatuh Tempo*), dan Anda juga tetap bisa mencentang kolom tambahan lainnya.
* **Kelola Tabel:** Tabel menampilkan maksimal 10 baris per layar (bisa digulir/scroll). Anda dapat mengubah isi sel/nomor per baris (**Edit**), menghapus baris tertentu (**Hapus**), atau mengosongkan seluruh daftar (**Reset Tabel**).

### Langkah 4: Tulis Pesan & Lampiran
1. **Judul Pesan / Header (Opsional):** Isi kotak *Header* jika ingin menambahkan judul di bagian atas pesan. Judul akan otomatis dicetak **KAPITAL TEBAL** dengan garis bawah saat terkirim.
2. **Isi Pesan & Variabel Otomatis:** Tulis isi pesan Anda. Gunakan tanda kurung kurawal `{JudulKolom}` (sesuai nama kolom di tabel penerima) untuk memanggil data masing-masing penerima secara otomatis.
   * *Contoh:* `Halo {Nama}, tagihan sebesar {Tagihan} jatuh tempo pada {Tempo Pembayaran}.`
   * *Catatan:* Pastikan nama variabel di dalam kurung sesuai dengan judul kolom yang ada agar tidak ditolak sistem. Jika isi sel pada penerima kosong, bagian tersebut akan dikosongkan pada pesan.
3. **Lampiran 1 + Lampiran 2 (Opsional):** Unggah satu atau dua file per penerima. Tiap lampiran bisa berupa gambar (JPG, PNG, WEBP, GIF) atau dokumen (PDF, TXT, CSV, DOC, DOCX, XLS, XLSX, PPT, PPTX), maksimal **8 MB per lampiran**. Jika ada dua lampiran, keduanya dikirim urut dan teks menjadi caption pada lampiran pertama. Klik **Hapus lampiran** untuk membatalkan masing-masing slot. Kedua lampiran + teks tetap satu kiriman per penerima untuk perhitungan kuota penerima.
4. **Sisipkan Link (Opsional):** Masukkan alamat URL pada kotak *Link* dan tulis `{link}` di dalam isi pesan. Jika link terlalu panjang (lebih dari 200 karakter), sistem otomatis meringkasnya menjadi link pendek tanpa merusak tujuan aslinya.
5. **Catatan Kaki (Footer) Otomatis:** Setiap pesan yang terkirim akan otomatis ditambahkan tulisan di bagian paling bawah:
   > *Ini adalah pesan otomatis, anda tidak perlu membalas pesan ini.*

### Langkah 5: Atur Jeda (Delay) & Rentang Pengiriman
* **Range Penerima:** Tentukan urutan nomor yang akan dikirimi pesan melalui kolom **Dari** dan **Sampai** (pengaturan awal: urutan `1` sampai `200`).
* **Delay Min/Max (Detik):** Atur rentang waktu jeda acak antar pengiriman pesan (pengaturan awal: `5` hingga `15` detik) untuk meminimalkan risiko pemblokiran akun WhatsApp.

**Batas Kirim User Gratis:** maksimal **50 penerima per hari per akun gratis**. Batas ini menghitung jumlah penerima yang diterima sistem, bukan jumlah lampiran; satu penerima + 2 lampiran tetap dihitung sekali. Reset harian calendar day waktu **Asia/Jakarta**. Jika kuota tidak cukup, pengiriman ditolak + sisa kuota + waktu reset (tidak dipotong diam-diam); **Berhenti** tidak memulihkan kuota penerima yang sudah direservasi, kecuali ditentukan berbeda. Akun `paid`, `premium`, `pro`, `admin`, `unlimited`, `enterprise` atau user di `RATE_LIMIT_BYPASS_USERS` tidak dibatasi. Backend bisa set `FREE_DAILY_RECIPIENT_LIMIT`, `RATE_LIMIT_BYPASS_USERS`. 

### Langkah 6: Kirim Pesan & Unduh Laporan
1. Klik tombol **Kirim ke Semua (1 Klik)** dan konfirmasi jumlah penerima pada jendela peringatan. Jika proses sedang berjalan, Anda dapat menekan tombol **Berhenti** kapan saja untuk menghentikan sisa pengiriman (pesan yang sudah terlanjur terkirim tetap tercatat).
2. **Pantau Log Proses:** Kotak status akan menampilkan proses pengiriman secara langsung (*Memeriksa nomor...*, *Mengirim...*, **Terkirim** berwarna hijau, atau **Gagal** berwarna merah). Nomor yang tidak terdaftar di WhatsApp akan otomatis dilewati dan dicatat gagal.
3. **Unduh Laporan PDF:** Setelah pengiriman selesai, tabel laporan lengkap (ID, Nama, Nomor Telpon, Status, dan Keterangan) akan muncul. Klik **Download Laporan PDF** untuk menyimpan hasilnya.

---

## 3. Fitur Antarmuka Tambahan

* **Tema Gelap / Terang:** Klik tombol ikon bulan/matahari di pojok kanan atas untuk mengganti warna tema layar (pilihan tersimpan otomatis di browser).
* **Tombol Read Me:** Klik tombol **Read Me** di samping tombol tema untuk membuka dokumen panduan ini dalam format PDF langsung di tab browser.
* **Desain Responsif:** Tampilan layar menyesuaikan ukuran perangkat komputer (desktop) maupun ponsel (smartphone) secara otomatis.
* **Demo Interaktif:** Halaman `demo.html` menyimulasikan alur aplikasi (sumber data, personalisasi, kirim, laporan) tanpa backend, login, atau WhatsApp nyata — cocok untuk portfolio. Semua data pada demo bersifat fiktif.
* **Hubungi Developer:** Tombol WhatsApp melayang di pojok kanan bawah membuka chat langsung ke developer, berguna saat server nonaktif. Jika login/daftar gagal karena server mati, aplikasi menampilkan peringatan "Server sedang nonaktif, silahkan hubungi developer untuk mengaktifkan server".

---

## 4. Batasan Wajar Pengiriman WhatsApp

Untuk menjaga keamanan akun dari pemblokiran pihak WhatsApp, perhatikan standar batasan pengiriman berikut:

* **WhatsApp Biasa & WhatsApp Business (Gratis):** Fitur broadcast bawaan dibatasi maksimal 256 kontak per daftar siaran, dan pesan hanya masuk jika penerima sudah menyimpan nomor pengirim. Pengiriman massal otomatis wajib diberi jeda waktu yang wajar.
* **WhatsApp Business Platform (API Resmi):** Menggunakan sistem tingkatan (*tier*) jumlah penerima unik per 24 jam:
  * **Akun Baru:** Maksimal 250 penerima/hari
  * **Tier 1:** Maksimal 2.000 penerima/hari
  * **Tier 2:** Maksimal 10.000 penerima/hari
  * **Tier 3:** Maksimal 100.000 penerima/hari
  * **Tier 4:** Tanpa batas

---

## 5. Konfigurasi Server & Catatan Teknis (Developer)

Bagian ini ditujukan bagi pengembang atau administrator yang melakukan instalasi di server/cloud:

### A. Deploy Cloud (Railway / Docker)
* **Environment & Browser:** Menggunakan `Dockerfile` berbasis Node 20 dengan Chromium terpasang (`/usr/bin/chromium`) dan variabel `PUPPETEER_SKIP_DOWNLOAD=true` serta `PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium` (dengan *fallback* otomatis untuk lingkungan lokal Windows).
* **Penyimpanan Sesi Persisten:** Sesi login WhatsApp disimpan pada direktori `.wwebjs_auth` yang diatur melalui variabel `WA_AUTH_PATH` (misalnya diarahkan ke Railway Volume `/data/.wwebjs_auth` via `RAILWAY_VOLUME_MOUNT_PATH`). Tanpa penyimpanan persisten, pengguna perlu melakukan scan QR ulang setiap kali server di-restart.
* **Skrip Tunnel Otomatis:** Skrip `scripts/tunnel-sync.js` menjalankan `cloudflared`, menangkap URL `https://*.trycloudflare.com`, memperbarui `window.WA_API_BASE` di `public/config.js`, serta melakukan commit/update Gist otomatis jika kredensial diatur di `.env`.

### B. Daftar Endpoint API Utama
* **Autentikasi & Sesi:** `POST /api/auth/logout`, `GET /api/status`, `GET /api/antrian-status`, `GET /api/fotoprofil`, `GET /api/quota`, `POST /api/connect`, `POST /api/disconnect`, dan `POST /api/logout` (mengelola sesi `waSessions`, kuota harian, dan direktori `.wwebjs_auth`).
* **Sumber Data:** `GET /api/sheet/fetch` (mengambil dan memetakan tabel Google Sheet dengan *fallback* ekspor `.xlsx`) serta `POST /api/import/file` (memproses unggahan file menggunakan `multer` dan `xlsx`).
* **Pengiriman & Dokumen:** `POST /api/send` (memproses antrean pengiriman, personalisasi variabel `{Kolom}`, pemendek URL `/s/:id`, dan opsi pengiriman `sendSeen: false`) serta `GET /api/readme.pdf` (merender file `README.md` menjadi PDF menggunakan Puppeteer/Chrome).

> **Aturan Pemeliharaan:** Selalu perbarui file `README.md` ini setiap kali ada perubahan fitur atau struktur kode di dalam proyek.

---

## 6. Disclaimer

* Proyek ini **bukan produk resmi WhatsApp/Meta** dan tidak berafiliasi dengan WhatsApp maupun Meta.
* Pengiriman massal berisiko **pemblokiran nomor**. Gunakan jeda yang wajar, kirim hanya ke penerima yang menyetujui, dan patuhi Ketentuan Layanan WhatsApp serta peraturan yang berlaku.
* Perangkat lunak disediakan **"sebagaimana adanya"** tanpa jaminan apa pun. Pengguna bertanggung jawab penuh atas isi pesan, daftar penerima, dan akibat penggunaannya.
* Data disimpan **lokal** di komputer pengguna. Jangan bagikan file `.env` atau folder sesi `.wwebjs_auth`.

---

© 2026 Miftahul Ulum (M-PreDator23). Seluruh hak cipta dilindungi.
Dilarang menyalin, mendistribusikan, atau memodifikasi tanpa izin tertulis dari pemilik.