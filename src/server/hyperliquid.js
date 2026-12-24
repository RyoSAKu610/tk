/**
 * Client for the official Hyperliquid info endpoint (POST /info).
 *
 * - Hard timeout per attempt and an overall deadline per call, so callers get
 *   our error before a browser gives up.
 * - Retries with exponential backoff + jitter for network errors, timeouts,
 *   HTTP 429, 5xx and empty (`null`) bodies. Other 4xx are never retried.
 * - After HTTP 429 every call pauses for a growing cooldown instead of
 *   hammering an IP limit that is already exhausted. The pause stops growing
 *   at a quarter of the call deadline, so a waiting call gets several tries:
 *   on shared outgoing IPs (Workers) other people's traffic causes 429s too,
 *   and longer pauses would only keep this site down after the limit clears.
 * - While Hyperliquid is down (only failures for more than 5 s) each call asks
 *   once instead of retrying, and such failures are not charged to the client.
 * - Client-side weight budget that mirrors Hyperliquid's documented IP limits
 *   (1200 weight/min; l2Book/allMids/clearinghouseState/… weigh 2, most info
 *   requests 20, plus per-item surcharges). When the budget is spent the call
 *   waits briefly, then fails with `upstream_budget` rather than risking a ban.
 * - Short TTL cache (bounded by entries and by bytes) and in-flight
 *   de-duplication so bursts of identical requests cost one upstream call.
 *
 * Nothing here ever invents data: every failure surfaces as UpstreamError.
 */

const WEIGHT_2 = new Set(['l2Book', 'allMids', 'clearinghouseState', 'orderStatus', 'spotClearinghouseState', 'exchangeStatus']);
const PER_20_ITEMS = new Set([
  'recentTrades', 'historicalOrders', 'userFills', 'userFillsByTime', 'fundingHistory', 'userFunding',
  'nonUserFundingUpdates', 'twapHistory', 'userTwapSliceFills', 'userTwapSliceFillsByTime',
  'delegatorHistory', 'delegatorRewards', 'validatorStats',
]);

export function baseWeight(type) {
  if (WEIGHT_2.has(type)) return 2;
  if (type === 'userRole') return 60;
  return 20;
}

function surcharge(type, items) {
  if (PER_20_ITEMS.has(type)) return Math.floor(items / 20);
  if (type === 'candleSnapshot') return Math.floor(items / 60);
  return 0;
}

export function extraWeight(type, data) {
  return surcharge(type, Array.isArray(data) ? data.length : 0);
}

/** Largest row counts Hyperliquid returns per call, used when the caller gives no estimate. */
const MAX_ITEMS = {
  userFills: 2000, userFillsByTime: 2000, historicalOrders: 2000,
  fundingHistory: 500, userFunding: 500, nonUserFundingUpdates: 500,
  recentTrades: 20, candleSnapshot: 5000,
};

/** Weight to reserve up front: base plus the surcharge of the largest expected response. */
export function expectedWeight(type, expectedItems = null) {
  const items = expectedItems ?? MAX_ITEMS[type] ?? 0;
  return baseWeight(type) + surcharge(type, items);
}

export class UpstreamError extends Error {
  constructor(code, detail, { status = 502, upstreamStatus = null, attempts = 0, retryAfterMs = null } = {}) {
    super(detail);
    this.name = 'UpstreamError';
    this.code = code;
    this.status = status;
    this.upstreamStatus = upstreamStatus;
    this.attempts = attempts;
    this.retryAfterMs = retryAfterMs;
  }
}

class WeightBudget {
  constructor({ budget, now }) {
    this.budget = budget;
    this.now = now;
    this.entries = [];
  }

  prune() {
    const cutoff = this.now() - 60_000;
    while (this.entries.length && this.entries[0].t <= cutoff) this.entries.shift();
  }

  used() {
    this.prune();
    return this.entries.reduce((sum, entry) => sum + entry.w, 0);
  }

  /** Number of reservations whose request has not finished yet. */
  unsettled() {
    return this.entries.filter((entry) => entry.unsettled).length;
  }

