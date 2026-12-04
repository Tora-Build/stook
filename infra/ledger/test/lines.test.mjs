import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLines, closesOf, idOf, roundsFor, tagOf } from "../src/lines.mjs";
import { edge } from "../src/history.mjs";

const S = "Ek3x8n5W2yQExes1AUEyRsgXFnE7CKGMNgZYifzZoe9z", OTHER = "S2";
const A = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", B = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", BOT = "BotWa11et1111111111111111111111111111111111";
const T0 = 1_796_400_000, grid = { p0: "42000000000", expo: -8, stepBps: 25 };   // ZEC at 420.00, 0.25% bins
const facts = (i, o = {}) => ({ series: S, index: i, settlesAt: T0 + 900 * i, decimals: 6, ...grid, ...o });
const settled = (bin, price = "42100000000") => ({ settled: { bin, price, expo: -8, time: 1, sig: "s" } });
const ROUNDS = new Map([
  ["L1", facts(1, settled(32))], ["L2", facts(2, settled(34))], ["L3", facts(3, settled(30))], ["L4", facts(4)],
  ["LV", facts(2, { voided: { time: 1, sig: "v" } })], ["LX", { ...facts(2), series: OTHER }],
]);
const round = (l) => ROUNDS.get(l) ?? null;

let k = 0;
const buy = (sig, wallet, ladder, lo, hi, amountIn = "1000000") => ({ sig, ix: 0, sub: k++, slot: 1, time: T0 + 10, wallet, ladder, kind: "buy", lo, hi, h: 1, shares: "1", amountIn });

test("a line is one sig over 2 or more rounds; its legs, hits and edges", () => {
  const rows = [
    buy("p", A, "L1", 31, 33), buy("p", A, "L2", 33, 35), buy("p", A, "L3", 31, 33), buy("p", A, "L4", 30, 34),
    buy("solo", B, "L1", 32, 32),   // one round: not a line
  ];
  const [line, ...rest] = buildLines({ rows, round, series: S, from: T0, to: T0 + 4000 });
  assert.equal(rest.length, 0);
  assert.equal(line.id, idOf("p"));
  assert.match(line.id, /^[0-9a-f]{12}$/);
  assert.equal(line.tag, "7xK…sU");
  assert.equal(line.tag, tagOf(A));
  assert.equal(line.bot, false);
  assert.deepEqual(line.legs.map((l) => l.hit), [true, true, false, null]);
  assert.equal(line.score, 2); assert.equal(line.of, 4); assert.equal(line.done, false);
  assert.equal(line.widthBins, 3 + 3 + 3 + 5);
  assert.equal(line.legs[0].closed, 421);
  assert.equal(line.legs[0].lo, Math.round(edge(grid, 31) * 100) / 100);
  assert.equal(line.legs[0].hi, Math.round(edge(grid, 34) * 100) / 100);
  assert.equal(line.size, null, "no dollar price, no size");
  assert.ok(!JSON.stringify(line).includes(A), "the whole wallet never shows");
});

test("open tails are null; void legs leave the score; other series are skipped", () => {
  const rows = [buy("t", A, "L1", 0, 40), buy("t", A, "LV", 50, 63), buy("t", A, "LX", 30, 34), buy("t", A, "L2", 34, 63)];
  const [line] = buildLines({ rows, round, series: S, from: T0, to: T0 + 4000 });
  assert.equal(line.legs.length, 3);
  assert.equal(line.legs[0].lo, null);
  assert.equal(line.legs.find((l) => l.ladder === "L2").hi, null);
  const v = line.legs.find((l) => l.void);
  assert.deepEqual([v.hit, v.closed], [null, null]);
  assert.deepEqual([line.score, line.of, line.done], [2, 2, true]);
});

