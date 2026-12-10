// The Cone's own records: a line you placed, what each of its points did,
// and the ghosts it races. Pure functions only.
import type { Cone } from "../../lib/cone";
import { binMid, binsRange, type RushRound } from "../../lib/rushGrid";
import { nyWhen } from "../../lib/time";
import type { FocusLeg, FocusLine, LegVis, Pt } from "./engine";

export interface PlacedLeg {
  roundIndex: number; key: string; settlesAt: number; locksAt: number;
  /** The node: the price you drew at this close. */
  price: number;
  bins: [number, number]; lo: number; hi: number; chance: number;
  included: boolean;
  /** Base units. */
  spend: bigint; pays: bigint; mult: number;
}

export interface PlacedLine {
  id: string;
  placedAt: number;
  start: Pt;
  sure: number;
  legs: PlacedLeg[];
  /** The cone when you placed, for Watch it back. */
  cone: Cone | null;
  sigs: string[];
  collected: boolean;
  /** Rebuilt from calls held on chain (no entry animation, no exact start). */
  held?: boolean;
  /** The start is a stand-in, not a price seen then. */
  guess?: boolean;
}

export interface LegResult { state: LegVis; closed: number | null; gainUsd: number | null; offUsd: number | null }

/** Seconds a close may wait for its price before it reads as late. */
export const LATE_SECS = 180;

/** What one point of a line is doing now. `closed` is the price posted, when known. */
export function legResult(leg: PlacedLeg, round: RushRound | null, now: number, closed: number | null, usdOf: (units: bigint) => number | null): LegResult {
  if (!leg.included) return { state: "out", closed: null, gainUsd: null, offUsd: null };
  if (round && round.status === "void") return { state: "void", closed: null, gainUsd: null, offUsd: null };
  if (round && round.status === "settled" && round.settledBin !== null) {
    const hit = round.settledBin >= leg.bins[0] && round.settledBin <= leg.bins[1];
    const c = closed ?? binMid(round, round.settledBin);
    const off = hit ? null : c > leg.hi ? c - leg.hi : leg.lo - c;
    return { state: hit ? "hit" : "miss", closed: c, gainUsd: hit ? usdOf(leg.pays) : null, offUsd: off !== null && Number.isFinite(off) ? Math.max(0.01, off) : null };
  }
  const state: LegVis = now < leg.locksAt ? "open" : now < leg.settlesAt ? "locked" : now - leg.settlesAt > LATE_SECS ? "late" : "settling";
  return { state, closed: null, gainUsd: null, offUsd: null };
}

export interface LineScore { hits: number; of: number; done: boolean; payUsd: number; results: LegResult[]; perfect: boolean }

export function scoreLine(line: PlacedLine, results: LegResult[]): LineScore {
  const counted = results.filter((r) => r.state !== "out" && r.state !== "void");
  const hits = counted.filter((r) => r.state === "hit").length;
  const done = results.every((r) => r.state === "out" || r.state === "void" || r.state === "hit" || r.state === "miss");
  const payUsd = results.reduce((a, r) => a + (r.gainUsd ?? 0), 0);
  return { hits, of: counted.length, done, payUsd, results, perfect: done && counted.length >= 2 && hits === counted.length && line.legs.length === 4 && counted.length === 4 };
}

