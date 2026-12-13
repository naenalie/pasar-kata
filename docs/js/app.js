import { API_BASE, PAGES_FALLBACK_TO_SIM } from './config.js';
import { connect } from './api.js';

const $ = (id) => document.getElementById(id);
const nf = new Intl.NumberFormat('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (n) => nf.format(n);
const signed = (n) => `${n > 0 ? '+' : ''}${nf.format(n)}%`;
const dir = (n) => (n > 0 ? 'up' : n < 0 ? 'down' : '');
const clock = (t) => new Date(t).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Asia/Jayapura' });
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const MINE_KEY = 'pasar-kata:lembar-saham';

let api;
let current = null;       // word shown in the detail panel
let currentRange = '24h';
const prices = new Map(); // word -> { price, changePct } for the tape

async function main() {
  api = await connect(API_BASE, PAGES_FALLBACK_TO_SIM);
  $('sim-note').hidden = api.mode !== 'simulasi';
  api.subscribe({
    status: setStatus,
    hello: ({ snapshot, orders }) => { renderSnapshot(snapshot); $('feed').replaceChildren(); orders.slice().reverse().forEach((o) => addOrder(o, false)); },
    order: (o) => { addOrder(o, true); for (const f of o.fills) prices.set(f.word, { price: f.price, changePct: f.changePct }); renderTape(); scheduleRefresh(); if (current && o.fills.some((f) => f.word === current)) showWord(current, false); },
    ipo: () => {},
    halt: (h) => toastFeed(`Suspensi: ${h.word.toUpperCase()} naik terlalu cepat dan dibekukan sampai ${clock(h.until)} WIT.`),
    ticks: ({ words, index }) => { for (const w of words) prices.set(w.word, w); renderTape(); renderIndex(index); scheduleRefresh(); },
    close: (r) => { renderClose(r); scheduleRefresh(); },
  });
  refreshAll();
  setInterval(refreshMine, 60_000);
}

function setStatus(s) {
  const dot = $('conn-dot');
  dot.className = 'dot ' + ({ tersambung: 'live', simulasi: 'sim', terputus: 'off' }[s] || '');
  $('conn-text').textContent = { tersambung: 'langsung', simulasi: 'simulasi di browser', terputus: 'terputus', 'menyambung ulang': 'menyambung ulang…' }[s] || s;
}

let refreshTimer;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refreshAll, 1200);
}

async function refreshAll() {
  try {
    const [snap, board, closes] = await Promise.all([api.market(), api.leaderboard(), api.closes()]);
    renderSnapshot(snap);
    renderBoard(board);
    if (closes[0]) renderClose(closes[0]);
  } catch (err) { console.warn(err); }
  refreshMine();
}

function renderIndex(index) {
  $('ihk-value').textContent = money(index.value);
  const c = $('ihk-change');
  c.textContent = signed(index.changePct);
  c.className = 'chg ' + dir(index.changePct);
}

function renderSnapshot(s) {
  renderIndex(s.index);
  rows('gainers', s.gainers, (v) => signed(v.changePct), 'Belum ada yang naik.');
  rows('losers', s.losers, (v) => signed(v.changePct), 'Belum ada yang turun.');
  rows('active', s.active, (v) => `${v.volumeDay}×`, 'Pasar masih sepi.');
  rows('newest', s.newest, (v) => clock(v.firstSeen), 'Belum ada kata.');
  for (const v of [...s.gainers, ...s.losers, ...s.active, ...s.newest]) prices.set(v.word, v);
  renderTape();
}

function rows(id, list, right, empty) {
  const ol = $(id);
  if (!list.length) { ol.innerHTML = `<li class="empty">${esc(empty)}</li>`; return; }
  ol.innerHTML = list.map((v) => `
    <li><button type="button" data-word="${esc(v.word)}">${esc(v.word.toUpperCase())}${v.halted ? ' <span class="halt">⏸</span>' : ''}</button>
    <span>${money(v.price)}</span><span class="${dir(v.changePct)}">${esc(right(v))}</span></li>`).join('');
}

function renderTape() {
  const items = [...prices.entries()].slice(-40);
  const html = items.map(([w, v]) =>
    `<span><b>${esc(w.toUpperCase())}</b> ${money(v.price)} <span class="${dir(v.changePct)}">${signed(v.changePct)}</span></span>`).join('');
  // Two copies so the tape loops without a gap; the second is hidden from screen readers.
  $('tape').innerHTML = `<span class="tape-run">${html}</span><span class="tape-run" aria-hidden="true">${html}</span>`;
}

