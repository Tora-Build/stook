// The credit beside a price and chart that come from CoinGecko.
import { anchorOf, COINS } from "../lib/coins";

/** A CoinGecko feed's id is the text "coingecko:<coin id>" in hex. */
const PREFIX = Array.from("coingecko:", (c) => c.charCodeAt(0).toString(16)).join("");

export function CoinGeckoCredit({ symbol }: { symbol: string }) {
  if (!COINS.some((c) => { const a = anchorOf(c); return a.symbol === symbol && a.feedId.startsWith(PREFIX); })) return null;
  return <a className="dim" href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer">Data by CoinGecko API</a>;
}
