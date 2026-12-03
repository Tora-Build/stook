// The round resolver: a coin's symbol to the round a call link trades.
//
//   SYM -> devnet mint (DEVNET_MINTS) -> feed (FEED_OVERRIDES, else the coin's
//   anchor) -> series PDA -> house -> house.round -> decodeLadder
//
// plus the mint account and the cluster epoch, so `classifyMint` reports the
// transfer fee in force now. Nothing is cached: every call reads the chain
// again, so a fee schedule that turns at an epoch boundary is never stale.

import { Connection, PublicKey } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";

/**
 * The street's coins: key -> anchor feed. Copied (keys and anchors only, no
 * mints) from apps/stook/src/lib/coins.ts `ALL_COINS`; keep the two in step.
 * The mint always comes from DEVNET_MINTS, so no mint is written here.
 */
export const COINS = {
  ZCAT: { symbol: "ZCAT", anchor: { symbol: "ZEC", name: "Zcash", feedId: "be9b59d178f0d6a97ab4c343bff2aa69caa1eaae3e9048a65788c529b125bb24", dp: 2 } },
  KNOTS: { symbol: "KNOTS", anchor: { symbol: "STONK", name: "STONK", feedId: "f68272be1240150c36b54dce26a9b75f62f507a94f49f43533a5050c77e07049", dp: 4 } },
  GP: { symbol: "GP", anchor: { symbol: "GLDx", name: "Gold", feedId: "e7d1138d0083368634087268c64b7bea0b4101a6365f83915cba9e76a8364b96", dp: 2 } },
};

/** A lookup the caller turns into a 404. */
export class NotFound extends Error {
  constructor(message) { super(message); this.name = "NotFound"; this.status = 404; }
}

// As apps/stook/src/lib/coins.ts: a bad or missing JSON var is an empty map.
const jsonVar = (v) => { try { const j = JSON.parse(v || "{}"); return j && typeof j === "object" ? j : {}; } catch { return {}; } };
export const hexBytes = (h) => Uint8Array.from(h.match(/.{2}/g).map((b) => parseInt(b, 16)));

/**
 * The coin behind `sym` on this Worker's cluster, or a NotFound. A coin needs
 * a devnet mint: the mainnet mints do not exist on devnet, so falling back to
 * them (as the app's `mintOf` does) would only find no series.
 */
export function coinOf(sym, env) {
  const key = String(sym ?? "").toUpperCase();
  const coin = Object.hasOwn(COINS, key) ? COINS[key] : null;
  const mint = jsonVar(env.DEVNET_MINTS)[key];
  if (!coin || !mint) throw new NotFound(`unknown coin: ${String(sym ?? "").slice(0, 16)}`);
  // As the app's `anchorOf`: an override replaces the anchor's feed and labels.
  const o = jsonVar(env.FEED_OVERRIDES)[key];
  const feed = o?.feedId ? { symbol: o.symbol, name: o.name, feedId: o.feedId, dp: o.dp } : coin.anchor;
  if (!/^[0-9a-f]{64}$/.test(feed.feedId)) throw new NotFound(`no feed for ${key}`);
  return { key, symbol: coin.symbol, mint: new PublicKey(mint), feed };
}

export const connectionFor = (env) => new Connection(env.RPC_URL, { commitment: "confirmed", disableRetryOnRateLimit: true });

/** The next index of `s` with a round after the one closing at or before `t` (as the sim's `todayAndTomorrow`). */
export function nextIndex(s, t) {
  let i = stook.indexAtOrBefore(s, BigInt(t)) + 1;
  while (!stook.hasRound(s, i)) i++;
  return i;
}

/**
 * Today's round for `sym`. The house names the round its money is in; while
 * it is idle, the round is the series' next day, which may not exist yet
 * (`ladder` then is null and `status` is "none").
 */
export async function resolveRound(conn, sym, env, now = Date.now()) {
  const coin = coinOf(sym, env);
  const series = stook.deriveSeries(hexBytes(coin.feed.feedId), coin.mint, 0);
  const house = stook.deriveHouse(series);
  const [[sA, hA, mA], epochInfo] = await Promise.all([
    conn.getMultipleAccountsInfo([series, house, coin.mint]),
    conn.getEpochInfo(),
  ]);
  if (!sA) throw new NotFound(`no series for ${coin.key}`);
  if (!mA) throw new NotFound(`no mint for ${coin.key}`);
  const s = stook.decodeSeries(sA.data);
  const h = hA ? stook.decodeHouse(hA.data) : null;
  const epoch = BigInt(epochInfo.epoch);
  const mint = { tokenProgram: mA.owner, report: stook.classifyMint(new Uint8Array(mA.data), epoch) };

  const index = h?.round ? null : nextIndex(s, Math.floor(now / 1000));
  const ladder = h?.round ?? stook.deriveLadderPda({ series, index });
  const lA = await conn.getAccountInfo(ladder);
  const l = lA && lA.data.length >= stook.LADDER_SIZE ? stook.decodeLadder(lA.data) : null;
  // A house round must belong to this series; anything else is a bad read.
  if (l && !l.series.equals(series)) throw new Error(`ladder ${ladder.toBase58()} is not in series ${series.toBase58()}`);
  return { coin, series, s, house, h, ladder, l, index: l?.index ?? index, status: l?.status ?? "none", epoch, mint };
}

/** The JSON a caller sees: addresses as base58, no mint. */
export function roundSummary(r) {
  return {
    coin: r.coin.key,
    feed: r.coin.feed.symbol,
    series: r.series.toBase58(),
    ladder: r.ladder.toBase58(),
    index: r.index,
    status: r.status,
    locksAt: r.l ? Number(r.l.locksAt) : null,
    settlesAt: r.l ? Number(r.l.settlesAt) : null,
    epoch: Number(r.epoch),
    feeBps: r.mint.report.transferFee?.bps ?? 0,
  };
}
