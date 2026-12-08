import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { stook } from "@sooth/sdk-solana";
import {
  DEVNET_GENESIS, buildPayout, checkSending, comboConfig, decide, evaluate, findLines, grossUp,
  makeCombo, memoOf, mintInfo, openBook, paidMemos, toBase, used,
} from "../src/combo.mjs";
import { idOf } from "../src/lines.mjs";

const S = "Ek3x8n5W2yQExes1AUEyRsgXFnE7CKGMNgZYifzZoe9z";
const A = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", B = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const TEAM = "BPFLoaderUpgradeab1e11111111111111111111111";
const MINT = "So11111111111111111111111111111111111111112";
const T0 = 1_796_400_000, DEC = 6, ONE = 1_000_000n;
const tmp = () => mkdtempSync(join(tmpdir(), "combo-"));

/** Four rounds in a row of series S, settled on bins; `voided` marks a void leg. */
function roundsOf(bins, { series = S, start = 10, voided = -1, settled = true } = {}) {
  return bins.map((bin, i) => [`L${series.slice(0, 2)}${start + i}`, {
    series, index: start + i, settlesAt: T0 + 900 * (start + i - 9), decimals: DEC, quoteMint: MINT,
    ...(i === voided ? { voided: { time: T0 + 900 * (start + i - 9) + 5, sig: "v" } } : settled ? { settled: { bin, price: "1", expo: 0, time: T0 + 900 * (start + i - 9) + 5, sig: "s" } } : {}),
  }]);
}
let k = 0;
/** A leg: `shares` pay 1 base unit each if the bin is in [lo, hi]; cost = chance x shares, plus a 1% fee,
 *  and what left the wallet (amountIn) gross of the coin's transfer fee `tf`, as decode.mjs reads it. */
const leg = (sig, wallet, ladder, lo, hi, { shares = 10n * ONE, chance = 0.4, tf } = {}) => {
  const amount = BigInt(Math.round(Number(shares) * chance)), fee = amount / 100n;
  return { sig, ix: 0, sub: k++, slot: 1, time: T0 + 10, wallet, ladder, kind: "buy", lo, hi, h: 1, shares: String(shares), amountIn: String(stook.grossFor(amount + fee, tf)), fee: String(fee) };
};
/** A line of 4 legs at bins [30,30], each hit when its round settles on 30. */
function setup(bins, opts = {}) {
  const rounds = roundsOf(bins, opts);
  const rows = rounds.map(([l]) => leg(opts.sig ?? "sigA", opts.wallet ?? A, l, 30, 30, opts));
  const byLadder = new Map(rounds.map(([l]) => [l, rows.filter((x) => x.ladder === l)]));
  return { rounds, rows, rowsOf: (l) => byLadder.get(l) ?? [], lines: findLines({ rounds, rowsOf: (l) => byLadder.get(l) ?? [], since: T0 }) };
}
const cfg = comboConfig({ COMBO: "1" });
const ctx = { cfg, excluded: () => false, usdOf: () => 1 };

test("rules from env: defaults, caps per series, bad values throw", () => {
  assert.deepEqual([cfg.pct4, cfg.pct3, cfg.minLegUsd, cfg.maxChance, cfg.dayCap, cfg.walletDayCap], [100, 20, 1, 0.6, "20000", "5000"]);
  assert.equal(comboConfig({}).enabled, false, "off unless COMBO=1");
  assert.equal(comboConfig({ COMBO: "true" }).enabled, false);
  assert.equal(comboConfig({ COMBO_CAPS: JSON.stringify({ [S]: "300" }) }).caps[S], "300");
  assert.throws(() => comboConfig({ COMBO_CAPS: "{bad" }));
  assert.throws(() => comboConfig({ COMBO_CAPS: JSON.stringify({ nope: "1" }) }));
  assert.throws(() => comboConfig({ COMBO_MAX_CHANCE: "2" }));
  assert.throws(() => comboConfig({ COMBO_ALLOW: "team1" }));
  assert.equal(toBase("20000", 6), 20_000_000_000n);
  assert.equal(toBase("1.5", 6), 1_500_000n);
});