function addOrder(o, live) {
  const li = document.createElement('li');
  if (live) li.className = 'flash';
  li.innerHTML = `<p class="text"><time>${clock(o.at)}</time>${esc(o.text || '')}</p>
    <div class="chips">${o.fills.map((f) => `<span><b>${esc(f.word.toUpperCase())}</b> ${money(f.price)}
      <span class="${f.halted ? 'halt' : dir(f.moved)}">${f.halted ? 'suspensi' : f.ipo ? 'IPO' : signed(f.moved)}</span></span>`).join('')}</div>`;
  const feed = $('feed');
  feed.prepend(li);
  while (feed.children.length > 60) feed.lastChild.remove();
}

function toastFeed(text) {
  const li = document.createElement('li');
  li.className = 'flash halt';
  li.textContent = text;
  $('feed').prepend(li);
}

// ---- order form ----
const form = $('order-form');
const ta = $('order-text');
ta.addEventListener('input', () => { $('order-count').textContent = `${[...ta.value].length}/280`; });
ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) form.requestSubmit(); });
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('order-btn');
  btn.disabled = true;
  const out = $('order-result');
  try {
    const r = await api.submit(ta.value);
    saveMine(r.receipt);
    out.innerHTML = `<div class="receipt">
      <p>Order masuk. Kode lembar sahammu: <span class="code">${esc(r.receipt)}</span></p>
      <p class="muted">Harga beli ${money(r.order.cost)}. Kode ini tersimpan di browser ini; catat kalau mau membukanya di tempat lain.</p>
      ${r.ipos.length ? `<p>Kamu jadi pendiri ${r.ipos.length} kata baru: ${r.ipos.map((w) => `<b>${esc(w.toUpperCase())}</b>`).join(', ')}.</p>` : ''}
      ${r.halts.length ? `<p class="halt">Kena auto reject: ${r.halts.map((h) => esc(h.word.toUpperCase())).join(', ')}.</p>` : ''}
      ${r.blocked.length ? `<p class="muted">${r.blocked.length} kata ditolak bursa.</p>` : ''}
    </div>`;
    ta.value = '';
    $('order-count').textContent = '0/280';
    refreshMine();
  } catch (err) {
    out.innerHTML = `<p class="err">${esc(err.message)}</p>`;
  } finally { btn.disabled = false; }
});

// ---- word detail ----
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-word]');
  if (b) { showWord(b.dataset.word); $('detail-h').scrollIntoView({ behavior: 'smooth', block: 'start' }); }
});

$('search-form').addEventListener('submit', (e) => { e.preventDefault(); const q = $('search-q').value.trim(); if (q) showWord(q); });
let suggestTimer;
$('search-q').addEventListener('input', () => {
  clearTimeout(suggestTimer);
  const q = $('search-q').value.trim();
  if (!q) { $('suggest').replaceChildren(); return; }
  suggestTimer = setTimeout(async () => {
    try {
      const list = await api.search(q);
      $('suggest').innerHTML = list.map((v) => `<li><button type="button" data-word="${esc(v.word)}">${esc(v.word)}</button></li>`).join('');
    } catch { /* ignore */ }
  }, 200);
});

async function showWord(word, resetRange = true) {
  if (resetRange && word !== current) currentRange = '24h';
  current = word;
  const box = $('word');
  try {
    const q = await api.word(word, currentRange);
    current = q.word;
    box.innerHTML = `
      <div class="head"><span class="sym">${esc(q.word.toUpperCase())}</span>
        <span class="price">${money(q.price)}</span>
        <span class="${dir(q.changePct)}">${q.change > 0 ? '+' : ''}${money(q.change)} (${signed(q.changePct)})</span>
        ${q.halted ? `<span class="halt">disuspensi sampai ${clock(q.haltedUntil)} WIT</span>` : ''}
        ${q.blueChip ? '<span class="muted">saham unggulan</span>' : ''}</div>
      <div class="ranges">${['1h', '6h', '24h', '7d'].map((r) => `<button type="button" data-range="${r}" aria-pressed="${r === currentRange}">${{ '1h': '1 jam', '6h': '6 jam', '24h': '24 jam', '7d': '7 hari' }[r]}</button>`).join('')}</div>
      ${chart(q.candles, q.prevClose)}
      <dl>
        <div><dt>Penutupan kemarin</dt><dd>${money(q.prevClose)}</dd></div>
        <div><dt>Volume hari ini</dt><dd>${q.volumeDay}</dd></div>
        <div><dt>Volume total</dt><dd>${q.volumeTotal}</dd></div>
        <div><dt>Permintaan</dt><dd>${money(q.heat)}</dd></div>
      </dl>
      ${q.founder ? `<p class="founder">Pendiri, ${new Date(q.founder.at).toLocaleDateString('id-ID')}: “${esc(q.founder.text)}”</p>` : ''}`;
  } catch (err) {
    box.innerHTML = `<p class="muted">${esc(err.message)}</p>`;
  }
}

