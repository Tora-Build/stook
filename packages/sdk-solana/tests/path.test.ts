// The Cone's path transaction on LiteSVM: one transaction, signed once, makes
// an associated token account if needed and buys one band in each of four
// overlapping fifteen-minute rounds. It must fit the 1232-byte packet and its
// compute request, with all four bands at their widest ("Not sure"). A leg
// whose round has locked fails the whole transaction and leaves nothing.
// (Sigverify is off, so the test can act as the poster.)
import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  ACCOUNT_SIZE, AccountLayout, MINT_SIZE, MintLayout, TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { LiteSVM } from "litesvm";
import { SvmContext } from "./fixtures/svm";
import { warpClockTo } from "./fixtures/setup";
import * as L from "../src/ladder/index";
import { testSeries, warmCloses } from "./fixtures/series";

const PROGRAM = new PublicKey("55kGEMHJyNbD3qcdonCD8UPTqzM85yg2kr6M5UF5P353");
const SO = process.env.STOOK_SO ?? resolve(__dirname, "../../../target/deploy/sooth_core.so");
const FEED = L.postedFeedId("zcash"), UNIT = 1_000_000n, P0 = 88_000_000_000n, PERIOD = 900;
const T = 1_780_598_700n;
const PACKET = 1232;
/** The app's rule (apps/stook/src/lib/path.ts): "Not sure" is ±1.2 spreads. */
const UNSURE_C = 1.2;

/** The band of bins within ±c spreads of the round's middle, as the app picks it. */
function bandAround(l: L.LadderAccount, c: number): L.Shape {
  const sum = Number(l.curve.sum), p = l.curve.w.map((w) => Number(w) / sum);
  let m = 0, v = 0;
  p.forEach((x, i) => { m += i * x; });
  p.forEach((x, i) => { v += (i - m) ** 2 * x; });
  const h = c * Math.sqrt(v);
  const lo = Math.max(0, Math.ceil(m - h - 0.5)), hi = Math.min(L.BINS - 1, Math.floor(m + h - 0.5));
  return L.band(Math.min(lo, hi), Math.max(lo, hi));
}