test("profit math: 4 of 4 pays 100% of the profit, 3 of 4 pays 20%, 2 of 4 nothing", () => {
  // each leg: 10 coins of shares at 40%: costs 4.04 (the fee in), pays 10 on a hit
  const four = evaluate(setup([30, 30, 30, 30]).lines[0], ctx);
  assert.equal(four.hits, 4);
  assert.equal(four.cost, String(4n * 4_040_000n));
  assert.equal(four.payout, String(40n * ONE));
  assert.equal(four.profit, String(40n * ONE - 16_160_000n));
  assert.equal(four.bonus, four.profit);
  assert.equal(four.status, "due");
  assert.equal(four.lineId, idOf("sigA"));

  const three = evaluate(setup([30, 30, 30, 1]).lines[0], ctx);
  assert.equal(three.hits, 3);
  assert.equal(three.profit, String(30n * ONE - 16_160_000n));
  assert.equal(three.bonus, String(((30n * ONE - 16_160_000n) * 20n) / 100n));

  const two = evaluate(setup([30, 30, 1, 1]).lines[0], ctx);
  assert.deepEqual([two.hits, two.bonus, two.status], [2, "0", "no bonus"]);
});

test("3 of 4 with no profit gets no bonus", () => {
  // the missed leg was big: 100 coins of shares at 60% cost 60.6, so 30 back is a loss
  const s = setup([30, 30, 30, 1]);
  Object.assign(s.lines[0].legs[3].rows[0], leg("sigA", A, s.rounds[3][0], 30, 30, { shares: 100n * ONE, chance: 0.6 }));
  const r = evaluate(s.lines[0], ctx);
  assert.ok(BigInt(r.profit) < 0n);
  assert.deepEqual([r.hits, r.bonus, r.status], [3, "0", "no bonus"]);
});

test("who qualifies: exactly 4 legs in a row, min size, max chance, no void, no sold leg", () => {
  // still running: no answer yet
  assert.equal(evaluate(setup([30, 30, 30, 30], { settled: false }).lines[0], ctx), null);
  // a 2-leg line is not a combo, nothing recorded
  const s = setup([30, 30, 30, 30]);
  const two = findLines({ rounds: s.rounds.slice(0, 2), rowsOf: s.rowsOf, since: T0 })[0];
  assert.deepEqual(evaluate(two, ctx), { skip: true });
  // a void leg
  assert.equal(evaluate(setup([30, 30, 30, 30], { voided: 2 }).lines[0], ctx).reason, "a leg was void");
  // chance over 60%: a sure thing
  assert.match(evaluate(setup([30, 30, 30, 30], { chance: 0.7 }).lines[0], ctx).reason, /chance was over 60%/);
  // a leg under $1: 10 shares of 1e-6 cost almost nothing
  assert.match(evaluate(setup([30, 30, 30, 30], { shares: 10n }).lines[0], ctx).reason, /under \$1/);
  // no price yet: ask again later
  assert.equal(evaluate(setup([30, 30, 30, 30]).lines[0], { ...ctx, usdOf: () => null }), null);
  // rounds not in a row
  const gap = setup([30, 30, 30, 30]);
  gap.lines[0].legs[3].round = { ...gap.lines[0].legs[3].round, index: 20 };
  assert.equal(evaluate(gap.lines[0], ctx).reason, "rounds not in a row");
  // a leg sold before the close
  const sold = setup([30, 30, 30, 30]);
  sold.lines[0].legs[1].sells = [{ kind: "sell", time: T0 + 100 }];
  assert.equal(evaluate(sold.lines[0], ctx).reason, "a leg was sold before the close");
  // another wallet's row in the same sig is not part of the line
  const mixed = setup([30, 30, 30, 30]);
  const extra = { ...mixed.rows[0], wallet: B, sub: 999 };
  const lines = findLines({ rounds: mixed.rounds, rowsOf: (l) => [...mixed.rowsOf(l), ...(l === extra.ladder ? [extra] : [])], since: T0 });
  assert.equal(lines.length, 1); assert.equal(lines[0].owner, A);
  // placed before the combo began: not a line at all
  assert.equal(findLines({ rounds: mixed.rounds, rowsOf: mixed.rowsOf, since: T0 + 11 }).length, 0);
});

