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
const fb = [{ sym: "ZCAT", series: null, anchor: "ZEC", hours: null }];
ok(m.parseConeSeries(undefined, fb) === fb && m.parseConeSeries("", fb) === fb, "no list: the ZCAT table");
ok(m.parseConeSeries("{bad", fb) === fb && m.parseConeSeries('{"sym":"SI"}', fb) === fb, "bad JSON or a non-list: the ZCAT table");
const two = m.parseConeSeries('[{"sym":"zcat","anchor":"ZEC"},{"sym":"SI","series":" Abc ","anchor":"NVDAx"},{"sym":"SI"},{"series":"x"}]', fb);
ok(two.length === 2 && two[0]!.sym === "ZCAT" && two[0]!.series === null && two[1]!.series === "Abc" && two[1]!.anchor === "NVDAx", "two tables, symbols upper case, duplicates and nameless entries skipped");
ok(m.parseConeSeries("[]", fb) === fb, "an empty list: the ZCAT table");

// Hours: "09:30-16:00" parses; always, any, 24/7, empty and bad values are null.
const h = m.parseHours("09:30-16:00");
ok(!!h && h.from === 570 && h.to === 960, "09:30-16:00 parses to 570..960 minutes");
ok(["always", "ANY", "24/7", "", "  ", undefined, 7, "9-16", "16:00-09:30", "09:70-16:00", "09:30-25:00"].every((x) => m.parseHours(x) === null), "always, any, 24/7, empty and bad hours are null");
const withH = m.parseConeSeries('[{"sym":"ZCAT","anchor":"ZEC"},{"sym":"SI","anchor":"NVDAx","hours":"09:30-16:00"},{"sym":"X","hours":"nope"},{"sym":"Y","hours":"24/7"}]', fb);
ok(withH[0]!.hours === null && withH[1]!.hours === "09:30-16:00" && withH[2]!.hours === null && withH[3]!.hours === null, "the SI entry keeps its hours; a bad or 24/7 value is null");
ok(m.hoursText(h!) === "9:30 AM to 4 PM New York, trading days", `hours text: ${m.hoursText(h!)}`);

// New York time. 2026-12-04 is a Friday (EST, UTC-5); 2026-12-05 a Saturday.
const utc = (s: string) => Date.parse(s) / 1000;
const fri10 = utc("2026-12-04T15:00:00Z"); // 10:00 New York
ok(m.newYorkTime(fri10).secs === 10 * 3600, "15:00 UTC in December is 10:00 New York");
ok(m.inHours(h, fri10) && !m.inHours(h, utc("2026-12-04T21:30:00Z")) && !m.inHours(h, utc("2026-12-05T15:00:00Z")), "open Friday 10:00, closed Friday 16:30 and Saturday");
ok(m.nextHoursStart(h, fri10) === null, "no next start while open");
const sat = m.nextHoursStart(h, utc("2026-12-05T15:00:00Z"));
ok(sat === utc("2026-12-07T14:30:00Z"), "Saturday: opens Monday 9:30 New York (14:30 UTC)");
ok(m.nyLabel(sat!) === "Mon 9:30 AM", `label: ${m.nyLabel(sat!)}`);
ok(m.nextHoursStart(h, utc("2026-12-24T22:00:00Z")) === utc("2026-12-28T14:30:00Z"), "Christmas Eve evening: the next open skips Christmas and the weekend");
ok(m.newYorkTime(utc("2026-07-06T13:30:00Z")).secs === 9.5 * 3600, "summer: 13:30 UTC is 9:30 New York (EDT)");
ok(m.roundInHours(h, utc("2026-12-04T14:30:00Z"), utc("2026-12-04T15:30:00Z")) && !m.roundInHours(h, utc("2026-12-04T14:15:00Z"), utc("2026-12-04T15:15:00Z")), "the first round of the day opens at 9:30, not before");
ok(m.roundInHours(h, utc("2026-12-04T20:00:00Z"), utc("2026-12-04T21:00:00Z")) && !m.roundInHours(h, utc("2026-12-04T20:15:00Z"), utc("2026-12-04T21:15:00Z")), "the last round settles at 16:00");
ok(m.roundInHours(null, 0, 1), "no hours: every round runs");
ok(m.nextCallsStart(h, utc("2026-12-04T14:30:00Z")) === null, "9:30 Friday: the 10:30 round takes calls");
ok(m.nextCallsStart(h, utc("2026-12-04T20:57:00Z")) === null, "15:57 Friday: the 16:00 round still takes calls");
ok(m.nextCallsStart(h, utc("2026-12-04T20:58:30Z")) === utc("2026-12-07T14:30:00Z"), "15:58:30 Friday: the last round locked, opens Monday 9:30");
ok(m.nextCallsStart(h, utc("2026-12-05T15:00:00Z")) === utc("2026-12-07T14:30:00Z"), "Saturday: calls start Monday 9:30");
ok(m.nextCallsStart(null, 0) === null, "no hours: always taking calls");

// The daily reset (00:00 UTC): closes in (00:00, 01:10] are not made.
const d0 = utc("2026-12-05T00:00:00Z");
ok(m.drainUntil(d0 - 3600) === null, "23:00 UTC: the next four (to 00:00) are all made");
ok(m.drainUntil(d0 - 2700) === d0 + 3600, "23:15 UTC: 00:15 is cut; the full cone is back at 01:00");
ok(m.drainUntil(d0 + 1800) === d0 + 3600, "00:30 UTC: still short until 01:00");
ok(m.drainUntil(d0 + 3600) === null, "01:00 UTC: the next four (01:15 to 02:00) are all made");

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
