// stook-actions: the call-link Worker. For now one route, /api/health, which
// resolves one coin's round through the same devnet RPC proxy the app uses.
// It proves the SDK bundles and runs here before the call routes are built.

import { COINS, NotFound, Refused, connectionFor, resolveRound, roundSummary } from "./round.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  // A round changes with every trade, so no browser or proxy keeps an answer.
  headers: { "content-type": "application/json", "cache-control": "no-store" },
});

// /api/health is open to anyone and each answer costs three soo-rpc reads, all
// on this Worker's one rate-limit key. The edge keeps one answer per coin for
// this long, so a client in a loop cannot spend that budget for the call routes.
// Not exported: workerd takes every export of the main module as an entrypoint.
const HEALTH_TTL_SECS = 10;

export async function health(url, env, conn = connectionFor(env)) {
  const sym = url.searchParams.get("coin") || env.HEALTH_COIN || "KNOTS";
  try {
    return json({ ok: true, ...roundSummary(await resolveRound(conn, sym, env)) });
  } catch (e) {
    if (e instanceof NotFound || e instanceof Refused) return json({ ok: false, error: e.message }, e.status);
    // RPC errors can carry the upstream's text; say only what failed.
    console.error("health", e);
    return json({ ok: false, error: "chain read failed" }, 502);
  }
}

/**
 * health() through the edge cache. The key holds only a street coin's name,
 * so no query string can make a new key; any other ?coin= is a 404 that reads
 * nothing and is not kept. A 502 is never kept: the next request reads again.
 */
export async function cachedHealth(url, env, ctx, cache = globalThis.caches?.default, run = health) {
  const coin = String(url.searchParams.get("coin") || env.HEALTH_COIN || "KNOTS").toUpperCase();
  if (!Object.hasOwn(COINS, coin)) return run(url, env);
  const key = new Request(`${url.origin}/api/health?coin=${coin}`);
  const hit = cache && (await cache.match(key));
  if (hit) return json(await hit.json(), hit.status);
  const res = await run(url, env);
  if (cache && res.status !== 502) {
    const body = await res.clone().text();
    const put = cache.put(key, new Response(body, { status: res.status, headers: { "content-type": "application/json", "cache-control": `max-age=${HEALTH_TTL_SECS}` } }));
    ctx?.waitUntil ? ctx.waitUntil(put) : await put;
  }
  return res;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/api/health") return cachedHealth(url, env, ctx);
    return json({ ok: false, error: "not found" }, 404);
  },
};
