// The credit beside a price and chart that come from CoinGecko, in the words
// and with the logo CoinGecko's attribution guide asks for
// (brand.coingecko.com/resources/attribution-guide). The logo is the official
// symbol from CoinGecko's brand kit.
import { anchorOf, COINS } from "../lib/coins";

/** A CoinGecko feed's id is the text "coingecko:<coin id>" in hex. */
const PREFIX = Array.from("coingecko:", (c) => c.charCodeAt(0).toString(16)).join("");

/** "Powered by CoinGecko API" with CoinGecko's logo, linked to its API page. */
export function PoweredByCoinGecko({ className = "dim" }: { className?: string }) {
  return (
    <a className={className} href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer" style={{ display: "inline-flex", alignItems: "center", gap: "0.35em", whiteSpace: "nowrap" }}>
      <img src="/brand/coingecko.svg" alt="CoinGecko" width={14} height={14} style={{ width: "1.1em", height: "1.1em" }} />
      Powered by CoinGecko API
    </a>
  );
}

/** The credit for a table whose anchor is priced by CoinGecko; nothing otherwise. */
export function CoinGeckoCredit({ symbol }: { symbol: string }) {
  if (!COINS.some((c) => { const a = anchorOf(c); return a.symbol === symbol && a.feedId.startsWith(PREFIX); })) return null;
  return <PoweredByCoinGecko />;
}
