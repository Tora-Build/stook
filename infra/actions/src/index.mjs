// stook-actions: the call-link Worker. /api/call/:SYM is the card (GET) and
// the unsigned transaction (POST); /api/health resolves one coin's round.
// All reads go through the same devnet RPC proxy the app uses.

import { COINS, NotFound, Refused, connectionFor, resolveRound, roundSummary } from "./round.mjs";
import { BadCall, callFor, cardFor } from "./call.mjs";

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

// Solana Actions headers: any wallet or page may call, on devnet only.
const ACTION_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids",
  "access-control-expose-headers": "X-Action-Version, X-Blockchain-Ids",
  "x-action-version": "2.4",
  "x-blockchain-ids": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
};
const action = (body, status = 200) => {
  const res = json(body, status);
  for (const [k, v] of Object.entries(ACTION_HEADERS)) res.headers.set(k, v);
  return res;
};

export async function call(request, url, sym, env, { conn = connectionFor(env), now = Date.now(), get = fetch } = {}) {
  try {
    if (request.method === "GET") return action(await cardFor(conn, sym, env, now, get));
    const body = await request.json().catch(() => null);
    return action(await callFor(conn, sym, url.searchParams, body?.account, env, now, get));
  } catch (e) {
    if (e instanceof BadCall || e instanceof NotFound || e instanceof Refused) return action({ message: e.message }, e.status);
    console.error("call", e);
    return action({ message: "The chain could not be read. Try again." }, 502);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/api/health") return cachedHealth(url, env, ctx);
    const m = /^\/api\/call\/([A-Za-z]{1,10})\/?$/.exec(url.pathname);
    if (m && request.method === "OPTIONS") return new Response(null, { status: 204, headers: ACTION_HEADERS });
    if (m && (request.method === "GET" || request.method === "POST")) return call(request, url, m[1], env);
    return json({ ok: false, error: "not found" }, 404);
  },
};
