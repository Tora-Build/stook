// On-chain combos: one stake on 2 to 4 rounds of a pot, paid only if every
// leg hits (program: `state/combo.rs`, `math/combo.rs`, `instructions/combo.rs`).
//
// The price math is a bigint port of `math/combo.rs`, op for op, so the quote
// here is the payout the program books, to the base unit.
// `tests/combo-math.test.ts` holds it to the program's own vectors.

import { PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, TransactionInstruction, type AccountMeta, type GetProgramAccountsFilter } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { SOOTH_CORE_PROGRAM_ID } from "../program.js";
import { lnWad, wadDiv, WAD } from "../math/lmsr.js";
import type { LadderAccount } from "./accounts.js";
import { band, BINS, isqrt, marginalPrice, type Curve } from "./math.js";
import { prior, seriesVariance, warmedUp, type SeriesAccount } from "./series.js";
import { base58 } from "./crank.js";
import { drawnDown, isMultiSeries, sharePrice, type HouseAccount } from "./house.js";

const enc = new TextEncoder();

// ── discriminators and codes ─────────────────────────────────────────────────

export const COMBO_DISC = {
  combo_open: [64, 195, 14, 2, 16, 69, 41, 26],
  combo_settle: [116, 75, 158, 251, 57, 174, 13, 203],
} as const;
export const COMBO_ACCOUNT_DISC = {
  Combo: [56, 70, 203, 192, 83, 186, 125, 24],
  ComboBook: [7, 149, 193, 60, 22, 127, 177, 9],
} as const;
export const COMBO_EVENT_DISC = {
  ComboOpened: [57, 139, 240, 192, 168, 206, 180, 26],
  ComboSettled: [98, 35, 128, 90, 48, 4, 59, 152],
} as const;

/** The program's combo errors (error.rs, appended after HouseInDrain). */
export const COMBO_ERR = {
  ComboNotPot: 6061,
  ComboBadLegs: 6062,
  ComboLegLate: 6063,
  ComboTooBig: 6064,
  ComboNotWorth: 6065,
  ComboNotAlone: 6066,
  ComboWrongAccount: 6067,
  ComboNotDone: 6068,
  ComboOpen: 6069,
} as const;
export type ComboErrName = keyof typeof COMBO_ERR;
/** The other refusals comboQuote can name before a send. */
export type ComboRefusal = ComboErrName | "HousePaused" | "MathOverflow";

// ── constants (math/combo.rs) ────────────────────────────────────────────────

export const COMBO_EDGE_BPS = 1_500;
export const COMBO_EDGE_WAD = 1_500n * 100_000_000_000_000n;
export const COMBO_POT_BPS = 500n;
export const COMBO_ONE_BPS = 50n;
export const COMBO_MIN_MULT_BPS = 11_000n;
export const COMBO_MAX_MULT = 100n;
export const P_LEG_FLOOR = WAD / 100n;
/** The smallest stake: 0.01 coin, never 0 (as the program's `min_stake`). */
export const comboMinStake = (decimals: number): bigint => { const m = 10n ** BigInt(decimals) / 100n; return m > 0n ? m : 1n; };
export const P_FLOOR = (WAD * (10_000n - 1_500n)) / (10_000n * 100n);
export const COMBO_LEAD_SECS = 180;
export const COMBO_MIN_LEGS = 2;
export const COMBO_MAX_LEGS = 4;
export const PHI_ERR_E9 = 200_000n;
export const OUTSIDE_K_E9 = 242_000_000n;
export const SIGMA_FLOOR_NUM = 9n;
export const SIGMA_FLOOR_DEN = 16n;
/** The IN case is worked out at 3/4 of the floor spread, so t4 steps are bounded too (math/combo.rs TAIL_S_*). */
export const TAIL_S_NUM = 3n;
export const TAIL_S_DEN = 4n;
/** Compute to ask for a combo_open with 4 legs, until measured. */
export const comboOpenComputeUnits = 600_000;
export const comboSettleComputeUnits = 300_000;
export const COMBO_BOOK_SIZE = 157;
export const COMBO_SIZE = 389;

const E9 = 1_000_000_000n;
const DAY = 86_400n;
const LAST = BINS - 1;

