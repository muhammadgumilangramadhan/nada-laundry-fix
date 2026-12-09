/* =========================================================
   Nada Laundry - library bersama frontend
   Dimuat di <head> semua halaman: <script src="script.js"></script>
   Menyediakan: App.api, sidebar otomatis, sesi/login guard,
   akses owner, toast, modal form, indikator koneksi server.
   ========================================================= */
(function () {
    'use strict';

    // Jika halaman dibuka lewat file://, arahkan API ke server lokal
    const BASE = location.protocol === 'file:' ? 'http://localhost:3000' : '';
    const S = localStorage;
    const isLogin = /(^|\/)(index\.html)?$/.test(location.pathname);

    if (!isLogin && !S.getItem('token')) location.replace('index.html');

    /* ---------- Helper umum ---------- */
    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const rp = n => 'Rp ' + (Number(n) || 0).toLocaleString('id-ID');
    const pad = n => String(n).padStart(2, '0');
    const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const BLN = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    const fmtTgl = s => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || ''); return m ? `${m[3]} ${BLN[+m[2] - 1]} ${m[1]}` : (s || '-'); };
    const waLink = (no, teks) => {
        let n = String(no || '').replace(/\D/g, '');
        if (n.startsWith('0')) n = '62' + n.slice(1); else if (n.startsWith('8')) n = '62' + n;
        return `https://wa.me/${n}?text=${encodeURIComponent(teks)}`;
    };

    /* ---------- Toast ---------- */
    function toast(msg, type) {
        let box = document.getElementById('toast-box');
        if (!box) { box = document.createElement('div'); box.id = 'toast-box'; document.body.appendChild(box); }
        const t = document.createElement('div');
        t.className = 'toast ' + (type || 'info');
        t.textContent = msg;
        box.appendChild(t);
        setTimeout(() => t.remove(), 3800);
    }

    /* ---------- Indikator koneksi ke server ---------- */
    let online = true;
    function setOnline(v) {
        if (v === online) return;
        online = v;
        let b = document.getElementById('conn-banner');
        if (!v) {
            if (!b) { b = document.createElement('div'); b.id = 'conn-banner'; document.body.appendChild(b); }
            b.textContent = '⚠️ Terputus dari server. Pastikan server berjalan (node server.js). Mencoba menyambung kembali...';
        } else if (b) { b.remove(); toast('Terhubung kembali ke server', 'success'); }
    }
    function startPing() {
        setInterval(() => {
            fetch(BASE + '/api/health', { cache: 'no-store' }).then(r => setOnline(r.ok)).catch(() => setOnline(false));
        }, 8000);
    }

    /* ---------- Pemanggil API (token otomatis, error terbaca jelas) ---------- */
    async function api(path, opt) {
        opt = opt || {};
        const headers = {};
        if (opt.body !== undefined) headers['Content-Type'] = 'application/json';
        const tk = S.getItem('token');
        if (tk) headers['Authorization'] = 'Bearer ' + tk;
        const ot = sessionStorage.getItem('ownerToken');
        if (ot) headers['X-Owner-Token'] = ot;

        let res;
        try {
            res = await fetch(BASE + '/api' + path, {
                method: opt.method || 'GET', headers,
                body: opt.body !== undefined ? JSON.stringify(opt.body) : undefined
            });
        } catch (e) {
            setOnline(false);
            throw new Error('Tidak dapat terhubung ke server. Pastikan server berjalan.');
        }
        setOnline(true);
        let data = null;
        try { data = await res.json(); } catch (e) { /* bukan JSON */ }

        if (!res.ok) {
            const msg = (data && (data.message || data.error)) || ('Kesalahan server (' + res.status + ')');
            if (res.status === 401 && !isLogin && path !== '/login') {
                if (data && data.owner) {
                    sessionStorage.removeItem('ownerToken');
                    toast(msg, 'error');
                    setTimeout(() => location.replace('dashboard.html'), 800);
                } else {
                    S.clear(); sessionStorage.clear();
                    location.replace('index.html?expired=1');
                }
            }
            const e = new Error(msg); e.status = res.status; throw e;
        }
        return data;
    }

    /* ---------- Modal form (pengganti prompt) ---------- */
    function form(title, fields, okText) {
        return new Promise(resolve => {
            const ov = document.createElement('div');
            ov.className = 'modal-overlay';
            ov.innerHTML = `<div class="modal"><h3>${esc(title)}</h3><form>${fields.map(f => `
                <div class="input-group"><label>${esc(f.label)}</label>${f.type === 'select'
                    ? `<select name="${f.name}">${f.options.map(o => `<option value="${esc(o)}"${o === f.value ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>`
                    : `<input name="${f.name}" type="${f.type || 'text'}" value="${esc(f.value == null ? '' : f.value)}" placeholder="${esc(f.placeholder || '')}"
                        ${f.step ? `step="${f.step}"` : ''} ${f.min != null ? `min="${f.min}"` : ''} ${f.required ? 'required' : ''} autocomplete="off">`}
                </div>`).join('')}
                <div class="modal-actions"><button type="button" class="btn-sm btn-cancel">Batal</button>
                <button type="submit" class="btn-sm btn-primary">${esc(okText || 'Simpan')}</button></div></form></div>`;
            document.body.appendChild(ov);
            const frm = ov.querySelector('form');
            const first = frm.querySelector('input,select'); if (first) first.focus();
            const close = v => { ov.remove(); resolve(v); };
            ov.querySelector('.btn-cancel').onclick = () => close(null);
            ov.addEventListener('mousedown', e => { if (e.target === ov) close(null); });
            frm.onsubmit = e => { e.preventDefault(); close(Object.fromEntries(new FormData(frm).entries())); };
        });
    }

    /* ---------- Akses owner ---------- */
    async function ensureOwner() {
        if (sessionStorage.getItem('ownerToken')) return true;
        const v = await form('Akses Owner', [{ name: 'pin', label: 'Masukkan PIN Owner', type: 'password', required: true }], 'Masuk');
        if (!v) return false;
        try {
            const r = await api('/owner/login', { method: 'POST', body: { pin: v.pin } });
            sessionStorage.setItem('ownerToken', r.token);
            return true;
        } catch (e) { toast(e.message, 'error'); return false; }
    }
    window.cekAksesOwner = async function (halaman) { if (await ensureOwner()) location.href = halaman; };

    /* ---------- Sidebar tunggal (satu sumber untuk semua halaman) ---------- */
    const MENU = [
        ['KASIR', [['dashboard', 'Dashboard'], ['order-baru', 'Order Baru'], ['daftar-order', 'Daftar Order'], ['pelanggan', 'Pelanggan'], ['pengeluaran', 'Pengeluaran'], ['tutup-kas', 'Tutup Kas'], ['absensi', 'Absensi']]],
        ['GUDANG', [['stok-barang', 'Stok Barang'], ['stok-gudang', 'Stok Gudang']]],
        ['OWNER', [['laporan-owner', 'Laporan Owner'], ['analisis-keuntungan', 'Analisis Keuntungan'], ['pengaturan', 'Pengaturan']], true]
    ];
    async function logout() {
        try { await api('/logout', { method: 'POST' }); } catch (e) { /* abaikan */ }
        S.clear(); sessionStorage.clear();
        location.href = 'index.html';
    }
    function buildSidebar() {
        const el = document.querySelector('.sidebar');
        if (!el) return;
        const cur = document.body.dataset.page;
        el.innerHTML = '<div class="brand"><h2>Nada Laundry</h2></div>' +
            MENU.map(g => `<div class="menu-group"><p class="menu-title">${g[0]}</p>${g[1].map(i =>
                `<a href="${i[0]}.html" ${g[2] ? 'data-owner="1"' : ''} class="menu-item${i[0] === cur ? ' active' : ''}">${i[1]}</a>`).join('')}</div>`).join('') +
            `<div class="user-profile"><p><strong>Kasir: <span id="sidebar-kasir">${esc(S.getItem('kasirAktif') || '-')}</span></strong></p>
             <p class="login-time">Masuk <span id="sidebar-waktu">${esc(S.getItem('waktuMasuk') || '-')}</span></p>
             <a href="#" class="btn-logout" id="btn-logout">Keluar (Logout)</a></div>`;
        el.querySelectorAll('a[data-owner="1"]').forEach(a => a.addEventListener('click', async e => {
            e.preventDefault();
            if (await ensureOwner()) location.href = a.getAttribute('href');
        }));
        document.getElementById('btn-logout').addEventListener('click', e => { e.preventDefault(); logout(); });
    }

    /* ---------- Siap pakai: halaman menunggu App.ready ---------- */
    const ready = new Promise(resolve => {
        document.addEventListener('DOMContentLoaded', async () => {
            if (isLogin) return resolve();
            if (!S.getItem('token')) return;
            buildSidebar();
            startPing();
            try { await api('/me'); }
            catch (e) { if (e.status === 401) return; }
            if (document.body.dataset.owner) {
                if (!(await ensureOwner())) { location.replace('dashboard.html'); return; }
                try { await api('/owner/check'); } catch (e) { if (e.status === 401) return; }
            }
            resolve();
        });
    });

    window.App = { api, esc, rp, today, fmtTgl, waLink, toast, form, logout, ready, BASE };
})();
