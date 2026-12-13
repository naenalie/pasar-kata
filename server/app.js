// HTTP layer: routing, validation, rate limits, CORS, static files and the
// SSE stream. No framework: just node:http, so every step is visible.

import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { Market, INDEX_SYMBOL, marketDay } from '../docs/engine/market.js';
import { ValidationError, normaliseWord } from '../docs/engine/tokenize.js';
import { RateLimiter } from './ratelimit.js';
import { SseHub } from './sse.js';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.json': 'application/json; charset=utf-8', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

export class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message); this.status = status; this.code = code; this.headers = headers;
  }
}

export function createApp({ store, staticDir, config, now = () => Date.now(), log = console }) {
  const hub = new SseHub({ maxClients: config.maxStreams, maxPerClient: config.maxStreamsPerClient });
  const market = new Market(store, {
    now,
    onEvent: (type, payload) => {
      if (type === 'order') hub.broadcast('order', payload);
      else if (type === 'ipo') hub.broadcast('ipo', payload);
      else if (type === 'halt') hub.broadcast('halt', payload);
      else if (type === 'close') hub.broadcast('close', payload);
    },
  });
  const orderLimit = new RateLimiter({ capacity: config.orderBurst, refillPerSec: config.orderRefillPerSec, now });
  const readLimit = new RateLimiter({ capacity: 120, refillPerSec: 2, now });
  let salt = { day: '', value: '' };

  // Stored client ids are salted hashes; the salt changes every day, so an
  // id cannot be linked back to an address or across days.
  const clientId = (ip) => {
    const day = marketDay(now());
    if (salt.day !== day) salt = { day, value: randomBytes(16).toString('hex') };
    return createHash('sha256').update(salt.value + ip).digest('hex').slice(0, 16);
  };

  const ipOf = (req) => {
    if (config.trustProxy) {
      const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (fwd) return fwd;
    }
    return req.socket.remoteAddress || 'unknown';
  };

  const routes = [
    ['GET', /^\/api\/health$/, () => ({
      ok: true, uptimeSec: Math.round(process.uptime()), streams: hub.size,
      listed: store.allWords().length, day: marketDay(now()),
    })],
    ['GET', /^\/api\/market$/, () => market.snapshot()],
    ['GET', /^\/api\/orders$/, (req, url) => store.recentOrders(intParam(url, 'limit', 30, 1, 100))],
    ['POST', /^\/api\/orders$/, async (req, url, m, ip) => {
      const limit = orderLimit.take(ip);
      if (!limit.ok) {
        throw new HttpError(429, 'terlalu_cepat',
          `Pelan-pelan. Coba lagi dalam ${limit.retryAfterSec} detik.`,
          { 'Retry-After': String(limit.retryAfterSec) });
      }
      const body = await readJson(req, config.maxBodyBytes);
      if (typeof body?.text !== 'string') {
        throw new HttpError(400, 'teks_wajib', 'Kirim JSON seperti {"text": "kalimatmu"}.');
      }
      return { status: 201, body: market.submit(body.text, clientId(ip)) };
    }],
    ['GET', /^\/api\/words$/, (req, url) => {
      const q = normaliseWord(url.searchParams.get('q') || '') || (url.searchParams.get('q') || '').toLowerCase().replace(/[^a-zà-ÿ\-']/g, '');
      if (!q) return [];
      return market.search(q.slice(0, 24), intParam(url, 'limit', 10, 1, 30));
    }],
    ['GET', /^\/api\/words\/([^/]+)$/, (req, url, m) => {
      const word = normaliseWord(decodeURIComponent(m[1]));
      if (!word) throw new HttpError(400, 'kata_tidak_valid', 'Itu bukan kata yang bisa diperdagangkan.');
      const quote = market.quote(word, rangeMs(url));
      if (!quote) throw new HttpError(404, 'belum_tercatat', `"${word}" belum pernah ditulis siapa pun. Jadilah yang pertama.`);
      return quote;
    }],
    ['GET', /^\/api\/index$/, (req, url) => ({
      ...market.index(), candles: store.candles(INDEX_SYMBOL, now() - rangeMs(url)),
    })],
    ['GET', /^\/api\/certificates\/([A-Za-z0-9-]{4,12})$/, (req, url, m) => {
      const cert = market.certificateByReceipt(m[1]);
      if (!cert) throw new HttpError(404, 'kode_tidak_ada', 'Kode lembar saham itu tidak ditemukan.');
      return cert;
    }],
    ['GET', /^\/api\/leaderboard$/, (req, url) => market.leaderboard({ limit: intParam(url, 'limit', 10, 1, 30) })],
    ['GET', /^\/api\/closes$/, (req, url) => store.listCloses(intParam(url, 'limit', 7, 1, 30))],
  ];

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const ip = ipOf(req);
    const origin = req.headers.origin;
    const cors = corsHeaders(origin, config.allowedOrigins);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...cors, 'Access-Control-Max-Age': '600' });
      return res.end();
    }

    if (url.pathname === '/api/stream') {
      Object.entries(cors).forEach(([k, v]) => res.setHeader(k, v));
      const ok = hub.connect(req, res, ip, { snapshot: market.snapshot(), orders: store.recentOrders(20) });
      if (!ok) send(res, 503, { error: { code: 'penuh', message: 'Terlalu banyak koneksi langsung. Coba sebentar lagi.' } }, cors);
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      try {
        if (!readLimit.take(ip).ok) throw new HttpError(429, 'terlalu_cepat', 'Terlalu banyak permintaan.', { 'Retry-After': '5' });
        const route = routes.find(([method, re]) => re.test(url.pathname) && method === req.method);
        if (!route) {
          const exists = routes.some(([, re]) => re.test(url.pathname));
          throw exists
            ? new HttpError(405, 'metode_salah', 'Metode tidak didukung di alamat ini.')
            : new HttpError(404, 'tidak_ada', 'Alamat API tidak ditemukan.');
        }
        const out = await route[2](req, url, url.pathname.match(route[1]), ip);
        const isWrapped = out && typeof out === 'object' && 'status' in out && 'body' in out;
        return send(res, isWrapped ? out.status : 200, isWrapped ? out.body : out, cors);
      } catch (err) {
        if (err instanceof HttpError || err instanceof ValidationError) {
          return send(res, err.status, { error: { code: err.code, message: err.message } }, { ...cors, ...(err.headers || {}) });
        }
        log.error(err);
        return send(res, 500, { error: { code: 'galat_server', message: 'Server tersandung. Coba lagi.' } }, cors);
      }
    }

    return serveStatic(staticDir, url.pathname, req, res);
  }

  const server = http.createServer((req, res) => {
    setSecurityHeaders(res);
    handle(req, res).catch((err) => { log.error(err); if (!res.headersSent) send(res, 500, { error: { code: 'galat_server', message: 'Server tersandung.' } }); });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;

  const ticks = () => {
    const changed = market.decayTick();
    if (changed.length) hub.broadcast('ticks', { at: now(), words: changed.slice(0, 200), index: market.index() });
    return { changed: changed.length };
  };

  return { server, market, hub, ticks, limiters: [orderLimit, readLimit] };
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'");
}

function corsHeaders(origin, allowed) {
  if (!origin || !allowed.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Last-Event-ID',
    Vary: 'Origin',
  };
}

function send(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(text);
}

async function readJson(req, maxBytes) {
  const type = String(req.headers['content-type'] || '');
  if (!type.startsWith('application/json')) throw new HttpError(415, 'harus_json', 'Kirim data sebagai application/json.');
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > maxBytes) throw new HttpError(413, 'kebesaran', 'Data terlalu besar.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'kebesaran', 'Data terlalu besar.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
    throw new HttpError(400, 'json_rusak', 'JSON-nya tidak bisa dibaca.');
  }
}

function intParam(url, name, def, min, max) {
  const n = Number.parseInt(url.searchParams.get(name) ?? '', 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

function rangeMs(url) {
  const r = url.searchParams.get('range');
  return { '1h': 3600_000, '6h': 6 * 3600_000, '24h': 24 * 3600_000, '7d': 7 * 24 * 3600_000 }[r] ?? 24 * 3600_000;
}

async function serveStatic(root, pathname, req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  let rel = decodeURIComponent(pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = normalize(join(root, rel));
  if (!file.startsWith(normalize(root + sep))) { res.writeHead(403); return res.end(); }
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error('not a file');
    const data = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Cache-Control': extname(file) === '.html' ? 'no-cache' : 'public, max-age=300',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Tidak ditemukan');
  }
}
