// The trading floor: one card per coin. Each card holds the round table
// (the coin's price on its screen, an LED band with the coin's own quote),
// then the table's two games as rows: Floors and The Cone. A tap on the table
// opens the same two choices. Traders stand round the rims and talk
// (public/floor-life.js); each table keeps one slot above its ring for one
// bubble, so bubbles never overlap. Over the tables, a board shows New York's
// clock. The one countdown on the page is in the hero.
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { coinPath, isDevnet, SHOW_LISTED } from "../../lib/coins";
import { useCoinQuotes } from "../../lib/usd";
import { CONE_TABLES, coneDrain, coneOpen, RUSH } from "../../lib/rush";
import { nyWhen } from "../../lib/time";
import { LedRing } from "../LedRing";
import { Pill, type Tone } from "../ui/Pill";
import { IcChevron, IcCone, IcFloors, IcInfo, IcPlusCircle } from "../ui/icons";
import { coneEntry, floorsEntry, GameChooser } from "./TableCard";
import { fmtAnchor, fmtChange, phaseOf, useFeedQuote, type StreetRound } from "./useStreet";

type Said = Record<string, { price: number; change24h: number | null; dp: number; anchor: string }>;

const hm = (t: number | bigint) => nyWhen(t, { hour: "numeric", minute: "2-digit" });

export function FloorStage({ rounds, now }: { rounds: StreetRound[]; now: number }) {
  const posts = useRef<HTMLDivElement>(null);
  const said = useRef<Said>({});
  useEffect(() => {
    let unmount: (() => void) | undefined, cancelled = false;
    const go = () => {
      const w = window as unknown as { StookFloor?: { mount: (el: HTMLElement, o: unknown) => () => void } };
      if (cancelled || !w.StookFloor || !posts.current) return;
      unmount = w.StookFloor.mount(posts.current, {
        tables: () => [...posts.current!.querySelectorAll<HTMLElement>("[data-coin]")].map((el) => ({
          el, coin: el.dataset.coin, say: el.closest(".hf-post")?.querySelector<HTMLElement>(".hf-say") ?? null,
        })),
        data: () => said.current,
      });
    };
    if ((window as unknown as { StookFloor?: unknown }).StookFloor) go();
    else { const sc = document.createElement("script"); sc.src = "/floor-life.js"; sc.onload = go; document.head.appendChild(sc); }
    return () => { cancelled = true; unmount?.(); };
  }, []);
  const ny = new Date(now * 1000).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour12: false });
  return (
    <section className="hf" id="floor" aria-label="The trading floor">
      <div className="hf-board">
        <span className="hf-cell"><i>NY</i><b>{ny}</b></span>
        <span className="hf-mid">STOOK STREET · THE FLOOR</span>
      </div>
      <div className="hf-posts" ref={posts}>
        {rounds.map((r) => <FloorTable key={r.coin.symbol} r={r} now={now} said={said} />)}
        {SHOW_LISTED && !isDevnet && <NextTable />}
      </div>
      <p className="hf-note">The traders here are made up, for fun. What they say is not real play or advice.</p>
    </section>
  );
}

/** The empty table: what comes next, and the way to it. Only when listing is on. */
function NextTable() {
  return (
    <div className="hf-post hf-post-next">
      <div className="hf-say" aria-hidden="true" />
      <Link to="/list" className="hf-table" aria-label="Empty seat. List your coin on Stook Street.">
        <div className="hf-screen" data-coin="NEXT">
          <span className="hf-next-plus pix" aria-hidden="true">+</span>
          <span className="hf-sym">YOUR COIN</span>
          <span className="hf-plays">plays what?</span>
        </div>
        <LedRing symbol="NEXT" usd={undefined} change={undefined} />
      </Link>
      <div className="hf-games">
        <Link className="u-row hf-game" to="/list">
          <span className="u-row-ic hf-game-ic"><IcPlusCircle /></span>
          <span className="u-row-main"><span className="u-row-t">Empty seat</span><span className="u-cap">Your coin could sit here</span></span>
          <span className="u-row-v hf-game-v">List a coin</span>
          <span className="u-row-go" aria-hidden="true"><IcChevron size={20} /></span>
        </Link>
      </div>
    </div>
  );
}

type Pilled = { cap: string; tone: Tone; tag: string };

// Pill colors: blue is the Cone, white is a live Floors round, the rest are quiet.
// Green and red stay for up and down only.

