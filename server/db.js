// SQLite storage (node:sqlite, built into Node 22). Implements the same Store
// interface as docs/engine/memory-store.js, with real tables and indexes.

import { DatabaseSync } from 'node:sqlite';

const MINUTE = 60_000;

const MIGRATIONS = [
  // 1: initial schema
  `
  CREATE TABLE words (
    word          TEXT PRIMARY KEY,
    heat          REAL    NOT NULL DEFAULT 0,   -- demand, decays over time
    heat_at       INTEGER NOT NULL,             -- when heat was last written (ms)
    prev_close    REAL    NOT NULL,             -- yesterday's closing price
    first_seen    INTEGER NOT NULL,             -- IPO time
    last_seen     INTEGER NOT NULL,
    volume_day    INTEGER NOT NULL DEFAULT 0,
    volume_total  INTEGER NOT NULL DEFAULT 0,
    blue_chip     INTEGER NOT NULL DEFAULT 0,
    halted_until  INTEGER NOT NULL DEFAULT 0,   -- auto-reject suspension
    ref_price     REAL    NOT NULL,             -- reference for the ARA check
    ref_at        INTEGER NOT NULL,
    founder_order INTEGER                       -- the sentence that listed the word
  ) STRICT;
  CREATE INDEX words_heat ON words(heat);
  CREATE INDEX words_first_seen ON words(first_seen);

  CREATE TABLE orders (                       -- one row per sentence
    id      INTEGER PRIMARY KEY,
    at      INTEGER NOT NULL,
    client  TEXT    NOT NULL,                   -- salted hash, never the raw IP
    text    TEXT    NOT NULL,                   -- cleaned sentence shown publicly
    receipt TEXT    NOT NULL UNIQUE,            -- the writer's code to look it up
    cost    REAL    NOT NULL                    -- sum of word prices when written
  ) STRICT;
  CREATE INDEX orders_at ON orders(at);

  CREATE TABLE fills (
    order_id  INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    word      TEXT    NOT NULL,
    price     REAL    NOT NULL,
    before    REAL    NOT NULL,
    change_pct REAL   NOT NULL,
    moved     REAL    NOT NULL,
    ipo       INTEGER NOT NULL,
    halted    INTEGER NOT NULL,
    weight    REAL    NOT NULL,
    PRIMARY KEY (order_id, word)
  ) STRICT;
  CREATE INDEX fills_word ON fills(word);

  CREATE TABLE candles (                      -- one row per symbol per minute
    symbol TEXT    NOT NULL,
    t      INTEGER NOT NULL,
    o REAL NOT NULL, h REAL NOT NULL, l REAL NOT NULL, c REAL NOT NULL,
    v INTEGER NOT NULL,
    PRIMARY KEY (symbol, t)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX candles_t ON candles(t);

  CREATE TABLE closes (                       -- daily closing reports
    day    TEXT PRIMARY KEY,
    report TEXT NOT NULL                        -- JSON
  ) STRICT;

  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  `,
];

const fromRow = (r) => (!r ? null : {
  word: r.word, heat: r.heat, heatAt: r.heat_at, prevClose: r.prev_close,
  firstSeen: r.first_seen, lastSeen: r.last_seen, volumeDay: r.volume_day,
  volumeTotal: r.volume_total, blueChip: r.blue_chip, haltedUntil: r.halted_until,
  refPrice: r.ref_price, refAt: r.ref_at, founderOrder: r.founder_order ?? null,
});

