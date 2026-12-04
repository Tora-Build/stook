// Box Rush, the pure part: rounds in, a grid of boxes out. No React, no
// fetches, no relative imports, so `node src/lib/rushGrid.check.ts` can run it.
//
// Columns are rounds (soonest close on the left). Rows are absolute price
// bands around the live price, the same for every column. Each round has its
// own p0 and band width, so a box takes the round's bins whose middle price
// falls inside the box's price range. The two outer rows are open ended
// (above / below), so every bin of a round lands in exactly one box and a
// column's chances add up to 1.
import { stook } from "@sooth/sdk-solana";

const BINS = stook.BINS;
const LAST = BINS - 1;

export type RushStatus = "seeding" | "open" | "settled" | "void";

/** One round as the grid reads it. Prices in dollars. */
export interface RushRound {
  /** The ladder's address (or a mock id). */
  key: string;
  index: number;
  opensAt: number;
  locksAt: number;
  settlesAt: number;
  status: RushStatus;
  /** The price the round's bins are centred on, in dollars. 0 before open. */
  p0: number;
  stepBps: number;
  /** The round's chance per bin, 64 numbers that add up to 1. */
  probs: number[];
  settledBin: number | null;
}

export interface RowBand {
  /** Bottom edge in dollars; -Infinity on the bottom row. */
  lo: number;
  /** Top edge in dollars; Infinity on the top row. */
  hi: number;
}

export interface Box {
  /** The round's bins inside the box, or null when no bin falls in it. */
  bins: [number, number] | null;
  /** The call that pays one share on each of those bins. */
  shape: stook.Shape | null;
  /** The round's chance that it closes in this box. */
  chance: number;
  /** 0..1: this box's chance against the column's most likely box. */
  heat: number;
}

export interface RushGrid {
  /** Top row first. */
  rows: RowBand[];
  /** Dollar height of an inner row. */
  width: number;
  /** cells[row][col], top row first, columns as given. */
  cells: Box[][];
  /** Where the live price sits, 0 at the top of the grid and 1 at the bottom; null off the inner rows. */
  liveAt: number | null;
}

/** The round's middle price of bin `i` in dollars. Tails sit just past the edges. */
export function binMid(r: Pick<RushRound, "p0" | "stepBps">, i: number): number {
  const s = r.stepBps / 10_000, k = i - BINS / 2;
  if (i <= 0) return r.p0 * Math.exp(-(BINS / 2) * s) * (1 - s);
  if (i >= LAST) return r.p0 * Math.exp((BINS / 2) * s) * (1 + s);
  return r.p0 * Math.exp((k + 0.5) * s);
}

/** The dollar range bins a..b pay on, [lo, hi); tails open ended. */
export function binsRange(r: Pick<RushRound, "p0" | "stepBps">, a: number, b: number): [number, number] {
  const s = r.stepBps / 10_000;
  const lo = a <= 0 ? -Infinity : r.p0 * Math.exp((a - BINS / 2) * s);
  const hi = b >= LAST ? Infinity : r.p0 * Math.exp((b + 1 - BINS / 2) * s);
  return [lo, hi];
}

/** The smallest 1, 2, 2.5 or 5 × 10ⁿ at or above v. */
export function niceCeil(v: number): number {
  if (!(v > 0) || !Number.isFinite(v)) return 1;
  const e = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * e >= v * (1 - 1e-9)) return m * e;
  return 10 * e;
}

/** A round's spread in dollars: the standard deviation of its curve. */
export function spreadUsd(r: RushRound): number {
  let m = 0, v = 0;
  for (let i = 0; i < BINS; i++) m += i * (r.probs[i] ?? 0);
  for (let i = 0; i < BINS; i++) v += (i - m) ** 2 * (r.probs[i] ?? 0);
  return Math.sqrt(v) * (r.stepBps / 10_000) * r.p0;
}

const live = (r: RushRound) => r.p0 > 0 && r.stepBps > 0 && r.probs.length === BINS;

/**
 * The grid. `rows` counts every row, the two open-ended ones included (at
 * least 3). The inner rows cover about ±2 spreads of the widest round, in a
 * round dollar step no narrower than any round's band, so every inner box
 * holds at least one bin. Row edges sit on multiples of the step, so the
 * boxes stay put while the price moves inside a row.
 */
export function buildRushGrid(o: { rounds: RushRound[]; price: number; rows?: number; width?: number }): RushGrid {
  const N = Math.max(3, o.rows ?? 9), inner = N - 2;
  const ready = o.rounds.filter(live);
  let width = o.width ?? 0;
  if (!(width > 0)) {
    const spread = Math.max(0, ...ready.map(spreadUsd));
    // The widest band in view, measured where the grid ends: bands grow with price.
    const band = Math.max(0, ...ready.map((r) => r.p0 * (Math.exp(r.stepBps / 10_000) - 1) * Math.exp((r.stepBps / 10_000) * inner)));
    width = niceCeil(Math.max((4 * spread) / inner, band * 1.02, o.price * 1e-4));
  }
  const base = Math.floor(o.price / width) * width - Math.floor(inner / 2) * width;
  // Bottom to top first, then flipped so the top row comes first.
  const up: RowBand[] = [{ lo: -Infinity, hi: base }];
  for (let k = 0; k < inner; k++) up.push({ lo: base + k * width, hi: base + (k + 1) * width });
  up.push({ lo: base + inner * width, hi: Infinity });
  const rows = up.slice().reverse();

  const cells: Box[][] = rows.map(() => []);
  for (const r of o.rounds) {
    const col: Box[] = rows.map((band) => {
      if (!live(r)) return { bins: null, shape: null, chance: 0, heat: 0 };
      let a = -1, b = -1;
      for (let i = 0; i < BINS; i++) { const m = binMid(r, i); if (m >= band.lo && m < band.hi) { if (a < 0) a = i; b = i; } }
      if (a < 0) return { bins: null, shape: null, chance: 0, heat: 0 };
      let p = 0;
      for (let i = a; i <= b; i++) p += r.probs[i] ?? 0;
      return { bins: [a, b] as [number, number], shape: stook.band(a, b), chance: p, heat: 0 };
    });
    const top = Math.max(1e-12, ...col.map((c) => c.chance));
    col.forEach((c, k) => { c.heat = c.chance / top; cells[k]!.push(c); });
  }
  const lo = base, hi = base + inner * width;
  const liveAt = o.price >= lo && o.price < hi ? (1 + (hi - o.price) / width) / N : null;
  return { rows, width, cells, liveAt };
}

