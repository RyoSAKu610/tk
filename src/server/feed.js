/**
 * Live trades and candles over the official Hyperliquid WebSocket
 * (wss://api.hyperliquid.xyz/ws). Subscriptions cost no REST weight.
 *
 * Only event-driven channels are used. Measured 2026-12-22: trades arrive about
 * 0.4 s after they happen and candles are pushed every ~0.4 s, but `l2Book` is
 * pushed only every ~18 s (`fast: true` has 5 levels) and `allMids` every ~12 s,
 * so books and mids are served from REST instead.
 *
 * The feed never vouches for data it cannot prove current. A value is served only while
 *   - the socket is open and has shown activity recently (data or pong),
 *   - the subscription was acknowledged on the *current* connection, and
 *   - history was seeded by a REST snapshot requested after that acknowledgement.
 * Everything received on a connection is discarded when it drops, because
 * trades or candle updates may have been missed in between. In all other cases
 * trades()/candles() return null and the caller uses REST.
 *
 * Candle updates are batched upstream, so the last trades before a candle closes
 * are sometimes never pushed (seen in a 10-minute soak test: one 1m candle ended
 * 0.0018 BTC short). After each close one REST snapshot therefore confirms the
 * candle. A close is noticed by the next candle's first update or, in a quiet
 * market, by the clock.
 */

const DEFAULTS = Object.freeze({
  maxSubscriptions: 200,
  idleMs: 10 * 60_000,
  /** At capacity, a subscription unread for this long may be replaced. */
  evictIdleMs: 60_000,
  pingMs: 10_000,
  ackTimeoutMs: 5_000,
  connectTimeoutMs: 10_000,
  reconnectBaseMs: 1_000,
  reconnectMaxMs: 30_000,
  /** A connection that lived this long counts as stable and resets the backoff. */
  stableMs: 60_000,
  /** Quarantine after a subscription dropped the socket / was not acknowledged; doubles per repeat. */
  dropQuarantineMs: 5 * 60_000,
  timeoutQuarantineMs: 30_000,
  maxQuarantineMs: 60 * 60_000,
  tradesKeep: 100,
  /** Per coin and interval. Bounds memory (a Durable Object has 128 MB); longer windows use REST. */
  candlesKeep: 600,
  /** How long after a close the candle is final in Hyperliquid's REST answer. */
  candleSettleMs: 2_000,
});

// Hyperliquid drops the whole socket on an invalid subscription. Up to PIPELINE
// subscriptions are in flight at once; if the socket drops while some are
// unacknowledged they become suspects and are retried one at a time, so the bad
// one is identified and quarantined without stalling the others.
const PIPELINE = 4;

function subKey(sub) {
  if (sub.type === 'trades') return `trades:${sub.coin}`;
  if (sub.type === 'candle') return `candle:${sub.coin}:${sub.interval}`;
  return null;
}

/** Which subscription does this payload belong to? */
function messageKey(channel, data) {
  if (channel === 'trades' && Array.isArray(data) && data[0]?.coin) return `trades:${data[0].coin}`;
  if (channel === 'candle' && data?.s && data?.i) return `candle:${data.s}:${data.i}`;
  return null;
}

