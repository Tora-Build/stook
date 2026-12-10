// What a house round would hand back to its house for each band that could
// win, from the round's own books. Pure: no React, no fetches, no relative
// imports, so `node src/lib/houseRisk.check.ts` can run it.
//
// The program (instructions/ladder.rs): when band k settles, the winners'
// money `payout[k]` stays in the round and the rest of its cash is the LP
// pool, `lp_pool = cash - payout[k]`. A house round has one tranche, the
// house's, and it takes that whole pool (`take_tranche_owed`). Every trade
// must leave `cash >= max(payout)` (LadderInsolvent), so the pool is never
// below zero and the house can lose at most what it put in. Its LP fees come
// on top and are not counted here.

/** The parts of a round this reads. */
export interface RoundBooks {
  /** Base units the round holds for its pool: the deposit plus net trading. */
  cash: bigint;
  /** What the round owes winners if each band settles, base units. */
  payout: readonly bigint[];
  /** What the house put in. */
  depositTotal: bigint;
}

export interface BandResult {
  /** The band. */
  bin: number;
  /** What the house gets back if it wins, before fees. */
  back: bigint;
  /** `back - deposit`: negative is a loss. */
  result: bigint;
}

export interface RoundRisk {
  deposit: bigint;
  /** The band that costs the house most, the first of any tie. */
  worst: BandResult;
  /** How many bands share the worst result. */
  worstTies: number;
  /** The band that leaves the house best off, the first of any tie. */
  best: BandResult;
  /** How many bands share the best result. */
  bestTies: number;
  /** Do all bands give the same result (no calls yet, or calls that cancel)? */
  flat: boolean;
  /** The worst loss as a share of `fund` (0..1), when a fund is given. */
  worstShareOfFund: number | null;
}

/** What the house gets back if band `k` wins: the pool the winners leave. Never below zero. */
export function backIf(r: RoundBooks, k: number): bigint {
  const owed = r.payout[k] ?? 0n;
  return r.cash > owed ? r.cash - owed : 0n;
}

/**
 * The house's result in this round for each band, its worst and best band,
 * and the worst loss as a share of `fund` (the house's money in rounds and
 * held back). Null for a round with no bands or no deposit.
 */
export function roundRisk(r: RoundBooks, fund?: bigint): RoundRisk | null {
  if (r.payout.length === 0 || r.depositTotal <= 0n) return null;
  const at = (k: number): BandResult => { const back = backIf(r, k); return { bin: k, back, result: back - r.depositTotal }; };
  let worst = at(0), best = worst, worstTies = 1, bestTies = 1;
  for (let k = 1; k < r.payout.length; k++) {
    const b = at(k);
    if (b.result < worst.result) { worst = b; worstTies = 1; }
    else if (b.result === worst.result) worstTies++;
    if (b.result > best.result) { best = b; bestTies = 1; }
    else if (b.result === best.result) bestTies++;
  }
  const loss = worst.result < 0n ? -worst.result : 0n;
  const worstShareOfFund = fund && fund > 0n ? Number((loss * 1_000_000n) / fund) / 1_000_000 : null;
  return { deposit: r.depositTotal, worst, worstTies, best, bestTies, flat: worst.result === best.result, worstShareOfFund };
}
