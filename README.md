# Pasar Kata

**A live stock exchange for words, where writing is the only way to trade.**

Every sentence a visitor types is a buy order for each word in it. Words that many people write get more expensive; words nobody writes slowly lose value. The first sentence to use a word "IPOs" it and becomes its founder. Each sentence is also a share certificate: it was bought at the sum of its words' prices, and it gains when other people later write the same words. All visitors see the same market move in real time.

Built for a **Back End Web Development** course: the interesting part is the server, not the page. The site text is in Bahasa Indonesia.

- Live demo (runs the engine in your browser when the server is offline): https://naenalie.github.io/pasar-kata/
- Server: Node.js 22, no framework and no npm dependencies.

## Research notes

Pasar Kata is written up like a small thesis project: what problem it looks at, what already exists, what is new, how it was built and how it was checked.

### Background

Online, attention decides what is valuable, but nobody can see that value move. Trend charts show how popular a word *was*; they do not reward the person who wrote it first, and they are easy to inflate by one loud account. A back-end course is a good place to ask what a fair, live, shared "price of a word" would need from a server: one source of truth, real-time fan-out to every visitor, rules that cannot be bypassed from the browser, and jobs that keep running when nobody is watching.

### What already exists, and how this differs

Before building, I searched GitHub, the open web, itch.io, Product Hunt, Hacker News, Reddit, board-game sites and academic search results.

| Prior work | What is traded | What moves the price | Difference from Pasar Kata |
|---|---|---|---|
| Trendio (2006) | words in the news | how often newspapers print them; players buy and sell | players are spectators of the media; writing does nothing |
| Mentioned | "will this word be said?" | prediction-market trading | a bet on someone else's speech |
| Wordex (GitHub) | words | buying and selling with play money | trading is a separate action from writing |
| Letter Tycoon, Word Market (board games), Letter Ledger, The Market for Vowels, WORD MARKET (GitHub) | letters | spelling words in a game economy | letters, not words, and a closed game |
| Papers on NLP and stock prices | real company shares | news text predicts the market | text predicts prices; here text *is* the price |

None of them, as far as I could find, makes the act of writing the only trade, or treats each sentence as a share whose value depends on what strangers write afterwards.

### Contribution

1. **Writing is the trade.** There is no buy or sell button. A sentence is a buy order for every word in it.
2. **Sentence as share certificate.** Each sentence is bought at the sum of its words' prices at that moment and is re-valued live. It gains only when *other people* later write the same words.
3. **Founders.** The first sentence to use a word lists it (IPO) and is remembered as that word's founder.
4. **Anti-pump rules built for language.** A repeated word from the same person counts less each time, very common words (*yang, di, dan*…) are "blue chips" that barely move, and a word that rises 50% within five minutes is halted for ten minutes (the Indonesian exchange calls this *auto reject atas*).
5. **A daily market close** at midnight WIT with a written report, run by a server job even when nobody has the page open.

### Method

- Pricing is a closed formula over decaying demand ("heat"), so the price is always reproducible from stored numbers (see *Pricing* below).
- The rules live in one module (`docs/engine/market.js`) behind a storage interface, so the exact same code runs on the server with SQLite and in the browser demo in memory.
- The server is plain Node.js 22 with no dependencies, so every back-end concern (routing, validation, rate limiting, SSE, migrations, jobs) is visible in the code instead of hidden in a framework.

### Evaluation

`npm run experiment` runs four reproducible experiments (fake clock, seeded randomness). Results on a 2026 cloud container:

**E1. Can one person pump a word?** Price of *kopi* after *n* sentences sent 20 seconds apart.

| n | one person | n different people |
|---|---|---|
| 5 | 125.20 | 151.40 |
| 10 | 131.59 | 151.11 |
| 30 | 141.11 | 149.96 |
| 60 | 148.92 | 225.36 |

One person gains far less than a crowd. A fast crowd is also held at about +50% by the auto-reject halt until the halt ends, which is the intended brake on sudden spikes.

**E2. Does writing early pay off?** 200 writers over four hours; a new word, *hujan*, starts rare and becomes popular. Average return of sentences containing *hujan*, by when they were written:

| written in | sentences | average return |
|---|---|---|
| founder sentence | 1 | +203.95% |
| first quarter | 5 | +146.10% |
| second quarter | 10 | +57.61% |
| third quarter | 20 | +26.94% |
| last quarter | 30 | +6.72% |

