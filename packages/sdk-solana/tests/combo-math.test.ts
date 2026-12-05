// The combo SDK with no chain: the price math, the decoders, the builders and
// the outcome. The program's own vectors (written by the Rust test
// `export_vectors` with STOOK_COMBO_VECTORS=1) must match to the base unit;
// until that file exists, hand-checked cases built from the pricing spec stand in.
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY } from "@solana/web3.js";
import * as L from "../src/ladder/index";
import { WAD } from "../src/math/lmsr";
import { SOOTH_CORE_PROGRAM_ID } from "../src/program";

const disc = (ns: string, name: string) => [...createHash("sha256").update(`${ns}:${name}`).digest().subarray(0, 8)];
const key = () => Keypair.generate().publicKey;
const E9 = 1_000_000_000n;

describe("combo constants", () => {
  it("hard-codes the discriminators Anchor derives", () => {
    expect([...L.COMBO_DISC.combo_open]).toEqual(disc("global", "combo_open"));
    expect([...L.COMBO_DISC.combo_settle]).toEqual(disc("global", "combo_settle"));
    expect([...L.COMBO_ACCOUNT_DISC.Combo]).toEqual(disc("account", "Combo"));
    expect([...L.COMBO_ACCOUNT_DISC.ComboBook]).toEqual(disc("account", "ComboBook"));
    expect([...L.COMBO_EVENT_DISC.ComboOpened]).toEqual(disc("event", "ComboOpened"));
    expect([...L.COMBO_EVENT_DISC.ComboSettled]).toEqual(disc("event", "ComboSettled"));
  });
  it("numbers the errors after HouseInDrain (6060)", () => {
    expect(Object.values(L.COMBO_ERR)).toEqual([6061, 6062, 6063, 6064, 6065, 6066, 6067, 6068, 6069]);
  });
  it("caps the multiplier at 100x through P_FLOOR", () => {
    expect(L.P_FLOOR).toBe(8_500_000_000_000_000n);
    expect(L.comboPayout(WAD, L.P_FLOOR).multWad).toBe(100n * WAD);
    expect(L.PHI_E9.length).toBe(97);
  });
});

