// The home page, top to bottom: a short hero with the clock, the tables
// (one card per coin, each with its two games), then the last bells beside
// the house, and one link to how it works.
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { useConnection } from "@solana/wallet-adapter-react";
import { anchorOf, coinBySymbol, coinPath, COINS, seriesOf, SHOW_LISTED } from "../lib/coins";
import { useListed } from "../lib/listed";
import { useNow } from "../hooks/useNow";
import { Title } from "../components/Title";
import { Hero } from "../components/home/Hero";
import { EarnCard, LastBells, Listed } from "../components/home/Sections";
import { FloorStage } from "../components/home/FloorStage";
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
        <FloorStage rounds={all} now={now} loading={!rounds.data} />

        {SHOW_LISTED && <section className="u-list">
          <div className="u-card-head"><h2 className="u-title">Listed by their communities</h2><Link className="u-link" to="/list">List a coin</Link></div>
          <Listed coins={listed} ready={listedQ.ready} />
        </section>}

        <div className="home-duo">
          <LastBells rounds={all} />
          <EarnCard />
        </div>

        <div className="home-end"><Link className="u-link" to="/how">How it works</Link></div>
      </div>
    </div>
  );
}
