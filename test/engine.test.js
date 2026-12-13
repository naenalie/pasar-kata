import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, ValidationError } from '../docs/engine/tokenize.js';
import { priceFor, decayHeat, RULES } from '../docs/engine/pricing.js';
import { Market, marketDay } from '../docs/engine/market.js';
import { MemoryStore } from '../docs/engine/memory-store.js';
import { SqlStore } from '../server/db.js';

const clock = (start = Date.UTC(2026, 11, 13, 3, 0)) => {
  let t = start;
  const now = () => t;
  now.advance = (ms) => { t += ms; };
  return now;
};

test('tokenize keeps unique Indonesian words, reduplication and drops links', () => {
  const { words } = tokenize('Kopi kopi pagi, anak-anak senang! https://x.id #promo 123');
  assert.deepEqual(words, ['kopi', 'pagi', 'anak-anak', 'senang']);
});

test('tokenize rejects empty, too long and wordless input', () => {
  assert.throws(() => tokenize('   '), ValidationError);
  assert.throws(() => tokenize('a'.repeat(300)), ValidationError);
  assert.throws(() => tokenize('123 !!! 456'), ValidationError);
  assert.throws(() => tokenize(42), ValidationError);
});

test('tokenize refuses blocked words but keeps the rest', () => {
  const r = tokenize('dasar bangsat hujan');
  assert.deepEqual(r.words, ['dasar', 'hujan']);
  assert.deepEqual(r.blocked, ['bangsat']);
});

test('price rises with demand and decays by half-life', () => {
  assert.equal(priceFor(0), RULES.basePrice);
  assert.ok(priceFor(1) > priceFor(0));
  assert.ok(priceFor(10) > priceFor(1));
  assert.ok(Math.abs(decayHeat(8, RULES.halfLifeMs) - 4) < 1e-9);
});

for (const [name, makeStore] of [['memory', () => new MemoryStore()], ['sqlite', () => new SqlStore(':memory:')]]) {
  test(`${name}: first mention is an IPO and moves the price up`, () => {
    const now = clock();
    const events = [];
    const m = new Market(makeStore(), { now, onEvent: (type) => events.push(type) });
    const r = m.submit('senja di pelabuhan', 'a');
    assert.deepEqual(r.ipos, ['senja', 'di', 'pelabuhan']); // "di" is a blue chip, still listed
    assert.ok(r.order.fills.every((f) => f.price > 100));
    assert.ok(events.includes('order') && events.includes('ipo'));
    const q = m.quote('senja');
    assert.equal(q.volumeTotal, 1);
    assert.equal(q.candles.length, 1);
  });

  test(`${name}: one visitor repeating a word gets diminishing returns`, () => {
    const now = clock();
    const m = new Market(makeStore(), { now });
    const solo = [];
    for (let i = 0; i < 5; i++) solo.push(m.submit('durian', 'same').order.fills[0].weight);
    assert.deepEqual(solo, [1, 0.5, 0.33, 0.25, 0.2]);
    const crowd = new Market(makeStore(), { now });
    for (let i = 0; i < 5; i++) crowd.submit('durian', `p${i}`);
    assert.ok(crowd.quote('durian').price > m.quote('durian').price);
  });

  test(`${name}: auto reject halts a word that jumps 50% in five minutes`, () => {
    const now = clock();
    const halts = [];
    const m = new Market(makeStore(), { now, onEvent: (t, p) => t === 'halt' && halts.push(p) });
    let i = 0;
    while (!halts.length && i < 40) m.submit('viral', `v${i++}`);
    assert.equal(halts.length, 1);
    const frozen = m.quote('viral').price;
    m.submit('viral', 'late');
    assert.equal(m.quote('viral').price, frozen, 'halted words do not move');
    assert.ok(m.quote('viral').halted);
    now.advance(RULES.haltMs + 1);
    assert.ok(!m.quote('viral').halted);
  });

  test(`${name}: decay tick lowers prices and records the index`, () => {
    const now = clock();
    const m = new Market(makeStore(), { now });
    m.submit('hujan deras', 'a'); m.submit('hujan', 'b');
    const before = m.quote('hujan').price;
    now.advance(RULES.halfLifeMs);
    const changed = m.decayTick();
    assert.ok(changed.some((c) => c.word === 'hujan'));
    assert.ok(m.quote('hujan').price < before);
    assert.ok(m.store.candles('^IHK', 0).length >= 1);
  });

  test(`${name}: daily close writes a report and resets the reference`, () => {
    const now = clock(Date.UTC(2026, 11, 13, 14, 0)); // 23:00 WIT
    const m = new Market(makeStore(), { now });
    assert.equal(m.closeIfDue(), null); // first run only remembers the day
    m.submit('kopi susu', 'a'); m.submit('kopi', 'b');
    now.advance(2 * 3600_000); // 01:00 WIT next day
    const report = m.closeIfDue();
    assert.equal(report.day, '2026-12-13');
    assert.equal(report.topGainers[0].word, 'kopi');
    const q = m.quote('kopi');
    assert.equal(q.volumeDay, 0);
    assert.equal(q.changePct, 0);
    assert.equal(m.closeIfDue(), null, 'close runs once per day');
    assert.equal(marketDay(now()), '2026-12-14');
  });

  test(`${name}: snapshot lists gainers, newest words and order count`, () => {
    const now = clock();
    const m = new Market(makeStore(), { now });
    m.submit('mangga manis', 'a'); m.submit('mangga', 'b');
    const s = m.snapshot();
    assert.equal(s.gainers[0].word, 'mangga');
    assert.equal(s.listed, 2);
    assert.equal(s.ordersToday, 2);
    assert.equal(m.store.recentOrders(5).length, 2);
  });
}

test('sqlite: a failing order rolls back completely', () => {
  const store = new SqlStore(':memory:');
  const m = new Market(store, { now: clock() });
  const original = store.insertOrder.bind(store);
  store.insertOrder = () => { throw new Error('disk full'); };
  assert.throws(() => m.submit('pelangi', 'a'));
  assert.equal(store.getWord('pelangi'), null);
  store.insertOrder = original;
  m.submit('pelangi', 'a');
  assert.equal(store.recentOrders(5)[0].id, 1);
});

for (const [name, makeStore] of [['memory', () => new MemoryStore()], ['sqlite', () => new SqlStore(':memory:')]]) {
  test(`${name}: a sentence is a certificate that gains when others echo its words`, () => {
    const now = clock();
    const m = new Market(makeStore(), { now });
    const early = m.submit('bakso https://spam.id malang bangsat', 'pioneer');
    assert.match(early.receipt, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal(early.order.text, 'bakso malang •••');
    for (let i = 0; i < 4; i++) m.submit('bakso enak', `crowd${i}`);
    const cert = m.certificateByReceipt(early.receipt.toLowerCase());
    assert.deepEqual(cert.founded, ['bakso', 'malang']);
    assert.ok(cert.returnPct > 0, 'early writer is in profit');
    assert.equal(m.quote('bakso').founder.id, early.order.id);
    const board = m.leaderboard();
    assert.ok(board.best.some((c) => c.id === early.order.id && c.returnPct > 0));
    assert.equal(board.founders[0].id, early.order.id);
    assert.equal(m.certificateByReceipt('ZZZZ-ZZZZ'), null);
  });

  test(`${name}: certificates lose value as demand decays`, () => {
    const now = clock();
    const m = new Market(makeStore(), { now });
    const r = m.submit('gerimis sore', 'a');
    now.advance(RULES.halfLifeMs * 4);
    assert.ok(m.certificateByReceipt(r.receipt).returnPct < 0);
  });
}
