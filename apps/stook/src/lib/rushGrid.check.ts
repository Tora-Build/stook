// A small check of the Box Rush grid. The app has no test runner, so run it
// with Node (23+ reads TypeScript): `node src/lib/rushGrid.check.ts` from apps/stook.
// It is not part of the build.
import type * as G from "./rushGrid";

const m = (await import(new URL("./rushGrid.ts", import.meta.url).href)) as typeof G;
let failed = 0;
const ok = (cond: boolean, what: string) => { if (!cond) { failed++; console.error("FAIL", what); } else console.log("ok  ", what); };
const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) <= eps;

const now = 1_765_000_000 - (1_765_000_000 % 900) + 400;
const next = Math.floor(now / 900) + 1;
const rounds = [0, 1, 2, 3].map((k) => m.mockRound(next + k, now));
const price = m.mockPrice(now);
const g = m.buildRushGrid({ rounds, price, rows: 9 });

ok(g.rows.length === 9 && g.cells.length === 9, "nine rows");
ok(g.cells.every((row) => row.length === 4), "four columns in every row");
ok(g.rows[0]!.hi === Infinity && g.rows[8]!.lo === -Infinity, "outer rows are open ended");
for (let k = 0; k + 1 < g.rows.length; k++) ok(g.rows[k]!.lo === g.rows[k + 1]!.hi, `row ${k} meets row ${k + 1}`);
ok(near(g.rows[1]!.lo % g.width, 0, 1e-6) || near(g.rows[1]!.lo % g.width, g.width, 1e-6), "inner edges sit on the step");

rounds.forEach((r, c) => {
  const sum = g.cells.reduce((a, row) => a + row[c]!.chance, 0);
  ok(near(sum, 1, 1e-6), `column ${c} chances add to 1 (${sum.toFixed(8)})`);
  // Every bin is in exactly one box, boxes in price order.
  const seen = new Array(64).fill(0);
  g.cells.forEach((row) => { const b = row[c]!.bins; if (b) for (let i = b[0]; i <= b[1]; i++) seen[i]++; });
  ok(seen.every((n) => n === 1), `column ${c}: each bin in one box`);
  const firsts = g.cells.map((row) => row[c]!.bins?.[0] ?? null).filter((x): x is number => x !== null);
  ok(firsts.every((v, k) => k === 0 || v < firsts[k - 1]!), `column ${c}: higher rows hold higher bins`);
  ok(g.cells.slice(1, -1).every((row) => row[c]!.bins !== null), `column ${c}: no empty inner box`);
  ok(g.cells.every((row) => { const x = row[c]!; return !x.shape || (x.shape.h === 1 && x.shape.lo === x.bins![0] && x.shape.hi === x.bins![1]); }), `column ${c}: shape is the box's bins`);
  ok(near(Math.max(...g.cells.map((row) => row[c]!.heat)), 1), `column ${c}: hottest box has heat 1`);
  // The box's bins pay inside its price range, give or take half a band.
  const mid = g.cells[4]![c]!.bins!;
  const [lo, hi] = m.binsRange(r, mid[0], mid[1]), band = r.p0 * r.stepBps / 10_000;
  ok(lo >= g.rows[4]!.lo - band && hi <= g.rows[4]!.hi + band, `column ${c}: middle box pays near its range`);
});

// The soonest close is surest: its most likely box is likelier than the last column's.
const peak = (c: number) => Math.max(...g.cells.map((row) => row[c]!.chance));
ok(peak(0) > peak(3), `soonest column is surest (${peak(0).toFixed(3)} > ${peak(3).toFixed(3)})`);

// The live price sits in the middle inner row.
ok(g.liveAt !== null && g.liveAt > 4 / 9 && g.liveAt < 5 / 9, `live line in the middle row (${g.liveAt?.toFixed(3)})`);

// A $1 spend on the likeliest box of the soonest column pays more than it costs, and less on a likelier box than a long shot.
const usd1 = BigInt(Math.round(1 / m.MOCK_USD)) * 10n ** 9n;
const r0 = rounds[0]!;
const best = g.cells.map((row) => row[0]!).filter((x) => x.shape).sort((a, b) => b.chance - a.chance);
const qa = m.quoteSpend(r0.quote, best[0]!.shape!, usd1, now), qb = m.quoteSpend(r0.quote, best[2]!.shape!, usd1, now);
ok(!!qa && qa.cost <= usd1 && qa.pays > qa.cost, "a $1 call fits the spend and pays more than it costs");
ok(!!qa && !!qb && qb.pays > qa.pays, "a less likely box pays more");

// Rounds not open yet give empty columns, not a crash.
const g2 = m.buildRushGrid({ rounds: [{ ...rounds[0]!, p0: 0, probs: [] }], price, rows: 7 });
ok(g2.cells.every((row) => row[0]!.bins === null && row[0]!.chance === 0), "an unopened round has empty boxes");

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