/** round(Phi(j/16) * 1e9) for j = 0..=96 (packages/programs-core/scripts/phi_table.py). */
export const PHI_E9: readonly number[] = [
  500000000, 524917669, 549738225, 574365688, 598706326, 622669718, 646169767, 669125612,
  691462461, 713112298, 734014471, 754116150, 773372648, 791747607, 809213047, 825749288,
  841344746, 855995621, 869705483, 882484772, 894350226, 905324257, 915434278, 924712014,
  933192799, 940914877, 947918721, 954246375, 959940843, 965045513, 969603638, 973657873,
  977249868, 980419921, 983206694, 985646978, 987775527, 989624927, 991225525, 992605393,
  993790335, 994803921, 995667552, 996400545, 997020237, 997542099, 997979863, 998345649,
  998650102, 998902518, 999110975, 999282458, 999422975, 999537669, 999630922, 999706445,
  999767371, 999816330, 999855519, 999886766, 999911583, 999931216, 999946688, 999958833,
  999968329, 999975725, 999981463, 999985898, 999989311, 999991929, 999993928, 999995450,
  999996602, 999997473, 999998127, 999998617, 999998983, 999999255, 999999456, 999999604,
  999999713, 999999793, 999999851, 999999893, 999999924, 999999946, 999999962, 999999973,
  999999981, 999999987, 999999991, 999999994, 999999996, 999999997, 999999998, 999999999,
  999999999,
];

// ── the normal CDF, bracketed ────────────────────────────────────────────────

const SIX = 6n * WAD;
const phi = (j: bigint) => BigInt(PHI_E9[Number(j)]!);

/** An upper bound on Phi(z), 1e9 scale. `z` is WAD. */
export function phiUp(z: bigint): bigint {
  if (z < 0n) return E9 - phiDn(-z);
  if (z >= SIX) return E9;
  const t = z * 16n, j = t / WAD, f = t % WAD;
  const v = phi(j) + ((phi(j + 1n) - phi(j)) * f + WAD - 1n) / WAD + PHI_ERR_E9;
  return v < E9 ? v : E9;
}

/** A lower bound on Phi(z), 1e9 scale. `z` is WAD. */
export function phiDn(z: bigint): bigint {
  if (z < 0n) return E9 - phiUp(-z);
  if (z >= SIX) { const v = BigInt(PHI_E9[96]!) - PHI_ERR_E9; return v > 0n ? v : 0n; }
  const t = z * 16n, j = t / WAD, f = t % WAD;
  const v = phi(j) + ((phi(j + 1n) - phi(j)) * f) / WAD - PHI_ERR_E9;
  return v > 0n ? v : 0n;
}

// ── the bound ────────────────────────────────────────────────────────────────

/** `wad_mul_up`: a·b / WAD, rounded up. */
export const wadMulUp = (a: bigint, b: bigint) => (a * b + WAD - 1n) / WAD;
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/** One leg's chance (WAD): the live odds, floored at the opening odds and at 1%, plus one unit. */
export function legChance(liveWad: bigint, openWad: bigint): bigint {
  return min(WAD, max(max(max(liveWad, openWad), 0n), P_LEG_FLOOR) + 1n);
}

/** A band in log price, relative to leg 0's p0 (WAD). `null` is an open tail. */
export interface LogBand { lo: bigint | null; hi: bigint | null }

/** The band of bins `lo..=hi` of a leg, `off` and `step` in WAD. */
export function logBand(off: bigint, step: bigint, lo: number, hi: number): LogBand {
  return { lo: lo === 0 ? null : off + BigInt(lo - 32) * step, hi: hi === LAST ? null : off + BigInt(hi - 31) * step };
}

/**
 * The factor c_k (WAD): an upper bound on the chance leg k hits given the
 * last leg hit, for any price path at least as volatile as `s` (WAD of log
 * price). `prev` is the earlier band, already widened. Not yet floored at p_k.
 */
