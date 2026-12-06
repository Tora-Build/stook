// The trading floor: one card per coin. Each card holds the round table
// (the coin's price on its screen, an LED band with the coin's own quote),
// then the table's two games as rows: Floors and Cone. A tap on the table
// opens the same two choices. Traders stand round the rims and talk
// (public/floor-life.js); each table keeps one slot above its ring for one
// bubble, so bubbles never overlap. Over the tables, a board shows New York's
// clock.
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { coinPath, isDevnet, SHOW_LISTED } from "../../lib/coins";
import { useCoinQuotes } from "../../lib/usd";
import { nyWhen } from "../../lib/time";
import { LedRing } from "../LedRing";
import { Pill, type Tone } from "../ui/Pill";
import { IcChevron, IcCone, IcFloors, IcInfo, IcPlusCircle } from "../ui/icons";
import { clock } from "./Hero";
import { coneEntry, floorsEntry, GameChooser, type Entry } from "./TableCard";
import { fmtAnchor, fmtChange, phaseOf, useFeedQuote, type StreetRound } from "./useStreet";

type Said = Record<string, { price: number; change24h: number | null; dp: number; anchor: string }>;

/** "3 PM" or "9:30 AM", New York time. */
const hm = (t: number | bigint) => nyWhen(t, { hour: "numeric", minute: "2-digit" }).replace(":00", "");

export function FloorStage({ rounds, now, loading = false }: { rounds: StreetRound[]; now: number; loading?: boolean }) {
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
    <section className="hf" id="floor" aria-labelledby="hf-h">
      <div className="hf-head">
        <h2 id="hf-h">Pick a coin</h2>
        <p>Each coin has both games.</p>
      </div>
      <div className="hf-board">
        <span className="hf-cell"><i>NY</i><b>{ny}</b></span>
        <span className="hf-mid">STOOK STREET · THE FLOOR</span>
      </div>
      <div className="hf-posts" ref={posts}>
        {rounds.map((r) => <FloorTable key={r.coin.symbol} r={r} now={now} said={said} loading={loading} />)}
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
          <span className="hf-plays">tracks what?</span>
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

/** A row's caption and its pill. No pill while the chain is still read. */
type Pilled = { cap: string; tone: Tone; tag: string | null };

// Pill colors: gold means "live, you can call now". The rest are quiet.
// Green and red stay for up and down only.

/** The Floors row: a live countdown to when calls close, or the next step as a time. */
function floorsRow(r: StreetRound, now: number, loading: boolean): Pilled {
  if (loading) return { cap: "Loading", tone: "mute", tag: null };
  const l = r.round?.ladder;
  switch (phaseOf(r, now)) {
    case "live": return { cap: `Closes in ${clock(Number(l!.locksAt) - now)}`, tone: "taxi", tag: "Live" };
    case "locked": return { cap: `Bell at ${hm(l!.settlesAt)} NY`, tone: "mute", tag: "Locked" };
    case "opening": return { cap: `Opens ${hm(l!.opensAt)} NY`, tone: "mute", tag: "Soon" };
    case "settled": return { cap: "Landed. See where", tone: "mute", tag: "Done" };
    case "void": return { cap: "No round today", tone: "mute", tag: "Off" };
    default: return { cap: r.series ? "Next round soon" : "Not open yet", tone: "mute", tag: "Soon" };
  }
}

/** The Cone row: the same words as the Cone button ("Next result in 4:12"). */
function coneRow(e: Entry): Pilled {
  if (e.live) return { cap: e.state, tone: "taxi", tag: "Live" };
  // Closed: the caption already says when it opens, so no pill (it would cut the caption at 390 px).
  return { cap: e.state, tone: "mute", tag: null };
}
function GameRow({ name, kind, p, to }: { name: string; kind: "floors" | "cone"; p: Pilled; to: string }) {
  return (
    <Link className={`u-row hf-game hf-game-${kind}`} to={to} aria-label={`${name}. ${p.tag ? `${p.tag}. ` : ""}${p.cap}`}
      title={kind === "cone" ? "Cone: draw the next hour" : "Floors: pick where it closes today"}>
      <span className="u-row-ic hf-game-ic">{kind === "cone" ? <IcCone /> : <IcFloors />}</span>
      <span className="u-row-main"><span className="u-row-t">{name}</span><span className="u-cap">{p.cap}</span></span>
      {p.tag && <Pill tone={p.tone}>{p.tag}</Pill>}
      <span className="u-row-go" aria-hidden="true"><IcChevron size={20} /></span>
    </Link>
  );
}

function FloorTable({ r, now, said, loading }: { r: StreetRound; now: number; said: React.MutableRefObject<Said>; loading: boolean }) {
  const q = useFeedQuote(r);
  const cq = useCoinQuotes().data?.[r.coin.symbol];
  const c = r.coin, phase = phaseOf(r, now);
  const [open, setOpen] = useState(false);
  const body = useRef<HTMLButtonElement>(null);
  if (q) said.current[c.symbol] = { price: q.price, change24h: q.change24h ?? null, dp: r.anchor.dp, anchor: r.anchor.name };
  // Both ways in (the row and the chooser) open the coin's Floors page.
  const floors = { ...floorsEntry(c, r, now), to: `/floors?t=${encodeURIComponent(c.symbol)}` }, cone = coneEntry(c.symbol, now);
  const chg = typeof q?.change24h === "number" ? q.change24h : null;
  return (
    <div className={`hf-post ${phase === "live" ? "hf-live" : ""}`}>
      <Link className="u-icon hf-info" to={coinPath(c)} aria-label={`${c.symbol} coin page`}>
        <IcInfo />
      </Link>
      <div className="hf-say" aria-hidden="true" />
      <button ref={body} className="hf-table" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-expanded={open}
        aria-label={`${c.symbol} table, tracks ${r.anchor.symbol}${q ? ` at ${fmtAnchor(q.price, r.anchor.dp)}` : ""}. Pick a game.`}>
        <div className="hf-screen" data-coin={c.symbol}>
          <span className="hf-logos"><img src={c.anchor.logo} alt="" /><img src={c.logo} alt="" /></span>
          <span className="hf-sym">{c.symbol}</span>
          <span className="hf-plays">{r.anchor.symbol} now</span>
          <span className="hf-px num">{q ? fmtAnchor(q.price, r.anchor.dp) : "…"}</span>
          <span className={`hf-chg ${chg === null ? "" : chg >= 0 ? "up" : "down"}`}>{chg === null ? " " : `${fmtChange(chg, 1)} 24h`}</span>
        </div>
        <LedRing symbol={c.symbol} usd={cq?.usd} change={cq?.change24h} />
      </button>
      <div className="hf-games">
        <GameRow name="Floors" kind="floors" p={floorsRow(r, now, loading)} to={floors.to} />
        {cone && <GameRow name="Cone" kind="cone" p={coneRow(cone)} to={cone.to} />}
      </div>
      {open && <GameChooser anchor={body.current} name={`${c.symbol} table`} sub={`Tracks ${r.anchor.symbol}`} floors={floors} cone={cone} onClose={() => setOpen(false)} />}
    </div>
  );
}
