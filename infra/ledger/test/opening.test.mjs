import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { stook } from "@sooth/sdk-solana";
import { EVENT_DISC, PROGRAM_ID } from "../src/decode.mjs";
import { b58decode, b58encode } from "../src/b58.mjs";
import { bell, fillOpenings, openingFacts, openingOf, readOpening, solveWidth, wantsOpening } from "../src/opening.mjs";

const key = (n) => b58encode(createHash("sha256").update(`key${n}`).digest());
const LADDER = key(1), OTHER = key(2), USER = key(3), HOUSE = key(4), SERIES = key(5);

const SIZES = { pk: 32, u8: 1, u16: 2, i32: 4, u32: 4, i64: 8, u64: 8, u128: 16 };
function bytes(parts) {
  return Buffer.concat(parts.map(([t, v]) => {
    const b = Buffer.alloc(SIZES[t]);
    if (t === "pk") Buffer.from(b58decode(v)).copy(b);
    else if (t === "u8") b.writeUInt8(v);
    else if (t === "u16") b.writeUInt16LE(v);
    else if (t === "i32") b.writeInt32LE(v);
    else if (t === "u32") b.writeUInt32LE(v);
    else if (t === "i64") b.writeBigInt64LE(BigInt(v));
    else if (t === "u64") b.writeBigUInt64LE(BigInt(v));
    else if (t === "u128") { b.writeBigUInt64LE(BigInt(v) & (2n ** 64n - 1n)); b.writeBigUInt64LE(BigInt(v) >> 64n, 8); }
    return b;
  }));
}
const data = (name, parts) => `Program data: ${Buffer.concat([Buffer.from(EVENT_DISC[name], "hex"), bytes(parts)]).toString("base64")}`;
const tx = (lines, err = null) => ({ meta: { err, logMessages: [`Program ${PROGRAM_ID} invoke [1]`, ...lines, `Program ${PROGRAM_ID} success`] } });

const created = (seed, ladder = LADDER) => data("LadderCreated", [["pk", ladder], ["pk", USER], ["pk", SERIES], ["u32", 7], ["i64", 1], ["i64", 2], ["i64", 3], ["u64", seed]]);
const joined = (deposit, b = 0n, ladder = LADDER) => data("LadderLpJoined", [["pk", ladder], ["pk", USER], ["u8", 1], ["u64", deposit], ["u128", b], ["u64", 0]]);
const houseStarted = (amount) => data("HouseStarted", [["pk", HOUSE], ["pk", LADDER], ["u32", 7], ["u64", amount]]);
const opened = (b, ladder = LADDER) => data("LadderOpened", [["pk", ladder], ["i64", 6_500_000], ["i32", -2], ["u128", b], ["u16", 41]]);
/** The depth `ladder_open` gives `deposit` on a bell of width `e9`. */
const depth = (e9, deposit, decimals = 6) => stook.liquidityForDeposit(bell(e9), deposit, decimals);

test("the width is found again, to the unit, from the depth it gave", () => {
  for (const [e9, deposit, decimals] of [[16_000_000_000n, 1_000_000_000n, 6], [15_234_567_891n, 500_000_000_000n, 9], [250_000_000n, 2_000_000n, 6], [90_000_000_000n, 10_000_000n, 6]]) {
    const w = solveWidth({ b: depth(e9, deposit, decimals), deposit, decimals });
    assert.equal(w.varBandsE9, String(e9));
    assert.equal(w.matches, 1);
  }
});

test("a depth no width gives is not pinned", () => {
  const b = depth(16_000_000_000n, 1_000_000_000n);
  assert.equal(solveWidth({ b: b + 1n, deposit: 1_000_000_000n, decimals: 6 }), null);
  assert.equal(solveWidth({ b: 0n, deposit: 1_000_000_000n, decimals: 6 }), null);
});

test("a round's deposits before the open are added up; later ones and other rounds' are not", () => {
  const e9 = 17_500_000_000n, total = 1_500_000_000n;
  const txs = [
    tx([created(1_000_000_000n), created(9n, OTHER)]),
    tx([joined(400_000_000n)]),
    tx([joined(999n)], { InstructionError: [0, "x"] }),   // failed: changed nothing
    tx([joined(100_000_000n), opened(depth(e9, total))]),
    tx([joined(777n, 5n)]),                                 // after the open
  ];
  const f = openingFacts(LADDER, txs);
  assert.deepEqual(f, { deposit: total, b: depth(e9, total), stepBps: 41 });
  const o = openingOf(f, 6);
  assert.equal(o.varBandsE9, String(e9));
  assert.equal(o.deposit, String(total));
  assert.equal(o.decimals, 6);
});

test("a house round's deposit is its HouseStarted amount; unknown decimals are tried", () => {
  const e9 = 14_000_000_000n, amount = 1_000_000_000_000n;
  const f = openingFacts(LADDER, [tx([houseStarted(amount)]), tx([opened(depth(e9, amount, 9))])]);
  assert.equal(f.deposit, amount);
  const o = openingOf(f, null);
  assert.equal(o.varBandsE9, String(e9));
  assert.equal(o.decimals, 9);
});

