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
import { ataOf, callTx, collectChunks, collectTx, floorOf, nearShape, positionKeys, quoteCall, rawPrice, shapeKey, txBase64 } from "../../../infra/actions/src/build.mjs";
// @ts-ignore the Worker's own free-call code and its limits, over Node's SQLite
import { sponsorFor, DEVNET_GENESIS } from "../../../infra/actions/src/sponsor.mjs";
// @ts-ignore
import { memoryLimits } from "../../../infra/actions/test/limits.mjs";
// @ts-ignore what the app checks before a wallet signs
import { askAgain, covers, declined, hideMs, isOrder, markOf, readOffer } from "../../../apps/stook/src/lib/sponsorOrder";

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

async function world(mintAuthority?: PublicKey) {
  const svm = new LiteSVM();
  svm.addProgramFromFile(PROGRAM.toBase58() as any, SO);
  const ctx = new SvmContext(svm);
  const put = (key: PublicKey, owner: PublicKey, data: Uint8Array) => ctx.setAccount(key, { executable: false, owner, lamports: 10_000_000n, data });
  const mint = Keypair.generate().publicKey;
  const mintData = Buffer.from(FEE_MINT);
  if (mintAuthority) { mintData.writeUInt32LE(1, 0); mintAuthority.toBuffer().copy(mintData, 4); }   // COption tag, then the key
  put(mint, TOKEN_2022_PROGRAM_ID, mintData);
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
  return { svm, ctx, land, mint, fee, fund, person, price, raw, exists, sign, ok, keeper, settlesAt, ser, ladder, state, refs };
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

  it("a first call on Stook: a wallet with no SOL and no coins lands it, is refused a second, and can collect", async () => {
    const sponsor = Keypair.generate(), faucet = Keypair.generate();
    const w = await world(faucet.publicKey), me = Keypair.generate(), owner = me.publicKey, ata = ataOf(w.mint, owner, TOKEN_2022_PROGRAM_ID);
    const lamports = (k: PublicKey) => BigInt((w.svm.getAccount(k.toBase58() as any) as any)?.lamports ?? 0n);
    w.svm.airdrop(sponsor.publicKey.toBase58() as any, 1_000_000_000n as any);
    expect([lamports(owner), w.exists(ata)]).toEqual([0n, false]);
    const status: Record<string, unknown> = {}, sims: (string | null)[] = [];
    const info = (k: PublicKey) => { const a: any = w.svm.getAccount(k.toBase58() as any); return w.exists(k) ? { data: Buffer.from(a.data), owner: new PublicKey(a.programAddress), lamports: Number(a.lamports), executable: false } : null; };
    let height = 10;
    const conn = {
      getGenesisHash: async () => DEVNET_GENESIS, getBlockHeight: async () => height,
      getMultipleAccountsInfo: async (ks: PublicKey[]) => ks.map(info),
      getMinimumBalanceForRentExemption: async (n: number) => Number(w.svm.minimumBalanceForRentExemption(BigInt(n))),
      getLatestBlockhash: async () => ({ blockhash: w.svm.latestBlockhash(), lastValidBlockHeight: height + 150 }),
      getSignatureStatuses: async (sigs: string[]) => ({ value: sigs.map((s) => status[s] ?? null) }),
      // Unsigned, as the server sends it: signature checks off.
      simulateTransaction: async (v: any) => {
        w.svm.withSigverify(false);
        const tx = Transaction.populate(v.message, []);
        const r = w.ctx.banksClient.simulate(tx);
        w.svm.withSigverify(true);
        sims.push(r.err);
        return { value: { err: r.err, logs: r.logs } };
      },
    };
    const limits = memoryLimits(), env = { SPONSOR_KEY: JSON.stringify([...sponsor.secretKey]), FAUCET_KEY: JSON.stringify([...faucet.secretKey]), SPONSOR_LIMITS: {} };
    const now = T0 + 10n, l = w.state();
    const resolve = async () => ({ phase: "live", l, ladder: w.ladder, coin: { key: "KNOTS" }, mint: { tokenProgram: TOKEN_2022_PROGRAM_ID, report: L.classifyMint(FEE_MINT, 0n) } });
    const ask = (shape: L.Shape, coins: bigint) => {
      const quote = quoteCall({ l, shape, budget: coins * UNIT, transferFee: w.fee, now: Number(now) });
      const body = { account: owner.toBase58(), coin: "KNOTS", ladder: w.ladder.toBase58(), shape: shapeKey(shape), shares: quote.shares.toString(), limit: quote.limit.toString() };
      return { quote, go: () => sponsorFor(conn, body, env, { ip: "ip", limits, now: Number(now) * 1000, get: async () => new Response(JSON.stringify({ KNOTS: { usd: 0.01 } })), resolve }) };
    };
    // The widest call and the winning one at once, so the tx is at its longest.
    const shape = nearShape(floorOf(l, rawPrice("224.6", l.p0Expo), l.p0Expo), 7), first = ask(shape, 50n);
    const answer = await first.go();
    expect(sims).toEqual([null]);
    const raw = Buffer.from(answer.transaction, "base64");
    expect(raw.length).toBeLessThanOrEqual(1232);
    const tx = Transaction.from(raw);
    // What the app holds the server to, before and after the wallet signs.
    const trade = L.tradeLadderIx(w.refs(), { user: owner, userToken: ata, shape, shares: first.quote.shares, limit: first.quote.limit });
    expect(isOrder(tx, owner, trade, TOKEN_2022_PROGRAM_ID)).toBe(true);
    expect(isOrder(tx, owner, L.tradeLadderIx(w.refs(), { user: owner, userToken: ata, shape, shares: first.quote.shares, limit: first.quote.limit - 1n }), TOKEN_2022_PROGRAM_ID)).toBe(false);
    const stolen = Transaction.from(raw);
    stolen.add(new TransactionInstruction({ programId: TOKEN_2022_PROGRAM_ID, data: Buffer.from([3, 1, 0, 0, 0, 0, 0, 0, 0]), keys: [{ pubkey: ata, isSigner: false, isWritable: true }, { pubkey: ata, isSigner: false, isWritable: true }, { pubkey: owner, isSigner: true, isWritable: false }] }));
    expect(isOrder(stolen, owner, trade, TOKEN_2022_PROGRAM_ID)).toBe(false);
    const had = lamports(sponsor.publicKey);
    tx.partialSign(me);
    const cu = await w.land(tx);
    const spent = had - lamports(sponsor.publicKey);
    console.log(`sponsored call: ${raw.length} bytes, ${cu} CU, sponsor paid ${spent} lamports at LiteSVM rents`);
    expect(spent < 5_000_000n, `${spent}`).toBe(true);
    const [position] = positionKeys(w.ladder, owner, [shape]);
    const p = L.decodeLadderPosition(w.raw(position));
    expect([p.shares, p.owner.toBase58()]).toEqual([first.quote.shares, owner.toBase58()]);
    expect(balance(w, ata) < first.quote.limit / 50n, "only the slippage room is left over").toBe(true);

    // One per wallet: refused while it is open, and for good once it is seen.
    const again = async () => { w.svm.expireBlockhash(); return ask(nearShape(20, 3), 10n).go().then(() => "signed", (e: any) => e.why); };
    expect(await again()).toBe("pending");
    const sig = limits.l.exec("SELECT sig FROM calls")[0].sig;
    status[sig] = { confirmationStatus: "confirmed", err: null };
    height = 10_000;
    expect(await again()).toBe("used");

    // The bell. The wallet pays its own collect fee, from the SOL the first
    // call left it, and the position's rent comes back to it.
    warpClockTo(w.ctx, w.settlesAt + 5n);
    await w.ok(L.settleLadderIx(w.refs(), w.ser.series, w.keeper.publicKey, w.price(22_460_000n, w.settlesAt), w.fund(w.keeper.publicKey, 0n)), w.keeper);
    const coins = balance(w, ata), sol = lamports(owner), rent = lamports(position);
    const [c] = collectChunks({ ladder: w.ladder, l: w.state(), tokenProgram: TOKEN_2022_PROGRAM_ID, owner, held: [shape] });
    w.svm.expireBlockhash();
    await w.sign(txBase64(collectTx(c, owner, w.svm.latestBlockhash())), me);
    expect(balance(w, ata) > coins).toBe(true);
    expect(w.exists(position)).toBe(false);
    const fee = sol + rent - lamports(owner);
    expect(fee > 5_000n && fee < 20_000n, `collect fee ${fee}`).toBe(true);
    console.log(`collect: the wallet paid ${fee} lamports and has ${lamports(owner)}`);
  });

  it("the app offers a free call only where the server would give one, and keeps it after a declined prompt", () => {
    const yes = { on: true, eligible: true, pending: false, maxUsd: 5, funded: true, coins: ["ZCAT", "SI"], faucet: ["ZCAT"] };
    const o = readOffer(yes, undefined, false);
    expect([covers(o, "ZCAT", 5, false), covers(o, "ZCAT", 5.01, false), covers(o, "GP", 1, true), covers(o, "SI", 1, false), covers(o, "SI", 1, true)]).toEqual([true, false, false, false, true]);
    const wait = { ...yes, eligible: false, pending: true, why: "pending" };
    const kept = readOffer(wait, o, true);
    expect([kept.eligible, kept.pending, covers(kept, "ZCAT", 1, false)]).toEqual([true, true, true]);
    // A second poll while it is still held, then one after.
    expect(readOffer(wait, kept, true).eligible).toBe(true);
    const gone = readOffer(wait, kept, false);
    expect([gone.eligible, gone.pending]).toEqual([false, true]);
    expect([askAgain(kept, 5_000), askAgain(kept, 40_000), askAgain(gone, 0), askAgain(o, 0)]).toEqual([5_100, 15_000, 15_000, 60_000]);
    expect(askAgain(readOffer({ on: true, eligible: false, why: "full" }, undefined, false), 0)).toBe(60_000);
    expect(askAgain(readOffer({ on: true, eligible: false, why: "used" }, undefined, false), 0)).toBe(false);
    expect(readOffer(null, o, true).eligible).toBe(false);
    expect([hideMs("pending"), hideMs("price"), hideMs("coins"), hideMs("round")]).toEqual([0, 60_000, Infinity, Infinity]);
  });

  it("the app tells orders apart by their spend, and a closed prompt from a wallet that cannot sign", () => {
    const s = nearShape(20, 3);
    expect(markOf("l", s, "usd:1")).toBe(markOf("l", s, "usd:1"));
    expect(markOf("l", s, "usd:1")).not.toBe(markOf("l", s, "usd:5"));
    expect([declined(new Error("Plugin Closed")), declined({ code: 4001 }), declined(new Error("User rejected the request.")), declined(new Error("Signature verification failed"))]).toEqual([true, true, true, false]);
  });
});
