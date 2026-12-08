// When a site data route fails (the Worker is down or over the free plan's
// daily cap), the browser asks the source itself: CoinGecko's public API and
// Jupiter both answer browsers. Display only, as the routes are.
import { stook } from "@sooth/sdk-solana";
import { COINS, anchorOf, keyOf } from "./coins";

const CG = "https://api.coingecko.com/api/v3";

/** The route's JSON, else `direct()`'s. */
export async function routeOr<T>(path: string, direct: () => Promise<T>): Promise<T> {
  try {
    const r = await fetch(path, { cache: "no-store" });
    if (r.ok) return (await r.json()) as T;
  } catch { /* ask the source */ }
  return direct();
}

/** The CoinGecko coin id behind an anchor symbol on the street (ZEC -> zcash). */
export const geckoIdOf = (anchorSymbol: string): string | null => {
  for (const c of COINS) {
    const a = anchorOf(c);
    if (a.symbol === anchorSymbol && a.feedId) return stook.postedCoinId(Uint8Array.from(a.feedId.match(/.{2}/g)!.map((b) => parseInt(b, 16))));
  }
  return null;
};

/** `/chart?sym=` from CoinGecko: a day of prices, [unix seconds, usd]. */
export async function directChart(anchorSymbol: string): Promise<{ points: [number, number][] }> {
  const id = geckoIdOf(anchorSymbol);
  if (!id) return { points: [] };
  const j = await (await fetch(`${CG}/coins/${id}/market_chart?vs_currency=usd&days=1`)).json();
  return { points: (j?.prices ?? []).map(([ms, p]: [number, number]) => [Math.floor(ms / 1000), p]) };
}

/** `/coins` from Jupiter: each street coin's dollar price and 24 h move, by route key. */
export async function directCoins(): Promise<Record<string, { usd: number; change24h: number | null }>> {
  const j = await (await fetch(`https://lite-api.jup.ag/price/v3?ids=${COINS.map((c) => c.mint).join(",")}`)).json();
  const out: Record<string, { usd: number; change24h: number | null }> = {};
  for (const c of COINS) {
    const q = j?.[c.mint];
    if (q?.usdPrice > 0) out[keyOf(c)] = { usd: q.usdPrice, change24h: typeof q.priceChange24h === "number" ? q.priceChange24h : null };
  }
  return out;
}

/** `/pyth` for a CoinGecko feed: the simple price, in the 1e-8 shape. */
export async function directQuote(coinId: string): Promise<{ price: string; conf: string; expo: number; publishTime: number } | null> {
  const q = (await (await fetch(`${CG}/simple/price?ids=${coinId}&vs_currencies=usd&include_last_updated_at=true`)).json())?.[coinId];
  if (!(q?.usd > 0)) return null;
  return { price: String(Math.round(q.usd * 1e8)), conf: "0", expo: -8, publishTime: Number(q.last_updated_at) || Math.floor(Date.now() / 1000) };
}

/** `/gecko/history` from CoinGecko: 32 days of hourly prices. */
export async function directHistory(coinId: string): Promise<{ points: [number, number][] }> {
  const to = Math.floor(Date.now() / 3_600_000) * 3600;
  const j = await (await fetch(`${CG}/coins/${coinId}/market_chart/range?vs_currency=usd&from=${to - 32 * 86_400}&to=${to}`)).json();
  if (!Array.isArray(j?.prices) || !j.prices.length) throw new Error("unavailable");
  return { points: j.prices.map(([ms, p]: [number, number]) => [Math.round(ms / 1000), p]) };
}

/** `/prices` from CoinGecko: each street coin's anchor price and 24 h move, by route key. */
export async function directPrices(): Promise<Record<string, { price: number; at: number; change24h: number | null }>> {
  const ids = new Map<string, string>();
  for (const c of COINS) { const id = geckoIdOf(anchorOf(c).symbol); if (id) ids.set(keyOf(c), id); }
  const j = await (await fetch(`${CG}/simple/price?ids=${[...new Set(ids.values())].join(",")}&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true`)).json();
  const out: Record<string, { price: number; at: number; change24h: number | null }> = {};
  for (const [k, id] of ids) {
    const q = j?.[id];
    if (q?.usd > 0) out[k] = { price: q.usd, at: Number(q.last_updated_at) || Math.floor(Date.now() / 1000), change24h: typeof q.usd_24h_change === "number" ? q.usd_24h_change : null };
  }
  return out;
}

/** `/chart?coin=` from CoinGecko, by route key. */
export const directChartOfCoin = (key: string) => {
  const c = COINS.find((x) => keyOf(x) === key);
  return c ? directChart(anchorOf(c).symbol) : Promise.resolve({ points: [] as [number, number][] });
};
