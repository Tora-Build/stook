// The shared pot: one house funds a fifteen-minute series' overlapping
// rounds, on LiteSVM against the real program binary (posted CoinGecko
// prices, so sigverify is off and the test can act as the poster).
//
//   1. a coin with a 1% transfer fee: LPs pay the fee once, on the way in and
//      out; five live rounds take 1% of the fund each and give it back with
//      no transfer at all; deposits and withdrawals asked while rounds are
//      live are priced at the daily drain, on every round's result
//   2. the program's limits: the live cap, the lead limit, voids come back
//      whole, a 20% drawdown pauses new rounds until the protocol rearms the
//      pot, and the daily drain
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { ACCOUNT_SIZE, AccountLayout, MINT_SIZE, MintLayout, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { LiteSVM } from "litesvm";
import { SvmContext } from "./fixtures/svm";
import { warpClockTo } from "./fixtures/setup";
import * as L from "../src/ladder/index";
import { testSeries, warmCloses } from "./fixtures/series";

const PROGRAM = new PublicKey("55kGEMHJyNbD3qcdonCD8UPTqzM85yg2kr6M5UF5P353");
const SO = process.env.STOOK_SO ?? resolve(__dirname, "../../../target/deploy/sooth_core.so");
const FEE_MINT = new Uint8Array(Buffer.from(readFileSync(resolve(__dirname, "fixtures/stook-mint.hex"), "utf8").trim(), "hex"));
const FEE_ACCOUNT_TAIL = Buffer.from([2, 2, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const FEED = L.postedFeedId("zcash"), UNIT = 1_000_000n, P0 = 88_000_000_000n, PERIOD = 900;
const SPAN = 3_600n;
/** A midnight UTC: the daily drain. */
const D0 = 1_780_617_600n;

function boot(feeCoin: boolean, firstClose: bigint) {
  const svm = new LiteSVM().withSigverify(false);
  svm.addProgramFromFile(PROGRAM.toBase58() as any, SO);
  const ctx = new SvmContext(svm);
  const put = (k: PublicKey, owner: PublicKey, data: Uint8Array) => ctx.setAccount(k, { executable: false, owner, lamports: 10_000_000n, data });
  const tokenProgram = feeCoin ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const mint = Keypair.generate().publicKey;
  if (feeCoin) put(mint, TOKEN_2022_PROGRAM_ID, FEE_MINT);
  else {
    const d = Buffer.alloc(MINT_SIZE);
    MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 10n ** 15n, decimals: 6, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, d);
    put(mint, TOKEN_PROGRAM_ID, d);
  }
  const fund = (owner: PublicKey, amount: bigint) => {
    const k = Keypair.generate().publicKey, b = Buffer.alloc(ACCOUNT_SIZE);
    AccountLayout.encode({ mint, owner, amount, delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, b);
    put(k, tokenProgram, feeCoin ? Buffer.concat([b, FEE_ACCOUNT_TAIL]) : b); return k;
  };
  const who = (tokens = 200_000n) => { const kp = Keypair.generate(); svm.airdrop(kp.publicKey.toBase58() as any, 100_000_000_000n as any); return { kp, key: kp.publicKey, token: fund(kp.publicKey, tokens * UNIT) }; };
  svm.airdrop(L.POSTER.toBase58() as any, 100_000_000_000n as any);
  const boss = who(0n), keeper = who(), alice = who(), bob = who(), carol = who(), trader = who(10_000_000n);
  const treasuryToken = fund(boss.key, 0n);

  const send = async (ix: TransactionInstruction, by: PublicKey) => {
    const tx = new Transaction().add(ComputeBudgetProgram.requestHeapFrame({ bytes: 262144 }), ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ix);
    svm.expireBlockhash(); tx.recentBlockhash = svm.latestBlockhash() as any; tx.feePayer = by;
    tx.compileMessage();
    tx.signatures = [];
    for (const k of new Set([by.toBase58(), ...ix.keys.filter((x) => x.isSigner).map((x) => x.pubkey.toBase58())])) tx.signatures.push({ publicKey: new PublicKey(k), signature: Buffer.alloc(64, 1) });
    const r = await ctx.banksClient.tryProcessTransaction(tx);
    return { err: r.result, logs: (r.meta?.logMessages ?? []).join("\n") };
  };
  const ok = async (ix: TransactionInstruction, by: PublicKey) => { const r = await send(ix, by); expect(r.err, String(r.err) + "\n" + r.logs).toBeNull(); };
  const refused = async (ix: TransactionInstruction, by: PublicKey, why: string) => { const r = await send(ix, by); expect(r.err, `expected ${why}`).not.toBeNull(); expect(r.logs).toContain(why); };
  const account = (k: PublicKey): any => svm.getAccount(k.toBase58() as any);
  const raw = (k: PublicKey) => new Uint8Array(account(k).data);
  const exists = (k: PublicKey) => { const a = account(k); return !!a && BigInt(a.lamports ?? 0) > 0n; };
  const lamports = (k: PublicKey) => BigInt(account(k)?.lamports ?? 0);
  const balance = (k: PublicKey) => AccountLayout.decode(Buffer.from(raw(k).slice(0, ACCOUNT_SIZE))).amount;
  const now = () => BigInt((svm.getClock() as any).unixTimestamp);
  const warp = (t: bigint) => warpClockTo(ctx, t);
  const at = (t: bigint) => L.derivePostedPrice(FEED, t, PROGRAM);
  const post = async (t: bigint, price = P0) => { if (!exists(at(t))) await ok(L.postPriceIx({ poster: L.POSTER, feedId: FEED, at: t, price, programId: PROGRAM }), L.POSTER); };
  const fee = feeCoin ? L.classifyMint(FEE_MINT, 0n).transferFee : undefined;
  const gross = (net: bigint) => L.maxGrossFor(net, [fee], 0n);

  const ser = testSeries(FEED, mint, firstClose, boss.key, PROGRAM, PERIOD);
  const close = (j: number) => ser.closeOf(j);
  const house = L.deriveHouse(ser.series, PROGRAM), hv = L.deriveHouseVault(house, PROGRAM);
  const H = { house, quoteMint: mint, tokenProgram, programId: PROGRAM, series: ser.series };
  const hs = () => L.decodeHouse(raw(house));
  const series = () => L.decodeSeries(raw(ser.series));
  const stake = (w: { key: PublicKey }) => L.decodeHouseStake(raw(L.deriveHouseStake(house, w.key, PROGRAM)));
  const epochOf = (w: { key: PublicKey }) => { const k = L.deriveHouseStake(house, w.key, PROGRAM); return exists(k) ? L.epochFor(house, hs(), stake(w), PROGRAM) : undefined; };
  const deposit = (w: { key: PublicKey; token: PublicKey }, net: bigint) => L.houseDepositIx(H, w.key, w.token, net, epochOf(w), gross(net));
  const round = (index: number) => {
    const ladder = L.deriveLadderPda({ series: ser.series, index }, PROGRAM);
    const l = () => L.decodeLadder(raw(ladder));
    return { index, ladder, l, refs: () => L.ladderRefs(ladder, l(), tokenProgram, PROGRAM), live: () => exists(ladder) };
  };
  const start = (index: number, by = keeper.key) => L.houseStartIx(H, by, index);
  const collect = (r: ReturnType<typeof round>, h = hs()) => L.houseCollectRoundIx(H, trader.key, r.ladder, r.l(), h);
  /** What a round's books still owe out of the shared vault. A void's pots
   *  are its denominators and never shrink: the pot's part is owed only until
   *  it is booked home, the traders' only while a line is open. */
  const owedBy = (r: { ladder: PublicKey; l: () => L.LadderAccount }) => {
    const l = r.l(), home = !exists(L.deriveLadderTranche(r.ladder, house, 0, PROGRAM));
    const fees = l.feesLp + l.feesCreator + l.feesProtocol;
    if (l.status === "void") return (home ? 0n : l.voidLpPot) + (l.openPositions > 0 ? l.voidTraderPot : 0n) + fees;
    return l.cash + l.lpPool + fees;
  };
  /** The vault holds what the pot and every round still open owe. */
  const solvent = (rounds: ReturnType<typeof round>[]) => {
    const h = hs();
    const owed = h.assets + h.pendingDeposits + h.claimable + rounds.filter((r) => r.live()).reduce((a, r) => a + owedBy(r), 0n);
    expect(balance(hv) >= owed, `vault ${balance(hv)} < owed ${owed}`).toBe(true);
  };

  const setUp = async () => {
    await ok(L.initializeProtocolIx(boss.key, boss.key, PROGRAM), boss.key);
    await ok(ser.createIx(), boss.key);
    const closes = warmCloses(ser.indexOf, ser.closeOf, close(ser.index - 4) - 60n, P0);
    warp(closes.at(-1)!.at + 1n);
    for (const c of closes) {
      await post(c.at, c.price);
      await ok(L.observeSeriesIx(ser.series, trader.key, at(c.at), c.index, PROGRAM), trader.key);
    }
    if (feeCoin) await ok(L.approveQuoteMintIx(boss.key, mint, PROGRAM), boss.key);
    await ok(L.createHouseIx({ payer: keeper.key, series: ser.series, quoteMint: mint, tokenProgram, issuerTrusted: feeCoin, programId: PROGRAM }), keeper.key);
  };
  return { svm, mint, tokenProgram, fee, gross, boss, keeper, alice, bob, carol, trader, treasuryToken, ok, refused, raw, exists, lamports, balance, now, warp, at, post, ser, close, house, hv, H, hs, series, stake, epochOf, deposit, round, start, collect, solvent, setUp, fund };
}

describe("the shared pot on a coin with a 1% transfer fee", () => {
  it("funds five overlapping rounds from one fund, moves no token between them, and prices the queue at the drain", async () => {
    // 18:45 UTC: far from the drain.
    const T = 1_780_598_700n;
    const e = boot(true, T);
    const { ok, refused, hs, balance, hv, close, round, start, collect, solvent, trader, alice, bob, carol, keeper } = e;
    await e.setUp();
    const i = e.ser.index;

    // ── LPs pay the coin's fee once, on the way in ──────────────────────────
    await ok(e.deposit(alice, 60_000n * UNIT), alice.key);
    await ok(e.deposit(bob, 40_000n * UNIT), bob.key);
    expect(balance(alice.token)).toBe(200_000n * UNIT - e.gross(60_000n * UNIT));
    expect(hs().assets).toBe(100_000n * UNIT);
    expect([hs().liveRounds, hs().peakPrice]).toEqual([0, 0n]);
    const fundValue = () => hs().assets + hs().inRound;

    // ── five rounds, each started ten minutes before it opens ───────────────
    const rounds = [0, 1, 2, 3, 4].map((j) => round(i + j));
    for (const r of rounds) {
      const j = r.index - i;
      e.warp(close(r.index - 4) - 600n);
      // A round further ahead is refused: nobody can tie the pot up in advance.
      await refused(start(r.index + 1), keeper.key, "LadderBadTimes");
      expect(L.startBlocked(hs(), e.series(), r.index + 1, e.now())).toBe("too far ahead");
      expect(L.startBlocked(hs(), e.series(), r.index, e.now())).toBeNull();
      const before = hs(), v0 = balance(hv);
      await ok(start(r.index), keeper.key);
      const h = hs(), l = r.l();
      // 1% of everything behind the shares, in the vault and in live rounds.
      const want = L.multiCommit(before.assets, before.inRound);
      expect(want).toBe((before.assets + before.inRound) / 100n);
      expect(l.depositTotal).toBe(want);
      expect([h.assets, h.inRound, h.liveRounds]).toEqual([before.assets - want, before.inRound + want, j + 1]);
      expect(h.round!.equals(r.ladder)).toBe(true);
      expect([l.sharedVault, l.vault.equals(e.hv), l.creator.equals(keeper.key)]).toEqual([true, true, true]);
      expect(balance(hv)).toBe(v0);                                           // no token moved
      if (j === 0) expect(h.peakPrice).toBe(L.sharePrice(100_000n * UNIT, h.totalShares));
      solvent(rounds);
      if (j < 4) {
        // It opens on the close four rounds back.
        e.warp(close(r.index - 4) + 5n);
        await e.post(close(r.index - 4));
        await ok(L.openLadderIx(r.refs(), trader.key, e.at(close(r.index - 4)), e.ser.series), trader.key);
      }
    }
    expect(rounds.map((r) => r.l().status)).toEqual(["open", "open", "open", "open", "seeding"]);
    expect(fundValue()).toBe(100_000n * UNIT);
    // The daily collect is not for a pot.
    await refused(L.houseCollectIx(e.H, trader.key, hs()), trader.key, "HouseMultiOnly");
    // Nobody joins a pot's round directly.
    await refused(L.joinLadderIx(rounds[4]!.refs(), { lp: carol.key, lpToken: carol.token, index: 0, deposit: 500n * UNIT, expectedSeq: 0n, maxGross: e.gross(500n * UNIT) }), carol.key, "HouseRoundJoin");

    // ── trades in two rounds ────────────────────────────────────────────────
    const lines: { r: ReturnType<typeof round>; shape: L.Shape }[] = [];
    for (const r of rounds.slice(0, 2)) {
      const l = r.l(), W = L.binFor(P0, l.p0, l.stepBps);
      for (const shape of [{ lo: W - 1, hi: W + 1, h: 1 }, { lo: 0, hi: W - 6, h: 1 }]) {
        const q = L.quoteTrade({ curve: r.l().curve, b: L.depthAt(r.l(), e.now()), feeBps: L.feeBpsAt(r.l(), e.now()), decimals: 6 }, shape, 400n * UNIT);
        await ok(L.tradeLadderIx(r.refs(), { user: trader.key, userToken: trader.token, shape, shares: 400n * UNIT, limit: e.gross(q.total) }), trader.key);
        lines.push({ r, shape });
      }
    }
    solvent(rounds);

    // ── asked while rounds are live: queued for the drain ───────────────────
    await ok(e.deposit(carol, 5_000n * UNIT), carol.key);
    const aliceOut = e.stake(alice).shares / 2n;
    await ok(L.houseWithdrawIx(e.H, alice.key, alice.token, aliceOut), alice.key);
    expect([hs().pendingDeposits, hs().pendingWithdrawShares, hs().claimable]).toEqual([5_000n * UNIT, aliceOut, 0n]);
    expect(e.stake(carol).shares).toBe(0n);
    // Nothing is final yet.
    await refused(collect(rounds[0]!), trader.key, "LadderNotFinal");

    // ── each round settles at its close and is booked home on its own ───────
    for (const r of rounds) {
      const s = close(r.index);
      e.warp(s + 5n);
      await e.post(s);
      await ok(L.settleLadderIx(r.refs(), e.ser.series, trader.key, e.at(s), trader.token), trader.key);
      if (r === rounds[0]) {
        // The same posted price opens the fifth round.
        await ok(L.openLadderIx(rounds[4]!.refs(), trader.key, e.at(s), e.ser.series), trader.key);
      }
      for (const x of lines.filter((x) => x.r === r)) await ok(L.redeemLadderIx(r.refs(), trader.key, trader.token, x.shape), trader.key);
      solvent(rounds);

      const before = hs(), l = r.l(), v0 = balance(hv), rent0 = e.lamports(keeper.key);
      const tranche = L.deriveLadderTranche(r.ladder, e.house, 0, PROGRAM);
      const t = L.decodeLadderTranche(e.raw(tranche)), rent = e.lamports(tranche);
      const owed = L.trancheOwed(l, t)!;
      if (before.liveRounds > 1) {
        // Nothing is priced while other rounds are live: no epoch record.
        await refused(collect(r, { ...before, liveRounds: 1 }), trader.key, "HouseBusy");
        await ok(collect(r), trader.key);
        const h = hs();
        expect(h.liveRounds).toBe(before.liveRounds - 1);
        expect(h.inRound).toBe(before.inRound - t.deposit);
        expect(h.assets).toBe(before.assets + owed.principal + owed.fees);
        expect([h.pendingDeposits, h.pendingWithdrawShares, h.claimable, h.epoch]).toEqual([before.pendingDeposits, before.pendingWithdrawShares, 0n, 0]);
        expect(h.peakPrice >= before.peakPrice).toBe(true);
        expect(h.peakPrice).toBe(before.peakPrice > L.houseSharePrice(h) ? before.peakPrice : L.houseSharePrice(h));
      } else {
        // The last live round drains the pot: the queue is priced now, on
        // every round's result, and recorded for the stakes in it.
        await refused(collect(r, { ...before, pendingDeposits: 0n, pendingWithdrawShares: 0n }), trader.key, "HouseEpochMissing");
        await ok(collect(r), trader.key);
      }
      expect(balance(hv)).toBe(v0);                                           // no token moved
      expect(e.exists(tranche)).toBe(false);
      expect(e.lamports(keeper.key) - rent0).toBe(rent);                      // the tranche's rent goes back to who started the round
      // Booked once only: its tranche is gone.
      await refused(collect(r, { ...hs(), liveRounds: 2 }), trader.key, "AccountOwnedByWrongProgram");
      solvent(rounds);
    }

    // ── drained ─────────────────────────────────────────────────────────────
    const h = hs();
    expect([h.liveRounds, h.round, h.inRound, h.epoch]).toEqual([0, null, 0n, 1]);
    const ep = L.decodeHouseEpoch(e.raw(L.deriveHouseEpoch(e.house, 0, PROGRAM)));
    // The price is the one after all five rounds, as `process_queue` reads it.
    const paid = L.assetsFor(aliceOut, ep.assets, ep.shares);
    expect(h.claimable).toBe(paid);
    expect(h.assets).toBe(ep.assets - paid + 5_000n * UNIT);
    expect(h.totalShares).toBe(ep.shares - aliceOut + L.sharesFor(5_000n * UNIT, ep.assets, ep.shares));
    // Carol's deposit bought shares worth what she paid, to the unit: she did
    // not share in any round she was not in.
    await ok(L.houseClaimIx(e.H, carol.key, carol.token, e.epochOf(carol)), carol.key);
    const cv = L.stakeValue(hs(), e.stake(carol));
    expect(5_000n * UNIT - cv.value).toBeLessThanOrEqual(1n);
    // Alice's queued half was paid at the same price, minus the coin's fee on the way out.
    const a0 = balance(alice.token);
    await ok(L.houseClaimIx(e.H, alice.key, alice.token, e.epochOf(alice)), alice.key);
    expect(balance(alice.token) - a0).toBe(L.netOf(paid, e.fee));
    // Bob stayed in through all five rounds and leaves at once, the pot idle.
    const bobShares = e.stake(bob).shares, bobWorth = L.assetsFor(bobShares, hs().assets, hs().totalShares);
    const b0 = balance(bob.token);
    await ok(L.houseWithdrawIx(e.H, bob.key, bob.token, bobShares), bob.key);
    expect(balance(bob.token) - b0).toBe(L.netOf(bobWorth, e.fee));
    solvent(rounds);

    // Each finished round closes; the shared vault stays.
    for (const r of rounds) {
      await ok(L.collectLadderFeesIx(r.refs(), trader.key, keeper.token, e.treasuryToken), trader.key);
      await ok(L.closeLadderIx(r.refs(), trader.key, keeper.key, e.treasuryToken), trader.key);
    }
    expect(e.exists(hv)).toBe(true);
    solvent([]);
    // The pot starts again the same day.
    const next = round(i + 5);
    e.warp(close(next.index - 4) - 600n);
    await ok(start(next.index), keeper.key);
    expect(hs().liveRounds).toBe(1);
  });

  it("a daily house keeps the daily collect and cannot use the pot's", async () => {
    const e = boot(true, 1_780_598_700n);
    await e.setUp();
    // A daily series of the same coin and its house.
    const daily = testSeries(FEED, e.mint, e.close(e.ser.index) + 86_400n, e.boss.key, PROGRAM);
    await e.ok(daily.createIx(), e.boss.key);
    const house = L.deriveHouse(daily.series, PROGRAM);
    const H = { house, quoteMint: e.mint, tokenProgram: e.tokenProgram, programId: PROGRAM, series: daily.series };
    await e.ok(L.createHouseIx({ payer: e.keeper.key, series: daily.series, quoteMint: e.mint, tokenProgram: e.tokenProgram, issuerTrusted: true, programId: PROGRAM }), e.keeper.key);
    await e.ok(L.houseDepositIx(H, e.alice.key, e.alice.token, 1_000n * UNIT, undefined, e.gross(1_000n * UNIT)), e.alice.key);
    await e.ok(L.houseStartIx(H, e.keeper.key, daily.index), e.keeper.key);
    const h = L.decodeHouse(e.raw(house));
    // The daily rule: everything, and no live count.
    expect([h.inRound, h.liveRounds, h.peakPrice]).toEqual([1_000n * UNIT, 0, 0n]);
    expect(L.houseStep(h, { status: "open" }, 6)).toBeNull();
    const ladder = L.deriveLadderPda({ series: daily.series, index: daily.index }, PROGRAM);
    await e.refused(L.houseCollectRoundIx(H, e.trader.key, ladder, L.decodeLadder(e.raw(ladder)), h), e.trader.key, "HouseMultiOnly");
    // Another house's round is refused by the pot too: the pot holds no tranche in it.
    await e.refused(L.houseCollectRoundIx(e.H, e.trader.key, ladder, L.decodeLadder(e.raw(ladder)), { ...h, liveRounds: 2 }), e.trader.key, "AccountOwnedByWrongProgram");
    // A daily house has no peak to rearm, and a pot cannot be rearmed with another series.
    expect(L.isMultiSeries(L.decodeSeries(e.raw(daily.series)))).toBe(false);
    await e.refused(L.houseRearmIx(H, e.boss.key), e.boss.key, "HouseMultiOnly");
    await e.refused(L.houseRearmIx({ ...e.H, series: daily.series }, e.boss.key), e.boss.key, "LadderWrongAccount");
    expect(L.decodeHouse(e.raw(house)).peakPrice).toBe(0n);
  });
});

describe("a stuck pot round", () => {
  it("voids with no proof two hours after its close, not a week, and comes home", async () => {
    const e = boot(true, 1_780_598_700n);
    const { ok, refused, hs, close, round, start, collect, trader, alice, keeper } = e;
    await e.setUp();
    await ok(e.deposit(alice, 10_000n * UNIT), alice.key);
    const r = round(e.ser.index);
    e.warp(close(r.index - 4) - 600n);
    await ok(start(r.index), keeper.key);
    e.warp(close(r.index - 4) + 5n);
    await e.post(close(r.index - 4));
    await ok(L.openLadderIx(r.refs(), trader.key, e.at(close(r.index - 4)), e.ser.series), trader.key);
    // Its close is never posted: it cannot settle, and nothing proves it.
    const s = r.l().settlesAt;
    expect(L.voidWait(r.l())).toBe(L.POT_VOID_WAIT_SECS);
    e.warp(s + L.POT_VOID_WAIT_SECS - 5n);
    await refused(L.voidLadderIx(r.refs(), trader.key), trader.key, "LadderNotVoidable");
    e.warp(s + L.POT_VOID_WAIT_SECS);
    expect(L.nextStep(r.l(), e.now())).toBe("void");
    await ok(L.voidLadderIx(r.refs(), trader.key), trader.key);
    await ok(collect(r), trader.key);
    expect([hs().assets, hs().inRound, hs().liveRounds]).toEqual([10_000n * UNIT, 0n, 0]);
  });
});

describe("the shared pot's limits", () => {
  it("caps live rounds, returns voids whole, pauses after a 20% drawdown until rearmed, and drains once a day", async () => {
    // 02:00 UTC: past the drain window.
    const e = boot(false, D0 + 7_200n);
    const { ok, refused, hs, close, round, start, collect, solvent, trader, alice, keeper, boss } = e;
    await e.setUp();
    await ok(e.deposit(alice, 10_000n * UNIT), alice.key);
    const all: ReturnType<typeof round>[] = [];
    // The SDK's mirror of the program's rules says what the program does.
    const tryStart = async (index: number) => {
      const why = L.startBlocked(hs(), e.series(), index, e.now());
      const r = round(index);
      if (why) {
        await refused(start(index), keeper.key, why.startsWith("paused") ? "HousePaused" : why.includes("drain") ? "HouseInDrain" : why.includes("live") ? "HouseBusy" : "LadderBadTimes");
        return why;
      }
      await ok(start(index), keeper.key);
      all.push(r);
      return null;
    };

    // ── at most eight live rounds ───────────────────────────────────────────
    let a = e.ser.index;
    while (close(a) - 4_200n < e.now()) a++;
    for (let k = a; k < a + 8; k++) {
      e.warp(close(k) - 4_200n);
      expect(await tryStart(k)).toBeNull();
    }
    expect(hs().liveRounds).toBe(8);
    e.warp(close(a + 8) - 4_200n);
    expect(await tryStart(a + 8)).toBe("8 rounds live, the most allowed");

    // ── a round that never opens voids and comes back whole ─────────────────
    e.warp(close(a + 7) + 5n);
    for (const r of all) await ok(L.voidLadderIx(r.refs(), trader.key), trader.key);
    for (const r of all) await ok(collect(r), trader.key);
    expect([hs().assets, hs().inRound, hs().liveRounds, hs().epoch]).toEqual([10_000n * UNIT, 0n, 0, 1]);
    solvent(all);

    // ── a pot that loses a fifth stops starting rounds ──────────────────────
    // Every round settles where a trader bought heavily: the pot pays.
    const opened = new Map<number, L.Shape>();
    let k = a + 9;
    while (close(k - 4) - 600n < e.now()) k++;
    let paused = false, drainSkips = 0;
    for (; ; k++) {
      e.warp(close(k - 4) - 600n);
      if (!paused) {
        // About 0.2% of the pot is lost a round, so this runs past a
        // midnight: rounds in the drain window are skipped.
        const why = await tryStart(k);
        if (why?.startsWith("paused")) paused = true;
        else if (why) { expect(why).toMatch(/drain/); drainSkips++; }
      }
      e.warp(close(k - 4) + 5n);
      await e.post(close(k - 4));
      const done = round(k - 4);
      if (done.live() && done.l().status === "open") {
        await ok(L.settleLadderIx(done.refs(), e.ser.series, trader.key, e.at(close(k - 4)), trader.token), trader.key);
        await ok(L.redeemLadderIx(done.refs(), trader.key, trader.token, opened.get(k - 4)!), trader.key);
        const before = hs();
        await ok(collect(done), trader.key);
        expect(hs().assets < before.assets + done.l().depositTotal).toBe(true); // a loss
        solvent(all);
      }
      const r = round(k);
      if (!paused && r.live() && r.l().status === "seeding") {
        await ok(L.openLadderIx(r.refs(), trader.key, e.at(close(k - 4)), e.ser.series), trader.key);
        const l = r.l(), W = L.binFor(P0, l.p0, l.stepBps), shape = { lo: W, hi: W, h: 1 };
        await ok(L.tradeLadderIx(r.refs(), { user: trader.key, userToken: trader.token, shape, shares: 2n * l.depositTotal, limit: 10n ** 15n }), trader.key);
        opened.set(k, shape);
      }
      if (paused && hs().liveRounds === 0) break;
      expect(k - a).toBeLessThan(400);
    }
    const h = hs();
    expect(drainSkips).toBeGreaterThan(0);
    expect(L.drawnDown(L.houseSharePrice(h), h.peakPrice)).toBe(true);
    let n = k + 1;
    while (close(n) - 4_200n < e.now() || L.inDrain(close(n), SPAN)) n++;
    e.warp(close(n) - 4_200n);
    expect(await tryStart(n)).toBe("paused: down 20% from its peak");
    // Paused and drained, LPs may leave at once.
    expect(h.round).toBeNull();
    // Only the protocol authority rearms it.
    await refused(L.houseRearmIx(e.H, trader.key), trader.key, "Unauthorized");
    await ok(L.houseRearmIx(e.H, boss.key), boss.key);
    expect(hs().peakPrice).toBe(L.houseSharePrice(hs()));
    expect(await tryStart(n)).toBeNull();
    // Its share price is no different for the rearm.
    expect(hs().assets + hs().inRound).toBe(h.assets);

    // ── the daily drain ─────────────────────────────────────────────────────
    const D1 = D0 + ((e.now() - D0) / 86_400n + 1n) * 86_400n;
    const atD1 = e.ser.indexOf(D1);
    expect(close(atD1)).toBe(D1);
    // 23:05. The round from the rearm never opened: it voids and comes home.
    e.warp(D1 - 3_300n);
    await ok(L.voidLadderIx(round(n).refs(), trader.key), trader.key);
    await ok(collect(round(n)), trader.key);
    // The round closing at midnight may start; the one after it may not.
    expect(L.inDrain(D1, SPAN)).toBe(false);
    expect(await tryStart(atD1 + 1)).toBe("in the daily drain window");
    expect(await tryStart(atD1)).toBeNull();
    // 00:05. The round closing at 01:15 is outside the window, but the pot
    // has not drained yet: the midnight round is still live.
    e.warp(D1 + 300n);
    const after = e.ser.indexOf(D1 + 4_500n);
    expect(L.inDrain(close(after), SPAN)).toBe(false);
    expect(await tryStart(after)).toBe("waiting for the daily drain");
    // The midnight round (never opened) voids and is booked home: drained.
    await ok(L.voidLadderIx(round(atD1).refs(), trader.key), trader.key);
    await ok(collect(round(atD1)), trader.key);
    expect(hs().liveRounds).toBe(0);
    expect(hs().drainedDay).toBe(L.drainDay(e.now()));
    expect(await tryStart(after)).toBeNull();
    solvent(all);
  });
});

describe("shared pot math", () => {
  it("matches the program", () => {
    expect(L.multiCommit(100_000n, 0n)).toBe(1_000n);
    expect(L.multiCommit(96_000n, 4_000n)).toBe(1_000n);
    expect(L.multiCommit(500n, 99_500n)).toBe(500n);
    expect(L.drawnDown(8_000n, 10_000n)).toBe(false);
    expect(L.drawnDown(7_999n, 10_000n)).toBe(true);
    expect(L.drawnDown(1n, 0n)).toBe(false);
    expect(L.sharePrice(0n, 0n)).toBe(1_000_000n);
    expect(L.inDrain(D0, SPAN)).toBe(false);
    expect(L.inDrain(D0 + 1n, SPAN)).toBe(true);
    expect(L.inDrain(D0 + 4_200n, SPAN)).toBe(true);
    expect(L.inDrain(D0 + 4_201n, SPAN)).toBe(false);
    expect(L.drainDay(D0) - L.drainDay(D0 - 1n)).toBe(1);
    expect(L.isMultiSeries({ periodSecs: 900 })).toBe(true);
    expect(L.isMultiSeries({ periodSecs: 0 })).toBe(false);
  });
});