test("rank: hits, then the narrower line, then the earlier; limit; bots and size", () => {
  const rows = [
    buy("wide", A, "L1", 20, 44, "30000000"), buy("wide", A, "L2", 20, 44, "30000000"),
    buy("narrow", B, "L1", 32, 32), buy("narrow", B, "L2", 34, 34),
    buy("bot", BOT, "L1", 40, 41), buy("bot", BOT, "L2", 40, 41),
  ];
  const ls = buildLines({ rows, round, series: S, from: T0, to: T0 + 4000, bots: new Map([[BOT, "scalper"]]), usd: 0.5 });
  assert.deepEqual(ls.map((l) => l.id), ["narrow", "wide", "bot"].map(idOf));
  assert.deepEqual(ls.map((l) => l.size), ["small", "big", "small"]);   // $1, $30, $1
  assert.deepEqual(ls.map((l) => l.bot), [false, false, true]);
  assert.equal(buildLines({ rows, round, series: S, from: T0, to: T0 + 4000, limit: 1 }).length, 1);
  assert.equal(buildLines({ rows, round, series: S, from: T0, to: T0 + 4000, limit: 99 }).length, 3);
});

test("windows: by the last leg's close, or by round index", () => {
  const rows = [buy("a", A, "L1", 32, 32), buy("a", A, "L2", 34, 34), buy("b", B, "L3", 30, 30), buy("b", B, "L4", 30, 30)];
  const name = new Map(["a", "b"].map((x) => [idOf(x), x]));
  const ids = (o) => buildLines({ rows, round, series: S, ...o }).map((l) => name.get(l.id)).sort();
  assert.deepEqual(ids({ from: T0 + 1800, to: T0 + 1800 }), ["a"]);
  assert.deepEqual(ids({ from: T0 + 3600, to: T0 + 3600 }), ["b"]);
  assert.deepEqual(ids({ index: 2, n: 1 }), ["a"]);
  assert.deepEqual(ids({ index: 1, n: 4 }), ["a", "b"]);
  assert.deepEqual(roundsFor([...ROUNDS], S, { from: T0 + 3600, to: T0 + 3600 }).map(([l]) => l).sort(), ["L1", "L2", "L3", "L4", "LV"]);
  assert.deepEqual(roundsFor([...ROUNDS], S, { from: T0 + 900, to: T0 + 900, reach: 900 }).map(([l]) => l).sort(), ["L1", "L2", "LV"]);
  assert.deepEqual(closesOf([...ROUNDS], S, { index: 1, n: 4 }).map((c) => [c.index, c.closed, c.void]), [[1, 421, false], [2, 421, false], [2, null, true], [3, 421, false], [4, null, false]]);
});

test("a row of another wallet inside the sig does not join the line", () => {
  const rows = [buy("x", A, "L1", 32, 32), buy("x", B, "L2", 34, 34)];
  assert.equal(buildLines({ rows, round, series: S, from: T0, to: T0 + 4000 }).length, 0);
});

test("a line still running is not shown as done: its later legs load too", () => {
  // Asked at the close of round 2: rounds 3 and 4 of line "run" are still to settle.
  const rows = [buy("run", A, "L1", 32, 32), buy("run", A, "L2", 34, 34), buy("run", A, "L3", 30, 30), buy("run", A, "L4", 30, 30)];
  const w = { from: T0, to: T0 + 1800 };
  const mine = roundsFor([...ROUNDS], S, w), facts = new Map(mine);
  assert.ok(facts.has("L3") && facts.has("L4"), "rounds that settle within an hour after `to` are loaded");
  const loaded = rows.filter((x) => facts.has(x.ladder));
  assert.deepEqual(buildLines({ rows: loaded, round: (l) => facts.get(l) ?? null, series: S, ...w }), [], "its last leg settles after `to`: not in this window");
  const [later] = buildLines({ rows: loaded, round: (l) => facts.get(l) ?? null, series: S, from: T0, to: T0 + 3600 });
  assert.deepEqual([later.legs.length, later.of, later.done], [4, 4, false]);
});

test("the id is a short hash, never the sig", () => {
  const sig = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
  const rows = [buy(sig, A, "L1", 32, 32), buy(sig, A, "L2", 34, 34)];
  const [line] = buildLines({ rows, round, series: S, from: T0, to: T0 + 4000 });
  assert.equal(line.id, idOf(sig));
  assert.equal(line.id.length, 12);
  assert.ok(!JSON.stringify(line).includes(sig.slice(0, 12)), "no part of the sig shows");
});
