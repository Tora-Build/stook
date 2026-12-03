// The free call's rules with no page in them: when it is offered, and what a
// wallet may be asked to sign for it.
import { ComputeBudgetProgram, SystemProgram, type PublicKey, type Transaction, type TransactionInstruction } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID } from "@solana/spl-token";

/** What the server said about this wallet. `faucet`: the coins it can mint for one that lacks them. */
export interface Offer { eligible: boolean; pending: boolean; used: boolean; maxUsd: number; coins: string[]; faucet: string[] }
const NONE: Offer = { eligible: false, pending: false, used: false, maxUsd: 0, coins: [], faucet: [] };
const names = (x: unknown): string[] => (Array.isArray(x) ? x.filter((c) => typeof c === "string") : []);

/** GET's answer. `before` stays while the server holds this wallet's place for a tx we can still offer (`held`). */
export function readOffer(j: any, before: Offer | undefined, held: boolean): Offer {
  if (j?.pending === true && held && before?.eligible) return { ...before, pending: true };
  return { ...NONE, eligible: j?.eligible === true && j.maxUsd > 0, pending: j?.pending === true, used: j?.why === "used" || j?.on === false, maxUsd: Number(j?.maxUsd) || 0, coins: names(j?.coins), faucet: names(j?.faucet) };
}

/** Is this call free? Only a coin the server takes, and one it can mint when the wallet lacks it. */
export const covers = (o: Offer, coin: string, usd: number, holds: boolean): boolean => o.eligible && usd <= o.maxUsd && o.coins.includes(coin) && (holds || o.faucet.includes(coin));

/** When to ask the server again; false: never. `heldMs`: how long a built tx is still worth offering. */
export const askAgain = (o: Offer | undefined, heldMs: number): number | false => (!o || o.used ? false : o.pending ? (heldMs > 0 ? Math.min(heldMs + 100, 15_000) : 15_000) : 60_000);

/** How long a refusal hides the offer on its round: a moment for what passes, else for good. Pending has its own clock. */
export const hideMs = (why: string | undefined): number => (why === "pending" ? 0 : why === "price" || why === "size" || why === "chain" ? 60_000 : Infinity);

/** One order's name: the same spend on the same call in the same round. */
export const markOf = (ladder: string, s: { lo: number; hi: number; h: number }, spend: string): string => `${ladder}|${s.lo}-${s.hi}-${s.h}|${spend}`;

/** The wallet closed its own prompt: nothing was sent, and nothing else may be asked for. */
export const declined = (e: unknown): boolean => /reject|declin|denied|cancel|closed/i.test(e instanceof Error ? e.message : String(e)) || (e as { code?: number })?.code === 4001;

/** May this be signed? The wallet's own trade, to the byte, and nothing else that could touch what it owns. */
export function isOrder(tx: Transaction, owner: PublicKey, trade: TransactionInstruction, tokenProgram: PublicKey): boolean {
  if (!tx.feePayer || tx.feePayer.equals(owner)) return false;
  let trades = 0;
  // A decoded instruction marks the wallet a signer wherever it appears, so
  // each one is judged by what it does: nobody but the trade spends for it.
  for (const i of tx.instructions) {
    const key = (n: number) => i.keys[n]?.pubkey, other = (n: number) => !!key(n) && !key(n)!.equals(owner);
    if (i.programId.equals(trade.programId)) {
      trades++;
      if (!i.data.equals(trade.data) || i.keys.length !== trade.keys.length || !i.keys.every((k, n) => k.pubkey.equals(trade.keys[n]!.pubkey))) return false;
    } else if (i.programId.equals(ComputeBudgetProgram.programId)) continue;
    else if (i.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) { if (!other(0)) return false; }                                                  // create, someone else paying
    else if (i.programId.equals(SystemProgram.programId)) { if (!(i.data.length === 12 && i.data.readUInt32LE(0) === 2 && other(0))) return false; } // a transfer from someone else
    else if (i.programId.equals(tokenProgram)) { if (!(i.data[0] === 7 && i.keys.length === 3 && other(2))) return false; }                        // a mint by someone else
    else return false;
  }
  return trades === 1;
}
