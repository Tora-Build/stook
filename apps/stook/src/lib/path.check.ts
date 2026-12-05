// A small check of The Cone's order (lib/path.ts). The app has no test
// runner, so run it with Node (23+ reads TypeScript): `node src/lib/path.check.ts`
// from apps/stook. It is not part of the build.
import { register } from "node:module";
import type * as P from "./path";
import type * as G from "./rushGrid";

// path.ts imports "./rushGrid" with no extension, as Vite wants; teach Node the ".ts".
register(`data:text/javascript,${encodeURIComponent(`
export async function resolve(s, c, next) {
  if (s.startsWith(".") && !/\\.[cm]?[jt]s$/.test(s)) { try { return await next(s + ".ts", c); } catch {} }
  return next(s, c);
}`)}`);
const p = (await import(new URL("./path.ts", import.meta.url).href)) as typeof P;
const g = (await import(new URL("./rushGrid.ts", import.meta.url).href)) as typeof G;

let failed = 0;
const ok = (cond: boolean, what: string) => { if (!cond) { failed++; console.error("FAIL", what); } else console.log("ok  ", what); };

// Ten minutes into a quarter: the next close is 5 min out, four rounds open.
const now = 1_765_000_000 - (1_765_000_000 % 900) + 600;
const next = Math.floor(now / 900) + 1;
const cols = [next - 1, next, next + 1, next + 2, next + 3].map((i, n) => {
  const r = g.mockRound(i, now);
  return { round: r as G.RushRound, ladder: null, refs: null, mock: r.quote, held: [], past: n === 0 };
});
const median = (r: G.RushRound) => { let s = 0; for (let i = 0; i < 64; i++) { s += r.probs[i]!; if (s >= 0.5) return g.binMid(r, i); } return r.p0; };

// ── bandFor near the median: about 28% / 52% / 77% ─────────────────────────
const far = cols[4]!.round;
const want = { sure: 0.28, pretty: 0.52, unsure: 0.77 } as const;
for (const name of ["sure", "pretty", "unsure"] as const) {
  const b = p.bandFor(far, median(far), name);
  ok(Math.abs(b.chance - want[name]) < 0.06, `${name}: chance ${b.chance.toFixed(3)} near ${want[name]}`);
  ok(b.bins[0] <= b.bins[1] && b.bins[0] >= 0 && b.bins[1] <= 63, `${name}: bins ${b.bins[0]}..${b.bins[1]} in range`);
  ok(b.shape.lo === b.bins[0] && b.shape.hi === b.bins[1] && b.shape.h === 1, `${name}: shape is the band`);
  ok(b.lo < median(far) && median(far) < b.hi, `${name}: edges hold the point`);
}
{
  const a = p.bandFor(far, median(far), "sure"), b = p.bandFor(far, median(far), "unsure");
  ok(b.bins[1] - b.bins[0] > a.bins[1] - a.bins[0], "not sure is wider than sure");
  const t = p.bandFor(far, far.p0 * 10, "sure");
  ok(t.bins[0] === 63 && t.bins[1] === 63 && t.hi === Infinity, "a price far above sits in the top tail");
  ok(p.snapPrice(far, median(far) * 1.0001) === g.binMid(far, p.binOf(far, median(far) * 1.0001)), "snap goes to the bin middle");
  ok(p.cOf(5) === p.SURE_MAX && p.cOf(0) === p.SURE_MIN, "custom c is clamped");
}

// ── splitTotal keeps every unit ─────────────────────────────────────────────
for (const [total, n] of [[10n, 3], [1_000_000_007n, 4], [5n, 4], [0n, 2], [7n, 1]] as const) {
  const s = p.splitTotal(total, n);
  ok(s.length === n && s.reduce((a, b) => a + b, 0n) === total && s.every((x) => x >= 0n), `splitTotal(${total}, ${n}) = ${s.join(" + ")}`);
}
ok(p.splitTotal(9n, 0).length === 0, "splitTotal over no legs is empty");

