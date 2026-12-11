import { test } from "node:test";
import assert from "node:assert/strict";
import { coinBook } from "../src/coins.mjs";
import { BRIER_EVEN, buildCalibration, centralRange, EDGES, gameOf, oddsOf } from "../src/calibration.mjs";

const ZEC = "636f696e6765636b6f3a7a636173680000000000000000000000000000000000";
const NVDA = "636f696e6765636b6f3a6e76696469612d7873746f636b000000000000000000";
const MINT = "So11111111111111111111111111111111111111112";
const coins = coinBook({ ZCAT: MINT });
const SERIES = { daily: { periodSecs: 0, feedId: ZEC }, cone: { periodSecs: 900, feedId: ZEC }, coneN: { periodSecs: 900, feedId: NVDA } };
const W = "16000000000";
const round = (series, bin, settlesAt, extra = {}) => ({ series, quoteMint: MINT, settlesAt, settled: { bin }, opening: { varBandsE9: W }, ...extra });

const rounds = [
  ["a", round("daily", 31, 1000)],
  ["b", round("daily", 40, 2000)],
  ["c", round("cone", 32, 1500)],
  ["d", round("coneN", 0, 1600)],
  ["v", round("daily", null, 3000, { voided: { time: 3000 }, settled: undefined })],
  ["w", round("cone", 33, 3100, { opening: undefined })],
  ["x", round("cone", 33, 3200, { opening: { fail: "funded under the earlier rule" } })],
  ["o", { series: "cone", settlesAt: 9999 }],   // still open: not counted at all
];
const calib = () => buildCalibration({ rounds, series: (k) => SERIES[k] ?? null, coins });

test("the bell's odds add up to one and peak in the middle", () => {
  const p = oddsOf(W);
  assert.equal(p.length, 64);
  assert.ok(Math.abs(p.reduce((a, b) => a + b, 0) - 1) < 1e-12);
  assert.equal(p[31], p[32]);
  assert.ok(p[31] > p[20] && p[20] > p[0]);
});

test("Brier score and the odds of the band that settled, by hand", () => {
  const p = oddsOf(W);
  const brier = (k) => p.reduce((s, x, i) => s + (x - (i === k ? 1 : 0)) ** 2, 0);
  const c = calib();
  assert.equal(c.all.n, 4);
  assert.ok(Math.abs(c.all.brier - (brier(31) + brier(40) + brier(32) + brier(0)) / 4) < 1e-6);
  assert.ok(Math.abs(c.all.hitOdds - (p[31] + p[40] + p[32] + p[0]) / 4) < 1e-6);
  assert.equal(c.all.brierEven, 0.984375);
  assert.equal(BRIER_EVEN, 63 / 4096 + (63 / 64) ** 2);
  assert.ok(Math.abs(c.all.skill - (1 - c.all.brier / BRIER_EVEN)) < 1e-5);
  assert.equal(c.all.hitOddsEven, 0.015625);
});

test("every band of every round lands in exactly one bucket", () => {
  const c = calib(), p = oddsOf(W);
  assert.equal(c.all.buckets.length, EDGES.length - 1);
  assert.equal(c.all.buckets.reduce((s, b) => s + b.bands, 0), 4 * 64);
  assert.equal(c.all.buckets.reduce((s, b) => s + b.hits, 0), 4, "one band settles per round");
  const small = p.filter((x) => x < 0.02).length;
  assert.equal(c.all.buckets[0].bands, 4 * small);
  assert.ok(Math.abs(c.all.buckets.reduce((s, b) => s + b.expected, 0) - 4) < 1e-5, "the odds of a round add to one");
  for (const b of c.all.buckets) if (b.bands) assert.ok(b.odds >= b.lo && b.odds < b.hi);
});

test("central ranges hold at least their share, and count closes inside", () => {
  const p = oddsOf(W);
  const [lo, hi, mass] = centralRange(p, 0.5);
  assert.ok(mass >= 0.5 && lo <= 31 && hi >= 32);
  assert.ok(mass - p[lo] < 0.5 || mass - p[hi] < 0.5, "no smaller run would do");
  const c = calib();
  const [lo8, hi8] = centralRange(p, 0.8);
  const inside = (lo_, hi_) => [31, 40, 32, 0].filter((k) => k >= lo_ && k <= hi_).length;
  assert.equal(c.all.central[0].hits, inside(lo, hi));
  assert.equal(c.all.central[1].hits, inside(lo8, hi8));
  assert.equal(c.all.central[0].landed, inside(lo, hi) / 4);
  assert.ok(Math.abs(c.all.central[0].held - mass) < 1e-6);
  assert.deepEqual(centralRange([0.25, 0.25, 0.25, 0.25], 0.5), [1, 2, 0.5]);
});

test("games, coins, and what was left out", () => {
  const c = calib();
  assert.deepEqual(Object.keys(c.games).sort(), ["cone", "floors"]);
  assert.equal(c.games.floors.n, 2);
  assert.equal(c.games.cone.n, 2);
  assert.equal(c.games.floors.from, 1000);
  assert.equal(c.games.floors.to, 2000);
  assert.ok(c.games.floors.thin);
  const zecCone = c.coins.find((x) => x.game === "cone" && x.symbol === "ZEC");
  assert.equal(zecCone.n, 1);
  assert.equal(c.coins.find((x) => x.symbol === "NVDAx").n, 1);
  assert.deepEqual(c.left, { voided: 1, waiting: 1, unread: 1, reasons: { "funded under the earlier rule": 1 } });
  assert.equal(gameOf(3600), "hourly");
  assert.equal(gameOf(undefined), "unknown");
});

test("a round with no known series is placed by how long it ran", async () => {
  const { buildCalibration } = await import("../src/calibration.mjs");
  const v = Array.from({ length: 63 }, () => "1000000000");
  const mk = (ran) => ({ settled: { bin: 32, time: 10_000 + ran }, openedAt: 10_000, opening: { varBandsE9: "1000000000" }, p0: "1" });
  const rounds = [["a", mk(3600)], ["b", mk(86_400)]];
  const coins = { feed: () => null, coin: () => null };
  const out = buildCalibration({ rounds, series: () => null, coins });
  assert.equal(out.games.cone?.n, 1);
  assert.equal(out.games.floors?.n, 1);
  assert.equal(out.games.unknown, undefined);
});

test("a round with no feed takes its coin's one price in that game, else 'earlier feed'", async () => {
  const { buildCalibration } = await import("../src/calibration.mjs");
  const mk = (extra) => ({ settled: { bin: 32, time: 13_600 }, openedAt: 10_000, opening: { varBandsE9: "1000000000" }, p0: "1", ...extra });
  const rounds = [["a", mk({ series: "S", quoteMint: "M" })], ["b", mk({ quoteMint: "M" })], ["c", mk({ quoteMint: "N", settled: { bin: 32, time: 96_400 } })]];
  const coins = { feed: (f) => (f === "F" ? { symbol: "ZEC", coin: "ZCAT" } : null), coin: (m) => ({ M: "ZCAT", N: "SI" })[m] ?? null };
  const out = buildCalibration({ rounds, series: (k) => (k === "S" ? { periodSecs: 900, feedId: "F" } : null), coins });
  const zec = out.coins.find((c) => c.game === "cone" && c.coin === "ZCAT");
  assert.equal(zec.symbol, "ZEC");
  assert.equal(zec.n, 2);
  assert.equal(out.coins.find((c) => c.coin === "SI").symbol, "earlier feed");
});