Early writers are rewarded, and the reward shrinks as the word becomes common.

**E3. Do forgotten words lose value?** Price of *senja* after it stops being written: 172.08 → 139.21 (3 h) → 120.67 (6 h) → 105.42 (12 h) → 100.34 (24 h). The three-hour half-life brings it back to the listing price within a day.

**E4. Throughput.** 5,000 orders of eight words each into the real SQLite store took about 0.85 s (≈5,900 orders per second, one process). The rate limiter allows one order per five seconds per visitor, so the database is not the bottleneck.

### Limits

- The free host restarts with an empty disk, so the market history resets on each deploy.
- Visitors are identified by a salted daily hash of their IP address, which a determined person can change.
- The experiments use simulated writers; behaviour with real crowds has not been measured.

## Architecture

```
browser ──HTTP──▶ node:http router ──▶ Market (rules) ──▶ Store ──▶ SQLite (node:sqlite)
   ▲                    │                    │
   └──── SSE stream ◀── SseHub ◀── events ───┘
                         ▲
              scheduled jobs (decay, daily close, prune)
```

| Layer | File | Responsibility |
|---|---|---|
| Entry point | `server/main.js` | opens the database, starts HTTP and the jobs, shuts down cleanly on SIGTERM |
| HTTP | `server/app.js` | routing, JSON parsing with a size cap, validation, error format, CORS allow-list, security headers, static files |
| Real-time | `server/sse.js` | Server-Sent Events hub: broadcast, per-client connection cap, heartbeats, `Last-Event-ID` replay |
| Rate limiting | `server/ratelimit.js` | token bucket per client |
| Jobs | `server/jobs.js` | interval scheduler for decay ticks, the daily close and pruning |
| Storage | `server/db.js` | schema, versioned migrations, prepared statements, transactions |
| Domain | `docs/engine/market.js` | the market rules; knows nothing about HTTP or SQL |
| Pricing | `docs/engine/pricing.js` | every number that decides a price |
| Input | `docs/engine/tokenize.js` | validation, normalisation, blocked words |

The domain code talks to a small synchronous **Store interface** (`getWord`, `putWord`, `insertOrder`, `recordPrice`, `transaction`, ...). Two implementations exist:

- `server/db.js` — SQLite, used by the server;
- `docs/engine/memory-store.js` — in memory, used by the tests and by the GitHub Pages demo.

That is the repository pattern: the same rules run against both, and the test suite runs every market test twice, once per store.

### Database

```
words    (word PK, heat, heat_at, prev_close, first_seen, last_seen, volume_day,
          volume_total, blue_chip, halted_until, ref_price, ref_at, founder_order)
orders   (id PK, at, client, text, receipt UNIQUE, cost)      -- one row per sentence
fills    (order_id FK → orders ON DELETE CASCADE, word, price, before, change_pct,
          moved, ipo, halted, weight, PK(order_id, word))      -- one row per word bought
candles  (symbol, t, o, h, l, c, v, PK(symbol, t)) WITHOUT ROWID  -- 1-minute OHLC
closes   (day PK, report JSON)                                 -- daily closing reports
meta     (key PK, value)
```

Design notes:

- **Demand is stored lazily.** `heat` is saved together with `heat_at`; the current demand is computed on read as `heat × 0.5^(elapsed / 3h)`. The decay job only rewrites active rows.
- **Every order is one transaction** (`BEGIN IMMEDIATE ... COMMIT`). If any insert fails, the words, the order and its fills roll back together (there is a test for it).
- **Candles are upserts:** `INSERT ... ON CONFLICT(symbol, t) DO UPDATE SET h = MAX(h, excluded.h), ...` keeps one row per word per minute.
- **Prefix search uses the primary-key index** with a range scan (`word >= ? AND word < ?`) instead of `LIKE`.
- **Migrations** are numbered and tracked with `PRAGMA user_version`.
- **Privacy:** IP addresses are never stored. `orders.client` is a SHA-256 of the IP with a salt that changes every day. Receipts are returned only to the writer and never broadcast.

### API

