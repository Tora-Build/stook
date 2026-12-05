// One coin's house in a few numbers, read only: its size, what it earns per
// round, and the connected wallet's money in it. It shares the house read
// with the coin page (useHouseRead), so the numbers agree everywhere.
import { stook } from "@sooth/sdk-solana";
import { mintOf, seriesOf, type Coin } from "../../lib/coins";
import { fmtCompact } from "../../lib/format";
import { useMint } from "../../hooks/useChain";
import { useHouseRead } from "../../hooks/useHouse";
import { toUsd, useUsdRates } from "../../lib/usd";
import { tinyUsd } from "../ui/money";

/** "$18.4K"-style dollars: whole thousands from $10,000. */
export function bigUsd(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e6) return `$${(v / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })}M`;
  if (a >= 1e4) return `$${(v / 1e3).toLocaleString("en-US", { maximumFractionDigits: 1 })}K`;
  return tinyUsd(v);
}

export interface HouseSummary {
  ready: boolean;
  error: boolean;
  /** No house on chain for this coin. */
  none: boolean;
  size: string;
  perRound: string | null;
  rounds: number;
  mine: string | null;
  refetch: () => void;
}

export function useHouseSummary(coin: Coin): HouseSummary {
  const series = seriesOf(coin);
  const read = useHouseRead(series);
  const info = useMint(mintOf(coin)).data;
  const rate = useUsdRates().data?.[coin.symbol] ?? null;
  const h = read.data?.h, s = read.data?.s ?? null;
  const refetch = () => { void read.refetch(); };
  const blank = { size: "", perRound: null, rounds: 0, mine: null, refetch };
  if (!series || (read.data && !h)) return { ready: true, error: false, none: true, ...blank };
  if (!h || !info) return { ready: false, error: read.isError, none: false, ...blank };
  const dec = info.decimals;
  const money = (v: bigint) => (rate !== null ? bigUsd(toUsd(v, dec, rate)) : `${fmtCompact(v, dec)} ${coin.symbol}`);
  // A deposit waiting for the bell is the wallet's money too: count it, so a
  // fresh deposit does not read "None".
  const stake = s ? stook.stakeValue(h, s) : null;
  const worth = stake ? stake.value + stake.queuedDeposit + stake.claimable : 0n;
  return {
    ready: true, error: false, none: false,
    size: money(stook.houseCapital(h)),
    perRound: h.feeEma > 0n ? `+${money(h.feeEma)}` : null,
    rounds: h.epoch,
    mine: s && worth > 0n ? money(worth) : null,
    refetch,
  };
}
