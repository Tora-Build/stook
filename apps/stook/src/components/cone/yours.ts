// "Your lines": every line this wallet placed from The Cone (saved at place
// time) matched to the calls it still holds, plus any other held call in the
// 15-minute rounds as a single point. Pure: no React, no fetches.
import { stook } from "@sooth/sdk-solana";
import type { HeldCall } from "../../hooks/useRush";
import { quoteSells, type Terms } from "../../lib/path";
import { binsRange, probsOf, type RushRound } from "../../lib/rushGrid";
import type { Pt } from "./engine";
import type { PlacedLine } from "./model";
import { bandMid } from "./model";

/** A sale must land before the lock: no sale is offered in its last few seconds. */
export const SELL_MARGIN_SECS = 5;

/** One round the wallet holds calls in, with what is needed to value them. */
export interface RoundHold { round: RushRound; terms: Terms | null; held: HeldCall[] }

/** A line as saved in localStorage at place time. */
export interface SavedLine {
  id: string; wallet: string; placedAt: number; start: Pt; sure: number; sigs: string[];
  legs: { key: string; roundIndex: number; bins: [number, number]; price: number; settlesAt: number }[];
}

export type PointState = "open" | "locked" | "waiting" | "hit" | "miss" | "void";

export interface YourPoint {
  /** The round's key (the ladder's address, or a mock id). */
  ladder: string;
  /** The held call's own key. */
  pos: string;
  roundIndex: number; settlesAt: number; locksAt: number;
  shape: stook.Shape; shares: bigint; paid: bigint;
  /** The price drawn there (or the band's middle), and the band's dollar edges. */
  price: number; lo: number; hi: number;
  state: PointState;
  /** Open only: what selling it alone returns now, every fee taken. */
  value: bigint | null;
  /** What a hit pays. */
  pays: bigint;
  /** Settled: what collecting gives (a hit's pay, 0 on a miss, about the cost on a void). */
  owed: bigint | null;
}

export interface YourLine {
  id: string;
  /** A held call that is not part of a saved line. */
  single: boolean;
  placedAt: number | null; start: Pt | null; sure: number | null; sigs: string[];
  points: YourPoint[];
  /** Open points sold now plus what settled points collect. */
  worth: bigint;
  /** The most it can still pay: settled pays plus every point not settled hitting. */
  best: bigint;
  open: number; settled: number;
  /** Earliest close among its points: lines sort by it. */
  first: number;
}

export function pointState(r: RushRound, shape: stook.Shape, now: number): PointState {
  if (r.status === "void") return "void";
  if (r.status === "settled" && r.settledBin !== null) return r.settledBin >= shape.lo && r.settledBin <= shape.hi ? "hit" : "miss";
  if (now < r.locksAt - SELL_MARGIN_SECS) return "open";
  if (now < r.settlesAt) return "locked";
  return "waiting";
}

const point = (h: RoundHold, c: HeldCall, price: number | null, now: number, fee?: stook.TransferFee): YourPoint => {
  const r = h.round, state = pointState(r, c.shape, now);
  const [lo, hi] = r.p0 > 0 ? binsRange(r, c.shape.lo, c.shape.hi) : [NaN, NaN];
  const pays = stook.netOf(c.shares * BigInt(c.shape.h), fee);
  const value = state === "open" && h.terms ? quoteSells([{ ladder: r.key, terms: h.terms, shape: c.shape, shares: c.shares }], now, fee).legs[0]?.get ?? null : null;
  const owed = state === "hit" ? pays : state === "miss" ? 0n : state === "void" ? c.paid : null;
  return {
    ladder: r.key, pos: c.key, roundIndex: r.index, settlesAt: r.settlesAt, locksAt: r.locksAt, shape: c.shape, shares: c.shares, paid: c.paid,
    price: price ?? (r.p0 > 0 ? bandMid(r, c.shape.lo, c.shape.hi) : 0), lo, hi, state, value, pays, owed,
  };
};