test("what cannot be read is said, not guessed", () => {
  assert.deepEqual(openingFacts(LADDER, [tx([created(5n)])]), { fail: "open unreadable" });
  assert.deepEqual(openingFacts(LADDER, [tx([opened(5n)])]), { fail: "start unreadable" });
  assert.deepEqual(openingFacts(LADDER, [tx([created(5n), joined(5n, 3n)]), tx([opened(5n)])]), { fail: "funded under the earlier rule" });
  assert.deepEqual(openingOf(openingFacts(LADDER, [tx([created(1_000_000n)]), tx([opened(12345n)])]), 6), { fail: "no width gives the opening depth" });
});

function fakeRpc(txs, sigs) {
  const calls = [];
  return {
    calls,
    call: async (method, params) => {
      calls.push([method, params[0], params[1]?.before ?? null]);
      if (method === "getSignaturesForAddress") return sigs(params[1]?.before);
      if (method === "getTransaction") { if (!(params[0] in txs)) throw new Error("down"); return txs[params[0]]; }
      throw new Error(method);
    },
  };
}

test("readOpening reads the transactions before the open, oldest first, then the open", async () => {
  const e9 = 16_000_000_000n;
  const txs = { A: tx([created(1_000_000_000n)]), B: tx([joined(500_000_000n)]), O: tx([opened(depth(e9, 1_500_000_000n))]) };
  const rpc = fakeRpc(txs, () => [{ signature: "B", err: null }, { signature: "X", err: { e: 1 } }, { signature: "A", err: null }]);
  const o = await readOpening({ rpc, ladder: LADDER, openedSig: "O", decimals: 6 });
  assert.equal(o.varBandsE9, String(e9));
  assert.deepEqual(rpc.calls.map((c) => c.slice(0, 2)), [["getSignaturesForAddress", LADDER], ["getTransaction", "A"], ["getTransaction", "B"], ["getTransaction", "O"]]);
  assert.equal(rpc.calls[0][2], "O");
});

test("without the open's signature, every signature is walked until the open", async () => {
  const e9 = 16_000_000_000n;
  const txs = { A: tx([created(1_000_000_000n)]), O: tx([opened(depth(e9, 1_000_000_000n))]) };
  const rpc = fakeRpc(txs, () => [{ signature: "T", err: null }, { signature: "O", err: null }, { signature: "A", err: null }]);
  const o = await readOpening({ rpc, ladder: LADDER, decimals: 6 });
  assert.equal(o.varBandsE9, String(e9));
  assert.ok(!rpc.calls.some((c) => c[1] === "T"), "nothing after the open is read");
});

test("fillOpenings writes settled rounds only, newest first, and stops at an RPC failure", async () => {
  const L1 = key(11), L2 = key(12);
  const e9 = 16_000_000_000n;
  const rounds = new Map([
    [L1, { settled: { bin: 30 }, p0: "1", settlesAt: 100, openedSig: "O1", decimals: 6 }],
    [L2, { settled: { bin: 30 }, p0: "1", settlesAt: 200, openedSig: "O2", decimals: 6 }],
    [key(13), { voided: {}, p0: "1", settlesAt: 300 }],
    [key(14), { settled: { bin: 1 }, p0: "1", settlesAt: 400, opening: { varBandsE9: "1" } }],
  ]);
  const store = { rounds: () => [...rounds], apply: ({ rounds: r }) => { for (const [k, v] of Object.entries(r)) rounds.set(k, { ...rounds.get(k), ...v }); } };
  // L2 reads; L1's open is not served: the pass stops there
  const lad = (l) => (l === L2 ? [{ signature: "A2", err: null }] : [{ signature: "A1", err: null }]);
  const txs = { A2: tx([created(1_000_000_000n, L2)]), O2: tx([opened(depth(e9, 1_000_000_000n), L2)]), A1: tx([created(1_000_000_000n, L1)]) };
  const calls = [];
  const rpc = { call: async (m, p) => { calls.push(p[0]); if (m === "getSignaturesForAddress") return lad(p[0]); if (!(p[0] in txs)) throw new Error("down"); return txs[p[0]]; } };
  assert.ok(wantsOpening(rounds.get(L1)) && !wantsOpening(rounds.get(key(13))) && !wantsOpening(rounds.get(key(14))));
  assert.equal(await fillOpenings({ store, rpc }), 1);
  assert.equal(rounds.get(L2).opening.varBandsE9, String(e9));
  assert.equal(rounds.get(L1).opening, undefined, "tried again next pass");
  assert.equal(calls[0], L2, "newest first");
});

test("a failed opening read is tried again after a day, at most 3 times; the earlier-rule answer is final", async () => {
  const { wantsOpening } = await import("../src/opening.mjs");
  const base = { settled: { bin: 3 }, p0: "1", voided: false };
  const day = 86_400_000, t = 10 * day;
  assert.equal(wantsOpening({ ...base }, t), true);
  assert.equal(wantsOpening({ ...base, opening: { b: "1" } }, t), false);
  assert.equal(wantsOpening({ ...base, opening: { fail: "open unreadable", failedAt: t - 1000, tries: 1 } }, t), false);
  assert.equal(wantsOpening({ ...base, opening: { fail: "open unreadable", failedAt: t - day, tries: 1 } }, t), true);
  assert.equal(wantsOpening({ ...base, opening: { fail: "open unreadable", failedAt: t - day, tries: 3 } }, t), false);
  assert.equal(wantsOpening({ ...base, opening: { fail: "funded under the earlier rule", failedAt: 0 } }, t), false);
  assert.equal(wantsOpening({ ...base, opening: { fail: "open unreadable" } }, t), true); // a fail stored before this rule: tried again
});
