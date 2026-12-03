// The pure builder behind call links: no fetch, no RPC, no env. Given the
// accounts already read, it says what a call buys and builds the unsigned
// transactions a wallet signs. The SDK's LiteSVM test imports this file as it
// is, so what lands there is what the Worker serves.
//
// The maths is the app's, line for line:
//   spend -> shares   apps/stook/src/hooks/useCallOrder.ts `sharesOf`
//   the limit         useCallOrder `limit` (stook.maxGrossFor)
//   the shapes        apps/stook/src/lib/call.ts `toShape` (near: tent(c, s + 1))
//   the send          apps/stook/src/lib/chain.ts `send` (withHeap, 50,000 µlamports)
//   the collect       apps/stook/src/lib/collect.ts `collectTxs` (packByCompute)
// with two changes the plan asks for: the quote is taken at now + 10 s, as the
// sim does, since a link's tx lands later than the app's; and the slippage is
// 150 bps in the last 6 h before the lock, where the depth thins and the fee
// ramps, 50 bps before that.

import { PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { stook } from "@sooth/sdk-solana";

const LAST = stook.BINS - 1;
/** Widest near call: ±7 floors is h = 8, the program's MAX_HEIGHT (call.ts MAX_S). */
export const MAX_S = stook.MAX_HEIGHT - 1;
/** The app's How sure presets (call.ts SURE), and the three buttons on a card. */
export const SURE = [["Sure", 1], ["Pretty sure", 3], ["Not sure", 6]];
export const BUTTONS = [["Tight", 1], ["Medium", 3], ["Wide", 6]];
/** The dollar amounts a card offers. $1 first: a devnet round is small, and $5 moves its price a lot. */
export const USD_AMOUNTS = [1, 5, 20];
export const DEFAULT_USD = 1;
/** Without a dollar rate the app takes coins, 100 by default. */
export const COIN_AMOUNTS = [20, 100, 500];
export const DEFAULT_COINS = 100;
/** Bounds a link's amount must sit in: dollars, or whole coins. */
export const USD_MIN = 1, USD_MAX = 100, COIN_MAX = 1_000_000_000;
/** The app's priority fee on every send (chain.ts `send`). */
export const PRIORITY_MICROLAMPORTS = 50_000;
/** How far ahead a link quotes: the tx is signed and lands after the read. */
export const QUOTE_AHEAD_SECS = 10;
export const SLIPPAGE_BPS = 50n, LATE_SLIPPAGE_BPS = 150n, LATE_SECS = 6 * 3600;
/** At most this many calls in one collect link. */
export const MAX_SHAPES = 32;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/**
 * A decimal string as a raw integer at `expo` (a feed's exponent, e.g. -8),
 * rounded down. Strings only, so no float ever moves a price across a floor.
 * Null for anything but a plain positive decimal.
 */
export function rawPrice(text, expo) {
  const m = /^(\d{1,15})(?:\.(\d{1,18}))?$/.exec(String(text ?? ""));
  if (!m || expo > 0) return null;
  const places = -expo, frac = (m[2] ?? "").slice(0, places).padEnd(places, "0");
  const raw = BigInt(m[1]) * 10n ** BigInt(places) + (places ? BigInt(frac) : 0n);
  return raw > 0n ? raw : null;
}

/** A raw price at `expo` as an exact decimal string, trailing zeros dropped: 6514000000, -8 is "65.14". */
export function priceText(raw, expo) {
  if (expo >= 0) return (raw * 10n ** BigInt(expo)).toString();
  const s = raw.toString().padStart(-expo + 1, "0");
  const int = s.slice(0, s.length + expo), frac = s.slice(s.length + expo).replace(/0+$/, "");
  return frac ? `${int}.${frac}` : int;
}

/** A raw price at `from` moved to the exponent `to`, rounded down. */
export function rescale(raw, from, to) {
  return from >= to ? raw * 10n ** BigInt(from - to) : raw / 10n ** BigInt(to - from);
}

/** The floor a price lands on in round `l` (the SDK's binFor, as the program does). */
export function floorOf(l, raw, expo) {
  const r = rescale(raw, expo, l.p0Expo);
  return r > 0n ? stook.binFor(r, l.p0, l.stepBps) : 0;
}

/** A near call at floor `c`, ±`s` rows: call.ts `toShape` of `nearAt`. */
export const nearShape = (c, s) => stook.tent(clamp(c, 0, LAST), clamp(s, 1, MAX_S) + 1);

/** "lo-hi-h", the form a link carries a shape in. */
export const shapeKey = (s) => `${s.lo}-${s.hi}-${s.h}`;

/** One "lo-hi-h"; null unless it is a shape the program takes. */
export function parseShape(text) {
  const m = /^(-?\d{1,2})-(-?\d{1,2})-(\d)$/.exec(String(text ?? ""));
  if (!m) return null;
  const s = { lo: Number(m[1]), hi: Number(m[2]), h: Number(m[3]) };
  try { stook.validateShape(s); } catch { return null; }
  // A shape whose sides do not fit its height has no position PDA anyone made.
  if (s.h > 1 && s.hi - s.lo !== 2 * (s.h - 1)) return null;
  return s;
}

/** "lo-hi-h,lo-hi-h": each shape once, in order; null if any is bad or there are too many. */
export function parseShapes(text) {
  const parts = String(text ?? "").split(",").filter(Boolean);
  if (!parts.length || parts.length > MAX_SHAPES) return null;
  const out = [], seen = new Set();
  for (const p of parts) {
    const s = parseShape(p);
    if (!s) return null;
    if (!seen.has(shapeKey(s))) { seen.add(shapeKey(s)); out.push(s); }
  }
  return out;
}

/** Base units of the coin worth `usd` dollars, rounded down (usd.tsx `fromUsd`). */
export const fromUsd = (usd, decimals, rate) => (rate > 0 && usd > 0 ? BigInt(Math.floor((usd / rate) * 10 ** decimals)) : 0n);

/** The slippage a link signs for at `t`: wider in the last 6 h before the lock. */
export const slippageFor = (l, t) => (Number(l.locksAt) - t <= LATE_SECS ? LATE_SLIPPAGE_BPS : SLIPPAGE_BPS);

/**
 * The most shares `budget` (wallet side, the transfer fee included) buys of
 * `shape`: useCallOrder's `sharesOf`, the same doubling then halving search.
 * 0n when it buys none.
 */
export function sharesFor(l, shape, budget, feeBps, transferFee, at) {
  if (!budget || budget <= 0n || l.b === 0n) return 0n;
  const b = stook.depthAt(l, at);
  const cost = (n) => { try { return stook.grossFor(stook.quoteTrade({ curve: l.curve, b, feeBps, decimals: l.decimals }, shape, n).total, transferFee); } catch { return null; } };
  let lo = 0n, hi = budget > 0n ? budget : 1n;
  for (let k = 0; k < 64; k++) { const c = cost(hi); if (c === null || c > budget) break; lo = hi; hi *= 2n; }
  for (let k = 0; k < 64 && hi - lo > 1n; k++) { const mid = (lo + hi) / 2n, c = cost(mid); if (c !== null && c <= budget) lo = mid; else hi = mid; }
  return lo;
}

/**
 * What `budget` buys of `shape` in round `l` at `now` (unix s), quoted at
 * now + 10 s: the shares, what leaves the wallet, the limit signed for, and
 * the most it can land as. Null when the round can price none of it.
 */
export function quoteCall({ l, shape, budget, transferFee, nextTransferFee, now }) {
  const at = BigInt(now + QUOTE_AHEAD_SECS);
  const feeBps = stook.feeBpsAt(l.feeBps, at, l.settlesAt);
  const shares = sharesFor(l, shape, budget, feeBps, transferFee, at);
  if (shares <= 0n) return null;
  const q = stook.quoteTrade({ curve: l.curve, b: stook.depthAt(l, at), feeBps, decimals: l.decimals }, shape, shares);
  const slippageBps = slippageFor(l, now);
  return {
    shape, shares, feeBps, slippageBps, q,
    pays: stook.grossFor(q.total, transferFee),
    limit: stook.maxGrossFor(q.total, [transferFee], slippageBps),
    toWin: stook.netOf(q.maxPayout, transferFee),
    rising: stook.feeRaises(q.total, transferFee, nextTransferFee),
  };
}

export const ataOf = (mint, owner, tokenProgram) => getAssociatedTokenAddressSync(mint, owner, false, tokenProgram);
/** chain.ts `ensureAta`: makes the wallet's token account, a no-op if it is there. */
export const ensureAta = (mint, owner, tokenProgram) =>
  createAssociatedTokenAccountIdempotentInstruction(owner, ataOf(mint, owner, tokenProgram), owner, mint, tokenProgram);

/** An unsigned legacy tx as chain.ts `send` builds it: the heap frame, the CU limit, the priority fee, then `ixs`. */
export function unsignedTx(ixs, computeUnits, feePayer, blockhash) {
  const tx = new Transaction().add(...stook.withHeap(ixs, computeUnits, PRIORITY_MICROLAMPORTS));
  tx.feePayer = feePayer;
  tx.recentBlockhash = blockhash;
  return tx;
}

/** A tx as the Actions spec carries it: base64 of the wire bytes, no signature yet. */
export const txBase64 = (tx) => Buffer.from(tx.serialize({ requireAllSignatures: false, verifySignatures: false })).toString("base64");

/**
 * The call tx for `owner`: useCallOrder's `submit` with the app's `send`
 * wrapped round it. `ladder` is the round's address, `l` its decoded account.
 */
export function callTx({ ladder, l, tokenProgram, owner, quote, blockhash }) {
  const refs = stook.ladderRefs(ladder, l, tokenProgram);
  const ixs = [
    ensureAta(l.quoteMint, owner, tokenProgram),
    stook.tradeLadderIx(refs, { user: owner, userToken: ataOf(l.quoteMint, owner, tokenProgram), shape: quote.shape, shares: quote.shares, limit: quote.limit }),
  ];
  return unsignedTx(ixs, stook.tradeComputeUnits(quote.shape), owner, blockhash);
}

/** Room over a call for what a sponsor adds: up to two transfers and a mint. */
const SPONSOR_COMPUTE_UNITS = 30_000;

/**
 * A wallet's first call with someone else paying. `sponsor` pays the fee, the
 * token account and (`rent`) the position; `faucet` mints `coins`; `tip` is
 * the SOL its collect will need. The rent goes straight to the position's
 * address, which Anchor's init then finds paid, so no rent passes through the
 * wallet; the program hands it to the wallet when the call is collected.
 */
export function sponsoredTx({ ladder, l, tokenProgram, owner, shape, shares, limit, sponsor, faucet, coins, rent, tip, blockhash }) {
  const refs = stook.ladderRefs(ladder, l, tokenProgram), ata = ataOf(l.quoteMint, owner, tokenProgram);
  const pay = (to, lamports) => (lamports > 0 ? [SystemProgram.transfer({ fromPubkey: sponsor, toPubkey: to, lamports })] : []);
  const ixs = [
    createAssociatedTokenAccountIdempotentInstruction(sponsor, ata, owner, l.quoteMint, tokenProgram),
    ...(coins > 0n ? [createMintToInstruction(l.quoteMint, ata, faucet, coins, [], tokenProgram)] : []),
    ...pay(positionKeys(ladder, owner, [shape])[0], rent),
    ...pay(owner, tip),
    stook.tradeLadderIx(refs, { user: owner, userToken: ata, shape, shares, limit }),
  ];
  return unsignedTx(ixs, stook.tradeComputeUnits(shape) + SPONSOR_COMPUTE_UNITS, sponsor, blockhash);
}

/** The position PDA of each shape, in order. */
export const positionKeys = (ladder, owner, shapes) => shapes.map((s) => stook.deriveLadderPosition(ladder, owner, s));

/**
 * The collect txs for the `held` shapes (those whose position exists): every
 * one redeemed, packed by compute as collect.ts does, the first tx also
 * making the wallet's token account. Each chunk keeps the shapes it redeems,
 * so a link can carry the rest on.
 */
export function collectChunks({ ladder, l, tokenProgram, owner, held }) {
  const refs = stook.ladderRefs(ladder, l, tokenProgram);
  const ata = ataOf(l.quoteMint, owner, tokenProgram);
  const chunks = stook.packByCompute(held.map((s) => ({ ix: { s, ix: stook.redeemLadderIx(refs, owner, ata, s) }, units: stook.REDEEM_COMPUTE_UNITS })));
  return chunks.map((c, n) => ({
    shapes: c.ixs.map((x) => x.s),
    computeUnits: c.units,
    ixs: [...(n === 0 ? [ensureAta(l.quoteMint, owner, tokenProgram)] : []), ...c.ixs.map((x) => x.ix)],
  }));
}

/** A chunk as an unsigned tx for `owner`. */
export const collectTx = (chunk, owner, blockhash) => unsignedTx(chunk.ixs, chunk.computeUnits, owner, blockhash);

/** A base58 key a wallet can sign for: on the curve, so never a PDA. Null otherwise. */
export function walletKey(text) {
  if (typeof text !== "string" || text.length < 32 || text.length > 44) return null;
  try { const k = new PublicKey(text); return PublicKey.isOnCurve(k.toBytes()) ? k : null; } catch { return null; }
}
