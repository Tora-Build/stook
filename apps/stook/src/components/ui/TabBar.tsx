// The phone's bottom bar (under 768 px): Play, Earn, Yours, and More. More
// opens a sheet with the other places, the day/night switch and the socials.
// On a wide screen the top nav does this job, so the bar is hidden by CSS.
import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { Sheet } from "./Sheet";
import { useTheme } from "../Theme";
import { SHOW_LISTED } from "../../lib/coins";

const Ic = ({ children }: { children: ReactNode }) => (
  <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);
const PlayIc = () => <Ic><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.4-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" /></Ic>;
const EarnIc = () => <Ic><ellipse cx="12" cy="6.5" rx="7" ry="2.8" /><path d="M5 6.5v5c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8v-5" /><path d="M5 11.5v5c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8v-5" /></Ic>;
const YoursIc = () => <Ic><rect x="3" y="6" width="18" height="13" rx="3" /><path d="M3 10h18" /><path d="M16 14.5h2" /><path d="M7 6V5a2 2 0 0 1 2-2h8" /></Ic>;
const MoreIc = () => <Ic><circle cx="5.5" cy="12" r="1.4" fill="currentColor" /><circle cx="12" cy="12" r="1.4" fill="currentColor" /><circle cx="18.5" cy="12" r="1.4" fill="currentColor" /></Ic>;
const ConeIc = () => <Ic><path d="M4 12L19 5M4 12l15 7" /><path d="M19 5a12 12 0 0 1 0 14" /><path d="M4 12h11" strokeDasharray="2 2.5" /></Ic>;
const BoardIc = () => <Ic><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0z" /><path d="M7 6H4v1a3 3 0 0 0 3 3M17 6h3v1a3 3 0 0 1-3 3" /></Ic>;
const HowIc = () => <Ic><circle cx="12" cy="12" r="9" /><path d="M9.6 9.3a2.5 2.5 0 0 1 4.8 1c0 1.7-2.4 2.1-2.4 3.7" /><circle cx="12" cy="17.2" r=".6" fill="currentColor" /></Ic>;
const ListIc = () => <Ic><circle cx="12" cy="12" r="9" /><path d="M12 8v8M8 12h8" /></Ic>;
const MoonIc = () => <Ic><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" /></Ic>;
const SunIc = () => <Ic><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></Ic>;
const XIc = () => <Ic><path d="M4 4l16 16M20 4L4 20" /></Ic>;
const TgIc = () => <Ic><path d="M21 4L3 11l6 2.5M21 4l-3 16-6.5-5M21 4L9 13.5v5.5l2.5-4" /></Ic>;

/** Which tab a path belongs to. The Cone, Board, How and List live under More. */
export function tabOf(path: string): "play" | "earn" | "yours" | "more" {
  if (path === "/earn" || path.startsWith("/c/")) return "earn";
  if (path === "/yours") return "yours";
  if (path === "/cone" || path === "/board" || path === "/how" || path === "/list") return "more";
  return "play";
}

export function TabBar() {
  const { pathname } = useLocation();
  const [more, setMore] = useState(false);
  const { name, toggle } = useTheme();
  useEffect(() => setMore(false), [pathname]);
  const at = tabOf(pathname);
  const tab = (id: typeof at, to: string, label: string, icon: ReactNode) => (
    <Link to={to} className="u-tab" aria-current={at === id ? "page" : undefined}>
      <span className="u-tab-ic">{icon}</span>
      <span className="u-tab-l">{label}</span>
    </Link>
  );
  const place = (to: string, icon: ReactNode, title: string, cap: string, cone?: boolean) => (
    <Link to={to} className="u-row u-more-row" aria-current={pathname === to ? "page" : undefined} onClick={() => setMore(false)}>
      <span className={`u-row-ic ${cone ? "u-ic-cone" : ""}`}>{icon}</span>
      <span className="u-row-main"><span className="u-row-t">{title}</span><span className="u-cap">{cap}</span></span>
      <span className="u-row-go" aria-hidden="true">›</span>
    </Link>
  );
  const out = (href: string, icon: ReactNode, title: string, cap: string) => (
    <a href={href} target="_blank" rel="noreferrer" className="u-row u-more-row">
      <span className="u-row-ic">{icon}</span>
      <span className="u-row-main"><span className="u-row-t">{title}</span><span className="u-cap">{cap}</span></span>
      <span className="u-row-go" aria-hidden="true">↗</span>
    </a>
  );
  return (
    <>
      <nav className="u-tabbar" aria-label="Main">
        {tab("play", "/", "Play", <PlayIc />)}
        {tab("earn", "/earn", "Earn", <EarnIc />)}
        {tab("yours", "/yours", "Yours", <YoursIc />)}
        <button type="button" className="u-tab" aria-haspopup="dialog" aria-expanded={more} aria-current={at === "more" ? "page" : undefined} onClick={() => setMore(true)}>
          <span className="u-tab-ic"><MoreIc /></span>
          <span className="u-tab-l">More</span>
        </button>
      </nav>
      <Sheet open={more} title="More" onClose={() => setMore(false)}>
        <div className="u-more">
          <div className="u-card u-rows-out">
            {place("/cone", <ConeIc />, "The Cone", "Draw the next hour", true)}
            {place("/board", <BoardIc />, "Board", "Top callers this week")}
            {place("/how", <HowIc />, "How it works", "Two minutes to learn")}
            {SHOW_LISTED && place("/list", <ListIc />, "List a coin", "Give your holders a table")}
          </div>
          <div className="u-card u-rows-out">
            <button type="button" className="u-row u-more-row" role="switch" aria-checked={name === "night"} onClick={toggle}>
              <span className="u-row-ic">{name === "night" ? <MoonIc /> : <SunIc />}</span>
              <span className="u-row-main"><span className="u-row-t">Night mode</span><span className="u-cap">{name === "night" ? "On" : "Off"}</span></span>
              <span className="u-switch" aria-hidden="true" />
            </button>
          </div>
          <div className="u-card u-rows-out">
            {out("https://x.com/stookstreetxyz", <XIc />, "X", "News and results")}
            {out("https://t.me/StookStreet", <TgIc />, "Telegram", "Chat with players")}
          </div>
        </div>
      </Sheet>
    </>
  );
}
