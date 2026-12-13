// Reproducible experiments behind the "Evaluation" section of the README.
// Run: node scripts/experiment.js
// Everything uses a fake clock and a seeded random generator, so the numbers
// are the same on every machine.

import { Market } from '../docs/engine/market.js';
import { MemoryStore } from '../docs/engine/memory-store.js';
import { SqlStore } from '../server/db.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function freshMarket(store = new MemoryStore()) {
  const clock = { t: Date.UTC(2026, 11, 1, 3, 0) };
  const market = new Market(store, { now: () => clock.t });
  return { market, clock };
}

const priceOf = (market, word) => market.quote(word).price;
const fmt = (n) => (Math.round(n * 100) / 100).toFixed(2);

// E1. Can one person pump a word?
function e1() {
  const rows = [];
  for (const n of [5, 10, 30, 60]) {
    const solo = freshMarket();
    for (let i = 0; i < n; i++) {
      solo.market.submit('kopi', 'pengguna-1');
      solo.clock.t += 20_000;
    }
    const crowd = freshMarket();
    for (let i = 0; i < n; i++) {
      crowd.market.submit('kopi', `pengguna-${i}`);
      crowd.clock.t += 20_000;
    }
    rows.push({ n, solo: priceOf(solo.market, 'kopi'), crowd: priceOf(crowd.market, 'kopi') });
  }
  return rows;
}

// E2. Does writing a word early pay off?
// 200 writers over 4 hours. A new word, "hujan", starts rare and becomes popular.
function e2() {
  const { market, clock } = freshMarket();
  const r = rng(42);
  const base = ['kopi', 'pagi', 'rumah', 'jalan', 'kerja', 'teman', 'laut', 'kota', 'lagu', 'malam'];
  const sentences = [];
  const total = 200;
  for (let i = 0; i < total; i++) {
    const progress = i / total;
    const words = [];
    for (let k = 0; k < 3; k++) words.push(base[Math.floor(r() * base.length)]);
    if (r() < 0.05 + 0.6 * progress) words.push('hujan');
    const res = market.submit(words.join(' '), `penulis-${i}`);
    sentences.push({ i, id: res.order.id, hasHujan: words.includes('hujan') });
    clock.t += (4 * HOUR) / total;
  }
  const certs = sentences.map((s) => ({ ...s, cert: market.certificate(market.store.orderById(s.id)) }));
  const quart = (q) => certs.filter((c) => c.hasHujan && c.i >= q * 50 && c.i < (q + 1) * 50);
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
  const founder = certs.find((c) => c.cert.founded.includes('hujan'));
  return {
    founderReturn: founder.cert.returnPct,
    byQuarter: [0, 1, 2, 3].map((q) => ({ q: q + 1, n: quart(q).length, meanReturn: mean(quart(q).map((c) => c.cert.returnPct)) })),
  };
}

// E3. How fast does a forgotten word lose value?
function e3() {
  const { market, clock } = freshMarket();
  for (let i = 0; i < 20; i++) {
    market.submit('senja', `p-${i}`);
    clock.t += 30 * MIN; // slow enough to avoid the auto-reject halt
  }
  const out = [];
  let elapsed = 0;
  for (const h of [0, 3, 6, 12, 24]) {
    clock.t += (h - elapsed) * HOUR;
    elapsed = h;
    out.push({ h, price: priceOf(market, 'senja') });
  }
  return out;
}

// E4. Write throughput of the real SQLite store (one process, file on tmpfs or memory).
function e4() {
  const store = new SqlStore(':memory:');
  const { market, clock } = freshMarket(store);
  const r = rng(7);
  const vocab = Array.from({ length: 2000 }, (_, i) => `kata${i.toString(36)}`.replace(/[0-9]/g, (d) => 'abcdefghij'[d]));
  const n = 5000;
  const started = process.hrtime.bigint();
  for (let i = 0; i < n; i++) {
    const words = Array.from({ length: 8 }, () => vocab[Math.floor(r() ** 2 * vocab.length)]);
    market.submit(words.join(' '), `c-${i % 300}`);
    clock.t += 50;
  }
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  return { n, ms, perSec: (n / ms) * 1000 };
}

const r1 = e1();
console.log('E1  harga "kopi" setelah n kalimat (1 orang vs n orang)');
for (const x of r1) console.log(`    n=${String(x.n).padStart(2)}  satu orang ${fmt(x.solo).padStart(7)}   banyak orang ${fmt(x.crowd).padStart(7)}`);

const r2 = e2();
console.log('\nE2  return lembar saham yang memuat "hujan", per kuartal waktu tulis');
console.log(`    kalimat pendiri: ${fmt(r2.founderReturn)}%`);
for (const q of r2.byQuarter) console.log(`    Q${q.q} (n=${q.n}): rata-rata ${fmt(q.meanReturn)}%`);

const r3 = e3();
console.log('\nE3  harga "senja" setelah tidak ditulis lagi');
for (const x of r3) console.log(`    +${String(x.h).padStart(2)} jam: ${fmt(x.price)}`);

const r4 = e4();
console.log(`\nE4  ${r4.n} order (8 kata) ke SQLite: ${fmt(r4.ms)} ms, ${Math.round(r4.perSec)} order/detik`);
