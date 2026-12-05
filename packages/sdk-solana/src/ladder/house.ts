// The house: one standing pool per series that funds its rounds one after
// another (program: `state/house.rs`, `instructions/house.rs`). Addresses,
// instruction builders, decoders and the share price, exact to the unit.

import { PublicKey, SystemProgram, TransactionInstruction, type AccountMeta, type GetProgramAccountsFilter } from "@solana/web3.js";
import { SOOTH_CORE_PROGRAM_ID } from "../program.js";
import type { LadderAccount } from "./accounts.js";
import { closeOf, hasRound, indexAtOrBefore, type SeriesAccount } from "./series.js";
import { MIN_ROUND_SECS, roundSpan, thinsFor } from "./math.js";
import { base58 } from "./crank.js";
import { deriveLadderPda, deriveLadderTranche, deriveMintApproval } from "./instructions.js";

const enc = new TextEncoder();
const find = (seeds: Uint8Array[], programId: PublicKey) => PublicKey.findProgramAddressSync(seeds, programId)[0];
const u32 = (v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, true); return b; };
const u64 = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };
const u128 = (v: bigint) => { const b = new Uint8Array(16); const d = new DataView(b.buffer); d.setBigUint64(0, v & ((1n << 64n) - 1n), true); d.setBigUint64(8, v >> 64n, true); return b; };
// Anchor's discriminators: sha256("global:<ix>") and sha256("account:<Type>"), first 8 bytes.
const DISC = {
  house_create: [42, 41, 31, 150, 223, 180, 245, 25],
  house_deposit: [31, 50, 167, 151, 6, 219, 85, 113],
  house_withdraw: [91, 80, 134, 212, 232, 189, 132, 39],
  house_cancel_deposit: [244, 10, 239, 16, 115, 71, 53, 172],
  house_claim: [198, 167, 235, 176, 215, 100, 49, 163],
  house_start: [56, 166, 149, 86, 33, 147, 38, 66],
  house_collect: [221, 204, 176, 83, 187, 233, 34, 250],
  house_collect_round: [57, 8, 141, 241, 87, 82, 77, 116],
  house_rearm: [21, 27, 116, 102, 235, 29, 23, 221],
} as const;
const ACCOUNT_DISC = {
  House: [21, 145, 94, 109, 254, 199, 210, 151],
  HouseStake: [152, 143, 13, 235, 147, 179, 222, 104],
  HouseEpoch: [224, 64, 43, 248, 73, 135, 188, 216],
} as const;
const accountDisc = (name: keyof typeof ACCOUNT_DISC) => ACCOUNT_DISC[name];
const data = (name: keyof typeof DISC, ...parts: Uint8Array[]) => Buffer.concat([Uint8Array.from(DISC[name]), ...parts]);

const ro = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });
const signer = (pubkey: PublicKey, isWritable = true): AccountMeta => ({ pubkey, isSigner: true, isWritable });
const config = (programId: PublicKey) => find([enc.encode("protocol_config")], programId);

// ── addresses ────────────────────────────────────────────────────────────────

export const deriveHouse = (series: PublicKey, programId = SOOTH_CORE_PROGRAM_ID) => find([enc.encode("house"), series.toBytes()], programId);
export const deriveHouseVault = (house: PublicKey, programId = SOOTH_CORE_PROGRAM_ID) => find([enc.encode("house_vault"), house.toBytes()], programId);
export const deriveHouseStake = (house: PublicKey, owner: PublicKey, programId = SOOTH_CORE_PROGRAM_ID) =>
  find([enc.encode("house_stake"), house.toBytes(), owner.toBytes()], programId);
export const deriveHouseEpoch = (house: PublicKey, epoch: number, programId = SOOTH_CORE_PROGRAM_ID) =>
  find([enc.encode("house_epoch"), house.toBytes(), u32(epoch)], programId);

// ── share price (mirrors `state::house`) ─────────────────────────────────────

export const VIRTUAL_SHARES = 1_000_000n;
/** Shares `amount` buys at `(assets, shares)`. Floors. */
export const sharesFor = (amount: bigint, assets: bigint, shares: bigint) => (amount * (shares + VIRTUAL_SHARES)) / (assets + 1n);
/** Capital `n` shares redeem for at `(assets, shares)`. Floors, at most `assets`. */
export const assetsFor = (n: bigint, assets: bigint, shares: bigint) => {
  const v = (n * (assets + 1n)) / (shares + VIRTUAL_SHARES);
  return v < assets ? v : assets;
};