export function condFactor(prev: LogBand, cur: LogBand, s: bigint): bigint {
  if (s <= 0n) return WAD;
  // x*: the point of the earlier band nearest the middle of this one. A tail
  // band takes the end of the earlier band nearest its tail.
  let x: bigint;
  if (cur.lo !== null && cur.hi !== null) x = floorDiv(cur.lo + cur.hi, 2n);
  else if (cur.lo === null && cur.hi !== null) { if (prev.lo === null) return WAD; x = prev.lo; }
  else if (cur.lo !== null && cur.hi === null) { if (prev.hi === null) return WAD; x = prev.hi; }
  else return WAD;
  if (prev.lo !== null && x < prev.lo) x = prev.lo;
  if (prev.hi !== null && x > prev.hi) x = prev.hi;
  const inside = (cur.lo === null || cur.lo <= x) && (cur.hi === null || x <= cur.hi);
  if (inside) {
    // At 3/4 of the floor spread, so a fat-tailed (t4) step is bounded too.
    const si = (s * TAIL_S_NUM) / TAIL_S_DEN;
    if (si <= 0n) return WAD;
    const up = cur.hi === null ? E9 : phiUp(zOf(cur.hi, x, si, true));
    const dn = cur.lo === null ? 0n : phiDn(zOf(cur.lo, x, si, false));
    const q = up > dn ? (up - dn < E9 ? up - dn : E9) : 0n;
    return q * E9;
  }
  if (cur.lo === null || cur.hi === null) return WAD;
  const d = x < cur.lo ? cur.lo - x : x - cur.hi;
  const w = cur.hi - cur.lo;
  return min(WAD, (OUTSIDE_K_E9 * E9 * w + d - 1n) / d);
}

/** Floor division (toward minus infinity), as Rust's `div_euclid` with a positive divisor. */
const floorDiv = (a: bigint, b: bigint) => { const q = a / b; return a % b !== 0n && a < 0n ? q - 1n : q; };

/** z = (edge - x) / s in WAD, clamped to ±6; rounded up for the upper edge, down for the lower. */
function zOf(edge: bigint, x: bigint, s: bigint, up: boolean): bigint {
  const d = edge - x, six = 6n * s;
  if ((d < 0n ? -d : d) >= six) return d > 0n ? SIX : -SIX;
  const num = d * WAD, q = floorDiv(num, s);
  return up && num - q * s !== 0n ? q + 1n : q;
}

/** P_up (WAD): the smallest p_i · Π_{k>i} c'_k, at least `P_FLOOR`. */
export function comboBound(p: bigint[], c: bigint[]): bigint {
  let best: bigint | null = null;
  for (let i = 0; i < p.length; i++) {
    let t = p[i]!;
    for (let k = i + 1; k < p.length; k++) t = wadMulUp(t, c[k]!);
    if (best === null || t < best) best = t;
  }
  return max(P_FLOOR, best ?? WAD);
}

/** The multiplier (WAD, floored, at most 100x) and the payout for `stake` (floored). */
export function comboPayout(stake: bigint, pUp: bigint): { multWad: bigint; payout: bigint } {
  const multWad = ((WAD - COMBO_EDGE_WAD) * WAD) / pUp;
  return { multWad, payout: (stake * multWad) / WAD };
}

/** One leg as the pricer reads it. */
export interface ComboLegInput {
  /** The live odds of the band, WAD (`quote` on the round's curve). */
  liveWad: bigint;
  varBandsE9: bigint;
  p0: bigint;
  stepBps: number;
  opensAt: bigint;
  settlesAt: bigint;
  lo: number;
  hi: number;
  /** The opening odds of the band, WAD; worked out from `prior(varBandsE9)` when absent. */
  openWad?: bigint;
}

export interface ComboPrice { legs: { pWad: bigint; cWad: bigint }[]; /** The bound before the floor. */ raw: bigint; pUp: bigint; varLo: bigint }

/**
 * Price a combo: each leg's chance p_k, each factor c'_k and the bound P_up.
 * `seriesVar` is the series' daily variance (WAD). Throws "ComboBadLegs" when
 * the legs give no usable variance.
 */