test("team wallets are left out unless on the allow list", () => {
  const ops = new Map([[TEAM, "team1"], [A, "odds"]]);
  const team = setup([30, 30, 30, 30], { wallet: TEAM, sig: "t" }).lines[0];
  const dir = tmp();
  try {
    const mk = (env) => makeCombo({ env: { COMBO: "1", ...env }, dir, rpc: {}, store: {}, usdOf: () => 1, operators: () => ops, keypair: Keypair.generate() });
    // reach into the rule through decide, the way run() does
    const c = comboConfig({ COMBO: "1" }), allowed = comboConfig({ COMBO: "1", COMBO_ALLOW: TEAM });
    const ex = (k) => (w) => !k.allow.has(w) && ops.has(w);
    assert.equal(evaluate(team, { ...ctx, excluded: ex(c) }).reason, "team wallet");
    assert.equal(evaluate(team, { ...ctx, cfg: allowed, excluded: ex(allowed) }).status, "due");
    assert.equal(mk({}).health().enabled, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("caps: per coin per day, per wallet per day, first come by settle time; one bonus per line", () => {
  const dir = tmp();
  try {
    const book = openBook(dir);
    // each line's bonus is 23.84 coins; a coin cap of 50 fits 2, a wallet cap of 30 fits 1 per wallet
    const c = comboConfig({ COMBO: "1", COMBO_CAPS: JSON.stringify({ [S]: "50" }), COMBO_WALLET_DAY_CAP: "30" });
    const a1 = setup([30, 30, 30, 30], { sig: "a1", wallet: A }).lines[0];
    const a2 = setup([30, 30, 30, 30], { sig: "a2", wallet: A, start: 14 }).lines[0];
    const b1 = setup([30, 30, 30, 30], { sig: "b1", wallet: B, start: 18 }).lines[0];
    const b2 = setup([30, 30, 30, 30], { sig: "b2", wallet: B, start: 22 }).lines[0];
    assert.equal(decide({ book, lines: [b2, b1, a2, a1], cfg: c, excluded: () => false, usdOf: () => 1 }), 4);
    const st = (s) => book.get(idOf(s)).status;
    assert.deepEqual(["a1", "a2", "b1", "b2"].map(st), ["due", "cap reached", "due", "cap reached"]);
    assert.match(book.get(idOf("a2")).reason, /wallet/);
    assert.match(book.get(idOf("b2")).reason, /coin/);
    const day = book.get(idOf("a1")).day;
    assert.equal(used(book.rows(), { series: S, day }).all, 2n * 23_840_000n);
    // a row in the book is never decided again
    assert.equal(decide({ book, lines: [a1, a2], cfg: c, excluded: () => false, usdOf: () => 1 }), 0);
    // and the book reads back from disk
    assert.equal(openBook(dir).get(idOf("a1")).status, "due");
    // a broken book stops payouts instead of starting empty
    writeFileSync(join(dir, "combo.json"), "{oops");
    assert.throws(() => openBook(dir));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A Token-2022 mint with a transfer fee, as classifyMint reads it. */
function feeMint(bps, maxFee, decimals = DEC) {
  const b = Buffer.alloc(166 + 4 + 108);
  b[44] = decimals; b[45] = 1; b[165] = 1;
  b.writeUInt16LE(1, 166); b.writeUInt16LE(108, 168);
  const v = 170;
  for (const o of [72, 90]) { b.writeBigUInt64LE(0n, v + o); b.writeBigUInt64LE(maxFee, v + o + 8); b.writeUInt16LE(bps, v + o + 16); }
  return b;
}

test("the 3% fee: send gross so the owner nets the bonus", async () => {
  const fee = { bps: 300, maxFee: 10n ** 18n };
  const { gross, fee: f } = grossUp(97n * ONE, fee);
  assert.equal(stook.netOf(gross, fee), 97n * ONE + (gross - f - 97n * ONE));
  assert.ok(stook.netOf(gross, fee) >= 97n * ONE);
  assert.ok(stook.netOf(gross - 1n, fee) < 97n * ONE, "the smallest gross that nets the bonus");
  assert.equal(gross - f, stook.netOf(gross, fee));
  assert.deepEqual(grossUp(5n, null), { gross: 5n, fee: 0n });

  const rpc = { call: async (m) => m === "getEpochInfo" ? { epoch: 900 } : { value: { owner: TOKEN_2022_PROGRAM_ID.toBase58(), data: [feeMint(300, 10n ** 18n).toString("base64"), "base64"] } } };
  const info = await mintInfo(rpc, MINT);
  assert.deepEqual(info.transferFee, { bps: 300, maxFee: 10n ** 18n });
  const payer = Keypair.generate();
  const row = { lineId: "abcdef012345", owner: A, mint: MINT, bonus: String(97n * ONE) };
  const { tx, sig, gross: g } = buildPayout({ row, payer, info, blockhash: "11111111111111111111111111111111" });
  assert.equal(g, gross);
  assert.equal(tx.instructions.length, 3, "make the account, send with the fee, memo");
  assert.equal(tx.instructions[2].data.toString(), memoOf("abcdef012345"));
  const t = tx.instructions[1].data;   // TransferFeeExtension, TransferCheckedWithFee: amount, decimals, fee
  assert.deepEqual([t[0], t[1], t.readBigUInt64LE(2), t[10], t.readBigUInt64LE(11)], [26, 1, gross, DEC, f]);
  assert.ok(Transaction.from(tx.serialize()).verifySignatures());
  assert.equal(typeof sig, "string");
});

/** A fake RPC: devnet unless told, records what is sent, lands it when told. */
function fakeRpc({ genesis = DEVNET_GENESIS, land = true, height = 100 } = {}) {
  const r = { sent: [], statuses: new Map(), memos: [], height, calls: [] };
  r.call = async (m, p) => {
    r.calls.push(m);
    switch (m) {
      case "getGenesisHash": return genesis;
      case "getEpochInfo": return { epoch: 900 };
      case "getAccountInfo": return { value: { owner: TOKEN_2022_PROGRAM_ID.toBase58(), data: [feeMint(300, 10n ** 18n).toString("base64"), "base64"] } };
      case "getLatestBlockhash": return { value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: r.height + 150 } };
      case "sendTransaction": {
        const tx = Transaction.from(Buffer.from(p[0], "base64"));
        const sig = (await import("../src/b58.mjs")).b58encode(tx.signature);
        r.sent.push(sig);
        if (land) { r.statuses.set(sig, { confirmationStatus: "confirmed", err: null }); r.memos.push({ signature: sig, err: null, memo: `[23] ${tx.instructions[2].data}` }); }
        return sig;
      }
      case "getSignatureStatuses": return { value: p[0].map((s) => r.statuses.get(s) ?? null) };
      case "getSignaturesForAddress": return r.memos;
      case "getBlockHeight": return r.height;
      case "getBalance": return { value: 1e9 };
      case "getTokenAccountBalance": return { value: { amount: "5000000000000" } };
      default: throw new Error(`unexpected ${m}`);
    }
  };
  return r;
}
const storeOf = (s) => ({ rounds: () => s.rounds, rowsForLadder: s.rowsOf, series: () => null });
const comboFor = (dir, rpc, s, env = {}) => makeCombo({ env: { COMBO: "1", COMBO_SINCE: String(T0), ...env }, dir, rpc, store: storeOf(s), usdOf: () => 1, keypair: Keypair.generate(), sleep: async () => {} });

test("a run pays a due line once, and serves it by wallet and the status", async () => {
  const dir = tmp();
  try {
    const s = setup([30, 30, 30, 30]), rpc = fakeRpc();
    const c = comboFor(dir, rpc, s);
    assert.equal(await c.run(), 1);
    assert.equal(rpc.sent.length, 1);
    const [row] = c.forWallet(A).rows;
    assert.deepEqual([row.lineId, row.hits, row.status, row.sig], [idOf("sigA"), 4, "paid", rpc.sent[0]]);
    assert.equal(BigInt(row.gross) > BigInt(row.bonus), true, "gross of the 3% fee");
    assert.equal(await c.run(), 0, "never paid twice");
    assert.equal(rpc.sent.length, 1);
    const day = Math.floor((T0 + 3605) / 86_400);
    const c2 = makeCombo({ env: { COMBO: "1", COMBO_SINCE: String(T0) }, dir, rpc, store: storeOf(s), usdOf: () => 1, keypair: Keypair.generate(), now: () => day * 86_400 + 60, sleep: async () => {} });
    assert.equal(c2.status(S).enabled, false, "not enabled until a run has seen devnet");
    await c2.run();
    const st = c2.status(S, A);
    // the cap counts what the wallet sends: gross of the 3% fee
    assert.deepEqual([st.enabled, st.cap, st.used, st.rules.pct4], [true, String(20_000n * ONE), row.gross, 100]);
    assert.equal(BigInt(st.left), 20_000n * ONE - BigInt(row.gross));
    assert.equal(BigInt(st.walletLeft), 5_000n * ONE - BigInt(row.gross));
    assert.equal(c.health().rows.paid, 1);
    assert.equal(c.health().low, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a crash between sending and paid never pays twice", async () => {
  const dir = tmp();
  try {
    const s = setup([30, 30, 30, 30]);
    // 1. the payout is sent and lands, but the process dies before it saves "paid"
    const rpc = fakeRpc();
    const c1 = comboFor(dir, rpc, s);
    let crashed = false;
    const orig = rpc.call;
    rpc.call = async (m, p) => { const out = await orig(m, p); if (m === "sendTransaction") { crashed = true; throw new Error("process died"); } return out; };
    await c1.run();
    assert.ok(crashed);
    assert.equal(openBook(dir).get(idOf("sigA")).status, "sending", "saved as sending before the send");
    // 2. a restart finds it paid on chain by its sig, and sends nothing
    rpc.call = orig;
    const c2 = comboFor(dir, rpc, s);
    await c2.run();
    assert.equal(rpc.sent.length, 1);
    assert.equal(openBook(dir).get(idOf("sigA")).status, "paid");

    // 3. the sig was lost, but the memo is on chain: still paid, nothing sent
    const dir2 = tmp();
    try {
      const book = openBook(dir2);
      book.setSince(T0);
      decide({ book, lines: s.lines, cfg: comboConfig({ COMBO: "1" }), excluded: () => false, usdOf: () => 1 });
      book.put({ ...book.get(idOf("sigA")), status: "sending", sig: null, lastValid: null });
      const r2 = fakeRpc();
      r2.memos.push({ signature: "PAIDSIG", err: null, memo: `[23] ${memoOf(idOf("sigA"))}` });
      await comboFor(dir2, r2, s).run();
      assert.equal(r2.sent.length, 0);
      assert.deepEqual([openBook(dir2).get(idOf("sigA")).status, openBook(dir2).get(idOf("sigA")).sig], ["paid", "PAIDSIG"]);
    } finally { rmSync(dir2, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a sending row that never landed waits until its blockhash expires, then sends again", async () => {
  const payer = Keypair.generate();
  const rpc = fakeRpc({ height: 100 });
  const row = { lineId: "x", sig: "NOSUCHSIG", lastValid: 200 };
  assert.deepEqual(await checkSending({ rpc, row, payer }), { state: "wait" });
  rpc.height = 201;
  assert.deepEqual(await checkSending({ rpc, row, payer }), { state: "wait" }, "just past expiry is not enough");
  rpc.height = 350;
  assert.deepEqual(await checkSending({ rpc, row, payer }), { state: "wait" });
  rpc.height = 351;
  assert.equal((await checkSending({ rpc, row, payer })).state, "unsent");
  // the last look finds it after all: paid, not sent again
  rpc.memos.push({ signature: "LATE", err: null, memo: `[17] ${memoOf("x")}` });
  assert.deepEqual(await checkSending({ rpc, row, payer, memos: new Map() }), { state: "paid", sig: "LATE" });
  rpc.memos.length = 0;
  rpc.statuses.set("FAILED", { err: { InstructionError: [1, "x"] }, confirmationStatus: "confirmed" });
  assert.equal((await checkSending({ rpc, row: { ...row, sig: "FAILED" }, payer })).state, "unsent");
});

test("mainnet: the combo refuses to run and sends nothing", async () => {
  const dir = tmp();
  try {
    const s = setup([30, 30, 30, 30]);
    const rpc = fakeRpc({ genesis: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" });
    const c = comboFor(dir, rpc, s);
    assert.equal(await c.run(), 0);
    assert.deepEqual(rpc.calls, ["getGenesisHash"]);
    assert.match(c.health().refused, /not devnet/);
    assert.equal(c.status(S).enabled, false);
    assert.equal(c.forWallet(A).enabled, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("off without COMBO=1, and a bad env never throws", async () => {
  const dir = tmp();
  try {
    const rpc = fakeRpc();
    const off = makeCombo({ env: {}, dir, rpc, store: {}, usdOf: () => 1 });
    assert.equal(await off.run(), 0);
    assert.equal(rpc.calls.length, 0);
    assert.equal(off.health().enabled, false);
    const bad = makeCombo({ env: { COMBO: "1", COMBO_CAPS: "{" }, dir, rpc, store: {}, usdOf: () => 1 });
    assert.equal(bad.health().enabled, false);
    assert.match(bad.health().error, /COMBO_CAPS/);
    const nokey = makeCombo({ env: { COMBO: "1" }, dir, rpc, store: {}, usdOf: () => 1 });
    assert.match(nokey.health().error, /COMBO_KEYPAIR/);
    // a run that hits an error records it and does not throw
    const broken = makeCombo({ env: { COMBO: "1" }, dir, rpc, store: { rounds: () => { throw new Error("store gone"); } }, usdOf: () => 1, keypair: Keypair.generate() });
    assert.equal(await broken.run(), 0);
    assert.match(broken.health().error, /store gone/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── fixes from the review ───────────────────────────────────────────────────

test("a send that errors after it landed is never sent again", async () => {
  for (const err of [{ code: -32002, message: "This transaction has already been processed" }, { code: -32002, message: "Transaction simulation failed: Blockhash not found" }, { message: "timeout" }]) {
    const dir = tmp();
    try {
      const s = setup([30, 30, 30, 30]), rpc = fakeRpc();
      const orig = rpc.call;
      let first = true;
      // the first try lands, but the RPC answers with an error
      rpc.call = async (m, p) => { const out = await orig(m, p); if (m === "sendTransaction" && first) { first = false; throw Object.assign(new Error(err.message), err); } return out; };
      const c = comboFor(dir, rpc, s);
      await c.run();
      assert.equal(openBook(dir).get(idOf("sigA")).status, "sending", `${err.message}: kept as sending, with its sig`);
      assert.ok(openBook(dir).get(idOf("sigA")).sig);
      await c.run();
      assert.equal(rpc.sent.length, 1, `${err.message}: one payout only`);
      assert.equal(openBook(dir).get(idOf("sigA")).status, "paid");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("a send that never landed waits for expiry at finalized, then sends again", async () => {
  const dir = tmp();
  try {
    const s = setup([30, 30, 30, 30]), rpc = fakeRpc({ land: false });
    const orig = rpc.call;
    rpc.call = async (m, p) => { const out = await orig(m, p); if (m === "sendTransaction") throw Object.assign(new Error("Transaction simulation failed"), { code: -32002 }); return out; };
    const c = comboFor(dir, rpc, s);
    await c.run();
    const r1 = openBook(dir).get(idOf("sigA"));
    assert.deepEqual([r1.status, r1.tries], ["sending", 1]);
    await c.run();
    assert.equal(rpc.sent.length, 1, "inside the margin: wait");
    rpc.height = r1.lastValid + 151;
    rpc.call = orig; rpc.statuses.clear();
    await c.run();   // expired: due again, and paid on this run
    assert.equal(rpc.sent.length, 2);
    assert.equal(openBook(dir).get(idOf("sigA")).status, "sending");   // land: false
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a due row whose memo is on chain is marked paid, not sent", async () => {
  const dir = tmp();
  try {
    const s = setup([30, 30, 30, 30]), rpc = fakeRpc();
    rpc.memos.push({ signature: "OLDPAY", err: null, memo: `[23] ${memoOf(idOf("sigA"))}` });
    const c = comboFor(dir, rpc, s);
    await c.run();
    assert.equal(rpc.sent.length, 0);
    assert.deepEqual([openBook(dir).get(idOf("sigA")).status, openBook(dir).get(idOf("sigA")).sig], ["paid", "OLDPAY"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("memos are read page by page; a read that cannot finish throws", async () => {
  const payer = Keypair.generate();
  const page = (n, off) => Array.from({ length: n }, (_, i) => ({ signature: `S${off + i}`, err: null, memo: i === 0 ? `[23] ${memoOf(`l${off}`)}` : null, blockTime: T0 }));
  const rpc = { call: async (_m, p) => (p[1].before ? page(10, 1000) : page(1000, 0)) };
  const m = await paidMemos(rpc, payer);
  assert.deepEqual([m.get("l0"), m.get("l1000")], ["S0", "S1000"]);
  const full = { call: async () => page(1000, 0) };
  await assert.rejects(paidMemos(full, payer, { pages: 3 }), /too many payouts/);
  assert.equal((await paidMemos(full, payer, { since: T0 + 2 * 86_400 })).size, 1, "stops once older than since");
});

test("one bad row never stops the others; it ends as error after its tries", async () => {
  const dir = tmp();
  try {
    const s = setup([30, 30, 30, 30]), rpc = fakeRpc();
    const BAD = "Bad1111111111111111111111111111111111111111";
    const orig = rpc.call;
    rpc.call = async (m, p) => (m === "getAccountInfo" && p[0] === BAD ? { value: null } : orig(m, p));
    const book = openBook(dir);
    book.setSince(T0);
    book.put({ lineId: "badbadbadbad", owner: A, series: S, mint: BAD, decimals: DEC, settledAt: T0, day: 0, bonus: "5", status: "due" });
    const c = comboFor(dir, rpc, s, { COMBO_MAX_TRIES: "2" });
    assert.equal(await c.run(), 1, "the good line is paid");
    assert.deepEqual([openBook(dir).get("badbadbadbad").status, openBook(dir).get("badbadbadbad").tries], ["due", 1]);
    await c.run();
    await c.run();
    const bad = openBook(dir).get("badbadbadbad");
    assert.equal(bad.status, "error");
    assert.match(bad.reason, /team will check/);
    assert.equal(c.health().rows.error, 1);
    assert.equal(c.health().error, null, "the run itself did not fail");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an owner off the curve (a vault) can be paid", () => {
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault")], new PublicKey(TEAM));
  const info = { program: TOKEN_2022_PROGRAM_ID, decimals: DEC, transferFee: null };
  const row = { lineId: "abcdef012345", owner: vault.toBase58(), mint: MINT, bonus: "5" };
  assert.doesNotThrow(() => buildPayout({ row, payer: Keypair.generate(), info, blockhash: "11111111111111111111111111111111" }));
});

test("with COMBO_CAPS set, other series are not in the combo", () => {
  const only = comboConfig({ COMBO: "1", COMBO_CAPS: JSON.stringify({ [B]: "100" }) });
  assert.equal(evaluate(setup([30, 30, 30, 30]).lines[0], { ...ctx, cfg: only }).reason, "series not in the combo");
  const mine = comboConfig({ COMBO: "1", COMBO_CAPS: JSON.stringify({ [S]: "100" }) });
  assert.equal(evaluate(setup([30, 30, 30, 30]).lines[0], { ...ctx, cfg: mine }).status, "due");
});

test("a leg must be one plain band: two boxes or a tent do not count", () => {
  // two boxes that cover every bin: each at 50%, so each passes the chance check alone
  const s = setup([30, 30, 30, 30]);
  const l0 = s.lines[0].legs[0];
  l0.rows = [leg("sigA", A, l0.ladder, 0, 31, { chance: 0.5 }), leg("sigA", A, l0.ladder, 32, 63, { chance: 0.5 })];
  assert.equal(evaluate(s.lines[0], ctx).reason, "a leg was not one band");
  const t = setup([30, 30, 30, 30]);
  t.lines[0].legs[2].rows[0] = { ...t.lines[0].legs[2].rows[0], lo: 0, hi: 63, h: 8 };
  assert.equal(evaluate(t.lines[0], ctx).reason, "a leg was not one band");
});

test("profit is net of the 3% transfer fee, on the way in and on the way out", () => {
  const tf = { bps: 300, maxFee: 10n ** 18n };
  const r = evaluate(setup([30, 30, 30, 30], { tf }).lines[0], { ...ctx, feeOf: () => tf });
  const cost = 4n * stook.grossFor(4_040_000n, tf), payout = 4n * stook.netOf(10n * ONE, tf);
  assert.deepEqual([r.cost, r.payout, r.profit, r.bonus], [String(cost), String(payout), String(payout - cost), String(payout - cost)]);
  assert.equal(r.gross, String(grossUp(payout - cost, tf).gross), "the cap counts what is sent");
  // a line that only made money before the fee gets nothing
  // 3 of 4: pays 30, costs 3 x 4.04 + 17.37 (the missed leg, 43 shares at 40%): about 0.51 up before the fee
  const thin = setup([30, 30, 30, 1]), thinFee = setup([30, 30, 30, 1], { tf });
  Object.assign(thin.lines[0].legs[3].rows[0], leg("sigA", A, thin.rounds[3][0], 30, 30, { shares: 43n * ONE, chance: 0.4 }));
  Object.assign(thinFee.lines[0].legs[3].rows[0], leg("sigA", A, thinFee.rounds[3][0], 30, 30, { shares: 43n * ONE, chance: 0.4, tf }));
  const before = evaluate(thin.lines[0], ctx), after = evaluate(thinFee.lines[0], { ...ctx, feeOf: () => tf });
  assert.ok(BigInt(before.profit) > 0n && BigInt(after.profit) <= 0n);
  assert.equal(after.status, "no bonus");
  // the fee not known yet: ask again
  assert.equal(evaluate(setup([30, 30, 30, 30]).lines[0], { ...ctx, feeOf: () => undefined }), null);
});

test("no coin size: wait, even with no dollar minimum", () => {
  const s = setup([30, 30, 30, 30]);
  for (const l of s.lines[0].legs) l.round = { ...l.round, decimals: null };
  const noMin = comboConfig({ COMBO: "1", COMBO_MIN_LEG_USD: "0" });
  assert.equal(evaluate(s.lines[0], { ...ctx, cfg: noMin }), null);
});

test("a leg's chance is the program's price, not the transfer fee on top", () => {
  // 59% plus the 1% fee is under the 60% cap; gross of a 3% transfer fee it would read over it.
  const tf = { bps: 300, maxFee: 10n ** 18n };
  const r = evaluate(setup([30, 30, 30, 30], { tf, chance: 0.59 }).lines[0], { ...ctx, feeOf: () => tf });
  assert.notEqual(r.status, "not eligible", r.reason);
  // 61% is over it, fee or not.
  assert.equal(evaluate(setup([30, 30, 30, 30], { tf, chance: 0.61 }).lines[0], { ...ctx, feeOf: () => tf }).status, "not eligible");
});