// ── decoders ─────────────────────────────────────────────────────────────────

export interface HouseAccount {
  series: PublicKey; quoteMint: PublicKey; vault: PublicKey;
  /** The round the house's money is in; `null` while idle. */
  round: PublicKey | null;
  rentPayer: PublicKey;
  assets: bigint; inRound: bigint; pendingDeposits: bigint; claimable: bigint;
  totalShares: bigint; pendingWithdrawShares: bigint;
  epoch: number; generation: number; lastIndex: number;
  /** The house's fee income per settled round, averaged; 0 before its first. Sizes each round (`commitFor`). */
  feeEma: bigint;
  /** A listed coin's house: when it may go live (unix seconds); `HOUSE_REJECTED` if turned down; 0 otherwise. */
  opensAfter: bigint;
  /** A multi house: how many of its rounds hold its money now. Always 0 on a daily house. */
  liveRounds: number;
  /** A multi house: the highest share price seen at a collect (`sharePrice`); 0 before its first start. */
  peakPrice: bigint;
  /** A multi house: the drain day (`drainDay`) it last ran empty on. */
  drainedDay: number;
}
export interface HouseStakeAccount {
  house: PublicKey; owner: PublicKey;
  shares: bigint; pendingWithdraw: bigint; pendingDeposit: bigint; claimable: bigint;
  pendingEpoch: number; generation: number;
  /** No withdrawal before this (unix seconds): a listed coin's seed. 0 otherwise. */
  lockedUntil: bigint;
}
export interface HouseEpochAccount { house: PublicKey; epoch: number; assets: bigint; shares: bigint; wiped: boolean; generation: number }

class Reader {
  o = 8;
  constructor(private d: Uint8Array, name: keyof typeof ACCOUNT_DISC) {
    const want = accountDisc(name);
    if (d.length < 8 || want.some((b, i) => d[i] !== b)) throw new Error(`not a ${name} account`);
  }
  private view = () => new DataView(this.d.buffer, this.d.byteOffset, this.d.byteLength);
  key() { const k = new PublicKey(this.d.subarray(this.o, this.o + 32)); this.o += 32; return k; }
  u64() { const v = this.view().getBigUint64(this.o, true); this.o += 8; return v; }
  i64() { const v = this.view().getBigInt64(this.o, true); this.o += 8; return v; }
  u128() { const v = this.u64(); return v + (this.u64() << 64n); }
  u32() { const v = this.view().getUint32(this.o, true); this.o += 4; return v; }
  u8() { return this.d[this.o++]!; }
  bool() { return this.d[this.o++] !== 0; }
  skip(n: number) { this.o += n; }
}

export function decodeHouse(d: Uint8Array): HouseAccount {
  const r = new Reader(d, "House");
  const series = r.key(), quoteMint = r.key(), vault = r.key(), round = r.key(), rentPayer = r.key();
  return {
    series, quoteMint, vault, round: round.equals(PublicKey.default) ? null : round, rentPayer,
    assets: r.u64(), inRound: r.u64(), pendingDeposits: r.u64(), claimable: r.u64(),
    totalShares: r.u128(), pendingWithdrawShares: r.u128(),
    epoch: r.u32(), generation: r.u32(), lastIndex: r.u32(),
    feeEma: (r.skip(2), r.u64()),
    opensAfter: r.i64(),
    liveRounds: r.u8(), peakPrice: r.u64(), drainedDay: r.u32(),
  };
}
export function decodeHouseStake(d: Uint8Array): HouseStakeAccount {
  const r = new Reader(d, "HouseStake");
  return {
    house: r.key(), owner: r.key(), shares: r.u128(), pendingWithdraw: r.u128(), pendingDeposit: r.u64(), claimable: r.u64(),
    pendingEpoch: r.u32(), generation: r.u32(),
    lockedUntil: (r.skip(1), r.i64()),
  };
}
export function decodeHouseEpoch(d: Uint8Array): HouseEpochAccount {
  const r = new Reader(d, "HouseEpoch");
  return { house: r.key(), epoch: r.u32(), assets: r.u64(), shares: r.u128(), wiped: r.bool(), generation: r.u32() };
}

