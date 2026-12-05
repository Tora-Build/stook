// The Cone's order: one line through four rounds becomes four calls, one
// band per round, quoted together and placed in one transaction. Pure: no
// React and no fetches, so `node src/lib/path.check.ts` can run it.
//
// The band at each point is a fraction of the round's own spread ("how
// sure"), so the chance is about the same at every gate. Each leg is its own
// call in its own round and pays on its own.
import type { RushCol, RushData } from "../hooks/useRush";
import { stook } from "@sooth/sdk-solana";
import { binMid, binsRange, spreadUsd, type QuoteRound, type RushRound } from "./rushGrid";

const BINS = stook.BINS;
const LAST = BINS - 1;

/** A round counts as open for a new line only this long before its lock. */
export const OPEN_LEAD_SECS = 90;

/** "How sure". c is a multiple of the round's spreadUsd(). */
export type SureName = "sure" | "pretty" | "unsure";
export const SURE_C: Record<SureName, number> = { sure: 0.35, pretty: 0.7, unsure: 1.2 };
export const SURE_MIN = 0.2, SURE_MAX = 1.6;
/** A number means a custom c (pinch / Shift+scroll). */
export type Sure = SureName | number;
export const cOf = (s: Sure) => (typeof s === "number" ? Math.min(SURE_MAX, Math.max(SURE_MIN, s)) : SURE_C[s]);

/** One point of the player's line: the price at one round's close. */
export interface PathPoint { roundIndex: number; price: number }

export interface PathBand {
  /** Inclusive, 0..63, at least one bin. */
  bins: [number, number];
  shape: stook.Shape;
  /** Dollar edges; -Infinity / Infinity on the tails. */
  lo: number; hi: number;
  /** The round's chance that it closes inside the band. */
  chance: number;
}

const live = (r: RushRound) => r.p0 > 0 && r.stepBps > 0 && r.probs.length === BINS;

/** The bin that holds `price` (clamped to the tails). */
export function binOf(r: Pick<RushRound, "p0" | "stepBps">, price: number): number {
  if (!(r.p0 > 0) || !(r.stepBps > 0) || !(price > 0)) return BINS / 2;
  const i = Math.floor(Math.log(price / r.p0) / (r.stepBps / 10_000)) + BINS / 2;
  return Math.max(0, Math.min(LAST, i));
}

/**
 * The band for a point. h = c × spreadUsd(round); the bins whose middle is
 * in [price - h, price + h], clamped to 0..63. When none match, the bin that
 * holds the price. Cheap: called every drag frame.
 */
export function bandFor(round: RushRound, price: number, sure: Sure): PathBand {
  const at = binOf(round, price);
  let a = at, b = at;
  if (live(round)) {
    const h = cOf(sure) * spreadUsd(round);
    // The middles rise with the bin, so walk out from the price's own bin.
    const inside = (i: number) => { const m = binMid(round, i); return m >= price - h && m <= price + h; };
    if (inside(at)) {
      while (a > 0 && inside(a - 1)) a--;
      while (b < LAST && inside(b + 1)) b++;
    } else {
      // The price's own bin middle is outside ±h (a narrow c on a wide bin): look for any that fit.
      let lo = -1, hi = -1;
      for (let i = 0; i < BINS; i++) if (inside(i)) { if (lo < 0) lo = i; hi = i; }
      if (lo >= 0) { a = lo; b = hi; }
    }
  }
  let chance = 0;
  for (let i = a; i <= b; i++) chance += round.probs[i] ?? 0;
  const [lo, hi] = live(round) ? binsRange(round, a, b) : [NaN, NaN];
  return { bins: [a, b], shape: stook.band(a, b), lo, hi, chance };
}

/** Snap a price to the middle of its bin (the node's position). */
export function snapPrice(round: RushRound, price: number): number {
  return live(round) ? binMid(round, binOf(round, price)) : price;
}

export type LegState = "open" | "locking" | "locked" | "closing" | "seeding" | "settled" | "void";

