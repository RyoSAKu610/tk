// Unit tests for the Hyperliquid WebSocket feed. The socket and timers are
// fakes that exist only in this file; the live behaviour is exercised by
// tools/verify-live.mjs against the real wss://api.hyperliquid.xyz/ws.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createMarketFeed } from '../src/server/feed.js';
import { createApi } from '../src/server/api.js';
import { silentLogger } from '../src/server/logger.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));

class FakeSocket {
  constructor() { this.sent = []; this.listeners = { message: [], close: [], error: [] }; this.closed = false; }
  addEventListener(type, fn) { this.listeners[type].push(fn); }
  send(text) { this.sent.push(JSON.parse(text)); }
  close() { this.closed = true; }
  emit(message) { for (const fn of this.listeners.message) fn({ data: JSON.stringify(message) }); }
  ack(subscription) { this.emit({ channel: 'subscriptionResponse', data: { method: 'subscribe', subscription } }); }
  drop(code = 1006) { for (const fn of this.listeners.close) fn({ code, reason: '' }); }
  subscribes() { return this.sent.filter((m) => m.method === 'subscribe').map((m) => m.subscription); }
}

function harness(options = {}, openSocket = null) {
  const clock = { t: 1_000_000 };
  const timers = new Map();
  let nextId = 0;
  const sockets = [];
  const feed = createMarketFeed({
    url: 'wss://example.invalid/ws',
    logger: silentLogger,
    now: () => clock.t,
    random: () => 0.5,
    setTimer: (fn, ms) => { nextId += 1; timers.set(nextId, { at: clock.t + ms, fn }); return nextId; },
    clearTimer: (id) => timers.delete(id),
    openSocket: openSocket ?? (async () => { const s = new FakeSocket(); sockets.push(s); return s; }),
    options: { pingMs: 30_000, idleMs: 600_000, reconnectBaseMs: 1_000, ...options },
  });
  async function advance(ms) {
    const end = clock.t + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      clock.t = Math.max(clock.t, due[1].at);
      due[1].fn();
      await flush();
    }
    clock.t = end;
    await flush();
  }
  return { feed, clock, sockets, advance, last: () => sockets.at(-1) };
}

const trade = (tid, time, px = '100.0') => ({ coin: 'BTC', side: 'B', px, sz: '1', time, hash: `0x${tid}`, tid, users: ['0xa', '0xb'] });

const T = (coin) => ({ type: 'trades', coin });
const live = (h, coin) => h.feed.snapshot().live_subscriptions && h.feed.trades(coin);

