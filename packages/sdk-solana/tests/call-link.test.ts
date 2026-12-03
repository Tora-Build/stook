// Call links, end to end on LiteSVM against the real program binary: the call
// tx and the collect tx come from the Worker's own builder (infra/actions),
// go over the wire as base64, and are signed by the wallet and nobody else.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { ACCOUNT_SIZE, AccountLayout, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { LiteSVM } from "litesvm";
import { SvmContext } from "./fixtures/svm";
import { warpClockTo } from "./fixtures/setup";
import * as L from "../src/ladder/index";
import { testSeries, warmCloses } from "./fixtures/series";
// @ts-ignore plain JS, the file the Worker serves from
import { ataOf, callTx, collectChunks, collectTx, floorOf, nearShape, positionKeys, quoteCall, rawPrice, txBase64 } from "../../../infra/actions/src/build.mjs";

const PROGRAM = new PublicKey("55kGEMHJyNbD3qcdonCD8UPTqzM85yg2kr6M5UF5P353");
const PYTH_RECEIVER = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
const SO = process.env.STOOK_SO ?? resolve(__dirname, "../../../target/deploy/sooth_core.so");
// The street coins' kind: Token-2022 with a 1% fee on every transfer.
const FEE_MINT = new Uint8Array(Buffer.from(readFileSync(resolve(__dirname, "fixtures/stook-mint.hex"), "utf8").trim(), "hex"));
const FEE_ACCOUNT_TAIL = Buffer.from([2, 2, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const NVDA_FEED = Buffer.from("b1073854ed24cbc755dc527418f52b7d271f6cc967bbf8d8129112b18860a593", "hex");
const NVDA_UPDATE = Buffer.from("22f123639d7ef4cdcdb3d4c2acc447184398ad317cede5f7846a07336c7d228ebe664729eb8ae2f20005b1073854ed24cbc755dc527418f52b7d271f6cc967bbf8d8129112b18860a593b8fb4f0100000000384a000000000000fbfffffff4c5216a00000000f4c5216a0000000018384e0100000000b13f0000000000001e2dd81b00000000", "hex");
const T0 = 1_780_598_260n, P0 = 22_019_000n, UNIT = 1_000_000n;
const updateAt = (price: bigint, publish: bigint) => {
  const b = Buffer.from(NVDA_UPDATE);
  b.writeBigInt64LE(price, 74); b.writeBigInt64LE(publish, 94); b.writeBigInt64LE(publish - 1n, 102);
  return b;
};

async function world() {
  const svm = new LiteSVM();
  svm.addProgramFromFile(PROGRAM.toBase58() as any, SO);
  const ctx = new SvmContext(svm);
  const put = (key: PublicKey, owner: PublicKey, data: Uint8Array) => ctx.setAccount(key, { executable: false, owner, lamports: 10_000_000n, data });
  const mint = Keypair.generate().publicKey;
  put(mint, TOKEN_2022_PROGRAM_ID, FEE_MINT);
  const fund = (owner: PublicKey, amount: bigint, at = Keypair.generate().publicKey) => {
    const d = Buffer.alloc(ACCOUNT_SIZE);
    AccountLayout.encode({ mint, owner, amount, delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, d);
    put(at, TOKEN_2022_PROGRAM_ID, Buffer.concat([d, FEE_ACCOUNT_TAIL]));
    return at;
  };
  const person = () => { const kp = Keypair.generate(); svm.airdrop(kp.publicKey.toBase58() as any, 10_000_000_000n as any); return kp; };
  const price = (p: bigint, at: bigint) => { const k = Keypair.generate().publicKey; put(k, PYTH_RECEIVER, updateAt(p, at)); return k; };
  const raw = (k: PublicKey) => new Uint8Array((svm.getAccount(k.toBase58() as any) as any).data);
  const exists = (k: PublicKey) => { const a: any = svm.getAccount(k.toBase58() as any); return !!a && BigInt(a.lamports ?? 0) > 0n; };
  const land = async (tx: Transaction) => { const r = await ctx.banksClient.tryProcessTransaction(tx); expect(r.result, (r.meta?.logMessages ?? []).join("\n")).toBeNull(); return Number(r.meta!.computeUnitsConsumed); };
  const ok = (ix: TransactionInstruction, by: Keypair) => {
    const tx = new Transaction().add(ComputeBudgetProgram.requestHeapFrame({ bytes: 262144 }), ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ix);
    svm.expireBlockhash(); tx.recentBlockhash = svm.latestBlockhash() as any; tx.feePayer = by.publicKey; tx.sign(by);
    return land(tx);
  };
  /** A link's tx as a wallet meets it: base64 in, signed by `by` alone, sent. */
  const sign = (b64: string, by: Keypair) => { const tx = Transaction.from(Buffer.from(b64, "base64")); tx.sign(by); return land(tx); };

  const boss = person(), keeper = person(), lp = person();
  const settlesAt = T0 + 3700n, fee = L.classifyMint(FEE_MINT, 0n).transferFee!;
  const ser = testSeries(NVDA_FEED, mint, settlesAt, boss.publicKey, PROGRAM);
  const house = L.deriveHouse(ser.series, PROGRAM);
  const H = { house, quoteMint: mint, tokenProgram: TOKEN_2022_PROGRAM_ID, programId: PROGRAM, series: ser.series };
  await ok(L.initializeProtocolIx(boss.publicKey, boss.publicKey, PROGRAM), boss);
  await ok(ser.createIx(), boss);
  const closes = warmCloses(ser.indexOf, ser.closeOf, T0 - 1000n, P0);
  warpClockTo(ctx, closes.at(-1)!.at + 1n);
  for (const c of closes) await ok(L.observeSeriesIx(ser.series, keeper.publicKey, price(c.price, c.at), c.index, PROGRAM), keeper);
  warpClockTo(ctx, T0 - 60n);
  await ok(L.approveQuoteMintIx(boss.publicKey, mint, PROGRAM), boss);
  await ok(L.createHouseIx({ payer: keeper.publicKey, series: ser.series, quoteMint: mint, tokenProgram: TOKEN_2022_PROGRAM_ID, issuerTrusted: true, programId: PROGRAM }), keeper);
  await ok(L.houseDepositIx(H, lp.publicKey, fund(lp.publicKey, 100_000n * UNIT), 3_000n * UNIT, undefined, L.maxGrossFor(3_000n * UNIT, [fee], 0n)), lp);
  await ok(L.houseStartIx(H, keeper.publicKey, ser.index), keeper);
  const ladder = L.deriveLadderPda({ series: ser.series, index: ser.index }, PROGRAM);
  const state = () => L.decodeLadder(raw(ladder)), refs = () => L.ladderRefs(ladder, state(), TOKEN_2022_PROGRAM_ID, PROGRAM);
  warpClockTo(ctx, T0 + 10n);
  await ok(L.openLadderIx(refs(), keeper.publicKey, price(P0, T0), ser.series), keeper);
  return { svm, ctx, mint, fee, fund, person, price, raw, exists, sign, ok, keeper, settlesAt, ser, ladder, state, refs };
}
const balance = (w: Awaited<ReturnType<typeof world>>, k: PublicKey) => AccountLayout.decode(Buffer.from(w.raw(k).slice(0, ACCOUNT_SIZE))).amount;

describe("call links", () => {
  it("a server-built call lands signed by the wallet alone, and after the bell its collect lands and pays", async () => {
    const w = await world(), me = w.person(), owner = me.publicKey, ata = ataOf(w.mint, owner, TOKEN_2022_PROGRAM_ID);
    w.fund(owner, 1_000n * UNIT, ata);
    const hash = () => { w.svm.expireBlockhash(); return w.svm.latestBlockhash() as any; };
    const call = async (text: string, s: number, coins: bigint, now: bigint) => {
      const l = w.state(), shape = nearShape(floorOf(l, rawPrice(text, l.p0Expo), l.p0Expo), s);
      const quote = quoteCall({ l, shape, budget: coins * UNIT, transferFee: w.fee, now: Number(now) });
      const tx = callTx({ ladder: w.ladder, l, tokenProgram: TOKEN_2022_PROGRAM_ID, owner, quote, blockhash: hash() });
      const before = balance(w, ata);
      const cu = await w.sign(txBase64(tx), me);
      const left = before - balance(w, ata);
      expect(left <= quote.limit, "no more than it signed for").toBe(true);
      expect(left <= coins * UNIT + (coins * UNIT) / 100n && left > (coins * UNIT * 9n) / 10n, `spent ${left}`).toBe(true);
      expect(cu).toBeLessThan(L.tradeComputeUnits(shape));
      return { shape, quote };
    };
    const now = T0 + 10n;
    const win = await call("224.6", 3, 50n, now), miss = await call("190", 1, 10n, now);
    // Landing 60 s after the quote still passes the limit it signed.
    const l = w.state(), slow = quoteCall({ l, shape: nearShape(floorOf(l, rawPrice("221", l.p0Expo), l.p0Expo), 6), budget: 5n * UNIT, transferFee: w.fee, now: Number(now) });
    const tx = callTx({ ladder: w.ladder, l, tokenProgram: TOKEN_2022_PROGRAM_ID, owner, quote: slow, blockhash: hash() });
    warpClockTo(w.ctx, now + 60n);
    await w.sign(txBase64(tx), me);

    warpClockTo(w.ctx, w.settlesAt + 5n);
    await w.ok(L.settleLadderIx(w.refs(), w.ser.series, w.keeper.publicKey, w.price(22_460_000n, w.settlesAt), w.fund(w.keeper.publicKey, 0n)), w.keeper);
    const shapes = [win.shape, miss.shape, slow.shape, { lo: 1, hi: 2, h: 1 }];
    const held = shapes.filter((_, i) => w.exists(positionKeys(w.ladder, owner, shapes)[i]));
    expect(held.length).toBe(3);                                                // the one never bought is left out
    const l2 = w.state(), chunks = collectChunks({ ladder: w.ladder, l: l2, tokenProgram: TOKEN_2022_PROGRAM_ID, owner, held });
    const before = balance(w, ata);
    for (const c of chunks) await w.sign(txBase64(collectTx(c, owner, hash())), me);
    const won = held.reduce((a, s) => a + BigInt(Math.max(0, L.level(s, l2.settledBin!))) * (s === win.shape ? win.quote.shares : s === miss.shape ? miss.quote.shares : slow.shares), 0n);
    expect(won > 0n).toBe(true);
    const got = balance(w, ata) - before, want = L.netOf(won, w.fee);
    expect(got <= want && want - got < 10n, `${got} of ${want}`).toBe(true);   // the fee rounds once per payout
    for (const k of positionKeys(w.ladder, owner, held)) expect(w.exists(k)).toBe(false);
  });

  it("the tx asks for one signature, the wallet that calls", async () => {
    const w = await world(), me = w.person(), l = w.state();
    const quote = quoteCall({ l, shape: nearShape(32, 3), budget: UNIT, transferFee: w.fee, now: Number(T0 + 10n) });
    const tx = callTx({ ladder: w.ladder, l, tokenProgram: TOKEN_2022_PROGRAM_ID, owner: me.publicKey, quote, blockhash: w.svm.latestBlockhash() });
    expect(Transaction.from(Buffer.from(txBase64(tx), "base64")).signatures.map((s) => s.publicKey.toBase58())).toEqual([me.publicKey.toBase58()]);
  });
});
