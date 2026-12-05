// A coin's page, in one column: the coin and its two games, its one house
// (Floors house and Cone pot behind a switch), the anchor's last day, and two
// folds: past days (the calendar) and about this coin.
// A coin with a house gets one round a day from it. Without one, anyone can
// fund a day by hand from the calendar and be that round's house.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useConnection } from "@solana/wallet-adapter-react";
import { stook } from "@sooth/sdk-solana";
import { StartRound } from "../components/StartRound";
import { WallCalendar } from "../components/WallCalendar";
import { Notice } from "../components/Notice";
import { Title } from "../components/Title";
import { Empty, Loading } from "../components/ui";
import { HouseHero, type Game } from "../components/house/HouseHero";
import { HouseCard, type FloorsState } from "../components/house/HouseCard";
import { PastDays } from "../components/house/PastDays";
import { useConePool, useFloorPool } from "../components/house/usePools";
import { CoinFacts } from "../components/house/CoinFacts";
import { Chart24 } from "../components/house/Chart24";
import { floorsEntry } from "../components/home/TableCard";
import { useStreetRounds } from "../components/home/useStreet";
import { anchorOf, coinBySymbol, keyOf, mintOf, seriesOf, type Coin as CoinT } from "../lib/coins";
import { quoteKeyOf, useListed, type ListedCoin } from "../lib/listed";
import { CONE_TABLES, coneDrain, coneOpen, conePath, RUSH } from "../lib/rush";
import { useSeries } from "../hooks/useChain";
import { useHouseRead } from "../hooks/useHouse";
import { useNow } from "../hooks/useNow";
import { firstOpenableDay, nyWhen } from "../lib/time";
import { useCoinQuotes } from "../lib/usd";

const DATA = "";
/** A slot can be started until this long before it settles: the program's
 *  fifteen minutes, plus time to sign and for the cluster clock to differ. */
const MIN_LEAD_SECS = 15 * 60 + 90;

const hm = (t: number) => nyWhen(t, { hour: "numeric", minute: "2-digit" });

/** The Cone button under the header, or null when the coin has no Cone table. */
function coneGame(symbol: string, now: number): Game | null {
  const t = CONE_TABLES.find((x) => x.sym.toUpperCase() === symbol.toUpperCase());
  if (!t) return null;
  const o = coneOpen(t, now);
  if (!o.open) return { to: conePath(t), caption: `Opens ${o.label} NY` };
  if (coneDrain(now)) return { to: conePath(t), caption: "Daily reset, back soon" };
  return { to: conePath(t), caption: `Next round ${hm(now - (now % RUSH.periodSecs) + RUSH.periodSecs)} NY` };
}

export function Coin() {
  const { symbol } = useParams();
  const { connection } = useConnection();
  const listedReady = useListed(connection).ready;
  const coin = coinBySymbol(symbol ?? "");
  if (!coin || !anchorOf(coin)) return <div className="wrap house-missing"><p className="dimmer">{listedReady ? "No such coin on the street." : "Opening..."}</p></div>;
  return <CoinPage key={coin.symbol} coin={coin} />;
}

