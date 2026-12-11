// Are the opening odds right? Every settled round opened with odds over its
// 64 bands (opening.mjs reads them exactly) and settled in one band. Across
// many rounds, bands opened at about 5% should hold the close about 5% of
// the time. This counts it.
//
// For each group of rounds (all, each game, each game and coin):
//   buckets   every band of every round, by its opening odds: how many bands,
//             their average odds, and how often the close landed in one
//   brier     the mean of Σ (p − hit)² over the 64 bands (0 is perfect), next
//             to the same score for even odds (1/64 each: 63/64 exactly)
//   hitOdds   the average opening odds of the band the close landed in, next
//             to 1/64 for even odds
//   central   the smallest run of whole bands around the middle holding at
//             least half (or 80%) of the odds: how much it held on average,
//             and how often the close landed in it
// Voided rounds count for nothing. A settled round whose opening odds could
// not be read is left out and counted, by reason.

import { stook } from "@sooth/sdk-solana";
import { bell } from "./opening.mjs";

const BINS = stook.BINS;

/** Bucket edges for one band's opening odds. */
export const EDGES = [0, 0.02, 0.05, 0.1, 0.2, 1];
/** The Brier score of even odds over 64 bands: 63·(1/64)² + (63/64)². */
export const BRIER_EVEN = (BINS - 1) / BINS ** 2 + ((BINS - 1) / BINS) ** 2;
export const CENTRAL = [0.5, 0.8];
/** A group with fewer rounds than this is marked thin. */
export const THIN = 30;

const GAMES = { 0: "floors", 900: "cone", 3600: "hourly" };
export const gameOf = (periodSecs) => (periodSecs == null ? "unknown" : GAMES[periodSecs] ?? "other");

/** A bell's odds as numbers, kept per width. */
const oddsCache = new Map();
export function oddsOf(e9) {
  let p = oddsCache.get(e9);
  if (!p) {
    const c = bell(e9), s = Number(c.sum);
    p = c.w.map((w) => Number(w) / s);
    if (oddsCache.size > 5000) oddsCache.clear();
    oddsCache.set(e9, p);
  }
  return p;
}

/** The smallest run of whole bands around the middle with at least `size` of the odds: [lo, hi, mass]. */
export function centralRange(p, size) {
  // From the two middle floors outward, one floor at a time, the side with
  // more odds first, until the run holds at least `size`.
  let lo = Math.max(0, p.length / 2 - 1), hi = Math.min(p.length - 1, p.length / 2);
  let mass = p[lo] + (hi !== lo ? p[hi] : 0);
  while (mass < size - 1e-12 && (lo > 0 || hi < p.length - 1)) {
    const left = lo > 0 ? p[lo - 1] : -1, right = hi < p.length - 1 ? p[hi + 1] : -1;
    if (left >= right) mass += p[--lo]; else mass += p[++hi];
  }
  return [lo, hi, mass];
}

function group() {
  return { n: 0, from: null, to: null, brier: 0, hitOdds: 0, buckets: EDGES.slice(0, -1).map(() => ({ bands: 0, odds: 0, hits: 0 })), central: CENTRAL.map(() => ({ hits: 0, mass: 0 })) };
}

function add(g, p, k, at) {
  g.n++;
  if (at) { g.from = g.from === null ? at : Math.min(g.from, at); g.to = g.to === null ? at : Math.max(g.to, at); }
  let brier = 0;
  for (let i = 0; i < p.length; i++) {
    const hit = i === k ? 1 : 0;
    brier += (p[i] - hit) ** 2;
    let b = EDGES.findIndex((e, j) => j > 0 && p[i] < e) - 1;
    if (b < 0) b = EDGES.length - 2;
    g.buckets[b].bands++; g.buckets[b].odds += p[i]; g.buckets[b].hits += hit;
  }
  g.brier += brier;
  g.hitOdds += p[k];
  CENTRAL.forEach((size, j) => {
    const [lo, hi, mass] = centralRange(p, size);
    g.central[j].mass += mass;
    if (k >= lo && k <= hi) g.central[j].hits++;
  });
}

