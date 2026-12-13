import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { createApp } from '../server/app.js';
import { SqlStore } from '../server/db.js';
import { loadConfig } from '../server/config.js';

async function start(overrides = {}) {
  const config = { ...loadConfig({}), ...overrides };
  const app = createApp({
    store: new SqlStore(':memory:'), config, staticDir: resolve('docs'),
    log: { error() {}, info() {} },
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const stop = () => new Promise((r) => { app.hub.closeAll(); app.server.closeAllConnections(); app.server.close(r); });
  return { ...app, base, stop };
}

const post = (base, body, headers = { 'Content-Type': 'application/json' }) =>
  fetch(`${base}/api/orders`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('POST /api/orders lists words and returns a receipt', async () => {
  const app = await start();
  try {
    const res = await post(app.base, { text: 'Langit Jayapura cerah sekali' });
    assert.equal(res.status, 201);
    const out = await res.json();
    assert.deepEqual(out.ipos, ['langit', 'jayapura', 'cerah', 'sekali']);
    assert.ok(out.receipt);
    const cert = await (await fetch(`${app.base}/api/certificates/${out.receipt}`)).json();
    assert.equal(cert.text, 'Langit Jayapura cerah sekali');
    const quote = await (await fetch(`${app.base}/api/words/Jayapura`)).json();
    assert.equal(quote.word, 'jayapura');
    assert.equal(quote.founder.id, out.order.id);
    const market = await (await fetch(`${app.base}/api/market`)).json();
    assert.equal(market.listed, 4);
    const search = await (await fetch(`${app.base}/api/words?q=ja`)).json();
    assert.equal(search[0].word, 'jayapura');
  } finally { await app.stop(); }
});

test('input validation answers with clear status codes', async () => {
  const app = await start();
  try {
    assert.equal((await post(app.base, { text: '' })).status, 400);
    assert.equal((await post(app.base, { nope: 1 })).status, 400);
    assert.equal((await post(app.base, '{not json')).status, 400);
    assert.equal((await post(app.base, { text: 'halo' }, { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await post(app.base, { text: 'x'.repeat(5000) })).status, 413);
    const err = await (await post(app.base, { text: '!!!' })).json();
    assert.equal(err.error.code, 'tanpa_kata');
    assert.equal((await fetch(`${app.base}/api/words/zzzz`)).status, 404);
    assert.equal((await fetch(`${app.base}/api/nothing`)).status, 404);
    assert.equal((await fetch(`${app.base}/api/market`, { method: 'DELETE' })).status, 405);
    assert.equal((await fetch(`${app.base}/api/certificates/AAAA-AAAA`)).status, 404);
  } finally { await app.stop(); }
});

test('rate limit: the 7th sentence in a burst gets 429 with Retry-After', async () => {
  const app = await start();
  try {
    const codes = [];
    for (let i = 0; i < 7; i++) codes.push((await post(app.base, { text: `kata nomor ${'abcdefg'[i]}` })).status);
    assert.deepEqual(codes, [201, 201, 201, 201, 201, 201, 429]);
    const res = await post(app.base, { text: 'lagi' });
    assert.ok(Number(res.headers.get('retry-after')) >= 1);
  } finally { await app.stop(); }
});

test('SSE stream says hello, then pushes orders live', async () => {
  const app = await start();
  try {
    const ctrl = new AbortController();
    const res = await fetch(`${app.base}/api/stream`, { signal: ctrl.signal });
    assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const waitFor = async (needle) => {
      while (!buf.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) throw new Error('stream ended');
        buf += dec.decode(value);
      }
    };
    await waitFor('event: hello');
    await post(app.base, { text: 'ombak pantai' });
    await waitFor('event: order');
    await waitFor('"text":"ombak pantai"');
    await waitFor('event: ipo');
    assert.ok(!buf.includes('receipt'), 'receipts are never broadcast');
    ctrl.abort();
  } finally { await app.stop(); }
});

test('CORS only for allowed origins; static files cannot escape docs/', async () => {
  const app = await start({ allowedOrigins: ['https://naenalie.github.io'] });
  try {
    const ok = await fetch(`${app.base}/api/market`, { headers: { Origin: 'https://naenalie.github.io' } });
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://naenalie.github.io');
    const bad = await fetch(`${app.base}/api/market`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
    const traversal = await fetch(`${app.base}/..%2fserver%2fdb.js`);
    assert.ok([403, 404].includes(traversal.status));
    const engine = await fetch(`${app.base}/engine/pricing.js`);
    assert.equal(engine.status, 200);
  } finally { await app.stop(); }
});