export function comboPrice(seriesVar: bigint, legs: ComboLegInput[]): ComboPrice {
  // Step 1: each leg's chance.
  const priors = new Map<bigint, Curve>();
  if (legs.length < COMBO_MIN_LEGS || legs.length > COMBO_MAX_LEGS) throw new Error("ComboBadLegs");
  const p = legs.map((l) => {
    let open = l.openWad;
    if (open === undefined) {
      let pr = priors.get(l.varBandsE9);
      if (!pr) { pr = prior(l.varBandsE9 * E9); priors.set(l.varBandsE9, pr); }
      open = marginalPrice(pr, band(l.lo, l.hi));
    }
    return legChance(l.liveWad, open);
  });
  // Step 3: the volatility floor.
  let varDay = seriesVar;
  for (const l of legs) {
    const step = BigInt(l.stepBps);
    if (l.settlesAt <= l.opensAt || l.p0 <= 0n || l.stepBps <= 0) throw new Error("ComboBadLegs");
    const implied = ((((l.varBandsE9 * E9 * step * step) / 100_000_000n) * DAY) / (l.settlesAt - l.opensAt));
    if (implied < varDay) varDay = implied;
  }
  if (varDay <= 0n) throw new Error("ComboBadLegs");
  const varLo = (varDay * SIGMA_FLOOR_NUM) / SIGMA_FLOOR_DEN;
  // Steps 2 and 4: bands in log price, then each factor.
  const p00 = legs[0]!.p0;
  const bands = legs.map((l) => logBand(lnWad(wadDiv(l.p0, p00)), BigInt(l.stepBps) * 100_000_000_000_000n, l.lo, l.hi));
  const c = legs.map((l, k) => {
    if (k === 0) return 0n;
    const pb = bands[k - 1]!, widen = (BigInt(legs[k - 1]!.stepBps) * 100_000_000_000_000n) / 8n;
    const prev: LogBand = { lo: pb.lo === null ? null : pb.lo - widen, hi: pb.hi === null ? null : pb.hi + widen };
    const dt = l.settlesAt - legs[k - 1]!.settlesAt;
    if (dt <= 0n) throw new Error("ComboBadLegs");
    const s = isqrt(((varLo * dt) / DAY) * WAD);
    return max(condFactor(prev, bands[k]!, s), p[k]!);
  });
  // Step 5: the bound.
  let raw = -1n;
  for (let i = 0; i < p.length; i++) {
    let t = p[i]!;
    for (let k = i + 1; k < p.length; k++) t = wadMulUp(t, c[k]!);
    if (raw < 0n || t < raw) raw = t;
  }
  return { legs: p.map((pWad, k) => ({ pWad, cWad: c[k]! })), raw, pUp: max(P_FLOOR, raw), varLo };
}

// ── accounts ─────────────────────────────────────────────────────────────────

