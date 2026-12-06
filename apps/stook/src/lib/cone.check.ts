// A small check of The Cone's maths. The app has no test runner, so run it
// with Node (23+ reads TypeScript): `node src/lib/cone.check.ts` from apps/stook.
// It is not part of the build.
import type * as C from "./cone";
import type * as G from "./rushGrid";

const c = (await import(new URL("./cone.ts", import.meta.url).href)) as typeof C;
const g = (await import(new URL("./rushGrid.ts", import.meta.url).href)) as typeof G;
let failed = 0;
const ok = (cond: boolean, what: string) => { if (!cond) { failed++; console.error("FAIL", what); } else console.log("ok  ", what); };

const now = 1_765_000_000 - (1_765_000_000 % 900) + 400;
const next = Math.floor(now / 900) + 1;
const rounds = [0, 1, 2, 3].map((k) => g.mockRound(next + k, now));
const price = g.mockPrice(now);

// Quantiles: in order, and the middle sits where the curve's mass is split.
for (const r of rounds) {
  const q = c.quantiles(r);
  ok(q.length === 7 && q.every((v, k) => k === 0 || v >= q[k - 1]!), `round ${r.index}: quantiles in order`);
  let cum = 0, i = 0;
  while (cum + r.probs[i]! < 0.5) cum += r.probs[i++]!;
  const [lo, hi] = g.binsRange(r, i, i);
  ok(q[3]! >= lo - 1e-9 && q[3]! <= hi + 1e-9, `round ${r.index}: median inside bin ${i}`);
}
// Later rounds are wider.
const width = (r: G.RushRound) => { const q = c.quantiles(r); return q[6]! - q[0]!; };
ok(rounds.every((r, k) => k === 0 || width(r) > width(rounds[k - 1]!)), "later closes have a wider 5 to 95% range");

const cone = c.buildCone(price, now, rounds, 160);
ok(cone.samples.length === 160, "a fixed number of samples");
ok(cone.knots.length === 4 && cone.fadeFrom === null, "four knots, no fade");
ok(cone.samples[0]!.q.every((v) => Math.abs(v - price) < 1e-6), "the cone starts at the live price with no spread");
ok(cone.samples.every((s) => s.q.every((v, k) => k === 0 || v >= s.q[k - 1]! - 1e-9)), "quantiles stay in order at every sample");
ok(Math.abs(cone.endT - rounds[3]!.settlesAt) < 1e-6, "the cone ends at the last close");
// At a knot the sample matches the round.
const at2 = c.coneAt(cone, rounds[1]!.settlesAt)!, q2 = c.quantiles(rounds[1]!);
ok(at2.every((v, k) => Math.abs(v - q2[k]!) / v < 1e-9), "the cone passes exactly through each round's quantiles");
ok(cone.samples.every((x, k) => k === 0 || x.t > cone.samples[k - 1]!.t), "sample times keep rising");
// √t growth before the first close: a quarter of the time gives about half the spread.
const t1 = rounds[0]!.settlesAt, q1 = c.quantiles(rounds[0]!);
const quarter = c.coneAt(cone, now + (t1 - now) / 4)!;
const ratio = Math.log(quarter[6]! / quarter[3]!) / Math.log(q1[6]! / q1[3]!);
ok(Math.abs(ratio - 0.5) < 0.05, `spread grows with √t (got ${ratio.toFixed(3)})`);

// A round not priced yet ends the cone.
const seeding = { ...rounds[2]!, status: "seeding" as const };
const short = c.buildCone(price, now, [rounds[0]!, rounds[1]!, seeding, rounds[3]!], 50);
ok(short.knots.length === 2 && short.fadeFrom === rounds[1]!.settlesAt, "a seeding round ends the cone at the last good close");

// A void round ends the cone too: it pays nothing, so it forecasts nothing.
const voided = { ...rounds[1]!, status: "void" as const };
const cut = c.buildCone(price, now, [rounds[0]!, voided, rounds[2]!, rounds[3]!], 50);
ok(cut.knots.length === 1 && cut.fadeFrom === rounds[0]!.settlesAt, "a void round ends the cone at the last good close");