describe("combo math", () => {
  it("brackets the normal CDF on the table's points and keeps the bounds ordered", () => {
    for (let j = 0; j < 96; j++) {
      const z = (BigInt(j) * WAD) / 16n, v = BigInt(L.PHI_E9[j]!);
      expect(L.phiUp(z)).toBe(v + L.PHI_ERR_E9 > E9 ? E9 : v + L.PHI_ERR_E9);
      expect(L.phiDn(z)).toBe(v - L.PHI_ERR_E9);
      expect(L.phiUp(-z)).toBe(E9 - L.phiDn(z));
    }
    let lastUp = 0n, lastDn = 0n;
    for (let z = -7n * WAD; z <= 7n * WAD; z += WAD / 37n) {
      const up = L.phiUp(z), dn = L.phiDn(z);
      expect(dn <= up).toBe(true);
      expect(up >= lastUp && dn >= lastDn).toBe(true);
      lastUp = up; lastDn = dn;
      // Against erf: Phi(z) within the bracket.
      const t = Number(z) / 1e18, phi = 0.5 * (1 + erf(t / Math.SQRT2)) * 1e9;
      expect(Number(dn) <= phi + 1 && phi - 1 <= Number(up)).toBe(true);
    }
  });

  it("floors and rounds each leg's chance up", () => {
    expect(L.legChance(0n, 0n)).toBe(L.P_LEG_FLOOR + 1n);
    expect(L.legChance(3n * WAD / 10n, WAD / 5n)).toBe(3n * WAD / 10n + 1n);
    expect(L.legChance(WAD / 5n, 3n * WAD / 10n)).toBe(3n * WAD / 10n + 1n);
    expect(L.legChance(WAD, WAD)).toBe(WAD);
  });

  it("prices a band the earlier band does not touch with 0.242 W / d, rounded up", () => {
    const step = 100n * 100_000_000_000_000n; // 1% bins
    const prev: L.LogBand = { lo: -step, hi: step };
    const cur: L.LogBand = { lo: 5n * step, hi: 7n * step };
    // x* = clamp(mid = 6 step, prev) = step; d = 4 step; W = 2 step.
    const want = (L.OUTSIDE_K_E9 * E9 * 2n * step + 4n * step - 1n) / (4n * step);
    expect(L.condFactor(prev, cur, WAD / 100n)).toBe(want);
    expect(L.condFactor(prev, cur, 1n)).toBe(want); // any volatility
    // A tail band outside the earlier band: 1.
    expect(L.condFactor(prev, { lo: 5n * step, hi: null }, WAD / 100n)).toBe(WAD);
  });

  it("prices a band around the earlier band from the bracketed CDF", () => {
    const s = WAD / 100n;
    const prev: L.LogBand = { lo: -s, hi: s };
    const cur: L.LogBand = { lo: -s, hi: s };
    // x* = 0. The IN case uses 3/4 of s (fat tails), so z = ±4/3, rounded
    // outward: q = phiUp(4/3) - phiDn(-4/3).
    const z = 1_333_333_333_333_333_334n;
    const q = L.phiUp(z) - L.phiDn(-z);
    expect(L.condFactor(prev, cur, s)).toBe(q * E9);
    // Far edges clamp to ±6.
    expect(L.condFactor(prev, { lo: -100n * s, hi: 100n * s }, s)).toBe(E9 * E9);
    // A narrower volatility can only raise the mass at the centre.
    expect(L.condFactor(prev, cur, s / 2n) >= L.condFactor(prev, cur, s)).toBe(true);
  });

  it("puts the bound between the product of the chances and the smallest chance", () => {
    let seed = 0x2545f4914f6cdd1dn;
    const rnd = () => { seed ^= seed << 13n; seed &= (1n << 64n) - 1n; seed ^= seed >> 7n; seed ^= seed << 17n; seed &= (1n << 64n) - 1n; return seed; };
    for (let t = 0; t < 500; t++) {
      const n = 2 + Number(rnd() % 3n);
      const p = Array.from({ length: n }, () => WAD / 20n + (rnd() % (WAD * 9n / 10n)));
      const c = p.map((pk, k) => (k === 0 ? 0n : pk + (rnd() % (WAD - pk + 1n))));
      const raw = (() => { let best = WAD; for (let i = 0; i < n; i++) { let x = p[i]!; for (let k = i + 1; k < n; k++) x = L.wadMulUp(x, c[k]!); if (x < best) best = x; } return best; })();
      const prod = p.reduce((a, b) => (a * b) / WAD, WAD);
      const lo = p.reduce((a, b) => (a < b ? a : b));
      expect(raw >= prod && raw <= lo).toBe(true);
      expect(L.comboBound(p, c)).toBe(raw > L.P_FLOOR ? raw : L.P_FLOOR);
    }
  });

  it("rounds the payout down", () => {
    const pUp = WAD / 3n + 1n;
    const { multWad, payout } = L.comboPayout(1_000_000_007n, pUp);
    expect(multWad).toBe(((WAD - L.COMBO_EDGE_WAD) * WAD) / pUp);
    expect(payout).toBe((1_000_000_007n * multWad) / WAD);
  });

  it("prices a smooth 4-point line well under the simple product", () => {
    const legs = fourLegs();
    const r = L.comboPrice(SERIES.varWad, legs.map((l) => ({ ...l, liveWad: L.marginalPrice(l.curve, L.band(l.lo, l.hi)) })));
    const prod = r.legs.reduce((a, l) => (a * l.pWad) / WAD, WAD);
    const lo = r.legs.reduce((a, l) => (a < l.pWad ? a : l.pWad), WAD);
    expect(r.pUp >= prod && r.pUp <= lo).toBe(true);
    for (let k = 1; k < 4; k++) expect(r.legs[k]!.cWad >= r.legs[k]!.pWad).toBe(true);
    expect(r.legs[0]!.cWad).toBe(0n);
  });
});