// ── quotePath ───────────────────────────────────────────────────────────────
const points = cols.filter((c) => !c.past).map((c) => ({ roundIndex: c.round.index, price: median(c.round) }));
const data = { usd: g.MOCK_USD, decimals: g.MOCK_DECIMALS };
const one = p.usdToBase(1, data)!;
ok(one === 500n * 10n ** 9n, "a dollar is 500 mock coins");
ok(p.usdToBase(1, { usd: null, decimals: 9 }) === null, "no usd, no amount");
{
  const t0 = performance.now();
  const q = p.quotePath(cols as any, points, one, "pretty", { now });
  const ms = performance.now() - t0;
  ok(q.legs.length === 4 && q.legs.map((l) => l.roundIndex).join() === points.map((x) => x.roundIndex).join(), "four legs in round order");
  ok(q.open === 4 && q.legs.every((l) => l.included && l.why === null), "all four open legs are included");
  ok(q.legs.every((l) => l.cost > 0n && l.cost <= one && l.cost * 1000n >= one * 999n), "each leg spends its dollar, within 0.1%");
  ok(q.legs.every((l) => l.limit >= l.cost && l.limit <= (l.cost * 10_060n) / 10_000n), "limits sit 0.5% over the cost");
  ok(q.legs.every((l) => l.mult * l.chance > 0.9 && l.mult * l.chance < 1), `pays about 1/chance less the fee: ${q.legs.map((l) => `${l.mult.toFixed(2)}× at ${(l.chance * 100).toFixed(0)}%`).join(", ")}`);
  ok(q.legs.every((l) => l.feeBps >= 200 && l.feeBps <= 500), `fees ${q.legs.map((l) => l.feeBps).join(" ")}`);
  ok(q.legs[0]!.feeBps > 200 && q.legs[3]!.feeBps === 200, "the soonest round is in its fee ramp, the last is not");
  ok(q.spend === one * 4n && q.maxPays === q.legs.reduce((s, l) => s + l.pays, 0n), "sums");
  ok(q.sponsoredLeg === null && p.quotePath(cols as any, points, one, "pretty", { now, sponsorFirst: true }).sponsoredLeg === points[0]!.roundIndex, "the free call covers the first included leg");
  ok(ms < 60, `quoted four legs in ${ms.toFixed(1)} ms`);
  ok(p.moved(q, q).length === 0, "no move against itself");
  const worse = { ...q, legs: q.legs.map((l, k) => (k === 2 ? { ...l, mult: l.mult * 0.9 } : l)) };
  ok(p.moved(q, worse).join() === String(points[2]!.roundIndex), "a 10% drop on one leg is a move");
  const same = p.quotePath(cols as any, points, one, "pretty", { now: now + 1 });
  ok(same.key === q.key, "the key holds while shapes and spends hold");

  const tot = p.quotePath(cols as any, points, 0n, "pretty", { now, total: 10n * one + 3n });
  ok(tot.spend === 10n * one + 3n && tot.legs[3]!.spend === tot.legs[0]!.spend + 3n, "total mode splits, remainder on the last leg");

  const drop = p.quotePath(cols as any, points, one, "pretty", { now, dropped: [points[1]!.roundIndex] });
  ok(drop.open === 3 && drop.legs[1]!.why === "dropped" && !drop.legs[1]!.included, "a dropped point is not placed");
  const tiny = p.quotePath(cols as any, points, 0n, "pretty", { now });
  ok(tiny.open === 0 && tiny.legs.every((l) => l.why === "too-small"), "nothing to spend: too small");
}
{
  // 70 s before the first lock: under 90 s, so not placed.
  const lock0 = cols[1]!.round.locksAt;
  const q = p.quotePath(cols as any, points, one, "pretty", { now: lock0 - 70 });
  ok(q.legs[0]!.state === "locking" && q.legs[0]!.why === "soon" && !q.legs[0]!.included && q.open === 3, "under 90 s to lock: soon");
  const after = p.quotePath(cols as any, points, one, "pretty", { now: lock0 + 10 });
  ok(after.legs[0]!.state === "locked" && after.legs[0]!.why === "locked" && after.open === 3, "past the lock: locked");
  const seeding = cols.map((c, n) => (n === 4 ? { ...c, round: { ...c.round, status: "seeding" as const } } : c));
  const s = p.quotePath(seeding as any, points, one, "pretty", { now });
  ok(s.legs[3]!.state === "seeding" && s.legs[3]!.why === "seeding" && s.open === 3, "a seeding round is not placed");
  const noRound = cols.map((c, n) => (n === 4 ? { ...c, round: { ...c.round, p0: 0, probs: [] }, mock: undefined } : c));
  ok(p.quotePath(noRound as any, points, one, "pretty", { now }).legs[3]!.why === "seeding", "a round not on chain yet is not placed");
}