export const deriveComboBook = (house: PublicKey, programId = SOOTH_CORE_PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([enc.encode("combo_book"), house.toBytes()], programId)[0];
const u64le = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };
export const deriveCombo = (house: PublicKey, owner: PublicKey, nonce: bigint, programId = SOOTH_CORE_PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([enc.encode("combo"), house.toBytes(), owner.toBytes(), u64le(nonce)], programId)[0];

/** A fresh nonce: the time in ms times 1024, plus 10 random bits. */
export const comboNonce = (ms = Date.now()) => BigInt(Math.floor(ms)) * 1024n + BigInt(Math.floor(Math.random() * 1024));

export interface ComboBookAccount {
  house: PublicKey; bump: number;
  /** Combos not settled yet. */
  open: number;
  /** The pot's own money at risk (also inside the house's `inRound`). */
  locked: bigint;
  /** Net stakes in the vault, in no LP's value until settle. */
  stakes: bigint;
  payout: bigint;
  openedTotal: bigint; wonTotal: bigint; lostTotal: bigint;
}

export interface ComboLeg { ladder: PublicKey; settlesAt: bigint; lo: number; hi: number; pWad: bigint; cWad: bigint }
export interface ComboAccount {
  owner: PublicKey; house: PublicKey; nonce: bigint;
  /** S: what arrived in the vault. */
  stake: bigint;
  /** L: what a win sends (before the coin's transfer fee). */
  payout: bigint;
  /** X = L - S. */
  locked: bigint;
  openedAt: bigint; pUpWad: bigint; n: number; status: number; bump: number; edgeBps: number;
  legs: ComboLeg[];
}

function check(d: Uint8Array, disc: readonly number[], size: number, what: string) {
  if (d.length < size) throw new Error(`${what}: ${d.length} bytes, expected ${size}`);
  for (let i = 0; i < 8; i++) if (d[i] !== disc[i]) throw new Error(`not a ${what} account`);
  return new DataView(d.buffer, d.byteOffset, d.byteLength);
}
const keyAt = (d: Uint8Array, o: number) => new PublicKey(d.subarray(o, o + 32));

export function decodeComboBook(d: Uint8Array): ComboBookAccount {
  const v = check(d, COMBO_ACCOUNT_DISC.ComboBook, COMBO_BOOK_SIZE, "ComboBook");
  const u = (o: number) => v.getBigUint64(o, true);
  return { house: keyAt(d, 8), bump: d[40]!, open: v.getUint32(41, true), locked: u(45), stakes: u(53), payout: u(61), openedTotal: u(69), wonTotal: u(77), lostTotal: u(85) };
}

export function decodeCombo(d: Uint8Array): ComboAccount {
  const v = check(d, COMBO_ACCOUNT_DISC.Combo, COMBO_SIZE, "Combo");
  const u = (o: number) => v.getBigUint64(o, true);
  const n = d[120]!;
  const legs: ComboLeg[] = [];
  for (let k = 0; k < Math.min(n, COMBO_MAX_LEGS); k++) {
    const o = 125 + k * 58;
    legs.push({ ladder: keyAt(d, o), settlesAt: v.getBigInt64(o + 32, true), lo: d[o + 40]!, hi: d[o + 41]!, pWad: u(o + 42), cWad: u(o + 50) });
  }
  return {
    owner: keyAt(d, 8), house: keyAt(d, 40), nonce: u(72), stake: u(80), payout: u(88), locked: u(96),
    openedAt: v.getBigInt64(104, true), pUpWad: u(112), n, status: d[121]!, bump: d[122]!, edgeBps: v.getUint16(123, true), legs,
  };
}

/** `getProgramAccounts` filters for combos: every one, or a house's, or an owner's. */
export function comboFilters(o: { house?: PublicKey; owner?: PublicKey } = {}): GetProgramAccountsFilter[] {
  return [
    { dataSize: COMBO_SIZE },
    { memcmp: { offset: 0, bytes: base58(Uint8Array.from(COMBO_ACCOUNT_DISC.Combo)) } },
    ...(o.owner ? [{ memcmp: { offset: 8, bytes: o.owner.toBase58() } }] : []),
    ...(o.house ? [{ memcmp: { offset: 40, bytes: o.house.toBase58() } }] : []),
  ];
}

// ── outcome ──────────────────────────────────────────────────────────────────

export type ComboOutcome = "lost" | "won" | "refund" | "wait";

/**
 * What `combo_settle` would do now, from the leg rounds (in leg order, or
 * null where a round cannot be read, which counts as not final). A miss
 * loses at once; otherwise any leg still open waits; then a void refunds.
 */
export function comboOutcome(c: Pick<ComboAccount, "legs">, ladders: (Pick<LadderAccount, "status" | "settledBin"> | null | undefined)[]): ComboOutcome {
  let pending = false, voided = false;
  for (let k = 0; k < c.legs.length; k++) {
    const l = ladders[k], g = c.legs[k]!;
    if (!l) { pending = true; continue; }
    if (l.status === "settled") { if (l.settledBin === null || l.settledBin < g.lo || l.settledBin > g.hi) return "lost"; }
    else if (l.status === "void") voided = true;
    else pending = true;
  }
  return pending ? "wait" : voided ? "refund" : "won";
}

// ── instructions ─────────────────────────────────────────────────────────────

const ro = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });

export interface ComboOpenArgs {
  owner: PublicKey; house: PublicKey; series: PublicKey; quoteMint: PublicKey; tokenProgram: PublicKey;
  /** The house's vault; derived from the house when absent. */
  vault?: PublicKey;
  /** The owner's token account; the associated one when absent. */
  ownerToken?: PublicKey;
  nonce: bigint;
  /** S, net: what must arrive in the vault. */
  stake: bigint;
  /** The most that may leave the wallet, the coin's 3% fee included. */
  maxGross: bigint;
  /** The least payout the owner accepts. */
  minPayout: bigint;
  legs: { ladder: PublicKey; lo: number; hi: number }[];
  programId?: PublicKey;
}