/** Constants of the program's round sizing (state/house.rs). */
export const HOUSE_FEE_MULTIPLE = 15n;
export const HOUSE_MIN_COMMIT_DIV = 10n;

/** What the house takes into its next round out of `assets` (the program's `commit_for`). */
export function commitFor(assets: bigint, feeEma: bigint): bigint {
  if (feeEma === 0n) return assets;
  const floor = assets / HOUSE_MIN_COMMIT_DIV;
  let c = feeEma * HOUSE_FEE_MULTIPLE;
  if (c < floor) c = floor;
  return c > assets ? assets : c;
}

// ── the multi house (mirrors `state::house`) ─────────────────────────────────

/** Each round of a multi house takes 1% of the fund. */
export const MULTI_COMMIT_DIV = 100n;
/** At most this many rounds of a multi house hold its money at once. */
export const MULTI_MAX_LIVE = 8;
/** A multi round may be started at most this long before it opens. */
export const MULTI_START_LEAD_SECS = 600n;
/** The daily drain: this second of each UTC day (00:00). */
export const MULTI_DRAIN_SECS_OF_DAY = 0n;
/** New rounds stop when the share price is 20% under its peak. */
export const DRAWDOWN_PAUSE_BPS = 2_000n;
export const PRICE_SCALE = 1_000_000_000_000n;
const DAY = 86_400n;
const U64_MAX = (1n << 64n) - 1n;

/** The longest series period whose house is a multi house (a pot). */
export const POT_MAX_PERIOD_SECS = 900;
/** Is this a multi house's series: a period of fifteen minutes or less, several rounds live at once?
 *  The devnet build only: a mainnet build keeps every house on the daily flow. */
export const isMultiSeries = (s: Pick<SeriesAccount, "periodSecs">) => thinsFor(s.periodSecs) && s.periodSecs <= POT_MAX_PERIOD_SECS;
/** What a multi house puts into one round: 1% of the fund, at most what the vault holds for the shares. */
export function multiCommit(assets: bigint, inRound: bigint): bigint {
  const c = (assets + inRound) / MULTI_COMMIT_DIV;
  return c < assets ? c : assets;
}
/** One share's value times `PRICE_SCALE`, as `assetsFor` prices it. Saturates at u64. */
export function sharePrice(value: bigint, totalShares: bigint): bigint {
  const v = ((value + 1n) * PRICE_SCALE) / (totalShares + VIRTUAL_SHARES);
  return v > U64_MAX ? U64_MAX : v;
}
/** Is `price` more than 20% under `peak`? Never with no peak. */
export const drawnDown = (price: bigint, peak: bigint) => peak > 0n && price * 10_000n < peak * (10_000n - DRAWDOWN_PAUSE_BPS);
const floorDiv = (a: bigint, b: bigint) => (a >= 0n ? a / b : -((-a + b - 1n) / b));
/** The drain day an instant falls in: day N runs from drain N to drain N+1. */
export function drainDay(t: bigint): number {
  const d = floorDiv(t - MULTI_DRAIN_SECS_OF_DAY, DAY);
  return Number(d < 0n ? 0n : d > 0xffff_ffffn ? 0xffff_ffffn : d);
}
/** How far ahead of its close a multi round may be started: one span (at least `MIN_ROUND_SECS`) plus ten minutes. */
export const multiReach = (span: bigint) => (span > MIN_ROUND_SECS ? span : MIN_ROUND_SECS) + MULTI_START_LEAD_SECS;
/** Does a round closing at `settlesAt` fall in the drain window `(D, D + multiReach(span)]`? */
export function inDrain(settlesAt: bigint, span: bigint): boolean {
  const off = (((settlesAt - MULTI_DRAIN_SECS_OF_DAY) % DAY) + DAY) % DAY;
  const d = settlesAt - off;
  return settlesAt > d && settlesAt <= d + multiReach(span);
}
/** The pot's value per share now: the vault part and the live rounds at what went in. */
export const houseSharePrice = (h: Pick<HouseAccount, "assets" | "inRound" | "totalShares">) => sharePrice(h.assets + h.inRound, h.totalShares);

