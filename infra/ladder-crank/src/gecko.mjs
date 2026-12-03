// CoinGecko anchors (program: `posted_oracle`, devnet): a series or round
// whose feed id is the text `coingecko:<coin id>`. The price for an instant is
// CoinGecko's first price at or after it, posted on chain once, in the same
// transaction as the open, settle or observe that reads it (`postAndConsume`).
//
// ENV  COINGECKO_API_KEY  (optional) the paid API; without it the public one.

import { stook } from "@sooth/sdk-solana";

/** How long after the instant CoinGecko's price may be: its points are five minutes apart. */
export const MAX_GAP_SECS = 300;
const RECENT_SECS = 2 * 3600;      // newer than this: five-minute points; older: hourly ones
const CACHE_MS = 20_000, PAST_CACHE_MS = 600_000;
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

export function geckoPrices(connection, { key = process.env.COINGECKO_API_KEY, get = fetch, now = () => Math.floor(Date.now() / 1000) } = {}) {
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
    if (t - at < RECENT_SECS) return priceAt(await history(id, at - 600, at + 900, CACHE_MS), at);
    // One request answers every past close of a new series: from a fixed
    // hour, so repeats hit the cache.
    const hour = Math.floor(t / 3600) * 3600;
    return priceAt(await history(id, hour - 46 * DAY, hour, PAST_CACHE_MS), at);
  }

  const coinId = (feedHex) => stook.postedCoinId(Buffer.from(feedHex, "hex"));
  return {
    isPosted: (feedHex) => coinId(feedHex) !== null,
    /** The price for `at` (or, `live`, for the last whole minute), in Hermes' `parsed` shape. */
    async price(feedHex, at, live = false) {
      const id = coinId(feedHex), feedId = Uint8Array.from(Buffer.from(feedHex, "hex"));
      // A little behind the wall clock: the cluster's may lag.
      const t = live ? Math.floor((now() - 20) / 60) * 60 : Number(at);
      const none = { parsed: undefined, vaas: {} };
      if (t % 60) return none;
      const account = stook.derivePostedPrice(feedId, BigInt(t));
      const there = await connection.getAccountInfo(account);
      let price;
      if (there) price = stook.decodePostedPrice(there.data).price;
      else if (live) {
        const q = (await ask(`/simple/price?ids=${id}&vs_currencies=usd&include_last_updated_at=true`, CACHE_MS))[id];
        if (!(q?.usd > 0) || now() - q.last_updated_at > MAX_GAP_SECS) return none;
        price = raw(q.usd);
      } else {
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
