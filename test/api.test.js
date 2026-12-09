// Jalankan: npm test   (memakai database & folder backup sementara, data asli tidak tersentuh)
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://localhost:${PORT}/api`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'nada-'));
let proc, tk, ot;

async function api(p, { method = 'GET', body, owner = false, token = tk } = {}) {
    const h = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = 'Bearer ' + token;
    if (owner && ot) h['X-Owner-Token'] = ot;
    const r = await fetch(BASE + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json().catch(() => null) };
}

before(async () => {
    proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
        env: { ...process.env, PORT, DB_PATH: path.join(TMP, 't.db'), BACKUP_DIR: path.join(TMP, 'bk') }, stdio: 'pipe'
    });
    for (let i = 0; i < 50; i++) {
        try { if ((await fetch(BASE + '/health')).ok) break; } catch (e) { /* belum siap */ }
        await new Promise(r => setTimeout(r, 200));
    }
    tk = (await api('/login', { method: 'POST', body: { id: 1, pin: '1234' }, token: null })).data.token;
    ot = (await api('/owner/login', { method: 'POST', body: { pin: '000000' } })).data.token;
});
after(() => { proc.kill(); fs.rmSync(TMP, { recursive: true, force: true }); });

test('API terkunci tanpa login & PIN salah ditolak', async () => {
    assert.equal((await api('/orders', { token: null })).status, 401);
    assert.equal((await api('/login', { method: 'POST', body: { id: 1, pin: '0' }, token: null })).status, 401);
    assert.equal((await api('/laporan/owner')).status, 401); // butuh token owner
});

let nota;
test('order banyak layanan: total dihitung server (diskon + parfum), DP tercatat', async () => {
    const r = await api('/orders', { method: 'POST', body: {
        id_pelanggan: 'PLG-001', id_parfum: 'PRF-3', diskon_persen: 10, total_bayar: 1,
        items: [{ id_layanan: 'LYN-1', jumlah: 3 }, { id_layanan: 'LYN-2', jumlah: 2 }],
        bayar: { jumlah: 10000, metode: 'Tunai' } } });
    // (3*7000 + 2*5000 + 2000 parfum) * 0.9 = 29700
    assert.equal(r.status, 201); assert.equal(r.data.total_bayar, 29700); assert.equal(r.data.sisa, 19700);
    nota = r.data.no_nota;
    const o = (await api('/orders/' + nota)).data;
    assert.equal(o.items.length, 2); assert.equal(o.status_bayar, 'DP'); assert.equal(o.pembayaran.length, 1);
});

test('validasi order: layanan kosong, jumlah 0, bayar melebihi total', async () => {
    assert.equal((await api('/orders', { method: 'POST', body: { id_pelanggan: 'PLG-001', items: [] } })).status, 400);
    assert.equal((await api('/orders', { method: 'POST', body: { id_pelanggan: 'PLG-001', items: [{ id_layanan: 'LYN-1', jumlah: 0 }] } })).status, 400);
    assert.equal((await api('/orders', { method: 'POST', body: { id_pelanggan: 'PLG-001', items: [{ id_layanan: 'LYN-2', jumlah: 1 }], bayar: { jumlah: 99999 } } })).status, 400);
});

test('tidak bisa diambil sebelum lunas (kecuali dipaksa), lalu pelunasan', async () => {
    const x = await api(`/orders/${nota}/status`, { method: 'PUT', body: { status: 'Diambil' } });
    assert.equal(x.status, 409); assert.equal(x.data.kode, 'BELUM_LUNAS');
    assert.equal((await api(`/orders/${nota}/bayar`, { method: 'POST', body: { jumlah: 999999 } })).status, 400);
    const b = await api(`/orders/${nota}/bayar`, { method: 'POST', body: { jumlah: 19700, metode: 'QRIS' } });
    assert.equal(b.status, 201); assert.equal(b.data.sisa, 0);
    assert.equal((await api(`/orders/${nota}`)).data.status_bayar, 'Lunas');
});

