// Packing collect instructions into as few transactions as Solana allows.
// Pure (web3.js, spl-token and the SDK only), so `node src/lib/collectPack.check.ts`
// can run it. Two limits apply to each transaction: compute, and the 1232
// byte packet. Size is measured on the real compiled message, so account
// keys that repeat (owner, mint, the token program, one round's vault) count once.
import { PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { stook } from "@sooth/sdk-solana";

/** The largest transaction the network takes, in bytes. */
export const PACKET = 1232;
/** The priority fee every send adds (chain.send), so its instruction is in the measure. */
export const PRIORITY_MICRO_LAMPORTS = 50_000;
/** Compute for the heap request, one token account create and the transfers' overhead. */
const BASE_UNITS = 60_000;
/** Compute for each further coin's token account create in the same transaction. */
const PER_MINT_UNITS = 30_000;
/** The most compute one transaction asks for (the network allows 1.4M). */
const MAX_UNITS = 1_300_000;

/** One instruction to pack: what it costs, and the coin it pays out in. */
export interface PackItem { ix: TransactionInstruction; units: number; mint: PublicKey; tokenProgram: PublicKey }
export interface PackedTx { ixs: TransactionInstruction[]; computeUnits: number }

const ataCreate = (owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey) =>
  createAssociatedTokenAccountIdempotentInstruction(owner, getAssociatedTokenAddressSync(mint, owner, false, tokenProgram), owner, mint, tokenProgram);

/** The transaction for `items`, in order: each coin's token account made
 *  (idempotent) just before its first instruction, in every transaction that
 *  pays in that coin, so each one stands alone if another fails. */
export function build(items: PackItem[], owner: PublicKey): PackedTx {
  const ixs: TransactionInstruction[] = [], seen = new Set<string>();
  let units = BASE_UNITS - PER_MINT_UNITS;
  for (const it of items) {
    const k = it.mint.toBase58();
    if (!seen.has(k)) { seen.add(k); units += PER_MINT_UNITS; ixs.push(ataCreate(owner, it.mint, it.tokenProgram)); }
    ixs.push(it.ix); units += it.units;
  }
  return { ixs, computeUnits: units };
}

/** Bytes on the wire for `tx` signed by `owner` alone, with the compute budget instructions send() adds. */
export function txBytes(tx: PackedTx, owner: PublicKey): number {
  const t = new Transaction().add(...stook.withHeap(tx.ixs, tx.computeUnits, PRIORITY_MICRO_LAMPORTS));
  t.feePayer = owner;
  t.recentBlockhash = PublicKey.default.toBase58();
  const msg = t.serializeMessage();
  const sigs = msg[0]!; // the header's first byte: how many signatures
  return 1 + sigs * 64 + msg.length; // compact length (one byte under 128), signatures, message
}

const fits = (tx: PackedTx, owner: PublicKey) => {
  if (tx.computeUnits > MAX_UNITS) return false;
  try { return txBytes(tx, owner) <= PACKET; } catch { return false; }
};

/**
 * `items` in as few transactions as fit, keeping their order: each takes as
 * many of the next items as stay under both limits. With the order fixed this
 * is the fewest possible, since adding an item never makes a transaction
 * smaller. An item too big alone still gets its own transaction.
 */
export function pack(items: PackItem[], owner: PublicKey): PackedTx[] {
  const out: PackedTx[] = [];
  let cur: PackItem[] = [];
  for (const it of items) {
    if (cur.length && !fits(build([...cur, it], owner), owner)) { out.push(build(cur, owner)); cur = []; }
    cur.push(it);
  }
  if (cur.length) out.push(build(cur, owner));
  return out;
}
