// /floors (and /floors?t=SYM): today's Floors round for a coin. The default
// coin is the first one (ZCAT, open all day, every day).
import { useLocation } from "react-router-dom";
import { COINS, keyOf } from "../lib/coins";
import { TodayRound } from "./CallLink";

export function Floors() {
  const loc = useLocation();
  const want = (new URLSearchParams(loc.search).get("t") ?? "").toUpperCase();
  const coin = COINS.find((c) => keyOf(c).toUpperCase() === want) ?? COINS[0]!;
  // Keyed by the visit too: the round page's "next round" link (to this same
  // address) then starts fresh on the next round, not the one pinned.
  return <TodayRound key={`${keyOf(coin)}:${loc.key}`} coin={coin} />;
}