describe("combo accounts", () => {
  it("decodes a ComboBook at the spec's offsets", () => {
    const house = key(), d = new Uint8Array(L.COMBO_BOOK_SIZE), v = new DataView(d.buffer);
    d.set(L.COMBO_ACCOUNT_DISC.ComboBook, 0); d.set(house.toBytes(), 8); d[40] = 254; v.setUint32(41, 3, true);
    [45, 53, 61, 69, 77, 85].forEach((o, i) => v.setBigUint64(o, BigInt(i + 1) * 1000n, true));
    const b = L.decodeComboBook(d);
    expect(b.house.equals(house)).toBe(true);
    expect([b.bump, b.open, b.locked, b.stakes, b.payout, b.openedTotal, b.wonTotal, b.lostTotal]).toEqual([254, 3, 1000n, 2000n, 3000n, 4000n, 5000n, 6000n]);
    expect(() => L.decodeComboBook(new Uint8Array(L.COMBO_BOOK_SIZE))).toThrow();
  });

  it("decodes a Combo at the spec's offsets", () => {
    const owner = key(), house = key(), lads = [key(), key(), key()];
    const d = new Uint8Array(L.COMBO_SIZE), v = new DataView(d.buffer);
    d.set(L.COMBO_ACCOUNT_DISC.Combo, 0); d.set(owner.toBytes(), 8); d.set(house.toBytes(), 40);
    v.setBigUint64(72, 77n, true); v.setBigUint64(80, 100n, true); v.setBigUint64(88, 260n, true); v.setBigUint64(96, 160n, true);
    v.setBigInt64(104, 1_700_000_000n, true); v.setBigUint64(112, 3n * WAD / 10n, true);
    d[120] = 3; d[121] = 1; d[122] = 250; v.setUint16(123, 1500, true);
    lads.forEach((k, i) => { const o = 125 + i * 58; d.set(k.toBytes(), o); v.setBigInt64(o + 32, 1_700_000_900n + BigInt(i) * 900n, true); d[o + 40] = 30 + i; d[o + 41] = 33 + i; v.setBigUint64(o + 42, 5n + BigInt(i), true); v.setBigUint64(o + 50, 9n + BigInt(i), true); });
    const c = L.decodeCombo(d);
    expect(c.owner.equals(owner) && c.house.equals(house)).toBe(true);
    expect([c.nonce, c.stake, c.payout, c.locked, c.openedAt, c.pUpWad, c.n, c.status, c.bump, c.edgeBps]).toEqual([77n, 100n, 260n, 160n, 1_700_000_000n, 3n * WAD / 10n, 3, 1, 250, 1500]);
    expect(c.legs.length).toBe(3);
    expect(c.legs[2]!.ladder.equals(lads[2]!)).toBe(true);
    expect([c.legs[2]!.settlesAt, c.legs[2]!.lo, c.legs[2]!.hi, c.legs[2]!.pWad, c.legs[2]!.cWad]).toEqual([1_700_002_700n, 32, 35, 7n, 11n]);
  });

  it("filters by the discriminator, the owner at 8 and the house at 40", () => {
    const owner = key(), house = key();
    const f = L.comboFilters({ owner, house });
    expect(f).toContainEqual({ dataSize: L.COMBO_SIZE });
    expect(f).toContainEqual({ memcmp: { offset: 8, bytes: owner.toBase58() } });
    expect(f).toContainEqual({ memcmp: { offset: 40, bytes: house.toBase58() } });
    expect(f.some((x) => "memcmp" in x && x.memcmp.offset === 0)).toBe(true);
  });

  it("derives the PDAs from their seeds", () => {
    const house = key(), owner = key(), pid = L.deriveComboBook(house);
    const nonce = 123_456_789n;
    const le = Buffer.alloc(8); le.writeBigUInt64LE(nonce);
    expect(pid.equals(PublicKey.findProgramAddressSync([Buffer.from("combo_book"), house.toBuffer()], SOOTH_CORE_PROGRAM_ID)[0])).toBe(true);
    expect(L.deriveCombo(house, owner, nonce).equals(PublicKey.findProgramAddressSync([Buffer.from("combo"), house.toBuffer(), owner.toBuffer(), le], SOOTH_CORE_PROGRAM_ID)[0])).toBe(true);
  });
});

