// A round on a posted CoinGecko price, end to end on LiteSVM. LiteSVM checks
// no signature here (sigverify off), so the test can act as the poster, whose
// key only the keeper has; the program's own check on the signer still runs.
import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { ACCOUNT_SIZE, AccountLayout, MINT_SIZE, MintLayout, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { LiteSVM } from "litesvm";
import { SvmContext } from "./fixtures/svm";
import { warpClockTo } from "./fixtures/setup";
import * as L from "../src/ladder/index";
import { testSeries, warmCloses } from "./fixtures/series";

const PROGRAM = new PublicKey("55kGEMHJyNbD3qcdonCD8UPTqzM85yg2kr6M5UF5P353");
const POSTER = new PublicKey("AWJiY5es1XWzba2QMQxU3jYEabBR5wxP2QKgJfVYB65r");
const SO = process.env.STOOK_SO ?? resolve(__dirname, "../../../target/deploy/sooth_core.so");
const FEED = L.postedFeedId("zcash"), UNIT = 1_000_000n, T0 = 1_780_598_280n, P0 = 88_000_000_000n;

describe("a posted CoinGecko price", () => {
  it("warms a series, opens and settles a round; only the poster writes, once per instant", async () => {
    const svm = new LiteSVM().withSigverify(false);
    svm.addProgramFromFile(PROGRAM.toBase58() as any, SO);
    const ctx = new SvmContext(svm);
    const put = (k: PublicKey, owner: PublicKey, data: Uint8Array) => ctx.setAccount(k, { executable: false, owner, lamports: 10_000_000n, data });
    const rich = (k: PublicKey) => svm.airdrop(k.toBase58() as any, 10_000_000_000n as any);
    const boss = Keypair.generate(), user = Keypair.generate(), mint = Keypair.generate().publicKey;
    [boss.publicKey, user.publicKey, POSTER].forEach(rich);
    const d = Buffer.alloc(MINT_SIZE);
    MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 10n ** 15n, decimals: 6, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, d);
    put(mint, TOKEN_PROGRAM_ID, d);
    const fund = (owner: PublicKey, amount: bigint) => {
      const k = Keypair.generate().publicKey, b = Buffer.alloc(ACCOUNT_SIZE);
      AccountLayout.encode({ mint, owner, amount, delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, b);
      put(k, TOKEN_PROGRAM_ID, b); return k;
    };
    const send = async (ix: TransactionInstruction, by: PublicKey) => {
      const tx = new Transaction().add(ComputeBudgetProgram.requestHeapFrame({ bytes: 262144 }), ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ix);
      svm.expireBlockhash(); tx.recentBlockhash = svm.latestBlockhash() as any; tx.feePayer = by;
      tx.compileMessage();
      tx.signatures = tx.signatures.length ? tx.signatures : [{ publicKey: by, signature: null }];
      for (const k of new Set([by.toBase58(), ...ix.keys.filter((x) => x.isSigner).map((x) => x.pubkey.toBase58())])) tx.addSignature(new PublicKey(k), Buffer.alloc(64, 1));
      const r = await ctx.banksClient.tryProcessTransaction(tx);
      return { err: r.result, logs: (r.meta?.logMessages ?? []).join("\n") };
    };
    const ok = async (ix: TransactionInstruction, by: PublicKey) => { const r = await send(ix, by); expect(r.err, r.logs).toBeNull(); };
    const refused = async (ix: TransactionInstruction, by: PublicKey, why: string) => { const r = await send(ix, by); expect(r.err).not.toBeNull(); expect(r.logs).toContain(why); };
    const post = (at: bigint, price: bigint, poster = POSTER, feedId: Uint8Array = FEED) => L.postPriceIx({ poster, feedId, at, price, programId: PROGRAM });
    const at = (t: bigint) => L.derivePostedPrice(FEED, t, PROGRAM);
    const raw = (k: PublicKey) => new Uint8Array((svm.getAccount(k.toBase58() as any) as any).data);

    const settlesAt = T0 + 3720n;
    const ser = testSeries(FEED, mint, settlesAt, boss.publicKey, PROGRAM, 60);
    await ok(L.initializeProtocolIx(boss.publicKey, boss.publicKey, PROGRAM), boss.publicKey);
    await ok(ser.createIx(), boss.publicKey);
    const closes = warmCloses(ser.indexOf, ser.closeOf, T0 - 1000n, P0);
    warpClockTo(ctx, closes.at(-1)!.at + 1n);
    for (const c of closes) {
      await ok(post(c.at, c.price), POSTER);
      await ok(L.observeSeriesIx(ser.series, user.publicKey, at(c.at), c.index, PROGRAM), user.publicKey);
    }
    const s = () => L.decodeSeries(raw(ser.series));
    expect(L.warmedUp(s())).toBe(true);

    // Who may post, and what.
    const t = T0 - 120n;
    warpClockTo(ctx, T0 - 60n);
    await refused(post(t, P0, user.publicKey), user.publicKey, "Unauthorized");
    await refused(post(T0 + 600n, P0), POSTER, "OracleStale");
    await refused(post(t, P0, POSTER, new Uint8Array(32).fill(7)), POSTER, "OracleWrongFeed");
    await ok(post(t, P0), POSTER);
    await refused(post(t, P0 * 2n), POSTER, "already in use");
    expect(L.decodePostedPrice(raw(at(t)))).toEqual({ feedId: FEED, price: P0, at: t });

    // A round: the house funds it, it opens, takes a call, settles.
    const house = L.deriveHouse(ser.series, PROGRAM), H = { house, quoteMint: mint, tokenProgram: TOKEN_PROGRAM_ID, programId: PROGRAM, series: ser.series };
    await ok(L.createHouseIx({ payer: boss.publicKey, series: ser.series, quoteMint: mint, tokenProgram: TOKEN_PROGRAM_ID, issuerTrusted: false, programId: PROGRAM }), boss.publicKey);
    await ok(L.houseDepositIx(H, boss.publicKey, fund(boss.publicKey, 10_000n * UNIT), 3_000n * UNIT, undefined, 3_000n * UNIT), boss.publicKey);
    // A one-minute series' house is a pot: it starts a round at most 25
    // minutes before its close. The round's times are the same either way.
    warpClockTo(ctx, settlesAt - 1_200n);
    await ok(L.houseStartIx(H, boss.publicKey, ser.index), boss.publicKey);
    const ladder = L.deriveLadderPda({ series: ser.series, index: ser.index }, PROGRAM);
    const l = () => L.decodeLadder(raw(ladder)), refs = () => L.ladderRefs(ladder, l(), TOKEN_PROGRAM_ID, PROGRAM);
    const opensAt = l().opensAt;
    warpClockTo(ctx, opensAt + 5n);
    // Another instant's price, or another feed's, does not open it.
    await refused(L.openLadderIx(refs(), user.publicKey, at(t), ser.series), user.publicKey, "OracleNotTheSettlementInstant");
    const other = L.postedFeedId("nvidia-xstock");
    await ok(post(opensAt, P0, POSTER, other), POSTER);
    await refused(L.openLadderIx(refs(), user.publicKey, L.derivePostedPrice(other, opensAt, PROGRAM), ser.series), user.publicKey, "OracleWrongFeed");
    // Nor does one of the program's other accounts.
    await refused(L.openLadderIx(refs(), user.publicKey, ser.series, ser.series), user.publicKey, "OracleAccountMalformed");
    await ok(post(opensAt, P0), POSTER);
    await ok(L.openLadderIx(refs(), user.publicKey, at(opensAt), ser.series), user.publicKey);
    expect(l().status).toBe("open");
    expect([l().p0, l().p0Expo]).toEqual([P0, -8]);
    const close = (P0 * 101n) / 100n, W = L.binFor(close, l().p0, l().stepBps), token = fund(user.publicKey, 1_000n * UNIT);
    await ok(L.tradeLadderIx(refs(), { user: user.publicKey, userToken: token, shape: { lo: W, hi: W, h: 1 }, shares: 20n * UNIT, limit: 10n ** 12n }), user.publicKey);
    warpClockTo(ctx, settlesAt + 5n);
    await ok(post(settlesAt, close), POSTER);
    await ok(L.settleLadderIx(refs(), ser.series, user.publicKey, at(settlesAt), token), user.publicKey);
    expect([l().status, l().settledBin]).toEqual(["settled", W]);
    const before = AccountLayout.decode(Buffer.from(raw(token))).amount;
    await ok(L.redeemLadderIx(refs(), user.publicKey, token, { lo: W, hi: W, h: 1 }), user.publicKey);
    expect(AccountLayout.decode(Buffer.from(raw(token))).amount - before).toBe(20n * UNIT);
  });

  it("seeds a new daily series warm from its latest posted close", async () => {
    const svm = new LiteSVM().withSigverify(false);
    svm.addProgramFromFile(PROGRAM.toBase58() as any, SO);
    const ctx = new SvmContext(svm);
    const boss = Keypair.generate(), user = Keypair.generate(), mint = Keypair.generate().publicKey;
    [boss.publicKey, user.publicKey, POSTER].forEach((k) => svm.airdrop(k.toBase58() as any, 10_000_000_000n as any));
    const d = Buffer.alloc(MINT_SIZE);
    MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 10n ** 15n, decimals: 6, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, d);
    ctx.setAccount(mint, { executable: false, owner: TOKEN_PROGRAM_ID, lamports: 10_000_000n, data: d });
    const send = async (ix: TransactionInstruction, by: PublicKey) => {
      const tx = new Transaction().add(ComputeBudgetProgram.requestHeapFrame({ bytes: 262144 }), ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ix);
      svm.expireBlockhash(); tx.recentBlockhash = svm.latestBlockhash() as any; tx.feePayer = by;
      tx.compileMessage();
      for (const k of new Set([by.toBase58(), ...ix.keys.filter((x) => x.isSigner).map((x) => x.pubkey.toBase58())])) tx.addSignature(new PublicKey(k), Buffer.alloc(64, 1));
      const r = await ctx.banksClient.tryProcessTransaction(tx);
      return { err: r.result, logs: (r.meta?.logMessages ?? []).join("\n") };
    };
    const ok = async (ix: TransactionInstruction, by: PublicKey) => { const r = await send(ix, by); expect(r.err, r.logs).toBeNull(); };
    const refused = async (ix: TransactionInstruction, by: PublicKey, why: string) => { const r = await send(ix, by); expect(r.err).not.toBeNull(); expect(r.logs).toContain(why); };
    const at = (t: bigint) => L.derivePostedPrice(FEED, t, PROGRAM);
    const raw = (k: PublicKey) => new Uint8Array((svm.getAccount(k.toBase58() as any) as any).data);

    const ser = testSeries(FEED, mint, T0, boss.publicKey, PROGRAM, 86_400);
    await ok(L.initializeProtocolIx(boss.publicKey, boss.publicKey, PROGRAM), boss.publicKey);
    await ok(ser.createIx(), boss.publicKey);
    const last = ser.closeOf(ser.index), before = ser.closeOf(ser.index - 1);
    warpClockTo(ctx, last + 600n);
    await ok(L.postPriceIx({ poster: POSTER, feedId: FEED, at: last, price: P0, programId: PROGRAM }), POSTER);
    await ok(L.postPriceIx({ poster: POSTER, feedId: FEED, at: before, price: P0, programId: PROGRAM }), POSTER);
    // Cold, it may only start twenty closes back: farther than a price can be posted.
    await refused(L.observeSeriesIx(ser.series, user.publicKey, at(last), ser.index, PROGRAM), user.publicKey, "Series");
    const VAR = 4_000_000_000_000_000n;
    await refused(L.seriesSeedIx(user.publicKey, ser.series, at(last), at(last), VAR, PROGRAM), user.publicKey, "Unauthorized");
    await refused(L.seriesSeedIx(boss.publicKey, ser.series, at(before), at(before), VAR, PROGRAM), boss.publicKey, "OracleNotTheSettlementInstant");
    await ok(L.seriesSeedIx(boss.publicKey, ser.series, at(last), at(last), VAR, PROGRAM), boss.publicKey);
    const s = L.decodeSeries(raw(ser.series));
    expect(L.warmedUp(s)).toBe(true);
    expect(s.lastPrice).toBe(P0);
    expect(s.lastAt).toBe(last);
    // Once: a warm series is not seeded again.
    await refused(L.seriesSeedIx(boss.publicKey, ser.series, at(last), at(last), VAR, PROGRAM), boss.publicKey, "SeriesNotSeedable");
  });

  it("names a coin in its feed id, and nothing else reads as one", () => {
    expect(L.postedCoinId(FEED)).toBe("zcash");
    expect(L.postedCoinId(new Uint8Array(32).fill(9))).toBeNull();
    expect(() => L.postedFeedId("a".repeat(30))).toThrow();
  });
});
