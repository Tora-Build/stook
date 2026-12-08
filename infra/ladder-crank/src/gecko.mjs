// CoinGecko anchors (program: `posted_oracle`, devnet): a series or round
// whose feed id is the text `coingecko:<coin id>`. The price for an instant is
// CoinGecko's first price at or after it, posted on chain once, in the same
// transaction as the open, settle or observe that reads it (`postAndConsume`).
//
// ENV  COINGECKO_API_KEY  (optional) the paid API; without it the public one.

import { stook } from "@sooth/sdk-solana";

/** How long after the instant CoinGecko's price may be: its points are five minutes apart. */
export const MAX_GAP_SECS = 300;
/**
 * The gap the learn pass allows once a close is two hours old and has no
 * point within `MAX_GAP_SECS`: an hour, so one hourly point always falls in
 * it. The program takes any positive price for a whole minute under 8 days
 * old (`posted_oracle.rs` `check_post`), so this is the keeper's rule, not
 * the program's: still the first point at or after the close.
 */
export const WIDE_GAP_SECS = 3600;
const RECENT_SECS = 23 * 3600;     // newer than this: five-minute points; older: hourly ones
const CACHE_MS = 20_000, LIVE_CHART_CACHE_MS = 60_000, PAST_CACHE_MS = 600_000;
// A close under this old may still be waiting for its point, and an on-time
// open waits on it: ask again sooner.
const FRESH_SECS = 420, FRESH_CACHE_MS = 10_000;
// One range request for many recent closes stays under a day: CoinGecko gives
// five-minute points only for a range that short.
const WINDOW_SPAN_SECS = 22 * 3600;
const DAY = 86_400;

/** The first price at or after `at`, in [[ms, price]…] (any order), or null. */
export function priceAt(points, at, maxGap = MAX_GAP_SECS) {
  let best = null;
  for (const [ms, p] of points) {
    const t = ms / 1000;
    if (t >= at && t <= at + maxGap && p > 0 && (!best || t < best[0])) best = [t, p];
  }
  return best ? best[1] : null;
}

export const raw = (price) => BigInt(Math.round(price * 10 ** -stook.POSTED_EXPONENT));

/**
 * A second look before a price goes on chain: the same asset's price on its
 * deepest Solana pool, from CoinGecko's on-chain data (needs the key). A
 * price further than `CHECK_MAX_BPS` from it is not posted: the open, settle
 * or learn step fails, says why, and tries again. A round that never gets a
 * price voids after a week and pays everyone back, which is better than
 * settling on a wrong one. No pool answer is no check, never a block.
 */
export const CHECK_MINTS = {
  zcash: "A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS",
  "nvidia-xstock": "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh",
  "stonk-3": "6GmAFSYs4gk3FDao5FzzySQpPZaWsa4rUJHacpMpUNgx",
  dogwifcoin: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
};
export const CHECK_MAX_BPS = Number(process.env.GECKO_CHECK_BPS ?? 300);
/** A pool's five-minute candle may start at most this long before the instant. */
const CHECK_CANDLE_SECS = 300;

/** The pool's price at `at` from OHLCV rows [start, open, high, low, close, volume]. */
export function candlePrice(rows, at) {
  let best = null;
  for (const r of rows ?? []) if (r[0] <= at && at - r[0] < CHECK_CANDLE_SECS && (!best || r[0] > best[0])) best = r;
  if (!best) return null;
  return best[0] === at ? best[1] : best[4];
}

/** How far `price` is from `ref`, in basis points. */
export const offBps = (price, ref) => Math.abs(price / ref - 1) * 10_000;