describe("The Cone: one path transaction across four rounds", () => {
  it("lands four calls in one signed transaction under the packet limit, pays each on its own, and fails whole when a leg is locked", async () => {
    const svm = new LiteSVM().withSigverify(false);
    svm.addProgramFromFile(PROGRAM.toBase58() as any, SO);
    const ctx = new SvmContext(svm);
    const put = (k: PublicKey, owner: PublicKey, data: Uint8Array) => ctx.setAccount(k, { executable: false, owner, lamports: 10_000_000n, data });
    const rich = (k: PublicKey) => svm.airdrop(k.toBase58() as any, 10_000_000_000n as any);
    const boss = Keypair.generate(), keeper = Keypair.generate(), user = Keypair.generate(), mint = Keypair.generate().publicKey;
    [boss.publicKey, keeper.publicKey, user.publicKey, L.POSTER].forEach(rich);
    const d = Buffer.alloc(MINT_SIZE);
    MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 10n ** 15n, decimals: 6, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, d);
    put(mint, TOKEN_PROGRAM_ID, d);
    const tokenAt = (k: PublicKey, owner: PublicKey, amount: bigint) => {
      const b = Buffer.alloc(ACCOUNT_SIZE);
      AccountLayout.encode({ mint, owner, amount, delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, b);
      put(k, TOKEN_PROGRAM_ID, b); return k;
    };
    const fund = (owner: PublicKey, amount: bigint) => tokenAt(Keypair.generate().publicKey, owner, amount);

    /** Build a transaction the way the app's send() does: heap frame, compute limit, priority fee, then `ixs`. */
    const build = (ixs: TransactionInstruction[], units: number, by: PublicKey) => {
      const tx = new Transaction().add(...L.withHeap(ixs, units, 50_000));
      svm.expireBlockhash(); tx.recentBlockhash = svm.latestBlockhash() as any; tx.feePayer = by;
      tx.compileMessage();
      const signers = new Set([by.toBase58(), ...ixs.flatMap((ix) => ix.keys.filter((x) => x.isSigner).map((x) => x.pubkey.toBase58()))]);
      tx.signatures = [];
      for (const k of signers) tx.signatures.push({ publicKey: new PublicKey(k), signature: Buffer.alloc(64, 1) });
      return tx;
    };
    const run = async (tx: Transaction) => {
      const r = await ctx.banksClient.tryProcessTransaction(tx);
      return { err: r.result, logs: (r.meta?.logMessages ?? []).join("\n"), units: Number(r.meta?.computeUnitsConsumed ?? 0n) };
    };
    const ok = async (ix: TransactionInstruction, by: PublicKey) => { const r = await run(build([ix], 1_400_000, by)); expect(r.err, r.logs).toBeNull(); };
    const account = (k: PublicKey): any => svm.getAccount(k.toBase58() as any);
    const raw = (k: PublicKey) => new Uint8Array(account(k).data);
    const exists = (k: PublicKey) => { const a = account(k); return !!a && BigInt(a.lamports ?? 0) > 0n; };
    const balance = (k: PublicKey) => AccountLayout.decode(Buffer.from(raw(k))).amount;
    const now = () => BigInt((svm.getClock() as any).unixTimestamp);
    const at = (t: bigint) => L.derivePostedPrice(FEED, t, PROGRAM);
    const post = (t: bigint, price: bigint) => ok(L.postPriceIx({ poster: L.POSTER, feedId: FEED, at: t, price, programId: PROGRAM }), L.POSTER);

    // ── a warm fifteen-minute series ────────────────────────────────────────
    const ser = testSeries(FEED, mint, T, boss.publicKey, PROGRAM, PERIOD);
    const i = ser.index, close = (j: number) => ser.closeOf(j);
    await ok(L.initializeProtocolIx(boss.publicKey, boss.publicKey, PROGRAM), boss.publicKey);
    await ok(ser.createIx(), boss.publicKey);
    const closes = warmCloses(ser.indexOf, ser.closeOf, close(i - 4) - 60n, P0);
    warpClockTo(ctx, closes.at(-1)!.at + 1n);
    for (const c of closes) {
      await post(c.at, c.price);
      await ok(L.observeSeriesIx(ser.series, user.publicKey, at(c.at), c.index, PROGRAM), user.publicKey);
    }

    // ── four rounds, made by the keeper with their own vaults (no house) ─────
    warpClockTo(ctx, close(i - 4) - 600n);
    const keeperToken = fund(keeper.publicKey, 100_000n * UNIT);
    // The wallet's coins sit in its associated account: the path makes it idempotently.
    const userToken = tokenAt(getAssociatedTokenAddressSync(mint, user.publicKey, false, TOKEN_PROGRAM_ID), user.publicKey, 10_000n * UNIT);
    const rounds = [0, 1, 2, 3].map((j) => {
      const ladder = L.deriveLadderPda({ series: ser.series, index: i + j }, PROGRAM);
      return { j, index: i + j, ladder, l: () => L.decodeLadder(raw(ladder)), refs: () => L.ladderRefs(ladder, L.decodeLadder(raw(ladder)), TOKEN_PROGRAM_ID, PROGRAM) };
    });
    for (const r of rounds) {
      await ok(L.createLadderIx({ series: ser.series, index: r.index, quoteMint: mint, creator: keeper.publicKey, creatorToken: keeperToken, tokenProgram: TOKEN_PROGRAM_ID, seed: 1_000n * UNIT, maxGross: 1_000n * UNIT, programId: PROGRAM }), keeper.publicKey);
    }
    // Each opens on the close four rounds back. All four are open after close(i-1).
    for (const r of rounds) {
      const o = close(r.index - 4);
      warpClockTo(ctx, o + 5n);
      await post(o, P0);
      await ok(L.openLadderIx(r.refs(), user.publicKey, at(o), ser.series), user.publicKey);
    }
    expect(rounds.map((r) => r.l().status)).toEqual(["open", "open", "open", "open"]);
    // Round i now has under fifteen minutes left: its fee is ramping.
    expect(close(i) - now()).toBeLessThan(900n);

    /** The path as the app builds it: ensureAta, then one trade per leg. Limits as useCallOrder: maxGrossFor(total, [fee]). */
    const path = (legs: { r: (typeof rounds)[number]; shape: L.Shape; shares: bigint }[]) => {
      const t = now();
      const quotes = legs.map(({ r, shape, shares }) => { const l = r.l(); return L.quoteTrade({ curve: l.curve, b: L.depthAt(l, t), feeBps: L.feeBpsAt(l, t), decimals: l.decimals }, shape, shares); });
      const ixs = [
        createAssociatedTokenAccountIdempotentInstruction(user.publicKey, userToken, user.publicKey, mint, TOKEN_PROGRAM_ID),
        ...legs.map(({ r, shape, shares }, n) => L.tradeLadderIx(r.refs(), { user: user.publicKey, userToken, shape, shares, limit: L.maxGrossFor(quotes[n]!.total, [undefined]) })),
      ];
      const units = Math.min(1_400_000, legs.reduce((s, x) => s + L.tradeComputeUnits(x.shape), 0) + 20_000);
      return { tx: build(ixs, units, user.publicKey), units, quotes };
    };

    // ── (a) one transaction, four widest bands, under the packet and the compute limit ──
    const shapes = rounds.map((r) => bandAround(r.l(), UNSURE_C));
    for (const s of shapes) expect(s.hi - s.lo + 1).toBeGreaterThanOrEqual(3);
    const shares = 20n * UNIT;
    const p1 = path(rounds.map((r, n) => ({ r, shape: shapes[n]!, shares })));
    const size = p1.tx.serialize({ verifySignatures: false }).length;
    const keys = p1.tx.compileMessage().accountKeys.length;
    console.log(`path tx: ${size} bytes, ${keys} accounts, ${p1.units} CU requested`);
    expect(size).toBeLessThanOrEqual(PACKET);
    const had = balance(userToken);
    const r1 = await run(p1.tx);
    expect(r1.err, r1.logs).toBeNull();
    console.log(`path tx: ${r1.units} CU used`);
    expect(r1.units).toBeLessThanOrEqual(p1.units);
    // What left the wallet is the four quotes, to the unit: each leg priced at its own fee and depth.
    expect(had - balance(userToken)).toBe(p1.quotes.reduce((s, q) => s + q.total, 0n));
    expect(p1.quotes[0]!.fee).toBe(L.feeOn(p1.quotes[0]!.amount, L.feeBpsAt(rounds[0]!.l(), now())));

    // ── (b) four positions with the shapes asked for ───────────────────────
    for (const [n, r] of rounds.entries()) {
      const pos = L.decodeLadderPosition(raw(L.deriveLadderPosition(r.ladder, user.publicKey, shapes[n]!, PROGRAM)));
      expect(pos.shape).toEqual(shapes[n]);
      expect(pos.shares).toBe(shares);
    }

    // ── (e) the fee ramp on a fifteen-minute round: 2% until 15 min out, 5% at the lock ──
    const l0 = rounds[0]!.l();
    expect(L.feeBpsAt(l0, close(i) - 900n)).toBe(200);
    expect(L.feeBpsAt(l0, close(i) - 600n)).toBe(320);
    expect(L.feeBpsAt(l0, l0.locksAt)).toBe(500);

    // ── (d) a leg past its lock fails the whole transaction; nothing is left ──
    warpClockTo(ctx, close(i) - 149n);
    const other = rounds.map((r) => L.band(10 + r.j, 12 + r.j));
    const had2 = balance(userToken);
    const bad = await run(path(rounds.map((r, n) => ({ r, shape: other[n]!, shares: UNIT }))).tx);
    expect(bad.err).not.toBeNull();
    expect(bad.logs).toContain("LadderNotOpen");
    expect(balance(userToken)).toBe(had2);
    for (const [n, r] of rounds.entries()) expect(exists(L.deriveLadderPosition(r.ladder, user.publicKey, other[n]!, PROGRAM))).toBe(false);
    // Trimmed to the three open legs (the app's 90 s rule), it lands.
    const trimmed = await run(path(rounds.slice(1).map((r, n) => ({ r, shape: other[n + 1]!, shares: UNIT }))).tx);
    expect(trimmed.err, trimmed.logs).toBeNull();

    // ── (c) each leg settles on its own: hits pay shares × h, misses pay 0 ──
    // Rounds i and i+2 close at P0 (inside the band); i+1 and i+3 close far above it.
    const closesAt = [P0, (P0 * 13n) / 10n, P0, (P0 * 13n) / 10n];
    for (const r of rounds) {
      const s = close(r.index);
      warpClockTo(ctx, s + 5n);
      // Round i+3's open price was posted at close(i-1); the others' closes are new.
      await post(s, closesAt[r.j]!);
      await ok(L.settleLadderIx(r.refs(), ser.series, user.publicKey, at(s), userToken), user.publicKey);
      expect(r.l().status).toBe("settled");
    }
    const hits: boolean[] = [];
    for (const [n, r] of rounds.entries()) {
      const lv = L.level(shapes[n]!, r.l().settledBin!);
      hits.push(lv > 0);
      const before = balance(userToken);
      await ok(L.redeemLadderIx(r.refs(), user.publicKey, userToken, shapes[n]!), user.publicKey);
      expect(balance(userToken) - before).toBe(shares * BigInt(lv));
    }
    expect(hits).toEqual([true, false, true, false]);
  });
});
