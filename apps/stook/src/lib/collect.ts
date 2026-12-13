// Collecting finished rounds: every line redeemed and every house deposit
// claimed, all rounds packed together into as few transactions as compute
// and the packet size allow (lib/collectPack.ts). Every Collect button (one
// round, one line, "Collect all") builds from here, so all send the same claims.
import type { PublicKey } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import { ataOf, type Holding } from "./chain";
import { pack, type PackItem, type PackedTx } from "./collectPack";

/** A round is finished, and pays or refunds, once settled or void. */
export const isFinished = (l: stook.LadderAccount) => l.status === "settled" || l.status === "void";

/** The rounds one "Collect all" collects: every finished round the wallet
 *  holds anything in, taken from the holdings themselves (never from what the
 *  page happens to show), in the order given. */
export const collectPlan = (holdings: Holding[]): Holding[] =>
  holdings.filter((h) => isFinished(h.ladder) && h.positions.length + h.tranches.length > 0);

export type CollectTx = PackedTx;

/** One round's instructions: its lines redeemed first, then its deposits
 *  claimed, the order a round's collect has always used. Packing keeps it. */
export function collectItems(h: Holding, owner: PublicKey, tokenProgram: PublicKey): PackItem[] {
  const l = h.ladder, mint = l.quoteMint;
  const refs = stook.ladderRefs(h.pubkey, l, tokenProgram);
  const ata = ataOf(mint, owner, tokenProgram);
  return [
    ...h.positions.map((r) => ({ ix: stook.redeemLadderIx(refs, owner, ata, r.position.shape), units: stook.REDEEM_COMPUTE_UNITS, mint, tokenProgram })),
    ...h.tranches.map((t) => ({ ix: stook.claimLpIx(refs, owner, ata, t.tranche.index), units: stook.claimComputeUnits(l, t.tranche), mint, tokenProgram })),
  ];
}

/** The transactions that collect every round in `plan` for `owner`. Rounds
 *  of one coin sit side by side, so they share that coin's accounts.
 *  `tokenProgramOf` gives each coin's token program; a round whose coin has
 *  none known is left out. */
export function collectTxs(plan: Holding[], owner: PublicKey, tokenProgramOf: (mint: PublicKey) => PublicKey | null | undefined): CollectTx[] {
  const byMint = new Map<string, Holding[]>();
  for (const h of plan) { const k = h.ladder.quoteMint.toBase58(); byMint.set(k, [...(byMint.get(k) ?? []), h]); }
  const items = [...byMint.values()].flat().flatMap((h) => { const tp = tokenProgramOf(h.ladder.quoteMint); return tp ? collectItems(h, owner, tp) : []; });
  return pack(items, owner);
}
