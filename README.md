# Nada Laundry — Panduan Singkat

## Struktur folder (PENTING)
```
nada-laundry/
├── server.js          ← backend (TIDAK lagi bisa diunduh dari browser)
├── laundry.db         ← database (salin file lama kamu ke sini, otomatis dimigrasi)
├── package.json
└── public/            ← semua file frontend (html, style.css, script.js)
```

## Menjalankan
```
npm install
npm start
```
Buka **http://localhost:3000** (jangan buka file .html langsung).
Dari HP/komputer lain di WiFi yang sama: `http://IP-KOMPUTER-KASIR:3000`.

## Akses awal
- PIN karyawan lama tetap berlaku (otomatis dienkripsi). Karyawan baru: PIN `1234`.
- **PIN Owner awal: `000000`** → segera ganti di Owner > Pengaturan > Ubah PIN Owner.

## Migrasi dari versi lama
1. Hentikan server lama, buat folder baru sesuai struktur di atas.
2. Salin `laundry.db` lama ke folder `nada-laundry/` (jadikan cadangan juga).
3. `npm install && npm start` — kolom/tabel baru dibuat otomatis, data lama aman.
