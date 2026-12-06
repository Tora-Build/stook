// The Cone in practice mode: made-up rounds from the same smooth fake ZEC as
// the 15-minute rounds, made-up ghosts and made-up lines of yours.
//   ?practice=1   practice, in every build (the link for a visitor with no wallet)
// The rest are for dev builds only: a fast clock, a finished line to show the
// reveal, and the edge states.
//   ?mock=1   practice
//   ?mock=2   practice, results stay on screen
//   ?mock=3   fast clock: 1 minute = 1 second
//   ?mock=result / ?mock=perfect   a finished line, played back
//   ?mock=soon / ?mock=loading   the warming-up and loading states
//   ?mock=closing   the first gate shuts 5 s after load (its last 90 s before the lock)
//   ?mock=closed&t=SI   a Saturday: SI is outside its hours (ZCAT stays open)
//   ?mock=drain   ten minutes before 00:00 UTC: the daily reset cuts the later closes
//   ?mock=fresh   as live after a reload: the price trace starts at page load, and an old call from 3 hours ago is still held
import type { HeldCall, RushCol, RushData } from "../../hooks/useRush";
import { buildCone } from "../../lib/cone";
import { drainUntil, MOCK_USD, mockPrice, mockRound, quoteSpend, roundInHours, spreadUsd, tradingDay, newYorkTime, type Hours, type RushRound } from "../../lib/rushGrid";
import { bandFor, snapPrice } from "./pathApi";
import type { Pt } from "./engine";
import type { GhostLine, PlacedLine } from "./model";
import type { SavedLine } from "./yours";

export type ConeMock = 0 | 1 | 2 | 3 | "result" | "perfect" | "soon" | "loading" | "closing" | "closed" | "drain" | "fresh";
const NAMED = ["result", "perfect", "soon", "loading", "closing", "closed", "drain", "fresh"] as const;

export function coneMock(search: string): ConeMock {
  const q = new URLSearchParams(search), practice = q.get("practice") === "1";
  // A live build knows only plain practice.
  if (!import.meta.env.DEV) return practice ? 1 : 0;
  const v = q.get("mock");
  if (!v) return practice ? 1 : 0;
  return v === "2" ? 2 : v === "3" ? 3 : (NAMED as readonly string[]).includes(v) ? (v as ConeMock) : 1;
}

/** Seconds, as the page's clock reads them. The fast clock runs 60 times as fast from page load. */
export function makeClock(mode: ConeMock): () => number {
  const r0 = Date.now() / 1000;
  if (import.meta.env.DEV && mode === "closing") {
    // The next close locks 150 s before it; a gate stops taking points 90 s before the lock. Start 5 s before that.
    const close = Math.floor(r0 / 900) * 900 + 900, t1 = close - 150 - 90 - 5;
    return () => t1 + (Date.now() / 1000 - r0);
  }
  if (import.meta.env.DEV && mode === "closed") {
    // The same time of day on the next day New York does not trade (a Saturday, or a holiday).
    let t1 = r0;
    while (tradingDay(newYorkTime(t1).day)) t1 += 86_400;
    return () => t1 + (Date.now() / 1000 - r0);
  }
  if (import.meta.env.DEV && mode === "drain") {
    const t1 = Math.floor(r0 / 86_400) * 86_400 + 86_400 - 600;
    return () => t1 + (Date.now() / 1000 - r0);
  }
  if (!import.meta.env.DEV || mode !== 3) return () => Date.now() / 1000;
  // Start a minute after a close, so the first gate is still open.
  const t0 = Math.floor(r0 / 900) * 900 + 60;
  return () => t0 + (Date.now() / 1000 - r0) * 60;
}

/** A quarter hour the keeper makes no round for, as the page reads it: not made yet. */
const unmade = (i: number): RushRound => ({ key: `none-${i}`, index: i, opensAt: 0, locksAt: i * 900 - 150, settlesAt: i * 900, status: "seeding", p0: 0, stepBps: 0, probs: [], settledBin: null });

/**
 * The last close and the next four, with no calls held (your lines live on
 * the page). As the keeper would: no round outside the table's hours, and
 * none in the daily reset (drain mode only, as only a Cone pot has one).
 */
