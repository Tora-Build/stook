// A call link (/call/:symbol): the coin's round of the day on the same page as
// any round, so a link from a chat opens straight on the tower.
import { Link, useParams } from "react-router-dom";
import { Title } from "../components/Title";
import { useStreetRounds } from "../components/home/useStreet";
import { useNow } from "../hooks/useNow";
import { coinPath, COINS, keyOf } from "../lib/coins";
import { RoundAt } from "./Market";

export function CallLink() {
  const sym = (useParams().symbol ?? "").toUpperCase();
  const rounds = useStreetRounds(useNow());
  const coin = COINS.find((c) => keyOf(c) === sym);
  const r = rounds.data?.find((x) => x.coin === coin);
  if (!coin) return <p className="page trade-msg">No calls on {sym || "that coin"} right now. <Link to={`/call/${keyOf(COINS[0]!)}`}>Call {COINS[0]!.symbol} instead</Link></p>;
  if (r?.round) return <RoundAt id={r.round.pubkey.toBase58()} />;
  return (
    <p className="page trade-msg">
      <Title text={`Call ${coin.symbol}`} />
      {rounds.isLoading ? "Finding today's round…" : rounds.isError ? "The chain did not answer. Reload the page." : <>The next round has not started yet. <Link to={coinPath(coin)}>See the coin's page</Link></>}
    </p>
  );
}
