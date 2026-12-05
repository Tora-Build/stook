// A small check of the past return (lib/apr.ts). Run with Node 23+ from
// apps/stook: `node src/lib/apr.check.ts`. Not part of the build.
import type * as A from "./apr";
const { pastReturn, rateText } = (await import(new URL("./apr.ts", import.meta.url).href)) as typeof A;

let failed = 0;
const ok = (cond: boolean, what: string) => { if (!cond) { failed++; console.error("FAIL", what); } else console.log("ok  ", what); };
const near = (a: number | undefined, b: number, tol = 0.005) => a !== undefined && Math.abs(a - b) <= tol;
const P = 1_000_000_000_000n;   // the SDK's PRICE_SCALE
const at = (day: number, price: bigint | string | number) => ({ day, sharePrice: price });
const days = (n: number, f: (i: number) => bigint) => Array.from({ length: n }, (_, i) => at(20_000 + i, f(i)));

ok(pastReturn([]) === null, "no rows -> null");
ok(pastReturn(days(7, () => P)) === null, "6 days apart (7 rows) -> null");
ok(pastReturn([at(20_000, P), at(20_005, P + P / 100n)]) === null, "5 days -> null");
const flat = pastReturn(days(8, () => P));
ok(flat?.rate === 0 && flat.days === 7 && flat.window === 7, `flat over 7 days -> 0 (${flat?.rate})`);
const up = pastReturn([at(20_000, P), at(20_007, P + P / 100n)]);
ok(near(up?.rate, 0.68), `+1% in 7 days -> about 68% a year (${up?.rate.toFixed(4)})`);
ok(rateText(up!.rate) === "+68.0%", `shown as +68.0% (${rateText(up!.rate)})`);
const down = pastReturn([at(20_000, P), at(20_007, P - P / 100n)]);
ok(near(down?.rate, -0.4077), `-1% in 7 days -> about -40.8% a year (${down?.rate.toFixed(4)})`);
ok(rateText(down!.rate) === "−40.8%", `shown as −40.8% (${rateText(down!.rate)})`);
const wiped = pastReturn([at(20_000, P), at(20_007, P / 2n)]);
ok(!!wiped && wiped.rate < -0.99 && wiped.rate > -1, `-50% in 7 days -> near -100%, never below (${wiped?.rate})`);
// 30 days when rows go back that far: a slow +1% over 30 days, a jump in the last week ignored for the window.
const month = days(31, (i) => (i < 24 ? P : P + P / 100n));
const m = pastReturn(month);
ok(m?.window === 30 && m.days === 30 && near(m.rate, Math.pow(1.01, 365 / 30) - 1, 0.001), `30 days of rows -> the 30 day window (${m?.rate.toFixed(4)})`);
// A gap: the base is the newest row at least 7 days back.
const gap = pastReturn([at(20_000, P), at(20_002, P), at(20_010, P + P / 100n)]);
ok(gap?.days === 8, `a gap measures from the newest row 7+ days back (${gap?.days} days)`);
ok(pastReturn([at(20_007, P + P / 100n), at(20_000, P)])?.days === 7, "rows in any order");
ok(pastReturn([at(20_000, "0"), at(20_007, P)]) === null, "a zero share value is skipped");
ok(rateText(150) === "over 1,000%" && rateText(0.0001) === "0%", "huge and tiny rates read plainly");

if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
console.log("\nall ok");
