import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import { useEffect, useRef, useState } from "react";
import { ConnectWallet } from "./ConnectWallet";
import { Faucet } from "./Faucet";
import { ThemeToggle } from "./Theme";
import { PageGuard } from "./PageGuard";
import { City } from "./City";
import { coinPath, COINS, isDevnet, SHOW_LISTED } from "../lib/coins";

// Pages that draw their own hero (a City under the header). The rest get a
// short city band from the shell, so every page opens on the same picture.
const OWN_HERO = (path: string) => path === "/" || path === "/yours" || path === "/board" || path === "/list" || path === "/how" || path.startsWith("/m/") || path.startsWith("/call/") || path.startsWith("/c/");

export function Layout() {
  const location = useLocation();
  const path = location.pathname;
  // A hash in the address scrolls to that section once the page has rendered it.
  useEffect(() => { if (!location.hash) return; const t = setTimeout(() => document.querySelector(location.hash)?.scrollIntoView({ block: "start" }), 150); return () => clearTimeout(t); }, [location]);
  const on = (yes: boolean) => ({ className: yes ? "on" : "" });
  // On a narrow phone the nav may still scroll: a fade at its right edge says so.
  const nav = useRef<HTMLElement>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const el = nav.current;
    if (!el) return;
    const check = () => setMore(el.scrollWidth - el.clientWidth - el.scrollLeft > 4);
    check();
    el.addEventListener("scroll", check, { passive: true });
    window.addEventListener("resize", check);
    return () => { el.removeEventListener("scroll", check); window.removeEventListener("resize", check); };
  }, []);
  const label = (long: string, short: string) => <><span className="ss-l-long">{long}</span><span className="ss-l-short" aria-hidden="true">{short}</span></>;
  return (
    <div className="app ss-app">
      <header className="ss-head">
        <Link to="/" className="ss-logo" aria-label="Stook Street home">
          <img src="/stook-coin.svg" alt="" width={36} height={36} />
          <span className="pix">STOOK ST.</span>
        </Link>
        <nav ref={nav} className={`ss-links ${more ? "ss-links-more" : ""}`} aria-label="Main">
          <NavLink to="/" end {...on(path === "/" || path.startsWith("/m/") || path.startsWith("/call/"))}>Street</NavLink>
          <NavLink to="/cone" {...on(path === "/cone")} aria-label="The Cone">{label("The Cone", "Cone")}</NavLink>
          <NavLink to="/yours" {...on(path === "/yours")}>Yours</NavLink>
          <Link to="/#house" {...on(path.startsWith("/c/"))}>Earn</Link>
          <NavLink to="/board" {...on(path === "/board")}>Board</NavLink>
          {SHOW_LISTED && <NavLink to="/list" {...on(path === "/list")}>List a coin</NavLink>}
          <NavLink to="/how" className={path === "/how" ? "on ss-how-link" : "ss-how-link"} aria-label="How it works">{label("How it works", "How")}</NavLink>
        </nav>
        <div className="ss-right">
          <Link to="/how" className={`ss-pill ss-how ${path === "/how" ? "on" : ""}`}>How it works</Link>
          {/* the devnet faucet (also on Yours) */}
          <Faucet />
          <ThemeToggle />
          <ConnectWallet nav />
        </div>
      </header>
      <main className="ss-main">
        {!OWN_HERO(path) && <City className="ss-band" fade="bottom" />}
        <PageGuard key={path}><Outlet /></PageGuard>
      </main>
      <footer className="ss-foot">
        <span className="ss-net"><i className="ss-dot" aria-hidden="true" />Stook Street · {isDevnet ? "devnet" : "mainnet"}</span>
        <nav className="ss-map" aria-label="Site map">
          <div>
            <h2>Play</h2>
            <Link to="/">Street</Link>
            <Link to="/#floor">Floors</Link>
            <Link to="/cone">The Cone</Link>
          </div>
          <div>
            <h2>Earn</h2>
            <Link to="/#house">Be the house</Link>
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
    </div>
  );
}
