// Earn: every coin's house on one page, read only. Each card goes to that
// coin's house, where the money moves (/c/:symbol#house).
import { Link } from "react-router-dom";
import { useWallet } from "@solana/wallet-adapter-react";
import { coinPath, COINS, type Coin } from "../lib/coins";
import { Title } from "../components/Title";
import { Loading } from "../components/ui/Loading";
import { Stat } from "../components/ui/Stat";
import { useHouseSummary } from "../components/home/useHouseSummary";

function HouseTile({ coin, connected }: { coin: Coin; connected: boolean }) {
  const h = useHouseSummary(coin);
  return (
    <Link className="u-card earn-tile" to={`${coinPath(coin)}#house`} aria-label={`${coin.symbol} house${h.ready && !h.none ? `, size ${h.size}` : ""}. Open it.`}>
      <div className="earn-tile-head">
        <span className="earn-logos" aria-hidden="true"><img src={coin.logo} alt="" /><img src={coin.anchor.logo} alt="" /></span>
        <span className="earn-id">
          <span className="u-h">{coin.symbol} house</span>
          <span className="u-cap">Plays {coin.anchor.name}, paid in {coin.symbol}</span>
        </span>
        <span className="u-row-go" aria-hidden="true">›</span>
      </div>
      {!h.ready ? (h.error ? <p className="u-cap">Can't read the house. It tries again soon.</p> : <Loading rows={3} />)
        : h.none ? <p className="u-cap">No house yet.</p>
        : <>
          <span className="u-cap">House size</span>
          <span className="earn-size u-num">{h.size}</span>
          <div className="u-stats">
            <Stat label="Earned per round" value={h.perRound ?? "None yet"} tone={h.perRound ? "up" : undefined} />
            {connected ? <Stat label="Your money" value={h.mine ?? "None"} /> : <Stat label="Rounds played" value={h.rounds.toLocaleString("en-US")} />}
          </div>
        </>}
    </Link>
  );
}

export function Earn() {
  const { publicKey } = useWallet();
  return (
    <div className="page earn">
      <Title text="Earn" />
      <header className="earn-top">
        <h1 className="u-title earn-h1">Earn</h1>
        <p className="u-body">Back a house. It takes the other side of every call and keeps 90% of the fees.</p>
      </header>
      <div className="earn-grid">
        {COINS.map((c) => <HouseTile key={c.symbol} coin={c} connected={!!publicKey} />)}
      </div>
      <p className="u-cap earn-risk">A house can lose money when callers win. Money in or out moves between rounds.</p>
      <Link className="u-link" to="/how">How the house works</Link>
    </div>
  );
}
