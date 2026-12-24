#!/usr/bin/env node
/**
 * End-to-end check against a running deployment (local `npm run dev` or the
 * Cloudflare Worker). Every endpoint is called for real, freshness is checked
 * via meta.fetched_at and the data's own timestamps, price and trades are
 * cross-checked against Hyperliquid directly, and the error paths are exercised.
 *
 *   npm run verify:live                               # http://127.0.0.1:4173
 *   npm run verify:live -- https://tk.example.workers.dev
 *   npm run verify:live -- <url> --no-direct          # skip the direct cross-check
 *
 * Exits non-zero if any check fails.
 */

const args = process.argv.slice(2);
const base = (args.find((a) => !a.startsWith('--')) ?? 'http://127.0.0.1:4173').replace(/\/$/, '');
const direct = !args.includes('--no-direct');
const HL = 'https://api.hyperliquid.xyz/info';
const HL_WS = 'wss://api.hyperliquid.xyz/ws';
/** Most endpoints cache for up to 60 s; the rest is margin, so an answer at the end of its cache time is not an alarm. */
const MAX_AGE_MS = 75_000;
/** A healthy stream shows life every few seconds. */
const MAX_STREAM_AGE_MS = 30_000;

const results = [];
const samples = [];

async function get(path) {
  const started = performance.now();
  const response = await fetch(`${base}${path}`, { headers: { accept: 'application/json' } });
  const body = await response.json().catch(() => null);
  return { status: response.status, body, ms: Math.round(performance.now() - started), headers: response.headers };
}

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(46)} ${detail}`);
}

async function check(name, path, validate, { sample = false, maxAgeMs = MAX_AGE_MS } = {}) {
  try {
    const r = await get(path);
    if (r.status !== 200) {
      record(name, false, `HTTP ${r.status} ${r.body?.code ?? ''} ${r.body?.detail ?? ''}`);
      return null;
    }
    const fetched = Date.parse(r.body.meta?.fetched_at ?? '');
    const age = Date.now() - fetched;
    const problems = [];
    if (!Number.isFinite(fetched)) problems.push('meta.fetched_at missing');
    else if (age > maxAgeMs) problems.push(`stale: fetched ${Math.round(age / 1000)} s ago`);
    if (![HL, HL_WS].includes(r.body.meta?.source)) problems.push(`unexpected source ${r.body.meta?.source}`);
    const message = validate(r.body.data, r.body.meta);
    if (message) problems.push(message);
    record(name, problems.length === 0, problems.join('; ') || `${r.ms} ms · ${r.body.meta.cached ? 'cache' : 'fresh'} · fetched ${r.body.meta.fetched_at}`);
    if (sample) samples.push({ path, fetched_at: r.body.meta.fetched_at, upstream_types: r.body.meta.upstream_types, data: Array.isArray(r.body.data) ? r.body.data.slice(0, 2) : r.body.data });
    return r.body;
  } catch (error) {
    record(name, false, `request failed: ${error.cause?.message ?? error.message}`);
    return null;
  }
}

async function expectProblem(name, path, status, code) {
  try {
    const r = await get(path);
    const ok = r.status === status && r.body?.code === code && r.headers.get('content-type')?.startsWith('application/problem+json');
    record(name, ok, `HTTP ${r.status} ${r.body?.code}: ${r.body?.detail}`);
  } catch (error) {
    record(name, false, `request failed: ${error.message}`);
  }
}

const positive = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0;

console.log(`Verifying ${base} at ${new Date().toISOString()}\n`);

try {
  const health = await get('/v1/health');
  record('health: server alive', health.status === 200 && health.body?.data?.status === 'ok', `HTTP ${health.status} · runtime ${health.body?.data?.runtime ?? '?'} · up ${health.body?.data?.uptime_s ?? '?'} s`);
} catch (error) {
  record('health: server alive', false, `request failed: ${error.message}`);
}
const status = await check('status: Hyperliquid reachable', '/v1/status', (d) => (d.status === 'ok' && positive(d.upstream_time) ? null : 'status not ok'), { sample: true });
await check('markets: perp list', '/v1/markets?limit=5', (d) => (d.length === 5 && d.every((m) => positive(m.mark_px) && positive(m.volume_24h_usd)) ? null : 'bad rows'), { sample: true });
const btc = await check('markets/BTC: context', '/v1/markets/BTC', (d) => (d.coin === 'BTC' && positive(d.mark_px) && positive(d.open_interest) ? null : 'bad BTC row'), { sample: true });
await check('markets/mids', '/v1/markets/mids', (d) => (positive(d.BTC) ? null : 'no BTC mid'));
await check('candles: BTC 1h x24', '/v1/markets/BTC/candles?interval=1h&limit=24', (d) => {
  if (d.length < 20) return `only ${d.length} candles`;
  const last = d.at(-1);
  if (!(last.high >= last.low && positive(last.close))) return 'bad OHLC';
  return Date.now() - last.time_open > 2 * 3_600_000 ? 'latest candle older than 2 h' : null;
}, { sample: true });
// By the exchange's own timestamp: a cached or slowly pushed book can look fresh by fetch time.
await check('book: ETH, current', '/v1/markets/ETH/book', (d) => {
  if (!d.bids.length || !d.asks.length || d.best_bid >= d.best_ask) return 'crossed or empty book';
  const age = Date.now() - d.time;
  return age > 10_000 ? `book is ${Math.round(age / 1000)} s old by exchange time` : null;
});
const trades = await check('trades: BTC', '/v1/markets/BTC/trades', (d) => (d.length && d.every((t) => positive(t.price) && /^0x[0-9a-f]{40}$/.test(t.buyer)) ? null : 'bad trades'), { sample: true });
await check('funding: BTC 24h', '/v1/markets/BTC/funding', (d) => (d.length >= 20 ? null : `only ${d.length} prints`));
await check('spot: markets', '/v1/spot/markets?limit=5', (d) => (d.length === 5 ? null : 'bad spot rows'));
await check('spot: HYPE/USDC book', `/v1/markets/${encodeURIComponent('HYPE/USDC')}/book`, (d) => (d.kind === 'spot' && d.bids.length ? null : 'not a spot book'));
// The list of DEXs is cached for 5 minutes by design, so a server in use may answer with an older copy.
await check('dexs', '/v1/dexs', (d) => (d[0]?.full_name === 'Hyperliquid' ? null : 'main dex missing'), { maxAgeMs: 300_000 + MAX_AGE_MS });

const address = trades?.data?.find((t) => t.buyer)?.buyer;
if (address) {
  console.log(`\nWallet under test (buyer of the latest BTC trade): ${address}`);
  await check('account: summary', `/v1/accounts/${address}`, (d) => (typeof d.account_value === 'number' ? null : 'no account value'), { sample: true });
  await check('account: positions', `/v1/accounts/${address}/positions`, (d) => (Array.isArray(d) ? null : 'not a list'));
  await check('account: open orders', `/v1/accounts/${address}/open-orders`, (d) => (Array.isArray(d) ? null : 'not a list'));
  await check('account: fills', `/v1/accounts/${address}/fills?limit=5`, (d) => (d.length >= 1 ? null : 'a wallet that just traded must have fills'), { sample: true });
  await check('account: funding', `/v1/accounts/${address}/funding`, (d) => (Array.isArray(d) ? null : 'not a list'));
  await check('account: ledger', `/v1/accounts/${address}/ledger`, (d) => (Array.isArray(d) ? null : 'not a list'));
  await check('account: portfolio', `/v1/accounts/${address}/portfolio?window=day`, (d) => (Array.isArray(d.history) ? null : 'no history'));
} else {
  record('account endpoints', false, 'no wallet address available from the trade tape');
}

/**
 * The WebSocket feed must take over trades and candles. It needs one REST snapshot
 * requested after the subscription is acknowledged, so allow a few rounds.
 */
async function expectLive(name, path, rounds = 6) {
  let last = null;
  for (let i = 0; i < rounds; i += 1) {
    const r = await get(path);
    last = r;
    if (r.status === 200 && r.body.meta?.delivery === 'websocket') {
      const age = Date.now() - Date.parse(r.body.meta.fetched_at);
      record(name, r.body.meta.source === HL_WS && age < MAX_STREAM_AGE_MS, `round ${i + 1} · source ${r.body.meta.source} · ${r.body.meta.upstream_types.join(',')} · data current as of ${Math.round(age / 1000)} s ago`);
      if (sample) samples.push({ path, delivery: 'websocket', fetched_at: r.body.meta.fetched_at, data: Array.isArray(r.body.data) ? r.body.data.slice(0, 2) : r.body.data });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 3_500));
  }
  record(name, false, `still delivered as ${last?.body?.meta?.delivery ?? 'error'} (HTTP ${last?.status}) after ${rounds} rounds`);
}
const sample = true;
const feedState = status?.data?.feed?.state;
console.log('');
if (!feedState || feedState === 'disabled') {
  console.log(`SKIP  WebSocket feed checks: feed is ${feedState ?? 'not reported by this deployment'}`);
} else {
  await expectLive('feed: BTC trades via WebSocket', '/v1/markets/BTC/trades');
  await expectLive('feed: BTC 1m candles via WebSocket', '/v1/markets/BTC/candles?interval=1m&limit=30');
}

console.log('');
await expectProblem('error: unknown market → 404', '/v1/markets/NOTACOIN/book', 404, 'not_found');
await expectProblem('error: bad address → 400', '/v1/accounts/0x123', 400, 'invalid_parameter');
await expectProblem('error: bad interval → 400', '/v1/markets/BTC/candles?interval=7m', 400, 'invalid_parameter');

/** Compare with Hyperliquid directly: price against its order book, trades one by one. */
async function hyperliquid(body) {
  const response = await fetch(HL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = response.ok ? await response.json() : null;
  if (data === null) throw new Error(`HTTP ${response.status}, no data`);
  return data;
}
if (direct && btc) {
  try {
    const book = await hyperliquid({ type: 'l2Book', coin: 'BTC' });
    const mid = (Number(book.levels[0][0].px) + Number(book.levels[1][0].px)) / 2;
    const now = (await get('/v1/markets/BTC')).body.data;
    const diff = Math.abs(mid - now.mid_px) / mid;
    record('cross-check: BTC mid vs Hyperliquid book', diff < 0.005, `site ${now.mid_px} vs direct ${mid} (${(diff * 100).toFixed(3)} %)`);
  } catch (error) {
    record('cross-check: BTC mid vs Hyperliquid book', false, `comparison failed: ${error.cause?.message ?? error.message}`);
  }
  try {
    // Hyperliquid's REST list holds only 10 trades; in a busy moment two lists share none, which proves nothing.
    let compared = 0;
    for (let i = 0; i < 4 && compared === 0; i += 1) {
      const reference = await hyperliquid({ type: 'recentTrades', coin: 'BTC' });
      await new Promise((resolve) => setTimeout(resolve, 3_300)); // past the 3 s REST cache and the stream delay
      const served = (await get('/v1/markets/BTC/trades')).body;
      const have = new Set(served.data.map((t) => t.tid));
      const expected = reference.filter((t) => t.time > served.data.at(-1).time);
      compared = expected.length;
      const missing = expected.filter((t) => !have.has(t.tid)).length;
      if (compared) record('cross-check: BTC trades complete', missing === 0, `${compared - missing}/${compared} of Hyperliquid's latest trades present (${served.meta.delivery ?? 'rest'})`);
    }
    if (!compared) console.log('SKIP  cross-check: BTC trades complete: trading too busy to compare 10-trade lists');
  } catch (error) {
    record('cross-check: BTC trades complete', false, `comparison failed: ${error.cause?.message ?? error.message}`);
  }
}

console.log('\nSample responses (truncated):');
for (const s of samples) console.log(JSON.stringify(s));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