export function comboOpenIx(a: ComboOpenArgs): TransactionInstruction {
  const programId = a.programId ?? SOOTH_CORE_PROGRAM_ID;
  const n = a.legs.length;
  if (n < COMBO_MIN_LEGS || n > COMBO_MAX_LEGS) throw new Error("a combo takes 2 to 4 legs");
  // 8 + 32 + 1 + 4 + 4 = 49 bytes with the discriminator.
  const data = new Uint8Array(8 + 41);
  data.set(COMBO_DISC.combo_open, 0);
  const v = new DataView(data.buffer);
  v.setBigUint64(8, a.nonce, true); v.setBigUint64(16, a.stake, true); v.setBigUint64(24, a.maxGross, true); v.setBigUint64(32, a.minPayout, true);
  data[40] = n;
  a.legs.forEach((g, k) => { data[41 + k] = g.lo; data[45 + k] = g.hi; });
  const vault = a.vault ?? PublicKey.findProgramAddressSync([enc.encode("house_vault"), a.house.toBytes()], programId)[0];
  const ownerToken = a.ownerToken ?? getAssociatedTokenAddressSync(a.quoteMint, a.owner, false, a.tokenProgram);
  const config = PublicKey.findProgramAddressSync([enc.encode("protocol_config")], programId)[0];
  return new TransactionInstruction({
    programId, data: Buffer.from(data),
    keys: [
      { pubkey: a.owner, isSigner: true, isWritable: true }, ro(config), rw(a.house), ro(a.series),
      rw(deriveComboBook(a.house, programId)), rw(deriveCombo(a.house, a.owner, a.nonce, programId)), rw(vault), rw(ownerToken),
      ro(a.quoteMint), ro(SYSVAR_INSTRUCTIONS_PUBKEY), ro(a.tokenProgram), ro(SystemProgram.programId),
      ...a.legs.map((g) => rw(g.ladder)),
    ],
  });
}

export interface ComboSettleArgs {
  cranker: PublicKey;
  /** The combo's address and its account. */
  combo: PublicKey;
  account: Pick<ComboAccount, "owner" | "house" | "legs">;
  quoteMint: PublicKey; tokenProgram: PublicKey;
  /** A win or a refund sends to the owner's token account; a loss passes none. */
  pay: boolean;
  vault?: PublicKey;
  ownerToken?: PublicKey;
  programId?: PublicKey;
}

export function comboSettleIx(a: ComboSettleArgs): TransactionInstruction {
  const programId = a.programId ?? SOOTH_CORE_PROGRAM_ID;
  const house = a.account.house, owner = a.account.owner;
  const vault = a.vault ?? PublicKey.findProgramAddressSync([enc.encode("house_vault"), house.toBytes()], programId)[0];
  const ownerToken = a.pay ? rw(a.ownerToken ?? getAssociatedTokenAddressSync(a.quoteMint, owner, false, a.tokenProgram)) : ro(programId);
  return new TransactionInstruction({
    programId, data: Buffer.from(COMBO_DISC.combo_settle),
    keys: [
      { pubkey: a.cranker, isSigner: true, isWritable: false }, rw(house), rw(deriveComboBook(house, programId)), rw(a.combo), rw(owner), rw(vault),
      ownerToken, ro(a.quoteMint), ro(a.tokenProgram),
      ...a.account.legs.map((g) => rw(g.ladder)),
    ],
  });
}

// ── the quote, as the program checks it ──────────────────────────────────────

export interface ComboQuoteLeg { ladder: PublicKey; lo: number; hi: number }

export interface ComboQuote {
  /** The joint bound used (WAD). 0 when refused before pricing. */
  pUp: bigint;
  multWad: bigint;
  /** The multiplier as a number, for display. */
  mult: number;
  /** L, gross, what a win sends. */
  payout: bigint;
  /** X = L - S, the pot's own money it locks. */
  locked: bigint;
  legs: { pWad: bigint; cWad: bigint }[];
  /** How much more X the pot takes now (its 5% cap less what is locked, at most its free money). */
  room: bigint;
  /** The largest stake that passes every cap at this price; 0 when none does. */
  maxStake: bigint;
  /** Why the program would refuse it, checked in the program's order; absent when it would take it. */
  refusal?: ComboRefusal;
  /** The cap that refused it ("ComboTooBig" or "ComboNotWorth"), when one did. */
  cappedBy?: "pot" | "one" | "assets" | "worth";
}

export interface ComboQuoteInput {
  /** Each leg's round, in leg order. */
  ladders: LadderAccount[];
  legs: ComboQuoteLeg[];
  series: Pick<SeriesAccount, "periodSecs" | "varWad" | "observations">;
  house: Pick<HouseAccount, "series" | "vault" | "assets" | "inRound" | "totalShares" | "peakPrice" | "liveRounds">;
  /** The pot's ComboBook, or null before the first combo. */
  book: Pick<ComboBookAccount, "locked"> | null;
  now: bigint;
  /** S, net. */
  stake: bigint;
}

const refuse = (refusal: ComboRefusal, extra: Partial<ComboQuote> = {}): ComboQuote =>
  ({ pUp: 0n, multWad: 0n, mult: 0, payout: 0n, locked: 0n, legs: [], room: 0n, maxStake: 0n, refusal, ...extra });