// The live case seen on Dec 4 (round 1996009, 18:15 close): one big call put 75% of
// the round's odds on bins 39 to 41, about 3.5 to 5% above the price. The crowd's
// middle really is up there. The cone must show it exactly (no clamp to the plot
// top, no stale p0), start at the live price, and keep it inside the axis.
{
  const p0 = 909.05, step = 48, live = 901.18;
  const bell = Array.from({ length: 64 }, (_, i) => Math.exp(-(((i + 0.5 - 32) / 3) ** 2) / 2));
  const bs = bell.reduce((a, b) => a + b, 0);
  const probs = bell.map((v) => (v / bs) * 0.246);
  probs[39] += 0.384; probs[40] += 0.235; probs[41] += 0.135;
  const sum = probs.reduce((a, b) => a + b, 0);
  const lop: G.RushRound = { ...rounds[0]!, p0, stepBps: step, probs: probs.map((v) => v / sum) };
  const q = c.quantiles(lop);
  const [lo39] = g.binsRange(lop, 39, 39), [, hi41] = g.binsRange(lop, 41, 41);
  ok(q[3]! >= lo39 && q[3]! <= hi41, `a lopsided round: the middle sits in the big call's bins (${q[3]!.toFixed(2)})`);
  ok(q[6]! < p0 * Math.exp((32 * step) / 10_000), "a lopsided round: the 95% stays inside the ladder, not in the open tail");
  const near = (r: G.RushRound) => ({ ...r, p0: (r.p0 * live) / price });
  const lc = c.buildCone(live, now, [lop, near(rounds[1]!), near(rounds[2]!), near(rounds[3]!)], 120);
  ok(lc.samples[0]!.q.every((v) => Math.abs(v - live) < 1e-6), "a lopsided round: the cone still starts at the live price");
  ok(Math.abs(c.coneAt(lc, lop.settlesAt)![3]! - q[3]!) / q[3]! < 1e-9, "a lopsided round: the dotted middle passes through the round's own middle");
  const ly = c.yRange(lc, [live], null);
  ok(ly.hi > q[6]! && ly.lo < live, "a lopsided round: the axis holds it, so nothing is drawn off the top");
}

// The axis keeps its range while the data fits.
const y = c.yRange(cone, [price], null);
ok(y.lo < cone.knots[3]!.q[0]! && y.hi > cone.knots[3]!.q[6]!, "the axis holds the widest knot");
ok(c.yRange(cone, [price], y) === y, "the same data keeps the same range");

// The spline goes through its points and does not overshoot.
const f = c.monotone([0, 1, 2, 3], [0, 1, 1, 0]);
ok([0, 1, 2, 3].every((x, k) => Math.abs(f(x) - [0, 1, 1, 0][k]!) < 1e-9), "the spline goes through every point");
ok(Array.from({ length: 31 }, (_, k) => f(k / 10)).every((v) => v <= 1 + 1e-9 && v >= -1e-9), "the spline does not overshoot");

ok(c.scoreOf(["hit", "miss", "void", "hit"]).hits === 2 && c.scoreOf(["hit", "miss", "void", "hit"]).of === 3, "a void leg is left out of the score");
ok(c.easeOut(0.5) > 0.85 && c.easeOut(0.5) < 1 && c.easeIO(0.5) > 0.49 && c.easeIO(0.5) < 0.51, "easing curves");

// The live chart draws only the part of a line it can read against the real price.
{
  const st = { t: 1000, p: 100 }, pts = [{ t: 1900, p: 110 }, { t: 2800, p: 120 }, { t: 3700, p: 130 }];
  const all = c.trimLine(st, pts, 900);
  ok(!!all && all.start === st && all.keep.join() === "0,1,2", "a line inside the trace is drawn whole");
  const cut = c.trimLine(st, pts, 2350)!;
  ok(cut.keep.join() === "1,2" && cut.start.t === 2350 && Math.abs(cut.start.p - 115) < 1e-9, "a line older than the trace starts where the trace starts, on its own path");
  ok(c.trimLine(st, pts, 3700) === null, "a line with no point after the trace start is not drawn");
  ok(c.liveFrom([], 5000) === 5000 && c.liveFrom([{ t: 4500 }], 5000) === 4500 && c.liveFrom([{ t: 1000 }], 5000) === 4100, "lines start at the trace, never left of the view");
}

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log("all good");