/** The row whose box holds bin `bin` of column `col`, or -1. */
export function rowOfBin(g: RushGrid, col: number, bin: number): number {
  return g.cells.findIndex((row) => { const b = row[col]?.bins; return !!b && bin >= b[0] && bin <= b[1]; });
}

/** Whether a held call overlaps the box. */
export const touches = (box: Box, s: stook.Shape) => !!box.bins && s.lo <= box.bins[1] && s.hi >= box.bins[0];

// ── a spend, quoted without a wallet (mock mode, checks) ────────────────────

export interface QuoteRound { curve: stook.Curve; b: bigint; feeBps: number; decimals: number; opensAt: bigint; locksAt: bigint; settlesAt: bigint; sharedVault: boolean }

/** The most shares `budget` base units buy on `shape` at `now`, and what they cost and pay. */
export function quoteSpend(l: QuoteRound, shape: stook.Shape, budget: bigint, now: number): { shares: bigint; cost: bigint; pays: bigint } | null {
  if (budget <= 0n || l.b <= 0n) return null;
  const m = { curve: l.curve, b: stook.depthAt(l, BigInt(now)), feeBps: stook.feeBpsAt(l, BigInt(now)), decimals: l.decimals };
  const cost = (n: bigint) => { try { return stook.quoteTrade(m, shape, n).total; } catch { return null; } };
  let lo = 0n, hi = budget;
  for (let k = 0; k < 64; k++) { const c = cost(hi); if (c === null || c > budget) break; lo = hi; hi *= 2n; }
  for (let k = 0; k < 80 && hi - lo > 1n; k++) { const mid = (lo + hi) / 2n, c = cost(mid); if (c !== null && c <= budget) lo = mid; else hi = mid; }
  if (lo <= 0n) return null;
  return { shares: lo, cost: cost(lo)!, pays: lo * BigInt(shape.h) };
}

// ── mock rounds (?mock=1) ────────────────────────────────────────────────────

export const MOCK_PERIOD = 900;
export const MOCK_DECIMALS = 9;
/** Dollars per whole mock coin. */
export const MOCK_USD = 0.002;
const SIGMA_DAY = 0.05;

/** A smooth, made-up ZEC price at time t (seconds). */
export const mockPrice = (t: number) => 420 * (1 + 0.006 * Math.sin(t / 1300) + 0.0025 * Math.sin(t / 211) + 0.001 * Math.sin(t / 37));

/** A bell over the bins, centred on `centre` (a bin, fractional), `sd` bins wide, as a curve. */
export function bellCurve(centre: number, sd: number): stook.Curve {
  const w: bigint[] = [];
  for (let i = 0; i < BINS; i++) {
    const z = (i + 0.5 - centre) / Math.max(sd, 0.35);
    w.push(BigInt(Math.round(Math.max(Math.exp(-z * z / 2), 1e-7) * 1e12)) * 1_000_000n);
  }
  return { w, sum: w.reduce((a, b) => a + b, 0n) };
}

export const probsOf = (c: stook.Curve) => c.w.map((x) => Number((x * 1_000_000_000_000n) / c.sum) / 1e12);

export interface MockRound extends RushRound { quote: QuoteRound }

/** The round settling at index `i`, as the market might price it at `now`. */
export function mockRound(i: number, now: number): MockRound {
  const settlesAt = i * MOCK_PERIOD, opensAt = settlesAt - 3600, locksAt = settlesAt - 150;
  const p0 = Math.round(mockPrice(opensAt) * 100) / 100, stepBps = 25, s = stepBps / 10_000;
  const left = Math.max(settlesAt - now, 0);
  const at = settlesAt <= now ? mockPrice(settlesAt) : mockPrice(now);
  const centre = Math.log(at / p0) / s + BINS / 2;
  const curve = bellCurve(centre, (SIGMA_DAY * Math.sqrt(Math.max(left, 60) / 86_400)) / s);
  const status: RushStatus = now < opensAt ? "seeding" : settlesAt <= now ? "settled" : "open";
  const settledBin = status === "settled" ? Math.max(0, Math.min(LAST, Math.floor(centre))) : null;
  const deposit = BigInt(Math.round(2_000 / MOCK_USD)) * 10n ** BigInt(MOCK_DECIMALS);
  const b = stook.liquidityForDeposit(bellCurve(BINS / 2, (SIGMA_DAY * Math.sqrt(3600 / 86_400)) / s), deposit, MOCK_DECIMALS);
  return {
    key: `mock-${i}`, index: i, opensAt, locksAt, settlesAt, status, p0, stepBps, probs: probsOf(curve), settledBin,
    quote: { curve, b, feeBps: stook.LADDER_FEE_BPS, decimals: MOCK_DECIMALS, opensAt: BigInt(opensAt), locksAt: BigInt(locksAt), settlesAt: BigInt(settlesAt), sharedVault: true },
  };
}