export class SqlStore {
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2000;');
    this.migrate();
    this.prepare();
    this.depth = 0;
  }

  migrate() {
    const { user_version: v } = this.db.prepare('PRAGMA user_version').get();
    for (let i = v; i < MIGRATIONS.length; i++) {
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATIONS[i]);
        this.db.exec(`PRAGMA user_version = ${i + 1}`);
        this.db.exec('COMMIT');
      } catch (err) { this.db.exec('ROLLBACK'); throw err; }
    }
  }

  prepare() {
    const p = (sql) => this.db.prepare(sql);
    this.q = {
      getWord: p('SELECT * FROM words WHERE word = ?'),
      putWord: p(`INSERT INTO words (word, heat, heat_at, prev_close, first_seen, last_seen, volume_day,
                    volume_total, blue_chip, halted_until, ref_price, ref_at, founder_order)
                  VALUES (:word, :heat, :heatAt, :prevClose, :firstSeen, :lastSeen, :volumeDay,
                    :volumeTotal, :blueChip, :haltedUntil, :refPrice, :refAt, :founderOrder)
                  ON CONFLICT(word) DO UPDATE SET heat = excluded.heat, heat_at = excluded.heat_at,
                    prev_close = excluded.prev_close, last_seen = excluded.last_seen,
                    volume_day = excluded.volume_day, volume_total = excluded.volume_total,
                    halted_until = excluded.halted_until, ref_price = excluded.ref_price,
                    ref_at = excluded.ref_at`),
      allWords: p('SELECT * FROM words'),
      activeWords: p('SELECT * FROM words WHERE heat > ?'),
      search: p(`SELECT * FROM words WHERE word >= ? AND word < ? ORDER BY volume_total DESC LIMIT ?`),
      maxOrder: p('SELECT COALESCE(MAX(id), 0) AS id FROM orders'),
      insertOrder: p('INSERT INTO orders (id, at, client, text, receipt, cost) VALUES (?, ?, ?, ?, ?, ?)'),
      orderByReceipt: p('SELECT * FROM orders WHERE receipt = ?'),
      orderById: p('SELECT * FROM orders WHERE id = ?'),
      ordersSince: p('SELECT * FROM orders WHERE at >= ? ORDER BY id DESC LIMIT ?'),
      insertFill: p(`INSERT INTO fills (order_id, word, price, before, change_pct, moved, ipo, halted, weight)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      recentOrders: p('SELECT * FROM orders ORDER BY id DESC LIMIT ?'),
      fillsFor: p('SELECT * FROM fills WHERE order_id = ? ORDER BY rowid'),
      countOrders: p('SELECT COUNT(*) AS n FROM orders WHERE at >= ?'),
      candle: p(`INSERT INTO candles (symbol, t, o, h, l, c, v) VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(symbol, t) DO UPDATE SET h = MAX(h, excluded.h), l = MIN(l, excluded.l),
                   c = excluded.c, v = v + excluded.v`),
      candles: p('SELECT t, o, h, l, c, v FROM candles WHERE symbol = ? AND t >= ? ORDER BY t'),
      insertClose: p('INSERT OR REPLACE INTO closes (day, report) VALUES (?, ?)'),
      latestClose: p('SELECT report FROM closes ORDER BY day DESC LIMIT 1'),
      listCloses: p('SELECT report FROM closes ORDER BY day DESC LIMIT ?'),
      getMeta: p('SELECT value FROM meta WHERE key = ?'),
      setMeta: p('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
      pruneOrders: p('DELETE FROM orders WHERE at < ?'),
      pruneCandles: p('DELETE FROM candles WHERE t < ?'),
    };
    this.seq = this.q.maxOrder.get().id;
  }

  /** Nested calls join the outer transaction. */
  transaction(fn) {
    if (this.depth > 0) return fn();
    this.depth++;
    this.db.exec('BEGIN IMMEDIATE');
    const seq = this.seq;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      this.seq = seq;
      throw err;
    } finally { this.depth--; }
  }

  getWord(word) { return fromRow(this.q.getWord.get(word)); }
  putWord(row) { this.q.putWord.run({ ...row, blueChip: row.blueChip ? 1 : 0, founderOrder: row.founderOrder ?? null }); }
  allWords() { return this.q.allWords.all().map(fromRow); }
  activeWords(minHeat) { return this.q.activeWords.all(minHeat).map(fromRow); }
  searchWords(prefix, limit) {
    // Range scan on the primary key instead of LIKE, so the index is used.
    return this.q.search.all(prefix, prefix + '￿', limit).map(fromRow);
  }

  nextOrderId() { return ++this.seq; }
  insertOrder(o) {
    this.q.insertOrder.run(o.id, o.at, o.client, o.text, o.receipt, o.cost);
    for (const f of o.fills) {
      this.q.insertFill.run(o.id, f.word, f.price, f.before, f.changePct, f.moved,
        f.ipo ? 1 : 0, f.halted ? 1 : 0, f.weight);
    }
  }
  withFills(o, includePrivate = false) {
    if (!o) return null;
    const order = {
      id: o.id, at: o.at, text: o.text, cost: o.cost,
      fills: this.q.fillsFor.all(o.id).map((f) => ({
        word: f.word, price: f.price, before: f.before, changePct: f.change_pct,
        moved: f.moved, ipo: !!f.ipo, halted: !!f.halted, weight: f.weight,
      })),
    };
    if (includePrivate) Object.assign(order, { client: o.client, receipt: o.receipt });
    return order;
  }
  recentOrders(limit) { return this.q.recentOrders.all(limit).map((o) => this.withFills(o)); }
  orderByReceipt(receipt) { return this.withFills(this.q.orderByReceipt.get(receipt)); }
  orderById(id) { return this.withFills(this.q.orderById.get(id)); }
  ordersSince(t, limit) { return this.q.ordersSince.all(t, limit).map((o) => this.withFills(o)); }
  countOrdersSince(t) { return this.q.countOrders.get(t).n; }

  recordPrice(symbol, t, price, volume) {
    const bucket = Math.floor(t / MINUTE) * MINUTE;
    this.q.candle.run(symbol, bucket, price, price, price, price, volume);
  }
  candles(symbol, since) { return this.q.candles.all(symbol, since).map((c) => ({ ...c })); }

  insertClose(r) { this.q.insertClose.run(r.day, JSON.stringify(r)); }
  latestClose() { const r = this.q.latestClose.get(); return r ? JSON.parse(r.report) : null; }
  listCloses(limit) { return this.q.listCloses.all(limit).map((r) => JSON.parse(r.report)); }

  getMeta(key) { return this.q.getMeta.get(key)?.value ?? null; }
  setMeta(key, value) { this.q.setMeta.run(key, String(value)); }

  prune(before) {
    return this.transaction(() => ({
      orders: Number(this.q.pruneOrders.run(before).changes),
      candles: Number(this.q.pruneCandles.run(before).changes),
    }));
  }

  close() { this.db.close(); }
}