/** Where a round is at `now`. "locking": open, but under 90 s to its lock. "closing": past the close, price not posted. */
export function legState(r: RushRound, now: number): LegState {
  if (r.status === "void") return "void";
  if (r.status === "settled") return "settled";
  if (r.status === "seeding" || !live(r) || now < r.opensAt) return "seeding";
  if (now >= r.settlesAt) return "closing";
  if (now >= r.locksAt) return "locked";
  return r.locksAt - now < OPEN_LEAD_SECS ? "locking" : "open";
}

export type LegWhy = null | "locked" | "soon" | "seeding" | "too-small" | "dropped";

export interface LegQuote {
  roundIndex: number; key: string; locksAt: number; settlesAt: number;
  state: LegState;
  /** False: not placed (locked, under 90 s to lock, seeding, too small, or dropped). */
  included: boolean;
  why: LegWhy;
  bins: [number, number]; shape: stook.Shape; lo: number; hi: number; chance: number;
  /** stook.feeBpsAt at quote time (200 rising to 500). */
  feeBps: number;
  /** Base units given to this leg. */
  spend: bigint;
  shares: bigint;
  /** What leaves the wallet at the quote, the coin's transfer fee included. */
  cost: bigint;
  /** The most the transaction may take for this leg (useCallOrder's rule). */
  limit: bigint;
  /** What a hit lands as: shares × h, net of the coin's transfer fee (the same with none). */
  pays: bigint;
  /** pays / cost; 0 when not quoted. */
  mult: number;
  /** True when the round is too small to take this leg's whole spend: cost is the most it takes now. */
  capped?: boolean;
}

export interface PathQuote {
  /** Unix seconds. */
  at: number;
  /** One per round in view, in round order; excluded legs are kept for display. */
  legs: LegQuote[];
  /** Count of included legs. */
  open: number;
  /** Sums over included legs. */
  spend: bigint; cost: bigint; maxPays: bigint;
  /** The roundIndex the free first call covers (the first included leg), or null. */
  sponsoredLeg: number | null;
  /** Stable over equal shapes and spends: for "odds moved". */
  key: string;
}

/** The round's quoting terms: the live ladder, or the mock round's. */
export type Terms = QuoteRound & { thins?: boolean };
const termsOf = (c: RushCol): Terms | null => c.ladder ?? c.mock ?? null;

/**
 * The most shares `budget` base units buy on `shape` at `now`, the coin's
 * transfer fee included, as useCallOrder buys them. The search starts at
 * budget / chance and stops within 10 ppm of the exact count: quick enough
 * to run on every tick.
 */
export function buyFor(l: Terms, shape: stook.Shape, budget: bigint, now: number, fee?: stook.TransferFee): { shares: bigint; total: bigint; cost: bigint; capped: boolean } | null {
  if (budget <= 0n || l.b <= 0n) return null;
  const t = BigInt(now);
  const m = { curve: l.curve, b: stook.depthAt(l, t), feeBps: stook.feeBpsAt(l, t), decimals: l.decimals };
  // The program refuses one trade bigger than 20 × depth / h. Depth shrinks toward
  // the lock, so size against the depth a minute from now, with a 10% margin:
  // a buy that just fits at the quote would fail by the time the wallet signs.
  const maxShares = maxSharesAt(l, shape, now);
  const quote = (n: bigint) => { try { const q = stook.quoteTrade(m, shape, n); return { total: q.total, cost: stook.grossFor(q.total, fee) }; } catch { return null; } };
  const fits = (n: bigint) => { if (n > maxShares) return false; const q = quote(n); return !!q && q.cost <= budget; };
  // A share pays one unit, so a share costs about the band's chance.
  let p = 0;
  for (let i = Math.max(0, shape.lo); i <= Math.min(LAST, shape.hi); i++) p += Number(l.curve.w[i]!) / Number(l.curve.sum);
  let lo = 0n, hi = BigInt(Math.max(1, Math.floor(Number(budget) / Math.max(p, 1e-6))));
  if (fits(hi)) { for (let k = 0; k < 64 && fits(hi); k++) { lo = hi; hi *= 2n; } }
  else { for (let k = 0; k < 64 && hi > 1n; k++) { const h = hi / 2n; if (fits(h)) { lo = h; break; } hi = h; } }
  for (let k = 0; k < 80 && hi - lo > 1n && (hi - lo) * 100_000n > lo; k++) { const mid = (lo + hi) / 2n; if (fits(mid)) lo = mid; else hi = mid; }
  if (lo <= 0n) return null;
  const q = quote(lo)!;
  // Capped: the round could not take the whole budget (under 97% of it spent).
  return { shares: lo, total: q.total, cost: q.cost, capped: q.cost * 100n < budget * 97n };
}

