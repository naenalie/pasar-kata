// The exchange itself. Works against a small synchronous Store interface
// (see memory-store.js for the reference implementation and server/db.js for
// the SQLite one), so the same rules run on the server and in the browser.

import { tokenize, isBlueChip, displayText, receiptCode } from './tokenize.js';
import { RULES, decayHeat, priceFor, mentionWeight, pct, round2 } from './pricing.js';

export const INDEX_SYMBOL = '^IHK';
const MINUTE = 60_000;

/** Calendar day in Asia/Jayapura (UTC+9), where the market closes at midnight. */
export function marketDay(t) {
  return new Date(t + 9 * 3600_000).toISOString().slice(0, 10);
}

export class Market {
  /**
   * @param {object} store  synchronous storage (MemoryStore or SqlStore)
   * @param {object} [opts]
   * @param {() => number} [opts.now]
   * @param {(type: string, payload: object) => void} [opts.onEvent]
   */
  constructor(store, { now = () => Date.now(), onEvent = () => {} } = {}) {
    this.store = store;
    this.now = now;
    this.onEvent = onEvent;
    this.recent = new Map(); // `${client}|${word}` -> [timestamps], for repeat dampening
  }

  /** Current view of one word with demand decayed to `t`. */
  view(row, t = this.now()) {
    const heat = decayHeat(row.heat, t - row.heatAt);
    const price = priceFor(heat);
    const halted = row.haltedUntil > t;
    return {
      word: row.word,
      price,
      prevClose: row.prevClose,
      change: round2(price - row.prevClose),
      changePct: round2(pct(price, row.prevClose)),
      heat: round2(heat),
      volumeDay: row.volumeDay,
      volumeTotal: row.volumeTotal,
      firstSeen: row.firstSeen,
      lastSeen: row.lastSeen,
      blueChip: !!row.blueChip,
      halted,
      haltedUntil: halted ? row.haltedUntil : null,
    };
  }

  repeatsFor(client, word, t) {
    const key = `${client}|${word}`;
    const list = (this.recent.get(key) || []).filter((x) => t - x < RULES.repeatWindowMs);
    list.push(t);
    this.recent.set(key, list);
    if (this.recent.size > 50_000) this.forgetOld(t);
    return list.length - 1;
  }

  forgetOld(t) {
    for (const [k, list] of this.recent) {
      if (!list.some((x) => t - x < RULES.repeatWindowMs)) this.recent.delete(k);
    }
  }

  /**
   * Places one sentence on the market. Every unique word becomes a buy order.
   * Throws ValidationError for bad input. Runs inside one store transaction.
   */
  submit(text, client = 'anon') {
    const { words, blocked } = tokenize(text);
    const t = this.now();
    const fills = [];
    const ipos = [];
    const halts = [];

    this.store.transaction(() => {
      const orderId = this.store.nextOrderId();
      for (const word of words) {
        let row = this.store.getWord(word);
        if (!row) {
          row = {
            word, heat: 0, heatAt: t, prevClose: RULES.basePrice, firstSeen: t, lastSeen: t,
            volumeDay: 0, volumeTotal: 0, blueChip: isBlueChip(word) ? 1 : 0,
            haltedUntil: 0, refPrice: RULES.basePrice, refAt: t, founderOrder: orderId,
          };
          ipos.push(word);
        }
        const before = priceFor(decayHeat(row.heat, t - row.heatAt));
        const halted = row.haltedUntil > t;
        let heat = decayHeat(row.heat, t - row.heatAt);
        const weight = mentionWeight({ blueChip: !!row.blueChip, repeats: this.repeatsFor(client, word, t) });
        if (!halted) heat += weight;
        let price = priceFor(heat);

        // Auto reject (ARA): a word that jumps too far too fast is suspended.
        if (t - row.refAt > RULES.araWindowMs) { row.refPrice = before; row.refAt = t; }
        let haltedNow = false;
        if (!halted && price >= row.refPrice * RULES.araLimit) {
          row.haltedUntil = t + RULES.haltMs;
          haltedNow = true;
          halts.push({ word, until: row.haltedUntil, price });
        }

        Object.assign(row, {
          heat, heatAt: t, lastSeen: t,
          volumeDay: row.volumeDay + 1, volumeTotal: row.volumeTotal + 1,
        });
        this.store.putWord(row);
        this.store.recordPrice(word, t, price, 1);
        fills.push({
          word, price, before,
          changePct: round2(pct(price, row.prevClose)),
          moved: round2(pct(price, before)),
          ipo: ipos.includes(word), halted: halted || haltedNow, weight: round2(weight),
        });
      }
      const cost = round2(fills.reduce((sum, f) => sum + f.price, 0));
      const order = {
        id: orderId, at: t, client, text: displayText(text), receipt: receiptCode(), cost, fills,
      };
      this.store.insertOrder(order);
      this.lastOrder = order;
    });

    const order = this.lastOrder;
    const publicOrder = { id: order.id, at: order.at, text: order.text, cost: order.cost, fills: order.fills };
    this.onEvent('order', publicOrder);
    for (const w of ipos) this.onEvent('ipo', { word: w, at: t, orderId: order.id });
    for (const h of halts) this.onEvent('halt', h);
    // The receipt goes only to the writer: it is how they look up their sentence later.
    return { order: publicOrder, receipt: order.receipt, ipos, halts, blocked };
  }

