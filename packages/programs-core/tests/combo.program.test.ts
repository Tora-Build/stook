// The Cone combo on the real program binary (LiteSVM), with the program's own
// encoders, so it tests the program and not the SDK's combo port.
//
// A pot on a coin with a 1% transfer fee runs four live 15-minute rounds.
// Combos open on them, are refused for each reason the program has, and
// settle every way: lost at the first miss, won, refunded on a void. The
// daily drain waits for the last open combo. After every combo step the
// vault still holds exactly what the pot, its rounds and its combos owe.
//
// Run: cd packages/sdk-solana && STOOK_SO=<file> npx vitest run --config ../programs-core/tests/vitest.config.mts
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, Transaction, TransactionInstruction } from "@solana/web3.js";
import { ACCOUNT_SIZE, ASSOCIATED_TOKEN_PROGRAM_ID, AccountLayout, TOKEN_2022_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createInitializeAccount3Instruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { LiteSVM } from "litesvm";
import { SvmContext } from "../../sdk-solana/tests/fixtures/svm";
import { warpClockTo } from "../../sdk-solana/tests/fixtures/setup";
import { testSeries, warmCloses } from "../../sdk-solana/tests/fixtures/series";
import * as L from "../../sdk-solana/src/ladder/index";

const PROGRAM = new PublicKey("55kGEMHJyNbD3qcdonCD8UPTqzM85yg2kr6M5UF5P353");
const SO = process.env.STOOK_SO ?? resolve(__dirname, "../../../target/deploy/sooth_core.so");
const FEE_MINT = new Uint8Array(Buffer.from(readFileSync(resolve(__dirname, "../../sdk-solana/tests/fixtures/stook-mint.hex"), "utf8").trim(), "hex"));
const FEE_ACCOUNT_TAIL = Buffer.from([2, 2, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const FEED = L.postedFeedId("zcash"), UNIT = 1_000_000n, P0 = 88_000_000_000n, PERIOD = 900;
/** A long shot pays near 100x: small, to stay under the 0.5% one-combo cap. */
const LOST_STAKE = 2n * UNIT;

// ── the program's encoders and decoders, from the spec ──────────────────────

const DISC_OPEN = [64, 195, 14, 2, 16, 69, 41, 26];
const DISC_SETTLE = [116, 75, 158, 251, 57, 174, 13, 203];
const DISC_BOOK = [7, 149, 193, 60, 22, 127, 177, 9];
const DISC_COMBO = [56, 70, 203, 192, 83, 186, 125, 24];
const ERR: Record<string, number> = { ComboNotPot: 6061, ComboBadLegs: 6062, ComboLegLate: 6063, ComboTooBig: 6064, ComboNotWorth: 6065, ComboNotAlone: 6066, ComboWrongAccount: 6067, ComboNotDone: 6068, ComboOpen: 6069 };

const enc = new TextEncoder();
const u64 = (v: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; };
const bookPda = (house: PublicKey) => PublicKey.findProgramAddressSync([enc.encode("combo_book"), house.toBytes()], PROGRAM)[0];
const comboPda = (house: PublicKey, owner: PublicKey, nonce: bigint) => PublicKey.findProgramAddressSync([enc.encode("combo"), house.toBytes(), owner.toBytes(), u64(nonce)], PROGRAM)[0];

interface Leg { ladder: PublicKey; lo: number; hi: number; writable?: boolean }
interface OpenArgs { owner: PublicKey; ownerToken: PublicKey; nonce: bigint; stake: bigint; maxGross: bigint; minPayout: bigint; legs: Leg[]; n?: number }

function readBook(d: Uint8Array) {
  expect([...d.slice(0, 8)]).toEqual(DISC_BOOK);
  const v = Buffer.from(d);
  return { house: new PublicKey(d.slice(8, 40)), bump: d[40]!, open: v.readUInt32LE(41), locked: v.readBigUInt64LE(45), stakes: v.readBigUInt64LE(53), payout: v.readBigUInt64LE(61), openedTotal: v.readBigUInt64LE(69), wonTotal: v.readBigUInt64LE(77), lostTotal: v.readBigUInt64LE(85) };
}
function readCombo(d: Uint8Array) {
  expect([...d.slice(0, 8)]).toEqual(DISC_COMBO);
  expect(d.length).toBe(389);
  const v = Buffer.from(d);
  const legs = [0, 1, 2, 3].map((k) => { const o = 125 + 58 * k; return { ladder: new PublicKey(d.slice(o, o + 32)), settlesAt: v.readBigInt64LE(o + 32), lo: d[o + 40]!, hi: d[o + 41]!, pWad: v.readBigUInt64LE(o + 42), cWad: v.readBigUInt64LE(o + 50) }; });
  return { owner: new PublicKey(d.slice(8, 40)), house: new PublicKey(d.slice(40, 72)), nonce: v.readBigUInt64LE(72), stake: v.readBigUInt64LE(80), payout: v.readBigUInt64LE(88), locked: v.readBigUInt64LE(96), openedAt: v.readBigInt64LE(104), pUp: v.readBigUInt64LE(112), n: d[120]!, status: d[121]!, edgeBps: v.readUInt16LE(123), legs };
}

function boot() {
  const svm = new LiteSVM().withSigverify(false);
  svm.addProgramFromFile(PROGRAM.toBase58() as any, SO);
  const ctx = new SvmContext(svm);
  const put = (k: PublicKey, owner: PublicKey, data: Uint8Array, lamports = 10_000_000n) => ctx.setAccount(k, { executable: false, owner, lamports, data });
  const tokenProgram = TOKEN_2022_PROGRAM_ID;
  const mint = Keypair.generate().publicKey;
  put(mint, tokenProgram, FEE_MINT);
  const fund = (owner: PublicKey, amount: bigint) => {
    const k = Keypair.generate().publicKey, b = Buffer.alloc(ACCOUNT_SIZE);
    AccountLayout.encode({ mint, owner, amount, delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, b);
    put(k, tokenProgram, Buffer.concat([b, FEE_ACCOUNT_TAIL])); return k;
  };
  const who = (tokens = 200_000n) => { const kp = Keypair.generate(); svm.airdrop(kp.publicKey.toBase58() as any, 100_000_000_000n as any); return { kp, key: kp.publicKey, token: fund(kp.publicKey, tokens * UNIT) }; };
  svm.airdrop(L.POSTER.toBase58() as any, 100_000_000_000n as any);
  const boss = who(0n), keeper = who(), alice = who(), player = who(), stranger = who(0n), trader = who(10_000_000n);
  const treasuryToken = fund(boss.key, 0n);

  const sendMany = async (ixs: TransactionInstruction[], by: PublicKey) => {
    const tx = new Transaction().add(ComputeBudgetProgram.requestHeapFrame({ bytes: 262144 }), ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...ixs);
    svm.expireBlockhash(); tx.recentBlockhash = svm.latestBlockhash() as any; tx.feePayer = by;
    tx.compileMessage();
    tx.signatures = [];
    const signers = new Set([by.toBase58(), ...ixs.flatMap((ix) => ix.keys.filter((x) => x.isSigner).map((x) => x.pubkey.toBase58()))]);
    for (const k of signers) tx.signatures.push({ publicKey: new PublicKey(k), signature: Buffer.alloc(64, 1) });
    const r = await ctx.banksClient.tryProcessTransaction(tx);
    return { err: r.result, logs: (r.meta?.logMessages ?? []).join("\n"), cu: Number(r.meta?.computeUnitsConsumed ?? 0n) };
  };
  const send = (ix: TransactionInstruction, by: PublicKey) => sendMany([ix], by);
  const ok = async (ix: TransactionInstruction | TransactionInstruction[], by: PublicKey) => { const r = await sendMany(Array.isArray(ix) ? ix : [ix], by); expect(r.err, String(r.err) + "\n" + r.logs).toBeNull(); return r; };
  const refused = async (ix: TransactionInstruction | TransactionInstruction[], by: PublicKey, why: string) => {
    const r = await sendMany(Array.isArray(ix) ? ix : [ix], by);
    expect(r.err, `expected ${why}`).not.toBeNull();
    expect(r.logs, `expected ${why}\n${r.logs}`).toContain(why);
    if (ERR[why]) expect(r.logs).toContain(`Error Number: ${ERR[why]}`);
  };
  const account = (k: PublicKey): any => svm.getAccount(k.toBase58() as any);
  const raw = (k: PublicKey) => new Uint8Array(account(k).data);
  const exists = (k: PublicKey) => { const a = account(k); return !!a && BigInt(a.lamports ?? 0) > 0n; };
  const lamports = (k: PublicKey) => BigInt(account(k)?.lamports ?? 0);
  const balance = (k: PublicKey) => AccountLayout.decode(Buffer.from(raw(k).slice(0, ACCOUNT_SIZE))).amount;
  const now = () => BigInt((svm.getClock() as any).unixTimestamp);
  const warp = (t: bigint) => warpClockTo(ctx, t);
  const at = (t: bigint) => L.derivePostedPrice(FEED, t, PROGRAM);
  const post = async (t: bigint, price = P0) => { if (!exists(at(t))) await ok(L.postPriceIx({ poster: L.POSTER, feedId: FEED, at: t, price, programId: PROGRAM }), L.POSTER); };
  const fee = L.classifyMint(FEE_MINT, 0n).transferFee;
  const gross = (net: bigint) => L.maxGrossFor(net, [fee], 0n);

  // A 15-minute pot, 18:45 UTC: far from the drain.
  const ser = testSeries(FEED, mint, 1_780_598_700n, boss.key, PROGRAM, PERIOD);
  const close = (j: number) => ser.closeOf(j);
  const house = L.deriveHouse(ser.series, PROGRAM), hv = L.deriveHouseVault(house, PROGRAM), book = bookPda(house);
  const H = { house, quoteMint: mint, tokenProgram, programId: PROGRAM, series: ser.series };
  const hs = () => L.decodeHouse(raw(house));
  const bk = () => (exists(book) ? readBook(raw(book)) : { open: 0, locked: 0n, stakes: 0n, payout: 0n, openedTotal: 0n, wonTotal: 0n, lostTotal: 0n });
  const round = (index: number) => {
    const ladder = L.deriveLadderPda({ series: ser.series, index }, PROGRAM);
    const l = () => L.decodeLadder(raw(ladder));
    return { index, ladder, l, refs: () => L.ladderRefs(ladder, l(), tokenProgram, PROGRAM), live: () => exists(ladder) };
  };
  type Round = ReturnType<typeof round>;
  const collect = (r: Round, h = hs()) => L.houseCollectRoundIx(H, trader.key, r.ladder, r.l(), h);

  const openIx = (a: OpenArgs) => {
    const n = a.n ?? a.legs.length;
    const lo = [0, 0, 0, 0], hi = [0, 0, 0, 0];
    a.legs.slice(0, 4).forEach((g, k) => { lo[k] = g.lo; hi[k] = g.hi; });
    const data = Buffer.concat([Buffer.from(DISC_OPEN), u64(a.nonce), u64(a.stake), u64(a.maxGross), u64(a.minPayout), Buffer.from([n]), Buffer.from(lo), Buffer.from(hi)]);
    expect(data.length).toBe(49);
    const keys = [
      { pubkey: a.owner, isSigner: true, isWritable: true },
      { pubkey: L.deriveProtocolConfig(PROGRAM), isSigner: false, isWritable: false },
      { pubkey: house, isSigner: false, isWritable: true },
      { pubkey: ser.series, isSigner: false, isWritable: false },
      { pubkey: book, isSigner: false, isWritable: true },
      { pubkey: comboPda(house, a.owner, a.nonce), isSigner: false, isWritable: true },
      { pubkey: hv, isSigner: false, isWritable: true },
      { pubkey: a.ownerToken, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ...a.legs.map((g) => ({ pubkey: g.ladder, isSigner: false, isWritable: g.writable ?? true })),
    ];
    return new TransactionInstruction({ programId: PROGRAM, keys, data });
  };
  const settleIx = (combo: PublicKey, cranker: PublicKey, ownerToken: PublicKey | null, ladders?: PublicKey[]) => {
    const c = readCombo(raw(combo));
    const legs = ladders ?? c.legs.slice(0, c.n).map((g) => g.ladder);
    const keys = [
      { pubkey: cranker, isSigner: true, isWritable: false },
      { pubkey: house, isSigner: false, isWritable: true },
      { pubkey: book, isSigner: false, isWritable: true },
      { pubkey: combo, isSigner: false, isWritable: true },
      { pubkey: c.owner, isSigner: false, isWritable: true },
      { pubkey: hv, isSigner: false, isWritable: true },
      { pubkey: ownerToken ?? PROGRAM, isSigner: false, isWritable: !!ownerToken },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
      ...legs.map((k) => ({ pubkey: k, isSigner: false, isWritable: true })),
    ];
    return new TransactionInstruction({ programId: PROGRAM, keys, data: Buffer.from(DISC_SETTLE) });
  };

  /** What a round's books still owe out of the shared vault (as house-multi.test.ts). */
  const owedBy = (r: Round) => {
    const l = r.l(), home = !exists(L.deriveLadderTranche(r.ladder, house, 0, PROGRAM));
    const fees = l.feesLp + l.feesCreator + l.feesProtocol;
    if (l.status === "void") return (home ? 0n : l.voidLpPot) + (l.openPositions > 0 ? l.voidTraderPot : 0n) + fees;
    return l.cash + l.lpPool + fees;
  };
  /** The vault minus every bucket that owns a share of it: the pot, its
   *  queue, its live rounds, and its combos (locked X and stakes S). */
  const dust = (rounds: Round[]) => {
    const h = hs(), b = bk();
    expect(b.locked + b.stakes).toBe(b.payout);
    expect(b.open === 0).toBe(b.locked === 0n);
    const owed = h.assets + h.pendingDeposits + h.claimable + rounds.filter((r) => r.live()).reduce((a, r) => a + owedBy(r), 0n) + b.locked + b.stakes;
    const d = balance(hv) - owed;
    expect(d >= 0n, `vault ${balance(hv)} < owed ${owed}`).toBe(true);
    return d;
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
    await ok(L.approveQuoteMintIx(boss.key, mint, PROGRAM), boss.key);
    await ok(L.createHouseIx({ payer: keeper.key, series: ser.series, quoteMint: mint, tokenProgram, issuerTrusted: true, programId: PROGRAM }), keeper.key);
  };
  return { svm, ctx, put, mint, fee, gross, boss, keeper, alice, player, stranger, trader, treasuryToken, send, sendMany, ok, refused, account, raw, exists, lamports, balance, now, warp, at, post, ser, close, house, hv, book, H, hs, bk, round, collect, openIx, settleIx, owedBy, dust, setUp, fund };
}

describe("the Cone combo against the pot", () => {
  it("opens, refuses, settles lost, won and refunded, and holds the drain until every combo is settled", async () => {
    const e = boot();
    const { ok, refused, hs, bk, balance, hv, close, round, collect, openIx, settleIx, dust, trader, alice, player, stranger, keeper, boss } = e;
    await e.setUp();
    await ok(L.houseDepositIx(e.H, alice.key, alice.token, 100_000n * UNIT, undefined, e.gross(100_000n * UNIT)), alice.key);
    const i = e.ser.index;

    // ── four live rounds of the pot ─────────────────────────────────────────
    const rounds = [0, 1, 2, 3].map((j) => round(i + j));
    for (const r of rounds) {
      e.warp(close(r.index - 4) - 600n);
      await ok(L.houseStartIx(e.H, keeper.key, r.index), keeper.key);
      e.warp(close(r.index - 4) + 5n);
      await e.post(close(r.index - 4));
      await ok(L.openLadderIx(r.refs(), trader.key, e.at(close(r.index - 4)), e.ser.series), trader.key);
    }
    expect(rounds.map((r) => r.l().status)).toEqual(["open", "open", "open", "open"]);
    expect(hs().liveRounds).toBe(4);
    // Each round settles at P0 except where a test says otherwise: the bin it lands in.
    const W = rounds.map((r) => L.binFor(P0, r.l().p0, r.l().stepBps));
    const around = (k: number, w = 1): Leg => ({ ladder: rounds[k]!.ladder, lo: W[k]! - w, hi: W[k]! + w });
    const d0 = dust(rounds);
    const steady = () => expect(dust(rounds)).toBe(d0);

    let nonce = 1n;
    const open = (legs: Leg[], stake: bigint, extra: Partial<OpenArgs> = {}) =>
      openIx({ owner: player.key, ownerToken: player.token, nonce: nonce++, stake, maxGross: e.gross(stake), minPayout: 0n, legs, ...extra });
    const comboOf = (n: bigint, owner = player.key) => comboPda(e.house, owner, n);

    // ── refusals, each with its code ────────────────────────────────────────
    await refused(open([around(0)], 10n * UNIT), player.key, "ComboBadLegs");                        // one leg
    await refused(open([around(0), around(1), around(2), around(3), around(3)], 10n * UNIT), player.key, "ComboBadLegs"); // five
    await refused(open([around(1), around(0)], 10n * UNIT), player.key, "ComboBadLegs");             // out of order
    await refused(open([around(0), around(0)], 10n * UNIT), player.key, "ComboBadLegs");             // the same round twice
    await refused(open([around(0), around(1)], UNIT / 100n - 1n), player.key, "ComboBadLegs");        // under 0.01 coin
    await refused(open([around(0), { ...around(1), lo: 0, hi: 63 }], 10n * UNIT), player.key, "ComboBadLegs"); // the whole grid
    await refused(open([around(0), { ...around(1), hi: 64 }], 10n * UNIT), player.key, "ComboBadLegs");
    await refused(open([around(0), { ...around(1), writable: false }], 10n * UNIT), player.key, "ComboWrongAccount");
    await refused(open([around(0), { ladder: e.ser.series, lo: 30, hi: 33 }], 10n * UNIT), player.key, "AccountDiscriminatorMismatch");
    await refused(open([around(0), around(1)], 10n * UNIT, { n: 3 }), player.key, "ComboBadLegs");   // n and the accounts disagree
    await refused(open([{ ...around(0), lo: 1, hi: 62 }, { ...around(1), lo: 1, hi: 62 }], 10n * UNIT), player.key, "ComboNotWorth");
    await refused(open([around(0), around(1)], 10n * UNIT, { minPayout: 1n << 62n }), player.key, "SlippageExceeded");
    await refused(open([around(0), around(1)], 10n * UNIT, { maxGross: 10n * UNIT }), player.key, "SlippageExceeded"); // the fee does not fit
    await refused(open([around(0), around(1)], 3_000n * UNIT), player.key, "ComboTooBig");            // one combo over 0.5% of the pot
    // Not alone: a trade in the same transaction, then a second combo.
    const shape = { lo: W[0]!, hi: W[0]!, h: 1 };
    const q = L.quoteTrade({ curve: rounds[0]!.l().curve, b: L.depthAt(rounds[0]!.l(), e.now()), feeBps: L.feeBpsAt(rounds[0]!.l(), e.now()), decimals: 6 }, shape, 10n * UNIT);
    const trade = L.tradeLadderIx(rounds[0]!.refs(), { user: player.key, userToken: player.token, shape, shares: 10n * UNIT, limit: e.gross(q.total) });
    await refused([trade, open([around(0), around(1)], 10n * UNIT)], player.key, "ComboNotAlone");
    await refused([open([around(0), around(1)], 10n * UNIT), open([around(2), around(3)], 10n * UNIT)], player.key, "ComboNotAlone");
    // Paused.
    await ok(L.setPausedIx(boss.key, true, PROGRAM), boss.key);
    await refused(open([around(0), around(1)], 10n * UNIT), player.key, "ProtocolPaused");
    await ok(L.setPausedIx(boss.key, false, PROGRAM), boss.key);
    // Drawn down, and a house with no live round: set by hand, then put back.
    const real = new Uint8Array(e.raw(e.house));
    const poke = (offset: number, bytes: Buffer) => { const d = new Uint8Array(real); d.set(bytes, offset); e.put(e.house, PROGRAM, d, BigInt(e.account(e.house).lamports)); };
    poke(263, u64(1n << 62n));                                                                       // peak_price far above the price
    await refused(open([around(0), around(1)], 10n * UNIT), player.key, "HousePaused");
    poke(262, Buffer.from([0]));                                                                     // live_rounds = 0
    await refused(open([around(0), around(1)], 10n * UNIT), player.key, "ComboNotPot");
    e.put(e.house, PROGRAM, real, BigInt(e.account(e.house).lamports));
    expect(e.exists(e.book)).toBe(false);
    steady();

    // ── open: a 4-leg combo that misses at once on leg 0 ────────────────────
    const v0 = balance(hv), h0 = hs(), p0 = balance(player.token), price0 = L.houseSharePrice(h0);
    const lostN = nonce;
    const lostLegs = [{ ...around(0), lo: W[0]! + 6, hi: W[0]! + 9 }, around(1), around(2), around(3)];
    const r4 = await ok(open(lostLegs, LOST_STAKE), player.key);
    console.log(`combo_open, 4 legs: ${r4.cu} CU`);
    expect(r4.cu).toBeLessThan(600_000);
    const lost = readCombo(e.raw(comboOf(lostN)));
    const X = lost.locked, S = lost.stake;
    expect([lost.n, lost.status, lost.edgeBps, S, lost.payout]).toEqual([4, 1, 1_500, LOST_STAKE, S + X]);
    expect(lost.owner.equals(player.key) && lost.house.equals(e.house)).toBe(true);
    expect(lost.legs.map((g) => g.ladder.toBase58())).toEqual(rounds.map((r) => r.ladder.toBase58()));
    expect(lost.legs.map((g) => [g.lo, g.hi])).toEqual(lostLegs.map((g) => [g.lo, g.hi]));
    expect(lost.legs[0]!.cWad).toBe(0n);
    for (let k = 1; k < 4; k++) expect(lost.legs[k]!.cWad >= lost.legs[k]!.pWad).toBe(true);
    // P_up sits between the product and the smallest leg, and pays 0.85 / P_up.
    const pw = lost.legs.map((g) => g.pWad), WAD = 10n ** 18n;
    expect(lost.pUp <= pw.reduce((a, b) => (a < b ? a : b))).toBe(true);
    expect(lost.pUp >= pw.reduce((a, b) => (a * b) / WAD, WAD)).toBe(true);
    expect(lost.payout).toBe((S * ((850_000_000_000_000_000n * WAD) / lost.pUp)) / WAD);
    // The money: S arrives in the vault (the fee on top), X moves from assets to in_round.
    expect(balance(hv) - v0).toBe(S);
    expect(p0 - balance(player.token)).toBe(e.gross(S));
    expect([hs().assets, hs().inRound]).toEqual([h0.assets - X, h0.inRound + X]);
    expect(L.houseSharePrice(hs())).toBe(price0);
    expect(rounds.map((r) => r.l().openPositions)).toEqual([1, 1, 1, 1]);
    expect(bk()).toMatchObject({ open: 1, locked: X, stakes: S, payout: S + X, openedTotal: 1n });
    steady();

    // ── open: the same legs again pay exactly the same, and min_payout holds to the unit ──
    await refused(open(lostLegs, LOST_STAKE, { minPayout: lost.payout + 1n }), player.key, "SlippageExceeded");
    const twinN = nonce;
    await ok(open(lostLegs, LOST_STAKE, { minPayout: lost.payout }), player.key);
    expect(readCombo(e.raw(comboOf(twinN))).payout).toBe(lost.payout);
    steady();

    // ── open: a combo with the ATA and budget instructions beside it ────────
    const ata = getAssociatedTokenAddressSync(e.mint, player.key, false, TOKEN_2022_PROGRAM_ID);
    const ataIx = createAssociatedTokenAccountIdempotentInstruction(player.key, ata, player.key, e.mint, TOKEN_2022_PROGRAM_ID);
    const wonN = nonce;
    const wonIx = open([around(0), around(1), around(3)], 30n * UNIT);
    {
      // The packet: heap, budget, ATA and a 4-leg combo fit in 1,232 bytes.
      const tx = new Transaction().add(ComputeBudgetProgram.requestHeapFrame({ bytes: 262144 }), ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ataIx, open(lostLegs, LOST_STAKE));
      tx.recentBlockhash = PublicKey.default.toBase58(); tx.feePayer = player.key;
      const size = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
      console.log(`[heap, cu, ensureAta, comboOpen x4]: ${size} bytes`);
      expect(size).toBeLessThanOrEqual(1232);
      nonce++;
    }
    await ok([ataIx, wonIx], player.key);
    const won = readCombo(e.raw(comboOf(wonN)));
    expect(won.n).toBe(3);
    const twoN = nonce;
    await ok(open([around(0), around(1)], 10n * UNIT), player.key);
    const refN = nonce;
    await ok(open([around(1), around(2)], 10n * UNIT), player.key);
    const ref2N = nonce;
    await ok(open([around(2), around(3)], 10n * UNIT), player.key);
    steady();

    // ── the pot cap: more of the losing combo until the pot has 5% at risk ──
    const capped: bigint[] = [];
    for (;;) {
      const h = hs(), b = bk(), V = h.assets + h.inRound;
      const n0 = nonce;
      const r = await e.send(open(lostLegs, LOST_STAKE), player.key);
      if (r.err) {
        expect(r.logs).toContain("ComboTooBig");
        expect(b.locked + X > (V * 500n) / 10_000n).toBe(true);
        break;
      }
      capped.push(n0);
      expect(bk().locked <= ((hs().assets + hs().inRound) * 500n) / 10_000n).toBe(true);
      expect(capped.length).toBeLessThan(200);
    }
    console.log(`pot cap reached after ${capped.length + 6} combos, ${bk().locked} at risk`);
    steady();

    // ── a leg under 180 s from its lock is late ─────────────────────────────
    e.warp(rounds[0]!.l().locksAt - 179n);
    await refused(open([around(0), around(1)], 10n * UNIT), player.key, "ComboLegLate");
    e.warp(rounds[0]!.l().locksAt - 181n);
    // On time: it gets past the time check to the payout checks.
    await refused(open([around(0), around(1)], 10n * UNIT, { minPayout: 1n << 62n }), player.key, "SlippageExceeded");

    // ── round 0 settles: nothing is done but the misses ─────────────────────
    const settleRound = async (r: Round) => {
      const s = close(r.index);
      if (e.now() < s + 5n) e.warp(s + 5n);
      await e.post(s);
      await ok(L.settleLadderIx(r.refs(), e.ser.series, trader.key, e.at(s), trader.token), trader.key);
    };
    await refused(settleIx(comboOf(lostN), stranger.key, null), stranger.key, "ComboNotDone");          // nothing final yet
    await settleRound(rounds[0]!);
    expect(rounds[0]!.l().settledBin).toBe(W[0]);
    steady();
    await refused(settleIx(comboOf(wonN), stranger.key, player.token), stranger.key, "ComboNotDone");    // legs 1 and 3 still open
    // Wrong ladders are refused.
    await refused(settleIx(comboOf(lostN), stranger.key, null, rounds.map((r) => r.ladder).reverse()), stranger.key, "ComboWrongAccount");
    await refused(settleIx(comboOf(lostN), stranger.key, null, rounds.slice(0, 3).map((r) => r.ladder)), stranger.key, "ComboWrongAccount");

    // LOST at once, by a stranger, with no token account: the pot keeps X + S.
    {
      const h = hs(), b = bk(), v = balance(hv), rent = e.lamports(comboOf(lostN)), lam = e.lamports(player.key);
      const pos = rounds.map((r) => r.l().openPositions);
      await ok(settleIx(comboOf(lostN), stranger.key, null), stranger.key);
      expect(e.exists(comboOf(lostN))).toBe(false);
      expect(e.lamports(player.key) - lam).toBe(rent);                                              // the rent goes back
      expect(balance(hv)).toBe(v);                                                                   // no token moved
      expect([hs().assets, hs().inRound]).toEqual([h.assets + X + S, h.inRound - X]);
      expect(bk()).toMatchObject({ open: b.open - 1, locked: b.locked - X, stakes: b.stakes - S, payout: b.payout - S - X, lostTotal: b.lostTotal + S });
      expect(rounds.map((r) => r.l().openPositions)).toEqual(pos.map((p) => p - 1));               // every leg, at once
      steady();
    }
    // A second settle fails: the account is gone. Two in one transaction fail whole.
    await refused(settleIx_gone(e, comboOf(lostN), stranger.key), stranger.key, "AccountNotInitialized");
    {
      const a = settleIx(comboOf(twinN), stranger.key, null);
      const r = await e.sendMany([a, a], stranger.key);
      expect(r.err).not.toBeNull();
      expect(e.exists(comboOf(twinN))).toBe(true);
    }
    // Every combo that rode the missed band loses; open_positions comes back down exactly.
    const before = rounds.map((r) => r.l().openPositions);
    for (const n of [twinN, ...capped]) await ok(settleIx(comboOf(n), stranger.key, null), stranger.key);
    expect(rounds.map((r) => r.l().openPositions)).toEqual(before.map((p) => p - 1 - capped.length));
    // Left: won (0,1,3), two (0,1), ref (1,2), ref2 (2,3).
    expect(rounds.map((r) => r.l().openPositions)).toEqual([2, 3, 2, 2]);
    expect(bk().open).toBe(4);
    steady();

    // ── round 1 settles: the 2-leg combo wins, paid by a stranger while paused ──
    await settleRound(rounds[1]!);
    await ok(L.setPausedIx(boss.key, true, PROGRAM), boss.key);
    const twoPayout = readCombo(e.raw(comboOf(twoN))).payout;
    {
      const two = readCombo(e.raw(comboOf(twoN)));
      const h = hs(), v = balance(hv), t = balance(player.token), rent = e.lamports(comboOf(twoN)), lam = e.lamports(player.key);
      await refused(settleIx(comboOf(twoN), stranger.key, null), stranger.key, "ComboWrongAccount");  // a win needs the token account
      await refused(settleIx(comboOf(twoN), stranger.key, stranger.token), stranger.key, "ConstraintTokenOwner");
      await ok(settleIx(comboOf(twoN), stranger.key, player.token), stranger.key);
      expect(v - balance(hv)).toBe(two.payout);                                                      // L leaves the vault
      expect(balance(player.token) - t).toBe(L.netOf(two.payout, e.fee));                            // the owner gets L minus the coin's fee
      expect([hs().assets, hs().inRound]).toEqual([h.assets, h.inRound - two.locked]);
      expect(e.lamports(player.key) - lam).toBe(rent);
      expect(bk().wonTotal).toBe(two.payout);
      steady();
    }
    await ok(L.setPausedIx(boss.key, false, PROGRAM), boss.key);
    await refused(settleIx(comboOf(refN), stranger.key, player.token), stranger.key, "ComboNotDone");  // leg 2 open

    // ── round 2 never gets a price; round 3 waits too ───────────────────────
    const s2 = close(rounds[2]!.index);
    e.warp(s2 + L.POT_VOID_WAIT_SECS);
    await ok(L.voidLadderIx(rounds[2]!.refs(), trader.key), trader.key);
    expect(rounds[3]!.l().status).toBe("open");
    // A void while a later leg is still open: wait.
    await refused(settleIx(comboOf(ref2N), stranger.key, player.token), stranger.key, "ComboNotDone");
    // A void, the other leg hit: the whole stake back, and the pot's X home.
    {
      const ref = readCombo(e.raw(comboOf(refN)));
      const h = hs(), v = balance(hv), t = balance(player.token);
      await ok(settleIx(comboOf(refN), stranger.key, player.token), stranger.key);
      expect(v - balance(hv)).toBe(ref.stake);
      expect(balance(player.token) - t).toBe(L.netOf(ref.stake, e.fee));
      expect([hs().assets, hs().inRound]).toEqual([h.assets + ref.locked, h.inRound - ref.locked]);
      steady();
    }
    await settleRound(rounds[3]!);
    steady();

    // ── the drain waits for the last combo ──────────────────────────────────
    // A queued withdrawal: paid at the drain, every combo result booked.
    const out = L.decodeHouseStake(e.raw(L.deriveHouseStake(e.house, alice.key, PROGRAM))).shares / 4n;
    await ok(L.houseWithdrawIx(e.H, alice.key, alice.token, out), alice.key);
    // Collects that do not drain pass with combos open.
    for (const r of rounds.slice(0, 3)) await ok(collect(r), trader.key);
    expect(hs().liveRounds).toBe(1);
    // A leg's round cannot close while its combo is open.
    await ok(L.collectLadderFeesIx(rounds[0]!.refs(), trader.key, keeper.token, e.treasuryToken), trader.key);
    await refused(L.closeLadderIx(rounds[0]!.refs(), trader.key, keeper.key, e.treasuryToken), trader.key, "LadderNotClosable");
    // The last collect would drain: refused while a combo is open, and without the book.
    expect(bk().open).toBe(2);
    await refused(collect(rounds[3]!), trader.key, "ComboOpen");
    {
      const ix = collect(rounds[3]!);
      ix.keys = ix.keys.slice(0, -1);
      await refused(ix, trader.key, "ComboOpen");                                                     // no book passed
      const wrong = collect(rounds[3]!);
      wrong.keys[wrong.keys.length - 1] = { pubkey: e.hv, isSigner: false, isWritable: false };
      await refused(wrong, trader.key, "ComboOpen");                                                  // not the book
    }
    // Settle the last two: refund (leg 2 void, leg 3 hit) and the 3-leg win.
    await ok(settleIx(comboOf(ref2N), stranger.key, player.token), stranger.key);
    await refused(collect(rounds[3]!), trader.key, "ComboOpen");
    {
      const h = hs(), v = balance(hv);
      await ok(settleIx(comboOf(wonN), trader.key, player.token), trader.key);
      expect(v - balance(hv)).toBe(won.payout);
      expect([hs().assets, hs().inRound]).toEqual([h.assets, h.inRound - won.locked]);
    }
    expect(bk()).toMatchObject({ open: 0, locked: 0n, stakes: 0n, payout: 0n });
    steady();
    // Now it drains, with nothing of the combos left in in_round.
    const h1 = hs();
    await ok(collect(rounds[3]!), trader.key);
    const h = hs();
    expect([h.liveRounds, h.inRound, h.epoch]).toEqual([0, 0n, h1.epoch + 1]);
    const ep = L.decodeHouseEpoch(e.raw(L.deriveHouseEpoch(e.house, h1.epoch, PROGRAM)));
    expect(h.claimable).toBe(L.assetsFor(out, ep.assets, ep.shares));
    // The pot's books close: lost stakes kept, wins paid, the rest refunded.
    const b = bk();
    expect(b.openedTotal).toBe(BigInt(6 + capped.length));
    expect(b.lostTotal).toBe(LOST_STAKE * BigInt(2 + capped.length));
    expect(b.wonTotal).toBe(twoPayout + won.payout);
    // The round closes once its combos are settled.
    await ok(L.closeLadderIx(rounds[0]!.refs(), trader.key, keeper.key, e.treasuryToken), trader.key);
    dust([]);
  });

  it("pays a winner whose token account needs a memo into a fresh account of theirs, so the drain is not held up", async () => {
    // Token-2022 lets an owner turn on MemoTransfer for their own account.
    // Then every incoming transfer without a memo fails, and combo_settle
    // sends none. If the keeper kept paying that account, the combo would
    // never settle and the pot could never drain. The program takes any token
    // account the owner holds, so the keeper pays a new one, made in the same
    // transaction (infra/ladder-crank/src/combo.mjs freshTokenAccount).
    const e = boot();
    const { ok, close, round, openIx, settleIx, stranger, keeper, trader, player } = e;
    await e.setUp();
    await ok(L.houseDepositIx(e.H, e.alice.key, e.alice.token, 100_000n * UNIT, undefined, e.gross(100_000n * UNIT)), e.alice.key);
    const rounds = [0, 1].map((j) => round(e.ser.index + j));
    for (const r of rounds) {
      e.warp(close(r.index - 4) - 600n);
      await ok(L.houseStartIx(e.H, keeper.key, r.index), keeper.key);
      e.warp(close(r.index - 4) + 5n);
      await e.post(close(r.index - 4));
      await ok(L.openLadderIx(r.refs(), trader.key, e.at(close(r.index - 4)), e.ser.series), trader.key);
    }
    const W = rounds.map((r) => L.binFor(P0, r.l().p0, r.l().stepBps));
    const legs = rounds.map((r, k) => ({ ladder: r.ladder, lo: W[k]! - 1, hi: W[k]! + 1 }));
    await ok(openIx({ owner: player.key, ownerToken: player.token, nonce: 1n, stake: 10n * UNIT, maxGross: e.gross(10n * UNIT), minPayout: 0n, legs }), player.key);
    const combo = comboPda(e.house, player.key, 1n);
    const L_ = readCombo(e.raw(combo)).payout;
    for (const r of rounds) {
      const s = close(r.index);
      if (e.now() < s + 5n) e.warp(s + 5n);
      await e.post(s);
      await ok(L.settleLadderIx(r.refs(), e.ser.series, trader.key, e.at(s), trader.token), trader.key);
    }
    // The owner's account now needs a memo on every incoming transfer.
    const memoTail = Buffer.from([8, 0, 1, 0, 1]); // MemoTransfer, require_incoming_transfer_memos = true
    const a = e.account(player.token);
    const withMemo = Buffer.concat([Buffer.from(a.data), memoTail]);
    e.put(player.token, TOKEN_2022_PROGRAM_ID, withMemo, BigInt(a.lamports));
    const r1 = await e.send(settleIx(combo, stranger.key, player.token), stranger.key);
    expect(r1.err, r1.logs).not.toBeNull();
    expect(e.exists(combo)).toBe(true);
    expect(e.bk().open).toBe(1);
    // The drain is held while it stays open.
    for (const r of rounds.slice(0, 1)) await ok(e.collect(r), trader.key);
    await e.refused(e.collect(rounds[1]!), trader.key, "ComboOpen");
    // A fresh account for the owner, from the cranker's key and a seed: no extra signer.
    const seed = `combo${combo.toBase58()}`.slice(0, 32);
    const fresh = await PublicKey.createWithSeed(stranger.key, seed, TOKEN_2022_PROGRAM_ID);
    const space = ACCOUNT_SIZE + FEE_ACCOUNT_TAIL.length;
    const make = SystemProgram.createAccountWithSeed({ fromPubkey: stranger.key, newAccountPubkey: fresh, basePubkey: stranger.key, seed, lamports: 10_000_000, space, programId: TOKEN_2022_PROGRAM_ID });
    const init = createInitializeAccount3Instruction(fresh, e.mint, player.key, TOKEN_2022_PROGRAM_ID);
    const v = e.balance(e.hv);
    await ok([make, init, settleIx(combo, stranger.key, fresh)], stranger.key);
    expect(e.exists(combo)).toBe(false);
    expect(v - e.balance(e.hv)).toBe(L_);
    expect(e.balance(fresh)).toBe(L.netOf(L_, e.fee));
    expect(AccountLayout.decode(Buffer.from(e.raw(fresh).slice(0, ACCOUNT_SIZE))).owner.equals(player.key)).toBe(true);
    // Now the pot drains.
    await ok(e.collect(rounds[1]!), trader.key);
    expect(e.hs().liveRounds).toBe(0);
    e.dust([]);
  });

  it("refuses a combo beside a trade made through another program, or beside any program that could make one", async () => {
    const e = boot();
    const { ok, refused, keeper, trader, player, alice, close, round, openIx } = e;
    await e.setUp();
    await ok(L.houseDepositIx(e.H, alice.key, alice.token, 100_000n * UNIT, undefined, e.gross(100_000n * UNIT)), alice.key);
    const rounds = [0, 1].map((j) => round(e.ser.index + j));
    for (const r of rounds) {
      e.warp(close(r.index - 4) - 600n);
      await ok(L.houseStartIx(e.H, keeper.key, r.index), keeper.key);
      e.warp(close(r.index - 4) + 5n);
      await e.post(close(r.index - 4));
      await ok(L.openLadderIx(r.refs(), trader.key, e.at(close(r.index - 4)), e.ser.series), trader.key);
    }
    const W = rounds.map((r) => L.binFor(P0, r.l().p0, r.l().stepBps));
    const legs = rounds.map((r, k) => ({ ladder: r.ladder, lo: W[k]! - 1, hi: W[k]! + 1 }));
    let nonce = 100n;
    const open = () => openIx({ owner: player.key, ownerToken: player.token, nonce: nonce++, stake: 10n * UNIT, maxGross: e.gross(10n * UNIT), minPayout: 0n, legs });

    // Any program that is not on the short list, even one that runs after the
    // combo: here, this program's own code at another address.
    const other = Keypair.generate().publicKey;
    e.svm.addProgramFromFile(other.toBase58() as any, SO);
    await refused([open(), new TransactionInstruction({ programId: other, keys: [], data: Buffer.alloc(8) })], player.key, "ComboNotAlone");
    // Token-2022 (a transfer can run a mint's hook) and the ATA's RecoverNested.
    await refused([open(), new TransactionInstruction({ programId: TOKEN_2022_PROGRAM_ID, keys: [], data: Buffer.from([255]) })], player.key, "ComboNotAlone");
    await refused([open(), new TransactionInstruction({ programId: ASSOCIATED_TOKEN_PROGRAM_ID, keys: [], data: Buffer.from([2]) })], player.key, "ComboNotAlone");

    // The attack itself: a program that calls sooth_core through a CPI. It
    // trades leg 0 in the same transaction, which the old check (sooth_core
    // at the top level only) did not see.
    const fwdSo = process.env.STOOK_FWD_SO;
    if (fwdSo) {
      const fwd = Keypair.generate().publicKey;
      e.svm.addProgramFromFile(fwd.toBase58() as any, fwdSo);
      const shape = { lo: W[0]!, hi: W[0]!, h: 1 };
      const viaFwd = () => {
        const q = L.quoteTrade({ curve: rounds[0]!.l().curve, b: L.depthAt(rounds[0]!.l(), e.now()), feeBps: L.feeBpsAt(rounds[0]!.l(), e.now()), decimals: 6 }, shape, 10n * UNIT);
        const trade = L.tradeLadderIx(rounds[0]!.refs(), { user: player.key, userToken: player.token, shape, shares: 10n * UNIT, limit: e.gross(q.total) * 2n });
        return new TransactionInstruction({ programId: fwd, keys: [{ pubkey: PROGRAM, isSigner: false, isWritable: false }, ...trade.keys], data: trade.data });
      };
      // The forwarded trade works on its own.
      await ok(viaFwd(), player.key);
      await refused([viaFwd(), open()], player.key, "ComboNotAlone");
      await refused([open(), viaFwd()], player.key, "ComboNotAlone");
    } else {
      console.log("STOOK_FWD_SO not set: the forwarded-trade case is skipped");
    }
    // Still fine: alone, and beside the budget and ATA instructions.
    const ata = getAssociatedTokenAddressSync(e.mint, player.key, false, TOKEN_2022_PROGRAM_ID);
    await ok([createAssociatedTokenAccountIdempotentInstruction(player.key, ata, player.key, e.mint, TOKEN_2022_PROGRAM_ID), open()], player.key);
    expect(e.bk().open).toBe(1);
  });

  it("drains a pot whose book was never made, and refuses a daily house", async () => {
    const e = boot();
    await e.setUp();
    await e.ok(L.houseDepositIx(e.H, e.alice.key, e.alice.token, 10_000n * UNIT, undefined, e.gross(10_000n * UNIT)), e.alice.key);
    const r = e.round(e.ser.index);
    e.warp(e.close(r.index - 4) - 600n);
    await e.ok(L.houseStartIx(e.H, e.keeper.key, r.index), e.keeper.key);
    e.warp(e.close(r.index - 4) + 5n);
    await e.post(e.close(r.index - 4));
    await e.ok(L.openLadderIx(r.refs(), e.trader.key, e.at(e.close(r.index - 4)), e.ser.series), e.trader.key);
    e.warp(e.close(r.index) + 5n);
    await e.post(e.close(r.index));
    await e.ok(L.settleLadderIx(r.refs(), e.ser.series, e.trader.key, e.at(e.close(r.index)), e.trader.token), e.trader.key);
    expect(e.exists(e.book)).toBe(false);
    await e.ok(e.collect(r), e.trader.key);
    expect(e.hs().liveRounds).toBe(0);

    // A daily series of the same coin: no combos.
    const daily = testSeries(FEED, e.mint, e.close(e.ser.index) + 86_400n, e.boss.key, PROGRAM);
    await e.ok(daily.createIx(), e.boss.key);
    const dh = L.deriveHouse(daily.series, PROGRAM);
    await e.ok(L.createHouseIx({ payer: e.keeper.key, series: daily.series, quoteMint: e.mint, tokenProgram: TOKEN_2022_PROGRAM_ID, issuerTrusted: true, programId: PROGRAM }), e.keeper.key);
    const ix = e.openIx({ owner: e.player.key, ownerToken: e.player.token, nonce: 9n, stake: 10n * UNIT, maxGross: e.gross(10n * UNIT), minPayout: 0n, legs: [{ ladder: r.ladder, lo: 30, hi: 33 }, { ladder: r.ladder, lo: 30, hi: 33 }] });
    // Point it at the daily house and series.
    ix.keys[2] = { pubkey: dh, isSigner: false, isWritable: true };
    ix.keys[3] = { pubkey: daily.series, isSigner: false, isWritable: false };
    ix.keys[4] = { pubkey: bookPda(dh), isSigner: false, isWritable: true };
    ix.keys[5] = { pubkey: comboPda(dh, e.player.key, 9n), isSigner: false, isWritable: true };
    ix.keys[6] = { pubkey: L.deriveHouseVault(dh, PROGRAM), isSigner: false, isWritable: true };
    await e.refused(ix, e.player.key, "ComboNotPot");
  });
});

/** A settle aimed at a combo that no longer exists. */
function settleIx_gone(e: ReturnType<typeof boot>, combo: PublicKey, cranker: PublicKey) {
  const keys = [
    { pubkey: cranker, isSigner: true, isWritable: false },
    { pubkey: e.house, isSigner: false, isWritable: true },
    { pubkey: e.book, isSigner: false, isWritable: true },
    { pubkey: combo, isSigner: false, isWritable: true },
    { pubkey: e.player.key, isSigner: false, isWritable: true },
    { pubkey: e.hv, isSigner: false, isWritable: true },
    { pubkey: PROGRAM, isSigner: false, isWritable: false },
    { pubkey: e.mint, isSigner: false, isWritable: false },
    { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
  return new TransactionInstruction({ programId: PROGRAM, keys, data: Buffer.from(DISC_SETTLE) });
}
