import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import { decodeEvent, EVENT_DISC, parseTransaction } from "../src/decode.mjs";
import { fillHouseRounds, houseRounds, unchecked } from "../src/houseRounds.mjs";
import { b58decode } from "../src/b58.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
const PID = "55kGEMHJyNbD3qcdonCD8UPTqzM85yg2kr6M5UF5P353";

test("a daily house's collect (devnet): what it sent and what came home", () => {
  const p = parseTransaction(fixture("house_collect"));
  assert.equal(p.rows.length, 0, "a collect is no wallet's row");
  const [[ladder, r]] = Object.entries(p.rounds);
  assert.equal(ladder, "HeY4ZpRrDJjqmAcMcVYLAfnNht8Zqxm5yXxyx5VRAMz6");
  assert.deepEqual(r.houseOut, { house: "4KdMR5ZCjkYnQAr4hvuR75sW8VtRzSLV6s89h54pRHqB", sent: "15541555796285", returned: "15624964655953", time: 1796677531, sig: p.sig });
});

test("a pot's collect of one round (devnet)", () => {
  const p = parseTransaction(fixture("house_collect_round"));
  const [[, r]] = Object.entries(p.rounds);
  assert.equal(r.houseOut.house, "CNGq1F9sWbcRb3ALHMYPDksTJjeeyqyv9My2zv9a6xE2");
  assert.equal(r.houseOut.sent, "5740337897327");
  assert.equal(r.houseOut.returned, "5740337897327");
});

test("HouseStarted decodes field by field; a wrong size is refused", () => {
  const house = Buffer.alloc(32, 1), ladder = Buffer.alloc(32, 2);
  const body = Buffer.concat([Buffer.from(EVENT_DISC.HouseStarted, "hex"), house, ladder, Buffer.from([7, 0, 0, 0]), Buffer.from([0x40, 0x42, 0x0f, 0, 0, 0, 0, 0])]);
  const e = decodeEvent(body.toString("base64"));
  assert.equal(e.name, "HouseStarted");
  assert.equal(e.index, 7);
  assert.equal(e.amount, 1_000_000n);
  assert.deepEqual(Buffer.from(b58decode(e.house)), house);
  assert.equal(decodeEvent(Buffer.concat([body, Buffer.from([0])]).toString("base64")), null);
});

const H = "4KdMR5ZCjkYnQAr4hvuR75sW8VtRzSLV6s89h54pRHqB";
const out = (sent, returned, time, extra = {}) => ({ houseOut: { house: H, sent: String(sent), returned: String(returned), time }, ...extra });

test("houseRounds: per round, a running total, won and lost, best and worst by ratio", () => {
  const rounds = [
    ["L3", { index: 3, ...out(1000, 900, 300) }],    // -10%
    ["L1", { index: 1, ...out(1000, 1050, 100) }],   // +5%
    ["L2", { index: 2, ...out(2000, 2060, 200) }],   // +3%, the most in amount, not in ratio
    ["L4", { index: 4, voided: { time: 400 }, ...out(500, 500, 400) }],
    ["other", { houseOut: { house: "someone else", sent: "1", returned: "9", time: 1 } }],
    ["bad", { houseOut: { house: H, sent: "x", returned: "1", time: 1 } }],
    ["none", { index: 9 }],
  ];
  const s = houseRounds(rounds, H, { last: 3 });
  assert.equal(s.count, 4);
  assert.deepEqual([s.won, s.lost, s.voided], [2, 1, 1]);
  assert.deepEqual([s.sent, s.returned, s.net], ["4500", "4510", "10"]);
  assert.equal(s.ratio, 0.002222);
  assert.equal(s.best.ladder, "L1");
  assert.equal(s.best.ratio, 0.05);
  assert.equal(s.worst.ladder, "L3");
  assert.equal(s.worst.ratio, -0.1);
  assert.deepEqual(s.last.map((r) => [r.ladder, r.net, r.total]), [["L2", "60", "110"], ["L3", "-100", "10"], ["L4", "0", "10"]]);
});