/**
 * What `combo_open` would book for this stake now, with every check the
 * program makes, in its order, so the app can say why before it sends. The
 * pause flag and the "alone in the transaction" rule are not known here.
 */
export function comboQuote(q: ComboQuoteInput): ComboQuote {
  const { ladders, legs, series, house, now, stake } = q;
  // 2. A pot, warmed up, with rounds live.
  if (!isMultiSeries(series) || !warmedUp(series) || house.liveRounds <= 0) return refuse("ComboNotPot");
  // 3. Not drawn down.
  const value = house.assets + house.inRound;
  if (drawnDown(sharePrice(value, house.totalShares), house.peakPrice)) return refuse("HousePaused");
  // 5. The legs and the stake.
  const n = legs.length, decimals = ladders[0]?.decimals ?? 0;
  if (n < COMBO_MIN_LEGS || n > COMBO_MAX_LEGS || ladders.length !== n || stake < comboMinStake(decimals)) return refuse("ComboBadLegs");
  // 6. Each leg.
  for (let k = 0; k < n; k++) {
    const l = ladders[k]!, g = legs[k]!;
    if (!l.sharedVault || !l.vault.equals(house.vault) || !l.series.equals(house.series)) return refuse("ComboWrongAccount");
    const tradeable = l.status === "open" && now >= l.opensAt && now < l.locksAt;
    if (!tradeable || now + BigInt(COMBO_LEAD_SECS) > l.locksAt) return refuse("ComboLegLate");
    if (l.p0 <= 0n || l.stepBps <= 0 || l.varBandsE9 <= 0n || l.p0Expo !== ladders[0]!.p0Expo) return refuse("ComboBadLegs");
    if (!(Number.isInteger(g.lo) && Number.isInteger(g.hi)) || g.lo < 0 || g.lo > g.hi || g.hi > LAST || (g.lo === 0 && g.hi === LAST)) return refuse("ComboBadLegs");
    if (k > 0 && l.settlesAt < ladders[k - 1]!.settlesAt + BigInt(series.periodSecs)) return refuse("ComboBadLegs");
  }
  // 7. The price.
  let price: ComboPrice;
  try {
    price = comboPrice(seriesVariance(series), ladders.map((l, k) => ({
      liveWad: marginalPrice(l.curve, band(legs[k]!.lo, legs[k]!.hi)),
      varBandsE9: l.varBandsE9, p0: l.p0, stepBps: l.stepBps, opensAt: l.opensAt, settlesAt: l.settlesAt, lo: legs[k]!.lo, hi: legs[k]!.hi,
    })));
  } catch { return refuse("ComboBadLegs"); }
  // 8. The payout and the caps.
  const { multWad } = comboPayout(stake, price.pUp);
  const potCap = (value * COMBO_POT_BPS) / 10_000n, oneCap = (value * COMBO_ONE_BPS) / 10_000n;
  const usedPot = q.book?.locked ?? 0n;
  const room = max(0n, min(house.assets, potCap - usedPot));
  // The largest stake under every cap: X = L - S grows by (mult - 1) a unit of stake, L by mult.
  let maxStake = 0n;
  if (multWad > WAD) {
    let s = min((room * WAD) / (multWad - WAD), (oneCap * WAD) / multWad);
    const fits = (x: bigint) => { const L = (x * multWad) / WAD; return L - x <= room && L <= oneCap; };
    while (s > 0n && !fits(s)) s -= 1n;
    while (fits(s + 1n)) s += 1n;
    maxStake = s;
  }
  const payout = (stake * multWad) / WAD;
  const U64 = (1n << 64n) - 1n;
  const base = { pUp: price.pUp, multWad, mult: Number(multWad) / 1e18, payout, locked: payout - stake, legs: price.legs, room, maxStake };
  if (payout > U64) return { ...base, refusal: "MathOverflow" };
  if (payout * 10_000n < stake * COMBO_MIN_MULT_BPS) return { ...base, refusal: "ComboNotWorth", cappedBy: "worth" };
  const X = payout - stake;
  if (X > house.assets) return { ...base, refusal: "ComboTooBig", cappedBy: "assets" };
  if (usedPot + X > potCap) return { ...base, refusal: "ComboTooBig", cappedBy: "pot" };
  if (payout > oneCap) return { ...base, refusal: "ComboTooBig", cappedBy: "one" };
  return base;
}