  /**
   * Every sentence is a share certificate (lembar saham). It was "bought" at
   * the sum of its words' prices; it is worth the sum of their prices now.
   * Write a word before the crowd does and your sentence gains.
   */
  certificate(order, t = this.now()) {
    if (!order) return null;
    const words = order.fills.map((f) => {
      const row = this.store.getWord(f.word);
      const now = row ? this.view(row, t).price : f.price;
      return {
        word: f.word, bought: f.price, now, changePct: round2(pct(now, f.price)),
        founder: !!row && row.founderOrder === order.id,
      };
    });
    const value = round2(words.reduce((s, w) => s + w.now, 0));
    return {
      id: order.id, at: order.at, text: order.text, cost: order.cost, value,
      gain: round2(value - order.cost), returnPct: round2(pct(value, order.cost)),
      founded: words.filter((w) => w.founder).map((w) => w.word), words,
    };
  }

  certificateByReceipt(receipt) {
    return this.certificate(this.store.orderByReceipt(String(receipt).toUpperCase()));
  }

  /** Sentences of the last `windowMs` ranked by how much they gained. */
  leaderboard({ limit = 10, windowMs = 7 * 24 * 3600_000, scan = 3000 } = {}) {
    const t = this.now();
    const certs = this.store.ordersSince(t - windowMs, scan).map((o) => this.certificate(o, t));
    const byReturn = [...certs].sort((a, b) => b.returnPct - a.returnPct || a.at - b.at);
    return {
      best: byReturn.slice(0, limit),
      worst: byReturn.filter((c) => c.returnPct < 0).reverse().slice(0, limit),
      founders: [...certs].sort((a, b) => b.founded.length - a.founded.length || a.at - b.at)
        .filter((c) => c.founded.length).slice(0, limit),
      scanned: certs.length,
    };
  }

  /** Scheduled job: lets demand decay and records the new prices. */
  decayTick() {
    const t = this.now();
    const changed = [];
    this.store.transaction(() => {
      for (const row of this.store.activeWords(RULES.minHeat)) {
        const heat = decayHeat(row.heat, t - row.heatAt);
        const oldPrice = priceFor(row.heat);
        const price = priceFor(heat);
        this.store.putWord({ ...row, heat, heatAt: t });
        if (Math.abs(price - oldPrice) >= 0.01) {
          this.store.recordPrice(row.word, t, price, 0);
          changed.push({ word: row.word, price, changePct: round2(pct(price, row.prevClose)) });
        }
      }
      const ihk = this.index(t);
      this.store.recordPrice(INDEX_SYMBOL, t, ihk.value, 0);
    });
    return changed;
  }

  /**
   * IHK (Indeks Harga Kata): 1000 x the average price relative to the previous
   * close, over the 30 words with the most demand right now.
   */
  index(t = this.now()) {
    const rows = this.store.allWords().map((r) => this.view(r, t))
      .filter((v) => !v.blueChip)
      .sort((a, b) => b.heat - a.heat).slice(0, 30);
    if (!rows.length) return { value: 1000, changePct: 0, members: 0 };
    const value = round2(1000 * rows.reduce((s, v) => s + v.price / v.prevClose, 0) / rows.length);
    const prev = Number(this.store.getMeta('ihkPrevClose') || 1000);
    return { value, changePct: round2(pct(value, prev)), members: rows.length };
  }

