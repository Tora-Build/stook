// A small check of The Cone's combo quote (lib/comboPath.ts). Run with Node
// 23+ from apps/stook: `node src/lib/comboPath.check.ts`. Not part of the build.
import { register } from "node:module";
import type * as C from "./comboPath";
import type * as G from "./rushGrid";

// comboPath.ts imports "./path" with no extension, as Vite wants; teach Node the ".ts".
register(`data:text/javascript,${encodeURIComponent(`
export async function resolve(s, c, next) {
  if (s.startsWith(".") && !/\\.[cm]?[jt]s$/.test(s)) { try { return await next(s + ".ts", c); } catch {} }
  return next(s, c);
}`)}`);
const cp = (await import(new URL("./comboPath.ts", import.meta.url).href)) as typeof C;
const g = (await import(new URL("./rushGrid.ts", import.meta.url).href)) as typeof G;
const { stook } = await import("@sooth/sdk-solana");
const { Keypair } = await import("@solana/web3.js");

let failed = 0;
const ok = (cond: boolean, what: string) => { if (!cond) { failed++; console.error("FAIL", what); } else console.log("ok  ", what); };
const WAD = 10n ** 18n;

// Ten minutes into a quarter: the next close is 5 min out, four rounds open.
const now = 1_765_000_000 - (1_765_000_000 % 900) + 600;
const next = Math.floor(now / 900) + 1;
const mockCols = [next - 1, next, next + 1, next + 2, next + 3].map((i, n) => {
  const r = g.mockRound(i, now);
  return { round: r as G.RushRound, ladder: null, refs: null, mock: r.quote, held: [], past: n === 0 };
});
const median = (r: G.RushRound) => { let s = 0; for (let i = 0; i < 64; i++) { s += r.probs[i]!; if (s >= 0.5) return g.binMid(r, i); } return r.p0; };
const points = mockCols.filter((c) => !c.past).map((c) => ({ roundIndex: c.round.index, price: median(c.round) }));
const stake = 100n * 10n ** 9n;

// ── practice: the simple safe bound, the smallest chance ────────────────────
{
  const q = cp.quoteCombo(mockCols as any, points, stake, "pretty", { now, ctx: null });
  // The first close is 5 min out, its lock 150 s before: 150 s left, under 210 s, so it drops.
  ok(q.legs[0]!.why === "late" && !q.legs[0]!.included, "a point under 210 s to its lock drops out");
  ok(q.n === 3 && q.open.length === 3, "three points make the combo");
  const minChance = Math.min(...q.legs.filter((l) => l.included).map((l) => l.chance));
  ok(q.refusal === null && q.mult > 1.1 && Math.abs(q.mult - 0.85 / minChance) / q.mult < 0.01, `practice pays 0.85 / smallest chance: ${q.mult.toFixed(3)}x`);
  ok(q.payout === (stake * q.multWad) / WAD && q.receives === q.payout && q.pays === stake, "no coin fee in practice");
  ok(cp.quoteCombo(mockCols as any, points, stake, "pretty", { now: now + 1, ctx: null }).key === q.key, "the key holds while the legs and stake hold");
  const two = cp.quoteCombo(mockCols as any, points, stake, "pretty", { now, ctx: null, dropped: [points[1]!.roundIndex, points[2]!.roundIndex] });
  ok(two.n === 1 && two.refusal === "few", "one point left: too few");
  ok(cp.quoteCombo(mockCols as any, points, 10n ** 6n, "pretty", { now, ctx: null }).refusal === "small", "under 0.01 coin: too small");
  const wide = cp.quoteCombo(mockCols as any, points, stake, 1.6, { now, ctx: null });
  ok(wide.mult < q.mult, "wider points pay less");
}