// ── lines from held calls ───────────────────────────────────────────────────
{
  const held = (key: string, lo: number, paid: bigint) => ({ key, shape: { lo, hi: lo + 2, h: 1 }, shares: 10n, paid });
  const c2 = cols.map((c, n) => ({ ...c, held: n === 1 ? [held("a1", 30, 5n), held("b1", 20, 9n)] : n === 2 ? [held("a2", 31, 5n)] : n === 3 ? [held("b3", 25, 9n), held("a3", 32, 5n)] : [] }));
  const lines = p.linesFromHeld(c2 as any);
  ok(lines.length === 2, "two lines rebuilt");
  ok(lines[0]!.legs.map((l) => l.shape.lo).join() === "20,31,25" && lines[1]!.legs.length === 2, "pairs by spend, then bin");
  ok(p.linesFromHeld(cols as any).length === 0, "no calls, no lines");
}

// ── selling a line: several sales in one transaction ───────────────────────
{
  const q = p.quotePath(cols as any, points, one, "pretty", { now });
  const legs = q.legs.filter((l) => l.included).map((l) => ({ ladder: l.key, terms: cols.find((c) => c.round.key === l.key)!.mock!, shape: l.shape, shares: l.shares }));
  const later = now + 60;
  const plan = p.quoteSells(legs, later);
  ok(plan.legs.length === 4, "sell all: one sale per held point");
  ok(plan.legs.every((l, k) => l.shares === -legs[k]!.shares && l.shares < 0n), "sell all: shares are negative, the whole holding");
  ok(plan.legs.every((l) => l.limit > 0n && l.limit <= l.get && l.limit * 10_000n >= l.get * 9_949n), "sell all: each limit sits 0.5% under what lands");
  ok(plan.get === plan.legs.reduce((s, l) => s + l.get, 0n) && plan.limit === plan.legs.reduce((s, l) => s + l.limit, 0n), "sell all: sums");
  ok(plan.legs.every((l, k) => l.get < q.legs.filter((x) => x.included)[k]!.cost), "sell all: a quick sale returns less than it cost (fees)");
  ok(plan.computeUnits === p.pathComputeUnits(legs.map((l) => l.shape)), "sell all: compute is the trades' sum plus room");
  // Two sales in one round: the second sees the curve the first left, so it gets less than alone.
  const twice = p.quoteSells([legs[0]!, legs[0]!], later), alone = p.quoteSells([legs[0]!], later);
  ok(twice.legs.length === 2 && twice.legs[1]!.get < alone.legs[0]!.get && twice.legs[0]!.get === alone.legs[0]!.get, "sell all: sales in one round chain the curve");
  // A transfer fee: what lands and the limit are both net of it.
  const fee = { bps: 100, maxFee: 10n ** 18n } as any;
  const withFee = p.quoteSells([legs[0]!], later, fee);
  ok(withFee.legs[0]!.get < alone.legs[0]!.get && withFee.legs[0]!.limit <= withFee.legs[0]!.get, "sell all: the coin's transfer fee is taken");
  ok(p.quoteSells([{ ...legs[0]!, shares: 0n }], later).legs.length === 0, "sell all: nothing held, nothing sold");
}

