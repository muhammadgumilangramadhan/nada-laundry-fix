# Panduan Kasir — Nada Laundry

## Mulai & selesai kerja
1. Buka **http://localhost:3000** (atau alamat yang diberikan owner), pilih nama, masukkan PIN → **absen masuk otomatis**.
2. Di akhir shift: lakukan **Tutup Kas**, lalu **Absen Pulang** (menu Absensi), lalu **Keluar (Logout)**.

## Membuat order baru
1. Menu **Order Baru** → pilih pelanggan (atau "+ Tambah Pelanggan Baru").
2. Pilih **layanan** dan isi jumlah/berat. Satu nota boleh berisi beberapa layanan: klik **+ Tambah Layanan**.
3. Pilih parfum, diskon (bila ada), dan estimasi selesai.
4. Pilih **pembayaran**:
   - **Lunas sekarang** — pelanggan membayar penuh.
   - **DP / bayar sebagian** — isi jumlah yang dibayar; sisanya ditagih nanti.
   - **Bayar nanti** — belum ada uang masuk.
   Pilih juga metode: Tunai, Transfer, atau QRIS.
5. Klik **Simpan & Cetak Struk**. Pilih ukuran kertas (58 mm / 80 mm / A4) lalu **Cetak Struk**.

## Mengelola order (menu Daftar Order)
| Tombol | Fungsi |
|---|---|
| Klik badge status | Proses Cuci ➔ Selesai ➔ Diambil |
| **Bayar** | Catat pelunasan atau cicilan (muncul bila masih ada sisa) |
| **Edit** | Ubah layanan, jumlah, parfum, diskon, catatan. Hanya sebelum status "Diambil" |
| **Batal** | Batalkan order salah input. Wajib isi alasan. Bila sudah ada pembayaran, **kembalikan uangnya ke pelanggan** |
| **Struk** | Cetak ulang struk |

Aturan penting:
- Cucian yang **belum lunas** akan diperingatkan saat ditandai "Diambil". Usahakan minta pelunasan dulu.
- Edit, batal, dan pengambilan belum lunas **tercatat di log** yang dilihat owner.

## Pengeluaran
Menu **Pengeluaran** → isi keterangan & nominal. Salah ketik? Klik **Edit** atau **Hapus** pada barisnya.
Setelah kas hari itu **ditutup**, hanya owner yang bisa mengubahnya (buka menu Owner dulu dengan PIN Owner).

## Tutup kas harian
1. Hitung uang **tunai** di laci.
2. Menu **Tutup Kas** → isi **Uang Fisik Aktual**. Sistem menampilkan selisihnya.
3. Klik **Kunci & Tutup Kas**. Hanya bisa sekali per hari.

Yang dihitung di laci: uang **tunai** yang diterima hari itu (termasuk DP & pelunasan order lama), dikurangi refund dan pengeluaran.
Pembayaran **Transfer/QRIS** ditampilkan terpisah dan tidak dihitung sebagai uang di laci.

## Bila ada masalah
- Banner merah "Terputus dari server" → pastikan komputer server menyala dan jendela Terminal tidak ditutup.
- Salah PIN 5x → tunggu 5 menit.
- Lupa PIN → minta owner mengubahnya di menu Pengaturan.
