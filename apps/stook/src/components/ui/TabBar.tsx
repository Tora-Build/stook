// The phone's bottom bar (under 768 px): Floors, Cone, Earn, Yours and More.
// Both games get a tab. More opens a sheet with Board, How it works, test
// coins, the day/night switch, the program on Explorer and the socials.
// On a wide screen the top nav does this job, so the bar is hidden by CSS.
import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { Sheet } from "./Sheet";
import { useTheme } from "../Theme";
import { SHOW_LISTED } from "../../lib/coins";
import { EXPLORER, FAUCET_AUTHORITY_BYTES } from "../../lib/config";
import { SOOTH_CORE_PROGRAM_ID } from "@sooth/sdk-solana";
import { useWallet } from "@solana/wallet-adapter-react";
import { Faucet } from "../Faucet";
import { IcChevron, IcCone, IcEarn, IcExternal, IcFloors, IcHelp, IcMoon, IcMore, IcPlusCircle, IcSun, IcTelegram, IcTrophy, IcWallet, IcX } from "./icons";


/** Which tab a path belongs to. Board, How and List live under More. Home and
 *  unknown paths light no tab. */
export function tabOf(path: string): "floors" | "cone" | "earn" | "yours" | "more" | null {
  if (path === "/floors" || path.startsWith("/m/") || path.startsWith("/call/")) return "floors";
  if (path === "/cone") return "cone";
  if (path === "/earn" || path.startsWith("/c/")) return "earn";
  if (path === "/yours") return "yours";
  if (path === "/board" || path === "/how" || path === "/list") return "more";
  return null;
}

export function TabBar() {
  const { pathname } = useLocation();
  const [more, setMore] = useState(false);
  const { name, toggle } = useTheme();
  const connected = !!useWallet().publicKey;
  useEffect(() => setMore(false), [pathname]);
  const at = tabOf(pathname);
  const tab = (id: NonNullable<typeof at>, to: string, label: string, icon: ReactNode) => (
    <Link to={to} className="u-tab" aria-current={at === id ? "page" : undefined}>
      <span className="u-tab-ic">{icon}</span>
      <span className="u-tab-l">{label}</span>
    </Link>
  );
  const place = (to: string, icon: ReactNode, title: string, cap: string) => (
    <Link to={to} className="u-row u-more-row" aria-current={pathname === to ? "page" : undefined} onClick={() => setMore(false)}>
      <span className="u-row-ic">{icon}</span>
      <span className="u-row-main"><span className="u-row-t">{title}</span><span className="u-cap">{cap}</span></span>
      <span className="u-row-go" aria-hidden="true"><IcChevron size={20} /></span>
    </Link>
  );
  const out = (href: string, icon: ReactNode, title: string, cap: string) => (
    <a href={href} target="_blank" rel="noreferrer" className="u-row u-more-row">
      <span className="u-row-ic">{icon}</span>
      <span className="u-row-main"><span className="u-row-t">{title}</span><span className="u-cap">{cap}</span></span>
      <span className="u-row-go" aria-hidden="true"><IcExternal size={20} /></span>
    </a>
  );
  return (
    <>
      <nav className="u-tabbar" aria-label="Main">
        {tab("floors", "/floors", "Floors", <IcFloors />)}
        {tab("cone", "/cone", "Cone", <IcCone />)}
        {tab("earn", "/earn", "Earn", <IcEarn />)}
        {tab("yours", "/yours", "Yours", <IcWallet />)}
        <button type="button" className="u-tab" aria-haspopup="dialog" aria-expanded={more} aria-current={at === "more" ? "page" : undefined} onClick={() => setMore(true)}>
          <span className="u-tab-ic"><IcMore /></span>
          <span className="u-tab-l">More</span>
        </button>
      </nav>
      <Sheet open={more} title="More" onClose={() => setMore(false)}>
        <div className="u-more">
          <div className="u-card u-rows-out">
            {place("/board", <IcTrophy />, "Board", "Top callers this week")}
            {place("/how", <IcHelp />, "How it works", "Two minutes to learn")}
            {SHOW_LISTED && place("/list", <IcPlusCircle />, "List a coin", "Give your holders a table")}
          </div>
          {/* The header hides the faucet on a phone: it lives here instead. */}
          {FAUCET_AUTHORITY_BYTES && connected && <div className="u-card u-rows-out"><Faucet row /></div>}
          <div className="u-card u-rows-out">
            <button type="button" className="u-row u-more-row" role="switch" aria-checked={name === "night"} onClick={toggle}>
              <span className="u-row-ic">{name === "night" ? <IcMoon /> : <IcSun />}</span>
              <span className="u-row-main"><span className="u-row-t">Night mode</span><span className="u-cap">{name === "night" ? "On" : "Off"}</span></span>
              <span className="u-switch" aria-hidden="true" />
            </button>
          </div>
          <div className="u-card u-rows-out">
            {out(EXPLORER("address", SOOTH_CORE_PROGRAM_ID.toBase58()), <IcExternal />, "Program on Explorer", "See the game's code on chain")}
            {out("https://x.com/stookstreetxyz", <IcX />, "X", "News and results")}
            {out("https://t.me/StookStreet", <IcTelegram />, "Telegram", "Chat with players")}
          </div>
        </div>
      </Sheet>
    </>
  );
}
