// The 15-minute rounds, the pure part: a round as the page reads it, its bins
// in dollars, a spend quoted without a wallet, and made-up rounds for
// ?mock=1. No React, no fetches, no relative imports, so
// `node src/lib/rushGrid.check.ts` can run it.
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

/** A round's spread in dollars: the standard deviation of its curve. */
export function spreadUsd(r: RushRound): number {
  let m = 0, v = 0;
  for (let i = 0; i < BINS; i++) m += i * (r.probs[i] ?? 0);
  for (let i = 0; i < BINS; i++) v += (i - m) ** 2 * (r.probs[i] ?? 0);
  return Math.sqrt(v) * (r.stepBps / 10_000) * r.p0;
}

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

// ── the Cone's tables (VITE_CONE_SERIES) ─────────────────────────────────────

/** One Cone table as the build names it: the coin calls are paid in, its 15-minute series, the price it follows. */
export interface ConeTableSpec { sym: string; series: string | null; anchor: string | null }

/**
 * VITE_CONE_SERIES: a JSON list of {sym, series, anchor}. Bad JSON, a non-list,
 * or entries without a symbol are skipped. A symbol listed twice keeps its first
 * entry. Nothing usable gives `fallback` (the ZCAT table).
 */
export function parseConeSeries(raw: string | undefined | null, fallback: ConeTableSpec[]): ConeTableSpec[] {
  let v: unknown;
  try { v = JSON.parse(raw || "null"); } catch { return fallback; }
  if (!Array.isArray(v)) return fallback;
  const out: ConeTableSpec[] = [];
  for (const e of v) {
    if (!e || typeof e !== "object") continue;
    const o = e as Record<string, unknown>;
    const sym = typeof o.sym === "string" ? o.sym.trim().toUpperCase() : "";
    if (!sym || out.some((x) => x.sym === sym)) continue;
    out.push({ sym, series: typeof o.series === "string" && o.series.trim() ? o.series.trim() : null, anchor: typeof o.anchor === "string" && o.anchor.trim() ? o.anchor.trim() : null });
  }
  return out.length ? out : fallback;
}
