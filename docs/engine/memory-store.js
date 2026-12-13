// In-memory Store. Used by the tests and by the GitHub Pages simulation.
// server/db.js implements the same methods on top of SQLite.

const MINUTE = 60_000;

export class MemoryStore {
  constructor() {
    this.words = new Map();
    this.orders = [];
    this.candleMap = new Map(); // symbol -> Map(bucket -> candle)
    this.closes = [];
    this.meta = new Map();
    this.orderSeq = 0;
  }

  transaction(fn) {
    // Snapshot-and-restore keeps the "all or nothing" behaviour of SQL.
    const backup = structuredClone({
      words: [...this.words], orders: this.orders, closes: this.closes,
      meta: [...this.meta], orderSeq: this.orderSeq,
      candles: [...this.candleMap].map(([k, m]) => [k, [...m]]),
    });
    try { return fn(); } catch (err) {
      this.words = new Map(backup.words);
      this.orders = backup.orders;
      this.closes = backup.closes;
      this.meta = new Map(backup.meta);
      this.orderSeq = backup.orderSeq;
      this.candleMap = new Map(backup.candles.map(([k, m]) => [k, new Map(m)]));
      throw err;
    }
  }

  getWord(word) { const r = this.words.get(word); return r ? { ...r } : null; }
  putWord(row) { this.words.set(row.word, { ...row }); }
  allWords() { return [...this.words.values()].map((r) => ({ ...r })); }
  activeWords(minHeat) { return this.allWords().filter((r) => r.heat > minHeat); }
  searchWords(prefix, limit) {
    return this.allWords().filter((r) => r.word.startsWith(prefix))
      .sort((a, b) => b.volumeTotal - a.volumeTotal).slice(0, limit);
  }

  nextOrderId() { return ++this.orderSeq; }
  insertOrder(order) { this.orders.push(structuredClone(order)); }
  recentOrders(limit) {
    return this.orders.slice(-limit).reverse().map(({ id, at, text, cost, fills }) => structuredClone({ id, at, text, cost, fills }));
  }
  orderByReceipt(receipt) { const o = this.orders.find((x) => x.receipt === receipt); return o ? structuredClone(o) : null; }
  orderById(id) { const o = this.orders.find((x) => x.id === id); return o ? structuredClone(o) : null; }
  ordersSince(t, limit) {
    return this.orders.filter((o) => o.at >= t).slice(-limit).map((o) => structuredClone(o));
  }
  countOrdersSince(t) { return this.orders.filter((o) => o.at >= t).length; }

  recordPrice(symbol, t, price, volume) {
    const bucket = Math.floor(t / MINUTE) * MINUTE;
    if (!this.candleMap.has(symbol)) this.candleMap.set(symbol, new Map());
    const m = this.candleMap.get(symbol);
    const c = m.get(bucket);
    if (!c) m.set(bucket, { t: bucket, o: price, h: price, l: price, c: price, v: volume });
    else Object.assign(c, { h: Math.max(c.h, price), l: Math.min(c.l, price), c: price, v: c.v + volume });
  }
  candles(symbol, since) {
    const m = this.candleMap.get(symbol);
    if (!m) return [];
    return [...m.values()].filter((c) => c.t >= since).sort((a, b) => a.t - b.t).map((c) => ({ ...c }));
  }

  insertClose(report) { this.closes.push(structuredClone(report)); }
  latestClose() { return this.closes.at(-1) ?? null; }
  listCloses(limit) { return this.closes.slice(-limit).reverse(); }

  getMeta(key) { return this.meta.get(key) ?? null; }
  setMeta(key, value) { this.meta.set(key, value); }

  prune(before) {
    const n = this.orders.length;
    this.orders = this.orders.filter((o) => o.at >= before);
    let candles = 0;
    for (const m of this.candleMap.values()) {
      for (const [b] of m) if (b < before) { m.delete(b); candles++; }
    }
    return { orders: n - this.orders.length, candles };
  }
}
