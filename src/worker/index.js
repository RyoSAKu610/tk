/**
 * Cloudflare Worker entry.
 *
 * Static files are served from the assets binding. Every `/v1` request is
 * forwarded to ONE Durable Object instance (`ApiGateway`), which runs the same
 * `createApi()` as the Node server. Without it each Worker isolate kept its own
 * cache, Hyperliquid weight budget and client rate limiter (measured in
 * production: 20 consecutive requests reached at least 6 isolates), so none of them
 * held globally. The gateway also owns the single Hyperliquid WebSocket feed.
 *
 * Emergency switch: GATEWAY_ENABLED=false answers `/v1` inside each isolate over
 * REST only. Use it instead of reverting the code: once the ApiGateway class has
 * been deployed, Cloudflare cannot roll back to a version without it.
 */

import { createApi } from '../server/api.js';
import { openWorkersSocket } from '../server/feed.js';

const LOCATION_HINTS = new Set(['wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'oc', 'afr', 'me']);

function problem(status, code, title, detail, extraHeaders = {}) {
  return new Response(JSON.stringify({ type: `/docs.html#error-${code}`, title, status, code, detail }, null, 2), {
    status,
    headers: {
      'content-type': 'application/problem+json; charset=utf-8',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    },
  });
}

/** Used only while GATEWAY_ENABLED=false. */
let isolateApi = null;

/** The single API instance. Its in-memory state lives as long as the object stays loaded. */
export class ApiGateway {
  constructor(state, env) {
    this.api = createApi({
      env,
      fetchImpl: (...args) => fetch(...args),
      openSocket: (url) => openWorkersSocket(url),
      runtime: 'cloudflare-durable-object',
    });
  }

  async fetch(request) {
    const response = await this.api.handle(request);
    return response ?? problem(404, 'not_found', 'Not found', 'Not an API path');
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname !== '/v1' && !pathname.startsWith('/v1/')) return env.ASSETS.fetch(request);

    const enabled = String(env.GATEWAY_ENABLED ?? 'true').toLowerCase();
    if (enabled === 'false') {
      isolateApi ??= createApi({ env, fetchImpl: (...args) => fetch(...args), runtime: 'cloudflare-isolate' });
      return isolateApi.handle(request);
    }
    if (enabled !== 'true') return problem(500, 'config_error', 'Server misconfigured', 'GATEWAY_ENABLED must be true or false');
    if (!env.API_GATEWAY) {
      return problem(500, 'config_error', 'Server misconfigured', 'The API_GATEWAY Durable Object binding is missing from wrangler.jsonc');
    }
    const hint = env.GATEWAY_LOCATION_HINT || '';
    if (hint && !LOCATION_HINTS.has(hint)) {
      return problem(500, 'config_error', 'Server misconfigured', `GATEWAY_LOCATION_HINT must be one of ${[...LOCATION_HINTS].join(', ')}`);
    }
    const id = env.API_GATEWAY.idFromName('global');
    const stub = hint ? env.API_GATEWAY.get(id, { locationHint: hint }) : env.API_GATEWAY.get(id);
    try {
      return await stub.fetch(request);
    } catch (error) {
      // The object can be briefly unavailable (deploy, reset, overload). Say so; never answer with stale or made-up data.
      console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', event: 'gateway.unavailable', detail: String(error?.message ?? error), path: pathname }));
      return problem(503, 'gateway_unavailable', 'Gateway unavailable', 'The API gateway is briefly unavailable; retry shortly', { 'retry-after': '1' });
    }
  },
};
