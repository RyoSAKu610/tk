#!/usr/bin/env node
/**
 * Operational soak test: use a running deployment the way pages do for a while
 * and compare what it serves with Hyperliquid directly.
 *
 *   npm run soak -- <url> [minutes=10]
 *
 * Every 5 s it reads books, trades, candles and the market list and checks
 *   - every request succeeds,
 *   - books are current by their own exchange timestamp (not by our fetch time),
 *   - trades: nothing Hyperliquid reports inside our window is missing,
 *   - candles: closed candles are identical, the forming one is not behind,
 *   - prices agree with Hyperliquid's order book.
 * Prints one line per minute and a JSON summary; exits non-zero on any problem.
 */

const base = (process.argv[2] ?? 'http://127.0.0.1:4173').replace(/\/$/, '');
const minutes = Number(process.argv[3] ?? 10);
const HL = 'https://api.hyperliquid.xyz/info';
const COINS = ['BTC', 'ETH', 'SOL'];
const MINUTE = 60_000;
if (!(minutes > 0)) throw new Error('minutes must be a positive number');

const stats = {
  requests: 0, failed: 0, websocket: 0, rest: 0,
  book_age_ms: [], price_diff_pct: [], latency_ms: [],
  trades_compared: 0, trades_missing: 0, candles_compared: 0, candles_wrong: 0, forming_behind: 0, direct_unavailable: 0,
};
const problems = [];
const problem = (kind, detail) => { problems.push({ at: new Date().toISOString(), kind, detail }); console.log(`PROBLEM ${kind}: ${detail}`); };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function site(path) {
  stats.requests += 1;
  const started = performance.now();
  try {
    const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(20_000) });
    const body = await response.json();
    stats.latency_ms.push(Math.round(performance.now() - started));
    if (response.status !== 200) throw new Error(`HTTP ${response.status} ${body.code}: ${body.detail}`);
    if (body.meta.delivery === 'websocket') stats.websocket += 1; else stats.rest += 1;
    return body;
  } catch (error) {
    stats.failed += 1;
    problem('request', `${path} ${error.message}`);
    return null;
  }
}

async function direct(body) {
  try {
    const response = await fetch(HL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    const data = response.ok ? await response.json() : null;
    if (data === null) throw new Error(`HTTP ${response.status}`);
    return data;
  } catch {
    stats.direct_unavailable += 1; // our own comparison call failed; not a defect of the site
    return null;
  }
}

async function checkBook(coin) {
  const body = await site(`/v1/markets/${coin}/book`);
  if (!body) return;
  const age = Date.now() - body.data.time;
  stats.book_age_ms.push(age);
  if (age > 10_000) problem('stale-book', `${coin} book is ${age} ms old (${body.meta.delivery})`);
  if (!(body.data.best_bid < body.data.best_ask)) problem('crossed-book', `${coin} ${body.data.best_bid}/${body.data.best_ask}`);
}

async function checkTrades(coin) {
  // Ask Hyperliquid first: everything it already reports must be in our later answer.
  const reference = await direct({ type: 'recentTrades', coin });
  await sleep(1_500); // the stream runs ~0.4 s behind (p95 0.6 s)
  const body = await site(`/v1/markets/${coin}/trades`);
  if (!reference || !body?.data.length) return;
  const have = new Set(body.data.map((t) => t.tid));
  const oldest = body.data.at(-1).time;
  const expected = reference.filter((t) => t.time > oldest);
  const missing = expected.filter((t) => !have.has(t.tid));
  stats.trades_compared += expected.length;
  // REST answers may come from the 3 s cache, i.e. from before the reference call.
  const real = missing.filter((t) => body.meta.delivery === 'websocket' || t.time < Date.parse(body.meta.fetched_at) - 2_000);
  stats.trades_missing += real.length;
  if (real.length) problem('missing-trades', `${coin} ${real.length} of ${expected.length} (${body.meta.delivery})`);
}

async function checkCandles(coin, interval, step) {
  const body = await site(`/v1/markets/${coin}/candles?interval=${interval}&limit=30`);
  if (!body?.data.length) return;
  const reference = await direct({ type: 'candleSnapshot', req: { coin, interval, startTime: body.data[0].time_open, endTime: Date.now() } });
  if (!reference) return;
  const byOpen = new Map(reference.map((c) => [c.t, c]));
  const servedAt = Date.parse(body.meta.fetched_at);
  for (const c of body.data) {
    const r = byOpen.get(c.time_open);
    // A candle that closed within the last seconds may still have been settling when served.
    if (!r || c.time_open + step > servedAt - 3_000) continue;
    stats.candles_compared += 1;
    if (Number(r.o) !== c.open || Number(r.h) !== c.high || Number(r.l) !== c.low || Number(r.c) !== c.close || Number(r.v) !== c.volume_base) {
      stats.candles_wrong += 1;
      problem('wrong-candle', `${coin} ${interval} ${new Date(c.time_open).toISOString()} site close ${c.close} vol ${c.volume_base} vs ${r.c} ${r.v} (${body.meta.delivery})`);
    }
  }
  const newest = Math.max(...reference.map((c) => c.t));
  if (body.data.at(-1).time_open < newest && Date.now() - newest > 15_000) {
    stats.forming_behind += 1;
    problem('forming-behind', `${coin} ${interval} newest candle ${new Date(body.data.at(-1).time_open).toISOString()}`);
  }
}

async function checkPrices() {
  const body = await site('/v1/markets?limit=20');
  const book = await direct({ type: 'l2Book', coin: 'BTC' });
  const row = body?.data.find((m) => m.coin === 'BTC');
  if (!row || !book) return;
  const mid = (Number(book.levels[0][0].px) + Number(book.levels[1][0].px)) / 2;
  const diff = Math.abs(row.mid_px - mid) / mid * 100;
  stats.price_diff_pct.push(diff);
  if (diff > 0.5) problem('price', `BTC mid ${row.mid_px} vs book ${mid} (${diff.toFixed(2)} %)`);
}

const quantile = (list, p) => (list.length ? [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) * p)] : null);
const started = Date.now();
console.log(`Soak ${base} for ${minutes} min from ${new Date().toISOString()}`);

