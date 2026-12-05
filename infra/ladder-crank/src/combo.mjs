// On-chain combos (a parlay against a pot): what the keeper needs to settle
// them, and the ComboBook it passes to every house_collect_round.
//
// The layouts, discriminators and account orders follow the combo spec
// (state/combo.rs, instructions/combo.rs). They are written out here so the
// keeper does not wait on the SDK; test/combo.test.mjs checks them against the
// SDK's own constants once the SDK exports them.

import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { createInitializeAccount3Instruction, getAccountLenForMint, unpackMint } from "@solana/spl-token";
import { utils as anchorUtils } from "@coral-xyz/anchor";

const bs58 = (b) => anchorUtils.bytes.bs58.encode(Buffer.from(b));

// sha256("account:Combo")[..8], sha256("account:ComboBook")[..8], sha256("global:combo_settle")[..8].
export const COMBO_DISC = Uint8Array.from([56, 70, 203, 192, 83, 186, 125, 24]);
export const COMBO_BOOK_DISC = Uint8Array.from([7, 149, 193, 60, 22, 127, 177, 9]);
export const COMBO_SETTLE_DISC = Uint8Array.from([116, 75, 158, 251, 57, 174, 13, 203]);
export const COMBO_SIZE = 389;
export const COMBO_BOOK_SIZE = 157;
const LEG_AT = 125, LEG_SIZE = 58;

// 6069 ComboOpen: house_collect_round refuses the drain while a combo is open.
export const COMBO_OPEN_ERR = 6069;
const COMBO_OPEN_RE = /ComboOpen\b|custom program error: 0x17b5\b|"Custom":\s*6069\b/i;
/** Is this send failure the drain guard (6069 ComboOpen)? */
export const isComboOpen = (e) => COMBO_OPEN_RE.test(`${e?.message ?? e} ${(e?.logs ?? []).join(" ")}`);

// Devnet's genesis hash. The combo crank runs only there (is_pot is devnet only).
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

export const deriveComboBook = (house, programId) =>
  PublicKey.findProgramAddressSync([Buffer.from("combo_book"), house.toBuffer()], programId)[0];

/** getProgramAccounts filters: every Combo of one pot (disc at 0, house at 40). */
export const comboFilters = (house) => [
  { memcmp: { offset: 0, bytes: bs58(COMBO_DISC) } },
  { memcmp: { offset: 40, bytes: house.toBase58() } },
];

const u64 = (d, o) => Buffer.from(d.buffer, d.byteOffset, d.byteLength).readBigUInt64LE(o);
const i64 = (d, o) => Buffer.from(d.buffer, d.byteOffset, d.byteLength).readBigInt64LE(o);
const u32 = (d, o) => Buffer.from(d.buffer, d.byteOffset, d.byteLength).readUInt32LE(o);
const key = (d, o) => new PublicKey(d.subarray(o, o + 32));
const sameBytes = (d, disc) => disc.every((b, i) => d[i] === b);

export function decodeCombo(data) {
  const d = Uint8Array.from(data);
  if (d.length < COMBO_SIZE || !sameBytes(d, COMBO_DISC)) throw new Error("not a Combo account");
  const n = d[120];
  if (n < 2 || n > 4) throw new Error(`Combo with ${n} legs`);
  const legs = [];
  for (let k = 0; k < n; k++) {
    const o = LEG_AT + k * LEG_SIZE;
    legs.push({ ladder: key(d, o), settlesAt: i64(d, o + 32), lo: d[o + 40], hi: d[o + 41], pWad: u64(d, o + 42), cWad: u64(d, o + 50) });
  }
  return {
    owner: key(d, 8), house: key(d, 40), nonce: u64(d, 72), stake: u64(d, 80), payout: u64(d, 88), locked: u64(d, 96),
    openedAt: i64(d, 104), pUpWad: u64(d, 112), n, status: d[121], bump: d[122], edgeBps: d[123] | (d[124] << 8), legs,
  };
}

export function decodeComboBook(data) {
  const d = Uint8Array.from(data);
  if (d.length < COMBO_BOOK_SIZE || !sameBytes(d, COMBO_BOOK_DISC)) throw new Error("not a ComboBook account");
  return { house: key(d, 8), bump: d[40], open: u32(d, 41), locked: u64(d, 45), stakes: u64(d, 53), payout: u64(d, 61) };
}

/**
 * What a combo is now, from its leg rounds (decoded ladders, in leg order):
 * "lost" as soon as a settled leg missed, even with later legs still open;
 * "wait" while any leg is open or seeding; "refund" if a leg voided;
 * otherwise "won". The program decides the same way.
 */