/** The Floors row: when calls close, as a time (the page has one countdown, in the hero). */
function floorsRow(r: StreetRound, now: number): Pilled {
  const l = r.round?.ladder;
  switch (phaseOf(r, now)) {
    case "live": return { cap: `Calls close ${hm(l!.locksAt)} NY`, tone: "live", tag: "Live" };
    case "locked": return { cap: `Bell at ${hm(l!.settlesAt)} NY`, tone: "mute", tag: "Locked" };
    case "opening": return { cap: `Opens ${hm(l!.opensAt)} NY`, tone: "mute", tag: "Soon" };
    case "settled": return { cap: "Landed. See where", tone: "mute", tag: "Done" };
    case "void": return { cap: "No round today", tone: "mute", tag: "Off" };
    default: return { cap: r.series ? "Next round soon" : "Not open yet", tone: "mute", tag: "Soon" };
  }
}

/** The Cone row: the next round's start time, or when it opens. */
function coneRow(symbol: string, now: number): Pilled | null {
  const t = CONE_TABLES.find((x) => x.sym.toUpperCase() === symbol.toUpperCase());
  if (!t) return null;
  const o = coneOpen(t, now);
  if (!o.open) return { cap: `Opens ${o.label} NY`, tone: "mute", tag: "Closed" };
  if (coneDrain(now)) return { cap: "Daily reset, back soon", tone: "mute", tag: "Reset" };
  return { cap: `Next round ${hm(now - (now % RUSH.periodSecs) + RUSH.periodSecs)} NY`, tone: "now", tag: "Live" };
}

function GameRow({ name, kind, p, to }: { name: string; kind: "floors" | "cone"; p: Pilled; to: string }) {
  return (
    <Link className={`u-row hf-game hf-game-${kind}`} to={to} aria-label={`${name}. ${p.tag}. ${p.cap}`}>
      <span className="u-row-ic hf-game-ic">{kind === "cone" ? <IcCone /> : <IcFloors />}</span>
      <span className="u-row-main"><span className="u-row-t">{name}</span><span className="u-cap">{p.cap}</span></span>
      <Pill tone={p.tone}>{p.tag}</Pill>
      <span className="u-row-go" aria-hidden="true"><IcChevron size={20} /></span>
    </Link>
  );
}

function FloorTable({ r, now, said }: { r: StreetRound; now: number; said: React.MutableRefObject<Said> }) {
  const q = useFeedQuote(r);
  const cq = useCoinQuotes().data?.[r.coin.symbol];
  const c = r.coin, phase = phaseOf(r, now);
  const [open, setOpen] = useState(false);
  const body = useRef<HTMLButtonElement>(null);
  if (q) said.current[c.symbol] = { price: q.price, change24h: q.change24h ?? null, dp: r.anchor.dp, anchor: r.anchor.name };
  const floors = floorsEntry(c, r, now), cone = coneEntry(c.symbol, now);
  const cRow = coneRow(c.symbol, now);
  const chg = typeof q?.change24h === "number" ? q.change24h : null;
  return (
    <div className={`hf-post ${phase === "live" ? "hf-live" : ""}`}>
      <Link className="u-icon hf-info" to={coinPath(c)} aria-label={`${c.symbol} coin page`}>
        <IcInfo />
      </Link>
      <div className="hf-say" aria-hidden="true" />
      <button ref={body} className="hf-table" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-expanded={open}
        aria-label={`${c.symbol} table, calls on ${r.anchor.name}${q ? ` at ${fmtAnchor(q.price, r.anchor.dp)}` : ""}. Pick a game.`}>
        <div className="hf-screen" data-coin={c.symbol}>
          <span className="hf-logos"><img src={c.anchor.logo} alt="" /><img src={c.logo} alt="" /></span>
          <span className="hf-sym">{c.symbol}</span>
          <span className="hf-plays">plays {r.anchor.name}</span>
          <span className="hf-px num">{q ? fmtAnchor(q.price, r.anchor.dp) : "…"}</span>
          <span className={`hf-chg ${chg === null ? "" : chg >= 0 ? "up" : "down"}`}>{chg === null ? " " : fmtChange(chg)}</span>
        </div>
        <LedRing symbol={c.symbol} usd={cq?.usd} change={cq?.change24h} />
      </button>
      <div className="hf-games">
        <GameRow name="Floors" kind="floors" p={floorsRow(r, now)} to={floors.to} />
        {cone && cRow && <GameRow name="The Cone" kind="cone" p={cRow} to={cone.to} />}
      </div>
      {open && <GameChooser anchor={body.current} name={`${c.symbol} table`} sub={`Calls on ${r.anchor.name}`} floors={floors} cone={cone} onClose={() => setOpen(false)} />}
    </div>
  );
}