let first = null;
let last = null;
let maxWeight = 0;
for (let round = 0; Date.now() - started < minutes * MINUTE; round += 1) {
  const roundStarted = Date.now();
  const coin = COINS[round % COINS.length];
  const jobs = [checkBook(coin)];
  if (round % 3 === 0) jobs.push(checkTrades(COINS[Math.floor(round / 3) % COINS.length]));
  if (round % 3 === 1) {
    // Mostly 1m: every close is a chance to serve a candle that never became final.
    const turn = Math.floor(round / 3) % 5;
    jobs.push(turn < 4 ? checkCandles(['BTC', 'ETH', 'SOL', 'HYPE'][turn], '1m', MINUTE) : checkCandles('ETH', '15m', 15 * MINUTE));
  }
  if (round % 3 === 2) jobs.push(checkPrices());
  await Promise.all(jobs);
  if (round % 12 === 0) {
    const status = await site('/v1/status');
    if (status) {
      last = status.data;
      first ??= last;
      maxWeight = Math.max(maxWeight, last.client.weightUsedLastMinute);
      console.log(`${new Date().toISOString().slice(11, 19)} requests=${stats.requests} failed=${stats.failed} ws=${stats.websocket} rest=${stats.rest} trades ${stats.trades_compared - stats.trades_missing}/${stats.trades_compared} candles ${stats.candles_compared - stats.candles_wrong}/${stats.candles_compared} weight=${last.client.weightUsedLastMinute} feed=${last.feed?.state} reconnects=${last.feed?.reconnects ?? '-'}`);
    }
  }
  await sleep(Math.max(0, 5_000 - (Date.now() - roundStarted)));
}

const summary = {
  url: base, from: new Date(started).toISOString(), to: new Date().toISOString(), runtime: last?.runtime ?? null,
  requests: stats.requests, failed: stats.failed, served_by_websocket: stats.websocket, served_by_rest: stats.rest,
  latency_ms: { p50: quantile(stats.latency_ms, 0.5), p95: quantile(stats.latency_ms, 0.95) },
  book_age_ms: { p50: quantile(stats.book_age_ms, 0.5), max: Math.max(0, ...stats.book_age_ms) },
  btc_price_diff_pct_max: Number(Math.max(0, ...stats.price_diff_pct).toFixed(4)),
  trades: { compared: stats.trades_compared, missing: stats.trades_missing },
  closed_candles: { compared: stats.candles_compared, wrong: stats.candles_wrong, forming_behind: stats.forming_behind },
  upstream: { weight_per_min_max: maxWeight, failures: last ? last.client.failures - first.client.failures : null, retries: last ? last.client.retries - first.client.retries : null },
  feed_reconnects: last?.feed?.reconnects ?? null,
  comparison_calls_unavailable: stats.direct_unavailable,
  problems: problems.length,
};
console.log(JSON.stringify(summary, null, 2));
process.exit(problems.length || !stats.trades_compared || !stats.candles_compared ? 1 : 0);
