// CoinGecko anchors (program: `posted_oracle`, devnet): a series or round
// whose feed id is the text `coingecko:<coin id>`. The price for an instant is
// CoinGecko's first price at or after it, posted on chain once, in the same
// transaction as the open, settle or observe that reads it (`postAndConsume`).
//
// ENV  COINGECKO_API_KEY  (optional) the paid API; without it the public one.

import { stook } from "@sooth/sdk-solana";

/** How long after the instant CoinGecko's price may be: its points are five minutes apart. */
export const MAX_GAP_SECS = 300;
const RECENT_SECS = 23 * 3600;     // newer than this: five-minute points; older: hourly ones
const CACHE_MS = 20_000, LIVE_CHART_CACHE_MS = 60_000, PAST_CACHE_MS = 600_000;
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

export function geckoPrices(connection, { key = process.env.COINGECKO_API_KEY, get = fetch, now = () => Math.floor(Date.now() / 1000), log = console.log } = {}) {
  const base = key ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
  const cache = new Map();
  async function ask(path, ttl) {
    const hit = cache.get(path);
    if (hit && hit.until > Date.now()) return hit.v;
    const res = await get(base + path, { headers: { accept: "application/json", ...(key ? { "x-cg-pro-api-key": key } : {}) }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`coingecko: ${res.status}`);
    const v = await res.json();
    if (cache.size > 200) cache.clear();
    cache.set(path, { v, until: Date.now() + ttl });
    return v;
  }
  const history = async (id, from, to, ttl) => (await ask(`/coins/${id}/market_chart/range?vs_currency=usd&from=${from}&to=${to}`, ttl)).prices ?? [];

  async function lookup(id, at) {
    const t = now();
    if (t - at < RECENT_SECS) return priceAt(await history(id, at - 600, at + 900, t - at < 2 * 3600 ? CACHE_MS : PAST_CACHE_MS), at);
    // One request answers every past close of a new series: from a fixed
    // hour, so repeats hit the cache.
    const hour = Math.floor(t / 3600) * 3600;
    const points = await history(id, hour - 46 * DAY, hour, PAST_CACHE_MS);
    // No point at all in 46 days is a fault, not an answer for one close.
    if (!points.length) throw new Error("coingecko: an empty history");
    return priceAt(points, at);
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
    const q = (await ask(`/simple/price?ids=${id}&vs_currencies=usd&include_last_updated_at=true`, CACHE_MS))[id];
    const at = q?.last_updated_at;
    if (q?.usd > 0 && fresh(at) && minute(at) % 300) return [minute(at), q.usd];
    if (!(q?.usd > 0)) log(`coingecko: ${id} has no quote`);
    else if (!(now() - at < MAX_GAP_SECS)) log(`coingecko: ${id} quote refused, ${now() - at}s old`);
    const base = Math.floor(now() / 300) * 300;
    const points = await history(id, base - 900, base + 600, LIVE_CHART_CACHE_MS);
    const newest = Math.max(...points.filter(([ms, p]) => p > 0 && fresh(ms / 1000)).map(([ms]) => ms / 1000));
    return Number.isFinite(newest) ? [minute(newest), priceAt(points, minute(newest))] : null;
  }

  const coinId = (feedHex) => stook.postedCoinId(Buffer.from(feedHex, "hex"));
  return {
    isPosted: (feedHex) => coinId(feedHex) !== null,
    /** The price for `at` (or, `live`, a late open's), in Hermes' `parsed` shape. */
    async price(feedHex, at, live = false) {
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
        const p = await lookup(id, t);
        if (p === null) return none;
        price = raw(p);
      }
      // `pool`: exact for its instant, as a pool's average is (crank.ts).
      return {
        parsed: { id: feedHex, price: { price: String(price), conf: "0", expo: stook.POSTED_EXPONENT, publish_time: t }, metadata: { prev_publish_time: t - 1 }, pool: true },
        vaas: { posted: { account, feedId, at: BigInt(t), price, exists: !!there } },
      };
    },
  };
}

/** `fetch(path, feedHex, { live })` that answers CoinGecko feeds here and the rest from `fallback`. */
export const geckoRouted = (gecko, fallback) => async (path, feedHex, opts = {}) =>
  gecko.isPosted(feedHex) ? gecko.price(feedHex, path.split("/").pop(), opts.live) : fallback(path, feedHex, opts);
