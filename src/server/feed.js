/**
 * Live market feed over the official Hyperliquid WebSocket
 * (wss://api.hyperliquid.xyz/ws).
 *
 * WebSocket subscriptions carry no REST weight, so hot, frequently polled data
 * (trades, L2 books, mids) is served from here instead of the info endpoint.
 * The feed never invents data: a value is only served while
 *   - the socket is open and has shown activity recently (data or pong), and
 *   - the subscription was acknowledged on the *current* connection, and
 *   - (trades) the trade list was seeded by a REST snapshot taken after that
 *     acknowledgement, so no trades can be missing in between.
 * Otherwise get*() returns null and the caller uses the REST endpoint.
 *
 * Subscriptions are created on demand, dropped after `idleMs` without reads,
 * and capped at `maxSubscriptions` (Hyperliquid allows 1000 per IP).
 */

const DEFAULTS = Object.freeze({
  maxSubscriptions: 200,
  idleMs: 10 * 60_000,
  pingMs: 30_000,
  reconnectBaseMs: 1_000,
  reconnectMaxMs: 30_000,
  connectTimeoutMs: 10_000,
  tradesKeep: 100,
  candlesKeep: 5000,
});

function subKey(sub) {
  switch (sub.type) {
    case 'trades': return `trades:${sub.coin}`;
    case 'l2Book': return `l2Book:${sub.coin}`;
    case 'allMids': return `allMids:${sub.dex ?? ''}`;
    case 'candle': return `candle:${sub.coin}:${sub.interval}`;
    default: throw new Error(`unsupported subscription ${sub.type}`);
  }
}

/** Key for a message: which subscription does this payload belong to? */
function messageKey(channel, data) {
  if (channel === 'trades' && Array.isArray(data) && data[0]?.coin) return `trades:${data[0].coin}`;
  if (channel === 'l2Book' && data?.coin) return `l2Book:${data.coin}`;
  if (channel === 'allMids' && data?.mids) return `allMids:${data.dex ?? ''}`;
  if (channel === 'candle' && data?.s && data?.i) return `candle:${data.s}:${data.i}`;
  return null;
}

/** Node 22 and browsers: the standard WebSocket constructor. */
export async function openStandardSocket(url, { timeoutMs = DEFAULTS.connectTimeoutMs, WebSocketImpl = globalThis.WebSocket } = {}) {
  if (typeof WebSocketImpl !== 'function') throw new Error('WebSocket is not available in this runtime');
  const ws = new WebSocketImpl(url);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { try { ws.close(); } catch { /* ignore */ } reject(new Error(`WebSocket connect timed out after ${timeoutMs} ms`)); }, timeoutMs);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', (event) => { clearTimeout(timer); reject(new Error(event?.message ?? 'WebSocket error during connect')); }, { once: true });
  });
  return ws;
}

