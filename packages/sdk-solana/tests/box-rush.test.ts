// The 15-minute rounds on LiteSVM: a fifteen-minute series on posted CoinGecko prices.
// Each round trades an hour, so four overlap; a round funded ahead opens at
// the close of the round four before it, on that close's posted price, so
// one account settles one round and opens the next. Short rounds thin toward
// their lock and take deposits only while seeding. An old price's account
// is closed and its rent goes back to the poster. (Sigverify is off, so the
// test can act as the poster; the program's own signer check still runs.)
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
const SO = process.env.STOOK_SO ?? resolve(__dirname, "../../../target/deploy/sooth_core.so");
const FEED = L.postedFeedId("zcash"), UNIT = 1_000_000n, P0 = 88_000_000_000n, PERIOD = 900;
// A whole quarter hour, far enough past the warm-up.
const T = 1_780_598_700n;

describe("The Cone: a fifteen-minute series", () => {
  it("overlaps four hour-long rounds, chains a settle and an open on one posted price, and closes the price after eight days", async () => {
    const svm = new LiteSVM().withSigverify(false);
    svm.addProgramFromFile(PROGRAM.toBase58() as any, SO);
    const ctx = new SvmContext(svm);
    const put = (k: PublicKey, owner: PublicKey, data: Uint8Array) => ctx.setAccount(k, { executable: false, owner, lamports: 10_000_000n, data });
    const rich = (k: PublicKey) => svm.airdrop(k.toBase58() as any, 10_000_000_000n as any);
    const boss = Keypair.generate(), keeper = Keypair.generate(), lp = Keypair.generate(), user = Keypair.generate(), mint = Keypair.generate().publicKey;
    [boss.publicKey, keeper.publicKey, lp.publicKey, user.publicKey, L.POSTER].forEach(rich);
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
    const account = (k: PublicKey): any => svm.getAccount(k.toBase58() as any);
    const raw = (k: PublicKey) => new Uint8Array(account(k).data);
    const gone = (k: PublicKey) => { const a = account(k); return !a || BigInt(a.lamports ?? 0) === 0n; };
    const lamports = (k: PublicKey) => BigInt(account(k)?.lamports ?? 0);
    const balance = (k: PublicKey) => AccountLayout.decode(Buffer.from(raw(k))).amount;
    const now = () => BigInt((svm.getClock() as any).unixTimestamp);
    const at = (t: bigint) => L.derivePostedPrice(FEED, t, PROGRAM);
    const post = (t: bigint, price: bigint) => ok(L.postPriceIx({ poster: L.POSTER, feedId: FEED, at: t, price, programId: PROGRAM }), L.POSTER);

    // ── a warm fifteen-minute series ────────────────────────────────────────
    const ser = testSeries(FEED, mint, T, boss.publicKey, PROGRAM, PERIOD);
    const i = ser.index, close = (j: number) => ser.closeOf(j);
    expect(close(i)).toBe(T);
    const treasuryToken = fund(boss.publicKey, 0n);
    await ok(L.initializeProtocolIx(boss.publicKey, boss.publicKey, PROGRAM), boss.publicKey);
    await ok(ser.createIx(), boss.publicKey);
    const closes = warmCloses(ser.indexOf, ser.closeOf, close(i - 4) - 60n, P0);
    warpClockTo(ctx, closes.at(-1)!.at + 1n);
    for (const c of closes) {
      await post(c.at, c.price);
      await ok(L.observeSeriesIx(ser.series, user.publicKey, at(c.at), c.index, PROGRAM), user.publicKey);
    }
    expect(L.warmedUp(L.decodeSeries(raw(ser.series)))).toBe(true);

    // ── five rounds funded ten minutes before the first opens ───────────────
    warpClockTo(ctx, close(i - 4) - 600n);
    const keeperToken = fund(keeper.publicKey, 100_000n * UNIT), lpToken = fund(lp.publicKey, 10_000n * UNIT), userToken = fund(user.publicKey, 10_000n * UNIT);
    const rounds = [0, 1, 2, 3, 4].map((j) => {
      const ladder = L.deriveLadderPda({ series: ser.series, index: i + j }, PROGRAM);
      return { j, index: i + j, ladder, l: () => L.decodeLadder(raw(ladder)), refs: () => L.ladderRefs(ladder, L.decodeLadder(raw(ladder)), TOKEN_PROGRAM_ID, PROGRAM) };
    });
    for (const r of rounds) {
      await ok(L.createLadderIx({ series: ser.series, index: r.index, quoteMint: mint, creator: keeper.publicKey, creatorToken: keeperToken, tokenProgram: TOKEN_PROGRAM_ID, seed: 3_000n * UNIT, maxGross: 3_000n * UNIT, programId: PROGRAM }), keeper.publicKey);
      const l = r.l();
      // An hour long, opening on the close four rounds back, locking 2.5 min out.
      expect([l.opensAt, l.locksAt, l.settlesAt]).toEqual([close(r.index - 4), close(r.index) - 150n, close(r.index)]);
      expect(L.roundTerms(L.decodeSeries(raw(ser.series)), r.index, close(i - 4) - 600n)).toMatchObject({ opensAt: l.opensAt, locksAt: l.locksAt });
      expect(l.thins).toBe(true);
    }
    // A second layer joins the last round while it is still seeding.
    const last = rounds[4]!;
    await ok(L.joinLadderIx(last.refs(), { lp: lp.publicKey, lpToken, index: 0, deposit: 1_000n * UNIT, expectedSeq: 0n, maxGross: 1_000n * UNIT }), lp.publicKey);

    // ── rounds i..i+3 open one per close; all four trade at once ────────────
    const shapes: L.Shape[] = [];
    const trade = async (r: (typeof rounds)[number], shape: L.Shape, shares: bigint) => {
      const l = r.l(), t = now();
      const q = L.quoteTrade({ curve: l.curve, b: L.depthAt(l, t), feeBps: L.feeBpsAt(l, t), decimals: l.decimals }, shape, shares);
      const had = balance(userToken);
      await ok(L.tradeLadderIx(r.refs(), { user: user.publicKey, userToken, shape, shares, limit: q.total }), user.publicKey);
      // The SDK prices a thinning round's trade, fee ramp included, to the unit.
      expect(had - balance(userToken)).toBe(q.total);
      expect(r.l().curve.w).toEqual(q.curve.w);
      return q;
    };
    for (const r of rounds.slice(0, 4)) {
      const o = close(r.index - 4);
      warpClockTo(ctx, o + 5n);
      await post(o, P0);
      await ok(L.openLadderIx(r.refs(), user.publicKey, at(o), ser.series), user.publicKey);
      expect(r.l().status).toBe("open");
      expect(L.feeBpsAt(r.l(), now())).toBe(200);
      const shape = { lo: 30, hi: 33, h: 1 };
      shapes.push(shape);
      await trade(r, shape, 10n * UNIT);
    }
    expect(rounds.slice(0, 4).map((r) => r.l().status)).toEqual(["open", "open", "open", "open"]);
    // Opened, a thinning round takes no more deposits: its layers must stay alike.
    await refused(L.joinLadderIx(rounds[3]!.refs(), { lp: lp.publicKey, lpToken, index: 0, deposit: 1_000n * UNIT, expectedSeq: rounds[3]!.l().curveSeq, maxGross: 1_000n * UNIT }), lp.publicKey, "LadderNotJoinable");

    // Ten minutes before round i closes: its depth has thinned and its fee is ramping.
    warpClockTo(ctx, close(i) - 600n);
    const late = rounds[0]!.l();
    expect(L.depthAt(late, now()) < late.b).toBe(true);
    expect(L.feeBpsAt(late, now())).toBe(320);
    const q = await trade(rounds[0]!, { lo: 31, hi: 32, h: 1 }, 5n * UNIT);
    expect(q.fee).toBe(L.feeOn(q.amount, 320));

    // ── one posted price settles round i and opens round i+4 ────────────────
    warpClockTo(ctx, close(i) + 5n);
    await post(close(i), P0);
    const shared = at(close(i));
    await ok(L.settleLadderIx(rounds[0]!.refs(), ser.series, user.publicKey, shared, userToken), user.publicKey);
    await ok(L.openLadderIx(last.refs(), user.publicKey, shared, ser.series), user.publicKey);
    expect([rounds[0]!.l().status, last.l().status, last.l().p0]).toEqual(["settled", "open", P0]);
    expect(last.l().opensAt).toBe(rounds[0]!.l().settlesAt);
    shapes.push({ lo: 30, hi: 33, h: 1 });
    await trade(last, shapes[4]!, 10n * UNIT);

    // ── the rest settle at their closes ─────────────────────────────────────
    for (const r of rounds.slice(1)) {
      const s = close(r.index);
      warpClockTo(ctx, s + 5n);
      await post(s, P0);
      await ok(L.settleLadderIx(r.refs(), ser.series, user.publicKey, at(s), userToken), user.publicKey);
      expect(r.l().status).toBe("settled");
    }

    // ── everyone is paid, every round closes ────────────────────────────────
    const keeperOf = fund(keeper.publicKey, 0n);
    for (const r of rounds) {
      const before = balance(userToken), l = r.l();
      await ok(L.redeemLadderIx(r.refs(), user.publicKey, userToken, shapes[r.j]!), user.publicKey);
      expect(balance(userToken) - before).toBe(10n * UNIT * BigInt(L.level(shapes[r.j]!, l.settledBin!)));
      if (r.j === 0) await ok(L.redeemLadderIx(r.refs(), user.publicKey, userToken, { lo: 31, hi: 32, h: 1 }), user.publicKey);
      // What the SDK says each layer is owed is what it is paid.
      const layers = r.j === 4 ? [[keeper, keeperOf], [lp, lpToken]] as const : [[keeper, keeperOf]] as const;
      for (const [who, token] of layers) {
        const t = L.decodeLadderTranche(raw(L.deriveLadderTranche(r.ladder, who.publicKey, 0, PROGRAM)));
        const owed = L.trancheOwed(r.l(), t)!;
        const had = balance(token);
        await ok(L.claimLpIx(r.refs(), who.publicKey, token, 0), who.publicKey);
        expect(balance(token) - had).toBe(owed.principal + owed.fees);
      }
      expect(r.l().lpPool).toBe(0n);
      await ok(L.collectLadderFeesIx(r.refs(), user.publicKey, keeperOf, treasuryToken), user.publicKey);
      await ok(L.closeLadderIx(r.refs(), user.publicKey, keeper.publicKey, treasuryToken), user.publicKey);
      expect(gone(r.ladder)).toBe(true);
    }

    // ── an old posted price is closed, its rent back to the poster ──────────
    const closeIx = (posted: PublicKey, poster?: PublicKey) => L.closePostedPriceIx({ closer: user.publicKey, posted, poster, programId: PROGRAM });
    await refused(closeIx(shared), user.publicKey, "PostedTooYoung");
    warpClockTo(ctx, close(i) + L.POSTED_MAX_AGE_SECS + L.POSTED_CLOSE_MARGIN_SECS);
    expect(L.postedClosable(close(i), now())).toBe(false);
    await refused(closeIx(shared), user.publicKey, "PostedTooYoung");
    warpClockTo(ctx, close(i) + L.POSTED_MAX_AGE_SECS + L.POSTED_CLOSE_MARGIN_SECS + 1n);
    expect(L.postedClosable(close(i), now())).toBe(true);
    // Only a posted price of this program: not a token account, not a series.
    await refused(closeIx(userToken), user.publicKey, "AccountOwnedByWrongProgram");
    await refused(closeIx(ser.series), user.publicKey, "AccountDiscriminatorMismatch");
    // The rent goes to the poster, no one else.
    await refused(closeIx(shared, user.publicKey), user.publicKey, "Unauthorized");
    const rent = lamports(shared), had = lamports(L.POSTER);
    await ok(closeIx(shared), user.publicKey);
    expect(gone(shared)).toBe(true);
    expect(lamports(L.POSTER) - had).toBe(rent);
    // And that instant can never be posted again, with this price or another.
    await refused(L.postPriceIx({ poster: L.POSTER, feedId: FEED, at: close(i), price: P0 * 2n, programId: PROGRAM }), L.POSTER, "OracleStale");
  });
});