test('up to four subscriptions are in flight at once; the next goes out as each is acknowledged', async () => {
  const h = harness();
  for (const coin of ['BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'DOGE']) h.feed.trades(coin);
  await flush();
  const s = h.last();
  assert.deepEqual(s.subscribes().map((x) => x.coin), ['BTC', 'ETH', 'SOL', 'HYPE']);
  s.ack(T('ETH'));
  assert.deepEqual(s.subscribes().map((x) => x.coin), ['BTC', 'ETH', 'SOL', 'HYPE', 'XRP']);
  for (const coin of ['BTC', 'SOL', 'HYPE', 'XRP']) s.ack(T(coin));
  assert.equal(s.subscribes().length, 6);
});

test('a subscription that keeps dropping the socket is isolated and quarantined; the others recover', async () => {
  const h = harness();
  h.feed.trades('BTC');
  h.feed.trades('NOTACOIN');
  await flush();
  assert.equal(h.last().subscribes().length, 2, 'both in flight together');
  // Behave like Hyperliquid: acknowledge valid coins, drop the socket on the invalid one.
  for (let i = 0; i < 6; i += 1) {
    const s = h.last();
    const open = s.subscribes().map((x) => x.coin).filter((c) => !s.acked?.has(c));
    if (open.includes('NOTACOIN')) { s.drop(1006); await h.advance(5_000); continue; }
    for (const coin of open) { (s.acked ??= new Set()).add(coin); s.ack(T(coin)); }
  }
  h.feed.seedTrades('BTC', [trade(1, 1)], h.clock.t);
  assert.ok(h.feed.trades('BTC'), 'the valid coin is live');
  assert.equal(h.feed.trades('NOTACOIN'), null);
  assert.deepEqual(h.feed.snapshot().quarantined.map((q) => q.key), ['trades:NOTACOIN']);
});

test('one network drop while a good coin is subscribing does not quarantine it', async () => {
  const h = harness();
  h.feed.trades('BTC');
  await flush();
  h.last().drop(1006);
  await h.advance(5_000);
  h.last().ack(T('BTC'));
  h.feed.seedTrades('BTC', [trade(1, 1)], h.clock.t);
  assert.ok(h.feed.trades('BTC'));
  assert.equal(h.feed.snapshot().quarantined.length, 0);
});

test('a slow acknowledgement only pauses a coin: it is retried and recovers', async () => {
  const h = harness();
  h.feed.trades('BTC');
  await flush();
  await h.advance(5_000);
  h.last().emit({ channel: 'pong' });
  assert.equal(h.feed.snapshot().quarantined.length, 1);
  for (let i = 0; i < 4; i += 1) { await h.advance(9_000); h.last().emit({ channel: 'pong' }); }
  h.feed.trades('BTC');
  assert.equal(h.last().subscribes().length, 2, 'subscribed again after the quarantine');
  // Hyperliquid had registered the first one after all and answers like this:
  h.last().emit({ channel: 'error', data: 'Already subscribed: {"type":"trades","coin":"BTC"}' });
  h.feed.seedTrades('BTC', [trade(1, 1)], h.clock.t);
  assert.ok(h.feed.trades('BTC'));
});

test('trades: a REST snapshot requested before the acknowledgement is ignored, one requested after fills the list', async () => {
  const h = harness();
  assert.equal(h.feed.trades('BTC'), null);
  await flush();
  const s = h.last();
  h.feed.seedTrades('BTC', [trade(1, 900)], h.clock.t);
  s.ack(T('BTC'));
  assert.equal(h.feed.trades('BTC'), null);
  h.clock.t += 10;
  h.feed.seedTrades('BTC', [trade(5, 940), trade(6, 950)], h.clock.t);
  s.emit({ channel: 'trades', data: [trade(7, 1000), trade(6, 950)] });
  assert.deepEqual(h.feed.trades('BTC').rows.map((t) => t.tid), [7, 6, 5], 'no trade from the early snapshot: a gap could follow it');
});

test('after a disconnect nothing received earlier survives: no gap in trades, no frozen candle', async () => {
  const h = harness();
  const candle = (t, c) => ({ t, T: t + 59_999, s: 'BTC', i: '1m', o: '1', h: '9', l: '1', c, v: '1', n: 1 });
  h.feed.trades('BTC');
  h.feed.candles('BTC', '1m');
  await flush();
  let s = h.last();
  s.ack(T('BTC'));
  s.ack({ type: 'candle', coin: 'BTC', interval: '1m' });
  h.feed.seedTrades('BTC', [trade(1, 10)], h.clock.t);
  h.feed.seedCandles('BTC', '1m', [candle(0, '1')], h.clock.t);
  s.emit({ channel: 'candle', data: candle(60_000, '2') });          // still forming when the socket drops
  s.drop(1006);
  await h.advance(5_000);
  s = h.last();
  s.ack(T('BTC'));
  s.ack({ type: 'candle', coin: 'BTC', interval: '1m' });
  assert.equal(h.feed.trades('BTC'), null);
  assert.equal(h.feed.candles('BTC', '1m'), null);
  h.feed.seedTrades('BTC', [trade(8, 80), trade(9, 90)], h.clock.t);
  h.feed.seedCandles('BTC', '1m', [candle(0, '1'), candle(60_000, '3'), candle(120_000, '4')], h.clock.t);
  assert.deepEqual(h.feed.trades('BTC').rows.map((t) => t.tid), [9, 8], 'trade 1 is gone: trades 2-7 were missed');
  assert.equal(h.feed.candles('BTC', '1m').rows[1].c, '3', 'closed during the outage: the REST value wins');
});

test('a silent socket is treated as stale and replaced', async () => {
  const h = harness();
  h.feed.trades('BTC');
  await flush();
  h.last().ack(T('BTC'));
  h.feed.seedTrades('BTC', [trade(1, 1)], h.clock.t);
  assert.ok(live(h, 'BTC'));
  await h.advance(30_000);
  assert.deepEqual(h.last().sent.at(-1), { method: 'ping' });
  await h.advance(30_000);
  assert.equal(h.feed.trades('BTC'), null, 'no activity for two ping intervals');
  await h.advance(5_000);
  assert.equal(h.sockets.length, 2, 'reconnected');
});

test('a connection that drops right after opening is retried ever more slowly', async () => {
  const h = harness();
  h.feed.trades('BTC');
  await flush();
  for (let i = 0; i < 12; i += 1) { h.last().drop(1006); await h.advance(1_000); }
  assert.ok(h.sockets.length <= 5, `opened ${h.sockets.length} sockets in 12 s`);
  assert.ok(h.feed.snapshot().reconnects >= 3);
});

test('a connect attempt that never answers times out and is retried', async () => {
  let attempts = 0;
  const h = harness({}, () => { attempts += 1; return new Promise(() => {}); });
  h.feed.trades('BTC');
  await flush();
  await h.advance(10_000);
  assert.match(h.feed.snapshot().last_error.detail, /timed out/);
  await h.advance(5_000);
  assert.equal(attempts, 2);
});

test('unread subscriptions are dropped after the idle period and the socket closes', async () => {
  const h = harness({ idleMs: 120_000 });
  h.feed.trades('BTC');
  await flush();
  h.last().ack(T('BTC'));
  for (let i = 0; i < 8; i += 1) { await h.advance(25_000); h.last().emit({ channel: 'pong' }); }
  assert.ok(h.sockets[0].sent.some((m) => m.method === 'unsubscribe'));
  assert.equal(h.sockets[0].closed, true);
  assert.deepEqual([h.feed.snapshot().subscriptions, h.feed.snapshot().state, h.sockets.length], [0, 'idle', 1]);
});

test('at capacity the least recently read subscription makes room; recently read ones stay', async () => {
  const h = harness({ maxSubscriptions: 2 });
  h.feed.trades('OLD');
  h.feed.trades('BTC');
  await flush();
  h.last().ack(T('OLD'));
  h.last().ack(T('BTC'));
  assert.equal(await h.feed.snapshotTime(T('ETH')), null, 'both were just read');
  await h.advance(29_000); h.last().emit({ channel: 'pong' });
  await h.advance(29_000); h.last().emit({ channel: 'pong' });
  await h.advance(5_000);
  h.feed.trades('BTC');
  h.feed.trades('ETH');
  assert.deepEqual(h.last().sent.filter((m) => m.method === 'unsubscribe').map((m) => m.subscription.coin), ['OLD']);
  assert.equal(h.last().subscribes().at(-1).coin, 'ETH');
});

test('a closed candle is confirmed by REST: the stream can miss its last trades', async () => {
  const h = harness();
  const open = h.clock.t - (h.clock.t % 60_000);
  const candle = (t, c, v) => ({ t, T: t + 59_999, s: 'BTC', i: '1m', o: '1', h: '9', l: '1', c, v, n: 1 });
  const sub = { type: 'candle', coin: 'BTC', interval: '1m' };
  h.feed.candles('BTC', '1m');
  await flush();
  const s = h.last();
  s.ack(sub);
  h.feed.seedCandles('BTC', '1m', [candle(open - 60_000, '1', '1')], h.clock.t);
  s.emit({ channel: 'candle', data: candle(open, '45488', '15.1276') });
  h.clock.t = open + 60_200;
  s.emit({ channel: 'candle', data: candle(open + 60_000, '2', '1') });       // rollover; the previous candle's last trade was never pushed
  assert.ok(h.feed.candles('BTC', '1m'), 'still served while Hyperliquid settles the closed candle');
  const early = h.clock.t;
  h.clock.t += 2_500;
  assert.equal(h.feed.candles('BTC', '1m'), null, 'needs a confirming snapshot');
  assert.ok(await h.feed.snapshotTime(sub) > early, 'a cached answer from before the settle time will not do');
  h.feed.seedCandles('BTC', '1m', [candle(open, '45488', '15.1276')], early);
  assert.equal(h.feed.candles('BTC', '1m'), null);
  s.emit({ channel: 'candle', data: candle(open + 60_000, '4', '3') });
  h.feed.seedCandles('BTC', '1m', [candle(open, '45498', '15.12941'), candle(open + 60_000, '3', '2')], h.clock.t);
  const { rows } = h.feed.candles('BTC', '1m');
  assert.deepEqual(rows.map((c) => c.c), ['1', '45498', '4'], 'closed candle from REST, forming candle from the stream');
});

test('in a quiet market the close is noticed by the clock, without a further update', async () => {
  const h = harness();
  const open = h.clock.t - (h.clock.t % 60_000);
  const candle = (t, c) => ({ t, T: t + 59_999, s: 'BTC', i: '1m', o: '1', h: '9', l: '1', c, v: '1', n: 1 });
  h.feed.candles('BTC', '1m');
  await flush();
  const s = h.last();
  s.ack({ type: 'candle', coin: 'BTC', interval: '1m' });
  h.feed.seedCandles('BTC', '1m', [candle(open, '1')], h.clock.t);
  s.emit({ channel: 'candle', data: candle(open, '2') });
  assert.ok(h.feed.candles('BTC', '1m'));
  h.clock.t = open + 62_500;
  s.emit({ channel: 'pong' });
  assert.equal(h.feed.candles('BTC', '1m'), null, 'closed 2.5 s ago and unconfirmed');
  h.feed.seedCandles('BTC', '1m', [candle(open, '3')], h.clock.t);
  assert.deepEqual(h.feed.candles('BTC', '1m').rows.map((c) => c.c), ['3'], 'confirmed once; no snapshot per request');
});

test('candle history is bounded and the reported coverage follows it', async () => {
  const h = harness({ candlesKeep: 3 });
  const candle = (t) => ({ t, T: t + 59_999, s: 'BTC', i: '1m', o: '1', h: '1', l: '1', c: '1', v: '1', n: 1 });
  h.feed.candles('BTC', '1m');
  await flush();
  h.last().ack({ type: 'candle', coin: 'BTC', interval: '1m' });
  h.feed.seedCandles('BTC', '1m', [0, 1, 2, 3, 4].map((i) => candle(i * 60_000)), h.clock.t);
  const got = h.feed.candles('BTC', '1m');
  assert.equal(got.rows.length, 3);
  assert.equal(got.oldest, 120_000);
});

test('candles: REST history seeded after the ack, WebSocket keeps the forming candle current and is never overwritten by REST', async () => {
  const h = harness();
  const open = h.clock.t - (h.clock.t % 60_000);
  const candle = (t, c, n = 1) => ({ t, T: t + 59_999, s: 'BTC', i: '1m', o: '100', h: '110', l: '90', c, v: '1', n });
  assert.equal(h.feed.candles('BTC', '1m'), null);
  await flush();
  const s = h.last();
  s.ack({ type: 'candle', coin: 'BTC', interval: '1m' });
  h.clock.t += 5;
  h.feed.seedCandles('BTC', '1m', [candle(open - 60_000, '101'), candle(open, '102')], h.clock.t);
  s.emit({ channel: 'candle', data: candle(open, '105', 9) });         // forming candle moves on
  h.clock.t += 5;
  h.feed.seedCandles('BTC', '1m', [candle(open, '102')], h.clock.t);   // a later REST snapshot must not undo it
  h.clock.t = open + 60_100;
  s.emit({ channel: 'candle', data: candle(open + 60_000, '106') });     // a new candle opens
  const live = h.feed.candles('BTC', '1m');
  assert.deepEqual(live.rows.map((c) => [c.t, c.c]), [[open - 60_000, '101'], [open, '105'], [open + 60_000, '106']]);
  assert.equal(live.oldest, open - 60_000);
});

test('the API serves the latest candles from the feed only when its history covers the window; explicit ranges stay on REST', async () => {
  const sockets = [];
  const clock = { t: 1_800_000_030_000 };          // 30 s into a minute
  const minute = 60_000;
  const base = Math.floor(clock.t / minute) * minute;
  const restCandles = (startTime, endTime) => {
    const out = [];
    for (let t = Math.ceil(startTime / minute) * minute; t <= endTime && t <= base; t += minute) out.push({ t, T: t + 59_999, s: 'BTC', i: '1m', o: '1', h: '2', l: '0.5', c: '1.5', v: '3', n: 4 });
    return out;
  };
  let candleCalls = 0;
  const api = createApi({
    env: {}, logger: silentLogger, now: () => clock.t,
    openSocket: async () => { const s = new FakeSocket(); sockets.push(s); return s; },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.type === 'meta') return new Response(JSON.stringify({ universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }] }));
      if (body.type === 'candleSnapshot') { candleCalls += 1; return new Response(JSON.stringify(restCandles(body.req.startTime, body.req.endTime))); }
      return new Response('null', { status: 500 });
    },
  });
  const get = async (path) => (await api.handle(new Request(`http://local${path}`))).json();
  assert.equal((await get('/v1/markets/BTC/candles?interval=1m&limit=5')).meta.delivery, 'rest');
  await flush();
  sockets[0].ack({ type: 'candle', coin: 'BTC', interval: '1m' });
  clock.t += 11_000;                                                         // past the 10 s REST cache
  assert.equal((await get('/v1/markets/BTC/candles?interval=1m&limit=5')).meta.delivery, 'rest', 'this fetch seeds the feed');
  sockets[0].emit({ channel: 'candle', data: { t: base, T: base + 59_999, s: 'BTC', i: '1m', o: '1', h: '9', l: '0.5', c: '8', v: '30', n: 40 } });
  const live = await get('/v1/markets/BTC/candles?interval=1m&limit=5');
  assert.equal(live.meta.delivery, 'websocket');
  assert.deepEqual(live.meta.upstream_types, ['ws:candle']);
  assert.equal(live.data.length, 5);
  assert.equal(live.data.at(-1).close, 8, 'forming candle from the WebSocket');
  const calls = candleCalls;
  assert.equal((await get('/v1/markets/BTC/candles?interval=1m&limit=50')).meta.delivery, 'rest', 'seeded history does not reach back 50 candles');
  assert.equal(candleCalls, calls + 1);
  assert.equal((await get(`/v1/markets/BTC/candles?interval=1m&start_time=${base - 3 * minute}&end_time=${base}`)).meta.delivery, 'rest');
  api.close();
});

test('the first request waits for the acknowledgement so a single REST snapshot seeds the feed', async () => {
  let restCalls = 0;
  const api = createApi({
    env: {}, logger: silentLogger,
    openSocket: async () => {
      const s = new FakeSocket();
      // Hyperliquid acknowledges shortly after each subscribe.
      s.send = (text) => { const m = JSON.parse(text); s.sent.push(m); if (m.method === 'subscribe') setTimeout(() => s.ack(m.subscription), 20); };
      return s;
    },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.type === 'meta') return new Response(JSON.stringify({ universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }] }));
      if (body.type === 'recentTrades') { restCalls += 1; return new Response(JSON.stringify([trade(1, Date.now() - 1000)])); }
      return new Response('null', { status: 500 });
    },
  });
  const get = async (path) => (await api.handle(new Request(`http://local${path}`))).json();
  const first = await get('/v1/markets/BTC/trades');
  assert.equal(first.meta.delivery, 'rest');
  const second = await get('/v1/markets/BTC/trades');
  assert.equal(second.meta.delivery, 'websocket');
  assert.equal(restCalls, 1, 'one REST call was enough');
  assert.deepEqual(second.data.map((t) => t.tid), [1]);
  api.close();
});
