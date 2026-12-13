// All settings come from environment variables, with safe defaults for local dev.

const list = (v, d) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : d);

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 8080),
    host: env.HOST || '0.0.0.0',
    dbPath: env.DB_PATH || './data/pasar-kata.sqlite',
    trustProxy: env.TRUST_PROXY === '1',
    allowedOrigins: list(env.ALLOWED_ORIGINS, ['https://naenalie.github.io', 'http://localhost:8080']),
    maxBodyBytes: 2048,
    orderBurst: 6,              // a visitor may send 6 sentences at once...
    orderRefillPerSec: 0.2,     // ...then one every 5 seconds
    maxStreams: Number(env.MAX_STREAMS || 500),
    maxStreamsPerClient: 4,
    tickMs: 30_000,
  };
}
