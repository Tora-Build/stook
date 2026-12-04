// The best lines of the past hour, from the ledger's /lines route (or made up
// in practice mode). It loads after the game, and a missing route reads as
// "no lines yet".
import { useMemo } from "react";
import type { PublicKey } from "@solana/web3.js";
import { useQuery } from "@tanstack/react-query";
import { mockGhosts } from "./mock";
import type { GhostLine } from "./model";

/** The best lines of one table's series (`seriesKey`). */
export function useGhosts(seriesKey: PublicKey | null, now: number, practice: boolean, enabled: boolean): GhostLine[] | null {
  // The window ends on the last quarter-hour close, so every fetch in a quarter asks the same URL and the caches hit.
  const hour = Math.floor(now / 900);
  const series = useMemo(() => (practice ? null : seriesKey?.toBase58() ?? null), [practice, seriesKey]);
  const q = useQuery({
    queryKey: ["cone-lines", series, hour],
    enabled: enabled && !practice && !!series,
    staleTime: 30_000,
    // The last close settles a little after the quarter turns: read again once a minute (the same URL, so the edge cache serves it).
    refetchInterval: 60_000,
    queryFn: async (): Promise<GhostLine[]> => {
      try {
        const to = hour * 900, r = await fetch(`/lines?series=${series}&from=${to - 3600}&to=${to}&limit=5`);
        if (!r.ok) return [];
        const j = (await r.json()) as { lines?: GhostLine[] };
        return Array.isArray(j.lines) ? j.lines : [];
      } catch { return []; }
    },
  });
  const fake = useMemo(() => (practice ? mockGhosts(hour * 900) : null), [practice, hour]);
  if (practice) return enabled ? fake : null;
  return enabled ? q.data ?? null : null;
}
