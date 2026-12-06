// The coin page's header: the coin, the price it plays on with its 24 hour
// move, and the two games as two plain buttons.
import { Link } from "react-router-dom";
import type { Coin } from "../../lib/coins";

export interface Game { to: string; caption: string }

interface Props {
  coin: Coin;
  price?: number;
  change?: number | null;
  floors: Game;
  cone: Game | null;
}

export function HouseHero({ coin, price, change, floors, cone }: Props) {
  const dp = coin.anchor.dp;
  const up = typeof change === "number" && change >= 0;
  return (
    <header className="house-hero">
      <div className="house-id">
        <span className="house-logos" aria-hidden="true"><img src={coin.anchor.logo} alt="" /><img src={coin.logo} alt="" /></span>
        <span className="house-id-t">
          <h1 className="u-title">{coin.symbol}</h1>
          <span className="u-cap">Tracks {coin.anchor.symbol}, paid in {coin.symbol}</span>
        </span>
      </div>
      <div className="house-price">
        <span className="u-display">{price !== undefined ? `$${price.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp })}` : "..."}</span>
        <span className="u-cap">
          {typeof change === "number" && <b className={`u-num ${up ? "u-up" : "u-down"}`}>{up ? "▲ +" : "▼ −"}{Math.abs(change).toFixed(2)}%</b>}
          {" "}{coin.anchor.symbol}, last 24 hours
        </span>
      </div>
      <nav className={`house-games ${cone ? "" : "house-games-one"}`} aria-label="Play">
        <Link to={floors.to} className="u-btn2 house-game"><span className="house-game-k">Floors</span><span className="u-cap">{floors.caption}</span></Link>
        {cone && <Link to={cone.to} className="u-btn2 house-game"><span className="house-game-k">The Cone</span><span className="u-cap">{cone.caption}</span></Link>}
      </nav>
    </header>
  );
}
