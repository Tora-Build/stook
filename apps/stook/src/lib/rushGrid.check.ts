// A small check of the 15-minute round helpers. The app has no test runner, so
// run it with Node (23+ reads TypeScript): `node src/lib/rushGrid.check.ts`
// from apps/stook. It is not part of the build.
import type * as G from "./rushGrid";

const m = (await import(new URL("./rushGrid.ts", import.meta.url).href)) as typeof G;
let failed = 0;
const ok = (cond: boolean, what: string) => { if (!cond) { failed++; console.error("FAIL", what); } else console.log("ok  ", what); };
const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) <= eps;

const now = 1_765_000_000 - (1_765_000_000 % 900) + 400;
const next = Math.floor(now / 900) + 1;
const rounds = [0, 1, 2, 3].map((k) => m.mockRound(next + k, now));

rounds.forEach((r, c) => {
  const sum = r.probs.reduce((a, p) => a + p, 0);
  ok(r.probs.length === 64 && near(sum, 1, 1e-6), `round ${c}: 64 chances that add to 1 (${sum.toFixed(8)})`);
  ok(r.status === "open" && r.p0 > 0, `round ${c}: open with a price`);
  // Bin middles rise with the bin, and each sits inside its own range.
  ok(Array.from({ length: 63 }, (_, i) => m.binMid(r, i + 1) > m.binMid(r, i)).every(Boolean), `round ${c}: bin middles rise`);
  const [lo, hi] = m.binsRange(r, 20, 20), mid = m.binMid(r, 20);
  ok(lo < mid && mid < hi, `round ${c}: bin 20's middle is inside its range`);
  const [a] = m.binsRange(r, 0, 5), [, b] = m.binsRange(r, 60, 63);
  ok(a === -Infinity && b === Infinity, `round ${c}: the tails are open ended`);
});

// The soonest close is surest: its spread is narrower than the last round's.
ok(m.spreadUsd(rounds[0]!) < m.spreadUsd(rounds[3]!), `soonest round is surest (${m.spreadUsd(rounds[0]!).toFixed(2)} < ${m.spreadUsd(rounds[3]!).toFixed(2)})`);

// A $1 spend on the likeliest bin of the soonest round pays more than it costs, and a long shot pays more.
const usd1 = BigInt(Math.round(1 / m.MOCK_USD)) * 10n ** 9n;
const r0 = rounds[0]!;
const top = r0.probs.indexOf(Math.max(...r0.probs));
const qa = m.quoteSpend(r0.quote, { lo: top, hi: top, h: 1 }, usd1, now);
const qb = m.quoteSpend(r0.quote, { lo: top + 4, hi: top + 4, h: 1 }, usd1, now);
ok(!!qa && qa.cost <= usd1 && qa.pays > qa.cost, "a $1 call fits the spend and pays more than it costs");
ok(!!qa && !!qb && qb.pays > qa.pays, "a less likely bin pays more");

// The Cone's tables from VITE_CONE_SERIES.
const fb = [{ sym: "ZCAT", series: null, anchor: "ZEC" }];
ok(m.parseConeSeries(undefined, fb) === fb && m.parseConeSeries("", fb) === fb, "no list: the ZCAT table");
ok(m.parseConeSeries("{bad", fb) === fb && m.parseConeSeries('{"sym":"SI"}', fb) === fb, "bad JSON or a non-list: the ZCAT table");
const two = m.parseConeSeries('[{"sym":"zcat","anchor":"ZEC"},{"sym":"SI","series":" Abc ","anchor":"NVDAx"},{"sym":"SI"},{"series":"x"}]', fb);
ok(two.length === 2 && two[0]!.sym === "ZCAT" && two[0]!.series === null && two[1]!.series === "Abc" && two[1]!.anchor === "NVDAx", "two tables, symbols upper case, duplicates and nameless entries skipped");
ok(m.parseConeSeries("[]", fb) === fb, "an empty list: the ZCAT table");

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