/** How far ahead buyFor sizes a trade: the time from quote to the signed send. */
export const SEND_MARGIN_SECS = 60n;

/** The most shares one trade on `shape` may buy at `now`: buyFor's limit, 18 × depth a minute ahead / h. */
export function maxSharesAt(l: Terms, shape: stook.Shape, now: number): bigint {
  return (stook.depthAt(l, BigInt(now) + SEND_MARGIN_SECS) * 18n) / (stook.scalarFor(l.decimals) * BigInt(Math.max(1, shape.h)));
}

/** The biggest single call on `shape` the round takes at `now`: buyFor's share limit and what it costs, transfer fee included. Null when it takes none. */
export function biggestBet(l: Terms, shape: stook.Shape, now: number, fee?: stook.TransferFee): { shares: bigint; cost: bigint } | null {
  if (l.b <= 0n) return null;
  const t = BigInt(now);
  const m = { curve: l.curve, b: stook.depthAt(l, t), feeBps: stook.feeBpsAt(l, t), decimals: l.decimals };
  // A quote the math refuses at the limit is tried at half, a few times.
  for (let shares = maxSharesAt(l, shape, now), k = 0; shares > 0n && k < 20; shares /= 2n, k++) {
    try { return { shares, cost: stook.grossFor(stook.quoteTrade(m, shape, shares).total, fee) }; } catch { /* try less */ }
  }
  return null;
}

/** Dollars to base units, using RushData.usd and decimals. Null when usd is unknown. */
export function usdToBase(usd: number, d: Pick<RushData, "usd" | "decimals">): bigint | null {
  if (!d.usd || !(d.usd > 0) || !Number.isFinite(usd)) return null;
  return usd > 0 ? BigInt(Math.floor((usd / d.usd) * 10 ** d.decimals)) : 0n;
}