const r6 = (x) => Math.round(x * 1e6) / 1e6;
function finish(g) {
  const n = g.n;
  return {
    n, from: g.from, to: g.to, thin: n < THIN,
    brier: n ? r6(g.brier / n) : null, brierEven: r6(BRIER_EVEN),
    skill: n ? r6(1 - g.brier / n / BRIER_EVEN) : null,
    hitOdds: n ? r6(g.hitOdds / n) : null, hitOddsEven: r6(1 / BINS),
    buckets: g.buckets.map((b, i) => ({ lo: EDGES[i], hi: EDGES[i + 1], bands: b.bands, odds: b.bands ? r6(b.odds / b.bands) : null, hits: b.hits, expected: r6(b.odds), landed: b.bands ? r6(b.hits / b.bands) : null })),
    central: g.central.map((c, j) => ({ size: CENTRAL[j], held: n ? r6(c.mass / n) : null, hits: c.hits, landed: n ? r6(c.hits / n) : null })),
  };
}

/**
 * The calibration of every settled round in `rounds` ([ladder, facts]
 * pairs). `series(k)` gives a series' facts (periodSecs, feedId), `coins`
 * the coin book (coins.mjs).
 */
export function buildCalibration({ rounds, series, coins }) {
  const all = group(), games = new Map(), byCoin = new Map();
  const left = { voided: 0, waiting: 0, unread: 0, reasons: {} };
  rounds = [...rounds];
  // A round whose series the ledger never read has no feed. Its coin is
  // still known from the token it pays in; when every round of that coin and
  // game with a known feed used one price, that price is the round's too.
  const ranOf = (r) => (r.openedAt && r.settled?.time ? r.settled.time - r.openedAt : null);
  const gameFor = (r, sf) => { const ran = ranOf(r); return gameOf(sf?.periodSecs ?? (ran == null ? null : ran <= 3 * 3600 ? 900 : 0)); };
  const seen = new Map();
  for (const [, r] of rounds) {
    const sf = r?.series ? series(r.series) : null;
    const feed = sf?.feedId ? coins.feed(sf.feedId) : null;
    if (!feed) continue;
    const key = `${gameFor(r, sf)}:${coins.coin(r.quoteMint, sf.feedId) ?? feed.coin}`;
    if (!seen.has(key)) seen.set(key, new Set());
    seen.get(key).add(feed.symbol);
  }
  for (const [, r] of rounds) {
    if (!r) continue;
    if (r.voided) { left.voided++; continue; }
    if (!r.settled || r.settled.bin == null) continue;
    if (!r.opening) { left.waiting++; continue; }
    if (r.opening.fail || !r.opening.varBandsE9) { left.unread++; const why = r.opening.fail ?? "unknown"; left.reasons[why] = (left.reasons[why] ?? 0) + 1; continue; }
    const k = Number(r.settled.bin);
    if (!(k >= 0 && k < BINS)) { left.unread++; left.reasons["bad band"] = (left.reasons["bad band"] ?? 0) + 1; continue; }
    const p = oddsOf(r.opening.varBandsE9);
    const sf = r.series ? series(r.series) : null;
    // A round whose series the ledger never read (created before its
    // backfill) is placed by how long it ran: a Cone round opens about an
    // hour before its close, a daily round about a day before.
    const game = gameFor(r, sf);
    const feed = sf?.feedId ? coins.feed(sf.feedId) : null;
    const coin = coins.coin(r.quoteMint, sf?.feedId) ?? feed?.coin ?? "OTHER";
    const only = seen.get(`${game}:${coin}`);
    const symbol = feed?.symbol ?? (only?.size === 1 ? [...only][0] : "earlier feed");
    const at = r.settlesAt ?? null;
    add(all, p, k, at);
    if (!games.has(game)) games.set(game, group());
    add(games.get(game), p, k, at);
    const ck = `${game}:${coin}:${symbol}`;
    if (!byCoin.has(ck)) byCoin.set(ck, { game, coin, symbol, g: group() });
    add(byCoin.get(ck).g, p, k, at);
  }
  return {
    all: finish(all),
    games: Object.fromEntries([...games].sort((a, b) => b[1].n - a[1].n).map(([k, g]) => [k, finish(g)])),
    coins: [...byCoin.values()].sort((a, b) => b.g.n - a.g.n).map(({ game, coin, symbol, g }) => ({ game, coin, symbol, ...finish(g) })),
    left,
    method: { buckets: EDGES, central: CENTRAL, thin: THIN, bands: BINS },
  };
}
