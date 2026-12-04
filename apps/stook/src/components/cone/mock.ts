// The Cone in practice mode (dev builds only): made-up rounds from the same
// smooth fake ZEC as Box Rush, a fast clock, made-up ghosts, and a finished
// line to show the reveal.
//   ?mock=1   practice
//   ?mock=2   practice, results stay on screen
//   ?mock=3   fast clock: 1 minute = 1 second
//   ?mock=result / ?mock=perfect   a finished line, played back
//   ?mock=soon / ?mock=loading   the warming-up and loading states
import type { RushCol, RushData } from "../../hooks/useRush";
import { buildCone } from "../../lib/cone";
import { MOCK_USD, mockPrice, mockRound, quoteSpend, spreadUsd, type RushRound } from "../../lib/rushGrid";
import { bandFor, snapPrice } from "./pathApi";
import type { Pt } from "./engine";
import type { GhostLine, PlacedLine } from "./model";

export type ConeMock = 0 | 1 | 2 | 3 | "result" | "perfect" | "soon" | "loading";

export function coneMock(search: string): ConeMock {
  if (!import.meta.env.DEV) return 0;
  const v = new URLSearchParams(search).get("mock");
  if (!v) return 0;
  return v === "2" ? 2 : v === "3" ? 3 : v === "result" || v === "perfect" || v === "soon" || v === "loading" ? v : 1;
}

/** Seconds, as the page's clock reads them. The fast clock runs 60 times as fast from page load. */
export function makeClock(mode: ConeMock): () => number {
  if (!import.meta.env.DEV || mode !== 3) return () => Date.now() / 1000;
  const r0 = Date.now() / 1000;
  // Start a minute after a close, so the first gate is still open.
  const t0 = Math.floor(r0 / 900) * 900 + 60;
  return () => t0 + (Date.now() / 1000 - r0) * 60;
}

/** The last close and the next four, with no calls held (your lines live on the page). */
export function mockConeData(now: number, mode: ConeMock): RushData {
  const past = Math.floor(now / 900);
  const cols: RushCol[] = [past, past + 1, past + 2, past + 3, past + 4].map((i, n) => {
    const r = mockRound(i, now);
    return { round: r, ladder: null, refs: null, mock: r.quote, held: [], past: n === 0 };
  });
  const state = mode === "soon" ? "soon" : mode === "loading" ? "loading" : "ready";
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