  /** Milliseconds until `weight` fits, or 0 when it fits now. */
  waitFor(weight) {
    this.prune();
    let used = this.used();
    if (used + weight <= this.budget) return 0;
    for (const entry of this.entries) {
      used -= entry.w;
      if (used + weight <= this.budget) return Math.max(1, entry.t + 60_000 - this.now());
    }
    return 60_000;
  }

  /** Record weight now; returns the entry so a reservation can be settled later. */
  charge(weight) {
    const entry = { t: this.now(), w: Math.max(0, weight) };
    if (entry.w > 0) this.entries.push(entry);
    return entry;
  }
}

export function createHyperliquidClient({
  config,
  logger,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
}) {
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required');
  const budget = new WeightBudget({ budget: config.weightBudgetPerMin, now });
  const cache = new Map();
  let cacheBytes = 0;
  const inflight = new Map();
  let cooldownUntil = 0;
  let cooldownSetAt = -Infinity;
  let rateLimitedInARow = 0;
  let downSince = null; // first of the outage failures since Hyperliquid last answered
  let downSeenAt = -Infinity;
  const maxCooldownMs = Math.min(30_000, config.deadlineMs / 4);
  const stats = {
    requests: 0, upstreamCalls: 0, cacheHits: 0, retries: 0, failures: 0,
    lastSuccessAt: null, lastFailureAt: null, lastError: null, lastLatencyMs: null,
  };

  function cacheGet(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (entry.expires <= now()) { cacheDelete(key); return null; }
    cache.delete(key);
    cache.set(key, entry);
    return entry;
  }

  function cacheDelete(key) {
    const entry = cache.get(key);
    if (entry && cache.delete(key)) cacheBytes -= entry.bytes;
  }

  function cacheSet(key, entry) {
    if (config.cacheMaxEntries === 0 || entry.bytes > config.cacheMaxBytes) return;
    // Drop what has expired first: wallet pages alone can be ~1 MB each.
    for (const [k, e] of cache) if (e.expires <= now()) cacheDelete(k);
    cacheDelete(key);
    cache.set(key, entry);
    cacheBytes += entry.bytes;
    while (cache.size > config.cacheMaxEntries || cacheBytes > config.cacheMaxBytes) cacheDelete(cache.keys().next().value);
  }

  /**
   * Reserve the weight a request may cost, including the surcharge of the
   * largest response it can return. Capacity is re-checked after every wait,
   * so concurrent waiters cannot spend the same freed headroom twice.
   * Returns the budget entry; settle() corrects it to the real cost.
   */
  async function reserve(type, expectedItems) {
    const weight = expectedWeight(type, expectedItems);
    if (weight > config.weightBudgetPerMin) {
      throw new UpstreamError('upstream_budget', `A ${type} request may cost ${weight} weight, more than the whole budget (${config.weightBudgetPerMin}/min)`, { status: 503, retryAfterMs: 60_000 });
    }
    const deadline = now() + config.weightMaxWaitMs;
    for (;;) {
      const wait = budget.waitFor(weight);
      if (wait === 0) {
        const entry = budget.charge(weight);
        entry.unsettled = true;
        return entry;
      }
      // Reservations for requests still in flight usually settle lower (their
      // worst-case row surcharge rarely materialises). Wait for those first.
      if (now() + wait > deadline && budget.unsettled() > 0 && now() + 200 <= deadline) {
        await sleep(200);
        continue;
      }
      if (now() + wait > deadline) {
        throw new UpstreamError('upstream_budget',
          `Upstream weight budget (${config.weightBudgetPerMin}/min) is spent; retry in ${Math.ceil(wait / 1000)} s`,
          { status: 503, retryAfterMs: wait });
      }
      logger.warn('upstream.budget_wait', { type, wait_ms: wait });
      await sleep(wait);
    }
  }

  /** Replace a reservation with the weight the response actually cost. */
  function settle(entry, actual) {
    entry.w = Math.max(0, actual);
    entry.unsettled = false;
  }

  async function attempt(body, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = now();
    try {
      const response = await fetchImpl(config.infoUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      const latency = now() - started;
      if (!response.ok) {
        const failure = new UpstreamError(
          response.status === 429 ? 'upstream_rate_limited' : 'upstream_error',
          `Hyperliquid responded HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
          { status: response.status === 429 ? 503 : 502, upstreamStatus: response.status },
        );
        failure.retryable = response.status === 429 || response.status >= 500;
        if (response.status === 429) {
          // Calls that were already under way when the pause began are part of the same refusal.
          rateLimitedInARow = started > cooldownSetAt ? rateLimitedInARow + 1 : Math.max(1, rateLimitedInARow);
          const pause = Math.min(maxCooldownMs, 2_000 * 2 ** (rateLimitedInARow - 1));
          cooldownSetAt = now();
          cooldownUntil = Math.max(cooldownUntil, now() + pause);
          failure.retryAfterMs = pause;
          logger.warn('upstream.cooldown', { pause_ms: pause });
        }
        throw failure;
      }
      rateLimitedInARow = 0;
      downSince = null;
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new UpstreamError('upstream_invalid', 'Hyperliquid returned a body that is not JSON', { upstreamStatus: response.status });
      }
      if (data === null) {
        // Seen live under load: HTTP 200 with a bare `null`. There is nothing to serve.
        const failure = new UpstreamError('upstream_invalid', `Hyperliquid returned no data for ${body.type}`, { upstreamStatus: response.status });
        failure.retryable = true;
        throw failure;
      }
      return { data, latency, requestedAt: started, bytes: text.length };
    } catch (error) {
      if (error instanceof UpstreamError) {
        if (error.retryable === undefined) error.retryable = false;
        throw error;
      }
      const timedOut = error?.name === 'AbortError';
      const wrapped = new UpstreamError(
        timedOut ? 'upstream_timeout' : 'upstream_unreachable',
        timedOut ? `Hyperliquid did not answer within ${timeoutMs} ms` : `Could not reach Hyperliquid: ${error?.cause?.message || error?.message || error}`,
        { status: timedOut ? 504 : 502 },
      );
      wrapped.retryable = true;
      throw wrapped;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Wait out a 429 cooldown (a late answer beats an error); refuse when no time would be left to ask. */
  async function passCooldown(deadline) {
    while (cooldownUntil > now()) { // another call's 429 may extend it while this one waits
      // Spread the waiters so they do not all hit Hyperliquid in the same instant.
      const pause = cooldownUntil - now() + Math.round(random() * 500);
      if (now() + pause + 1_500 <= deadline) {
        await sleep(pause);
        continue;
      }
      throw new UpstreamError('upstream_rate_limited', `Hyperliquid is rate limiting this server; retry in ${Math.ceil(pause / 1000)} s`, { status: 503, upstreamStatus: 429, retryAfterMs: pause });
    }
  }

  /**
   * `payer` (optional) is the client's own weight quota: reserve(weight) throws
   * when the client may not spend that much, settle(entry, cost) corrects it.
   */
  async function fetchFresh(body, expectedItems, payer) {
    const type = body.type;
    const deadline = now() + config.deadlineMs;
    let attempts = 0;
    let weight = 0;
    for (;;) {
      attempts += 1;
      await passCooldown(deadline);
      const debit = payer?.reserve(expectedWeight(type, expectedItems));
      let reservation;
      try {
        reservation = await reserve(type, expectedItems);
      } catch (error) {
        payer?.settle(debit, 0);
        throw error;
      }
      stats.upstreamCalls += 1;
      try {
        const { data, latency, requestedAt, bytes } = await attempt(body, Math.max(1, Math.min(config.timeoutMs, deadline - now())));
        const cost = baseWeight(type) + extraWeight(type, data);
        settle(reservation, cost);
        payer?.settle(debit, cost);
        weight += cost;
        stats.lastSuccessAt = now();
        stats.lastLatencyMs = latency;
        logger.info('upstream.ok', { type, latency_ms: latency, attempts, weight });
        return { data, fetchedAt: now(), requestedAt, bytes, upstreamMs: latency, attempts, weight };
      } catch (error) {
        // A refused or failed call still counts against Hyperliquid's IP limit;
        // a budget refusal never reached Hyperliquid and holds no reservation.
        settle(reservation, baseWeight(type));
        // An unreachable or down Hyperliquid (seen live: 502 for minutes) is not the client's usage.
        const outage = error.code === 'upstream_unreachable' || [502, 503, 504].includes(error.upstreamStatus);
        payer?.settle(debit, outage ? 0 : baseWeight(type));
        if (outage || error.code === 'upstream_timeout') {
          if (downSince === null || now() - downSeenAt > 15_000) downSince = now();
          downSeenAt = now();
        }
        const down = downSince !== null && now() - downSince > 5_000;
        weight += baseWeight(type);
        error.attempts = attempts;
        const backoff = config.retryBaseMs * 2 ** (attempts - 1);
        const pause = Math.max(Math.round(backoff / 2 + random() * backoff), cooldownUntil - now());
        // Only retry when a useful amount of time is left before the caller's deadline. After a 429
        // the shared cooldown already paces the calls, so that deadline is the only limit: many
        // requests may be waiting for this one answer, and giving up early fails all of them.
        const mayRetry = (attempts <= config.maxRetries && !down) || (error.code === 'upstream_rate_limited' && config.maxRetries > 0);
        const retryable = error.retryable && mayRetry && now() + pause + 1_000 < deadline;
        logger[retryable ? 'warn' : 'error']('upstream.fail', {
          type, attempts, code: error.code, upstream_status: error.upstreamStatus, detail: error.message, will_retry: retryable,
        });
        if (!retryable) {
          stats.failures += 1;
          stats.lastFailureAt = now();
          stats.lastError = { code: error.code, detail: error.message, at: now() };
          throw error;
        }
        stats.retries += 1;
        await sleep(pause);
      }
    }
  }

  /**
   * POST one info request. `ttlMs` > 0 enables caching for that request body.
   * `expectedItems` bounds the response size so its weight surcharge can be
   * reserved before sending (defaults to Hyperliquid's per-call maximum).
   * Resolves to { data, fetchedAt, cached, ageMs, upstreamMs, attempts, weight }.
   */
  async function info(body, { ttlMs = 0, expectedItems = null, minRequestedAt = null, payer = null } = {}) {
    if (!body || typeof body.type !== 'string') throw new Error('info() needs a body with a type');
    stats.requests += 1;
    const key = JSON.stringify(body);
    // minRequestedAt: only accept data whose request was sent at or after this time
    // (used to seed the WebSocket feed without a gap).
    const recentEnough = (value) => minRequestedAt === null || value.requestedAt >= minRequestedAt;
    if (ttlMs > 0) {
      const hit = cacheGet(key);
      if (hit && recentEnough(hit.value)) {
        stats.cacheHits += 1;
        return { ...hit.value, cached: true, ageMs: now() - hit.value.fetchedAt, attempts: 0, weight: 0 };
      }
      if (inflight.has(key)) {
        const shared = await inflight.get(key).catch((error) => {
          // Another client's quota refusal is not this client's problem.
          if (error.code === 'rate_limited') return null;
          throw error;
        });
        if (shared && recentEnough(shared)) return { ...shared, cached: true, ageMs: now() - shared.fetchedAt, attempts: 0, weight: 0 };
      }
    }
    const pending = fetchFresh(body, expectedItems, payer);
    if (ttlMs > 0) inflight.set(key, pending);
    try {
      const value = await pending;
      if (ttlMs > 0) cacheSet(key, { value, expires: now() + ttlMs, bytes: value.bytes });
      return { ...value, cached: false, ageMs: 0 };
    } finally {
      // A later request may have replaced this one; leave its entry alone.
      if (inflight.get(key) === pending) inflight.delete(key);
    }
  }

  function snapshot() {
    return {
      ...stats,
      weightUsedLastMinute: budget.used(),
      weightBudgetPerMin: config.weightBudgetPerMin,
      cacheEntries: cache.size,
      cacheBytes,
      cooldownMs: Math.max(0, cooldownUntil - now()),
    };
  }

  return Object.freeze({ info, snapshot });
}
