// Server-Sent Events hub: one long-lived HTTP response per browser tab.
// The server writes `event:` / `data:` frames; the browser's EventSource
// reconnects by itself and sends Last-Event-ID so it can catch up.

export class SseHub {
  constructor({ maxClients = 500, maxPerClient = 4, heartbeatMs = 15_000, backlog = 200 } = {}) {
    this.clients = new Set();
    this.perKey = new Map();
    this.maxClients = maxClients;
    this.maxPerClient = maxPerClient;
    this.seq = 0;
    this.backlog = [];           // recent frames for Last-Event-ID replay
    this.backlogSize = backlog;
    this.timer = setInterval(() => this.heartbeat(), heartbeatMs);
    this.timer.unref?.();
  }

  get size() { return this.clients.size; }

  /** @returns {boolean} false when the connection was refused */
  connect(req, res, key, hello) {
    const mine = this.perKey.get(key) || 0;
    if (this.clients.size >= this.maxClients || mine >= this.maxPerClient) return false;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    const client = { res, key };
    this.clients.add(client);
    this.perKey.set(key, mine + 1);

    const lastId = Number(req.headers['last-event-id'] || 0);
    if (lastId) {
      for (const f of this.backlog) if (f.id > lastId) res.write(f.text);
    }
    if (hello) res.write(frame('hello', this.seq, hello));

    req.on('close', () => {
      this.clients.delete(client);
      const n = (this.perKey.get(key) || 1) - 1;
      if (n <= 0) this.perKey.delete(key); else this.perKey.set(key, n);
    });
    return true;
  }

  broadcast(event, data) {
    const id = ++this.seq;
    const text = frame(event, id, data);
    this.backlog.push({ id, text });
    if (this.backlog.length > this.backlogSize) this.backlog.shift();
    for (const c of this.clients) c.res.write(text);
  }

  heartbeat() {
    for (const c of this.clients) c.res.write(`: detak ${Date.now()}\n\n`);
  }

  closeAll() {
    clearInterval(this.timer);
    for (const c of this.clients) c.res.end();
    this.clients.clear();
  }
}

function frame(event, id, data) {
  return `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
