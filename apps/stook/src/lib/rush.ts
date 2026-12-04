// Box Rush: ZCAT's 15-minute series. It settles on ZEC's CoinGecko price,
// posted on chain (`coingecko:zcash`). A round trades for about an hour, and
// a new one opens every 15 minutes, so four rounds take calls at once. The
// daily tables (lib/coins) are not touched: this is a second series on the
// same feed and coin, period 900 s, found by its own address.
import type { PublicKey } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import { COINS, mintOf, type Coin } from "./coins";

export const RUSH = {
  /** The coin calls are paid in. */
  coin: "ZCAT",
  /** The CoinGecko coin the rounds settle on. */
  coinId: "zcash",
  /** What the price is called on the page. */
  anchor: "ZEC",
  dp: 2,
  periodSecs: 900,
  /** Closes shown at once. */
  columns: 4,
  /** How long a settled column stays to show its result. */
  resultSecs: 8,
  /** Spends offered in the sheet, in dollars. */
  spends: [1, 5, 20] as const,
} as const;

export const rushCoin: Coin = COINS.find((c) => c.symbol === RUSH.coin)!;
export const rushFeedId: Uint8Array = stook.postedFeedId(RUSH.coinId);

/** The series' address on this cluster, or null when the coin has no mint here. */
export function rushSeries(): PublicKey | null {
  const m = mintOf(rushCoin);
  return m ? stook.deriveSeries(rushFeedId, m, RUSH.periodSecs) : null;
}

/** The indices to read at `now`: the last close (for its result) and the next four. */
export function rushIndices(s: Pick<stook.SeriesAccount, "periodSecs" | "closeSecs" | "clock">, now: number): { past: number; next: number[] } {
  const past = stook.indexAtOrBefore(s, BigInt(now));
  return { past, next: Array.from({ length: RUSH.columns }, (_, k) => past + 1 + k) };
}

/** `?mock=1` (or 2, which also keeps the last result on screen). Dev builds only. */
export function rushMock(search: string): 0 | 1 | 2 {
  if (!import.meta.env.DEV) return 0;
  const v = new URLSearchParams(search).get("mock");
  return v === "2" ? 2 : v ? 1 : 0;
}