describe("combo builders", () => {
  it("lays out combo_open's 41 argument bytes and 12 accounts, then the ladders", () => {
    const owner = key(), house = key(), series = key(), mint = key(), tp = key(), lads = [key(), key(), key(), key()];
    const ix = L.comboOpenIx({ owner, house, series, quoteMint: mint, tokenProgram: tp, nonce: 5n, stake: 10n, maxGross: 11n, minPayout: 20n, legs: lads.map((ladder, i) => ({ ladder, lo: 30 + i, hi: 34 + i })) });
    expect(ix.data.length).toBe(49);
    expect([...ix.data.subarray(0, 8)]).toEqual(disc("global", "combo_open"));
    expect([ix.data.readBigUInt64LE(8), ix.data.readBigUInt64LE(16), ix.data.readBigUInt64LE(24), ix.data.readBigUInt64LE(32)]).toEqual([5n, 10n, 11n, 20n]);
    expect([...ix.data.subarray(40)]).toEqual([4, 30, 31, 32, 33, 34, 35, 36, 37]);
    expect(ix.keys.length).toBe(16);
    expect(ix.keys[0]).toMatchObject({ pubkey: owner, isSigner: true, isWritable: true });
    expect(ix.keys[2]!.pubkey.equals(house) && ix.keys[2]!.isWritable).toBe(true);
    expect(ix.keys[3]!.pubkey.equals(series)).toBe(true);
    expect(ix.keys[4]!.pubkey.equals(L.deriveComboBook(house))).toBe(true);
    expect(ix.keys[5]!.pubkey.equals(L.deriveCombo(house, owner, 5n))).toBe(true);
    expect(ix.keys[6]!.pubkey.equals(L.deriveHouseVault(house))).toBe(true);
    expect(ix.keys[8]!.pubkey.equals(mint) && ix.keys[9]!.pubkey.equals(SYSVAR_INSTRUCTIONS_PUBKEY) && ix.keys[10]!.pubkey.equals(tp)).toBe(true);
    lads.forEach((k, i) => expect(ix.keys[12 + i]).toMatchObject({ pubkey: k, isWritable: true, isSigner: false }));
  });

  it("passes no owner token on a loss, and the ladders in leg order", () => {
    const owner = key(), house = key(), combo = key(), mint = key(), tp = key(), lads = [key(), key()];
    const account = { owner, house, legs: lads.map((ladder) => ({ ladder, settlesAt: 0n, lo: 1, hi: 2, pWad: 0n, cWad: 0n })) };
    const lost = L.comboSettleIx({ cranker: owner, combo, account, quoteMint: mint, tokenProgram: tp, pay: false });
    expect([...lost.data]).toEqual(disc("global", "combo_settle"));
    expect(lost.keys.length).toBe(11);
    expect(lost.keys[6]!.pubkey.equals(lost.programId) && !lost.keys[6]!.isWritable).toBe(true);
    expect(lost.keys[2]!.pubkey.equals(L.deriveComboBook(house)) && lost.keys[3]!.pubkey.equals(combo) && lost.keys[4]!.pubkey.equals(owner)).toBe(true);
    expect(lost.keys[9]!.pubkey.equals(lads[0]!) && lost.keys[10]!.pubkey.equals(lads[1]!)).toBe(true);
    const won = L.comboSettleIx({ cranker: owner, combo, account, quoteMint: mint, tokenProgram: tp, pay: true });
    expect(won.keys[6]!.isWritable && !won.keys[6]!.pubkey.equals(won.programId)).toBe(true);
  });

  it("adds the pot's ComboBook last to every collect_round", () => {
    const house = key();
    const ix = L.houseCollectRoundIx({ house, quoteMint: key(), tokenProgram: key() }, key(), key(), { creator: key() }, { liveRounds: 1, epoch: 0, pendingDeposits: 0n, pendingWithdrawShares: 0n });
    const last = ix.keys[ix.keys.length - 1]!;
    expect(last.pubkey.equals(L.deriveComboBook(house)) && !last.isWritable && !last.isSigner).toBe(true);
    expect(ix.keys.length).toBe(8);
  });
});