test('kas: tunai masuk laci, QRIS tidak', async () => {
    const k = (await api('/tutup-kas/rekap')).data;
    assert.equal(k.pemasukan, 10000); assert.equal(k.non_tunai, 19700);
});

test('edit order: hitung ulang, tolak total di bawah yang sudah dibayar', async () => {
    const baru = (await api('/orders', { method: 'POST', body: { id_pelanggan: 'PLG-001', items: [{ id_layanan: 'LYN-2', jumlah: 2 }], bayar: { jumlah: 10000 } } })).data;
    const ok = await api('/orders/' + baru.no_nota, { method: 'PUT', body: { items: [{ id_layanan: 'LYN-2', jumlah: 4 }], id_parfum: '__keep__', diskon_persen: 0 } });
    assert.equal(ok.data.total_bayar, 20000);
    const gagal = await api('/orders/' + baru.no_nota, { method: 'PUT', body: { items: [{ id_layanan: 'LYN-2', jumlah: 1 }], id_parfum: '__keep__' } });
    assert.equal(gagal.status, 400);
});

test('batal order: wajib alasan, refund tercatat minus di kas, tidak dihitung omzet', async () => {
    const baru = (await api('/orders', { method: 'POST', body: { id_pelanggan: 'PLG-002', items: [{ id_layanan: 'LYN-3', jumlah: 1 }], bayar: { jumlah: 9000 } } })).data;
    assert.equal((await api(`/orders/${baru.no_nota}/batal`, { method: 'POST', body: {} })).status, 400);
    const r = await api(`/orders/${baru.no_nota}/batal`, { method: 'POST', body: { alasan: 'Salah input' } });
    assert.equal(r.data.refund, 9000);
    assert.equal((await api(`/orders/${baru.no_nota}`)).data.status_bayar, 'Batal');
    assert.equal((await api(`/orders/${baru.no_nota}/status`, { method: 'PUT', body: { status: 'Selesai' } })).status, 409);
    const log = (await api('/log', { owner: true })).data;
    assert.ok(log.some(l => l.aksi === 'BATAL ORDER'));
});

test('pengeluaran: edit & hapus; terkunci setelah tutup kas kecuali owner', async () => {
    await api('/pengeluaran', { method: 'POST', body: { keterangan: 'Salah ketik', nominal: 5000 } });
    const id = (await api('/pengeluaran')).data[0].id;
    assert.equal((await api('/pengeluaran/' + id, { method: 'PUT', body: { keterangan: 'Deterjen', nominal: 50000 } })).status, 200);
    const rekap = (await api('/tutup-kas/rekap')).data;
    assert.equal(rekap.pengeluaran, 50000);
    assert.equal((await api('/tutup-kas', { method: 'POST', body: { uang_fisik: Math.max(0, rekap.seharusnya) } })).status, 201);
    assert.equal((await api('/tutup-kas', { method: 'POST', body: { uang_fisik: 1 } })).status, 409);
    assert.equal((await api('/pengeluaran/' + id, { method: 'DELETE' })).status, 403);
    assert.equal((await api('/pengeluaran/' + id, { method: 'DELETE', owner: true })).status, 200);
});

test('backup otomatis dibuat, restore memulihkan data', async () => {
    const daftar = (await api('/backup/otomatis', { owner: true })).data;
    assert.ok(daftar.length >= 1);
    const dump = (await api('/backup', { owner: true })).data;
    const jml = (await api('/orders')).data.length;
    await api('/orders', { method: 'POST', body: { id_pelanggan: 'PLG-001', items: [{ id_layanan: 'LYN-2', jumlah: 1 }] } });
    assert.equal((await api('/orders')).data.length, jml + 1);
    assert.equal((await api('/restore', { method: 'POST', body: dump, owner: true })).status, 200);
    assert.equal((await api('/orders')).data.length, jml);
});