| Method | Path | Returns |
|---|---|---|
| GET | `/api/health` | uptime, open streams, listed words |
| GET | `/api/market` | index, top gainers/losers, most active, newest IPOs, halted words |
| POST | `/api/orders` | `{"text": "..."}` → the fills, the receipt code, IPOs, halts |
| GET | `/api/orders?limit=30` | recent sentences with their fills |
| GET | `/api/words?q=ko` | prefix search |
| GET | `/api/words/:word?range=1h\|6h\|24h\|7d` | quote, founder sentence, 1-minute candles |
| GET | `/api/certificates/:code` | one sentence's cost, value and return |
| GET | `/api/leaderboard` | best and worst sentences, top founders (last 7 days) |
| GET | `/api/index?range=24h` | IHK (word price index) with candles |
| GET | `/api/closes?limit=7` | daily closing reports |
| GET | `/api/stream` | Server-Sent Events: `hello`, `order`, `ipo`, `halt`, `ticks`, `close` |

Errors always look like `{"error": {"code": "terlalu_cepat", "message": "..."}}` with a matching status: 400 invalid input, 404 unknown word or route, 405 wrong method, 413 body over 2 KB, 415 not JSON, 429 rate limited (with `Retry-After`), 503 too many streams.

### Real-time: why SSE and not WebSockets

Updates only flow from server to browser; orders are ordinary POSTs. Server-Sent Events fit that exactly: plain HTTP, automatic reconnect in the browser, and `Last-Event-ID` so a reconnecting tab replays what it missed from a 200-event backlog. Each client may hold 4 streams and the server caps the total, so one tab cannot exhaust connections. A comment line every 15 s keeps proxies from closing idle streams.

### Protection

- **Validation:** max 280 characters, 30 words, words of 2–24 letters (hyphenated reduplication like `anak-anak` is one word), links and @mentions stripped, a short list of slurs refused.
- **Rate limits:** token buckets per client: 6 sentences at once, then one every 5 seconds; 120 API reads, refilling 2 per second.
- **Market-level anti-manipulation:** the k-th repeat of a word by the same visitor within 10 minutes counts `1/(k+1)`; a word that rises 50% inside 5 minutes is halted for 10 minutes (the Indonesian exchange calls this *auto reject atas*).
- **HTTP hygiene:** body size cap checked both from `Content-Length` and while streaming, request timeouts, `Content-Security-Policy`, `X-Content-Type-Options`, path-traversal guard on static files, CORS only for listed origins.

### Scheduled jobs

| Job | Every | Does |
|---|---|---|
| decay | 30 s | applies decay to active words, writes candles, updates the index, broadcasts `ticks` |
| daily-close | 1 min | if the date in Asia/Jayapura (UTC+9) changed, writes the closing report, moves `prev_close`, resets daily volume, broadcasts `close`; also catches up after downtime |
| prune | 6 h | deletes orders and candles older than 7 days |
| sweep-limits | 1 min | forgets full rate-limit buckets |

### Pricing

```
price  = 100 × (1 + heat / 5) ^ 0.6
heat  += weight per mention       (1, or 0.2 for very common words; /(k+1) for repeats)
heat   = heat × 0.5 ^ (Δt / 3 h)
IHK    = 1000 × mean(price / prev_close) over the 30 most demanded words
```

## Run it

Requires Node.js 22.13 or newer (for the built-in `node:sqlite`).

```bash
npm start            # http://localhost:8080
npm test             # 26 tests: engine on both stores + HTTP integration
```

Environment variables: `PORT`, `DB_PATH` (default `./data/pasar-kata.sqlite`), `TRUST_PROXY=1` behind a proxy, `ALLOWED_ORIGINS` (comma-separated), `MAX_STREAMS`.

```bash
curl -X POST localhost:8080/api/orders -H 'Content-Type: application/json' \
     -d '{"text": "hujan sore bikin pengen pisang goreng"}'
curl -N localhost:8080/api/stream
```

## Deploy

`render.yaml` describes a free Render web service: on Render choose **New → Blueprint** and pick this repository. The free plan has no persistent disk, so the SQLite file resets when the service restarts; for a permanent market, attach a disk and point `DB_PATH` at it.

The `docs/` folder is the web client. The Node server serves it, and GitHub Pages serves the same folder. On Pages, the page first tries the API and otherwise runs the same engine in the browser with simulated visitors, clearly labelled as a simulation.

## Project layout

```
server/        Node.js back end (HTTP, SSE, SQLite, jobs, rate limits)
docs/          web client, also the GitHub Pages site
docs/engine/   market rules shared by server and browser
test/          node:test suites
scripts/       reproducible experiments for the Evaluation section
```

## License

MIT © naenalie
