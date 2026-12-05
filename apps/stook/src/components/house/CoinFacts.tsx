// About this coin, folded at the foot of its page: the coin's price, its
// transfer fee, and both mint addresses to check before trading.
import { Address } from "../Address";
import { isDevnet, mintOf, type Coin } from "../../lib/coins";
import { tinyUsd } from "../ui/money";

const Move = ({ v, dp }: { v: number | null | undefined; dp: number }) =>
  typeof v === "number" ? <span className={`u-cap u-num ${v >= 0 ? "u-up" : "u-down"}`}>{v >= 0 ? "▲ +" : "▼ −"}{Math.abs(v).toFixed(dp)}%</span> : null;

export function CoinFacts({ coin, coinUsd, coinChange }: { coin: Coin; coinUsd?: number; coinChange?: number | null }) {
  // On devnet the coin trades as a test twin of its mint; show the one in use.
  const live = mintOf(coin)?.toBase58() ?? coin.mint;
  const twin = isDevnet && !!live && live !== coin.mint;
  return (
    <details className="u-card house-fold house-cf">
      <summary className="house-fold-sum">
        <span className="house-fold-t"><span className="u-h">About this coin</span><span className="u-cap">Price, fee and addresses</span></span>
        <span className="house-fold-chev" aria-hidden="true" />
      </summary>
      <div className="house-fold-body">
        <div className="u-row">
          <span className="u-row-ic"><img src={coin.logo} alt="" /></span>
          <span className="u-row-main"><span className="u-row-t">{coin.symbol}</span><Move v={coinChange} dp={1} /></span>
          <span className="u-row-v">{coinUsd ? tinyUsd(coinUsd) : "..."}</span>
        </div>
        <div className="u-row">
          <span className="u-row-main"><span className="u-row-t">Transfer fee</span>{coin.feeBps > 0 && <span className="u-cap">Every quote in the app includes it</span>}</span>
          <span className="u-row-v">{coin.feeBps > 0 ? `${coin.feeBps / 100}%` : "None"}</span>
        </div>
        <div className="house-cf-addr">
          <Address label={`${coin.anchor.symbol} token`} value={coin.anchor.mint} />
          {live && <Address label={`${coin.symbol}${twin ? " (devnet)" : ""}`} value={live} devnet={twin} />}
        </div>
      </div>
    </details>
  );
}