  /** Market overview for the home screen. */
  snapshot(limit = 8) {
    const t = this.now();
    const all = this.store.allWords().map((r) => this.view(r, t));
    const traded = all.filter((v) => v.volumeDay > 0 || v.heat > 0.05);
    const byChange = [...traded].filter((v) => !v.blueChip).sort((a, b) => b.changePct - a.changePct);
    return {
      at: t,
      day: marketDay(t),
      index: this.index(t),
      gainers: byChange.slice(0, limit),
      losers: byChange.filter((v) => v.changePct < 0).reverse().slice(0, limit),
      active: [...traded].sort((a, b) => b.volumeDay - a.volumeDay).slice(0, limit),
      newest: [...all].sort((a, b) => b.firstSeen - a.firstSeen).slice(0, limit),
      halted: all.filter((v) => v.halted),
      listed: all.length,
      ordersToday: this.store.countOrdersSince(dayStart(t)),
      lastClose: this.store.latestClose(),
    };
  }

  /** One word's detail page: current state + minute candles. */
  quote(word, sinceMs = 24 * 3600_000) {
    const row = this.store.getWord(word);
    if (!row) return null;
    const t = this.now();
    const founder = row.founderOrder ? this.store.orderById(row.founderOrder) : null;
    return {
      ...this.view(row, t),
      founder: founder ? { id: founder.id, at: founder.at, text: founder.text } : null,
      candles: this.store.candles(word, t - sinceMs),
    };
  }

  search(prefix, limit = 10) {
    const t = this.now();
    return this.store.searchWords(prefix, limit).map((r) => this.view(r, t));
  }

  /**
   * Scheduled job at 00:00 WIT: writes the day's closing report, then makes
   * today's price tomorrow's reference and resets daily volume.
   */
  close(day) {
    const t = this.now();
    let report;
    this.store.transaction(() => {
      const views = this.store.allWords().map((r) => this.view(r, t));
      const traded = views.filter((v) => v.volumeDay > 0 && !v.blueChip);
      const byChange = [...traded].sort((a, b) => b.changePct - a.changePct);
      const ihk = this.index(t);
      const slim = (v) => ({ word: v.word, price: v.price, changePct: v.changePct, volume: v.volumeDay });
      report = {
        day,
        closedAt: t,
        ihk: ihk.value,
        ihkChangePct: ihk.changePct,
        orders: this.store.countOrdersSince(t - 24 * 3600_000),
        ipos: views.filter((v) => t - v.firstSeen < 24 * 3600_000).length,
        traded: traded.length,
        topGainers: byChange.slice(0, 5).map(slim),
        topLosers: byChange.filter((v) => v.changePct < 0).reverse().slice(0, 5).map(slim),
        mostActive: [...traded].sort((a, b) => b.volumeDay - a.volumeDay).slice(0, 5).map(slim),
      };
      this.store.insertClose(report);
      for (const row of this.store.allWords()) {
        const heat = decayHeat(row.heat, t - row.heatAt);
        this.store.putWord({ ...row, heat, heatAt: t, prevClose: priceFor(heat), volumeDay: 0 });
      }
      this.store.setMeta('ihkPrevClose', String(ihk.value));
      this.store.setMeta('openDay', marketDay(t));
    });
    this.onEvent('close', report);
    return report;
  }

  /** Runs the close if the calendar day changed while we were not looking. */
  closeIfDue() {
    const today = marketDay(this.now());
    const open = this.store.getMeta('openDay');
    if (!open) { this.store.setMeta('openDay', today); return null; }
    // The day that is still "open" has ended: close it under its own date.
    return open < today ? this.close(open) : null;
  }

  /** Scheduled job: drops old candles and orders so storage stays small. */
  prune(keepMs = 7 * 24 * 3600_000) {
    return this.store.prune(this.now() - keepMs);
  }
}

function dayStart(t) {
  const shifted = t + 9 * 3600_000;
  return shifted - (shifted % (24 * 3600_000)) - 9 * 3600_000;
}

export { MINUTE };
