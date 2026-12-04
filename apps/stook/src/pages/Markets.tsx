// The home page, top to bottom: a short hero, the tables (one per coin, each
// with its two games), a two-line explainer of the games, then the last
// bells with the house beside them.
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { useConnection } from "@solana/wallet-adapter-react";
import { anchorOf, coinBySymbol, coinPath, COINS, seriesOf, SHOW_LISTED } from "../lib/coins";
import { useListed } from "../lib/listed";
import { useNow } from "../hooks/useNow";
import { Title } from "../components/Title";
import { Hero } from "../components/home/Hero";
import { HouseCard, LastBells, Listed } from "../components/home/Sections";
import { FloorStage } from "../components/home/FloorStage";
import { Explainer } from "../components/home/Products";
import { featured, useStreetRounds, type StreetRound } from "../components/home/useStreet";

// Until the chain answers, the tables show each coin with no round state.
const BLANK: StreetRound[] = COINS.map((coin) => { const anchor = anchorOf(coin); return { coin, anchor, ownFeed: anchor.symbol !== coin.anchor.symbol, seriesKey: seriesOf(coin), series: null, index: null, closesAt: null, round: null, bells: [] }; });

export function Markets() {
  const [params] = useSearchParams();
  const { connection } = useConnection();
  const listedQ = useListed(connection);
  const listed = listedQ.coins.filter((c) => c.listing.state !== "rejected");
  const now = useNow();
  const rounds = useStreetRounds(now);
  const wanted = params.get("coin");
  const wantedCoin = wanted ? coinBySymbol(wanted) : undefined;
  if (wantedCoin) return <Navigate to={coinPath(wantedCoin)} replace />;

  const all = rounds.data ?? BLANK;
  const top = featured(rounds.data, now);
  return (
    <div className="home">
      <Title text="" />
      <Hero round={top} now={now} />
      <div className="wrap home-body">
        <FloorStage rounds={all} now={now} />

        {SHOW_LISTED && <section>
          <div className="sec"><h2>Listed by their communities</h2><Link to="/list">List a coin <span aria-hidden="true">→</span></Link></div>
          <Listed coins={listed} ready={listedQ.ready} />
        </section>}

        <Explainer now={now} />

        <div className="home-duo">
          {top && <LastBells r={top} />}
          <HouseCard />
        </div>
      </div>
    </div>
  );
}