export function comboOutcome(combo, ladders) {
  let pending = false, voided = false;
  for (let k = 0; k < combo.legs.length; k++) {
    const l = ladders[k], leg = combo.legs[k];
    if (!l) { pending = true; continue; }
    if (l.status === "settled") {
      if (l.settledBin == null || l.settledBin < leg.lo || l.settledBin > leg.hi) return "lost";
    } else if (l.status === "void") voided = true;
    else pending = true;
  }
  if (pending) return "wait";
  return voided ? "refund" : "won";
}

/**
 * combo_settle. Anyone may send it. `ownerToken` is the owner's token account
 * for a win or a refund; null for a loss, which passes the program id
 * (Anchor's "none").
 */
export function comboSettleIx({ programId, cranker, combo, house, owner, vault, ownerToken, quoteMint, tokenProgram, ladders }) {
  const ro = (pubkey) => ({ pubkey, isSigner: false, isWritable: false });
  const rw = (pubkey) => ({ pubkey, isSigner: false, isWritable: true });
  return new TransactionInstruction({
    programId,
    data: Buffer.from(COMBO_SETTLE_DISC),
    keys: [
      { pubkey: cranker, isSigner: true, isWritable: false },
      rw(house), rw(deriveComboBook(house, programId)), rw(combo), rw(owner), rw(vault),
      ownerToken ? rw(ownerToken) : ro(programId),
      ro(quoteMint), ro(tokenProgram),
      ...ladders.map(rw),
    ],
  });
}

/**
 * house_collect_round with the pot's ComboBook as its first remaining account.
 * The program reads it only on the drain (the last live round), to refuse
 * while a combo is open; the program before combos ignores it. If the SDK's
 * builder already ends with the book, the instruction is left as it is.
 */
export function withComboBook(ix, house) {
  const book = deriveComboBook(house, ix.programId);
  const last = ix.keys[ix.keys.length - 1]?.pubkey;
  if (last?.equals(book)) return ix;
  // The struct ends with the system program; the book goes right after it.
  if (!last?.equals(SystemProgram.programId)) throw new Error("house_collect_round: unexpected account list");
  return new TransactionInstruction({ programId: ix.programId, data: ix.data, keys: [...ix.keys, { pubkey: book, isSigner: false, isWritable: false }] });
}

// A token account: 165 bytes, then (Token-2022) a type byte and the extensions.
const ACCOUNT_LEN = 165, ACCOUNT_TYPE_ACCOUNT = 2, EXT_MEMO_TRANSFER = 8;

/**
 * Why a token account cannot take a payment from the program, or null.
 * "frozen": only the coin's issuer can do that. "needs a memo": the owner
 * turned on Token-2022's MemoTransfer, so every incoming transfer without a
 * memo fails, and combo_settle sends none. The owner can do this to their own
 * account at any time. If the keeper kept paying that account, a win or a
 * refund would never settle, and the pot could never drain.
 */
export function refusesPayment(data) {
  if (!data || data.length < ACCOUNT_LEN) return null;
  if (data[108] === 2) return "frozen";
  if (data.length <= ACCOUNT_LEN || data[ACCOUNT_LEN] !== ACCOUNT_TYPE_ACCOUNT) return null;
  for (let o = ACCOUNT_LEN + 1; o + 4 <= data.length; ) {
    const type = data[o] | (data[o + 1] << 8), len = data[o + 2] | (data[o + 3] << 8);
    if (type === 0) break;
    if (type === EXT_MEMO_TRANSFER && len >= 1 && data[o + 4] !== 0) return "needs a memo";
    o += 4 + len;
  }
  return null;
}

/**
 * A new token account for the combo's owner, made in the same transaction as
 * the settle, so nobody can change it first. Its address comes from the
 * keeper's key and the combo (createAccountWithSeed), so no extra signer is
 * needed. The program checks only that the owner holds it and the coin is
 * right. The keeper pays its rent, about 0.002 SOL.
 */
export async function freshTokenAccount({ connection, payer, owner, mint, mintInfo, tokenProgram, combo }) {
  const seed = `combo${combo.toBase58()}`.slice(0, 32);
  const address = await PublicKey.createWithSeed(payer, seed, tokenProgram);
  if (await connection.getAccountInfo(address)) return { address, ixs: [] };
  const space = getAccountLenForMint(unpackMint(mint, mintInfo, tokenProgram));
  const lamports = await connection.getMinimumBalanceForRentExemption(space);
  return {
    address,
    ixs: [
      SystemProgram.createAccountWithSeed({ fromPubkey: payer, newAccountPubkey: address, basePubkey: payer, seed, lamports, space, programId: tokenProgram }),
      createInitializeAccount3Instruction(address, mint, owner, tokenProgram),
    ],
  };
}

/** Is this RPC devnet, by its genesis hash? Null when the read fails (ask again later). */
export async function isDevnet(connection) {
  if (typeof connection.getGenesisHash !== "function") return false;
  try { return (await connection.getGenesisHash()) === DEVNET_GENESIS; } catch { return null; }
}
