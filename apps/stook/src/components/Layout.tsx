import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import { useEffect } from "react";
import { SOOTH_CORE_PROGRAM_ID } from "@sooth/sdk-solana";
import { ConnectWallet, NoWalletSheet } from "./ConnectWallet";
import { Faucet } from "./Faucet";
import { ThemeToggle } from "./Theme";
import { PageGuard } from "./PageGuard";
import { City } from "./City";
import { TabBar } from "./ui/TabBar";
import { coinPath, COINS, isDevnet, SHOW_LISTED } from "../lib/coins";
import { EXPLORER } from "../lib/config";

// Pages that draw their own hero (a City under the header). The rest get a
// short city band from the shell, so every page opens on the same picture.
const OWN_HERO = (path: string) => path === "/" || path === "/floors" || path === "/yours" || path === "/board" || path === "/list" || path === "/how" || path.startsWith("/m/") || path.startsWith("/call/") || path.startsWith("/c/");

export function Layout() {
  const location = useLocation();
  const path = location.pathname;
  // A hash in the address scrolls to that section once the page has rendered it.
  useEffect(() => { if (!location.hash) return; const t = setTimeout(() => document.querySelector(location.hash)?.scrollIntoView({ block: "start" }), 150); return () => clearTimeout(t); }, [location]);
  const on = (yes: boolean) => ({ className: yes ? "on" : "" });
  const label = (long: string, short: string) => <><span className="ss-l-long">{long}</span><span className="ss-l-short" aria-hidden="true">{short}</span></>;
  return (
    <div className="app ss-app">
      <header className="ss-head">
        <Link to="/" className="ss-logo" aria-label="Stook Street home">
          <img src="/stook-coin.svg" alt="" width={36} height={36} />
          <span className="pix">STOOK ST.</span>
        </Link>
        {/* On a phone the bottom tab bar replaces this nav. */}
        <nav className="ss-links" aria-label="Main">
          <NavLink to="/floors" title="Floors: pick where it closes today" {...on(path === "/floors" || path.startsWith("/m/") || path.startsWith("/call/"))}>Floors</NavLink>
          <NavLink to="/cone" title="Cone: draw the next hour" {...on(path === "/cone")}>Cone</NavLink>
          <NavLink to="/earn" {...on(path === "/earn" || path.startsWith("/c/"))}>Earn</NavLink>
          <NavLink to="/yours" {...on(path === "/yours")}>Yours</NavLink>
          <NavLink to="/board" className={`ss-wide ${path === "/board" ? "on" : ""}`}>Board</NavLink>
          {SHOW_LISTED && <NavLink to="/list" className={`ss-wide ${path === "/list" ? "on" : ""}`}>List a coin</NavLink>}
          <NavLink to="/how" className={`ss-wide ss-how-link ${path === "/how" ? "on" : ""}`} aria-label="How it works">{label("How it works", "How")}</NavLink>
        </nav>
        <div className="ss-right">
          <Link to="/how" className={`ss-pill ss-how ${path === "/how" ? "on" : ""}`}>How it works</Link>
          {isDevnet && <span className="ss-chip" title="A test network. The coins have no value. In Phantom, turn on Testnet mode to see them."><i className="ss-dot" aria-hidden="true" />Devnet</span>}
          {/* the devnet faucet (also on Yours) and the theme switch; on a phone both sit elsewhere (Yours, More) */}
          <span className="ss-wide-only"><Faucet /></span>
          <span className="ss-wide-only"><ThemeToggle /></span>
          <ConnectWallet nav />
        </div>
      </header>
      <main className="ss-main">
        {!OWN_HERO(path) && <City className="ss-band" fade="bottom" />}
        <PageGuard key={path}><Outlet /></PageGuard>
      </main>
      <footer className="ss-foot">
        <a className="ss-net" href={EXPLORER("address", SOOTH_CORE_PROGRAM_ID.toBase58())} target="_blank" rel="noreferrer"><i className="ss-dot" aria-hidden="true" />Program on Solana Explorer</a>
        <nav className="ss-map" aria-label="Site map">
          <div>
            <h2>Play</h2>
            <Link to="/floors">Floors</Link>
            <Link to="/cone">Cone</Link>
          </div>
          <div>
            <h2>Earn</h2>
            <Link to="/earn">Be the house</Link>
            {COINS.map((c) => <Link key={c.symbol} to={coinPath(c)}>{c.symbol} coin page</Link>)}
            {SHOW_LISTED && <Link to="/list">List a coin</Link>}
          </div>
          <div>
            <h2>You</h2>
            <Link to="/yours">Yours</Link>
            <Link to="/board">Board</Link>
            <Link to="/how">How it works</Link>
          </div>
          <div>
            <h2>More</h2>
            <a href="https://x.com/stookstreetxyz" target="_blank" rel="noreferrer" aria-label="Stook Street on X (Twitter)">X</a>
            <a href="https://t.me/StookStreet" target="_blank" rel="noreferrer">Telegram</a>
            <a href="https://github.com/Tora-Build/stook" target="_blank" rel="noreferrer">Source</a>
            <a href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer">Data by CoinGecko API</a>
          </div>
        </nav>
      </footer>
      <TabBar />
      <NoWalletSheet />
    </div>
  );
}
