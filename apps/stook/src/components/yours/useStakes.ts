// Every coin's house and this address's stake in it, in one chain read: the
// Floors house of each coin and each Cone pot (a house too, one per table).
// Any address can be read (the page's ?account= view); only the owner acts.
import { useConnection } from "@solana/wallet-adapter-react";
import { useQuery } from "@tanstack/react-query";
import type { PublicKey } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import { EVERY_COIN, coinByMint, seriesOf, type Coin } from "../../lib/coins";
import { coneSeries } from "../../lib/coneSeries";
import { tableOfSeries } from "../../lib/rush";

export interface Stake {
  coin: Coin;
  /** The coin's Floors house, or one of its Cone pots. */
  kind: "floors" | "cone";
  house: PublicKey;
  h: stook.HouseAccount;
  s: stook.HouseStakeAccount;
  /** What the stake is worth now, its queued moves and what waits to claim. */
  mine: ReturnType<typeof stook.stakeValue>;
}

export function useStakes(owner: PublicKey | null) {
  const { connection } = useConnection();
  return useQuery({
    queryKey: ["house-stakes", owner?.toBase58()],
    enabled: !!owner,
    refetchInterval: 30_000,
    queryFn: async (): Promise<Stake[]> => {
      const floors = EVERY_COIN.map((c) => ({ c: c as Coin | undefined, series: seriesOf(c), kind: "floors" as const })).filter((x) => x.series) as { c: Coin | undefined; series: PublicKey; kind: "floors" | "cone" }[];
      // A Cone table may not name its coin; the pot's mint does then.
      const cones = coneSeries().map((series) => ({ c: tableOfSeries(series)?.coin, series, kind: "cone" as const }));
      const coins = [...floors, ...cones];
      const houses = coins.map((x) => stook.deriveHouse(x.series));
      const keys = houses.flatMap((h) => [h, stook.deriveHouseStake(h, owner!)]);
      const infos = await connection.getMultipleAccountsInfo(keys);
      const out: Stake[] = [];
      coins.forEach((x, n) => {
        const hi = infos[n * 2], si = infos[n * 2 + 1];
        if (!hi || !si) return;
        try {
          const h = stook.decodeHouse(hi.data), s = stook.decodeHouseStake(si.data), mine = stook.stakeValue(h, s);
          const coin = x.c ?? coinByMint(h.quoteMint);
          if (!coin) return;
          if (mine.shares > 0n || mine.queuedDeposit > 0n || mine.claimable > 0n || mine.queuedShares > 0n) out.push({ coin, kind: x.kind, house: houses[n]!, h, s, mine });
        } catch { /* not a house account */ }
      });
      return out;
    },
  });
}