// ── live: the program's price and caps ──────────────────────────────────────
{
  const vault = Keypair.generate().publicKey, series = Keypair.generate().publicKey;
  const varWad = 9n * 10n ** 14n;
  const liveCols = mockCols.map((c) => {
    const r = c.round, settlesAt = BigInt(r.settlesAt), opensAt = settlesAt - 3600n;
    const o = stook.openingTerms(varWad, settlesAt, opensAt);
    const p0Raw = BigInt(Math.round(r.p0 * 1e8));
    const ladder = {
      opensAt, locksAt: BigInt(r.locksAt), settlesAt, p0: p0Raw, p0Expo: -8, cash: 0n, depositTotal: 0n, curveSeq: 0n,
      feesLp: 0n, feesCreator: 0n, feesProtocol: 0n, basisTotal: 0n, lpPool: 0n, voidLpPot: 0n, voidTraderPot: 0n,
      payout: Array(64).fill(0n), stepBps: o.stepBps, feeBps: 200, index: r.index, openPositions: 0, openTranches: 1, feedId: new Uint8Array(32),
      quoteMint: vault, vault, creator: vault, sponsor: vault, series, b: 1000n * WAD, accFee: 0n, curve: o.curve, status: "open" as const, settledBin: null,
      decimals: 9, varBandsE9: o.varBandsE9, sharedVault: true, authorityBump: 255, thins: false,
    };
    const key = Keypair.generate().publicKey.toBase58();
    const round = { ...r, key, stepBps: o.stepBps, probs: g.probsOf(o.curve) };
    return { round, ladder, refs: null, held: [], past: c.past };
  });
  const pts = liveCols.filter((c) => !c.past).map((c) => ({ roundIndex: c.round.index, price: c.round.p0 }));
  const house = { series, vault, assets: 1_000_000n * 10n ** 9n, inRound: 40_000n * 10n ** 9n, totalShares: 10n ** 15n, peakPrice: 0n, liveRounds: 4 } as any;
  const ctx = { series: { periodSecs: 900, varWad, observations: 40 } as any, house, book: null };
  const fee = { bps: 300, maxFee: 10n ** 30n } as any;
  const q = cp.quoteCombo(liveCols as any, pts, stake, "pretty", { now, ctx, transferFee: fee });
  ok(q.n === 3 && q.refusal === null, `a live 3-point combo is taken: ${q.mult.toFixed(3)}x`);
  ok(q.receives === stook.netOf(q.payout, fee) && q.receives < q.payout, "a win lands after the coin's 3% fee");
  ok(q.pays === stook.grossFor(stake, fee) && q.pays > stake, "the wallet pays the stake plus the coin's fee");
  ok(q.maxStake !== null && q.maxStake > stake && q.room !== null && q.room > 0n, "it names the most the pot takes");
  const full = cp.quoteCombo(liveCols as any, pts, stake, "pretty", { now, ctx: { ...ctx, book: { locked: (house.assets + house.inRound) / 20n } as any }, transferFee: fee });
  ok(full.refusal === "ComboTooBig" && full.cappedBy === "pot", "a full pot refuses");
  ok(cp.comboWhyText(full, (u) => `${u}`) === "The pot is full for combos right now.", "and says so in plain words");
  const big = cp.quoteCombo(liveCols as any, pts, q.maxStake! + 1n, "pretty", { now, ctx, transferFee: fee });
  ok(big.refusal === "ComboTooBig", "one unit over the most refuses");
  ok(/Try up to/.test(cp.comboWhyText(big, (u) => `${u}`) ?? ""), "and names the most");
  ok(cp.comboWhyText({ refusal: "ComboTooBig", cappedBy: "pot", maxStake: 1n, room: 0n }, (u) => `${u}`) === "The pot is full for combos right now.", "a pot with no room names no tiny amount");
  ok(cp.comboMinPayout(q) === (q.payout * 97n) / 100n, "signs for 3% under the quote");
  ok(!cp.comboMoved(q, q) && cp.comboMoved(q, { ...q, multWad: (q.multWad * 96n) / 100n }), "a 4% drop is a move");
}

// No em dashes or cashtags in any sentence.
{
  const all = ["few", "small", "ComboNotPot", "HousePaused", "ComboLegLate", "ComboNotWorth", "ComboTooBig", "MathOverflow", "ComboBadLegs", "ComboWrongAccount"]
    .map((r) => cp.comboWhyText({ refusal: r as any, cappedBy: "one", maxStake: 5n }, (u) => `${u} ZCAT`) ?? "");
  ok(all.every((t) => t.length > 0 && !/—|\$[A-Z]/.test(t) && /\.$/.test(t)), "plain sentences, no em dash, no cashtag");
}

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log("all passed");