test("houseRounds: none yet", () => {
  const s = houseRounds([], H);
  assert.deepEqual([s.count, s.net, s.ratio, s.best, s.worst, s.last.length], [0, "0", null, null, null, 0]);
});

test("unchecked: finished an hour ago, of a house's series, not read and not checked", () => {
  const houseOf = new Map([["S", H]]);
  const now = 10_000;
  const rounds = [
    ["a", { series: "S", settled: { time: now - 4000 } }],
    ["b", { series: "S", settled: { time: now - 100 } }],             // too fresh
    ["c", { series: "S", settled: { time: now - 4000 }, houseChecked: 1 }],
    ["d", { series: "S", settled: { time: now - 4000 }, ...out(1, 1, 1) }],
    ["e", { series: "T", settled: { time: now - 4000 } }],            // no house
    ["f", { series: "S" }],                                           // not finished
    ["g", { series: "S", voided: { time: null }, settlesAt: now - 5000 }],
  ];
  assert.deepEqual(unchecked(rounds, houseOf, now), [["a", H, 0], ["g", H, 0]]);
});

test("fillHouseRounds reads the tranche's transactions, marks what it read, retries what it could not", async () => {
  const S = "Ek3x8n5W2yQExes1AUEyRsgXFnE7CKGMNgZYifzZoe9z";
  const L1 = "HeY4ZpRrDJjqmAcMcVYLAfnNht8Zqxm5yXxyx5VRAMz6", L2 = "3E6k5h7yjWzNmLgGQqgjcFB48YuMunEhr2xy8QPVR6SQ";
  const facts = new Map([[L1, { series: S, settled: { time: 1 } }], [L2, { series: S, settled: { time: 1 } }]]);
  const store = { rounds: () => [...facts], apply: (p) => { for (const [k, v] of Object.entries(p.rounds ?? {})) facts.set(k, { ...facts.get(k), ...v }); } };
  const t1 = stook.deriveLadderTranche(new PublicKey(L1), new PublicKey(H), 0, new PublicKey(PID)).toBase58();
  const asked = [];
  const rpc = { call: async (m, [addr]) => { asked.push(addr); return addr === t1 ? [{ signature: "s1", err: null }, { signature: "bad", err: {} }] : [{ signature: "late", err: null }]; } };
  const took = [];
  const take = async (sig) => { took.push(sig); return sig !== "late"; };
  const r = await fillHouseRounds({ store, rpc, programId: PID, houseOf: new Map([[S, H]]), take, now: 10_000 });
  assert.deepEqual(r, { checked: 1, left: 1 });
  assert.equal(asked[0], t1);
  assert.deepEqual(took, ["s1", "late"], "a failed transaction is not read");
  assert.equal(facts.get(L1).houseChecked, 10_000);
  assert.equal(facts.get(L2).houseChecked, undefined, "not served yet: asked again next run");
});

test("a round whose transactions stay unserved is given up after MAX_TRIES runs, so the catch-up can finish", async () => {
  const { MAX_TRIES } = await import("../src/houseRounds.mjs");
  const X = "So11111111111111111111111111111111111111112", rounds = new Map([[X, { series: "S", settled: { time: 1 } }]]);
  const store = { rounds: () => rounds, apply: ({ rounds: u }) => { for (const [k, v] of Object.entries(u)) rounds.set(k, { ...rounds.get(k), ...v }); } };
  const rpc = { call: async () => [{ signature: "sig", err: null }] };
  const args = { store, rpc, programId: "55kGEMHJyNbD3qcdonCD8UPTqzM85yg2kr6M5UF5P353", houseOf: new Map([["S", "11111111111111111111111111111111"]]), take: async () => false, now: 10_000 };
  let r;
  for (let i = 0; i < MAX_TRIES; i++) r = await fillHouseRounds(args);
  assert.equal(r.left, 0);
  assert.equal(rounds.get(X).houseMissed, true);
});
