// Lines for The Cone's Ghost Race: a path a player drew through the next
// hour, placed as one transaction that buys calls in two or more rounds of
// one series. The ledger keeps the transaction's sig on every row, so a line
// is just the buys that share a sig. No memo and no extra RPC are needed.
//
// What is shown of a line is public chain data, cut down on purpose: a short
// tag, never the whole wallet, and a size class, never the amount.

import { createHash } from "node:crypto";
import { edge, level } from "./history.mjs";

const LAST = 63;
export const LINES_MAX = 20;
/** Spend size classes, in dollars: under 2 is small, over 10 is big. */
export const SIZE = { small: 2, big: 10 };

/** "7xK…f2": enough to tell lines apart, not enough to name a wallet. */
export const tagOf = (w) => `${w.slice(0, 3)}…${w.slice(-2)}`;
/** A line's id: 12 hex characters of its sig's sha256. The sig itself would lead to the whole wallet. */
export const idOf = (sig) => createHash("sha256").update(String(sig)).digest("hex").slice(0, 12);

const price = (r) => (r?.settled?.price != null && r.settled.expo != null ? Number(r.settled.price) * 10 ** r.settled.expo : null);
const round2 = (v) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);

/** A leg's dollar edges: null on an open tail, and null when the round's grid is not known. */
function edges(r, lo, hi) {
  const grid = r?.p0 && Number(r.p0) > 0 ? { p0: r.p0, expo: r.expo, stepBps: r.stepBps } : null;
  if (!grid) return { lo: null, hi: null };
  return { lo: lo <= 0 ? null : round2(edge(grid, lo)), hi: hi >= LAST ? null : round2(edge(grid, hi + 1)) };
}

/**
 * The lines of one series, best first.
 *
 *   rows      the buy rows of the series' rounds (other rows are skipped)
 *   round     ladder -> the round's facts (the store's `round`)
 *   series    the series key; rounds of any other series are skipped
 *   from, to  unix seconds: keep lines whose last leg settles in [from, to]
 *   index, n  or: keep lines with a leg in rounds index .. index + n - 1
 *   bots      Map wallet -> persona: the sim's wallets, marked as bots
 *   usd       dollars per one whole coin (the coin of these rounds), or null
 *   decimals  the coin's decimals, when the rounds do not say
 *
 * Rank: most hits first, then the narrower line (fewer bins), then the
 * earlier one. A line still running ranks by the hits it has so far.
 */
export function buildLines({ rows, round, series, from = null, to = null, index = null, n = 4, limit = 5, bots = new Map(), usd = null, decimals = null }) {
  const bySig = new Map();
  const facts = new Map();
  const factsOf = (ladder) => { if (!facts.has(ladder)) facts.set(ladder, round(ladder)); return facts.get(ladder); };
  for (const x of rows) {
    if (x.kind !== "buy" || !x.h) continue;
    const r = factsOf(x.ladder);
    if (r?.series !== series) continue;
    const g = bySig.get(x.sig) ?? { sig: x.sig, wallet: x.wallet, time: x.time ?? 0, legs: new Map(), spent: 0n };
    // One sig is one signer's transaction; a row for some other wallet in it is not this line.
    if (x.wallet !== g.wallet) continue;
    const l = g.legs.get(x.ladder) ?? { lo: x.lo, hi: x.hi };
    l.lo = Math.min(l.lo, x.lo); l.hi = Math.max(l.hi, x.hi);
    g.legs.set(x.ladder, l);
    g.spent += BigInt(x.amountIn ?? 0);
    bySig.set(x.sig, g);
  }

  const lines = [];
  for (const g of bySig.values()) {
    if (g.legs.size < 2) continue;
    const legs = [...g.legs.entries()].map(([ladder, b]) => {
      const r = factsOf(ladder);
      const isVoid = !!r?.voided;
      const bin = r?.settled?.bin ?? null;
      return {
        ladder, index: r?.index ?? null, settlesAt: r?.settlesAt ?? 0,
        bins: [b.lo, b.hi], ...edges(r, b.lo, b.hi),
        closed: isVoid ? null : round2(price(r)),
        hit: isVoid || bin === null ? null : level({ lo: b.lo, hi: b.hi, h: 1 }, bin) > 0,
        void: isVoid,
      };
    }).sort((a, b) => a.settlesAt - b.settlesAt);
    const last = legs[legs.length - 1].settlesAt;
    if (index !== null) { if (!legs.some((l) => l.index !== null && l.index >= index && l.index < index + n)) continue; }
    else if ((from !== null && last < from) || (to !== null && last > to)) continue;
    const dec = factsOf(legs[0].ladder)?.decimals ?? decimals;
    const dollars = usd > 0 && dec != null ? (Number(g.spent) / 10 ** dec) * usd : null;
    lines.push({
      id: idOf(g.sig),
      tag: tagOf(g.wallet),
      bot: bots.has(g.wallet),
      placedAt: g.time,
      series,
      legs,
      score: legs.filter((l) => l.hit === true).length,
      of: legs.filter((l) => !l.void).length,
      done: legs.every((l) => l.void || l.hit !== null),
      widthBins: legs.reduce((a, l) => a + l.bins[1] - l.bins[0] + 1, 0),
      size: dollars === null ? null : dollars < SIZE.small ? "small" : dollars > SIZE.big ? "big" : "mid",
    });
  }
  lines.sort((a, b) => b.score - a.score || a.widthBins - b.widthBins || a.placedAt - b.placedAt || (a.id < b.id ? -1 : 1));
  return lines.slice(0, Math.max(1, Math.min(LINES_MAX, limit)));
}

/** The series' rounds in a window, with their real closes: [{ ladder, index, settlesAt, closed, bin, void }], oldest first. */
export function closesOf(rounds, series, { from = null, to = null, index = null, n = 4 }) {
  const out = [];
  for (const [ladder, r] of rounds) {
    if (r?.series !== series) continue;
    if (index !== null ? !(r.index >= index && r.index < index + n) : (from !== null && (r.settlesAt ?? 0) < from) || (to !== null && (r.settlesAt ?? 0) > to)) continue;
    out.push({ ladder, index: r.index ?? null, settlesAt: r.settlesAt ?? null, closed: r.voided ? null : round2(price(r)), bin: r.voided ? null : r.settled?.bin ?? null, void: !!r.voided });
  }
  return out.sort((a, b) => (a.settlesAt ?? 0) - (b.settlesAt ?? 0));
}

/**
 * The ladders whose rows a query needs: the series' rounds in the window,
 * and the rounds up to an hour before and after it. A line's first legs
 * settle before its last. And a line still running has legs that settle
 * after `to`: they must load too, or the line looks done with fewer legs.
 * Returns [ladder, facts] pairs.
 */
export function roundsFor(rounds, series, { from = null, to = null, index = null, n = 4, reach = 3600, legs = 4 }) {
  const out = [];
  for (const [ladder, r] of rounds) {
    if (r?.series !== series) continue;
    const ok = index !== null
      ? r.index >= index - (legs - 1) && r.index < index + n + (legs - 1)
      : (from === null || (r.settlesAt ?? 0) >= from - reach) && (to === null || (r.settlesAt ?? 0) <= to + reach);
    if (ok) out.push([ladder, r]);
  }
  return out;
}
