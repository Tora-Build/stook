// The Cone's combo: the same drawn line, but one stake on all its points.
// It pays only if every point hits. The pot pays it, at the price the program
// sets (stook.comboQuote, exact to the base unit). Pure: no React and no
// fetches, so `node src/lib/comboPath.check.ts` can run it.
import type { RushCol } from "../hooks/useRush";
import { PublicKey } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import { bandFor, legState, type LegState, type PathPoint, type Sure } from "./path";

/** A point counts for a combo only this long before its lock: the program's 180 s, plus 30 s to sign. */
export const COMBO_PICK_SECS = stook.COMBO_LEAD_SECS + 30;

/** Why the app will not send a combo now. "few": under 2 open points. The rest are the program's. */
export type ComboWhy = stook.ComboRefusal | "few" | "small";

export interface ComboLegView {
  roundIndex: number; key: string; settlesAt: number; locksAt: number; state: LegState;
  bins: [number, number]; lo: number; hi: number; chance: number;
  included: boolean;
  /** Why a point is left out: "late" (too close to its lock), "dropped", or "seeding". */
  why: null | "late" | "dropped" | "seeding";
}

export interface ComboPathQuote {
  at: number;
  legs: ComboLegView[];
  /** How many points are in the combo. */
  n: number;
  /** The stake: what must arrive in the pot (net). */
  stake: bigint;
  /** What leaves the wallet: the stake plus the coin's transfer fee. */
  pays: bigint;
  multWad: bigint;
  /** The multiplier, for display: payout / stake. */
  mult: number;
  /** What a win sends, before the coin's fee. */
  payout: bigint;
  /** What a win lands as in the wallet, after the coin's fee. */
  receives: bigint;
  /** The largest stake the pot takes at this price; null when unknown (practice). */
  maxStake: bigint | null;
  /** How much more the pot can put at risk for combos now; null when unknown. */
  room: bigint | null;
  refusal: ComboWhy | null;
  cappedBy: stook.ComboQuote["cappedBy"] | null;
  /** The program's view of each included leg, for the instruction. */
  open: { ladder: string; lo: number; hi: number }[];
  /** Stable over equal legs and stake: for "the price moved". */
  key: string;
}

/** What the program needs to price a combo: the pot's series, the pot and its combo book. */
export interface ComboCtx { series: stook.SeriesAccount; house: stook.HouseAccount; book: stook.ComboBookAccount | null }

export interface QuoteComboOpts {
  now: number;
  transferFee?: stook.TransferFee;
  dropped?: number[];
  /** Null in practice: priced on the simple safe bound (the smallest chance), with no caps. */
  ctx: ComboCtx | null;
}

/**
 * Quote a combo over the drawn points. Each point keeps its band from
 * "how sure". Points within COMBO_PICK_SECS of their lock drop out. Needs 2
 * or more points.
 */
