// A finished round's price line when the day chart no longer covers it. The
// chart route (/chart) keeps only the last day, so a round settled days ago
// had nothing to draw. CoinGecko-priced rounds read the hourly points the
// round page's risk panel already uses (/gecko/history, kept at the edge for
// ten minutes), else CoinGecko itself. Display only.
import { useQuery } from "@tanstack/react-query";
import { stook } from "@sooth/sdk-solana";
import { directHistory, routeOr } from "../lib/direct";
import { feedHex } from "../lib/feeds";

/** How far back the hourly points reach (the route keeps 46 days; a margin). */
export const PAST_DAYS = 44;

type Pt = [number, number];

/** True when `pts` has two or more points inside [from, to]. */
export const covers = (pts: Pt[] | undefined, from: number, to: number): boolean => {
  let n = 0;
  for (const q of pts ?? []) if (q[1] > 0 && q[0] >= from && q[0] <= to && ++n >= 2) return true;
  return false;
};

export interface PastPrices {
  /** Hourly [unix s, usd] points, or null when none were asked for or they have not come. */
  pts: Pt[] | null;
  loading: boolean;
  /** A CoinGecko round older than the hourly points reach. */
  tooOld: boolean;
}

/** The hourly points for a finished round the day chart misses. Asked only when `want`. */
export function usePastPrices(feedId: Uint8Array | undefined, want: boolean, settlesAt: number, now: number): PastPrices {
  const coin = feedId ? stook.postedCoinId(feedId) : null;
  const tooOld = settlesAt <= now - PAST_DAYS * 86_400;
  const on = want && !!coin && !tooOld;
  const q = useQuery({
    queryKey: ["gecko-points", coin],
    enabled: on,
    staleTime: 600_000,
    retry: 1,
    queryFn: () => routeOr<{ points?: Pt[] }>(`/gecko/history?id=${feedHex(feedId!)}`, () => directHistory(coin!)).then((j) => j.points ?? []),
  });
  return { pts: on ? (q.data ?? null) : null, loading: on && q.isPending, tooOld: want && !!coin && tooOld };
}