describe("combo outcome", () => {
  const c = { legs: [{ lo: 30, hi: 33 }, { lo: 31, hi: 34 }, { lo: 32, hi: 35 }].map((g) => ({ ...g, ladder: PublicKey.default, settlesAt: 0n, pWad: 0n, cWad: 0n })) };
  const S = (bin: number) => ({ status: "settled" as const, settledBin: bin });
  const O = { status: "open" as const, settledBin: null }, V = { status: "void" as const, settledBin: null };
  it("loses at the first miss, even with legs still open", () => expect(L.comboOutcome(c, [S(29), O, O])).toBe("lost"));
  it("waits while a leg is open and none missed", () => expect(L.comboOutcome(c, [S(31), O, V])).toBe("wait"));
  it("refunds a void with no miss once every leg is final", () => expect(L.comboOutcome(c, [S(31), V, S(33)])).toBe("refund"));
  it("wins when every leg hits", () => expect(L.comboOutcome(c, [S(30), S(34), S(35)])).toBe("won"));
  it("waits on a round it cannot read", () => expect(L.comboOutcome(c, [S(31), null, S(33)])).toBe("wait"));
});

describe("combo quote", () => {
  const vault = key(), seriesKey = key();
  const ladders = () => fourLegs().map((l) => ladderOf(l, vault, seriesKey));
  const legs = (ls: L.LadderAccount[]) => ls.map((l, k) => ({ ladder: key(), lo: [29, 30, 30, 31][k]!, hi: [34, 35, 35, 36][k]! })).slice(0, ls.length);
  const house = { series: seriesKey, vault, assets: 1_000_000n * 10n ** 9n, inRound: 40_000n * 10n ** 9n, totalShares: 1_000_000n * 10n ** 9n, peakPrice: 0n, liveRounds: 4 };
  const base = (o: Partial<L.ComboQuoteInput> = {}): L.ComboQuoteInput => { const ls = ladders(); return { ladders: ls, legs: legs(ls), series: SERIES, house, book: null, now: NOW, stake: 100n * 10n ** 9n, ...o }; };

  it("prices what the math prices, and fits the caps", () => {
    const q = base(), r = L.comboQuote(q);
    expect(r.refusal).toBeUndefined();
    const p = L.comboPrice(SERIES.varWad, q.ladders.map((l, k) => ({ liveWad: L.marginalPrice(l.curve, L.band(q.legs[k]!.lo, q.legs[k]!.hi)), varBandsE9: l.varBandsE9, p0: l.p0, stepBps: l.stepBps, opensAt: l.opensAt, settlesAt: l.settlesAt, lo: q.legs[k]!.lo, hi: q.legs[k]!.hi })));
    expect(r.pUp).toBe(p.pUp);
    expect(r.payout).toBe((q.stake * r.multWad) / WAD);
    expect(r.locked).toBe(r.payout - q.stake);
    expect(r.maxStake > 0n).toBe(true);
    // The largest stake passes, one more unit does not.
    expect(L.comboQuote({ ...q, stake: r.maxStake }).refusal).toBeUndefined();
    expect(L.comboQuote({ ...q, stake: r.maxStake + 1n }).refusal).toBe("ComboTooBig");
  });

  it("refuses in the program's order", () => {
    expect(L.comboQuote(base({ series: { ...SERIES, periodSecs: 86_400 } })).refusal).toBe("ComboNotPot");
    expect(L.comboQuote(base({ house: { ...house, liveRounds: 0 } })).refusal).toBe("ComboNotPot");
    expect(L.comboQuote(base({ house: { ...house, peakPrice: L.sharePrice(house.assets + house.inRound, house.totalShares) * 2n } })).refusal).toBe("HousePaused");
    const one = base(); expect(L.comboQuote({ ...one, ladders: one.ladders.slice(0, 1), legs: one.legs.slice(0, 1) }).refusal).toBe("ComboBadLegs");
    expect(L.comboQuote(base({ stake: 10n ** 7n - 1n })).refusal).toBe("ComboBadLegs");
    const wrong = base(); wrong.ladders[1] = { ...wrong.ladders[1]!, vault: key() }; expect(L.comboQuote(wrong).refusal).toBe("ComboWrongAccount");
    expect(L.comboQuote(base({ now: fourLegs()[0]!.locksAt - 179n })).refusal).toBe("ComboLegLate");
    const order = base(); [order.ladders[0], order.ladders[1]] = [order.ladders[1]!, order.ladders[0]!]; expect(L.comboQuote(order).refusal).toBe("ComboBadLegs");
    const whole = base(); whole.legs[0] = { ...whole.legs[0]!, lo: 0, hi: 63 }; expect(L.comboQuote(whole).refusal).toBe("ComboBadLegs");
    expect(L.comboQuote(base({ book: { locked: (house.assets + house.inRound) / 20n } })).refusal).toBe("ComboTooBig");
    expect(L.comboQuote(base({ book: { locked: (house.assets + house.inRound) / 20n } })).cappedBy).toBe("pot");
  });

  it("refuses a combo that pays under 1.1x", () => {
    const q = base(); q.legs = q.legs.map(() => ({ ladder: key(), lo: 1, hi: 62 }));
    const r = L.comboQuote(q);
    expect(r.refusal).toBe("ComboNotWorth");
  });
});