/** Base units as people read them: dollars when the coin's price is known, else coins ("1.25 ZCAT"). Never raw base units. */
export function coinText(u: bigint, d: Pick<RushData, "usd" | "decimals">, coin?: string): string {
  const coins = Number(u) / 10 ** d.decimals;
  if (d.usd !== null && d.usd > 0) return `$${(coins * d.usd).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `${coins.toFixed(2)}${coin ? ` ${coin}` : ""}`;
}

/** "total" mode: split evenly over the open legs. The remainder goes to the last open leg. */
export function splitTotal(total: bigint, open: number): bigint[] {
  if (open <= 0) return [];
  const each = total / BigInt(open), out = Array.from({ length: open }, () => each);
  out[open - 1] = each + (total - each * BigInt(open));
  return out;
}

export type { RushRound };

export interface QuotePathOpts {
  now: number;
  transferFee?: stook.TransferFee;
  /** roundIndex the player turned off. */
  dropped?: number[];
  /** "total" mode: this many base units split over the open legs; spendPerPoint is then ignored. */
  total?: bigint | null;
  /** The free first call is on offer: mark the first included leg. */
  sponsorFirst?: boolean;
}

/** Pure and sync. Live rounds quote from their ladder; mock rounds from col.mock. */
export function quotePath(cols: RushCol[], points: PathPoint[], spendPerPoint: bigint, sure: Sure, o: QuotePathOpts): PathQuote {
  const at = o.now, dropped = new Set(o.dropped ?? []);
  const byRound = new Map(points.map((p) => [p.roundIndex, p.price]));
  const view = cols.filter((c) => !c.past);
  // Which legs may take a call, before the quote: the total is split over these.
  const pre = view.map((c) => {
    const r = c.round, state = legState(r, at), price = byRound.get(r.index);
    const why: LegWhy = price === undefined || dropped.has(r.index) ? "dropped"
      : state === "seeding" ? "seeding"
      : state === "open" ? (termsOf(c) ? null : "seeding")
      : state === "locking" ? "soon" : "locked";
    return { c, r, state, price, why };
  });
  const able = pre.filter((x) => x.why === null).length;
  const split = o.total != null ? splitTotal(o.total, able) : [];
  let n = 0;
  const legs: LegQuote[] = pre.map(({ c, r, state, price, why }) => {
    const band = price !== undefined ? bandFor(r, price, sure) : bandFor(r, r.p0, sure);
    const t = termsOf(c);
    const feeBps = t ? stook.feeBpsAt(t, BigInt(at)) : stook.LADDER_FEE_BPS;
    const base: LegQuote = {
      roundIndex: r.index, key: r.key, locksAt: r.locksAt, settlesAt: r.settlesAt, state, included: false, why,
      ...band, feeBps, spend: 0n, shares: 0n, cost: 0n, limit: 0n, pays: 0n, mult: 0,
    };
    if (why !== null || !t) return base;
    const spend = o.total != null ? split[n++] ?? 0n : spendPerPoint;
    base.spend = spend;
    // A mock round's coin has no transfer fee.
    const q = buyFor(t, band.shape, spend, at, c.ladder ? o.transferFee : undefined);
    if (!q) return { ...base, why: "too-small" };
    const pays = stook.netOf(q.shares * BigInt(band.shape.h), o.transferFee);
    return {
      ...base, included: true, shares: q.shares, cost: q.cost,
      limit: stook.maxGrossFor(q.total, [o.transferFee]), pays, mult: q.cost > 0n ? Number(pays) / Number(q.cost) : 0, capped: q.capped,
    };
  });
  const inc = legs.filter((l) => l.included);
  const sum = (f: (l: LegQuote) => bigint) => inc.reduce((s, l) => s + f(l), 0n);
  return {
    at, legs, open: inc.length,
    spend: sum((l) => l.spend), cost: sum((l) => l.cost), maxPays: sum((l) => l.pays),
    sponsoredLeg: o.sponsorFirst && inc[0] ? inc[0].roundIndex : null,
    key: inc.map((l) => `${l.key}:${l.shape.lo}-${l.shape.hi}-${l.shape.h}:${l.spend}`).join("|"),
  };
}

/**
 * Why a line under 2 placeable points cannot go, in one plain sentence. A
 * point left out as too small asks for more money, not for a wait.
 */
export function fewText(q: Pick<PathQuote, "open" | "legs">): string {
  const small = q.legs.some((l) => l.why === "too-small");
  if (small) return q.open === 0 ? "Too small to place. Spend more per point." : "Only 1 point can be placed. Spend more per point.";
  return q.open === 0 ? "No point is open now. Wait for the next round to open." : "Only 1 point is still open. Wait for the next round to open.";
}

/** roundIndex where the multiple fell more than 3% from `a` to `b`, among legs included in both. */
export function moved(a: PathQuote, b: PathQuote): number[] {
  const before = new Map(a.legs.filter((l) => l.included).map((l) => [l.roundIndex, l]));
  const out: number[] = [];
  for (const l of b.legs) {
    const was = before.get(l.roundIndex);
    if (!was || !l.included) continue;
    if (l.mult < was.mult * 0.97) out.push(l.roundIndex);
  }
  return out;
}

/**
 * Rebuild the player's lines from the calls held in the rounds in view. The
 * chain keeps no link between the calls of one line, so this pairs them up:
 * line k takes the k-th band call of each round, calls ordered by what was
 * paid (one line spends about the same per point), then by bin. A line needs
 * at least 2 rounds. Calls with h > 1 (tower calls) are left out.
 */
export interface HeldLine { id: string; legs: { roundIndex: number; shape: stook.Shape; shares: bigint; paid: bigint }[] }
export function linesFromHeld(cols: RushCol[]): HeldLine[] {
  const per = cols.map((c) => ({
    roundIndex: c.round.index,
    calls: c.held.filter((h) => h.shape.h === 1 && h.shares > 0n)
      .slice().sort((x, y) => (x.paid === y.paid ? x.shape.lo - y.shape.lo : x.paid > y.paid ? -1 : 1)),
  }));
  const most = Math.max(0, ...per.map((p) => p.calls.length));
  const out: HeldLine[] = [];
  for (let k = 0; k < most; k++) {
    const got = per.flatMap((p) => { const h = p.calls[k]; return h ? [{ roundIndex: p.roundIndex, h }] : []; });
    if (got.length < 2) continue;
    out.push({ id: got.map((g) => g.h.key).join("+"), legs: got.map((g) => ({ roundIndex: g.roundIndex, shape: g.h.shape, shares: g.h.shares, paid: g.h.paid })) });
  }
  return out;
}

/** One held call to sell: its round's quoting terms and the shares held (positive). */
export interface SellLeg { ladder: string; terms: Terms; shape: stook.Shape; shares: bigint }
export interface SellQuote {
  ladder: string; shape: stook.Shape;
  /** Negative: a sale, as tradeLadderIx takes it. */
  shares: bigint;
  /** What lands in the wallet at the quote, the trade fee and the coin's transfer fee taken. */
  get: bigint;
  /** The least the sale may land (Ticket's sell rule): minNetOf(total, [fee in force]), 0.5% under. */
  limit: bigint;
}
export interface SellPlan { legs: SellQuote[]; get: bigint; limit: bigint; computeUnits: number }

/**
 * Quote selling every leg at `now`, in order, as one transaction runs them:
 * two sales in the same round see the curve the first one left. A leg that
 * cannot be quoted (nothing held, a closed curve) is left out. Pure.
 */
export function quoteSells(legs: SellLeg[], now: number, fee?: stook.TransferFee): SellPlan {
  const t = BigInt(now), curves = new Map<string, stook.Curve>(), out: SellQuote[] = [];
  for (const l of legs) {
    if (l.shares <= 0n || l.terms.b <= 0n) continue;
    const m = { curve: curves.get(l.ladder) ?? l.terms.curve, b: stook.depthAt(l.terms, t), feeBps: stook.feeBpsAt(l.terms, t), decimals: l.terms.decimals };
    let q: stook.TradeQuote;
    try { q = stook.quoteTrade(m, l.shape, -l.shares); } catch { continue; }
    curves.set(l.ladder, q.curve);
    out.push({ ladder: l.ladder, shape: l.shape, shares: -l.shares, get: stook.netOf(q.total, fee), limit: stook.minNetOf(q.total, [fee]) });
  }
  return {
    legs: out, get: out.reduce((s, l) => s + l.get, 0n), limit: out.reduce((s, l) => s + l.limit, 0n),
    computeUnits: pathComputeUnits(out.map((l) => l.shape)),
  };
}

/** The compute to request for the path: each trade's estimate plus room for the account create, capped. */
export const pathComputeUnits = (shapes: stook.Shape[]): number =>
  Math.min(1_400_000, shapes.reduce((s, x) => s + stook.tradeComputeUnits(x), 0) + 20_000);

/**
 * Follow sent bytes to their end. `follow()` gives the sig once they land,
 * null once their blockhash is dead and they are not there, or it throws.
 * An error that `unsure(e)` accepts means they may still land: `onUnsure()`
 * runs once, and the same bytes are followed again after `wait()`. So this
 * never gives null while the bytes might still land, and nothing new may be
 * sent before it ends. `doubt`: an unsure error came on the way.
 */
export async function followToEnd(o: { follow: () => Promise<string | null>; unsure: (e: unknown) => boolean; onUnsure: () => void; wait: () => Promise<void> }): Promise<{ sig: string | null; doubt: boolean }> {
  let doubt = false;
  for (;;) {
    try { return { sig: await o.follow(), doubt }; }
    catch (e) {
      if (!o.unsure(e)) throw e;
      if (!doubt) o.onUnsure();
      doubt = true;
      await o.wait();
    }
  }
}