$('word').addEventListener('click', (e) => {
  const r = e.target.closest('[data-range]');
  if (r) { currentRange = r.dataset.range; showWord(current, false); }
});

function chart(candles, ref) {
  if (candles.length < 2) return '<p class="muted">Grafik muncul setelah ada pergerakan di menit berikutnya.</p>';
  const xs = candles.map((c) => c.t);
  const ys = candles.map((c) => c.c).concat(ref);
  const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
  let [y0, y1] = [Math.min(...ys), Math.max(...ys)];
  if (y1 - y0 < 1) { y0 -= 1; y1 += 1; }
  const X = (t) => ((t - x0) / (x1 - x0 || 1)) * 600;
  const Y = (v) => 170 - ((v - y0) / (y1 - y0)) * 160;
  const d = candles.map((c, i) => `${i ? 'L' : 'M'}${X(c.t).toFixed(1)},${Y(c.c).toFixed(1)}`).join(' ');
  return `<svg class="chart" viewBox="0 0 600 180" preserveAspectRatio="none" role="img" aria-label="Grafik harga">
    <line class="base" x1="0" x2="600" y1="${Y(ref)}" y2="${Y(ref)}"/><path class="area" d="${d}"/></svg>
    <p class="muted num">${money(y0)} – ${money(y1)} · garis putus-putus = penutupan kemarin</p>`;
}

// ---- certificates ----
function loadMine() { try { return JSON.parse(localStorage.getItem(MINE_KEY)) || []; } catch { return []; } }
function saveMine(code) {
  const list = [code, ...loadMine().filter((c) => c !== code)].slice(0, 20);
  localStorage.setItem(MINE_KEY, JSON.stringify(list));
}

function certItem(c) {
  return `<li><p class="text">“${esc(c.text)}”</p>
    <p class="meta">#${c.id} · beli ${money(c.cost)} · sekarang ${money(c.value)} · <span class="${dir(c.returnPct)}">${signed(c.returnPct)}</span>
    ${c.founded.length ? ` · pendiri ${c.founded.map((w) => esc(w.toUpperCase())).join(', ')}` : ''}</p></li>`;
}

async function refreshMine() {
  const codes = loadMine();
  const ol = $('mine');
  if (!codes.length) { ol.innerHTML = '<li class="muted">Belum ada. Tulis satu kalimat di atas.</li>'; return; }
  const certs = await Promise.all(codes.map((c) => api.certificate(c).then((x) => ({ ...x, code: c })).catch(() => null)));
  const found = certs.filter(Boolean);
  ol.innerHTML = found.length ? found.map((c) => certItem(c).replace('<p class="meta">', `<p class="meta"><span class="code">${esc(c.code)}</span> · `)).join('')
    : '<li class="muted">Lembar saham lama tidak ditemukan (pasar simulasi mulai dari nol tiap kali halaman dibuka).</li>';
}

$('code-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = $('code-q').value.trim().toUpperCase();
  if (!code) return;
  try { await api.certificate(code); saveMine(code); $('code-q').value = ''; refreshMine(); }
  catch (err) { $('code-q').setCustomValidity(err.message); $('code-q').reportValidity(); setTimeout(() => $('code-q').setCustomValidity(''), 2500); }
});

function renderBoard(b) {
  const fill = (id, list, empty) => { $(id).innerHTML = list.length ? list.map(certItem).join('') : `<li class="muted">${empty}</li>`; };
  fill('best', b.best.slice(0, 5), 'Belum ada.');
  fill('worst', b.worst.slice(0, 5), 'Belum ada yang rugi.');
  fill('founders', b.founders.slice(0, 5), 'Belum ada.');
}

function renderClose(r) {
  const line = (list) => list.map((v) => `${esc(v.word.toUpperCase())} ${signed(v.changePct)}`).join(', ') || '–';
  $('close-report').innerHTML = `<table>
    <tr><th>Tanggal</th><td>${esc(r.day)}</td></tr>
    <tr><th>IHK</th><td>${money(r.ihk)} <span class="${dir(r.ihkChangePct)}">${signed(r.ihkChangePct)}</span></td></tr>
    <tr><th>Kalimat</th><td>${r.orders}</td></tr>
    <tr><th>Kata baru</th><td>${r.ipos}</td></tr>
    <tr><th>Naik tertinggi</th><td>${line(r.topGainers)}</td></tr>
    <tr><th>Turun terdalam</th><td>${line(r.topLosers)}</td></tr>
    <tr><th>Teraktif</th><td>${r.mostActive.map((v) => `${esc(v.word.toUpperCase())} ${v.volume}×`).join(', ') || '–'}</td></tr>
  </table>`;
  $('close-report').classList.remove('muted');
}

main();
