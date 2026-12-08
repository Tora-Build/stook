// The round's risk, in numbers: where its floors come from (CoinGecko's
// daily closes, and the volatility the program learned from the closes posted
// on chain), and what the house has at stake. Everything here is read: the
// past closes from CoinGecko (the site's /gecko/history), the rest from the
// round, its series and its house on chain.
import { useQuery } from "@tanstack/react-query";
import { directHistory } from "../../lib/direct";
import type { PublicKey } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import { feedHex } from "../../lib/feeds";
import { useHouse } from "../../hooks/useHouse";
import { PoweredByCoinGecko } from "../CoinGeckoCredit";

const DAYS = 30;
const SPREADS: [number, string][] = [[1, "Tight"], [3, "Medium"], [6, "Wide"]];
const pct = (x: number) => `${(x * 100).toFixed(x < 0.01 ? 2 : 1)}%`;

type Props = {
  feedId: Uint8Array;
  series: PublicKey;
  account: stook.SeriesAccount | undefined;
  settlesAt: bigint;
  stepBps: number;
  ladder: PublicKey;
  sharedVault: boolean;
  money: (units: bigint) => string;
};

export function RiskPanel(p: Props) {
  const coin = stook.postedCoinId(p.feedId);
  const hist = useQuery({
    queryKey: ["gecko-history", coin],
    enabled: !!coin,
    staleTime: 600_000,
    queryFn: async () => {
      const r = await fetch(`/gecko/history?id=${feedHex(p.feedId)}`).catch(() => null);
      if (r?.ok) return (await r.json()) as { points: [number, number][] };
      return directHistory(coin!);
    },
  });
  const house = useHouse(p.sharedVault ? p.series : null).data;
  const s = p.account;
  if (!coin || !s || p.stepBps <= 0) return null;

  // The last DAYS closes before this round's, each at CoinGecko's first hourly
  // point at or within the hour after it.
  const pts = hist.data?.points ?? [];
  const closes: number[] = [];
  let i = stook.indexAtOrBefore(s, p.settlesAt - 1n);
  for (let n = 0; n < 3 * DAYS && closes.length < DAYS + 1 && i > 0; n++, i--) {
    if (!stook.hasRound(s, i)) continue;
    const at = Number(stook.closeOf(s, i));
    const hit = pts.find(([t]) => t >= at && t <= at + 3600);
    if (hit) closes.unshift(hit[1]);
  }
  const moves = closes.slice(1).map((c, k) => Math.log(c / closes[k]!));
  const floor = Math.log(1 + p.stepBps / 10_000);
  const realised = moves.length ? Math.sqrt(moves.reduce((a, m) => a + m * m, 0) / moves.length) : null;
  const learned = stook.seriesVariance(s) > 0n ? Math.sqrt(Number(stook.seriesVariance(s)) / 1e18) : null;
  const mine = house && house.round?.equals(p.ladder);

  return (
    <section className="risk-panel" aria-label="Risk" style={{ margin: "12px 0", padding: "12px 14px", border: "1px solid rgba(255,255,255,0.12)", borderRadius: 12, fontSize: 14, lineHeight: 1.5 }}>
      <h3 style={{ margin: "0 0 6px", fontSize: 15 }}>Where the floors come from</h3>
      {learned !== null && <p style={{ margin: 0 }}>
        The program learned a daily move of <b>{pct(learned)}</b> from {s.observations} closes posted on chain. Each floor is a quarter of the expected move to the bell: <b>{(p.stepBps / 100).toFixed(2)}%</b> of the price.
      </p>}
      {hist.isLoading ? <p style={{ margin: "4px 0 0" }}>Reading CoinGecko's past closes…</p>
        : hist.isError || moves.length < 5 ? <p style={{ margin: "4px 0 0" }}>CoinGecko's past closes are not available just now.</p>
        : <>
            <p style={{ margin: "4px 0 0" }}>
              CoinGecko's last {moves.length} closes: a typical daily move of <b>{pct(realised!)}</b>, the largest <b>{pct(Math.max(...moves.map(Math.abs)))}</b>.
            </p>
            <p style={{ margin: "4px 0 0" }}>A call on the opening price would have paid on:</p>
            <ul style={{ margin: "2px 0 0", paddingLeft: 18 }}>
              {SPREADS.map(([k, name]) => {
                const n = moves.filter((m) => Math.abs(m) <= k * floor).length;
                return <li key={k}>{name} (within {k} floor{k > 1 ? "s" : ""}): <b>{n} of {moves.length} days</b></li>;
              })}
            </ul>
            <p style={{ margin: "4px 0 0", opacity: 0.75 }}>Hourly points, so a close can be up to an hour off. A past day is not a promise for the next one.</p>
          </>}
      {mine && house && <>
        <h3 style={{ margin: "10px 0 6px", fontSize: 15 }}>What the house has at stake</h3>
        <p style={{ margin: 0 }}>
          The house put <b>{p.money(house.inRound)}</b> into this round and holds back <b>{p.money(house.assets)}</b>. Its stake is sized to the fees it earns, so one bad day cannot take the whole fund. In a round, the most it can lose is what it put in.
        </p>
      </>}
      <p style={{ margin: "6px 0 0" }}><PoweredByCoinGecko /></p>
    </section>
  );
}
