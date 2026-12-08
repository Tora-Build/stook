// The round resolver: a coin's symbol to the round a call link trades.
//
//   SYM -> devnet mint (DEVNET_MINTS) -> feed (FEED_OVERRIDES, else the coin's
//   anchor) -> series PDA -> next day's index -> ladder PDA -> decodeLadder
//
// The day is chosen as the app chooses it (useStreet.ts), not from house.round:
// the house still names a round after its bell until the keeper collects it,
// and a link must never trade a day the app has already left.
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
  SI: { symbol: "SI", anchor: { symbol: "NVDAx", name: "Nvidia", feedId: "4244d07890e4610f46bbde67de8f43a4bf8b569eebe904f136b469f148503b7f", dp: 2 } },
  KNOTS: { symbol: "KNOTS", anchor: { symbol: "STONK", name: "STONK", feedId: "f68272be1240150c36b54dce26a9b75f62f507a94f49f43533a5050c77e07049", dp: 4 } },
  WIF: { symbol: "WIF", anchor: { symbol: "WIF", name: "dogwifhat", feedId: "636f696e6765636b6f3a646f67776966636f696e000000000000000000000000", dp: 4 } },
  GP: { symbol: "GP", anchor: { symbol: "GLDx", name: "Gold", feedId: "e7d1138d0083368634087268c64b7bea0b4101a6365f83915cba9e76a8364b96", dp: 2 } },
};

/** A lookup the caller turns into a 404. */
export class NotFound extends Error {
  constructor(message) { super(message); this.name = "NotFound"; this.status = 404; }
}

/** A coin whose mint the program would refuse: a 409, never a 0 bps fee. */
export class Refused extends Error {
  constructor(message) { super(message); this.name = "Refused"; this.status = 409; }
}

// As apps/stook/src/lib/coins.ts: a bad or missing JSON var is an empty map.
// A dashboard var of type JSON (or a TOML table) reaches env already parsed.
const jsonVar = (v) => {
  if (v && typeof v === "object") return v;
  try { const j = JSON.parse(v || "{}"); return j && typeof j === "object" ? j : {}; } catch { return {}; }
};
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
  // The app parses hex in either case, so the same override must work here.
  const feed = o?.feedId ? { symbol: o.symbol, name: o.name, feedId: String(o.feedId).toLowerCase(), dp: o.dp } : coin.anchor;
  if (!/^[0-9a-f]{64}$/.test(feed.feedId)) throw new NotFound(`no feed for ${key}`);
  // A bad mint is a config error; it must not read as a chain outage (502).
  let pk;
  // A number would make a key from its value, so only a base58 string counts.
  try { if (typeof mint !== "string") throw 0; pk = new PublicKey(mint); } catch { throw new NotFound(`no devnet mint for ${key}`); }
  return { key, symbol: coin.symbol, mint: pk, feed };
}

export const connectionFor = (env) => new Connection(env.RPC_URL, { commitment: "confirmed", disableRetryOnRateLimit: true });

/**
 * The next index of `s` with a round after the one closing at or before `t`,
 * as the app's useStreetRounds: the first bell still ahead. Bounded as there,
 * so an odd series cannot loop for ever.
 */
export function nextIndex(s, t) {
  const last = stook.indexAtOrBefore(s, BigInt(t));
  let i = last + 1;
  while (!stook.hasRound(s, i) && i < last + 60) i++;
  return i;
}

/**
 * What a round is doing at `t` (unix s), as the app's phaseOf. A round past
 * locksAt is still "open" on chain but takes no calls: that is "locked".
 */
export function phaseOf(l, t) {
  if (!l) return "none";
  if (l.status === "open") return t < Number(l.locksAt) ? "live" : "locked";
  if (l.status === "seeding") return "opening";
  return l.status;
}

/**
 * The round for `sym` whose bell is next: the series' next day, which may not
 * exist yet (`l` then is null and `phase` is "none"). `houseRound` is the
 * round the house's money is in, which can still be an older day.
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
  if (mint.report.verdict === "refused") throw new Refused(`mint refused for ${coin.key}`);

  const t = Math.floor(now / 1000);
  const index = nextIndex(s, t);
  const ladder = stook.deriveLadderPda({ series, index });
  const lA = await conn.getAccountInfo(ladder);
  const l = lA && lA.data.length >= stook.LADDER_SIZE ? stook.decodeLadder(lA.data) : null;
  // The PDA fixes series and index; a mismatch means a bad read.
  if (l && (!l.series.equals(series) || l.index !== index)) throw new Error(`ladder ${ladder.toBase58()} is not day ${index} of ${series.toBase58()}`);
  const houseRound = h?.round ?? null;
  return { coin, series, s, house, h, houseRound, ladder, l, index, status: l?.status ?? "none", phase: phaseOf(l, t), epoch, mint };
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
    // Use phase, not status, to decide whether a call is possible.
    phase: r.phase,
    houseRound: r.houseRound ? r.houseRound.toBase58() : null,
    locksAt: r.l ? Number(r.l.locksAt) : null,
    settlesAt: r.l ? Number(r.l.settlesAt) : null,
    epoch: Number(r.epoch),
    mintVerdict: r.mint.report.verdict,
    // resolveRound refuses a "refused" mint, so a missing fee here is a real 0.
    feeBps: r.mint.report.transferFee?.bps ?? 0,
  };
}