/** Cloudflare Workers / Durable Objects: client WebSocket via an Upgrade fetch. */
export async function openWorkersSocket(url, { fetchImpl = globalThis.fetch } = {}) {
  const response = await fetchImpl(url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:'), { headers: { Upgrade: 'websocket' } });
  const ws = response.webSocket;
  if (!ws) throw new Error(`WebSocket upgrade refused: HTTP ${response.status}`);
  ws.accept();
  return ws;
}

export function createMarketFeed({
  url,
  logger,
  openSocket,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  random = Math.random,
  options = {},
}) {
  const opts = { ...DEFAULTS, ...options };
  const subs = new Map();
  let socket = null;
  let connecting = null;
  let connectionId = 0;
  let state = 'idle';
  let connectedAt = null;
  let lastActivityAt = null;
  let lastError = null;
  let reconnects = 0;
  let failures = 0;
  let pingTimer = null;
  let sweepTimer = null;
  let reconnectTimer = null;
  let closed = false;
  // Hyperliquid drops the whole socket on an invalid subscription. Up to
  // PIPELINE subscriptions are in flight at once; if the socket drops while some
  // are unacknowledged, those become suspects and are retried one at a time, so
  // the bad one is identified and quarantined without stalling the others.
  const PIPELINE = 4;
  let queue = [];
  const inflight = new Map(); // key -> timer

  const healthy = () => state === 'open' && lastActivityAt !== null && now() - lastActivityAt < opts.pingMs * 2;

  function send(message) {
    if (state !== 'open' || !socket) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch (error) {
      logger.warn('feed.send_failed', { detail: String(error?.message ?? error) });
      return false;
    }
  }

  function schedulePing() {
    clearTimer(pingTimer);
    pingTimer = setTimer(function ping() {
      pingTimer = null;
      if (state !== 'open') return;
      if (lastActivityAt !== null && now() - lastActivityAt >= opts.pingMs * 2) {
        logger.warn('feed.stalled', { silent_ms: now() - lastActivityAt });
        restart('no activity on the socket');
        return;
      }
      send({ method: 'ping' });
      pingTimer = setTimer(ping, opts.pingMs);
    }, opts.pingMs);
  }

  function ensureSweep() {
    if (sweepTimer || closed) return;
    sweepTimer = setTimer(function sweep() {
      sweepTimer = null;
      sweepIdle();
      if (subs.size > 0 && !closed) sweepTimer = setTimer(sweep, 60_000);
    }, 60_000);
  }

  function sweepIdle() {
    for (const [key, entry] of subs) {
      if (now() - entry.lastReadAt < opts.idleMs) continue;
      if (entry.ackAt !== null) send({ method: 'unsubscribe', subscription: entry.sub });
      subs.delete(key);
      logger.info('feed.unsubscribe_idle', { key });
    }
    if (subs.size === 0 && socket) {
      logger.info('feed.close_idle', {});
      teardown('idle');
      state = 'idle';
    }
  }

  /** Resolve everyone waiting for this subscription's acknowledgement. */
  function wake(entry, value) {
    const waiters = entry.waiters.splice(0);
    for (const resolve of waiters) resolve(value);
  }

  function queueSubscribe(entry) {
    if (entry.failed || entry.ackAt !== null || queue.includes(entry.key) || inflight.has(entry.key)) return;
    // Suspects go first so they are isolated before anything else is sent.
    if (entry.suspect) queue.unshift(entry.key);
    else queue.push(entry.key);
    pump();
  }

  function settleInflight(entry) {
    clearTimer(inflight.get(entry.key));
    inflight.delete(entry.key);
  }

  function pump() {
    if (state !== 'open') return;
    while (queue.length) {
      const next = subs.get(queue[0]);
      if (!next || next.failed || next.ackAt !== null) { queue.shift(); continue; }
      // A suspect is only ever sent alone, and nothing else is sent while it is in flight.
      const suspectInFlight = [...inflight.keys()].some((key) => subs.get(key)?.suspect);
      if (suspectInFlight || inflight.size >= (next.suspect ? 1 : PIPELINE) || (next.suspect && inflight.size > 0)) return;
      queue.shift();
      if (!send({ method: 'subscribe', subscription: next.sub })) return;
      next.sentAt = now();
      inflight.set(next.key, setTimer(() => {
        if (!inflight.has(next.key)) return;
        inflight.delete(next.key);
        next.failed = 'no subscription response within 5 s';
        wake(next, null);
        logger.warn('feed.subscription_failed', { key: next.key, detail: next.failed });
        pump();
      }, 5_000));
    }
  }

  function teardown(reason) {
    clearTimer(pingTimer);
    pingTimer = null;
    for (const timer of inflight.values()) clearTimer(timer);
    inflight.clear();
    queue = [];
    connectionId += 1;
    const old = socket;
    socket = null;
    for (const entry of subs.values()) {
      entry.ackAt = null;
      entry.complete = false;
      entry.seededFrom = null;
      wake(entry, null);
    }
    if (old) {
      try { old.close(1000, reason); } catch { /* already closed */ }
    }
  }

  function restart(reason) {
    lastError = { detail: reason, at: now() };
    teardown(reason);
    state = 'backoff';
    scheduleReconnect();
  }

  function scheduleReconnect() {
    if (closed || subs.size === 0) { state = 'idle'; return; }
    clearTimer(reconnectTimer);
    const delay = Math.min(opts.reconnectMaxMs, opts.reconnectBaseMs * 2 ** Math.min(failures, 10));
    const jittered = Math.round(delay / 2 + random() * delay / 2);
    reconnectTimer = setTimer(() => { reconnectTimer = null; connect(); }, jittered);
  }

  function onMessage(id, raw) {
    if (id !== connectionId) return;
    lastActivityAt = now();
    let message;
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : String(raw));
    } catch {
      logger.warn('feed.bad_message', { sample: String(raw).slice(0, 120) });
      return;
    }
    const { channel, data } = message;
    if (channel === 'pong') return;
    if (channel === 'subscriptionResponse') {
      const sub = data?.subscription;
      if (!sub) return;
      let key;
      try { key = subKey(sub); } catch { return; }
      const entry = subs.get(key);
      if (!entry) return;
      if (data.method === 'subscribe') {
        entry.ackAt = now();
        wake(entry, entry.ackAt);
        entry.suspect = false;
        if (inflight.has(entry.key)) {
          settleInflight(entry);
          pump();
        }
      }
      return;
    }
    if (channel === 'error') {
      logger.warn('feed.upstream_error', { detail: String(data).slice(0, 300) });
      // Hyperliquid names the subscription in the error text; mark it failed so callers use REST.
      for (const entry of subs.values()) {
        if (typeof data === 'string' && data.includes(JSON.stringify(entry.sub))) entry.failed = String(data).slice(0, 200);
      }
      return;
    }
    const key = messageKey(channel, data);
    const entry = key ? subs.get(key) : null;
    if (!entry) return;
    entry.lastDataAt = now();
    if (channel === 'trades') {
      mergeTrades(entry, data);
    } else if (channel === 'l2Book') {
      entry.value = data;
    } else if (channel === 'allMids') {
      entry.value = data.mids;
    } else if (channel === 'candle') {
      // Each message is the full current state of one candle; newest state wins.
      mergeCandles(entry, [data], now(), true);
    }
  }

  function mergeCandles(entry, rows, at, fromWs) {
    const byT = entry.value ?? new Map();
    for (const c of rows) {
      const prev = byT.get(c.t);
      // A WebSocket update is the newest state of that candle; a REST snapshot
      // (possibly computed a moment earlier) never overwrites one.
      if (fromWs || !prev || (!prev.ws && prev.at <= at)) byT.set(c.t, { c, at, ws: Boolean(fromWs) });
    }
    if (byT.size > opts.candlesKeep) {
      const keep = [...byT.keys()].sort((a, b) => a - b).slice(-opts.candlesKeep);
      const keepSet = new Set(keep);
      for (const t of byT.keys()) if (!keepSet.has(t)) byT.delete(t);
    }
    entry.value = byT;
  }

  function mergeTrades(entry, trades) {
    const byTid = new Map((entry.value ?? []).map((t) => [t.tid, t]));
    for (const t of trades) byTid.set(t.tid, t);
    entry.value = [...byTid.values()].sort((a, b) => b.time - a.time || b.tid - a.tid).slice(0, opts.tradesKeep);
  }

  async function connect() {
    if (closed || connecting || state === 'open') return connecting;
    state = 'connecting';
    const id = ++connectionId;
    connecting = (async () => {
      try {
        const ws = await openSocket(url);
        if (id !== connectionId || closed) {
          try { ws.close(1000, 'superseded'); } catch { /* ignore */ }
          return;
        }
        socket = ws;
        state = 'open';
        connectedAt = now();
        lastActivityAt = now();
        failures = 0;
        ws.addEventListener('message', (event) => onMessage(id, event.data));
        ws.addEventListener('close', (event) => {
          if (id !== connectionId) return;
          const pending = [...inflight.keys()].map((key) => subs.get(key)).filter((e) => e && e.ackAt === null);
          if (pending.length === 1 && (pending[0].suspect || inflight.size === 1)) {
            // Sent alone and the socket dropped: this subscription is the cause.
            const bad = pending[0];
            bad.failed = 'Hyperliquid closed the socket right after this subscription';
            wake(bad, null);
            logger.warn('feed.subscription_failed', { key: bad.key, detail: bad.failed });
          } else {
            for (const e of pending) e.suspect = true;
          }
          logger.warn('feed.closed', { code: event?.code, reason: event?.reason });
          restart(`socket closed (${event?.code ?? '?'})`);
        });
        ws.addEventListener('error', (event) => {
          if (id !== connectionId) return;
          logger.warn('feed.error', { detail: String(event?.message ?? 'socket error') });
        });
        logger.info('feed.connected', { url, subscriptions: subs.size });
        for (const entry of subs.values()) queueSubscribe(entry);
        schedulePing();
      } catch (error) {
        failures += 1;
        reconnects += 1;
        lastError = { detail: String(error?.message ?? error), at: now() };
        logger.warn('feed.connect_failed', { detail: lastError.detail, failures });
        state = 'backoff';
        scheduleReconnect();
      } finally {
        connecting = null;
      }
    })();
    return connecting;
  }

  /** Register interest; subscribes (and connects) if needed. Returns the entry or null when at capacity. */
  function ensure(sub) {
    if (closed) return null;
    const key = subKey(sub);
    let entry = subs.get(key);
    if (!entry) {
      if (subs.size >= opts.maxSubscriptions) return null;
      entry = { key, sub, ackAt: null, sentAt: null, lastDataAt: null, lastReadAt: now(), value: null, complete: false, failed: null, waiters: [] };
      subs.set(key, entry);
      if (state === 'open') queueSubscribe(entry);
      else if (state === 'idle') connect();
      ensureSweep();
    }
    entry.lastReadAt = now();
    return entry;
  }

  function live(entry) {
    return entry && !entry.failed && entry.ackAt !== null && healthy();
  }

  /** Time the data is known to be current: the later of its last update and the last socket activity. */
  function asOf(entry) {
    return Math.max(entry.lastDataAt ?? 0, lastActivityAt ?? 0, entry.ackAt ?? 0);
  }

  return Object.freeze({
    /** Latest trades (newest first) or null when the feed cannot vouch for completeness. */
    trades(coin) {
      const entry = ensure({ type: 'trades', coin });
      if (!live(entry) || !entry.complete) return null;
      return { rows: entry.value ?? [], asOf: asOf(entry) };
    },
    /**
     * Seed the trade list from a REST snapshot. It only counts as complete when
     * the snapshot was fetched after the subscription was acknowledged.
     */
    seedTrades(coin, rows, requestedAt) {
      const entry = subs.get(`trades:${coin}`);
      if (!entry) return;
      mergeTrades(entry, rows);
      if (entry.ackAt !== null && requestedAt >= entry.ackAt && healthy()) entry.complete = true;
    },
    /**
     * Wait (briefly) until the subscription is acknowledged, so one REST snapshot
     * requested afterwards can seed it. Resolves to the ack time, or null when the
     * feed is down, the subscription failed, or the timeout passed.
     */
    waitForAck(sub, timeoutMs = 1_500) {
      const entry = ensure(sub);
      if (!entry || entry.failed) return Promise.resolve(null);
      if (entry.ackAt !== null && healthy()) return Promise.resolve(entry.ackAt);
      if (state !== 'open' && state !== 'connecting') return Promise.resolve(null);
      return new Promise((resolve) => {
        let done = false;
        const finish = (value) => { if (!done) { done = true; resolve(value); } };
        entry.waiters.push(finish);
        setTimer(() => finish(null), timeoutMs);
      });
    },
    /**
     * Candles (oldest first) or null. History comes from a REST snapshot taken
     * after the subscription was acknowledged; the WebSocket keeps the forming
     * candle and every newer one current. `oldest` tells the caller how far back
     * the seeded history reaches.
     */
    candles(coin, interval) {
      const entry = ensure({ type: 'candle', coin, interval });
      if (!live(entry) || !entry.complete || !entry.value?.size) return null;
      const rows = [...entry.value.values()].map((x) => x.c).sort((a, b) => a.t - b.t);
      return { rows, oldest: entry.seededFrom ?? rows[0].t, asOf: asOf(entry) };
    },
    seedCandles(coin, interval, rows, requestedAt) {
      const entry = subs.get(`candle:${coin}:${interval}`);
      if (!entry || !rows.length) return;
      mergeCandles(entry, rows, requestedAt, false);
      if (entry.ackAt !== null && requestedAt >= entry.ackAt && healthy()) {
        const oldest = Math.min(...rows.map((c) => c.t));
        entry.seededFrom = entry.complete ? Math.min(entry.seededFrom ?? oldest, oldest) : oldest;
        entry.complete = true;
      }
    },
    book(coin) {
      const entry = ensure({ type: 'l2Book', coin });
      if (!live(entry) || !entry.value) return null;
      return { book: entry.value, asOf: asOf(entry) };
    },
    mids() {
      const entry = ensure({ type: 'allMids' });
      if (!live(entry) || !entry.value) return null;
      return { mids: entry.value, asOf: asOf(entry) };
    },
    snapshot() {
      return {
        url,
        state,
        healthy: healthy(),
        connected_at: connectedAt,
        last_activity_at: lastActivityAt,
        subscriptions: subs.size,
        max_subscriptions: opts.maxSubscriptions,
        live_subscriptions: [...subs.values()].filter((e) => live(e)).length,
        failed_subscriptions: [...subs.values()].filter((e) => e.failed).map((e) => ({ key: e.key, detail: e.failed })),
        reconnects,
        last_error: lastError,
      };
    },
    close() {
      closed = true;
      clearTimer(reconnectTimer);
      clearTimer(sweepTimer);
      teardown('shutdown');
      subs.clear();
      state = 'idle';
    },
  });
}