export function mockConeData(now: number, mode: ConeMock, hours: Hours | null = null): RushData {
  const past = Math.floor(now / 900);
  const drain = mode === "drain" ? drainUntil(now) : null;
  const cols: RushCol[] = [past, past + 1, past + 2, past + 3, past + 4].map((i, n) => {
    const at = i * 900;
    const made = n === 0 || (roundInHours(hours, at - 3600, at) && !(drain !== null && at > Math.floor(drain / 86_400) * 86_400 && at <= drain));
    if (!made) return { round: unmade(i), ladder: null, refs: null, held: [], past: false };
    const r = mockRound(i, now);
    return { round: r, ladder: null, refs: null, mock: r.quote, held: [], past: n === 0 };
  });
  const anyOpen = cols.some((c) => !c.past && c.round.status === "open");
  const state = mode === "soon" || !anyOpen ? "soon" : mode === "loading" ? "loading" : "ready";
  return { state, cols, price: mockPrice(now), usd: MOCK_USD, decimals: 9, mock: mode === 2 ? 2 : 1, now };
}

export const mockHistory = (from: number, to: number, step: number): Pt[] => {
  const out: Pt[] = [];
  for (let t = Math.ceil(from / step) * step; t <= to; t += step) out.push({ t, p: mockPrice(t) });
  return out;
};

/** A small seeded random, so the ghosts stay the same across renders. */
const rand = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** How many points each made-up line aims to hit: a spread, so the race is close and you can win it. */
const GHOST_HITS = [4, 3, 2, 2, 1, 1, 0, 1, 0, 1, 0, 0];

/** 12 made-up lines over the four closes before `now`, ranked the way the ledger ranks them. */
export function mockGhosts(now: number): GhostLine[] {
  const last = Math.floor(now / 900), idx = [last - 3, last - 2, last - 1, last];
  const out: GhostLine[] = [];
  for (let n = 0; n < 12; n++) {
    const r = rand(idx[0]! * 31 + n * 977);
    const tag = `${B58[Math.floor(r() * 58)]}${B58[Math.floor(r() * 58)]}${B58[Math.floor(r() * 58)]}…${B58[Math.floor(r() * 58)]}${B58[Math.floor(r() * 58)]}`;
    const c = 0.35 + r() * 0.9;
    // Pick which of the four points this line hits.
    const want = new Set<number>();
    while (want.size < GHOST_HITS[n]!) want.add(Math.floor(r() * 4));
    const legs = idx.map((i, k) => {
      const placed = i * 900 - 3000;
      const round = mockRound(i, placed), settled = mockRound(i, now), closed = mockPrice(i * 900);
      // A hit sits near the close; a miss sits more than two spreads away, above or below.
      const side = r() < 0.5 ? -1 : 1;
      const guess = want.has(k) ? closed + (r() - 0.5) * 0.3 * spreadUsd(round) : closed + side * (2.4 + r()) * spreadUsd(round);
      const b = bandFor(round, guess, c);
      const hit = settled.settledBin !== null && settled.settledBin >= b.bins[0] && settled.settledBin <= b.bins[1];
      return { ladder: round.key, settlesAt: i * 900, bins: b.bins, lo: Number.isFinite(b.lo) ? b.lo : null, hi: Number.isFinite(b.hi) ? b.hi : null, closed, hit, void: false };
    });
    const score = legs.filter((l) => l.hit).length, widthBins = legs.reduce((a, l) => a + l.bins[1] - l.bins[0] + 1, 0);
    out.push({ id: `ghost-${n}`, tag, placedAt: idx[0]! * 900 - 3000 + Math.floor(r() * 600), series: "mock", legs, score, of: 4, widthBins, size: (["small", "mid", "big"] as const)[Math.floor(r() * 3)]! });
  }
  return out.sort((a, b) => b.score - a.score || a.widthBins - b.widthBins || a.placedAt - b.placedAt);
}