// ── the program's vectors ────────────────────────────────────────────────────
// Written by math/combo.rs (`STOOK_COMBO_VECTORS=1 cargo test --lib export_vectors`).

interface VecLeg { p0: string; step_bps: number; var_bands_e9: string; opens_at: string; settles_at: string; lo: number; hi: number; live_wad: string; open_wad: string; p_wad: string; c_wad: string }
interface VecCase { n: number; series_var_wad: string; stake: string; legs: VecLeg[]; raw_wad: string; p_up_wad: string; mult_wad: string; payout: string }
interface Vectors { phi: { z: string; up: string; dn: string }[]; cases: VecCase[] }
const VECTORS = fileURLToPath(new URL("./fixtures/combo-vectors.json", import.meta.url));
const vectors: Vectors | null = existsSync(VECTORS) ? (JSON.parse(readFileSync(VECTORS, "utf8")) as Vectors) : null;

describe.skipIf(!vectors)("combo vectors from the program", () => {
  const v = vectors ?? { phi: [], cases: [] };
  it("has vectors", () => { expect(v.cases.length).toBeGreaterThan(0); expect(v.phi.length).toBeGreaterThan(0); });
  it("brackets Phi as the program does", () => {
    for (const p of v.phi) { expect(L.phiUp(BigInt(p.z))).toBe(BigInt(p.up)); expect(L.phiDn(BigInt(p.z))).toBe(BigInt(p.dn)); }
  });
  v.cases.forEach((c, i) => {
    it(`case ${i} (${c.n} legs) matches to the base unit`, () => {
      const legs = c.legs.map((g) => ({
        liveWad: BigInt(g.live_wad), openWad: BigInt(g.open_wad), varBandsE9: BigInt(g.var_bands_e9), p0: BigInt(g.p0), stepBps: g.step_bps,
        opensAt: BigInt(g.opens_at), settlesAt: BigInt(g.settles_at), lo: g.lo, hi: g.hi,
      }));
      const r = L.comboPrice(BigInt(c.series_var_wad), legs);
      expect(r.legs.map((l) => l.pWad)).toEqual(c.legs.map((g) => BigInt(g.p_wad)));
      expect(r.legs.map((l) => l.cWad)).toEqual(c.legs.map((g) => BigInt(g.c_wad)));
      expect(r.raw).toBe(BigInt(c.raw_wad));
      expect(r.pUp).toBe(BigInt(c.p_up_wad));
      const pay = L.comboPayout(BigInt(c.stake), r.pUp);
      expect(pay.multWad).toBe(BigInt(c.mult_wad));
      expect(pay.payout).toBe(BigInt(c.payout));
    });
  });
});