/** Subscription named in an error text such as `Already subscribed: {"type":"trades","coin":"BTC"}`. */
function keyFromError(text) {
  const json = /(\{.*\})\s*$/.exec(text)?.[1];
  if (!json) return null;
  try {
    return subKey(JSON.parse(json));
  } catch {
    return null;
  }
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
  const response = await fetchImpl(url.replace(/^wss:/, 'https:'), { headers: { Upgrade: 'websocket' } });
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
  const inflight = new Map(); // key -> ack timer
  let queue = [];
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

  const healthy = () => state === 'open' && lastActivityAt !== null && now() - lastActivityAt < opts.pingMs * 2;
  const quarantined = (entry) => entry.quarantine !== null && now() < entry.quarantine.until;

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

  /* ---------------------------------------------------------- subscriptions */

  /** Resolve everyone waiting for this subscription's acknowledgement. */
  function wake(entry, value) {
    for (const resolve of entry.waiters.splice(0)) resolve(value);
  }

  function settleInflight(key) {
    clearTimer(inflight.get(key));
    inflight.delete(key);
  }

  function acknowledge(entry) {
    entry.ackAt = now();
    entry.suspect = false;
    entry.quarantine = null;
    entry.strikes = 0;
    wake(entry, entry.ackAt);
    if (inflight.has(entry.key)) settleInflight(entry.key);
    pump();
  }

  function quarantine(entry, detail, baseMs) {
    entry.strikes += 1;
    const ms = Math.min(opts.maxQuarantineMs, baseMs * 2 ** (entry.strikes - 1));
    entry.quarantine = { until: now() + ms, detail };
    // When the quarantine ends it is retried alone.
    entry.suspect = true;
    wake(entry, null);
    logger.warn('feed.subscription_quarantined', { key: entry.key, detail, for_ms: ms });
  }

  function queueSubscribe(entry) {
    if (quarantined(entry) || entry.ackAt !== null || queue.includes(entry.key) || inflight.has(entry.key)) return;
    // Suspects go first so they are isolated before anything else is sent.
    if (entry.suspect) queue.unshift(entry.key);
    else queue.push(entry.key);
    pump();
  }

  function pump() {
    while (state === 'open' && queue.length) {
      const next = subs.get(queue[0]);
      if (!next || quarantined(next) || next.ackAt !== null) { queue.shift(); continue; }
      // A suspect is only ever sent alone, and nothing else is sent while it is in flight.
      const suspectInFlight = [...inflight.keys()].some((key) => subs.get(key)?.suspect);
      if (suspectInFlight || inflight.size >= PIPELINE || (next.suspect && inflight.size > 0)) return;
      if (!send({ method: 'subscribe', subscription: next.sub })) return;
      queue.shift();
      inflight.set(next.key, setTimer(() => {
        inflight.delete(next.key);
        quarantine(next, `no subscription response within ${opts.ackTimeoutMs} ms`, opts.timeoutQuarantineMs);
        pump();
      }, opts.ackTimeoutMs));
    }
  }

  function drop(entry, event) {
    if (entry.ackAt !== null) send({ method: 'unsubscribe', subscription: entry.sub });
    if (inflight.has(entry.key)) settleInflight(entry.key);
    subs.delete(entry.key);
    wake(entry, null);
    logger.info(event, { key: entry.key });
  }

  function evictLeastRecentlyRead() {
    let oldest = null;
    for (const entry of subs.values()) if (!oldest || entry.lastReadAt < oldest.lastReadAt) oldest = entry;
    if (!oldest || now() - oldest.lastReadAt < opts.evictIdleMs) return false;
    drop(oldest, 'feed.evicted');
    pump();
    return true;
  }

  /** Register interest; subscribes (and connects) if needed. Returns the entry or null when at capacity. */
  function ensure(sub) {
    if (closed) return null;
    const key = subKey(sub);
    let entry = subs.get(key);
    if (!entry) {
      if (subs.size >= opts.maxSubscriptions && !evictLeastRecentlyRead()) return null;
      entry = {
        key, sub, ackAt: null, lastDataAt: null, lastReadAt: now(), value: null, complete: false, seededFrom: null,
        newest: null, rolledAt: null, seededAt: null,
        suspect: false, quarantine: null, strikes: 0, waiters: [],
      };
      subs.set(key, entry);
      ensureSweep();
    }
    entry.lastReadAt = now();
    if (entry.ackAt === null) {
      if (state === 'open') queueSubscribe(entry);
      else if (state === 'idle') connect();
    }
    return entry;
  }

  function ensureSweep() {
    if (sweepTimer || closed) return;
    sweepTimer = setTimer(function sweep() {
      sweepTimer = null;
      for (const entry of [...subs.values()]) if (now() - entry.lastReadAt >= opts.idleMs) drop(entry, 'feed.unsubscribe_idle');
      closeIfUnused();
      if (subs.size > 0) ensureSweep();
    }, 60_000);
  }

  function closeIfUnused() {
    if (subs.size > 0 || state === 'connecting') return;
    if (socket) logger.info('feed.close_idle', {});
    clearTimer(reconnectTimer);
    reconnectTimer = null;
    teardown('idle');
    state = 'idle';
  }

  /* ------------------------------------------------------------- connection */

  function schedulePing() {
    clearTimer(pingTimer);
    pingTimer = setTimer(function ping() {
      pingTimer = null;
      if (state !== 'open') return;
      if (!healthy()) {
        logger.warn('feed.stalled', { silent_ms: now() - lastActivityAt });
        restart('no activity on the socket');
        return;
      }
      send({ method: 'ping' });
      pingTimer = setTimer(ping, opts.pingMs);
    }, opts.pingMs);
  }

  /** Forget the connection and everything received on it: updates may be missed from here on. */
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
      entry.value = null;
      entry.complete = false;
      entry.seededFrom = null;
      entry.newest = null;
      entry.rolledAt = null;
      entry.seededAt = null;
      wake(entry, null);
    }
    if (old) {
      try { old.close(1000, reason); } catch { /* already closed */ }
    }
  }

  function restart(reason) {
    lastError = { detail: reason, at: now() };
    failures = connectedAt !== null && now() - connectedAt >= opts.stableMs ? 0 : failures + 1;
    teardown(reason);
    scheduleReconnect();
  }

  function scheduleReconnect() {
    if (closed || subs.size === 0) { state = 'idle'; return; }
    state = 'backoff';
    reconnects += 1;
    clearTimer(reconnectTimer);
    const delay = Math.min(opts.reconnectMaxMs, opts.reconnectBaseMs * 2 ** Math.min(failures, 10));
    reconnectTimer = setTimer(() => { reconnectTimer = null; connect(); }, Math.round(delay / 2 + random() * delay / 2));
  }

  /** openSocket with a deadline in every runtime; a socket that arrives late is closed. */
  function openWithTimeout() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimer(() => {
        settled = true;
        reject(new Error(`WebSocket connect timed out after ${opts.connectTimeoutMs} ms`));
      }, opts.connectTimeoutMs);
      openSocket(url).then((ws) => {
        clearTimer(timer);
        if (settled) {
          try { ws.close(1000, 'late'); } catch { /* ignore */ }
          return;
        }
        settled = true;
        resolve(ws);
      }, (error) => {
        clearTimer(timer);
        if (!settled) { settled = true; reject(error); }
      });
    });
  }

  function onClose(id, event) {
    if (id !== connectionId) return;
    const pending = [...inflight.keys()].map((key) => subs.get(key)).filter((entry) => entry && entry.ackAt === null);
    if (pending.length === 1 && pending[0].suspect) {
      quarantine(pending[0], 'Hyperliquid closed the socket right after this subscription', opts.dropQuarantineMs);
    } else {
      for (const entry of pending) entry.suspect = true;
    }
    logger.warn('feed.closed', { code: event?.code, reason: event?.reason });
    restart(`socket closed (${event?.code ?? '?'})`);
  }

  function connect() {
    if (closed || connecting || state === 'open') return;
    state = 'connecting';
    const id = ++connectionId;
    connecting = (async () => {
      try {
        const ws = await openWithTimeout();
        if (id !== connectionId || closed) {
          try { ws.close(1000, 'superseded'); } catch { /* ignore */ }
          return;
        }
        socket = ws;
        state = 'open';
        connectedAt = now();
        lastActivityAt = now();
        ws.addEventListener('message', (event) => onMessage(id, event.data));
        ws.addEventListener('close', (event) => onClose(id, event));
        ws.addEventListener('error', (event) => {
          if (id === connectionId) logger.warn('feed.error', { detail: String(event?.message ?? 'socket error') });
        });
        logger.info('feed.connected', { url, subscriptions: subs.size });
        schedulePing();
        for (const entry of subs.values()) queueSubscribe(entry);
        closeIfUnused();
      } catch (error) {
        failures += 1;
        lastError = { detail: String(error?.message ?? error), at: now() };
        logger.warn('feed.connect_failed', { detail: lastError.detail, failures });
        scheduleReconnect();
      } finally {
        connecting = null;
      }
    })();
  }

  /* --------------------------------------------------------------- messages */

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
    if (channel === 'subscriptionResponse') {
      const entry = data?.method === 'subscribe' ? subs.get(subKey(data.subscription ?? {})) : null;
      if (entry) acknowledge(entry);
      return;
    }
    if (channel === 'error') {
      const text = String(data);
      const entry = subs.get(keyFromError(text));
      if (/^already subscribed/i.test(text)) {
        if (entry && entry.ackAt === null) acknowledge(entry);
        return;
      }
      if (/^already unsubscribed/i.test(text)) return;
      logger.warn('feed.upstream_error', { detail: text.slice(0, 300) });
      if (entry && entry.ackAt === null) {
        if (inflight.has(entry.key)) settleInflight(entry.key);
        quarantine(entry, text.slice(0, 200), opts.dropQuarantineMs);
        pump();
      }
      return;
    }
    const entry = subs.get(messageKey(channel, data));
    if (!entry) return;
    entry.lastDataAt = now();
    if (channel === 'trades') mergeTrades(entry, data);
    // Each candle message is the full current state of one candle.
    else mergeCandles(entry, [data], true);
  }

  function mergeTrades(entry, trades) {
    const byTid = new Map((entry.value ?? []).map((t) => [t.tid, t]));
    for (const t of trades) byTid.set(t.tid, t);
    entry.value = [...byTid.values()].sort((a, b) => b.time - a.time || b.tid - a.tid).slice(0, opts.tradesKeep);
  }

  function mergeCandles(entry, rows, fromWs, requestedAt = null) {
    const byT = entry.value ?? new Map();
    for (const c of rows) {
      if (fromWs) {
        // A new candle closes the previous one; a late update reopens the question for a closed one.
        if (entry.newest !== null && c.t !== entry.newest) entry.rolledAt = now();
        entry.newest = Math.max(entry.newest ?? c.t, c.t);
      }
      // The stream is newest for the forming candle; REST is final for closed ones.
      const forming = entry.newest !== null && c.t >= entry.newest && requestedAt <= c.T + opts.candleSettleMs;
      if (fromWs || !forming || !byT.has(c.t)) byT.set(c.t, c);
    }
    if (byT.size > opts.candlesKeep) {
      const surplus = [...byT.keys()].sort((a, b) => a - b).slice(0, byT.size - opts.candlesKeep);
      for (const t of surplus) byT.delete(t);
    }
    entry.value = byT;
  }

  /* ----------------------------------------------------------------- reads */

  const live = (entry) => Boolean(entry) && entry.ackAt !== null && healthy();
  /** When the last closed candle became final but is not confirmed by a REST snapshot yet; else 0. */
  function unconfirmedSince(entry) {
    if (entry.sub.type !== 'candle' || !entry.value?.size) return 0;
    const byUpdate = entry.rolledAt === null ? 0 : entry.rolledAt + opts.candleSettleMs;
    const lastClose = Math.max(...[...entry.value.values()].map((c) => c.T)) + 1 + opts.candleSettleMs;
    const byClock = lastClose <= now() && (entry.seededAt ?? 0) < lastClose ? lastClose : 0;
    return Math.max(byUpdate, byClock);
  }
  /** Earliest request time of a REST snapshot that can (re)complete this entry. */
  const snapshotFrom = (entry) => Math.max(entry.ackAt, unconfirmedSince(entry));
  const canSeed = (entry, requestedAt) => live(entry) && requestedAt >= snapshotFrom(entry);
  const unconfirmed = (entry) => { const since = unconfirmedSince(entry); return since > 0 && now() >= since; };
  /** Time the data is known to be current: the last sign of life on its connection. */
  const asOf = (entry) => Math.max(entry.lastDataAt ?? 0, lastActivityAt ?? 0);

  return Object.freeze({
    /** Latest trades (newest first), or null when the feed cannot vouch for completeness. */
    trades(coin) {
      const entry = ensure({ type: 'trades', coin });
      if (!live(entry) || !entry.complete) return null;
      return { rows: entry.value ?? [], asOf: asOf(entry) };
    },
    /** Seed the trade list. Ignored unless the snapshot was requested after the acknowledgement: it could leave a gap. */
    seedTrades(coin, rows, requestedAt) {
      const entry = subs.get(`trades:${coin}`);
      if (!canSeed(entry, requestedAt)) return;
      mergeTrades(entry, rows);
      entry.complete = true;
    },
    /** Candles (oldest first), or null. `oldest` is how far back the history is known to be complete. */
    candles(coin, interval) {
      const entry = ensure({ type: 'candle', coin, interval });
      if (!live(entry) || !entry.complete || unconfirmed(entry) || !entry.value?.size) return null;
      const rows = [...entry.value.values()].sort((a, b) => a.t - b.t);
      return { rows, oldest: Math.max(entry.seededFrom, rows[0].t), asOf: asOf(entry) };
    },
    seedCandles(coin, interval, rows, requestedAt) {
      const entry = subs.get(`candle:${coin}:${interval}`);
      if (!rows.length || !canSeed(entry, requestedAt)) return;
      mergeCandles(entry, rows, false, requestedAt);
      const from = Math.min(...rows.map((c) => c.t));
      entry.seededFrom = entry.complete ? Math.min(entry.seededFrom, from) : from;
      entry.complete = true;
      entry.rolledAt = null;
      entry.seededAt = requestedAt;
    },
    /** Longest candle window the feed can hold. */
    maxCandles: opts.candlesKeep,
    /**
     * Wait (briefly) until the subscription is acknowledged, so one REST snapshot
     * can fill it. Resolves to the earliest time that snapshot may be requested, or
     * null when the feed is down, the subscription is quarantined, or time ran out.
     */
    snapshotTime(sub, timeoutMs = 1_500) {
      const entry = ensure(sub);
      if (!entry || quarantined(entry)) return Promise.resolve(null);
      if (live(entry)) return Promise.resolve(Math.min(now(), snapshotFrom(entry)));
      if (state !== 'open' && state !== 'connecting') return Promise.resolve(null);
      return new Promise((resolve) => {
        const timer = setTimer(() => finish(null), timeoutMs);
        const finish = (value) => { clearTimer(timer); resolve(value); };
        entry.waiters.push(finish);
      });
    },
    snapshot() {
      const all = [...subs.values()];
      return {
        url,
        state,
        healthy: healthy(),
        connected_at: connectedAt,
        last_activity_at: lastActivityAt,
        subscriptions: all.length,
        max_subscriptions: opts.maxSubscriptions,
        live_subscriptions: all.filter(live).length,
        quarantined: all.filter(quarantined).map((e) => ({ key: e.key, detail: e.quarantine.detail, until: e.quarantine.until })),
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
