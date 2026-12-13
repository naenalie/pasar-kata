// Token bucket per client. Each client has `capacity` tokens that refill at
// `refillPerSec`. A request spends one token; with none left it gets a 429.

export class RateLimiter {
  constructor({ capacity, refillPerSec, now = () => Date.now() }) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.now = now;
    this.buckets = new Map();
  }

  /** @returns {{ ok: boolean, remaining: number, retryAfterSec: number }} */
  take(key, cost = 1) {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b) { b = { tokens: this.capacity, at: t }; this.buckets.set(key, b); }
    b.tokens = Math.min(this.capacity, b.tokens + ((t - b.at) / 1000) * this.refillPerSec);
    b.at = t;
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return { ok: true, remaining: Math.floor(b.tokens), retryAfterSec: 0 };
    }
    return { ok: false, remaining: 0, retryAfterSec: Math.ceil((cost - b.tokens) / this.refillPerSec) };
  }

  /** Forget full buckets so memory does not grow forever. */
  sweep() {
    const t = this.now();
    for (const [k, b] of this.buckets) {
      if (b.tokens + ((t - b.at) / 1000) * this.refillPerSec >= this.capacity) this.buckets.delete(k);
    }
  }
}
