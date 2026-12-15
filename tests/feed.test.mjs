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

function harness(options = {}) {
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
    openSocket: async () => { const s = new FakeSocket(); sockets.push(s); return s; },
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

test('up to four subscriptions are in flight at once; the next goes out as each is acknowledged', async () => {
  const h = harness();
  for (const coin of ['BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'DOGE']) h.feed.book(coin);
  await flush();
  const s = h.last();
  assert.deepEqual(s.subscribes().map((x) => x.coin), ['BTC', 'ETH', 'SOL', 'HYPE']);
  s.ack({ type: 'l2Book', coin: 'ETH', nSigFigs: null });
  assert.deepEqual(s.subscribes().map((x) => x.coin), ['BTC', 'ETH', 'SOL', 'HYPE', 'XRP']);
  for (const coin of ['BTC', 'SOL', 'HYPE', 'XRP']) s.ack({ type: 'l2Book', coin });
  assert.equal(s.subscribes().length, 6);
});

test('when the socket drops with several subscriptions in flight, they are retried one at a time to find the bad one', async () => {
  const h = harness();
  h.feed.book('BTC');
  h.feed.book('NOTACOIN');
  await flush();
  assert.equal(h.last().subscribes().length, 2, 'both in flight together');
  h.last().drop(1006);
  await h.advance(1_000);
  const s2 = h.last();
  assert.equal(s2.subscribes().length, 1, 'suspects are sent alone');
  const first = s2.subscribes()[0].coin;
  if (first === 'BTC') {
    s2.ack({ type: 'l2Book', coin: 'BTC' });
    assert.equal(s2.subscribes().at(-1).coin, 'NOTACOIN');
    s2.drop(1006);
  } else {
    s2.drop(1006);
  }
  await h.advance(5_000);
  const s3 = h.last();
  if (first !== 'BTC') {
    // NOTACOIN went first and was quarantined; BTC (still a suspect) is retried alone.
    assert.deepEqual(s3.subscribes(), [{ type: 'l2Book', coin: 'BTC' }]);
  }
  s3.ack({ type: 'l2Book', coin: 'BTC' });
  s3.emit({ channel: 'l2Book', data: { coin: 'BTC', time: 9, levels: [[], []] } });
  assert.ok(h.feed.book('BTC'));
  assert.deepEqual(h.feed.snapshot().failed_subscriptions.map((f) => f.key), ['l2Book:NOTACOIN']);
});

test('a subscription that makes Hyperliquid drop the socket is quarantined; the others recover', async () => {
  const h = harness();
  h.feed.book('BTC');
  await flush();
  h.last().ack({ type: 'l2Book', coin: 'BTC' });
  h.feed.book('NOTACOIN');
  assert.deepEqual(h.last().subscribes().at(-1), { type: 'l2Book', coin: 'NOTACOIN' });
  h.last().drop(1006);                       // what Hyperliquid does for an invalid coin
  await h.advance(1_000);                     // reconnect backoff
  assert.equal(h.sockets.length, 2);
  const s2 = h.last();
  assert.deepEqual(s2.subscribes(), [{ type: 'l2Book', coin: 'BTC' }], 'the bad one is not re-sent');
  s2.ack({ type: 'l2Book', coin: 'BTC' });
  s2.emit({ channel: 'l2Book', data: { coin: 'BTC', time: 5, levels: [[{ px: '1', sz: '1', n: 1 }], [{ px: '2', sz: '1', n: 1 }]] } });
  assert.equal(h.feed.book('BTC').book.coin, 'BTC');
  assert.equal(h.feed.book('NOTACOIN'), null);
  assert.equal(h.feed.snapshot().failed_subscriptions[0].key, 'l2Book:NOTACOIN');
});

test('trades are only served once a REST snapshot taken after the subscription was acknowledged fills the gap', async () => {
  const h = harness();
  assert.equal(h.feed.trades('BTC'), null);
  await flush();
  const s = h.last();
  h.feed.seedTrades('BTC', [trade(1, 900)], h.clock.t);       // before the ack: cannot prove no gap
  s.ack({ type: 'trades', coin: 'BTC' });
  assert.equal(h.feed.trades('BTC'), null);
  h.clock.t += 10;
  h.feed.seedTrades('BTC', [trade(1, 900), trade(2, 950)], h.clock.t);
  s.emit({ channel: 'trades', data: [trade(3, 1000), trade(2, 950)] });
  const live = h.feed.trades('BTC');
  assert.deepEqual(live.rows.map((t) => t.tid), [3, 2, 1], 'merged, de-duplicated, newest first');
  s.drop(1001);                                                // after a disconnect the list may have a gap again
  await h.advance(1_000);
  h.last().ack({ type: 'trades', coin: 'BTC' });
  assert.equal(h.feed.trades('BTC'), null);
});

test('a silent socket is treated as stale and replaced', async () => {
  const h = harness();
  h.feed.book('BTC');
  await flush();
  h.last().ack({ type: 'l2Book', coin: 'BTC' });
  h.last().emit({ channel: 'l2Book', data: { coin: 'BTC', time: 1, levels: [[], []] } });
  assert.ok(h.feed.book('BTC'));
  await h.advance(30_000);                                     // ping sent, no pong
  assert.deepEqual(h.last().sent.at(-1), { method: 'ping' });
  await h.advance(30_000);
  assert.equal(h.feed.book('BTC'), null, 'no activity for two ping intervals');
  await h.advance(2_000);
  assert.ok(h.sockets.length >= 2, 'reconnected');
});

test('unread subscriptions are dropped after the idle period and the socket closes', async () => {
  const h = harness({ idleMs: 120_000 });
  h.feed.mids();
  await flush();
  h.last().ack({ type: 'allMids' });
  for (let i = 0; i < 6; i += 1) {
    await h.advance(25_000);
    h.last().emit({ channel: 'pong' });
  }
  await h.advance(60_000);
  assert.ok(h.sockets[0].sent.some((m) => m.method === 'unsubscribe'));
  assert.equal(h.sockets[0].closed, true);
  assert.equal(h.feed.snapshot().subscriptions, 0);
});

test('the API serves the book over REST until the feed is live, then from the WebSocket with provenance', async () => {
  const sockets = [];
  const meta = { universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }] };
  const restBook = { coin: 'BTC', time: 1, levels: [[{ px: '99', sz: '1', n: 1 }], [{ px: '101', sz: '1', n: 1 }]] };
  const api = createApi({
    env: {},
    logger: silentLogger,
    openSocket: async () => { const s = new FakeSocket(); sockets.push(s); return s; },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      const data = body.type === 'meta' ? meta : body.type === 'l2Book' ? restBook : body.type === 'recentTrades' ? [trade(7, 5)] : null;
      return new Response(JSON.stringify(data), { status: data ? 200 : 500 });
    },
  });
  const get = async (path) => { const r = await api.handle(new Request(`http://local${path}`)); return { r, body: await r.json() }; };
  const first = await get('/v1/markets/BTC/book');
  assert.equal(first.body.meta.delivery, 'rest');
  assert.deepEqual(first.body.meta.upstream_types, ['l2Book']);
  await flush();
  const s = sockets[0];
  s.ack({ type: 'l2Book', coin: 'BTC' });
  s.emit({ channel: 'l2Book', data: { coin: 'BTC', time: 2, levels: [[{ px: '100', sz: '3', n: 2 }], [{ px: '100.5', sz: '1', n: 1 }]] } });
  const second = await get('/v1/markets/BTC/book');
  assert.equal(second.body.meta.delivery, 'websocket');
  assert.equal(second.body.meta.source, 'wss://api.hyperliquid.xyz/ws');
  assert.deepEqual(second.body.meta.upstream_types, ['ws:l2Book']);
  assert.equal(second.r.headers.get('x-cache'), 'LIVE');
  assert.equal(second.body.data.best_bid, 100);
  assert.equal(second.body.data.time, 2);
  const aggregated = await get('/v1/markets/BTC/book?n_sig_figs=3');
  assert.equal(aggregated.body.meta.delivery, 'rest', 'aggregated books still come from REST');
  api.close();
});

test('candles: REST history seeded after the ack, WebSocket keeps the forming candle current and is never overwritten by REST', async () => {
  const h = harness();
  const candle = (t, c, n = 1) => ({ t, T: t + 59_999, s: 'BTC', i: '1m', o: '100', h: '110', l: '90', c, v: '1', n });
  assert.equal(h.feed.candles('BTC', '1m'), null);
  await flush();
  const s = h.last();
  s.ack({ type: 'candle', coin: 'BTC', interval: '1m' });
  h.clock.t += 5;
  h.feed.seedCandles('BTC', '1m', [candle(60_000, '101'), candle(120_000, '102')], h.clock.t);
  s.emit({ channel: 'candle', data: candle(120_000, '105', 9) });         // forming candle moves on
  h.clock.t += 5;
  h.feed.seedCandles('BTC', '1m', [candle(120_000, '102')], h.clock.t);   // a later REST snapshot must not undo it
  s.emit({ channel: 'candle', data: candle(180_000, '106') });             // a new candle opens
  const live = h.feed.candles('BTC', '1m');
  assert.deepEqual(live.rows.map((c) => [c.t, c.c]), [[60_000, '101'], [120_000, '105'], [180_000, '106']]);
  assert.equal(live.oldest, 60_000);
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
