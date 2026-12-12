// The round's risk, in numbers: where its floors come from (CoinGecko's
// daily closes, and the volatility the program learned from the closes posted
// on chain), what a call on the opening price would have paid on those days,
// and what the house has at stake. Everything here is read: the past closes
// from CoinGecko (the site's /gecko/history), the rest from the round, its
// series and its house on chain.
import { useMemo } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { directHistory } from "../../lib/direct";
import type { PublicKey } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import { feedHex } from "../../lib/feeds";
import { nyWhen } from "../../lib/time";
import { useHouse } from "../../hooks/useHouse";
import { PoweredByCoinGecko } from "../CoinGeckoCredit";
import { rangeName } from "../Ticket";
import { backIf, roundRisk } from "../../lib/houseRisk";

const DAYS = 30;
const SPREADS: [number, string][] = [[1, "Tight"], [3, "Medium"], [6, "Wide"]];
/** A band's name with "$" on each price: "$730.66 to $744.89", "below $417.48". */
const usdRange = (l: stook.LadderAccount, bin: number, dp: number) => rangeName(l, bin, bin, dp).replace(/(^|\s)(?=\d)/g, (m) => `${m}$`);
/** The band the round opened in: the opening price is the bottom of the middle band (sdk `binBounds`). */
const OPEN_BIN = stook.BINS / 2;
const pct = (x: number) => `${(x * 100).toFixed(x < 0.01 ? 2 : 1)}%`;

/** A past close's price, and the rule it was taken by: "5m" is the
 *  settlement rule (the first point at or up to five minutes after the close),
 *  "1h" the first hourly point within the hour after it. */
type Close = { at: number; price: number | null; rule: "5m" | "1h" | null };

/** Closes from hourly points only (the browser's own CoinGecko fallback, or an older route). */
const fromHourly = (points: [number, number][], ats: number[]): Close[] => ats.map((at) => {
  let best: [number, number] | null = null;
  for (const pt of points) if (pt[0] >= at && pt[0] <= at + 3600 && pt[1] > 0 && (!best || pt[0] < best[0])) best = pt;
  return best ? { at, price: best[1], rule: "1h" } : { at, price: null, rule: null };
});

type Props = {
  feedId: Uint8Array;
  series: PublicKey;
  account: stook.SeriesAccount | undefined;
  settlesAt: bigint;
  stepBps: number;
  ladder: PublicKey;
  /** The round's account, as the page last read it: its books give the
   *  house's result for each band. */
  round?: stook.LadderAccount;
  /** Decimals to show a price with. */
  dp?: number;
  sharedVault: boolean;
  money: (units: bigint) => string;
  /** What a call on the opening price returns for each 1 spent if the close
   *  lands on its centre, by width (1, 3, 6): the multiple the How sure chips
   *  show, fee included. Null when the round cannot be traded now. */
  pays?: Record<number, number> | null;
  /** The fee in those multiples, in basis points. */
  feeBps?: number;
};