/** A line placed before the last four closes: three hits and a miss, or a perfect line. */
export function mockFinished(now: number, perfect: boolean): { line: PlacedLine; truth: Pt[] } {
  const last = Math.floor(now / 900), idx = [last - 3, last - 2, last - 1, last];
  const placedAt = idx[0]! * 900 - 600;
  const rounds: RushRound[] = idx.map((i) => mockRound(i, placedAt));
  const start = { t: placedAt, p: mockPrice(placedAt) };
  const legs = rounds.map((r, k) => {
    const closed = mockPrice(r.settlesAt);
    const miss = !perfect && k === 1;
    const price = snapPrice(r, closed + (miss ? 2.6 * spreadUsd(r) : 0.15 * spreadUsd(r)));
    const b = bandFor(r, price, 0.7);
    const q = quoteSpend(mockRound(r.index, placedAt).quote, b.shape, BigInt(Math.round(1 / MOCK_USD)) * 10n ** 9n, placedAt);
    return {
      roundIndex: r.index, key: r.key, settlesAt: r.settlesAt, locksAt: r.locksAt, price, bins: b.bins, lo: b.lo, hi: b.hi, chance: b.chance,
      included: true, spend: q?.cost ?? 0n, pays: q?.pays ?? 0n, mult: q && q.cost > 0n ? Number(q.pays) / Number(q.cost) : 0,
    };
  });
  const cone = buildCone(start.p, placedAt, rounds, 180);
  return {
    line: { id: `mock-done-${idx[0]}`, placedAt, start, sure: 0.7, legs, cone, sigs: [], collected: false },
    truth: mockHistory(placedAt - 900, idx[3]! * 900 + 30, 10),
  };
}

/**
 * Practice "Your lines", fixed at page load: an older line with a void, a
 * hit, a miss and one point still open; a fresh line over the next four
 * closes; and one 15-minute call that is not part of a line.
 */
export function mockYours(now: number, old = false): { saved: SavedLine[]; held: Record<string, HeldCall[]>; voids: string[] } {
  const past = Math.floor(now / 900), held: Record<string, HeldCall[]> = {};
  const usd1 = BigInt(Math.round(1 / MOCK_USD)) * 10n ** 9n;
  const add = (i: number, placedAt: number, price: number, c: number, spend = usd1) => {
    const r = mockRound(i, placedAt), b = bandFor(r, price, c), q = quoteSpend(r.quote, b.shape, spend, placedAt);
    const key = `pos-${r.key}-${b.bins[0]}-${b.bins[1]}`;
    (held[r.key] ??= []).push({ key, shape: b.shape, shares: q?.shares ?? 0n, paid: q?.cost ?? spend });
    return { key: r.key, roundIndex: i, bins: b.bins, price: snapPrice(r, price), settlesAt: r.settlesAt, shares: (q?.shares ?? 0n).toString() };
  };
  // Placed before the round two closes ago locked: its rounds are past-2 .. past+1.
  const aAt = (past - 2) * 900 - 900, aRounds = [past - 2, past - 1, past, past + 1];
  const aLegs = aRounds.map((i, k) => {
    const r = mockRound(i, aAt), close = mockPrice(i * 900), s = spreadUsd(r);
    // k 1 hits (near the close), k 2 misses (far above), k 3 is still open.
    const price = k === 1 ? close + 0.1 * s : k === 2 ? close + 2.8 * s : k === 3 ? mockPrice(now) + 0.2 * s : close;
    return add(i, aAt, price, 0.7);
  });
  const bAt = now - 240, bRounds = [past + 1, past + 2, past + 3, past + 4];
  const bLegs = bRounds.map((i, k) => add(i, bAt, mockPrice(bAt) * (1 + (k - 1) * 0.0015), 0.7, usd1 * 2n));
  add(past + 3, now - 600, mockPrice(now) * 1.006, 0.35, usd1 * 5n);
  // An old call never collected: it settled about 3 hours ago.
  if (old) add(past - 12, (past - 13) * 900, mockPrice((past - 12) * 900), 0.7);
  const line = (id: string, placedAt: number, legs: SavedLine["legs"]): SavedLine => ({ id, wallet: "practice", placedAt, start: { t: placedAt, p: mockPrice(placedAt) }, sure: 0.7, sigs: [], legs });
  return { saved: [line("mock-line-a", aAt, aLegs), line("mock-line-b", bAt, bLegs)], held, voids: [mockRound(past - 2, now).key] };
}