/**
 * Why `house_start` would refuse round `index` of a multi house now, or
 * null when it would take it. The program's own rules, checked first so the
 * keeper does not pay for a refused send.
 */
export function startBlocked(h: HouseAccount, s: Pick<SeriesAccount, "periodSecs" | "closeSecs" | "clock" | "active">, index: number, now: bigint, decimals = 6): string | null {
  if (!isMultiSeries(s)) return "not a multi house";
  if (!s.active) return "series paused";
  if (h.liveRounds === 0 && h.round) return "finishing a daily round";
  if (h.liveRounds >= MULTI_MAX_LIVE) return `${h.liveRounds} rounds live, the most allowed`;
  if (!hasRound(s, index)) return "no round at this index";
  const settlesAt = closeOf(s, index), span = roundSpan(s.periodSecs);
  if (settlesAt < now + MIN_ROUND_SECS) return "too close to its close";
  if (settlesAt > now + multiReach(span)) return "too far ahead";
  if (inDrain(settlesAt, span)) return "in the daily drain window";
  if (h.liveRounds > 0 && h.drainedDay !== drainDay(now)) return "waiting for the daily drain";
  if (drawnDown(houseSharePrice(h), h.peakPrice)) return "paused: down 20% from its peak";
  if (multiCommit(h.assets, h.inRound) < 10n ** BigInt(decimals)) return "pot too small for a whole token";
  return null;
}

/** Everything behind the shares: in the vault and in the round, at what went in. */
export const houseCapital = (h: Pick<HouseAccount, "assets" | "inRound">) => h.assets + h.inRound;

/**
 * A stake as the program will book it on its next call (`book` and
 * `book_from_epoch` in `state::house`). A queued entry whose epoch has ended
 * is booked at that epoch's price, but only when its record `e` is given
 * (`epochFor` names it); without it the entry stays queued here. Shares a
 * later round wiped count as zero.
 */
export function bookStake(h: HouseAccount, s: HouseStakeAccount, e?: HouseEpochAccount | null): HouseStakeAccount {
  const out = { ...s };
  const pending = (x: HouseStakeAccount) => x.pendingDeposit > 0n || x.pendingWithdraw > 0n;
  if (pending(out) && out.pendingEpoch < h.epoch && e && e.epoch === out.pendingEpoch && e.house.equals(out.house)) {
    const paid = e.wiped ? 0n : assetsFor(out.pendingWithdraw, e.assets, e.shares);
    const minted = e.wiped ? sharesFor(out.pendingDeposit, 0n, 0n) : sharesFor(out.pendingDeposit, e.assets, e.shares);
    out.shares = (e.wiped ? 0n : out.shares - out.pendingWithdraw) + minted;
    out.claimable += paid;
    out.pendingDeposit = 0n;
    out.pendingWithdraw = 0n;
    out.generation = e.generation;
  }
  if (out.generation !== h.generation && !pending(out)) {
    out.shares = 0n;
    out.generation = h.generation;
  }
  return out;
}

/** What a stake is worth now, booked as the program would book it. While the
 *  house is in a round, the part in it counts at what went in; the queued part
 *  is valued at the share price of the moment, not yet final. Pass the epoch
 *  record of an ended queue (`epochFor`) to see it booked: its withdrawal in
 *  `claimable`, its deposit as shares. Without it, an ended queue still shows
 *  as queued. */
export function stakeValue(h: HouseAccount, s: HouseStakeAccount, e?: HouseEpochAccount | null) {
  const b = bookStake(h, s, e);
  const shares = b.generation === h.generation ? b.shares : 0n;
  return { shares, value: assetsFor(shares, houseCapital(h), h.totalShares), queuedDeposit: b.pendingDeposit, queuedShares: b.pendingWithdraw, claimable: b.claimable };
}

/** The epoch record a stake's next call must bring, or `undefined`. */
export function epochFor(house: PublicKey, h: HouseAccount, s: HouseStakeAccount | null, programId = SOOTH_CORE_PROGRAM_ID) {
  if (!s || (s.pendingDeposit === 0n && s.pendingWithdraw === 0n) || s.pendingEpoch >= h.epoch) return undefined;
  return deriveHouseEpoch(house, s.pendingEpoch, programId);
}