export function RiskPanel(p: Props) {
  const coin = stook.postedCoinId(p.feedId);
  const s = p.account;
  // The last DAYS + 1 closes before this round's.
  const ats = useMemo(() => {
    const out: number[] = [];
    if (!s) return out;
    let i = stook.indexAtOrBefore(s, p.settlesAt - 1n);
    for (let n = 0; n < 3 * DAYS && out.length < DAYS + 1 && i > 0; n++, i--) if (stook.hasRound(s, i)) out.unshift(Number(stook.closeOf(s, i)));
    return out;
  }, [s, p.settlesAt]);
  const hist = useQuery({
    queryKey: ["gecko-history", coin, ats.join(",")],
    enabled: !!coin && ats.length > 0,
    staleTime: 600_000,
    queryFn: async (): Promise<Close[]> => {
      const r = await fetch(`/gecko/history?id=${feedHex(p.feedId)}&t=${ats.join(",")}`).catch(() => null);
      if (r?.ok) {
        const j = (await r.json()) as { closes?: Close[]; points: [number, number][] };
        return j.closes ?? fromHourly(j.points, ats);
      }
      return fromHourly((await directHistory(coin!)).points, ats);
    },
  });
  const house = useHouse(p.sharedVault ? p.series : null).data;
  if (!coin || !s || p.stepBps <= 0) return null;

  // Each day's move, from one close to the next; a close CoinGecko has no
  // price for drops the two days next to it.
  const closes = hist.data ?? [];
  const moves: number[] = [];
  for (let k = 1; k < closes.length; k++) {
    const a = closes[k - 1]!.price, b = closes[k]!.price;
    if (a && b) moves.push(Math.log(b / a));
  }
  const used = closes.filter((c, k) => c.price && ((k > 0 && closes[k - 1]!.price) || closes[k + 1]?.price));
  const n5 = used.filter((c) => c.rule === "5m").length, n1 = used.length - n5;
  const priced = closes.filter((c) => c.price);
  // The floors are equal steps in the log of the price (sdk `binBounds`), and
  // the opening price is the bottom of the middle floor. A call on it pays in
  // full on that floor and one step less on each floor away (sdk `level`).
  const step = p.stepBps / 10_000;
  const away = (m: number) => Math.abs(Math.floor(m / step + 1e-12));
  const realised = moves.length ? Math.sqrt(moves.reduce((a, m) => a + m * m, 0) / moves.length) : null;
  const learned = stook.seriesVariance(s) > 0n ? Math.sqrt(Number(stook.seriesVariance(s)) / 1e18) : null;
  const mine = house && house.round?.equals(p.ladder);
  const day = (t: number) => nyWhen(t, { month: "short", day: "numeric" });
  const fee = p.feeBps !== undefined ? `${Number((p.feeBps / 100).toFixed(2))}%` : null;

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
              CoinGecko's last {moves.length} daily moves: a typical move of <b>{pct(realised!)}</b>, the largest <b>{pct(Math.max(...moves.map(Math.abs)))}</b>.
            </p>
            <p style={{ margin: "4px 0 0" }}>A call on the opening price, past {moves.length} days:</p>
            <ul style={{ margin: "2px 0 0", paddingLeft: 18 }}>
              {SPREADS.map(([k, name]) => {
                const h = k + 1, ds = moves.map(away);
                const paid = ds.filter((d) => d < h).length;
                const m = p.pays?.[k];
                // Each day returns the multiple times the share of full pay the
                // close landed on: (h − d) / h at d floors from the centre.
                const back = m ? ds.reduce((a, d) => a + (d < h ? (m * (h - d)) / h : 0), 0) / ds.length : null;
                return <li key={k}>{name} (±{k} floor{k > 1 ? "s" : ""}): paid on <b>{paid} of {moves.length}</b> days{back !== null && <>, about <b>{back.toFixed(2)}</b> back per 1 spent</>}</li>;
              })}
            </ul>
            <p style={{ margin: "4px 0 0", opacity: 0.75 }}>
              {priced.length} CoinGecko closes, {day(priced[0]!.at)} to {day(priced[priced.length - 1]!.at)}, give {moves.length} daily moves. {n5 > 0 && <>{n5} taken by the settlement rule (the first price up to 5 minutes after the close){n1 > 0 ? ", " : "."}</>}{n1 > 0 && <>{n1} from hourly prices (up to an hour off).</>}
              {p.pays && Object.keys(p.pays).length > 0 && fee && <> A close off the center pays less, and the figures count that. Multiples as quoted now, fee {fee} included.</>} A past day is not a promise for the next one.
            </p>
          </>}
      {mine && house && <>
        <h3 style={{ margin: "10px 0 6px", fontSize: 15 }}>What the house has at stake</h3>
        <p style={{ margin: 0 }}>
          {house.assets > 0n
            ? <>The house put <b>{p.money(house.liveRounds > 0 && p.round ? p.round.depositTotal : house.inRound)}</b> into this round and holds back <b>{p.money(house.assets)}</b>. Its stake is sized to the fees it earns, so one bad day cannot take the whole fund. In a round, the most it can lose is what it put in.</>
            : <>All of the house's money, <b>{p.money(house.inRound)}</b>, is in this round. It is a new house: once it earns fees, it holds part of its money back. In a round, the most it can lose is what it put in.</>}
        </p>
        {p.round && <HouseBands l={p.round} fund={house.assets + house.inRound} dp={p.dp ?? 2} money={p.money} />}
      </>}
      <p style={{ margin: "6px 0 0" }}><Link to="/calibration">Are the opening odds right? See how past rounds landed ›</Link></p>
      <p style={{ margin: "6px 0 0" }}><PoweredByCoinGecko /></p>
    </section>
  );
}

/** The house's result in this round by band, from the round's books (lib/houseRisk). */
function HouseBands({ l, fund, dp, money }: { l: stook.LadderAccount; fund: bigint; dp: number; money: (units: bigint) => string }) {
  const line = { margin: "4px 0 0" };
  const put = l.depositTotal;
  if (put <= 0n) return null;
  if (l.status === "settled" && l.settledBin !== null) {
    // Settled: the pool the winners left is the house's, its fees on top.
    return <p style={line}>The close landed at {usdRange(l, l.settledBin, dp)}. The house gets back <b>{money(l.lpPool)}</b> of the <b>{money(put)}</b> it put in, before fees.</p>;
  }
  if (l.status !== "open" || l.p0 <= 0n) return null;
  const r = roundRisk(l, fund);
  if (!r) return null;
  if (r.flat) return <p style={line}>{r.worst.result === 0n ? <>No calls are open yet, so every close gives the house back the <b>{money(put)}</b> it put in.</> : <>Every close gives the house back <b>{money(r.worst.back)}</b> of the <b>{money(put)}</b> it put in, before fees.</>}</p>;
  // Of the bands tied for best, name the one nearest the opening price, not the far tail.
  let bestNear = r.best.bin;
  for (let k = 0; k < l.payout.length; k++) if (backIf(l, k) - put === r.best.result && Math.abs(k - OPEN_BIN) < Math.abs(bestNear - OPEN_BIN)) bestNear = k;
  const signed = (v: bigint) => (v < 0n ? `−${money(-v)}` : `+${money(v)}`);
  return <>
    <p style={line}>
      Worst close for the house now: <b>{usdRange(l, r.worst.bin, dp)}</b>{r.worstTies > 1 && <> (and {r.worstTies - 1} more band{r.worstTies > 2 ? "s" : ""} like it)</>}.
      {" "}It would get back {money(r.worst.back)} of the {money(put)} it put in: <b>{signed(r.worst.result)}</b>{r.worst.result < 0n && r.worstShareOfFund !== null && <>, {pct(r.worstShareOfFund)} of its whole fund</>}.
    </p>
    <p style={line}>
      Best close: <b>{signed(r.best.result)}</b>, {r.bestTies > 1 ? <>in {r.bestTies} bands. The nearest to the opening price is {usdRange(l, bestNear, dp)}</> : <>at {usdRange(l, r.best.bin, dp)}</>}. Counted from the calls open now, before fees.
    </p>
  </>;
}
