const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const PORT = process.env.PORT || 3000;
const TZ = 'Asia/Jakarta';
const STATUS_ORDER = ['Proses Cuci', 'Selesai', 'Diambil'];
const METODE_BAYAR = ['Tunai', 'Transfer', 'QRIS'];
const DIR_BACKUP = process.env.BACKUP_DIR || path.join(__dirname, 'backups');
const NAMA_BACKUP = /^backup-\d{4}-\d{2}-\d{2}\.json$/;
const SHIFT_MULAI = { Pagi: '08:00', Siang: '13:00', Malam: '18:00' };
const TOLERANSI_MENIT = 15;

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
// Hanya folder "public" yang dibuka ke browser (laundry.db & server.js TIDAK ikut terbuka)
app.use(express.static(path.join(__dirname, 'public')));

const db = new sqlite3.Database(process.env.DB_PATH || path.join(__dirname, 'laundry.db'));

/* ---------- Helper database (promise) ---------- */
const run = (sql, p = []) => new Promise((ok, no) => db.run(sql, p, function (e) { e ? no(e) : ok({ lastID: this.lastID, changes: this.changes }); }));
const get = (sql, p = []) => new Promise((ok, no) => db.get(sql, p, (e, r) => e ? no(e) : ok(r)));
const all = (sql, p = []) => new Promise((ok, no) => db.all(sql, p, (e, r) => e ? no(e) : ok(r)));

