// Two interchangeable clients with the same methods:
//  - RemoteApi talks to the Node server (fetch + Server-Sent Events)
//  - SimApi runs the same market engine inside the browser (for GitHub Pages)

import { Market, INDEX_SYMBOL } from '../engine/market.js';
import { MemoryStore } from '../engine/memory-store.js';
import { ValidationError } from '../engine/tokenize.js';

export class ApiError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}

export class RemoteApi {
  constructor(base = '') { this.base = base; this.mode = 'langsung'; }

  async req(path, opts = {}) {
    let res;
    try {
      res = await fetch(this.base + path, opts);
    } catch {
      throw new ApiError('jaringan', 'Server tidak bisa dihubungi.', 0);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      throw new ApiError(body?.error?.code || 'galat', body?.error?.message || `Galat ${res.status}`, res.status);
    }
    return body;
  }

  health() { return this.req('/api/health'); }
  market() { return this.req('/api/market'); }
  orders(limit = 30) { return this.req(`/api/orders?limit=${limit}`); }
  word(w, range = '24h') { return this.req(`/api/words/${encodeURIComponent(w)}?range=${range}`); }
  search(q) { return this.req(`/api/words?q=${encodeURIComponent(q)}`); }
  certificate(code) { return this.req(`/api/certificates/${encodeURIComponent(code)}`); }
  leaderboard() { return this.req('/api/leaderboard'); }
  closes() { return this.req('/api/closes'); }
  index(range = '24h') { return this.req(`/api/index?range=${range}`); }
  submit(text) {
    return this.req('/api/orders', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
    });
  }

  /** handlers: { hello, order, ipo, halt, ticks, close, status } */
  subscribe(handlers) {
    const es = new EventSource(this.base + '/api/stream');
    for (const type of ['hello', 'order', 'ipo', 'halt', 'ticks', 'close']) {
      es.addEventListener(type, (e) => handlers[type]?.(JSON.parse(e.data)));
    }
    es.onopen = () => handlers.status?.('tersambung');
    es.onerror = () => handlers.status?.(es.readyState === EventSource.CLOSED ? 'terputus' : 'menyambung ulang');
    return () => es.close();
  }
}

// Sentences the simulated visitors write, so the demo market is not empty.
const TIRUAN = [
  'hujan sore bikin pengen kopi', 'macet lagi di jalan pulang', 'besok ujian robotika semoga lancar',
  'pisang goreng paling enak pas hujan', 'senja di pantai indah sekali', 'kucingku tidur di atas laptop',
  'deadline tugas back end besok pagi', 'mati lampu lagi malam ini', 'kopi susu gula aren',
  'mau liburan ke raja ampat', 'papeda kuah kuning enak', 'server down pas demo', 'nasi kuning pagi pagi',
  'langit jayapura biru banget', 'lupa bawa payung', 'sinyal hilang di kampus', 'bakso pedas level lima',
  'akhirnya gajian', 'tidur siang paling nikmat', 'ombak besar di pantai', 'durian musim ini murah',
  'laptop panas kayak kompor', 'belajar database sampai subuh', 'teh manis dingin',
];

export class SimApi {
  constructor() {
    this.mode = 'simulasi';
    this.store = new MemoryStore();
    this.listeners = new Set();
    this.mk = new Market(this.store, { onEvent: (type, p) => this.emit(type, p) });
    this.seed();
    this.timers = [
      setInterval(() => this.visitor(), 7000),
      setInterval(() => {
        const words = this.mk.decayTick();
        if (words.length) this.emit('ticks', { at: Date.now(), words, index: this.mk.index() });
      }, 30_000),
    ];
  }

  seed() {
    const quiet = this.mk.onEvent;
    this.mk.onEvent = () => {};
    for (let i = 0; i < 18; i++) this.visitor(`seed${i % 7}`);
    this.mk.decayTick();
    this.mk.onEvent = quiet;
  }

  visitor(id) {
    const text = TIRUAN[Math.floor(Math.random() * TIRUAN.length)];
    this.mk.submit(text, id || `tiruan${Math.floor(Math.random() * 40)}`);
  }

  emit(type, payload) { for (const l of this.listeners) l[type]?.(payload); }

  async wrap(fn) {
    try { return structuredClone(fn()); } catch (err) {
      if (err instanceof ValidationError) throw new ApiError(err.code, err.message, err.status);
      throw err;
    }
  }

  health() { return this.wrap(() => ({ ok: true })); }
  market() { return this.wrap(() => this.mk.snapshot()); }
  orders(limit = 30) { return this.wrap(() => this.store.recentOrders(limit)); }
  async word(w, range = '24h') {
    const ms = { '1h': 3600_000, '6h': 6 * 3600_000, '24h': 86_400_000, '7d': 7 * 86_400_000 }[range];
    const q = this.mk.quote(String(w).toLowerCase(), ms);
    if (!q) throw new ApiError('belum_tercatat', `"${w}" belum pernah ditulis siapa pun. Jadilah yang pertama.`, 404);
    return structuredClone(q);
  }
  search(q) { return this.wrap(() => this.mk.search(String(q).toLowerCase())); }
  async certificate(code) {
    const c = this.mk.certificateByReceipt(code);
    if (!c) throw new ApiError('kode_tidak_ada', 'Kode lembar saham itu tidak ditemukan.', 404);
    return structuredClone(c);
  }
  leaderboard() { return this.wrap(() => this.mk.leaderboard()); }
  closes() { return this.wrap(() => this.store.listCloses(7)); }
  index() { return this.wrap(() => ({ ...this.mk.index(), candles: this.store.candles(INDEX_SYMBOL, 0) })); }
  submit(text) { return this.wrap(() => this.mk.submit(text, 'kamu')); }

  subscribe(handlers) {
    this.listeners.add(handlers);
    queueMicrotask(() => {
      handlers.status?.('simulasi');
      handlers.hello?.({ snapshot: this.mk.snapshot(), orders: this.store.recentOrders(20) });
    });
    return () => this.listeners.delete(handlers);
  }
}

/** Real server if it answers within 4 s, otherwise (on Pages) the simulation. */
export async function connect(base, allowSim) {
  const remote = new RemoteApi(base);
  try {
    await Promise.race([remote.health(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000))]);
    return remote;
  } catch {
    if (allowSim) return new SimApi();
    return remote;
  }
}
