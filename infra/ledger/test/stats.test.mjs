import { test } from "node:test";
import assert from "node:assert/strict";
import { coinBook } from "../src/coins.mjs";
import { SINCE, buildStats, loadOperators } from "../src/stats.mjs";

const MINT = "So11111111111111111111111111111111111111112", KEY = "55kGEMHJyNbD3qcdonCD8UPTqzM85yg2kr6M5UF5P353";
const coins = coinBook({ ZCAT: MINT });
const P = "P", Q = "Q", BOT = "B", OP = "O";
const rounds = [
  ["OLD", { quoteMint: MINT, settlesAt: SINCE - 50, settled: { bin: 1, time: SINCE - 40 } }],
  ["NEW", { quoteMint: MINT, settlesAt: SINCE + 50, settled: { bin: 1, time: SINCE + 60 } }],
  ["FILLED", { quoteMint: MINT, settlesAt: SINCE + 70, settled: { bin: 1, time: null } }],
  ["VOID", { quoteMint: MINT, settlesAt: SINCE + 50, voided: { time: SINCE + 60 } }],
  ["ELSE", { quoteMint: KEY, settlesAt: SINCE + 999 }],
];
const x = (ladder, kind, time, amountOut = "0", by = null) => ({ ladder, kind, time, amountOut, by, mint: MINT });
const walletRows = new Map([
  [P, [
    x("OLD", "buy", SINCE - 60), x("OLD", "redeem", SINCE + 1, "5"),      // called before, collected after
    x("NEW", "buy", SINCE), x("NEW", "buy", SINCE + 2), x("NEW", "sell", SINCE + 3, "2"),
    x("NEW", "redeem", SINCE + 65, "0"),                                  // a losing call cleared
    x("VOID", "buy", SINCE + 4), x("VOID", "redeem", SINCE + 65, "9"),    // a refund
  ]],
  [Q, [x("OLD", "buy", SINCE - 60), x("OLD", "redeem", SINCE + 5, "5", KEY), x("ELSE", "buy", SINCE - 1), x("OLD", "claim", SINCE + 5, "7")]],
  [BOT, [x("NEW", "buy", SINCE + 1), x("NEW", "redeem", SINCE + 70, "3")]],
  [OP, [x("NEW", "buy", SINCE + 1), x("NEW", "deposit", SINCE + 1)]],
]);
const build = (o = {}) => buildStats({ walletRows, rounds, series: () => null, coins, bots: new Map([[BOT, "sim"], [OP, "sim"]]), operators: new Map([[OP, "keeper"]]), ...o });

test("people, the sim and operators are counted apart, since Dec 1 and all time", () => {
  const { sinceDec1: s, allTime: a, listed } = build();
  const n = (g) => { const { coins: _, ...rest } = g; return rest; };
  assert.deepEqual(n(s.people), { calls: 3, callers: 1, roundsCalled: 2, collects: 1, collectors: 1 });
  assert.deepEqual(n(a.people), { calls: 6, callers: 2, roundsCalled: 4, collects: 1, collectors: 1 });
  assert.deepEqual(n(s.sim), { calls: 1, callers: 1, roundsCalled: 1, collects: 1, collectors: 1 });
  assert.deepEqual(n(s.operators), { calls: 1, callers: 1, roundsCalled: 1, collects: 0, collectors: 0 }, "a wallet on both lists is ours");
  assert.deepEqual(s.rounds, { settled: 2, voided: 1, coins: { ZCAT: { settled: 2, voided: 1 } } });
  assert.deepEqual(a.rounds, { settled: 3, voided: 1, coins: { ZCAT: { settled: 3, voided: 1 } } });
  assert.deepEqual(a.people.coins.OTHER, { calls: 1, callers: 1, roundsCalled: 1, collects: 0, collectors: 0 });
  assert.equal(a.people.coins.ZCAT.calls, 5);
  assert.equal(s.since, SINCE); assert.equal(a.since, null);
  assert.deepEqual(listed, { sim: 2, operators: 1 });
  assert.ok(!JSON.stringify(s).includes(MINT), "no addresses in the answer");
});

test("without both wallet lists there is no answer", () => {
  assert.throws(() => build({ operators: new Map() }), /not loaded/);
  assert.throws(() => build({ bots: new Map() }), /not loaded/);
});

test("LEDGER_OPERATORS: names are optional, a bad entry is refused", () => {
  assert.deepEqual([...loadOperators({ LEDGER_OPERATORS: `keeper:${KEY}, ${MINT}` })], [[KEY, "keeper"], [MINT, "operator"]]);
  assert.equal(loadOperators({}).size, 0);
  assert.throws(() => loadOperators({ LEDGER_OPERATORS: "keeper:nope" }), /not an address/);
});