// ── builders ─────────────────────────────────────────────────────────────────

export interface HouseRefs {
  house: PublicKey;
  quoteMint: PublicKey;
  tokenProgram: PublicKey;
  programId?: PublicKey;
}
const pid = (r: { programId?: PublicKey }) => r.programId ?? SOOTH_CORE_PROGRAM_ID;
const ix = (r: { programId?: PublicKey }, d: Buffer, keys: AccountMeta[]) => new TransactionInstruction({ programId: pid(r), data: d, keys });
/** Anchor reads the program's own id as "this optional account is absent". */
const opt = (r: { programId?: PublicKey }, k?: PublicKey) => ro(k ?? pid(r));

export function createHouseIx(a: { payer: PublicKey; series: PublicKey; quoteMint: PublicKey; tokenProgram: PublicKey; issuerTrusted?: boolean; programId?: PublicKey }) {
  const programId = pid(a), house = deriveHouse(a.series, programId);
  return ix(a, data("house_create"), [
    signer(a.payer), ro(config(programId)), ro(a.series), rw(house), ro(a.quoteMint), rw(deriveHouseVault(house, programId)),
    opt(a, a.issuerTrusted ? deriveMintApproval(a.quoteMint, programId) : undefined), ro(a.tokenProgram), ro(SystemProgram.programId),
  ]);
}

/** `amount` is what the house is credited; `maxGross` (default `amount`)
 *  the most that may leave the wallet, a coin's transfer fee included. */
export function houseDepositIx(r: HouseRefs, lp: PublicKey, lpToken: PublicKey, amount: bigint, epoch?: PublicKey, maxGross = amount) {
  const programId = pid(r);
  return ix(r, data("house_deposit", u64(amount), u64(maxGross)), [
    signer(lp), ro(config(programId)), rw(r.house), ro(r.quoteMint), rw(deriveHouseVault(r.house, programId)), rw(lpToken),
    rw(deriveHouseStake(r.house, lp, programId)), opt(r, epoch), ro(r.tokenProgram), ro(SystemProgram.programId),
  ]);
}

const lpKeys = (r: HouseRefs, lp: PublicKey, lpToken: PublicKey, epoch?: PublicKey) => {
  const programId = pid(r);
  return [
    signer(lp, false), rw(r.house), rw(deriveHouseStake(r.house, lp, programId)), opt(r, epoch), ro(r.quoteMint),
    rw(deriveHouseVault(r.house, programId)), rw(lpToken), ro(r.tokenProgram),
  ];
};
export const houseWithdrawIx = (r: HouseRefs, lp: PublicKey, lpToken: PublicKey, shares: bigint, epoch?: PublicKey) =>
  ix(r, data("house_withdraw", u128(shares)), lpKeys(r, lp, lpToken, epoch));
export const houseCancelDepositIx = (r: HouseRefs, lp: PublicKey, lpToken: PublicKey) =>
  ix(r, data("house_cancel_deposit"), lpKeys(r, lp, lpToken));
export const houseClaimIx = (r: HouseRefs, lp: PublicKey, lpToken: PublicKey, epoch?: PublicKey) =>
  ix(r, data("house_claim"), lpKeys(r, lp, lpToken, epoch));

/** Start round `index` of the house's series with as much as its trading
 *  can carry (`commitFor`), its money kept in the house's vault. Anyone. */
export function houseStartIx(r: HouseRefs & { series: PublicKey }, cranker: PublicKey, index: number) {
  const programId = pid(r);
  const ladder = deriveLadderPda({ series: r.series, index }, programId);
  return ix(r, data("house_start", u32(index)), [
    signer(cranker), ro(config(programId)), rw(r.house), ro(r.series), rw(ladder), ro(r.quoteMint),
    rw(deriveLadderTranche(ladder, r.house, 0, programId)), ro(SystemProgram.programId),
  ]);
}

/** Does collecting the house now write an epoch record (`HouseEpoch`)? Only
 *  when something is queued: otherwise no stake belongs to the epoch. */
