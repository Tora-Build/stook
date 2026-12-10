// A small check of a house round's worst and best band (lib/houseRisk.ts).
// Run with Node 23+ from apps/stook: `node src/lib/houseRisk.check.ts`. Not part of the build.
import type * as R from "./houseRisk";
const { backIf, roundRisk } = (await import(new URL("./houseRisk.ts", import.meta.url).href)) as typeof R;

let failed = 0;
const ok = (cond: boolean, what: string) => { if (!cond) { failed++; console.error("FAIL", what); } else console.log("ok  ", what); };
const bins = (f: (k: number) => bigint) => Array.from({ length: 64 }, (_, k) => f(k));

// No calls: the round holds the deposit and owes nobody. Every band gives it back.
const none = roundRisk({ cash: 1_000n, payout: bins(() => 0n), depositTotal: 1_000n }, 10_000n)!;
ok(none.flat && none.worst.result === 0n && none.best.result === 0n && none.worstTies === 64, "no calls -> every band returns the deposit");
ok(none.worstShareOfFund === 0, "no calls -> 0% of the fund at risk");

// Calls on band 40 owe 600; buyers paid 250 into the pool.
const one = roundRisk({ cash: 1_250n, payout: bins((k) => (k === 40 ? 600n : 0n)), depositTotal: 1_000n }, 5_000n)!;
ok(one.worst.bin === 40 && one.worst.back === 650n && one.worst.result === -350n && one.worstTies === 1, `band 40 wins -> back 650, -350 (${one.worst.result})`);
ok(one.best.bin === 0 && one.best.result === 250n && one.bestTies === 63, `the 63 other bands -> +250 (${one.best.result}, ${one.bestTies})`);
ok(one.worstShareOfFund === 0.07, `350 of a 5,000 fund -> 7% (${one.worstShareOfFund})`);
ok(!one.flat, "not flat");

// A tent: the deepest band owes most; the ties are counted.
const tent = roundRisk({ cash: 2_000n, payout: bins((k) => (k >= 30 && k <= 32 ? 1_500n : k === 29 || k === 33 ? 700n : 0n)), depositTotal: 1_000n })!;
ok(tent.worst.bin === 30 && tent.worstTies === 3 && tent.worst.result === -500n, `three bands tie at -500 (${tent.worst.bin}, ${tent.worstTies})`);
ok(tent.worstShareOfFund === null, "no fund given -> no share");

// The cap: a pool can never go below zero, so the loss stops at the deposit.
ok(backIf({ cash: 900n, payout: bins(() => 1_000n), depositTotal: 1_000n }, 5) === 0n, "owed above cash -> back 0, never negative");
const capped = roundRisk({ cash: 1_000n, payout: bins((k) => (k === 63 ? 1_000n : 0n)), depositTotal: 1_000n }, 1_000n)!;
ok(capped.worst.result === -1_000n && capped.worstShareOfFund === 1, "worst = the whole deposit, 100% of a fund that is all in the round");

ok(roundRisk({ cash: 0n, payout: [], depositTotal: 1n }) === null, "no bands -> null");
ok(roundRisk({ cash: 5n, payout: bins(() => 0n), depositTotal: 0n }) === null, "no deposit -> null");

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log("all ok");