export function quoteCombo(cols: RushCol[], points: PathPoint[], stake: bigint, sure: Sure, o: QuoteComboOpts): ComboPathQuote {
  const at = o.now, dropped = new Set(o.dropped ?? []);
  const byRound = new Map(points.map((p) => [p.roundIndex, p.price]));
  const view = cols.filter((c) => !c.past);
  const legs: ComboLegView[] = [];
  const used: RushCol[] = [];
  for (const c of view) {
    const r = c.round, price = byRound.get(r.index);
    if (price === undefined) continue;
    const state = legState(r, at), b = bandFor(r, price, sure);
    const terms = c.ladder ?? c.mock ?? null;
    const why: ComboLegView["why"] = dropped.has(r.index) ? "dropped"
      : state === "seeding" || !terms ? "seeding"
      : state !== "open" || r.locksAt - at < COMBO_PICK_SECS ? "late" : null;
    legs.push({ roundIndex: r.index, key: r.key, settlesAt: r.settlesAt, locksAt: r.locksAt, state, bins: b.bins, lo: b.lo, hi: b.hi, chance: b.chance, included: why === null, why });
    if (why === null) used.push(c);
  }
  const inc = legs.filter((l) => l.included).slice(0, stook.COMBO_MAX_LEGS);
  const key = `${inc.map((l) => `${l.key}:${l.bins[0]}-${l.bins[1]}`).join("|")}:${stake}`;
  const pays = stook.grossFor(stake, o.transferFee);
  const base: ComboPathQuote = {
    at, legs, n: inc.length, stake, pays, multWad: 0n, mult: 0, payout: 0n, receives: 0n, maxStake: null, room: null,
    refusal: null, cappedBy: null, open: inc.map((l) => ({ ladder: l.key, lo: l.bins[0], hi: l.bins[1] })), key,
  };
  if (inc.length < stook.COMBO_MIN_LEGS) return { ...base, refusal: "few" };
  const dec = (used[0]?.ladder ?? used[0]?.mock)?.decimals ?? 9;
  if (stake < 1n || stake < 10n ** BigInt(dec) / 100n) return { ...base, refusal: "small" };

  if (!o.ctx) {
    // Practice: the safe fallback bound, the smallest leg chance, as the program would price it with every c' = 1.
    const p = inc.map((l) => stook.legChance(BigInt(Math.floor(l.chance * 1e18)), 0n));
    const pUp = p.reduce((a, b) => (a < b ? a : b));
    const { multWad, payout } = stook.comboPayout(stake, pUp > stook.P_FLOOR ? pUp : stook.P_FLOOR);
    const worth = payout * 10_000n >= stake * stook.COMBO_MIN_MULT_BPS;
    return { ...base, multWad, mult: Number(multWad) / 1e18, payout, receives: payout, refusal: worth ? null : "ComboNotWorth", cappedBy: worth ? null : "worth" };
  }

  const ladders = inc.map((l) => view.find((c) => c.round.key === l.key)?.ladder ?? null);
  if (ladders.some((l) => !l)) return { ...base, refusal: "few" };
  const q = stook.comboQuote({
    ladders: ladders as stook.LadderAccount[],
    legs: inc.map((l) => ({ ladder: new PublicKey(l.key), lo: l.bins[0], hi: l.bins[1] })),
    series: o.ctx.series, house: o.ctx.house, book: o.ctx.book, now: BigInt(at), stake,
  });
  return {
    ...base, multWad: q.multWad, mult: q.mult, payout: q.payout, receives: stook.netOf(q.payout, o.transferFee),
    maxStake: q.pUp > 0n ? q.maxStake : null, room: q.pUp > 0n ? q.room : null, refusal: q.refusal ?? null, cappedBy: q.cappedBy ?? null,
  };
}

/** Did the multiplier fall more than 3% between two quotes of the same combo? */
export const comboMoved = (a: ComboPathQuote, b: ComboPathQuote) => b.multWad * 100n < a.multWad * 97n;

/** The least payout to sign for: 3% under the quote, so a small move still goes through. */
export const comboMinPayout = (q: Pick<ComboPathQuote, "payout">) => (q.payout * 97n) / 100n;

/** One short sentence for why a combo will not go, or null. `money` formats base units. */
export function comboWhyText(q: Pick<ComboPathQuote, "refusal" | "cappedBy" | "maxStake"> & { room?: bigint | null }, money: (u: bigint) => string): string | null {
  switch (q.refusal) {
    case null: return null;
    case "few": return "A combo needs at least 2 open points.";
    case "small": return "A combo needs at least 0.01 coin.";
    case "ComboNotPot": return "Combos open when the pot has live rounds.";
    case "HousePaused": return "The pot is paused. No new combos for now.";
    case "ComboLegLate": return "A point is too close to its lock.";
    case "ComboNotWorth": return "This line pays too little as a combo.";
    case "ComboTooBig":
      if (q.cappedBy === "one" && q.maxStake && q.maxStake > 0n) return `That stake is too big for one combo. Try up to ${money(q.maxStake)}.`;
      // A pot with no room left names no amount: "Try up to 0.00" helps no one.
      if (q.room != null && q.room <= 0n) return "The pot is full for combos right now.";
      return q.maxStake && q.maxStake > 0n ? `The pot is full for combos right now. Try up to ${money(q.maxStake)}.` : "The pot is full for combos right now.";
    case "MathOverflow": return "That amount is too big. Try less.";
    case "ComboBadLegs": return "These points cannot make a combo.";
    default: return "Refresh and try again.";
  }
}