export const houseCollectWritesEpoch = (h: Pick<HouseAccount, "pendingDeposits" | "pendingWithdrawShares">) => h.pendingDeposits > 0n || h.pendingWithdrawShares > 0n;

/** Book the house home from its finished round and process the queue. Anyone.
 *  The epoch record is passed only when something is queued (its rent is
 *  never returned); otherwise its slot is the program id (Anchor's "none"). */
export function houseCollectIx(r: HouseRefs, cranker: PublicKey, h: Pick<HouseAccount, "round" | "rentPayer" | "epoch" | "pendingDeposits" | "pendingWithdrawShares">) {
  const programId = pid(r);
  if (!h.round) throw new Error("the house is not in a round");
  return ix(r, data("house_collect"), [
    signer(cranker), rw(r.house), rw(h.round), rw(deriveLadderTranche(h.round, r.house, 0, programId)), rw(h.rentPayer),
    houseCollectWritesEpoch(h) ? rw(deriveHouseEpoch(r.house, h.epoch, programId)) : ro(programId), ro(SystemProgram.programId),
  ]);
}

/** Book one finished round of a multi house home. Anyone. The epoch record is
 *  passed only when this is the last live round (the drain) and something is
 *  queued; the tranche's rent goes back to whoever started the round. The
 *  pot's ComboBook goes last, for the drain guard. */
export function houseCollectRoundIx(
  r: HouseRefs, cranker: PublicKey, ladder: PublicKey, l: Pick<LadderAccount, "creator">,
  h: Pick<HouseAccount, "liveRounds" | "epoch" | "pendingDeposits" | "pendingWithdrawShares">,
) {
  const programId = pid(r);
  const record = h.liveRounds === 1 && houseCollectWritesEpoch(h);
  return ix(r, data("house_collect_round"), [
    signer(cranker), rw(r.house), rw(ladder), rw(deriveLadderTranche(ladder, r.house, 0, programId)), rw(l.creator),
    record ? rw(deriveHouseEpoch(r.house, h.epoch, programId)) : ro(programId), ro(SystemProgram.programId),
    // The pot's ComboBook, always last: the program reads it only at the drain, to refuse
    // it while a combo is open (6069 ComboOpen). A program before combos ignores it.
    ro(find([enc.encode("combo_book"), r.house.toBytes()], programId)),
  ]);
}

/** Lift a multi house's drawdown pause: its share price now becomes its peak. Protocol authority.
 *  Refused (HouseMultiOnly) on a house whose series is not a pot's. */
export function houseRearmIx(r: Pick<HouseRefs, "house" | "programId"> & { series: PublicKey }, authority: PublicKey) {
  return ix(r, data("house_rearm"), [signer(authority, false), ro(config(pid(r))), rw(r.house), ro(r.series)]);
}

// ── the keeper's part ────────────────────────────────────────────────────────

/** `getProgramAccounts` filters for every house. */
export const houseFilters = (): GetProgramAccountsFilter[] => [{ memcmp: { offset: 0, bytes: base58(Uint8Array.from(ACCOUNT_DISC.House)) } }];

/** What a house needs next: book it home from a finished round, start the
 *  next one, or nothing. `round` is its round's state, when it is in one.
 *  Null for a multi house (pass its series to tell): the 15-minute keeper
 *  starts and collects its rounds one by one. */
export function houseStep(h: HouseAccount, round: Pick<LadderAccount, "status"> | null, decimals: number, series?: Pick<SeriesAccount, "periodSecs">): "collect" | "start" | null {
  if ((h.liveRounds ?? 0) > 0 || (series && isMultiSeries(series))) return null;
  if (h.round) return round && (round.status === "settled" || round.status === "void") ? "collect" : null;
  return h.assets >= 10n ** BigInt(decimals) ? "start" : null;
}

/** The round an idle house starts: the first of its series that closes at
 *  least `leadSecs` from now (the program's fifteen minutes, plus room). */
export function houseStartIndex(s: Pick<SeriesAccount, "periodSecs" | "closeSecs" | "clock">, now: bigint, leadSecs = 15n * 60n + 90n): number {
  let i = indexAtOrBefore(s, now) + 1;
  for (let n = 0; n < 14 && (!hasRound(s, i) || closeOf(s, i) < now + leadSecs); n++) i++;
  return i;
}
