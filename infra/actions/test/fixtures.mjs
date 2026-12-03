// Account bytes for the tests, written field by field in the order the SDK's
// decoders read them (packages/sdk-solana/src/ladder/{accounts,series,house,mint}.ts).
// Every key is made up here, so no real mint is in a fixture.

import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { stook, SOOTH_CORE_PROGRAM_ID } from "@sooth/sdk-solana";

export const key = () => Keypair.generate().publicKey;
// Anchor's account discriminator for House (house.ts ACCOUNT_DISC, not exported).
const HOUSE_DISC = [21, 145, 94, 109, 254, 199, 210, 151];

class Writer {
  constructor(size) { this.b = new Uint8Array(size); this.v = new DataView(this.b.buffer); this.at = 0; }
  bytes(x) { this.b.set(x, this.at); this.at += x.length; return this; }
  u8(x) { this.v.setUint8(this.at, x); this.at += 1; return this; }
  u16(x) { this.v.setUint16(this.at, x, true); this.at += 2; return this; }
  i32(x) { this.v.setInt32(this.at, x, true); this.at += 4; return this; }
  u32(x) { this.v.setUint32(this.at, x, true); this.at += 4; return this; }
  u64(x) { this.v.setBigUint64(this.at, BigInt.asUintN(64, x), true); this.at += 8; return this; }
  i128(x) { const u = BigInt.asUintN(128, x); return this.u64(u & ((1n << 64n) - 1n)).u64(u >> 64n); }
  key(k) { return this.bytes(k.toBytes()); }
  skip(n) { this.at += n; return this; }
}

/** A New York series closing at 4 PM (every day, or weekdays only), warmed up. */
export function seriesBytes({ feedId, quoteMint, clock = stook.CLOCK_NEW_YORK }) {
  const w = new Writer(stook.SERIES_SIZE).bytes(stook.SERIES_DISCRIMINATOR).bytes(feedId).key(quoteMint);
  w.u32(0).u32(57_600).u8(clock).u8(1).skip(1);
  return w.i128(stook.varFromSigma(0.03)).u64(0n).i32(-8).u64(0n).u32(30).b;
}

/** A house whose money is in `round` (or idle when null). */
export function houseBytes({ series, quoteMint, round }) {
  const w = new Writer(8 + 32 * 5 + 8 * 4 + 16 * 2 + 4 * 3 + 2 + 8 + 8).bytes(HOUSE_DISC);
  w.key(series).key(quoteMint).key(key()).key(round ?? PublicKey.default).key(key());
  w.u64(1_000_000_000n).u64(500_000_000n).u64(0n).u64(0n).i128(1_500_000_000n).i128(0n);
  return w.u32(3).u32(1).u32(20_789).skip(2).u64(10_000_000n).u64(0n).b;
}

/** A round of `series` on the SDK's own opening maths, so the curve is real. */
export function openLadder({ series, feedId, quoteMint, index, settlesAt, decimals = 6, status = "open", settledBin = null }) {
  const o = stook.openingTerms(stook.varFromSigma(0.03), settlesAt, settlesAt - 86_400n);
  const depositTotal = 10_000n * 10n ** BigInt(decimals);
  return {
    opensAt: settlesAt - 86_400n, locksAt: settlesAt - 3_600n, settlesAt, p0: 13_712_345_678n, p0Expo: -8,
    cash: depositTotal, depositTotal, curveSeq: 7n, payout: Array.from({ length: stook.BINS }, (_, i) => BigInt(i) * 1_000n),
    stepBps: o.stepBps, feeBps: stook.LADDER_FEE_BPS, index, openPositions: 2, openTranches: 1,
    feedId, quoteMint, vault: key(), creator: key(), sponsor: key(), series,
    b: stook.liquidityForDeposit(o.curve, depositTotal, decimals), accFee: 0n, curve: o.curve,
    status, settledBin, decimals, varBandsE9: o.varBandsE9, sharedVault: true, authorityBump: 254,
  };
}

const STATUS = ["seeding", "open", "settled", "void"];
export function ladderBytes(l) {
  const w = new Writer(stook.LADDER_SIZE).bytes(stook.LADDER_DISCRIMINATOR);
  for (const x of [l.opensAt, l.locksAt, l.settlesAt, l.p0, l.cash, l.depositTotal, l.curveSeq, 0n, 0n, 0n, 0n, 0n, 0n, 0n]) w.u64(x);
  for (const x of l.payout) w.u64(x);
  w.i32(l.p0Expo).u16(l.stepBps).u16(l.feeBps).u32(l.index).u32(l.openPositions).u32(l.openTranches).u32(0);
  w.bytes(l.feedId).key(l.quoteMint).key(l.vault).key(l.creator).key(l.sponsor).key(l.series);
  w.i128(l.b).i128(l.accFee).i128(l.curve.sum);
  for (const x of l.curve.w) w.i128(x);
  w.u8(STATUS.indexOf(l.status)).u8(l.settledBin ?? 255).u8(l.sharedVault ? 1 : 0).u8(l.decimals);
  return w.u8(255).u8(l.authorityBump).u8(255).u8(0).u64(l.varBandsE9).b;
}

/**
 * A Token-2022 mint with a transfer fee: `older` bps until `newerEpoch`,
 * `newer` bps from then on (the program reads whichever is in force).
 */
export function feeMintBytes({ decimals = 6, older = 300, newer = 500, newerEpoch = 2_000n } = {}) {
  const w = new Writer(166 + 4 + 108);
  w.u32(1).key(key()).u64(10n ** 15n).u8(decimals).u8(1).u32(0).skip(32); // base mint, 82 bytes
  w.skip(165 - 82).u8(1); // account type: mint
  w.u16(1).u16(108).key(key()).key(key()).u64(0n);
  w.u64(0n).u64(10n ** 12n).u16(older);
  w.u64(newerEpoch).u64(10n ** 12n).u16(newer);
  return w.b;
}

/** A Connection stand-in over a map of accounts; counts its reads. */
export function fakeConn(accounts, { epoch = 1_224 } = {}) {
  const get = (k) => accounts.get(k.toBase58()) ?? null;
  const c = {
    reads: 0, epoch,
    async getMultipleAccountsInfo(keys) { c.reads++; return keys.map(get); },
    async getAccountInfo(k) { c.reads++; return get(k); },
    async getEpochInfo() { c.reads++; return { epoch: c.epoch }; },
  };
  return c;
}

export const account = (data, owner = SOOTH_CORE_PROGRAM_ID) => ({ data: Buffer.from(data), owner, lamports: 1, executable: false });
export const mintAccount = (data) => account(data, TOKEN_2022_PROGRAM_ID);
