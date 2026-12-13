// Entry point: open the database, start HTTP, start the scheduled jobs.

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { SqlStore } from './db.js';
import { createApp } from './app.js';
import { startJobs } from './jobs.js';

const config = loadConfig();
const here = dirname(fileURLToPath(import.meta.url));
if (config.dbPath !== ':memory:') mkdirSync(dirname(resolve(config.dbPath)), { recursive: true });

const store = new SqlStore(config.dbPath);
const { server, market, hub, ticks, limiters } = createApp({
  store, config, staticDir: resolve(here, '../docs'),
});

const stopJobs = startJobs([
  { name: 'decay', everyMs: config.tickMs, run: ticks },
  { name: 'daily-close', everyMs: 60_000, runAtStart: true, verbose: true, run: () => market.closeIfDue() },
  { name: 'prune', everyMs: 6 * 3600_000, runAtStart: true, verbose: true, run: () => market.prune() },
  { name: 'sweep-limits', everyMs: 60_000, run: () => limiters.forEach((l) => l.sweep()) },
]);

server.listen(config.port, config.host, () => {
  console.log(`Pasar Kata buka di http://localhost:${config.port}`);
});

function shutdown(signal) {
  console.log(`${signal}: menutup pasar...`);
  stopJobs();
  hub.closeAll();
  server.close(() => { store.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
