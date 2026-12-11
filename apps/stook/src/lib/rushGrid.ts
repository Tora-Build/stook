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

/** One Cone table as the build names it: the coin calls are paid in, its 15-minute series, the price it follows, and its hours. */
export interface ConeTableSpec {
  sym: string;
  series: string | null;
  anchor: string | null;
  /** "09:30-16:00": rounds only in these New York hours, on NYSE trading days. Null: always open. */
  hours: string | null;
}

/** Trading hours in New York minutes: from (inclusive) to (exclusive), and the text they came from. */
export interface Hours { from: number; to: number; text: string }

/**
 * "09:30-16:00" in New York time, as the keeper's RUSH_HOURS reads it. Empty,
 * "always", "any" or "24/7" give null (no limit). A bad value also gives null:
 * the page then treats the table as always open, as the keeper would refuse to start.
 */
export function parseHours(text: unknown): Hours | null {
  const t = typeof text === "string" ? text.trim() : "";
  if (!t || /^(always|any|24\/7)$/i.test(t)) return null;
  const m = t.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const from = Number(m[1]) * 60 + Number(m[2]), to = Number(m[3]) * 60 + Number(m[4]);
  if (Number(m[2]) > 59 || Number(m[4]) > 59 || !(from < to) || to > 24 * 60) return null;
  return { from, to, text: t };
}

/**
 * VITE_CONE_SERIES: a JSON list of {sym, series, anchor, hours}. Bad JSON, a non-list,
 * or entries without a symbol are skipped. A symbol listed twice keeps its first
 * entry. Nothing usable gives `fallback` (the ZCAT table). Hours that do not
 * parse, or say "always", are null.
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
    const hours = parseHours(o.hours);
    out.push({
      sym,
      series: typeof o.series === "string" && o.series.trim() ? o.series.trim() : null,
      anchor: typeof o.anchor === "string" && o.anchor.trim() ? o.anchor.trim() : null,
      hours: hours ? hours.text : null,
    });
  }
  return out.length ? out : fallback;
}

// ── trading hours and the daily reset (ports of infra/ladder-crank/src/rush.mjs) ──
//
// A table with hours (SI on NVDAx: 9:30 to 16:00 New York, trading days) only
// gets rounds whose whole hour of trading falls inside them. The keeper makes
// no others, so the page shows those quarter hours as closed, not as late.

/** New York's local day (days since 1970-01-01) and seconds into it, at unix time `t`. */
export function newYorkTime(t: number): { day: number; secs: number } {
  let day = Math.floor(t / 86_400);
  for (let i = 0; i < 2; i++) {
    const d = Math.floor((t + stook.newYorkOffset(day)) / 86_400);
    if (d === day) break;
    day = d;
  }
  return { day, secs: t + stook.newYorkOffset(day) - day * 86_400 };
}

/** A weekday that is not an NYSE holiday. Day 0 (1970-01-01) was a Thursday. */
export const tradingDay = (day: number): boolean => { const wd = (((day + 4) % 7) + 7) % 7; return wd !== 0 && wd !== 6 && !stook.nyseHoliday(day); };

/** Are the hours on at `t`? Always, with no hours. */
export function inHours(hours: Hours | null, t: number): boolean {
  if (!hours) return true;
  const { day, secs } = newYorkTime(t);
  return tradingDay(day) && secs >= hours.from * 60 && secs < hours.to * 60;
}

/** May a round trading from `opensAt` to `settlesAt` run inside `hours`? Always, with no hours. */
export function roundInHours(hours: Hours | null, opensAt: number, settlesAt: number): boolean {
  if (!hours) return true;
  const o = newYorkTime(opensAt), c = newYorkTime(settlesAt);
  return o.day === c.day && tradingDay(o.day) && o.secs >= hours.from * 60 && c.secs <= hours.to * 60;
}

/** Unix time of the next start of `hours`, or null while they are on now (or with no hours). */
export function nextHoursStart(hours: Hours | null, now: number): number | null {
  if (!hours || inHours(hours, now)) return null;
  const { day } = newYorkTime(now);
  for (let d = day; d < day + 15; d++) {
    if (!tradingDay(d)) continue;
    const at = d * 86_400 + hours.from * 60 - stook.newYorkOffset(d);
    if (at > now) return at;
  }
  return null;
}

/**
 * When a table with `hours` next takes calls, or null while one of its rounds
 * takes calls now (and always, with no hours). A round trades for `span`
 * before its close and locks `lockGap` before it, so near the end of the day
 * the hours are still on but no round is left: the answer is the next day.
 */
export function nextCallsStart(hours: Hours | null, now: number, periodSecs = 900, span = 3600, lockGap = 150): number | null {
  if (!hours) return null;
  for (let s = (Math.floor(now / periodSecs) + 1) * periodSecs; s <= now + span; s += periodSecs)
    if (now < s - lockGap && roundInHours(hours, s - span, s)) return null;
  const { day } = newYorkTime(now);
  for (let d = day; d < day + 15; d++) {
    if (!tradingDay(d)) continue;
    const at = d * 86_400 + hours.from * 60 - stook.newYorkOffset(d);
    if (at > now) return at;
  }
  return null;
}

/** "today 9:30 AM", "tomorrow 9:30 AM" or "Mon 9:30 AM": a start as a person reads it, in New York time. */
export const nyLabel = (at: number, now?: number): string => {
  const clock = new Date(at * 1000).toLocaleString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
  if (now !== undefined) {
    const d = newYorkTime(at).day - newYorkTime(now).day;
    if (d === 0) return `today ${clock}`;
    if (d === 1) return `tomorrow ${clock}`;
  }
  return new Date(at * 1000).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "2-digit" });
};

/** "5 h 20 min", "40 min": the wait until a start. */
export const waitText = (secs: number): string => {
  const m = Math.max(1, Math.ceil(secs / 60)), h = Math.floor(m / 60);
  return h >= 24 ? `${Math.floor(h / 24)} d ${h % 24} h` : h ? `${h} h ${m % 60} min` : `${m} min`;
};

/** 570 → "9:30 AM", 960 → "4 PM". */
const clockText = (min: number): string => {
  const h = Math.floor(min / 60) % 24, m = min % 60, h12 = h % 12 || 12;
  return `${h12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`;
};

/** "9:30 AM to 4 PM New York, trading days". */
export const hoursText = (hours: Hours): string => `${clockText(hours.from)} to ${clockText(hours.to)} New York, trading days`;

/**
 * The daily reset of a Cone pot: rounds that close in the first span (plus ten
 * minutes) after 00:00 UTC are not made, so the pot can settle up. While one of
 * the next four closes falls in it, the cone is short. `until` is when all four
 * are back: the last close inside the window.
 */
export function drainUntil(now: number, periodSecs = 900, columns = 4): number | null {
  const span = stook.roundSpan(periodSecs);
  const first = Math.floor(now / periodSecs) + 1;
  let until: number | null = null;
  for (let k = 0; k < columns; k++) {
    const at = (first + k) * periodSecs;
    if (stook.inDrain(BigInt(at), span)) until = at;
  }
  if (until === null) return null;
  // The last close still inside this window, past the ones on screen.
  while (stook.inDrain(BigInt(until + periodSecs), span)) until += periodSecs;
  return until;
}
