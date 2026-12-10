// A call link (/call/:symbol): the coin's round of the day on the same page as
// any round, so a link from a chat opens straight on the tower. /floors uses
// the same TodayRound.
import { useEffect, useState } from "react";
import { Navigate, useLocation, useParams } from "react-router-dom";
import { Title } from "../components/Title";
import { useStreetRounds } from "../components/home/useStreet";
import { Empty } from "../components/yours/Invite";
import { LotArt } from "../components/list/Art";
import { useNow } from "../hooks/useNow";
import { coinPath, COINS, keyOf, takesCalls, type Coin } from "../lib/coins";
import { RoundAt } from "./Market";

/**
 * Today's Floors round for a coin, or a short card when there is none yet.
 * At the bell the street moves on to the next round, but this page keeps the
 * round it first showed: the player sees it settle and collects. The round
 * page then links to the next one. A visit to that link starts a new
 * TodayRound (its parent keys it by the visit), which picks the next round.
 */
export function TodayRound({ coin }: { coin: Coin }) {
  const rounds = useStreetRounds(useNow());
  const r = rounds.data?.find((x) => x.coin === coin);
  const live = r?.round?.pubkey.toBase58();
  const [pin, setPin] = useState<string | null>(null);
  useEffect(() => { if (live && !pin) setPin(live); }, [live, pin]);
  const id = pin ?? live;
  if (id) return <RoundAt id={id} />;
  const sym = keyOf(coin);
  return (
    <div className="wrap notfound">
      <Title text={`${coin.symbol} Floors`} />
      {rounds.isLoading ? <p className="page trade-msg">Finding today's round…</p>
        : rounds.isError ? <p className="page trade-msg">The chain did not answer. Reload the page.</p>
        : <Empty page art={<LotArt size={84} />} kicker="FLOORS" title={`The next ${coin.symbol} round has not started yet.`}
            line="A new round opens every day. You can draw the Cone while you wait."
            go={{ label: "Draw the Cone", to: `/cone?t=${sym}` }} alt={{ label: "See the coin's page", to: coinPath(coin) }} />}
    </div>
  );
}

export function CallLink() {
  const sym = (useParams().symbol ?? "").toUpperCase();
  const coin = COINS.find((c) => keyOf(c) === sym);
  const visit = useLocation().key;
  // A table with no call link (not in CALL_COINS) opens on its Floors page.
  if (coin && !takesCalls(coin)) return <Navigate to={`/floors?t=${keyOf(coin)}`} replace />;
  if (coin) return <TodayRound key={visit} coin={coin} />;
  return (
    <div className="wrap notfound">
      <Title text="Not found" />
      <Empty page art={<LotArt size={84} />} kicker="NOT FOUND" title={`No round for ${sym || "that coin"}.`}
        line="This coin has no Floors round. Pick one that does."
        go={{ label: "Play Floors", to: "/floors" }} />
    </div>
  );
}
