// The Cone, the pure part: the four open rounds in, the crowd's forecast for
// the next hour out, as a fan of price quantiles over time. No React, no
// fetches and no relative runtime imports, so `node src/lib/cone.check.ts`
// can run it.
//
// Each round's curve gives a full forecast for its own close. Between two
// closes the fan is drawn smooth: the middle is a straight blend, and each
// other quantile blends its variance, so the cone widens like a random walk
// would (√t from now to the first close). Only the four closes pay; the rest
// is a picture.
import type { RushRound } from "./rushGrid";

const BINS = 64;
const LAST = BINS - 1;

export const QS = [0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95] as const;
export const MID = 3;

export type KnotState = "open" | "locking" | "locked" | "closing" | "seeding" | "settled" | "void";
/** One round's close as the cone reads it. q in dollars, length 7. */
export interface ConeKnot { t: number; roundIndex: number; key: string; state: KnotState; q: number[]; pdf: number[] }
export interface ConeSample { t: number; q: number[] }
export interface Cone { knots: ConeKnot[]; samples: ConeSample[]; endT: number; fadeFrom: number | null }

const usable = (r: Pick<RushRound, "p0" | "stepBps" | "probs">) => r.p0 > 0 && r.stepBps > 0 && r.probs.length === BINS;

/** The log-price edges of bin i; the tails are clamped one step past the ladder's edge. */
function lnEdges(r: Pick<RushRound, "p0" | "stepBps">, i: number): [number, number] {
  const s = r.stepBps / 10_000, ln0 = Math.log(r.p0);
  const lo = i <= 0 ? ln0 - (BINS / 2) * s + Math.log(1 - s) : ln0 + (i - BINS / 2) * s;
  const hi = i >= LAST ? ln0 + (BINS / 2) * s + Math.log(1 + s) : ln0 + (i + 1 - BINS / 2) * s;
  return [lo, hi];
}

/** The round's 5, 10, 25, 50, 75, 90 and 95% prices, in dollars. */
export function quantiles(r: RushRound): number[] {
  const out: number[] = [];
  let cum = 0, i = 0;
  for (const q of QS) {
    while (i < LAST && cum + (r.probs[i] ?? 0) < q) { cum += r.probs[i] ?? 0; i++; }
    const p = r.probs[i] ?? 0, f = p > 0 ? Math.min(1, Math.max(0, (q - cum) / p)) : 0.5;
    const [a, b] = lnEdges(r, i);
    out.push(Math.exp(a + f * (b - a)));
  }
  return out;
}

const stateOf = (r: RushRound, now: number): KnotState =>
  r.status === "settled" ? "settled" : r.status === "void" ? "void" : r.status === "seeding" ? "seeding"
    : now >= r.settlesAt ? "closing" : now >= r.locksAt ? "locked" : r.locksAt - now < 90 ? "locking" : "open";

/** Fill `out` (length 7) with log quantiles at time t between knots a and b. */
function blend(a: number[], b: number[], w: number, out: number[]): void {
  const ma = a[MID]!, mb = b[MID]!, m = ma + (mb - ma) * w;
  for (let k = 0; k < QS.length; k++) {
    if (k === MID) { out[k] = m; continue; }
    const da = a[k]! - ma, db = b[k]! - mb;
    // Same side of the middle (a zero spread counts as either side): blend the variance.
    out[k] = da * db >= 0 ? m + Math.sign(da + db) * Math.sqrt((1 - w) * da * da + w * db * db) : m + da + (db - da) * w;
  }
  for (let k = 1; k < QS.length; k++) if (out[k]! < out[k - 1]!) out[k] = out[k - 1]!;
}

/**
 * The cone at `now` from the live price and the rounds. Knot 0 is the price
 * now with no spread; then one knot per round still to close, in time order.
 * A round not priced yet ends the cone there (`fadeFrom`). `samples` points,
 * evenly in time, always that many, so two cones can be blended point by point.
 */
