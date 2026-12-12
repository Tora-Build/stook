// The home page's header picture: the night city with one lit tower, one
// line on what the street is, the featured coin's price and clock, and one
// button to each game. Every number on it is read, not drawn.
import { useState } from "react";
import { Link } from "react-router-dom";
import { stook } from "@sooth/sdk-solana";
import { City, type CityLayout } from "../City";
import { nyAt, nyDate, nyWhen } from "../../lib/time";
import { fmtAnchor, fmtChange, phaseOf, useFeedQuote, type StreetRound } from "./useStreet";
import { CONE_TABLES, coneDrain, coneOpen, conePath, RUSH } from "../../lib/rush";
import { Pill } from "../ui/Pill";
import { DEVNET_LINE } from "../ConnectWallet";
import { isDevnet } from "../../lib/coins";

const FLOORS = 18, MID = 9, BAND: [number, number] = [7, 11];

/** H:MM:SS, or D d H h past a day. */
export function clock(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  if (s >= 86_400) return `${Math.floor(s / 86_400)}d ${Math.floor((s % 86_400) / 3600)}h`;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

/** The next 4 PM New York. */
export function nextBell(now: number): number {
  const [y, mo, d] = nyDate(now).split("-").map(Number) as [number, number, number];
  const today = nyAt(y, mo - 1, d, 16);
  return now < today ? today : nyAt(y, mo - 1, d + 1, 16);
}

export function Hero({ round, now }: { round: StreetRound | undefined; now: number }) {
  const [lay, setLay] = useState<CityLayout | null>(null);
  const q = useFeedQuote(round);
  const phase = phaseOf(round, now);
  const l = round?.round?.ladder;
  const a = round?.anchor;
  const bellAt = l ? Number(l.settlesAt) : round?.closesAt ?? nextBell(now);

  // The clock counts to the next thing that happens to this round.
  const [until, what] = phase === "live" ? [Number(l!.locksAt), "Calls close in"]
    : phase === "opening" ? [Number(l!.opensAt), "Calls open in"]
    : [bellAt, "Bell in"];
  // "The bell rings at 4 PM NY (1:00 AM your time)": the local time only when it differs.
  const nyBell = nyWhen(bellAt, { hour: "numeric", minute: "2-digit" }).replace(":00", "");
  const myBell = new Date(bellAt * 1000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const sameZone = new Date(bellAt * 1000).toLocaleTimeString("en-US", { timeZone: "America/New_York" }) === new Date(bellAt * 1000).toLocaleTimeString("en-US");
  const bellLine = `The bell rings at ${nyBell} NY${sameZone ? "" : ` (${myBell} your time)`}`;

  // The round's own floors, beside the lit tower: one floor is one band of
  // the round, the middle one holds the price now. Only while calls are open.
  const tags: { y: number; text: string; kind: "now" | "edge" }[] = [];
  if (phase === "live" && lay?.tower && l && l.p0 > 0n && q && a) {
    const sc = 10 ** l.p0Expo, raw = q.price / sc;
    let k = 32;
    try { k = stook.binFor(BigInt(Math.round(raw)), l.p0, l.stepBps); } catch { /* keep the middle */ }
    const at = (bin: number, edge: "lo" | "hi") => stook.binBounds(bin, l.p0, l.stepBps)[edge === "lo" ? 0 : 1] * sc;
    const fy = (f: number) => lay.tower!.floorTop(f);
    const hiBin = k + (MID - BAND[0]), loBin = k - (BAND[1] - MID);
    if (hiBin < 63) tags.push({ y: fy(BAND[0]), text: fmtAnchor(at(hiBin, "hi"), a.dp), kind: "edge" });
    if (loBin > 0) tags.push({ y: fy(BAND[1] + 1), text: fmtAnchor(at(loBin, "lo"), a.dp), kind: "edge" });
  }

  const cone = coneCard(round?.coin.symbol, now);

  return (
    <section className="home-hero">
      <City className="home-city" fade="left" px={4} place={{ exchange: 0.83, bull: 0.53, cart: 0.95, sign: 0.47 }}
        tower={{ x: 0.62, w: 150, h: 540, floors: FLOORS, band: phase === "live" ? BAND : null }} onLayout={setLay}>
        {lay && lay.tower && (
          <div className="home-tower" aria-hidden="true">
            <img className="home-tower-coin" src="/logos/stook.png" alt="" style={{ left: lay.tower.left + lay.tower.width / 2, top: lay.tower.top - 52 }} />
            {tags.map((t) => lay.tower && (
              <span key={t.kind + t.text} className={`home-tag home-tag-${t.kind}`}
                style={t.kind === "now" ? { right: lay.width - lay.tower.left + 24, top: t.y } : { left: lay.tower.left + lay.tower.width + 32, top: t.y }}>{t.text}</span>
            ))}
          </div>
        )}
      </City>
      <div className="home-hero-in wrap">
        {round && a ? (
          <div className="home-today">
            <img src={round.coin.logo} alt="" />
            <span>{round.coin.symbol}</span>
            <span className="home-today-on">· tracks {a.symbol}</span>
            {phase === "live" && <span className="home-live">Live</span>}
            {phase === "locked" && <span className="home-locked">Locked</span>}
          </div>
        ) : <div className="home-today"><img src="/stook-coin.svg" alt="" /><span>Stook Street</span></div>}
        <h1 className="home-h1">Call where a price goes.</h1>
        <p className="home-sub">Two games. Same live price. Pick one.</p>
        {isDevnet && <p className="home-devnet"><i aria-hidden="true" />{DEVNET_LINE}</p>}
        {q && a ? (
          <div className="home-now">
            <span className="home-cd-k">{a.symbol} now</span>
            <div className="home-price num">{fmtAnchor(q.price, a.dp)}
              {typeof q.change24h === "number" && <small className={q.change24h >= 0 ? "up" : "down"}>{fmtChange(q.change24h, 1)} 24h</small>}
            </div>
          </div>
        ) : round && a ? (
          <div className="home-now">
            <span className="home-cd-k">{a.symbol} now</span>
            <div className="home-price home-price-wait">…</div>
          </div>
        ) : null}
        <div className="home-games">
          <GameCard kind="floors" name="Floors" line="Pick where the price closes today."
            live={phase === "live"} k={what} count={clock(until - now)} cap={bellLine}
            to={round ? `/floors?t=${encodeURIComponent(round.coin.symbol)}` : "/floors"} cta="Play Floors" />
          <GameCard kind="cone" name="Cone" line="Draw where the price goes in the next hour."
            live={cone.live} k={cone.k} count={cone.count} cap={cone.cap} to={cone.to} cta={cone.cta} />
        </div>
      </div>
    </section>
  );
}

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** The Cone card's state: the featured coin's table if it is open, else the
 *  first open table, else a practice line until one opens. */
function coneCard(sym: string | undefined, now: number) {
  const mine = CONE_TABLES.find((t) => !!sym && t.sym.toUpperCase() === sym.toUpperCase());
  const open = [mine, ...CONE_TABLES].find((t) => t && coneOpen(t, now).open);
  const cap = "One swipe makes 4 calls, 15 minutes apart.";
  if (open && !coneDrain(now)) {
    return { live: true, k: `${open.sym} · next result in`, count: mmss(RUSH.periodSecs - (now % RUSH.periodSecs)), cap, to: conePath(open), cta: "Draw the Cone" };
  }
  const t = mine ?? CONE_TABLES[0]!, o = coneOpen(t, now), d = coneDrain(now);
  const [k, count] = open && d ? ["Back in", mmss(d.until - now)] : !o.open ? ["Opens", `${o.label} NY`] : ["Back in", "a minute"];
  return { live: false, k, count, cap: "Try a free practice line now.", to: conePath(t, { practice: "1" }), cta: "Practice the Cone" };
}

/** One game, as an equal card: a small picture, one line on how it works, its live clock and one button. */
function GameCard({ kind, name, line, live, k, count, cap, to, cta }: {
  kind: "floors" | "cone"; name: string; line: string; live: boolean; k: string; count: string; cap: string; to: string; cta: string;
}) {
  return (
    <article className={`home-game home-game-${kind}`} aria-label={name}>
      <div className="home-game-top">
        {kind === "floors" ? <FloorsMark /> : <ConeMark />}
        <h2>{name}</h2>
        {live && <Pill tone="taxi">Live</Pill>}
      </div>
      <p className="home-game-line">{line}</p>
      <div className="home-cd home-game-stat" role="timer" aria-label={`${k} ${count}. ${cap}`}>
        <span className="home-cd-k">{k}</span>
        <span className="count num">{count}</span>
        <span className="u-cap">{cap}</span>
      </div>
      <Link className="u-btn home-game-go" to={to}>{cta}</Link>
    </article>
  );
}

/** A tiny tower: a few floors, the lit one is your pick. */
function FloorsMark() {
  return (
    <svg className="home-mark" viewBox="0 0 16 16" shapeRendering="crispEdges" aria-hidden="true">
      <rect x="3" y="1" width="10" height="15" fill="#1d2d50" />
      {[3, 6, 9, 12].map((y) => <rect key={y} x="5" y={y} width="6" height="2" fill={y === 6 ? "#ffc629" : "#3b5180"} />)}
    </svg>
  );
}

/** A tiny cone: the fan of where the price may go, and a drawn line through it. */
function ConeMark() {
  return (
    <svg className="home-mark" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 8 L15 2 L15 14 Z" fill="#62d0ff" opacity=".22" />
      <path d="M2 8 L15 5 L15 11 Z" fill="#62d0ff" opacity=".4" />
      <path d="M2 8 C5 7 6 10 9 8.5 S13 6 15 7" fill="none" stroke="#ffc629" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}
