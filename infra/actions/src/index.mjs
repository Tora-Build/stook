// stook-actions: the call-link Worker. /api/call/:SYM is the card (GET) and
// the unsigned transaction (POST); /api/health resolves one coin's round.
// All reads go through the same devnet RPC proxy the app uses.

import { COINS, NotFound, Refused, connectionFor, resolveRound, roundSummary } from "./round.mjs";
import { BadCall, callFor, cardFor, collectCardFor, collectFor } from "./call.mjs";
import { ipHash, ourOrigin, sponsorFor, sponsorOn, sponsorState } from "./sponsor.mjs";
import { SponsorLimits, limitsFor } from "./limits.mjs";
import { RATE, allowed } from "./rate.mjs";

// The Durable Object's class, named in wrangler.toml.
export { SponsorLimits };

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

/** One Action request: `get` answers a GET, `post` a POST with its wallet. */
async function answer(request, get, post) {
  try {
    if (request.method === "GET") return action(await get());
    const body = await request.json().catch(() => null);
    return action(await post(body?.account));
  } catch (e) {
    if (e instanceof BadCall || e instanceof NotFound || e instanceof Refused) return action({ message: e.message }, e.status);
    console.error("action", e);
    return action({ message: "The chain could not be read. Try again." }, 502);
  }
}

export const call = (request, url, sym, env, { conn = connectionFor(env), now = Date.now(), get = fetch } = {}) =>
  answer(request, () => cardFor(conn, sym, env, now, get), (account) => callFor(conn, sym, url.searchParams, account, env, now, get));

// A card costs about four soo-rpc reads and says the same to everyone: the
// round, the live price and three buttons. The edge keeps one per coin for
// this long, so a loop of GETs reaches the chain once a minute.
const CARD_TTL_SECS = 60;

/**
 * call()'s GET through the edge cache. The card reads no query string, so the
 * key is the coin's name alone; a name that is not a coin reads nothing and is
 * not kept. A 502 is never kept.
 */
export async function cachedCard(request, url, sym, env, ctx, { cache = globalThis.caches?.default, run = call } = {}) {
  const coin = sym.toUpperCase();
  if (!Object.hasOwn(COINS, coin)) return run(request, url, sym, env);
  const key = new Request(`${url.origin}/api/call/${coin}`);
  const hit = cache && (await cache.match(key));
  if (hit) return action(await hit.json(), hit.status);
  const res = await run(request, url, coin, env);
  if (cache && res.status !== 502) {
    const body = await res.clone().text();
    const put = cache.put(key, new Response(body, { status: res.status, headers: { "content-type": "application/json", "cache-control": `max-age=${CARD_TTL_SECS}` } }));
    ctx?.waitUntil ? ctx.waitUntil(put) : await put;
  }
  return res;
}

export const collect = (request, url, ladder, env, { conn = connectionFor(env) } = {}) =>
  answer(request, () => collectCardFor(conn, ladder, url.searchParams, env), (account) => collectFor(conn, ladder, url.searchParams, account, env));

/** GET (may this wallet have a free first call?) and POST (build and pay for it). Our own app only, so no CORS. */
export async function sponsor(request, url, env, { conn = null, limits = null, now = Date.now(), get = fetch, resolve } = {}) {
  if (!sponsorOn(env)) return request.method === "GET" ? json({ on: false, eligible: false }) : json({ why: "off", message: "Free first calls are off." }, 404);
  try {
    if (request.method === "POST") {
      // Another site's page must not spend its visitors' free calls; a plain form post would skip the preflight.
      if (!ourOrigin(request, env)) return json({ why: "origin", message: "Place the call on Stook." }, 403);
      if (!/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") ?? "")) return json({ why: "bad", message: "Send JSON." }, 415);
    }
    conn ??= connectionFor(env);
    const day = Math.floor(now / 86_400_000);
    const o = { ip: await ipHash(request, env, day), net: await ipHash(request, env, day, 3), limits: limits ?? limitsFor(env), now };
    if (request.method === "GET") return json(await sponsorState(conn, env, { ...o, wallet: url.searchParams.get("wallet") }));
    const text = await request.text();
    if (text.length > 2_000) return json({ message: "Bad call." }, 400);
    let body = null;
    try { body = JSON.parse(text); } catch { /* refused as an empty order */ }
    return json(await sponsorFor(conn, body, env, { ...o, get, resolve }));
  } catch (e) {
    if (e instanceof BadCall || e instanceof NotFound || e instanceof Refused) return json({ why: e.why ?? "bad", message: e.message }, e.status);
    console.error("sponsor", e);
    return json({ why: "chain", message: "The chain could not be read. Try again." }, 502);
  }
}

// Too many requests from one address: say when to come back.
const busy = (res) => { res.headers.set("retry-after", String(RATE.windowSecs)); return res; };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/api/health") return cachedHealth(url, env, ctx);
    if (url.pathname === "/api/sponsor" && (request.method === "GET" || request.method === "POST")) {
      // The app hides the offer for a minute on "chain", and for good on a why it does not know.
      if (request.method === "POST" && !(await allowed(request, env))) return busy(json({ why: "chain", message: "Too many tries. Wait a few seconds." }, 429));
      return sponsor(request, url, env);
    }
    const m = /^\/api\/(?:call\/([A-Za-z]{1,10})|collect\/([1-9A-HJ-NP-Za-km-z]{32,44}))\/?$/.exec(url.pathname);
    if (m && request.method === "OPTIONS") return new Response(null, { status: 204, headers: ACTION_HEADERS });
    if (m && (request.method === "GET" || request.method === "POST")) {
      if (m[1] && request.method === "GET") return cachedCard(request, url, m[1], env, ctx);
      // Every other one reads the chain for its own wallet or list, so it is counted per address.
      if (!(await allowed(request, env))) return busy(action({ message: "Too many requests. Wait a few seconds." }, 429));
      return m[1] ? call(request, url, m[1], env) : collect(request, url, m[2], env);
    }
    return json({ ok: false, error: "not found" }, 404);
  },
};