export function buildCone(price: number, now: number, rounds: RushRound[], samples: number): Cone {
  const knots: ConeKnot[] = [];
  let fadeFrom: number | null = null;
  for (const r of rounds.filter((x) => x.settlesAt > now).sort((x, y) => x.settlesAt - y.settlesAt)) {
    // A round not priced yet, or void (it pays nothing, so it forecasts nothing), ends the cone there.
    if (!usable(r) || r.status === "seeding" || r.status === "void") { fadeFrom = knots.length ? knots[knots.length - 1]!.t : now; break; }
    knots.push({ t: r.settlesAt, roundIndex: r.index, key: r.key, state: stateOf(r, now), q: quantiles(r), pdf: r.probs });
  }
  const lnP = Math.log(price);
  const lnK = [{ t: now, q: QS.map(() => lnP) }, ...knots.map((k) => ({ t: k.t, q: k.q.map(Math.log) }))];
  const endT = lnK[lnK.length - 1]!.t;
  const n = Math.max(2, samples), out: ConeSample[] = [];
  const tmp = new Array<number>(QS.length).fill(0);
  // Even in time, but the sample nearest each close moves onto it, so the drawn fan
  // passes through every round's own numbers and does not cut the corner there.
  const ts = Array.from({ length: n }, (_, s) => now + ((endT - now) * s) / (n - 1));
  for (const k of lnK.slice(1, -1)) {
    const s = Math.round(((k.t - now) / Math.max(1e-9, endT - now)) * (n - 1));
    if (s > 0 && s < n - 1) ts[s] = k.t;
  }
  let j = 0;
  for (let s = 0; s < n; s++) {
    const t = ts[s]!;
    while (j < lnK.length - 2 && t > lnK[j + 1]!.t) j++;
    const a = lnK[j]!, b = lnK[Math.min(j + 1, lnK.length - 1)]!;
    const w = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
    blend(a.q, b.q, w, tmp);
    out.push({ t, q: tmp.map(Math.exp) });
  }
  return { knots, samples: out, endT, fadeFrom };
}

/** The cone's quantiles at time t (linear between samples), or null outside it. */
export function coneAt(c: Pick<Cone, "samples">, t: number): number[] | null {
  const s = c.samples;
  if (!s.length || t < s[0]!.t || t > s[s.length - 1]!.t) return null;
  let lo = 0, hi = s.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (s[m]!.t <= t) lo = m; else hi = m; }
  const a = s[lo]!, b = s[hi]!, w = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
  return a.q.map((v, k) => v + (b.q[k]! - v) * w);
}

/** "in the middle 50%" and the like: where a price sits in the crowd's forecast. */
export function zoneOf(q: number[], p: number): string {
  if (p >= q[2]! && p <= q[4]!) return "in the middle 50%";
  if (p >= q[1]! && p <= q[5]!) return "in the middle 80%";
  if (p >= q[0]! && p <= q[6]!) return "in the middle 90%";
  return "outside the cone";
}

// ── the price axis ───────────────────────────────────────────────────────────

/** The smallest 1, 2, 2.5 or 5 × 10ⁿ at or above v. */
export function niceStep(v: number): number {
  if (!(v > 0) || !Number.isFinite(v)) return 1;
  const e = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * e >= v * (1 - 1e-9)) return m * e;
  return 10 * e;
}

export interface YRange { lo: number; hi: number; step: number }

/**
 * The price range to show: the cone's 5 to 95% at every knot plus the recent
 * price, padded 8%, on round ticks. The old range is kept while the data
 * stays inside it and fills at least 55% of it, so the axis does not twitch.
 */
export function yRange(c: Cone, recent: number[], prev: YRange | null, ticks = 5): YRange {
  let lo = Infinity, hi = -Infinity;
  for (const k of c.knots) { lo = Math.min(lo, k.q[0]!); hi = Math.max(hi, k.q[6]!); }
  for (const p of recent) if (p > 0) { lo = Math.min(lo, p); hi = Math.max(hi, p); }
  if (!Number.isFinite(lo)) return prev ?? { lo: 0, hi: 1, step: 0.25 };
  if (hi - lo < lo * 1e-4) { lo -= lo * 5e-4; hi += hi * 5e-4; }
  if (prev && lo >= prev.lo && hi <= prev.hi && (hi - lo) >= 0.55 * (prev.hi - prev.lo)) return prev;
  const pad = (hi - lo) * 0.08;
  lo -= pad; hi += pad;
  const step = niceStep((hi - lo) / ticks);
  return { lo: Math.floor(lo / step) * step, hi: Math.ceil(hi / step) * step, step };
}

// ── the player's line ────────────────────────────────────────────────────────

/**
 * Fritsch-Carlson monotone cubic through (xs, ys), xs rising. It never
 * overshoots between two points, so a line through four closes never
 * pretends a fifth extreme. Returns a function of x.
 */