export function geckoPrices(connection, { key = process.env.COINGECKO_API_KEY, get = fetch, now = () => Math.floor(Date.now() / 1000), log = console.log } = {}) {
  const base = key ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
  const cache = new Map();
  // After a 429 every caller waits out one cooldown (Retry-After, else a
  // minute) instead of asking again on the next pass: an open, a settle, the
  // learn pass and the odds bot all ask, so retries would keep the limit hit.
  let coolUntil = 0;
  async function ask(path, ttl) {
    const hit = cache.get(path);
    if (hit && hit.until > Date.now()) return hit.v;
    if (coolUntil > Date.now()) throw new Error(`coingecko: 429, waiting ${Math.ceil((coolUntil - Date.now()) / 1000)}s`);
    const res = await get(base + path, { headers: { accept: "application/json", ...(key ? { "x-cg-pro-api-key": key } : {}) }, signal: AbortSignal.timeout(15_000) });
    if (res.status === 429) {
      const after = Number(res.headers?.get?.("retry-after"));
      coolUntil = Date.now() + Math.min(300, after > 0 ? after : 60) * 1000;
      log(`coingecko: 429, pausing requests ${Math.round((coolUntil - Date.now()) / 1000)}s`);
    }
    if (!res.ok) throw new Error(`coingecko: ${res.status}`);
    const v = await res.json();
    if (cache.size > 200) cache.clear();
    cache.set(path, { v, until: Date.now() + ttl });
    return v;
  }
  const history = async (id, from, to, ttl) => (await ask(`/coins/${id}/market_chart/range?vs_currency=usd&from=${from}&to=${to}`, ttl)).prices ?? [];

  // Live quotes: one /simple/price request answers every coin asked about in
  // the last ten minutes, so two Cone tables (ZEC and NVDAx) cost one request
  // per 20 s, not two. Requests in flight are shared.
  const QUOTE_KEEP_MS = 600_000;
  const quoteIds = new Map(); // coin id → last asked (ms)
  let quotes = { until: 0, v: {} }, inflight = null;
  async function quote(id) {
    const t = Date.now();
    quoteIds.set(id, t);
    if (quotes.until > t && id in quotes.v) return quotes.v[id];
    if (inflight?.ids.includes(id)) return (await inflight.p)[id];
    for (const [k, at] of quoteIds) if (t - at > QUOTE_KEEP_MS) quoteIds.delete(k);
    const ids = [...quoteIds.keys()].sort();
    const p = ask(`/simple/price?ids=${ids.join(",")}&vs_currencies=usd&include_last_updated_at=true`, CACHE_MS);
    inflight = { ids, p };
    try {
      const v = (await p) ?? {};
      quotes = { until: Date.now() + CACHE_MS, v };
      return v[id];
    } finally { if (inflight?.p === p) inflight = null; }
  }

  // Five-minute points fetched for many closes at once (`prefetch`), by coin.
  const windows = new Map();
  const recentTtl = (age) => (age < FRESH_SECS ? FRESH_CACHE_MS : age < 2 * 3600 ? CACHE_MS : PAST_CACHE_MS);

  async function lookup(id, at, gap = MAX_GAP_SECS) {
    const t = now();
    if (t - at < RECENT_SECS) {
      // A window that covers the close answers it; a close with no point in
      // it is answered "none" only if the window was asked for after the
      // point could have come (otherwise ask for that close alone).
      const w = windows.get(id);
      if (w && w.until > Date.now() && w.from <= at - 600 && at + gap <= w.to) {
        const p = priceAt(w.points, at, gap);
        if (p !== null || w.askedAt >= at + gap + 60) return p;
      }
      return priceAt(await history(id, at - 600, at + Math.max(900, gap + 300), recentTtl(t - at)), at, gap);
    }
    // One request answers every past close of a new series: from a fixed
    // hour, so repeats hit the cache.
    const hour = Math.floor(t / 3600) * 3600;
    const points = await history(id, hour - 46 * DAY, hour, PAST_CACHE_MS);
    // No point at all in 46 days is a fault, not an answer for one close.
    if (!points.length) throw new Error("coingecko: an empty history");
    return priceAt(points, at, gap);
  }

  /**
   * A price for a late open: [the whole minute it is from, price], or null.
   * The minute is the price's own, never a later one, and 20 s past (the
   * cluster's clock may lag). The simple quote, or when that is too old the
   * newest chart point. A minute on the five-minute grid may be a close, so
   * there only the chart's point for it is taken, as that close would take.
   */
  async function livePrice(id) {
    const minute = (s) => Math.floor(s / 60) * 60;
    const fresh = (s) => now() - s >= 0 && now() - s < MAX_GAP_SECS && minute(s) <= now() - 20;
    const q = await quote(id);
    const at = q?.last_updated_at;
    if (q?.usd > 0 && fresh(at) && minute(at) % 300) return [minute(at), q.usd];
    if (!(q?.usd > 0)) log(`coingecko: ${id} has no quote`);
    else if (!(now() - at < MAX_GAP_SECS)) log(`coingecko: ${id} quote refused, ${now() - at}s old`);
    const base = Math.floor(now() / 300) * 300;
    const points = await history(id, base - 900, base + 600, LIVE_CHART_CACHE_MS);
    const newest = Math.max(...points.filter(([ms, p]) => p > 0 && fresh(ms / 1000)).map(([ms]) => ms / 1000));
    return Number.isFinite(newest) ? [minute(newest), priceAt(points, minute(newest))] : null;
  }

  /** The deepest Solana pool of `mint`, by reserve (kept six hours). */
  async function poolOf(mint) {
    const pools = (await ask(`/onchain/networks/solana/tokens/${mint}/pools?page=1`, 6 * 3_600_000))?.data ?? [];
    const best = pools.map((p) => p?.attributes).filter((a) => a?.address).sort((a, b) => Number(b.reserve_in_usd) - Number(a.reserve_in_usd))[0];
    return best?.address ?? null;
  }

  /** CoinGecko's on-chain price of coin `id` at `at`, or null: no check. */
  async function poolPrice(id, at) {
    const mint = CHECK_MINTS[id];
    if (!key || !mint) return null;
    try {
      const pool = await poolOf(mint);
      if (!pool) return null;
      const age = now() - at;
      const body = await ask(`/onchain/networks/solana/pools/${pool}/ohlcv/minute?aggregate=5&before_timestamp=${at + CHECK_CANDLE_SECS}&limit=3&currency=usd&token=${mint}`, age < 900 ? CACHE_MS : PAST_CACHE_MS);
      return candlePrice(body?.data?.attributes?.ohlcv_list, at);
    } catch (e) {
      log(`coingecko: no pool check for ${id} at ${at}: ${e?.message ?? e}`);
      return null;
    }
  }

  /** Throws when `price` (raw, posted exponent) is too far from the pool. */
  async function check(id, at, price) {
    const ref = await poolPrice(id, at);
    if (ref === null || !(ref > 0)) return;
    const p = Number(price) * 10 ** stook.POSTED_EXPONENT, off = offBps(p, ref);
    if (off > CHECK_MAX_BPS) throw new Error(`coingecko: ${id} at ${at} is ${p} but its Solana pool says ${ref.toFixed(4)} (${(off / 100).toFixed(2)}% apart); not posted`);
  }

  const coinId = (feedHex) => stook.postedCoinId(Buffer.from(feedHex, "hex"));

  /**
   * One range request for every recent close in `ats` (unix seconds): the
   * learn pass asks this once per series, then each close is answered from
   * it. A 15-minute series catching up a few hours costs one request, not one
   * per close. Closes older than a day are already served by one hourly
   * request (`lookup`). Returns how many requests it made.
   */
  async function prefetch(feedHex, ats) {
    const id = coinId(feedHex);
    if (!id) return 0;
    const t = now();
    let recent = ats.map(Number).filter((a) => a % 60 === 0 && t - a < RECENT_SECS && a <= t);
    if (!recent.length) return 0;
    const newest = Math.max(...recent);
    recent = recent.filter((a) => a >= newest - WINDOW_SPAN_SECS);
    const from = Math.min(...recent) - 600, to = newest + 900;
    // Two series of one coin (ZCAT's daily and 15-minute) share a window that
    // already covers these closes.
    const w = windows.get(id);
    if (w && w.until > Date.now() && w.from <= from && to <= w.to) return 0;
    const ttl = recentTtl(t - newest);
    const points = await history(id, from, to, ttl);
    windows.set(id, { from, to, points, askedAt: t, until: Date.now() + ttl });
    return 1;
  }

  /**
   * The live quote for a coin id (the odds bot): `{ price, expo, publishTime }`
   * in the posted exponent, or null when CoinGecko has none. Cached 20 s, and
   * one request answers every coin (`quote`).
   */
  async function spot(id) {
    const q = await quote(id);
    if (!(q?.usd > 0) || !(q?.last_updated_at > 0)) return null;
    return { price: raw(q.usd), expo: stook.POSTED_EXPONENT, publishTime: Number(q.last_updated_at) };
  }

  return {
    prefetch,
    spot,
    coinId,
    isPosted: (feedHex) => coinId(feedHex) !== null,
    poolPrice,
    /**
     * The price for `at` (or, `live`, a late open's), in Hermes' `parsed`
     * shape. `maxGap`: how late CoinGecko's point may be (the learn pass
     * widens it for an old close with no point near it).
     */
    async price(feedHex, at, live = false, maxGap = MAX_GAP_SECS) {
      const id = coinId(feedHex), feedId = Uint8Array.from(Buffer.from(feedHex, "hex"));
      const none = { parsed: undefined, vaas: {} };
      const found = live ? await livePrice(id) : null;
      if (live && !found) return none;
      const t = found ? found[0] : Number(at);
      if (t % 60) return none;
      const account = stook.derivePostedPrice(feedId, BigInt(t));
      const there = await connection.getAccountInfo(account);
      let price;
      if (there) price = stook.decodePostedPrice(there.data).price;
      else if (found) price = raw(found[1]);
      else {
        const p = await lookup(id, t, maxGap);
        if (p === null) return none;
        price = raw(p);
      }
      // A new price, about to be posted for good: check it first.
      if (!there) await check(id, t, price);
      // `pool`: exact for its instant, as a pool's average is (crank.ts).
      return {
        parsed: { id: feedHex, price: { price: String(price), conf: "0", expo: stook.POSTED_EXPONENT, publish_time: t }, metadata: { prev_publish_time: t - 1 }, pool: true },
        vaas: { posted: { account, feedId, at: BigInt(t), price, exists: !!there } },
      };
    },
  };
}

/** `fetch(path, feedHex, { live, maxGap })` that answers CoinGecko feeds here and the rest from `fallback`. */
export const geckoRouted = (gecko, fallback) => async (path, feedHex, opts = {}) =>
  gecko.isPosted(feedHex) ? gecko.price(feedHex, path.split("/").pop(), opts.live, opts.maxGap) : fallback(path, feedHex, opts);
