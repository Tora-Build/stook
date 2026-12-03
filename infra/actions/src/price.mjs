// What a card needs from outside the program: the feed's live price and the
// coin's dollar rate. Both as the app reads them (chain.ts fetchLivePrice,
// usd.tsx useCoinQuotes).
import { PublicKey } from "@solana/web3.js";
import { hexBytes } from "./round.mjs";

const PYTH_PUSH_ORACLE = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
const FRESH_SECS = 180;
const TIMEOUT_MS = 4_000;
export const site = (env) => env.SITE_URL || "https://stookstreet.xyz";

/** A PriceUpdateV2's price message, found by its feed id; null if it is not there. */
export function decodePush(data, feed) {
  const d = Buffer.from(data), at = d.indexOf(Buffer.from(feed));
  if (at < 0 || d.length < at + 60) return null;
  return { price: d.readBigInt64LE(at + 32), expo: d.readInt32LE(at + 48), publishTime: Number(d.readBigInt64LE(at + 52)) };
}

/**
 * The live price, or null. Unlike the app's, a stale one is never returned: a
 * link's three buttons are centred on it, so an old price sells a wrong floor.
 */
export async function livePrice(conn, feedId, env, now = Date.now(), get = fetch) {
  const feed = hexBytes(feedId), t = now / 1000;
  const ok = (p) => p && p.price > 0n && t - p.publishTime < FRESH_SECS;
  try {
    const [pda] = PublicKey.findProgramAddressSync([Uint8Array.of(0, 0), feed], PYTH_PUSH_ORACLE);
    const a = await conn.getAccountInfo(pda), p = a && decodePush(a.data, feed);
    if (ok(p)) return p;
  } catch { /* fall through to /pyth */ }
  try {
    const r = await get(`${site(env)}/pyth?id=${feedId}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const j = r.ok ? await r.json() : null;
    const p = j && { price: BigInt(j.price), expo: Number(j.expo), publishTime: Number(j.publishTime) };
    if (ok(p)) return p;
  } catch { /* none */ }
  return null;
}

/** Dollars per whole coin, or null: then a link takes whole coins, as the app does. */
export async function usdRate(key, env, get = fetch) {
  try {
    const r = await get(`${site(env)}/coins`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const v = r.ok ? (await r.json())?.[key]?.usd : null;
    return typeof v === "number" && v > 0 ? v : null;
  } catch { return null; }
}
