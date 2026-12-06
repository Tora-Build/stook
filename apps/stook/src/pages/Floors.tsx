// /floors (and /floors?t=SYM): today's Floors round for a coin. The default
// coin is the first one (ZCAT, open all day, every day).
import { useLocation } from "react-router-dom";
import { COINS, keyOf } from "../lib/coins";
import { TodayRound } from "./CallLink";

export function Floors() {
  const want = (new URLSearchParams(useLocation().search).get("t") ?? "").toUpperCase();
  const coin = COINS.find((c) => keyOf(c).toUpperCase() === want) ?? COINS[0]!;
  return <TodayRound key={keyOf(coin)} coin={coin} />;
}