/** A price: 2 decimals, or 4 under $1 (WIF trades near $0.12). */
export const priceDp = (v: number) => (Math.abs(v) < 1 ? 4 : 2);
export const priceText = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: priceDp(v), maximumFractionDigits: priceDp(v) })}`;
export const money = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const hm = (t: number) => nyWhen(t, { hour: "numeric", minute: "2-digit" }).replace(/\s?[AP]M$/, "");
export const mmss = (s: number) => { const v = Math.max(0, Math.floor(s)); return `${Math.floor(v / 60)}:${String(v % 60).padStart(2, "0")}`; };
export const multText = (v: number) => `${v >= 10 ? Math.round(v) : v.toFixed(1)}×`;

/** "$421.20 to 422.40", "above $425.10". */
export function rangeText(lo: number, hi: number): string {
  const dp = priceDp(Number.isFinite(lo) ? lo : hi);
  const f = (v: number) => v.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
  if (!Number.isFinite(lo) && !Number.isFinite(hi)) return "any price";
  if (!Number.isFinite(lo)) return `below $${f(hi)}`;
  if (!Number.isFinite(hi)) return `above $${f(lo)}`;
  return `$${f(lo)} to ${f(hi)}`;
}

/** The same range for a narrow cell: no "$", one decimal ("421.2-422.4", "above 425.1"). */
export function rangeShort(lo: number, hi: number): string {
  const f = (v: number) => (v >= 10_000 ? Math.round(v).toLocaleString("en-US") : v.toFixed(v >= 1000 ? 0 : v < 1 ? 4 : 1));
  if (!Number.isFinite(lo) && !Number.isFinite(hi)) return "any price";
  if (!Number.isFinite(lo)) return `below ${f(hi)}`;
  if (!Number.isFinite(hi)) return `above ${f(lo)}`;
  return `${f(lo)}-${f(hi)}`;
}

/** The line as the plot draws it. */
export function focusOf(line: PlacedLine, results: LegResult[], perfect: boolean): FocusLine {
  return {
    id: line.id, start: line.start, placedAt: line.placedAt, perfect, guess: line.guess,
    legs: line.legs.map((l, i): FocusLeg => {
      const r = results[i]!;
      return {
        roundIndex: l.roundIndex, t: l.settlesAt, locksAt: l.locksAt, price: l.price, lo: l.lo, hi: l.hi, state: r.state, closed: r.closed,
        gain: r.gainUsd !== null ? `+${money(r.gainUsd)}` : null, off: r.offUsd !== null ? `${money(r.offUsd)} off` : null, hollow: false, dropped: !l.included,
      };
    }),
  };
}

/** A held band's dollar middle, for a line rebuilt from the chain. */
export function bandMid(r: RushRound, a: number, b: number): number {
  const [lo, hi] = binsRange(r, a, b);
  if (Number.isFinite(lo) && Number.isFinite(hi)) return (lo + hi) / 2;
  return binMid(r, Number.isFinite(lo) ? a : b);
}

// ── ghosts ───────────────────────────────────────────────────────────────────

export interface GhostLeg {
  ladder: string; settlesAt: number;
  bins: [number, number]; lo: number | null; hi: number | null;
  closed: number | null;
  hit: boolean | null;
  void: boolean;
}
export interface GhostLine {
  id: string; tag: string; placedAt: number; series: string;
  legs: GhostLeg[];
  score: number; of: number;
  widthBins: number;
  size: "small" | "mid" | "big";
}

/** Where a ghost's leg sat against its own close, in dollars (its signed miss, or its offset inside the band). */
const ghostOffset = (l: GhostLeg): number => {
  const c = l.closed ?? 0;
  const lo = l.lo ?? (l.hi !== null ? l.hi - 1 : c), hi = l.hi ?? (l.lo !== null ? l.lo + 1 : c);
  return (lo + hi) / 2 - c;
};

/**
 * A ghost's line laid beside yours: at each of your closes, the real price
 * there plus how far the ghost's own point sat from its own close. A ghost
 * that hit lands near the real price; a miss lands as far off as it really was.
 */
export function ghostPath(g: GhostLine, start: Pt, closes: { t: number; truth: number | null }[]): Pt[] {
  const pts: Pt[] = [start];
  closes.forEach((c, k) => { const l = g.legs[k]; if (l && c.truth !== null && l.closed !== null) pts.push({ t: c.t, p: c.truth + ghostOffset(l) }); });
  return pts;
}

/** "Race them": a ghost's shape on today's cone, moved to the live price. */
export function raceShape(g: GhostLine, live: number): number[] {
  const base = g.legs[0]?.closed ?? 0;
  return g.legs.map((l) => live + ((l.lo ?? l.closed ?? base) + (l.hi ?? l.closed ?? base)) / 2 - base);
}

/** Hits in the first `step` legs. */
export const ghostSoFar = (g: GhostLine, step: number) => g.legs.slice(0, step).filter((l) => l.hit).length;