// ── fixtures ─────────────────────────────────────────────────────────────────

const NOW = 1_765_000_000n - (1_765_000_000n % 900n);
/** A 15-minute pot: about 3% a day. */
const SERIES = { periodSecs: 900, varWad: 9n * 10n ** 14n, observations: 40 };
type Leg = { varBandsE9: bigint; p0: bigint; stepBps: number; opensAt: bigint; locksAt: bigint; settlesAt: bigint; lo: number; hi: number; curve: L.Curve };

/** Four live rounds closing 15 minutes apart, their bells from the series' variance, prices drifting up a little. */
function fourLegs(): Leg[] {
  return [1, 2, 3, 4].map((k, i) => {
    const settlesAt = NOW + BigInt(k) * 900n, opensAt = settlesAt - 3600n;
    const o = L.openingTerms(SERIES.varWad, settlesAt, opensAt);
    const lo = [29, 30, 30, 31][i]!, hi = [34, 35, 35, 36][i]!;
    return { varBandsE9: o.varBandsE9, p0: 42_000_000_000n + BigInt(i) * 20_000_000n, stepBps: o.stepBps, opensAt, locksAt: settlesAt - 150n, settlesAt, lo, hi, curve: o.curve };
  });
}

function ladderOf(l: Leg, vault: PublicKey, series: PublicKey): L.LadderAccount {
  return {
    opensAt: l.opensAt, locksAt: l.locksAt, settlesAt: l.settlesAt, p0: l.p0, p0Expo: -8, cash: 0n, depositTotal: 0n, curveSeq: 0n,
    feesLp: 0n, feesCreator: 0n, feesProtocol: 0n, basisTotal: 0n, lpPool: 0n, voidLpPot: 0n, voidTraderPot: 0n,
    payout: Array(64).fill(0n), stepBps: l.stepBps, feeBps: 200, index: 0, openPositions: 0, openTranches: 1, feedId: new Uint8Array(32),
    quoteMint: PublicKey.default, vault, creator: PublicKey.default, sponsor: PublicKey.default, series,
    b: 1000n * WAD, accFee: 0n, curve: l.curve, status: "open", settledBin: null, decimals: 9, varBandsE9: l.varBandsE9, sharedVault: true, authorityBump: 255, thins: false,
  };
}

/** erf, Abramowitz-Stegun 7.1.26 is too loose; this series is good to 1e-12 for |x| < 6. */
function erf(x: number): number {
  const s = Math.sign(x), a = Math.abs(x);
  if (a > 5.9) return s;
  let sum = a, term = a;
  for (let n = 1; n < 200; n++) { term *= (2 * a * a) / (2 * n + 1); sum += term; if (term < 1e-17 * sum) break; }
  return s * (2 / Math.sqrt(Math.PI)) * Math.exp(-a * a) * sum;
}