/* ---------- Helper waktu (selalu zona WIB, bukan UTC) ---------- */
const hariIni = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
const jamSekarang = () => new Date().toLocaleTimeString('id-ID', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const menit = (jam) => { const [h, m] = String(jam).replace('.', ':').split(':').map(Number); return h * 60 + (m || 0); };

/* ---------- Helper PIN (hash, bukan teks biasa) ---------- */
function hashPin(pin) {
    const salt = crypto.randomBytes(16).toString('hex');
    return `scrypt$${salt}$${crypto.scryptSync(String(pin), salt, 32).toString('hex')}`;
}
function cekPin(pin, tersimpan) {
    if (!tersimpan) return false;
    if (!tersimpan.startsWith('scrypt$')) return String(pin) === tersimpan;
    const [, salt, h] = tersimpan.split('$');
    const a = crypto.scryptSync(String(pin), salt, 32);
    const b = Buffer.from(h, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const pinValid = (p) => /^\d{4,12}$/.test(String(p || ''));

/* ---------- Pembatas percobaan login ---------- */
const gagal = new Map();
const terkunci = (ip) => { const g = gagal.get(ip); return g && g.n >= 5 && Date.now() - g.t < 5 * 60 * 1000; };
const catatGagal = (ip) => { const g = gagal.get(ip) || { n: 0, t: 0 }; g.n = (Date.now() - g.t > 5 * 60 * 1000) ? 1 : g.n + 1; g.t = Date.now(); gagal.set(ip, g); };

const err = (res, pesan, kode = 400, extra = {}) => res.status(kode).json({ message: pesan, error: pesan, ...extra });
const kodeKaryawan = (id) => 'KRY-' + String(id).padStart(2, '0');
const catat = (pengguna, aksi, detail) => run("INSERT INTO log_aktivitas (tanggal, waktu, pengguna, aksi, detail) VALUES (?,?,?,?,?)", [hariIni(), jamSekarang(), pengguna, aksi, detail]).catch(() => {});
async function adalahOwner(req) {
    const t = req.headers['x-owner-token'];
    return !!(t && await get("SELECT 1 x FROM sesi WHERE token=? AND role='owner' AND expires>?", [t, Date.now()]));
}

/* ---------- Inisialisasi skema & migrasi (aman untuk laundry.db lama) ---------- */
async function tambahKolom(tabel, kolom, def) {
    const cols = await all(`PRAGMA table_info(${tabel})`);
    if (!cols.some(c => c.name === kolom)) await run(`ALTER TABLE ${tabel} ADD COLUMN ${kolom} ${def}`);
}

async function init() {
    await run("CREATE TABLE IF NOT EXISTS pelanggan (id TEXT, nama TEXT, wa TEXT, bergabung TEXT)");
    await run("CREATE TABLE IF NOT EXISTS layanan (id TEXT, nama TEXT, harga REAL, satuan TEXT DEFAULT 'kg')");
    await run("CREATE TABLE IF NOT EXISTS parfum (id TEXT, nama TEXT, biaya REAL)");
    await run("CREATE TABLE IF NOT EXISTS orders (no_nota TEXT, id_pelanggan TEXT, id_layanan TEXT, nama_layanan TEXT, harga_snapshot REAL, berat REAL, parfum TEXT, biaya_parfum_snapshot REAL, diskon_persen REAL, total_bayar REAL, tanggal_masuk TEXT, estimasi_selesai TEXT, catatan TEXT, kasir TEXT, status TEXT, satuan TEXT DEFAULT 'kg', notif_wa INTEGER DEFAULT 0)");
    await run("CREATE TABLE IF NOT EXISTS absensi (id INTEGER PRIMARY KEY AUTOINCREMENT, karyawan_id TEXT, nama TEXT, shift TEXT, tanggal TEXT, jam_masuk TEXT, jam_pulang TEXT, keterangan TEXT)");
    await run("CREATE TABLE IF NOT EXISTS master_karyawan (id INTEGER PRIMARY KEY AUTOINCREMENT, nama TEXT, shift TEXT, pin TEXT, status TEXT DEFAULT 'Aktif')");
    await run("CREATE TABLE IF NOT EXISTS pengeluaran (id INTEGER PRIMARY KEY AUTOINCREMENT, tanggal TEXT, keterangan TEXT, nominal REAL, pencatat TEXT)");
    await run("CREATE TABLE IF NOT EXISTS stok_barang (id INTEGER PRIMARY KEY AUTOINCREMENT, nama_barang TEXT, stok REAL, satuan TEXT, batas_min REAL DEFAULT 5)");
    await run("CREATE TABLE IF NOT EXISTS stok_gudang (id INTEGER PRIMARY KEY AUTOINCREMENT, kode_aset TEXT, nama_peralatan TEXT, jumlah INTEGER, kondisi TEXT DEFAULT 'Normal')");
    await run("CREATE TABLE IF NOT EXISTS tutup_kas (id INTEGER PRIMARY KEY AUTOINCREMENT, tanggal TEXT, total_pemasukan REAL, total_pengeluaran REAL, uang_seharusnya REAL, uang_fisik REAL, selisih REAL, kasir TEXT, waktu_tutup TEXT)");
    await run("CREATE TABLE IF NOT EXISTS pengaturan (kunci TEXT PRIMARY KEY, nilai TEXT)");
    await run("CREATE TABLE IF NOT EXISTS sesi (token TEXT PRIMARY KEY, karyawan_id TEXT, nama TEXT, role TEXT, expires INTEGER)");

    await run("CREATE TABLE IF NOT EXISTS order_item (id INTEGER PRIMARY KEY AUTOINCREMENT, no_nota TEXT, id_layanan TEXT, nama_layanan TEXT, harga_snapshot REAL, jumlah REAL, satuan TEXT, subtotal REAL)");
    await run("CREATE TABLE IF NOT EXISTS pembayaran (id INTEGER PRIMARY KEY AUTOINCREMENT, no_nota TEXT, tanggal TEXT, waktu TEXT, jumlah REAL, metode TEXT, kasir TEXT, catatan TEXT)");
    await run("CREATE TABLE IF NOT EXISTS log_aktivitas (id INTEGER PRIMARY KEY AUTOINCREMENT, tanggal TEXT, waktu TEXT, pengguna TEXT, aksi TEXT, detail TEXT)");
    await run("CREATE INDEX IF NOT EXISTS ix_item_nota ON order_item(no_nota)");
    await run("CREATE INDEX IF NOT EXISTS ix_bayar_nota ON pembayaran(no_nota)");
    await run("CREATE INDEX IF NOT EXISTS ix_bayar_tgl ON pembayaran(tanggal)");

    // Migrasi kolom untuk database lama
    await tambahKolom('orders', 'alasan_batal', 'TEXT');
    await tambahKolom('layanan', 'satuan', "TEXT DEFAULT 'kg'");
    await tambahKolom('orders', 'satuan', "TEXT DEFAULT 'kg'");
    await tambahKolom('orders', 'notif_wa', 'INTEGER DEFAULT 0');

    // Index unik agar ID/nota tidak pernah dobel (dilewati jika data lama sudah terlanjur dobel)
    for (const [nama, tabel, kol] of [['ux_pelanggan', 'pelanggan', 'id'], ['ux_layanan', 'layanan', 'id'], ['ux_parfum', 'parfum', 'id'], ['ux_orders', 'orders', 'no_nota']]) {
        try { await run(`CREATE UNIQUE INDEX IF NOT EXISTS ${nama} ON ${tabel}(${kol})`); }
        catch (e) { console.warn(`[peringatan] index unik ${nama} gagal dibuat (ada data dobel?):`, e.message); }
    }
    await run("CREATE INDEX IF NOT EXISTS ix_orders_tgl ON orders(tanggal_masuk)");

    // Samakan status lama ("Diproses") dengan status yang dipakai halaman
    await run("UPDATE orders SET status='Proses Cuci' WHERE status IS NULL OR status='Diproses'");
    await run("UPDATE orders SET satuan='kg' WHERE satuan IS NULL");
    await run("UPDATE layanan SET satuan='kg' WHERE satuan IS NULL");

    // Seed awal
    if ((await get("SELECT COUNT(*) c FROM master_karyawan")).c === 0) {
        await run("INSERT INTO master_karyawan (nama, shift, pin) VALUES ('Siti','Pagi',?)", [hashPin('1234')]);
        await run("INSERT INTO master_karyawan (nama, shift, pin) VALUES ('Budi','Siang',?)", [hashPin('1234')]);
    }
    // Ubah PIN teks biasa lama menjadi hash
    for (const k of await all("SELECT id, pin FROM master_karyawan")) {
        if (!k.pin || !k.pin.startsWith('scrypt$')) await run("UPDATE master_karyawan SET pin=? WHERE id=?", [hashPin(k.pin || '1234'), k.id]);
    }
    if (!(await get("SELECT 1 x FROM pengaturan WHERE kunci='owner_pin'"))) {
        await run("INSERT INTO pengaturan VALUES ('owner_pin', ?)", [hashPin('000000')]);
        console.log('PIN Owner awal: 000000  (segera ganti di menu Owner > Pengaturan)');
    }
    if ((await get("SELECT COUNT(*) c FROM layanan")).c === 0) {
        const t = hariIni();
        await run("INSERT INTO layanan VALUES ('LYN-1','Cuci + Setrika',7000,'kg')");
        await run("INSERT INTO layanan VALUES ('LYN-2','Reguler',5000,'kg')");
        await run("INSERT INTO layanan VALUES ('LYN-3','Express',9000,'kg')");
        await run("INSERT INTO parfum VALUES ('PRF-1','Green Tea',0)");
        await run("INSERT INTO parfum VALUES ('PRF-2','Akasia',0)");
        await run("INSERT INTO parfum VALUES ('PRF-3','Baccarat',2000)");
        await run("INSERT INTO pelanggan VALUES ('PLG-001','Pak Andri','08123456789',?)", [t]);
        await run("INSERT INTO pelanggan VALUES ('PLG-002','Bu Siti','08987654321',?)", [t]);
    }
    if ((await get("SELECT COUNT(*) c FROM stok_barang")).c === 0) {
        await run("INSERT INTO stok_barang (nama_barang, stok, satuan) VALUES ('Plastik Packing L', 10, 'kg')");
        await run("INSERT INTO stok_barang (nama_barang, stok, satuan) VALUES ('Deterjen Cair', 3, 'jerigen')");
    }
    if ((await get("SELECT COUNT(*) c FROM stok_gudang")).c === 0) {
        await run("INSERT INTO stok_gudang (kode_aset, nama_peralatan, jumlah, kondisi) VALUES ('MSN-01','Mesin Cuci LG',2,'Normal')");
        await run("INSERT INTO stok_gudang (kode_aset, nama_peralatan, jumlah, kondisi) VALUES ('STR-01','Setrika Uap',1,'Servis')");
    }
    await run("DELETE FROM sesi WHERE expires < ?", [Date.now()]);

    // Order lama -> dibuatkan item layanan; dianggap sudah lunas (hanya SEKALI)
    await buatItemLama();
    if (!(await get("SELECT 1 x FROM pengaturan WHERE kunci='migrasi_bayar_v1'"))) {
        await buatPembayaranLama();
        await run("INSERT INTO pengaturan VALUES ('migrasi_bayar_v1','1')");
    }
}

async function buatItemLama() {
    await run(`INSERT INTO order_item (no_nota,id_layanan,nama_layanan,harga_snapshot,jumlah,satuan,subtotal)
        SELECT o.no_nota, o.id_layanan, o.nama_layanan, o.harga_snapshot, o.berat, COALESCE(o.satuan,'kg'), o.berat * COALESCE(o.harga_snapshot,0)
        FROM orders o WHERE NOT EXISTS (SELECT 1 FROM order_item i WHERE i.no_nota = o.no_nota)`);
}
async function buatPembayaranLama() {
    await run(`INSERT INTO pembayaran (no_nota,tanggal,waktu,jumlah,metode,kasir,catatan)
        SELECT o.no_nota, o.tanggal_masuk, '-', o.total_bayar, 'Tunai', o.kasir, 'Migrasi data lama (dianggap lunas)'
        FROM orders o WHERE o.total_bayar > 0 AND o.status <> 'Batal'
        AND NOT EXISTS (SELECT 1 FROM pembayaran b WHERE b.no_nota = o.no_nota)`);
}

/* ---------- Sesi & middleware ---------- */
async function buatSesi(k, role) {
    const token = crypto.randomBytes(32).toString('hex');
    const ttl = role === 'owner' ? 2 * 3600e3 : 14 * 3600e3;
    await run("INSERT INTO sesi (token, karyawan_id, nama, role, expires) VALUES (?,?,?,?,?)", [token, String(k.id), k.nama, role, Date.now() + ttl]);
    return token;
}
async function auth(req, res, next) {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const s = token && await get("SELECT * FROM sesi WHERE token=? AND role='kasir' AND expires>?", [token, Date.now()]);
    if (!s) return err(res, 'Sesi berakhir, silakan login kembali.', 401);
    req.user = s;
    next();
}
async function ownerOnly(req, res, next) {
    const token = req.headers['x-owner-token'];
    const s = token && await get("SELECT * FROM sesi WHERE token=? AND role='owner' AND expires>?", [token, Date.now()]);
    if (!s) return err(res, 'Akses Owner dibutuhkan atau sudah kedaluwarsa.', 401, { owner: true });
    next();
}

/* ---------- Umum & login ---------- */
app.get('/api/health', (req, res) => res.json({ ok: true, waktu: new Date().toISOString() }));

// Daftar nama untuk halaman login (tanpa PIN)
app.get('/api/karyawan/public', async (req, res) => {
    const rows = await all("SELECT id, nama, shift FROM master_karyawan WHERE status='Aktif' ORDER BY id");
    res.json(rows);
});

async function catatMasuk(k) {
    const t = hariIni();
    const ada = await get("SELECT * FROM absensi WHERE karyawan_id=? AND tanggal=?", [String(k.id), t]);
    if (ada) return { sudah: true, row: ada };
    const jam = jamSekarang();
    const mulai = SHIFT_MULAI[k.shift];
    const telat = mulai && menit(jam) > menit(mulai) + TOLERANSI_MENIT;
    await run("INSERT INTO absensi (karyawan_id, nama, shift, tanggal, jam_masuk, keterangan) VALUES (?,?,?,?,?,?)",
        [String(k.id), k.nama, k.shift, t, jam, telat ? 'Terlambat' : 'Hadir']);
    return { sudah: false, row: { jam_masuk: jam } };
}

app.post('/api/login', async (req, res) => {
    if (terkunci(req.ip)) return err(res, 'Terlalu banyak percobaan. Coba lagi dalam 5 menit.', 429);
    const { id, pin } = req.body || {};
    const k = await get("SELECT * FROM master_karyawan WHERE id=? AND status='Aktif'", [id]);
    if (!k || !cekPin(pin, k.pin)) { catatGagal(req.ip); return err(res, 'PIN salah atau karyawan tidak ditemukan!', 401); }
    gagal.delete(req.ip);
    const m = await catatMasuk(k);
    const token = await buatSesi(k, 'kasir');
    res.json({ token, id: k.id, karyawanid: kodeKaryawan(k.id), nama: k.nama, shift: k.shift, jam_masuk: m.row.jam_masuk });
});

app.post('/api/logout', auth, async (req, res) => {
    await run("DELETE FROM sesi WHERE karyawan_id=?", [req.user.karyawan_id]);
    res.json({ message: 'OK' });
});
app.get('/api/me', auth, (req, res) => res.json({ id: req.user.karyawan_id, nama: req.user.nama }));

app.post('/api/owner/login', auth, async (req, res) => {
    if (terkunci(req.ip)) return err(res, 'Terlalu banyak percobaan. Coba lagi dalam 5 menit.', 429);
    const row = await get("SELECT nilai FROM pengaturan WHERE kunci='owner_pin'");
    if (!cekPin((req.body || {}).pin, row && row.nilai)) { catatGagal(req.ip); return err(res, 'PIN Owner salah!', 401); }
    gagal.delete(req.ip);
    res.json({ token: await buatSesi({ id: req.user.karyawan_id, nama: req.user.nama }, 'owner') });
});
app.get('/api/owner/check', ownerOnly, (req, res) => res.json({ ok: true }));
app.put('/api/owner/pin', auth, ownerOnly, async (req, res) => {
    const { pin_lama, pin_baru } = req.body || {};
    const row = await get("SELECT nilai FROM pengaturan WHERE kunci='owner_pin'");
    if (!cekPin(pin_lama, row && row.nilai)) return err(res, 'PIN Owner lama salah!', 401);
    if (!pinValid(pin_baru)) return err(res, 'PIN baru minimal 4 angka!');
    await run("UPDATE pengaturan SET nilai=? WHERE kunci='owner_pin'", [hashPin(pin_baru)]);
    res.json({ message: 'PIN Owner diperbarui.' });
});

/* ---------- Pelanggan ---------- */
async function idPelangganBaru() {
    const r = await get("SELECT MAX(CAST(SUBSTR(id,5) AS INTEGER)) m FROM pelanggan WHERE id LIKE 'PLG-%'");
    let n = (r && r.m) || 0;
    let id;
    do { n++; id = 'PLG-' + String(n).padStart(3, '0'); } while (await get("SELECT 1 x FROM pelanggan WHERE id=?", [id]));
    return id;
}
app.get('/api/pelanggan', auth, async (req, res) => {
    res.json(await all("SELECT p.*, (SELECT COUNT(*) FROM orders o WHERE o.id_pelanggan = p.id) AS total_order FROM pelanggan p ORDER BY p.rowid DESC"));
});
app.post('/api/pelanggan', auth, async (req, res) => {
    const nama = String((req.body || {}).nama || '').trim();
    const wa = String((req.body || {}).wa || '').trim();
    if (!nama) return err(res, 'Nama pelanggan wajib diisi!');
    if (wa && !/^[0-9+\-\s]{8,20}$/.test(wa)) return err(res, 'Nomor WhatsApp tidak valid!');
    const id = await idPelangganBaru();
    await run("INSERT INTO pelanggan VALUES (?,?,?,?)", [id, nama, wa || '-', hariIni()]);
    res.status(201).json({ message: 'Pelanggan ditambahkan', id, nama, wa: wa || '-' });
});
app.put('/api/pelanggan/:id', auth, async (req, res) => {
    const nama = String((req.body || {}).nama || '').trim();
    const wa = String((req.body || {}).wa || '').trim() || '-';
    if (!nama) return err(res, 'Nama pelanggan wajib diisi!');
    const r = await run("UPDATE pelanggan SET nama=?, wa=? WHERE id=?", [nama, wa, req.params.id]);
    if (!r.changes) return err(res, 'Pelanggan tidak ditemukan', 404);
    res.json({ message: 'Pelanggan diperbarui' });
});

/* ---------- Layanan & parfum (baca: kasir, ubah: owner) ---------- */
const SATUAN = ['kg', 'pasang', 'pcs', 'meter'];
app.get('/api/layanan', auth, async (req, res) => res.json(await all("SELECT * FROM layanan ORDER BY rowid")));
app.post('/api/layanan', auth, ownerOnly, async (req, res) => {
    const b = req.body || {};
    const harga = parseFloat(b.harga);
    if (!String(b.nama || '').trim() || !(harga >= 0)) return err(res, 'Nama dan harga wajib diisi dengan benar!');
    const satuan = SATUAN.includes(b.satuan) ? b.satuan : 'kg';
    await run("INSERT INTO layanan VALUES (?,?,?,?)", ['LYN-' + Date.now(), b.nama.trim(), harga, satuan]);
    res.status(201).json({ message: 'OK' });
});
app.put('/api/layanan/:id', auth, ownerOnly, async (req, res) => {
    const b = req.body || {};
    const harga = parseFloat(b.harga);
    if (!String(b.nama || '').trim() || !(harga >= 0)) return err(res, 'Nama dan harga wajib diisi dengan benar!');
    const r = await run("UPDATE layanan SET nama=?, harga=? WHERE id=?", [b.nama.trim(), harga, req.params.id]);
    if (!r.changes) return err(res, 'Layanan tidak ditemukan', 404);
    res.json({ message: 'Layanan diperbarui' });
});
app.delete('/api/layanan/:id', auth, ownerOnly, async (req, res) => {
    await run("DELETE FROM layanan WHERE id=?", [req.params.id]);
    res.json({ message: 'OK' });
});

app.get('/api/parfum', auth, async (req, res) => res.json(await all("SELECT * FROM parfum ORDER BY rowid")));
app.post('/api/parfum', auth, ownerOnly, async (req, res) => {
    const b = req.body || {};
    const biaya = parseFloat(b.biaya);
    if (!String(b.nama || '').trim() || !(biaya >= 0)) return err(res, 'Nama dan biaya wajib diisi dengan benar!');
    await run("INSERT INTO parfum VALUES (?,?,?)", ['PRF-' + Date.now(), b.nama.trim(), biaya]);
    res.status(201).json({ message: 'OK' });
});
app.delete('/api/parfum/:id', auth, ownerOnly, async (req, res) => {
    await run("DELETE FROM parfum WHERE id=?", [req.params.id]);
    res.json({ message: 'OK' });
});

/* ---------- Order (banyak layanan, pembayaran, edit, batal) ---------- */
const SQL_ORDER = `SELECT o.*, COALESCE(p.nama,'Tidak diketahui') AS nama_pelanggan, COALESCE(p.wa,'-') AS wa_pelanggan,
    COALESCE((SELECT SUM(b.jumlah) FROM pembayaran b WHERE b.no_nota = o.no_nota),0) AS dibayar
    FROM orders o LEFT JOIN pelanggan p ON o.id_pelanggan = p.id`;

function perkaya(o) {
    o.sisa = o.status === 'Batal' ? 0 : Math.max(0, o.total_bayar - o.dibayar);
    o.status_bayar = o.status === 'Batal' ? 'Batal' : (o.dibayar >= o.total_bayar ? 'Lunas' : (o.dibayar > 0 ? 'DP' : 'Belum Bayar'));
    return o;
}

// Hitung seluruh nota dari data master (server = sumber kebenaran harga)
async function hitungOrder(b, itemLama = []) {
    let items = Array.isArray(b.items) ? b.items : (b.id_layanan ? [{ id_layanan: b.id_layanan, jumlah: b.berat }] : []);
    if (!items.length) throw new Error('Pilih minimal 1 layanan!');
    if (items.length > 20) throw new Error('Maksimal 20 layanan per nota.');
    const rows = [];
    for (const it of items) {
        const jumlah = parseFloat(it.jumlah);
        if (!(jumlah > 0)) throw new Error('Jumlah setiap layanan harus lebih dari 0!');
        const lama = itemLama.find(x => x.id_layanan === it.id_layanan); // edit: harga lama dipertahankan
        const m = lama ? null : await get("SELECT * FROM layanan WHERE id=?", [it.id_layanan]);
        if (!lama && !m) throw new Error('Layanan tidak ditemukan. Muat ulang halaman.');
        const harga = lama ? lama.harga_snapshot : m.harga;
        rows.push({ id_layanan: it.id_layanan, nama_layanan: lama ? lama.nama_layanan : m.nama, harga_snapshot: harga,
                    jumlah, satuan: lama ? lama.satuan : (m.satuan || 'kg'), subtotal: Math.round(harga * jumlah) });
    }
    const diskon = Math.min(100, Math.max(0, parseFloat(b.diskon_persen) || 0));
    const subtotal = rows.reduce((s, r) => s + r.subtotal, 0);
    let namaPrf = '-', biayaPrf = 0;
    if (b.id_parfum === '__keep__' && b.parfum_lama) { namaPrf = b.parfum_lama.nama; biayaPrf = b.parfum_lama.biaya; }
    else if (b.id_parfum) {
        const prf = await get("SELECT * FROM parfum WHERE id=?", [b.id_parfum]);
        if (!prf) throw new Error('Parfum tidak ditemukan.');
        namaPrf = prf.nama; biayaPrf = prf.biaya;
    }
    const total = Math.round(Math.max(0, (subtotal + biayaPrf) * (1 - diskon / 100)));
    const satuan = [...new Set(rows.map(r => r.satuan))];
    return {
        rows, diskon, total, namaPrf, biayaPrf,
        ringkas: { nama_layanan: [...new Set(rows.map(r => r.nama_layanan))].join(', '), id_layanan: rows[0].id_layanan,
                   harga_snapshot: rows[0].harga_snapshot, berat: rows.reduce((s, r) => s + r.jumlah, 0), satuan: satuan.length === 1 ? satuan[0] : 'unit' }
    };
}
const tulisItem = async (nota, rows) => {
    await run("DELETE FROM order_item WHERE no_nota=?", [nota]);
    for (const r of rows) await run("INSERT INTO order_item (no_nota,id_layanan,nama_layanan,harga_snapshot,jumlah,satuan,subtotal) VALUES (?,?,?,?,?,?,?)",
        [nota, r.id_layanan, r.nama_layanan, r.harga_snapshot, r.jumlah, r.satuan, r.subtotal]);
};
const dibayarOrder = async (nota) => (await get("SELECT COALESCE(SUM(jumlah),0) s FROM pembayaran WHERE no_nota=?", [nota])).s;
const ambilOrder = async (nota) => {
    const o = await get(`${SQL_ORDER} WHERE o.no_nota = ?`, [nota]);
    return o ? perkaya(o) : null;
};
function cekMetode(m) { return METODE_BAYAR.includes(m) ? m : 'Tunai'; }

app.get('/api/orders', auth, async (req, res) => {
    const w = [], p = [];
    if (req.query.tanggal) { w.push('o.tanggal_masuk = ?'); p.push(req.query.tanggal); }
    if (req.query.bulan) { w.push('o.tanggal_masuk LIKE ?'); p.push(req.query.bulan + '%'); }
    if (req.query.status) { w.push('o.status = ?'); p.push(req.query.status); }
    res.json((await all(`${SQL_ORDER} ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY o.rowid DESC`, p)).map(perkaya));
});
app.get('/api/orders/:no_nota', auth, async (req, res) => {
    const o = await ambilOrder(req.params.no_nota);
    if (!o) return err(res, 'Order tidak ditemukan', 404);
    o.items = await all("SELECT * FROM order_item WHERE no_nota=? ORDER BY id", [o.no_nota]);
    o.pembayaran = await all("SELECT * FROM pembayaran WHERE no_nota=? ORDER BY id", [o.no_nota]);
    res.json(o);
});

app.post('/api/orders', auth, async (req, res) => {
    const b = req.body || {};
    let h;
    try { h = await hitungOrder(b); } catch (e) { return err(res, e.message); }

    let idPlg = b.id_pelanggan;
    let plg = idPlg ? await get("SELECT * FROM pelanggan WHERE id=?", [idPlg]) : null;
    if (!plg) {
        const nama = String(b.nama_pelanggan || '').trim();
        if (!nama) return err(res, 'Pelanggan wajib dipilih!');
        idPlg = await idPelangganBaru();
        await run("INSERT INTO pelanggan VALUES (?,?,?,?)", [idPlg, nama, String(b.wa_pelanggan || '-').trim() || '-', hariIni()]);
    }
    const t = hariIni();
    const tglMasuk = /^\d{4}-\d{2}-\d{2}$/.test(b.tanggal_masuk || '') ? b.tanggal_masuk : t;
    const estimasi = /^\d{4}-\d{2}-\d{2}$/.test(b.estimasi_selesai || '') ? b.estimasi_selesai : tglMasuk;
    if (estimasi < tglMasuk) return err(res, 'Estimasi selesai tidak boleh sebelum tanggal masuk!');

    const bayar = parseFloat((b.bayar || {}).jumlah) || 0;
    if (bayar < 0) return err(res, 'Jumlah pembayaran tidak valid!');
    if (bayar > h.total) return err(res, 'Pembayaran melebihi total tagihan!');

    const ymd = t.replace(/-/g, '');
    let n = (await get("SELECT COUNT(*) c FROM orders WHERE no_nota LIKE ?", [`NOTA-${ymd}-%`])).c;
    let nota;
    do { n++; nota = `NOTA-${ymd}-${String(n).padStart(3, '0')}`; } while (await get("SELECT 1 x FROM orders WHERE no_nota=?", [nota]));

    const r = h.ringkas;
    await run(`INSERT INTO orders (no_nota, id_pelanggan, id_layanan, nama_layanan, harga_snapshot, berat, parfum, biaya_parfum_snapshot,
               diskon_persen, total_bayar, tanggal_masuk, estimasi_selesai, catatan, kasir, status, satuan, notif_wa)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,
        [nota, idPlg, r.id_layanan, r.nama_layanan, r.harga_snapshot, r.berat, h.namaPrf, h.biayaPrf, h.diskon, h.total,
         tglMasuk, estimasi, String(b.catatan || '-').trim() || '-', req.user.nama, 'Proses Cuci', r.satuan]);
    await tulisItem(nota, h.rows);
    if (bayar > 0) await run("INSERT INTO pembayaran (no_nota,tanggal,waktu,jumlah,metode,kasir,catatan) VALUES (?,?,?,?,?,?,?)",
        [nota, t, jamSekarang(), bayar, cekMetode((b.bayar || {}).metode), req.user.nama, bayar >= h.total ? 'Pelunasan' : 'DP']);
    res.status(201).json({ message: 'Order berhasil disimpan!', no_nota: nota, total_bayar: h.total, dibayar: bayar, sisa: h.total - bayar });
});

app.put('/api/orders/:no_nota', auth, async (req, res) => {
    const o = await ambilOrder(req.params.no_nota);
    if (!o) return err(res, 'Order tidak ditemukan', 404);
    if (['Diambil', 'Batal'].includes(o.status)) return err(res, `Order berstatus "${o.status}" tidak bisa diedit.`, 409);
    const b = req.body || {};
    const itemLama = await all("SELECT * FROM order_item WHERE no_nota=?", [o.no_nota]);
    let h;
    try { h = await hitungOrder({ ...b, parfum_lama: { nama: o.parfum, biaya: o.biaya_parfum_snapshot } }, itemLama); }
    catch (e) { return err(res, e.message); }
    if (h.total < o.dibayar) return err(res, `Total baru (${h.total}) lebih kecil dari yang sudah dibayar (${o.dibayar}). Batalkan order dan buat ulang bila perlu.`);
    const estimasi = /^\d{4}-\d{2}-\d{2}$/.test(b.estimasi_selesai || '') ? b.estimasi_selesai : o.estimasi_selesai;
    if (estimasi < o.tanggal_masuk) return err(res, 'Estimasi selesai tidak boleh sebelum tanggal masuk!');
    const r = h.ringkas;
    await run(`UPDATE orders SET id_layanan=?, nama_layanan=?, harga_snapshot=?, berat=?, satuan=?, parfum=?, biaya_parfum_snapshot=?,
               diskon_persen=?, total_bayar=?, estimasi_selesai=?, catatan=? WHERE no_nota=?`,
        [r.id_layanan, r.nama_layanan, r.harga_snapshot, r.berat, r.satuan, h.namaPrf, h.biayaPrf, h.diskon, h.total, estimasi,
         String(b.catatan || '-').trim() || '-', o.no_nota]);
    await tulisItem(o.no_nota, h.rows);
    await catat(req.user.nama, 'EDIT ORDER', `${o.no_nota}: total ${o.total_bayar} → ${h.total}`);
    res.json({ message: 'Order diperbarui', no_nota: o.no_nota, total_bayar: h.total, sisa: h.total - o.dibayar });
});

app.post('/api/orders/:no_nota/batal', auth, async (req, res) => {
    const o = await ambilOrder(req.params.no_nota);
    if (!o) return err(res, 'Order tidak ditemukan', 404);
    if (o.status === 'Batal') return err(res, 'Order sudah dibatalkan.', 409);
    if (o.status === 'Diambil') return err(res, 'Order yang sudah diambil tidak bisa dibatalkan.', 409);
    const alasan = String((req.body || {}).alasan || '').trim();
    if (alasan.length < 3) return err(res, 'Alasan pembatalan wajib diisi!');
    if (o.dibayar > 0) await run("INSERT INTO pembayaran (no_nota,tanggal,waktu,jumlah,metode,kasir,catatan) VALUES (?,?,?,?,?,?,?)",
        [o.no_nota, hariIni(), jamSekarang(), -o.dibayar, 'Tunai', req.user.nama, 'Refund pembatalan: ' + alasan]);
    await run("UPDATE orders SET status='Batal', alasan_batal=? WHERE no_nota=?", [alasan, o.no_nota]);
    await catat(req.user.nama, 'BATAL ORDER', `${o.no_nota} (${o.total_bayar}), refund ${o.dibayar}. Alasan: ${alasan}`);
    res.json({ message: o.dibayar > 0 ? `Order dibatalkan. Kembalikan uang ${o.dibayar} ke pelanggan.` : 'Order dibatalkan.', refund: o.dibayar });
});

app.post('/api/orders/:no_nota/bayar', auth, async (req, res) => {
    const o = await ambilOrder(req.params.no_nota);
    if (!o) return err(res, 'Order tidak ditemukan', 404);
    if (o.status === 'Batal') return err(res, 'Order sudah dibatalkan.', 409);
    const jumlah = parseFloat((req.body || {}).jumlah);
    if (!(jumlah > 0)) return err(res, 'Jumlah pembayaran harus lebih dari 0!');
    if (jumlah > o.sisa) return err(res, `Pembayaran melebihi sisa tagihan (${o.sisa}).`);
    await run("INSERT INTO pembayaran (no_nota,tanggal,waktu,jumlah,metode,kasir,catatan) VALUES (?,?,?,?,?,?,?)",
        [o.no_nota, hariIni(), jamSekarang(), jumlah, cekMetode(req.body.metode), req.user.nama, jumlah >= o.sisa ? 'Pelunasan' : 'Cicilan']);
    res.status(201).json({ message: jumlah >= o.sisa ? 'Lunas!' : 'Pembayaran tercatat.', sisa: o.sisa - jumlah });
});

app.put('/api/orders/:no_nota/status', auth, async (req, res) => {
    const { status, paksa } = req.body || {};
    if (!STATUS_ORDER.includes(status)) return err(res, 'Status tidak valid!');
    const o = await ambilOrder(req.params.no_nota);
    if (!o) return err(res, 'Order tidak ditemukan', 404);
    if (o.status === 'Batal') return err(res, 'Order sudah dibatalkan.', 409);
    if (status === 'Diambil' && o.sisa > 0 && !paksa) return err(res, `Masih ada sisa tagihan Rp ${o.sisa.toLocaleString('id-ID')}.`, 409, { kode: 'BELUM_LUNAS', sisa: o.sisa });
    await run("UPDATE orders SET status=?, notif_wa = CASE WHEN ?='Selesai' THEN notif_wa ELSE 0 END WHERE no_nota=?", [status, status, o.no_nota]);
    if (status === 'Diambil' && o.sisa > 0) await catat(req.user.nama, 'DIAMBIL BELUM LUNAS', `${o.no_nota}, sisa ${o.sisa}`);
    res.json({ message: 'OK' });
});
app.put('/api/orders/:no_nota/notif', auth, async (req, res) => {
    await run("UPDATE orders SET notif_wa=1 WHERE no_nota=?", [req.params.no_nota]);
    res.json({ message: 'OK' });
});

/* ---------- Dashboard ---------- */
app.get('/api/dashboard', auth, async (req, res) => {
    const t = hariIni();
    const a = await get("SELECT COUNT(*) n FROM orders WHERE tanggal_masuk=? AND status<>'Batal'", [t]);
    const m = await get("SELECT COALESCE(SUM(jumlah),0) s FROM pembayaran WHERE tanggal=?", [t]);
    const k = await get("SELECT COALESCE(SUM(nominal),0) s FROM pengeluaran WHERE tanggal=?", [t]);
    const d = await get("SELECT COUNT(*) n FROM orders WHERE status='Proses Cuci'");
    const s = await get("SELECT COUNT(*) n FROM orders WHERE status='Selesai'");
    const u = await get(`SELECT COUNT(*) n, COALESCE(SUM(o.total_bayar - COALESCE(p.s,0)),0) s FROM orders o
        LEFT JOIN (SELECT no_nota, SUM(jumlah) s FROM pembayaran GROUP BY no_nota) p ON p.no_nota = o.no_nota
        WHERE o.status <> 'Batal' AND o.total_bayar > COALESCE(p.s,0)`);
    const antrean = await all(`SELECT o.no_nota, o.nama_layanan, o.berat, o.satuan, o.notif_wa, p.nama AS nama_pelanggan, p.wa AS wa_pelanggan
                               FROM orders o LEFT JOIN pelanggan p ON o.id_pelanggan = p.id WHERE o.status='Selesai' ORDER BY o.rowid DESC`);
    res.json({ tanggal: t, order_hari_ini: a.n, pendapatan_hari_ini: m.s, pengeluaran_hari_ini: k.s, diproses: d.n, siap_diambil: s.n,
               piutang_total: u.s, piutang_jumlah: u.n, antrean_wa: antrean });
});

/* ---------- Karyawan ---------- */
app.get('/api/karyawan', auth, async (req, res) => {
    const rows = await all("SELECT id, nama, shift, status FROM master_karyawan WHERE status='Aktif' ORDER BY id");
    res.json(rows.map(r => ({ ...r, karyawanid: kodeKaryawan(r.id) })));
});
app.post('/api/karyawan', auth, ownerOnly, async (req, res) => {
    const nama = String((req.body || {}).nama || '').trim();
    const shift = Object.keys(SHIFT_MULAI).includes((req.body || {}).shift) ? req.body.shift : 'Pagi';
    if (!nama) return err(res, 'Nama karyawan wajib diisi!');
    await run("INSERT INTO master_karyawan (nama, shift, pin) VALUES (?,?,?)", [nama, shift, hashPin('1234')]);
    res.status(201).json({ message: 'Karyawan ditambahkan dengan PIN default 1234.' });
});
app.put('/api/karyawan/:id/pin', auth, ownerOnly, async (req, res) => {
    if (!pinValid((req.body || {}).pin)) return err(res, 'PIN minimal 4 angka!');
    const r = await run("UPDATE master_karyawan SET pin=? WHERE id=?", [hashPin(req.body.pin), req.params.id]);
    if (!r.changes) return err(res, 'Karyawan tidak ditemukan', 404);
    await run("DELETE FROM sesi WHERE karyawan_id=? AND role='kasir'", [req.params.id]);
    res.json({ message: 'PIN berhasil diperbarui!' });
});
app.delete('/api/karyawan/:id', auth, ownerOnly, async (req, res) => {
    const sisa = await get("SELECT COUNT(*) c FROM master_karyawan WHERE status='Aktif'");
    if (sisa.c <= 1) return err(res, 'Minimal harus ada 1 karyawan aktif!');
    await run("UPDATE master_karyawan SET status='Resign' WHERE id=?", [req.params.id]);
    await run("DELETE FROM sesi WHERE karyawan_id=?", [req.params.id]);
    res.json({ message: 'Karyawan ditandai resign.' });
});

/* ---------- Absensi ---------- */
app.get('/api/absensi', auth, async (req, res) => {
    const w = req.query.tanggal ? 'WHERE tanggal=?' : '';
    res.json(await all(`SELECT * FROM absensi ${w} ORDER BY id DESC`, req.query.tanggal ? [req.query.tanggal] : []));
});
async function karyawanAktif(id) { return get("SELECT * FROM master_karyawan WHERE id=? AND status='Aktif'", [id]); }
app.post('/api/absensi/masuk', auth, async (req, res) => {
    const k = await karyawanAktif((req.body || {}).karyawan_id);
    if (!k) return err(res, 'Karyawan tidak ditemukan!', 404);
    const m = await catatMasuk(k);
    if (m.sudah) return err(res, 'Sudah absen hari ini!');
    res.status(201).json({ message: `Absen masuk ${k.nama} tercatat pukul ${m.row.jam_masuk}.`, jam_masuk: m.row.jam_masuk });
});
app.post('/api/absensi/izin', auth, async (req, res) => {
    const k = await karyawanAktif((req.body || {}).karyawan_id);
    if (!k) return err(res, 'Karyawan tidak ditemukan!', 404);
    const ket = ['Izin', 'Sakit'].includes(req.body.keterangan) ? req.body.keterangan : 'Izin';
    if (await get("SELECT 1 x FROM absensi WHERE karyawan_id=? AND tanggal=?", [String(k.id), hariIni()])) return err(res, 'Sudah ada catatan absensi hari ini!');
    await run("INSERT INTO absensi (karyawan_id, nama, shift, tanggal, keterangan) VALUES (?,?,?,?,?)", [String(k.id), k.nama, k.shift, hariIni(), ket]);
    res.status(201).json({ message: `${k.nama} dicatat ${ket}.` });
});
app.put('/api/absensi/pulang', auth, async (req, res) => {
    const r = await run("UPDATE absensi SET jam_pulang=? WHERE karyawan_id=? AND tanggal=? AND jam_masuk IS NOT NULL AND jam_pulang IS NULL",
        [jamSekarang(), String((req.body || {}).karyawan_id), hariIni()]);
    if (!r.changes) return err(res, 'Belum absen masuk hari ini, atau sudah absen pulang.');
    res.json({ message: 'Absen pulang tercatat.' });
});

/* ---------- Pengeluaran ---------- */
app.get('/api/pengeluaran', auth, async (req, res) => {
    const w = req.query.bulan ? 'WHERE tanggal LIKE ?' : '';
    res.json(await all(`SELECT * FROM pengeluaran ${w} ORDER BY tanggal DESC, id DESC`, req.query.bulan ? [req.query.bulan + '%'] : []));
});
app.post('/api/pengeluaran', auth, async (req, res) => {
    const b = req.body || {};
    const nominal = parseFloat(b.nominal);
    if (!String(b.keterangan || '').trim()) return err(res, 'Keterangan wajib diisi!');
    if (!(nominal > 0)) return err(res, 'Nominal harus lebih dari 0!');
    const tgl = /^\d{4}-\d{2}-\d{2}$/.test(b.tanggal || '') ? b.tanggal : hariIni();
    await run("INSERT INTO pengeluaran (tanggal, keterangan, nominal, pencatat) VALUES (?,?,?,?)", [tgl, b.keterangan.trim(), nominal, req.user.nama]);
    res.status(201).json({ message: 'Pengeluaran tersimpan!' });
});

async function bolehUbahKas(req, tanggal) {
    // Setelah kas suatu tanggal ditutup, perubahan hanya boleh oleh Owner
    if (!(await get("SELECT 1 x FROM tutup_kas WHERE tanggal=?", [tanggal]))) return true;
    return adalahOwner(req);
}
const MSG_KAS_TERKUNCI = 'Kas tanggal tersebut sudah ditutup. Buka menu Owner (masukkan PIN Owner) lalu coba lagi.';
app.put('/api/pengeluaran/:id', auth, async (req, res) => {
    const row = await get("SELECT * FROM pengeluaran WHERE id=?", [req.params.id]);
    if (!row) return err(res, 'Data tidak ditemukan', 404);
    const b = req.body || {};
    const nominal = parseFloat(b.nominal);
    const tgl = /^\d{4}-\d{2}-\d{2}$/.test(b.tanggal || '') ? b.tanggal : row.tanggal;
    if (!String(b.keterangan || '').trim()) return err(res, 'Keterangan wajib diisi!');
    if (!(nominal > 0)) return err(res, 'Nominal harus lebih dari 0!');
    if (!(await bolehUbahKas(req, row.tanggal)) || !(await bolehUbahKas(req, tgl))) return err(res, MSG_KAS_TERKUNCI, 403);
    await run("UPDATE pengeluaran SET keterangan=?, nominal=?, tanggal=? WHERE id=?", [b.keterangan.trim(), nominal, tgl, row.id]);
    await catat(req.user.nama, 'EDIT PENGELUARAN', `#${row.id}: "${row.keterangan}" ${row.nominal} → "${b.keterangan.trim()}" ${nominal}`);
    res.json({ message: 'Pengeluaran diperbarui' });
});
app.delete('/api/pengeluaran/:id', auth, async (req, res) => {
    const row = await get("SELECT * FROM pengeluaran WHERE id=?", [req.params.id]);
    if (!row) return err(res, 'Data tidak ditemukan', 404);
    if (!(await bolehUbahKas(req, row.tanggal))) return err(res, MSG_KAS_TERKUNCI, 403);
    await run("DELETE FROM pengeluaran WHERE id=?", [row.id]);
    await catat(req.user.nama, 'HAPUS PENGELUARAN', `#${row.id}: "${row.keterangan}" ${row.nominal} (${row.tanggal})`);
    res.json({ message: 'Pengeluaran dihapus' });
});

/* ---------- Stok barang & gudang ---------- */
app.get('/api/stok-barang', auth, async (req, res) => res.json(await all("SELECT * FROM stok_barang ORDER BY id")));
app.post('/api/stok-barang', auth, async (req, res) => {
    const b = req.body || {};
    const stok = parseFloat(b.stok), min = b.batas_min === '' || b.batas_min == null ? 5 : parseFloat(b.batas_min);
    if (!String(b.nama_barang || '').trim() || !(stok >= 0) || !(min >= 0)) return err(res, 'Nama barang, stok, dan batas minimum wajib diisi dengan benar!');
    await run("INSERT INTO stok_barang (nama_barang, stok, satuan, batas_min) VALUES (?,?,?,?)", [b.nama_barang.trim(), stok, String(b.satuan || 'pcs').trim(), min]);
    res.status(201).json({ message: 'Barang ditambahkan' });
});
app.put('/api/stok-barang/:id', auth, async (req, res) => {
    const stok = parseFloat((req.body || {}).stok);
    if (!(stok >= 0)) return err(res, 'Stok harus berupa angka 0 atau lebih!');
    const r = await run("UPDATE stok_barang SET stok=? WHERE id=?", [stok, req.params.id]);
    if (!r.changes) return err(res, 'Barang tidak ditemukan', 404);
    res.json({ message: 'OK' });
});
app.get('/api/stok-gudang', auth, async (req, res) => res.json(await all("SELECT * FROM stok_gudang ORDER BY id")));
app.post('/api/stok-gudang', auth, async (req, res) => {
    const b = req.body || {};
    const jumlah = parseInt(b.jumlah, 10);
    if (!String(b.kode_aset || '').trim() || !String(b.nama_peralatan || '').trim() || !(jumlah >= 0)) return err(res, 'Kode, nama, dan jumlah wajib diisi dengan benar!');
    await run("INSERT INTO stok_gudang (kode_aset, nama_peralatan, jumlah, kondisi) VALUES (?,?,?, 'Normal')", [b.kode_aset.trim(), b.nama_peralatan.trim(), jumlah]);
    res.status(201).json({ message: 'Aset ditambahkan' });
});
app.put('/api/stok-gudang/:id/kondisi', auth, async (req, res) => {
    if (!['Normal', 'Servis', 'Rusak'].includes((req.body || {}).kondisi)) return err(res, 'Kondisi tidak valid!');
    const r = await run("UPDATE stok_gudang SET kondisi=? WHERE id=?", [req.body.kondisi, req.params.id]);
    if (!r.changes) return err(res, 'Aset tidak ditemukan', 404);
    res.json({ message: 'OK' });
});

/* ---------- Tutup kas (angka dihitung server) ---------- */
async function rekapKas(t) {
    // Uang di laci = pembayaran TUNAI yang diterima hari ini (DP/pelunasan, termasuk refund bernilai minus) - pengeluaran
    const m = await get("SELECT COALESCE(SUM(jumlah),0) s FROM pembayaran WHERE tanggal=? AND metode='Tunai'", [t]);
    const nt = await get("SELECT COALESCE(SUM(jumlah),0) s FROM pembayaran WHERE tanggal=? AND metode<>'Tunai'", [t]);
    const k = await get("SELECT COALESCE(SUM(nominal),0) s FROM pengeluaran WHERE tanggal=?", [t]);
    const sudah = await get("SELECT * FROM tutup_kas WHERE tanggal=? ORDER BY id DESC LIMIT 1", [t]);
    return { tanggal: t, pemasukan: m.s, non_tunai: nt.s, pengeluaran: k.s, seharusnya: m.s - k.s, sudah_ditutup: !!sudah, penutupan: sudah || null };
}
app.get('/api/tutup-kas/rekap', auth, async (req, res) => res.json(await rekapKas(hariIni())));
app.get('/api/tutup-kas', auth, async (req, res) => res.json(await all("SELECT * FROM tutup_kas ORDER BY id DESC LIMIT 30")));
app.post('/api/tutup-kas', auth, async (req, res) => {
    const fisik = parseFloat((req.body || {}).uang_fisik);
    if (!(fisik >= 0)) return err(res, 'Uang fisik harus berupa angka!');
    const r = await rekapKas(hariIni());
    if (r.sudah_ditutup) return err(res, 'Kas hari ini sudah ditutup.', 409);
    const selisih = fisik - r.seharusnya;
    await run("INSERT INTO tutup_kas (tanggal, total_pemasukan, total_pengeluaran, uang_seharusnya, uang_fisik, selisih, kasir, waktu_tutup) VALUES (?,?,?,?,?,?,?,?)",
        [r.tanggal, r.pemasukan, r.pengeluaran, r.seharusnya, fisik, selisih, req.user.nama, jamSekarang()]);
    backupOtomatis().catch(() => {});
    res.status(201).json({ message: 'Tutup kas terkunci', selisih });
});

/* ---------- Laporan owner (data nyata) ---------- */
app.get('/api/laporan/owner', auth, ownerOnly, async (req, res) => {
    const hari = [];
    for (let i = 6; i >= 0; i--) hari.push(new Date(Date.now() - i * 86400000).toLocaleDateString('en-CA', { timeZone: TZ }));
    const tren = [];
    for (const t of hari) {
        const r = await get("SELECT COALESCE(SUM(total_bayar),0) s, COUNT(*) n FROM orders WHERE tanggal_masuk=? AND status<>'Batal'", [t]);
        tren.push({ tanggal: t, total: r.s, jumlah: r.n });
    }
    const parfum = await all("SELECT COALESCE(NULLIF(parfum,''),'-') AS nama, COUNT(*) AS jumlah FROM orders WHERE status<>'Batal' GROUP BY 1 ORDER BY jumlah DESC");

    const bulan = hariIni().slice(0, 7);
    const hariKe = parseInt(hariIni().slice(8, 10), 10);
    let hariKerja = 0;
    for (let d = 1; d <= hariKe; d++) if (new Date(`${bulan}-${String(d).padStart(2, '0')}T12:00:00Z`).getUTCDay() !== 0) hariKerja++;
    hariKerja = Math.max(1, hariKerja);
    const kar = await all("SELECT id, nama, shift FROM master_karyawan WHERE status='Aktif' ORDER BY id");
    const absensi = [];
    for (const k of kar) {
        const rows = await all("SELECT keterangan, COUNT(*) n FROM absensi WHERE karyawan_id=? AND tanggal LIKE ? GROUP BY keterangan", [String(k.id), bulan + '%']);
        const c = Object.fromEntries(rows.map(r => [r.keterangan, r.n]));
        const hadir = (c.Hadir || 0) + (c.Terlambat || 0);
        absensi.push({ nama: k.nama, shift: k.shift, hadir, terlambat: c.Terlambat || 0, izin: (c.Izin || 0) + (c.Sakit || 0),
                       persen: Math.min(100, Math.round(hadir / hariKerja * 100)) });
    }
    const m = await get("SELECT COALESCE(SUM(total_bayar),0) s FROM orders WHERE tanggal_masuk LIKE ? AND status<>'Batal'", [bulan + '%']);
    const k = await get("SELECT COALESCE(SUM(nominal),0) s FROM pengeluaran WHERE tanggal LIKE ?", [bulan + '%']);
    res.json({ bulan, hari_kerja: hariKerja, tren, parfum, absensi, pemasukan_bulan: m.s, pengeluaran_bulan: k.s });
});

/* ---------- Log aktivitas (owner) ---------- */
app.get('/api/log', auth, ownerOnly, async (req, res) => res.json(await all("SELECT * FROM log_aktivitas ORDER BY id DESC LIMIT 100")));

/* ---------- Backup & restore (owner) ---------- */
const TABEL_BACKUP = ['pelanggan', 'layanan', 'parfum', 'orders', 'order_item', 'pembayaran', 'absensi', 'master_karyawan', 'pengeluaran', 'stok_barang', 'stok_gudang', 'tutup_kas', 'pengaturan', 'log_aktivitas'];

async function dumpSemua() {
    const data = {};
    for (const t of TABEL_BACKUP) data[t] = await all(`SELECT * FROM ${t}`);
    return { aplikasi: 'nada-laundry', versi: 3, dibuat: new Date().toISOString(), data };
}
// Cadangan otomatis: satu file per hari di folder "backups", 30 hari terakhir disimpan
async function backupOtomatis() {
    fs.mkdirSync(DIR_BACKUP, { recursive: true });
    const nama = `backup-${hariIni()}.json`;
    fs.writeFileSync(path.join(DIR_BACKUP, nama), JSON.stringify(await dumpSemua()));
    const files = fs.readdirSync(DIR_BACKUP).filter(n => NAMA_BACKUP.test(n)).sort();
    while (files.length > 30) fs.unlinkSync(path.join(DIR_BACKUP, files.shift()));
    return nama;
}
app.get('/api/backup', auth, ownerOnly, async (req, res) => res.json(await dumpSemua()));
app.get('/api/backup/otomatis', auth, ownerOnly, (req, res) => {
    if (!fs.existsSync(DIR_BACKUP)) return res.json([]);
    res.json(fs.readdirSync(DIR_BACKUP).filter(n => NAMA_BACKUP.test(n)).sort().reverse()
        .map(n => ({ nama: n, ukuran: fs.statSync(path.join(DIR_BACKUP, n)).size })));
});
app.post('/api/backup/sekarang', auth, ownerOnly, async (req, res) => res.json({ message: 'Cadangan dibuat: ' + await backupOtomatis() }));
app.get('/api/backup/otomatis/:nama', auth, ownerOnly, (req, res) => {
    if (!NAMA_BACKUP.test(req.params.nama)) return err(res, 'Nama file tidak valid');
    const f = path.join(DIR_BACKUP, req.params.nama);
    if (!fs.existsSync(f)) return err(res, 'File tidak ditemukan', 404);
    res.type('application/json').send(fs.readFileSync(f));
});

app.post('/api/restore', auth, ownerOnly, async (req, res) => {
    const body = req.body || {};
    const data = body.data || body; // terima juga format backup lama {orders, pengeluaran}
    const tabel = TABEL_BACKUP.filter(t => Array.isArray(data[t]));
    if (!tabel.length) return err(res, 'File backup tidak dikenali.');
    await run('BEGIN');
    try {
        for (const t of tabel) {
            const cols = (await all(`PRAGMA table_info(${t})`)).map(c => c.name);
            await run(`DELETE FROM ${t}`);
            for (const row of data[t]) {
                const ks = Object.keys(row).filter(k => cols.includes(k));
                if (!ks.length) continue;
                await run(`INSERT INTO ${t} (${ks.join(',')}) VALUES (${ks.map(() => '?').join(',')})`, ks.map(k => row[k]));
            }
        }
        // Backup versi lama tidak punya item/pembayaran: buatkan agar order tetap konsisten
        if (tabel.includes('orders') && !tabel.includes('order_item')) { await run("DELETE FROM order_item"); await buatItemLama(); }
        if (tabel.includes('orders') && !tabel.includes('pembayaran')) { await run("DELETE FROM pembayaran"); await buatPembayaranLama(); }
        await run('COMMIT');
        await catat(req.user.nama, 'RESTORE', tabel.join(', '));
        res.json({ message: `Data dipulihkan: ${tabel.join(', ')}` });
    } catch (e) {
        await run('ROLLBACK').catch(() => {});
        err(res, 'Restore gagal, data lama tetap aman: ' + e.message, 500);
    }
});

/* ---------- 404 & error ---------- */
app.use('/api', (req, res) => err(res, 'Endpoint tidak ditemukan', 404));
app.use((e, req, res, next) => {
    console.error(e);
    err(res, e.type === 'entity.parse.failed' ? 'Format data tidak valid' : 'Terjadi kesalahan di server', e.status || 500);
});

init().then(() => {
    setInterval(() => run("DELETE FROM sesi WHERE expires < ?", [Date.now()]).catch(() => {}), 3600e3);
    backupOtomatis().catch(e => console.warn('[peringatan] backup otomatis gagal:', e.message));
    setInterval(() => backupOtomatis().catch(() => {}), 3600e3);
    app.listen(PORT, () => console.log(`Server berjalan di http://localhost:${PORT}  (backup otomatis: ${DIR_BACKUP})`));
}).catch(e => { console.error('Gagal inisialisasi database:', e); process.exit(1); });