export function monotone(xs: number[], ys: number[]): (x: number) => number {
  const n = xs.length;
  if (n === 0) return () => 0;
  if (n === 1) return () => ys[0]!;
  const d: number[] = [], m: number[] = new Array(n).fill(0);
  for (let i = 0; i < n - 1; i++) d.push((ys[i + 1]! - ys[i]!) / Math.max(1e-9, xs[i + 1]! - xs[i]!));
  m[0] = d[0]!; m[n - 1] = d[n - 2]!;
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1]! * d[i]! <= 0 ? 0 : (d[i - 1]! + d[i]!) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i]! / d[i]!, b = m[i + 1]! / d[i]!, s = a * a + b * b;
    if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * d[i]!; m[i + 1] = t * b * d[i]!; }
  }
  return (x: number) => {
    if (x <= xs[0]!) return ys[0]!;
    if (x >= xs[n - 1]!) return ys[n - 1]!;
    let i = 0;
    while (i < n - 2 && x > xs[i + 1]!) i++;
    const h = xs[i + 1]! - xs[i]!, t = (x - xs[i]!) / h, t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * ys[i]! + (t3 - 2 * t2 + t) * h * m[i]! + (-2 * t3 + 3 * t2) * ys[i + 1]! + (t3 - t2) * h * m[i + 1]!;
  };
}

/** Points along a path, evenly by length, n of them. */
export function resample(pts: [number, number][], n: number): [number, number][] {
  if (pts.length === 0) return [];
  if (pts.length === 1) return Array.from({ length: n }, () => [pts[0]![0], pts[0]![1]] as [number, number]);
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1]! + Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]));
  const total = cum[cum.length - 1]! || 1, out: [number, number][] = [];
  let j = 0;
  for (let k = 0; k < n; k++) {
    const at = (total * k) / (n - 1);
    while (j < pts.length - 2 && cum[j + 1]! < at) j++;
    const seg = cum[j + 1]! - cum[j]!, w = seg > 0 ? (at - cum[j]!) / seg : 0;
    out.push([pts[j]![0] + (pts[j + 1]![0] - pts[j]![0]) * w, pts[j]![1] + (pts[j + 1]![1] - pts[j]![1]) * w]);
  }
  return out;
}

// ── score ────────────────────────────────────────────────────────────────────

export type LegOutcome = "hit" | "miss" | "void" | null;

/** Hits, and the legs that count (not void, not dropped). */
export function scoreOf(outcomes: LegOutcome[]): { hits: number; of: number; done: boolean } {
  const of = outcomes.filter((o) => o !== "void").length;
  return { hits: outcomes.filter((o) => o === "hit").length, of, done: outcomes.every((o) => o !== null) };
}

// ── easing ───────────────────────────────────────────────────────────────────

const bez = (x1: number, y1: number, x2: number, y2: number) => (x: number) => {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  // Newton on the x curve, then read y.
  let t = x;
  for (let k = 0; k < 6; k++) {
    const cx = 3 * x1 * t * (1 - t) ** 2 + 3 * x2 * t * t * (1 - t) + t ** 3 - x;
    const dx = 3 * x1 * (1 - t) ** 2 + 6 * (x2 - x1) * t * (1 - t) + 3 * (1 - x2) * t * t;
    if (Math.abs(dx) < 1e-6) break;
    t = Math.min(1, Math.max(0, t - cx / dx));
  }
  return 3 * y1 * t * (1 - t) ** 2 + 3 * y2 * t * t * (1 - t) + t ** 3;
};
export const easeOut = bez(0.2, 0.8, 0.2, 1);
export const easeIO = bez(0.65, 0, 0.35, 1);
export const easePop = bez(0.34, 1.56, 0.64, 1);

// ── the live chart ───────────────────────────────────────────────────────────

/**
 * A line as the live chart may draw it: only the part from `from` on (where the
 * real price trace starts, or the left edge of the view). Points before it are
 * dropped, and the start moves to the line's own height at `from`, so nothing
 * is drawn where there is no price to read it against. `keep` lists the kept
 * points by index. Null when no point is left after `from`.
 */
export function trimLine(start: { t: number; p: number }, pts: { t: number; p: number }[], from: number): { start: { t: number; p: number }; keep: number[] } | null {
  const keep = pts.flatMap((q, i) => (q.t > from ? [i] : []));
  if (!keep.length) return null;
  if (start.t >= from) return { start, keep };
  // The last point at or before `from` (or the start), joined straight to the first kept one.
  const before = [start, ...pts.filter((q) => q.t <= from)].reduce((a, q) => (q.t >= a.t ? q : a), start);
  const after = pts[keep[0]!]!;
  const w = after.t > before.t ? (from - before.t) / (after.t - before.t) : 1;
  return { start: { t: from, p: before.p + (after.p - before.p) * Math.max(0, Math.min(1, w)) }, keep };
}

/** Where the live chart's lines may start: the first kept price, or the left edge of the view (15 minutes back). */
export const liveFrom = (history: { t: number }[], now: number): number => Math.max(now - 900, history[0]?.t ?? now);