function CoinPage({ coin }: { coin: CoinT }) {
  const anchor = anchorOf(coin)!;
  const listing = "listing" in coin ? (coin as ListedCoin).listing : null;
  const qk = quoteKeyOf(coin);
  const now = useNow();
  const [starting, setStarting] = useState<number | null>(null);
  const seriesKey = useMemo(() => seriesOf(coin), [coin]);
  const mint = useMemo(() => mintOf(coin), [coin]);
  const series = useSeries(seriesKey);
  // With a house, the house opens every day's round; without one, anyone can
  // fund a day. Until the read is back, neither: no by-hand buttons flash first.
  const houseRead = useHouseRead(seriesKey);
  const house = houseRead.data?.h ?? null;
  const houseKnown = !!seriesKey && houseRead.isSuccess;
  const houseErr = !!seriesKey && houseRead.isError && !houseRead.data;
  const byHand = houseKnown && !house;
  const hasHouse = houseKnown ? !!house : null;
  const floors = useFloorPool(house ? seriesKey : null, mint, coin.symbol);
  const cone = useConePool(mint, coin.symbol);
  const floorsState: FloorsState = !seriesKey ? "nonet" : house && mint ? "ready" : byHand ? "none" : houseErr ? "error" : "loading";

  // A listed coin quoted under its own key has no anchor tape to chart.
  const chartOn = !listing || qk !== keyOf(coin);
  const chart = useQuery({ queryKey: ["chart", qk], queryFn: async () => (await fetch(`${DATA}/chart?coin=${qk}`, { cache: "no-store" })).json() as Promise<{ points: [number, number][] }>, enabled: chartOn, refetchInterval: 300_000 });
  const quote = useQuery({ queryKey: ["quote", coin.symbol], queryFn: async () => (await fetch(`${DATA}/prices`, { cache: "no-store" })).json() as Promise<Record<string, unknown>>, refetchInterval: 60_000 });
  const cq = useCoinQuotes().data?.[coin.symbol];
  const street = useStreetRounds(now).data?.find((r) => r.coin.symbol === coin.symbol);

  // Past days opens on #days, and on a coin with no house, where it is how you fund a day.
  const [daysOpen, setDaysOpen] = useState(() => typeof location !== "undefined" && location.hash === "#days");
  useEffect(() => { if (byHand) setDaysOpen(true); }, [byHand]);
  useEffect(() => {
    const go = () => { if (location.hash === "#days") { setDaysOpen(true); requestAnimationFrame(() => document.getElementById("days")?.scrollIntoView({ block: "start" })); } };
    go();
    window.addEventListener("hashchange", go);
    return () => window.removeEventListener("hashchange", go);
  }, []);
  // #house (from Yours and Earn): the house card loads after the chain read, so wait for it, up to 3 s.
  useEffect(() => {
    if (location.hash !== "#house") return;
    let n = 0;
    const t = setInterval(() => { const el = document.getElementById("house"); if (el || ++n > 30) { clearInterval(t); el?.scrollIntoView({ block: "start" }); } }, 100);
    return () => clearInterval(t);
  }, []);
  const pickDay = useCallback(() => {
    setDaysOpen(true);
    requestAnimationFrame(() => document.getElementById("days")?.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }));
  }, []);

  const q = quote.data?.[qk] as { price: number; change24h: number | null } | undefined;
  const firstOpen = series.data ? firstOpenableDay(series.data) : null;
  const canStart = byHand && !!mint && !!series.data?.active;
  const learning = series.data && firstOpen !== null && firstOpen > stook.indexAtOrBefore(series.data, BigInt(now)) + 1;
  const fe = floorsEntry(coin, street, now);
  const locksAt = street?.round?.ladder?.locksAt;
  const floorsGame: Game = { to: fe.to, caption: fe.live && locksAt != null ? `Calls close ${hm(Number(locksAt))} NY` : fe.state };

  return (
    <div className="house">
      <Title text={`${coin.symbol} · ${coin.anchor.name}`} />
      <div className="house-col">
        <HouseHero coin={coin} price={q?.price} change={q?.change24h} floors={floorsGame} cone={coneGame(coin.symbol, now)} />

        {listing && <Notice className="house-notice" tone={listing.state === "rejected" ? "stop" : listing.state === "pending" ? "warn" : "info"} title={listing.state === "pending" ? "Listed, live soon" : listing.state === "rejected" ? "Turned down" : "Listed by its community"}>
          {listing.state === "pending" ? <>Listed by its community, not by the street. Rounds start {nyWhen(Number(listing.opensAfter), { weekday: "short", hour: "numeric", minute: "2-digit" })} NY. Anyone can list any coin: check the mint before you trade.</>
            : listing.state === "rejected" ? <>The street turned this listing down. No rounds. Whoever listed it can take their coins back.</>
            : <>Not by the street. Anyone can list any coin: check the mint before you trade.</>}
        </Notice>}

        <HouseCard symbol={coin.symbol} anchor={coin.anchor.symbol} floors={house ? floors : null} floorsState={floorsState} cone={cone} floorsRound={street ? street.round?.ladder ?? null : undefined} onPickDay={pickDay} onRetry={() => void houseRead.refetch()} />

        <section className="u-card house-chart-card">
          <Chart24 title={`${coin.anchor.symbol}, last 24 hours`} points={chart.data?.points ?? []} dp={coin.anchor.dp} state={!chartOn || chart.isError ? "none" : "loading"} />
        </section>

        <PastDays open={daysOpen} onToggle={setDaysOpen} byHand={byHand}>
          {learning && <Notice className="house-notice" tone="info" title="New on the street">Rounds start {nyWhen(stook.closeOf(series.data!, firstOpen!), { weekday: "short", month: "short", day: "numeric" })}, after 20 daily closes ({series.data!.observations} so far).</Notice>}
          {series.data && seriesKey ? <WallCalendar seriesKey={seriesKey} series={series.data} now={now} minLeadSecs={MIN_LEAD_SECS} dp={anchor.dp} coinSymbol={coin.symbol} canStart={canStart} onStart={setStarting} house={hasHouse} />
            : series.isLoading ? <Loading rows={4} /> : <Empty title="No rounds yet" line="This coin has no rounds on this network." />}
        </PastDays>

        <CoinFacts coin={coin} coinUsd={cq?.usd} coinChange={cq?.change24h} />
      </div>
      {starting !== null && byHand && series.data && seriesKey && <StartRound coin={coin} seriesKey={seriesKey} series={series.data} index={starting} onClose={() => setStarting(null)} />}
    </div>
  );
}
