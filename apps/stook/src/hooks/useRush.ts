// The 15-minute rounds' data for one Cone table: the series, its last close and
// next four rounds, the live price of its anchor and your calls in those rounds. Or, with ?mock=1 in a dev build,
// made-up rounds that move with the clock.
import { useMemo } from "react";
import { useLocation } from "react-router-dom";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useQuery } from "@tanstack/react-query";
import { PublicKey } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import * as chain from "../lib/chain";
import { mintOf } from "../lib/coins";
import { useUsdPerCoin } from "../lib/usd";
import { RUSH, rushIndices, rushMock, type ConeTable } from "../lib/rush";
import { MOCK_USD, mockPrice, mockRound, probsOf, type QuoteRound, type RushRound } from "../lib/rushGrid";
import { useHoldings, useLivePrice, useMint, useSeries } from "./useChain";
import { useNow } from "./useNow";

/** A call you hold in one of the rounds on screen. */
export interface HeldCall { key: string; shape: stook.Shape; shares: bigint; paid: bigint }

export interface RushCol {
  /** The round, or a placeholder for one not made yet. */
  round: RushRound;
  /** Null for a round not on chain yet. */
  ladder: stook.LadderAccount | null;
  refs: stook.LadderRefs | null;
  /** Mock rounds quote from this. */
  mock?: QuoteRound;
  held: HeldCall[];
  /** A closed round, shown for its result. */
  past: boolean;
}

export interface RushData {
  state: "loading" | "soon" | "ready";
  cols: RushCol[];
  price: number | null;
  /** Dollars per whole ZCAT. */
  usd: number | null;
  decimals: number;
  transferFee?: stook.TransferFee;
  mock: 0 | 1 | 2;
  now: number;
}

const toRound = (key: string, l: stook.LadderAccount): RushRound => ({
  key, index: l.index, opensAt: Number(l.opensAt), locksAt: Number(l.locksAt), settlesAt: Number(l.settlesAt), status: l.status,
  p0: l.p0 > 0n ? Number(l.p0) * 10 ** l.p0Expo : 0, stepBps: l.stepBps, probs: l.p0 > 0n ? probsOf(l.curve) : [], settledBin: l.settledBin,
});
const empty = (index: number, settlesAt: number): RushRound => ({ key: `none-${index}`, index, opensAt: 0, locksAt: settlesAt - 150, settlesAt, status: "seeding", p0: 0, stepBps: 0, probs: [], settledBin: null });

export function useRush(table: ConeTable): RushData {
  const now = useNow();
  const mock = rushMock(useLocation().search);
  const live = useLiveRush(table, now, !mock);
  const fake = useMemo(() => (mock ? mockData(now, mock) : null), [mock, now]);
  return fake ?? live;
}

function useLiveRush(table: ConeTable, now: number, on: boolean): RushData {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const seriesKey = on ? table.series : null;
  const series = useSeries(seriesKey);
  const s = series.data ?? null;
  const ids = s ? rushIndices(s, now) : null;
  const all = ids ? [ids.past, ...ids.next] : [];
  const keys = useMemo(() => (seriesKey ? all.map((index) => stook.deriveLadderPda({ series: seriesKey, index })) : []), [seriesKey, all.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps
  const rounds = useQuery({
    queryKey: ["rush-rounds", seriesKey?.toBase58(), all[0]],
    queryFn: () => chain.fetchLaddersAt(connection, keys),
    enabled: keys.length > 0,
    // The soonest column locks and settles on the minute: read often.
    refetchInterval: 5_000,
  });
  // The coin is the table's own; the series names it too, for a coin this build does not list.
  const coinMint = useMemo(() => (on ? (table.coin ? mintOf(table.coin) : null) ?? s?.quoteMint ?? null : null), [on, table, s?.quoteMint.toBase58()]); // eslint-disable-line react-hooks/exhaustive-deps
  const mint = useMint(coinMint);
  // The price the rounds settle on: the series' own feed.
  const price = useLivePrice(on && s ? s.feedId : null);
  const holdings = useHoldings(on ? publicKey ?? null : null);
  const usd = useUsdPerCoin(coinMint);

  const tokenProgram = mint.data?.tokenProgram;
  const cols = useMemo<RushCol[]>(() => {
    if (!s || !ids) return [];
    const byLadder = new Map((holdings.data ?? []).map((h) => [h.pubkey.toBase58(), h.positions]));
    return all.map((index, n) => {
      const key = keys[n]!, k = key.toBase58(), l = rounds.data?.get(k) ?? null;
      const held = (byLadder.get(k) ?? []).filter((r) => r.position.shares > 0n || l?.status === "settled")
        .map((r) => ({ key: r.pubkey.toBase58(), shape: r.position.shape, shares: r.position.shares, paid: r.position.netPaid }));
      return {
        round: l ? toRound(k, l) : empty(index, Number(stook.closeOf(s, index))),
        ladder: l, refs: l && tokenProgram ? stook.ladderRefs(new PublicKey(k), l, tokenProgram) : null, held, past: n === 0,
      };
    });
  }, [s, ids?.past, rounds.data, holdings.data, tokenProgram]); // eslint-disable-line react-hooks/exhaustive-deps

  const p = price.data && price.data.price > 0n ? Number(price.data.price) * 10 ** price.data.expo : null;
  const loading = on && (series.isLoading || (!!s && rounds.isLoading));
  // Open until a round on screen takes calls; "soon" also covers a build with no mint for the coin.
  const anyOpen = cols.some((c) => !c.past && c.round.status === "open");
  return {
    state: loading ? "loading" : !s || !anyOpen ? "soon" : "ready",
    cols, price: p, usd, decimals: mint.data?.decimals ?? table.coin?.decimals ?? 9, transferFee: mint.data?.report.transferFee, mock: 0, now,
  };
}

/** Made-up rounds: the last close and the next four, priced from a smooth fake ZEC. */
function mockData(now: number, mode: 1 | 2): RushData {
  const past = Math.floor(now / RUSH.periodSecs);
  const cols: RushCol[] = [past, past + 1, past + 2, past + 3, past + 4].map((i, n) => {
    const r = mockRound(i, now);
    const held: HeldCall[] = [];
    // Two calls of yours: one near the price in the soonest round, one above it later on.
    const bin = (k: number) => Math.max(0, Math.min(63, Math.floor(Math.log(mockPrice(now) / r.p0) / (r.stepBps / 10_000)) + 32 + k));
    if (n === 1) held.push({ key: "mock-a", shape: stook.band(bin(0), bin(1)), shares: 2_000n * 10n ** 9n, paid: 500n * 10n ** 9n });
    if (n === 3) held.push({ key: "mock-b", shape: stook.band(bin(3), bin(5)), shares: 4_000n * 10n ** 9n, paid: 500n * 10n ** 9n });
    if (n === 0) held.push({ key: "mock-c", shape: stook.band(r.settledBin ?? 32, r.settledBin ?? 32), shares: 3_000n * 10n ** 9n, paid: 500n * 10n ** 9n });
    return { round: r, ladder: null, refs: null, mock: r.quote, held, past: n === 0 };
  });
  return { state: "ready", cols, price: mockPrice(now), usd: MOCK_USD, decimals: 9, mock: mode, now };
}