// ── a send whose fate is not known is followed to its end ───────────────────
{
  class Unsure extends Error {}
  const run = async (answers: (string | null | Error)[]) => {
    let calls = 0, told = 0;
    const r = await p.followToEnd({
      follow: async () => { const a = answers[calls++]!; if (a instanceof Error) throw a; return a; },
      unsure: (e) => e instanceof Unsure, onUnsure: () => { told++; }, wait: async () => {},
    }).catch((e: Error) => e);
    return { r, calls, told };
  };
  const a = await run(["sig1"]);
  ok(!(a.r instanceof Error) && a.r.sig === "sig1" && !a.r.doubt && a.told === 0, "lands at once: no doubt, no note");
  const b = await run([new Unsure(), new Unsure(), "sig2"]);
  ok(!(b.r instanceof Error) && b.r.sig === "sig2" && b.r.doubt && b.calls === 3 && b.told === 1, "unsure twice, then it lands: the same bytes followed, one note");
  const c = await run([new Unsure(), null]);
  ok(!(c.r instanceof Error) && c.r.sig === null && c.r.doubt, "unsure, then dead and not there: only now may it be tried again");
  const d = await run([new Unsure(), new Error("transaction failed: x")]);
  ok(d.r instanceof Error && d.r.message.startsWith("transaction failed") && d.told === 1, "a failure that landed ends it");
}

// ── biggestBet: buyFor's share limit, and what it costs ─────────────────────
{
  const terms = cols[1]!.mock!, shape = p.bandFor(cols[1]!.round, median(cols[1]!.round), "pretty").shape;
  const big = p.biggestBet(terms, shape, now);
  ok(!!big && big.shares === p.maxSharesAt(terms, shape, now) && big.cost > 0n, `biggestBet takes maxSharesAt shares (${big?.shares}) for ${big?.cost}`);
  const buy = p.buyFor(terms, shape, big!.cost * 10n, now);
  ok(!!buy && buy.shares <= big!.shares && buy.capped, "buyFor with 10x that budget stops at the same limit");
  ok(p.biggestBet({ ...terms, b: 0n }, shape, now) === null, "no depth, no bet");
}

// ── under 2 points: the sentence fits the cause ─────────────────────────────
{
  const leg = (why: P.LegWhy) => ({ why }) as P.LegQuote;
  ok(/Spend more/.test(p.fewText({ open: 0, legs: [leg("too-small"), leg("too-small")] })), "too small everywhere: asks for more money, not a wait");
  ok(/Only 1 point can be placed/.test(p.fewText({ open: 1, legs: [leg(null), leg("too-small")] })), "one too small: says 1 can be placed");
  ok(p.fewText({ open: 1, legs: [leg(null), leg("locked")] }) === "Only 1 point is still open. Wait for the next round to open.", "one open, one locked: wait");
  ok(!/Only 1/.test(p.fewText({ open: 0, legs: [leg("locked")] })), "none open: never says 1");
  const all = [p.fewText({ open: 0, legs: [] }), p.fewText({ open: 1, legs: [] }), p.fewText({ open: 0, legs: [leg("too-small")] }), p.fewText({ open: 1, legs: [leg("too-small")] })];
  ok(all.every((t) => !/—|\$[A-Z]/.test(t) && /\.$/.test(t)), "plain sentences, no em dash, no cashtag");
}

// ── coinText: never raw base units ──────────────────────────────────────────
{
  ok(p.coinText(2_500_000_000n, { usd: 2, decimals: 9 }) === "$5.00", "dollars when the price is known");
  ok(p.coinText(1_234_567_890_000n, { usd: 1, decimals: 9 }) === "$1,234.57", "big amounts get commas");
  ok(p.coinText(1_250_000_000n, { usd: null, decimals: 9 }, "ZCAT") === "1.25 ZCAT", "coins when the price is not known");
  ok(!/\d{6,}/.test(p.coinText(123_456_789_012n, { usd: null, decimals: 9 })), "no long raw number");
}

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log("all good");