const sumLine = (id: string, single: boolean, points: YourPoint[], s: Pick<YourLine, "placedAt" | "start" | "sure" | "sigs">): YourLine => {
  const done = (p: YourPoint) => p.owed !== null;
  return {
    id, single, ...s, points,
    worth: points.reduce((a, p) => a + (p.value ?? 0n) + (p.owed ?? 0n), 0n),
    best: points.reduce((a, p) => a + (done(p) ? p.owed! : p.state === "void" ? 0n : p.pays), 0n),
    open: points.filter((p) => p.state === "open").length,
    settled: points.filter(done).length,
    first: Math.min(...points.map((p) => p.settlesAt)),
  };
};

/**
 * Saved lines first, each leg matched to a held call in its round by its
 * bins (a call can only be claimed once). Legs with no call left (sold or
 * collected) drop out, and a line with none left is gone. Every other held
 * call (h = 1 or more) shows as a single point. Newest first.
 */
export function yourLines(saved: SavedLine[], rounds: RoundHold[], now: number, fee?: stook.TransferFee): YourLine[] {
  const byKey = new Map(rounds.map((r) => [r.round.key, r]));
  const used = new Set<string>();
  const out: YourLine[] = [];
  for (const s of saved) {
    const pts = s.legs.flatMap((g) => {
      const h = byKey.get(g.key);
      const c = h?.held.find((x) => !used.has(x.key) && x.shape.h === 1 && x.shape.lo === g.bins[0] && x.shape.hi === g.bins[1] && x.shares > 0n);
      if (!h || !c) return [];
      used.add(c.key);
      return [point(h, c, g.price, now, fee)];
    });
    if (pts.length) out.push(sumLine(s.id, false, pts, { placedAt: s.placedAt, start: s.start, sure: s.sure, sigs: s.sigs }));
  }
  for (const h of rounds) for (const c of h.held) {
    if (used.has(c.key) || c.shares <= 0n) continue;
    used.add(c.key);
    out.push(sumLine(`call-${c.key}`, true, [point(h, c, null, now, fee)], { placedAt: null, start: null, sure: null, sigs: [] }));
  }
  return out.sort((a, b) => (b.placedAt ?? b.first - 3600) - (a.placedAt ?? a.first - 3600) || a.first - b.first);
}

/** A line from the panel as the plot draws it (focus, brackets, results). */
export function placedOf(l: YourLine, truthAt: (t: number) => number | null): PlacedLine {
  const first = l.points[0]!;
  const t0 = l.placedAt ?? first.settlesAt - 3600;
  const start = l.start ?? { t: t0, p: truthAt(t0) ?? first.price };
  return {
    id: l.id, placedAt: t0, start, sure: l.sure ?? 0.7, cone: null, sigs: l.sigs, collected: false, held: true,
    legs: l.points.map((p) => ({
      roundIndex: p.roundIndex, key: p.ladder, settlesAt: p.settlesAt, locksAt: p.locksAt, price: p.price, bins: [p.shape.lo, p.shape.hi] as [number, number],
      lo: Number.isFinite(p.lo) ? p.lo : -Infinity, hi: Number.isFinite(p.hi) ? p.hi : Infinity, chance: 0, included: true,
      spend: p.paid, pays: p.pays, mult: p.paid > 0n ? Number(p.pays) / Number(p.paid) : 0,
    })),
  };
}

/** A round read from the wallet's holdings, as the 15-minute rounds read their own. */
export function roundFromLadder(key: string, l: stook.LadderAccount): RushRound {
  return {
    key, index: l.index, opensAt: Number(l.opensAt), locksAt: Number(l.locksAt), settlesAt: Number(l.settlesAt), status: l.status,
    p0: l.p0 > 0n ? Number(l.p0) * 10 ** l.p0Expo : 0, stepBps: l.stepBps, probs: l.p0 > 0n ? probsOf(l.curve) : [], settledBin: l.settledBin,
  };
}
