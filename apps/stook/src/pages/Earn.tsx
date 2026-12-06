// Earn: every coin's house and Cone pot on one page. Each card goes to that
// coin's house (/c/:symbol#house); its Deposit button opens the deposit sheet there.
import { useMemo } from "react";
import { Link } from "react-router-dom";
import { useWallet } from "@solana/wallet-adapter-react";
import { anchorOf, coinPath, COINS, mintOf, type Coin } from "../lib/coins";
import { Title } from "../components/Title";
import { Loading } from "../components/ui/Loading";
import { Stat } from "../components/ui/Stat";
import { IcDeposit } from "../components/ui/icons";
import { useHouseSummary } from "../components/home/useHouseSummary";
import { useConePool } from "../components/house/usePools";

function HouseTile({ coin, connected }: { coin: Coin; connected: boolean }) {
  const h = useHouseSummary(coin);
  const mint = useMemo(() => mintOf(coin), [coin]);
  const pot = useConePool(mint, coin.symbol);
  const potSize = pot && pot.ready && !pot.error ? pot.money(pot.size) : null;
  const to = `${coinPath(coin)}#house`;
  return (
    <div className="u-card earn-tile">
      <div className="earn-tile-head">
        <span className="earn-logos" aria-hidden="true"><img src={coin.logo} alt="" /><img src={coin.anchor.logo} alt="" /></span>
        <span className="earn-id">
          <Link className="u-h earn-tile-link" to={to} aria-label={`${coin.symbol} house${h.ready && !h.none ? `, size ${h.size}` : ""}. Open it.`}>{coin.symbol} house</Link>
          <span className="u-cap">Tracks {anchorOf(coin).symbol}, paid in {coin.symbol}</span>
        </span>
        <span className="u-row-go" aria-hidden="true">›</span>
      </div>
      {!h.ready ? (h.error ? <p className="u-cap">Can't read the house. It tries again soon.</p> : <Loading rows={3} />)
        : h.none ? <p className="u-cap">No house yet.</p>
        : <>
          <span className="u-cap">House size</span>
          <span className="earn-size u-num">{h.size}</span>
          {potSize && <span className="u-cap earn-pot">Cone pot · <b className="u-num">{potSize}</b></span>}
          <div className="u-stats">
            <Stat label="Rounds run" value={h.rounds.toLocaleString("en-US")} />
            {connected && <Stat label="Your money" value={h.mine ?? "None"} />}
          </div>
          <Link className="u-btn earn-deposit" to={`${coinPath(coin)}?deposit=1#house`}><IcDeposit />Deposit</Link>
        </>}
    </div>
  );
}

export function Earn() {
  const { publicKey } = useWallet();
  return (
    <div className="page earn">
      <Title text="Earn" />
      <header className="earn-top">
        <h1 className="u-title earn-h1">Earn</h1>
        <p className="u-body">Back a house or a pot. It takes the other side of every call and keeps 90% of the fees.</p>
      </header>
      <div className="earn-grid">
        {COINS.map((c) => <HouseTile key={c.symbol} coin={c} connected={!!publicKey} />)}
      </div>
      <p className="u-cap earn-risk">A house can lose money when callers win. Money in or out moves between rounds.</p>
      <Link className="u-link" to="/how">How the house works</Link>
    </div>
  );
}
