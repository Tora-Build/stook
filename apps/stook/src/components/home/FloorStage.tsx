// The trading floor: one round table per coin. Traders stand round the rim
// and talk (public/floor-life.js). An LED band turns with the coin's own
// price. Over the tables, a board shows New York's clock and the bell. Under
// each table sit its two games, Floors and The Cone, as equal buttons. A tap
// on the table opens the same two choices.
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { coinPath, isDevnet } from "../../lib/coins";
import { useCoinQuotes } from "../../lib/usd";
import { LedRing } from "../LedRing";
import { clock, nextBell } from "./Hero";
import { coneEntry, floorsEntry, GameButtons, GameChooser } from "./TableCard";
import { fmtAnchor, fmtChange, phaseOf, useFeedQuote, type StreetRound } from "./useStreet";

type Said = Record<string, { price: number; change24h: number | null; dp: number; anchor: string }>;

export function FloorStage({ rounds, now }: { rounds: StreetRound[]; now: number }) {
  const posts = useRef<HTMLDivElement>(null);
  const said = useRef<Said>({});
  useEffect(() => {
    let unmount: (() => void) | undefined, cancelled = false;
    const go = () => {
      const w = window as unknown as { StookFloor?: { mount: (el: HTMLElement, o: unknown) => () => void } };
      if (cancelled || !w.StookFloor || !posts.current) return;
      unmount = w.StookFloor.mount(posts.current, {
        tables: () => [...posts.current!.querySelectorAll<HTMLElement>("[data-coin]")].map((el) => ({ el, coin: el.dataset.coin })),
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
      <div className="hf-board" role="timer">
        <span className="hf-cell"><i>NY</i><b>{ny}</b></span>
        <span className="hf-mid">STOOK STREET · THE FLOOR</span>
        <span className="hf-cell hf-cell-r"><i>4 PM bell in</i><b>{clock(nextBell(now) - now)}</b></span>
      </div>
      <div className="hf-posts" ref={posts}>
        {rounds.map((r) => <FloorTable key={r.coin.symbol} r={r} now={now} said={said} />)}
        {!isDevnet && <NextTable />}
      </div>
      <p className="hf-note">The traders here are made up, for fun. Their talk is not real play or advice.</p>
    </section>
  );
}

/** The empty table: what comes next, and the way to it. */
function NextTable() {
  return (
    <div className="hf-post hf-post-next">
      <Link to="/list" className="hf-table" title="List your coin on Stook Street">
        <div className="hf-screen" data-coin="NEXT">
          <span className="hf-next-plus pix" aria-hidden="true">+</span>
          <span className="hf-sym">YOUR COIN</span>
          <span className="hf-plays">plays what?</span>
        </div>
        <LedRing symbol="NEXT" usd={undefined} change={undefined} />
      </Link>
      <div className="hf-foot">
        <span className="tag2">Empty seat</span>
        <Link className="btn btn-sm btn-ghost" to="/list">List a coin</Link>
      </div>
    </div>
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
  return (
    <div className={`hf-post ${phase === "live" ? "hf-live" : ""}`}>
      <button ref={body} className="hf-table" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-expanded={open}
        aria-label={`${c.symbol} table, calls on ${r.anchor.name}. Pick a game.`}>
        <div className="hf-screen" data-coin={c.symbol}>
          <span className="hf-logos"><img src={c.anchor.logo} alt="" /><img src={c.logo} alt="" /></span>
          <span className="hf-sym">{c.symbol}</span>
          <span className="hf-plays">plays {r.anchor.name}</span>
          <span className="hf-px num">{q ? fmtAnchor(q.price, r.anchor.dp) : "…"}</span>
          <span className={`hf-chg ${typeof q?.change24h === "number" ? (q.change24h >= 0 ? "up" : "down") : ""}`}>{typeof q?.change24h === "number" ? fmtChange(q.change24h) : " "}</span>
        </div>
        <LedRing symbol={c.symbol} usd={cq?.usd} change={cq?.change24h} />
      </button>
      <GameButtons floors={floors} cone={cone} short />
      <Link className="hf-coin" to={coinPath(c)}>{c.symbol} coin page <span aria-hidden="true">›</span></Link>
      {open && <GameChooser anchor={body.current} name={`${c.symbol} table`} sub={`Calls on ${r.anchor.name}`} floors={floors} cone={cone} onClose={() => setOpen(false)} />}
    </div>
  );
}
