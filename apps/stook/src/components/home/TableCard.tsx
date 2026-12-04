// One table (coin), two games. Each table can be played two ways: Floors
// (call the day's 4 PM close) or The Cone (draw the next hour). Both choices
// sit side by side as equal buttons, each with its live state. A tap on the
// table itself opens a small chooser with the same two choices: a sheet from
// the bottom on a phone, a popover next to the table on a wide screen.
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { coinPath, type Coin } from "../../lib/coins";
import { CONE_TABLES, coneDrain, coneOpen, conePath, RUSH } from "../../lib/rush";
import { nyWhen } from "../../lib/time";
import { clock } from "./Hero";
import { closeDay, closeHour } from "./closeDay";
import { phaseOf, type StreetRound } from "./useStreet";

/** Where one game button goes, and what it says now. */
export interface Entry {
  to: string;
  /** "Floors: today's 4 PM close" */
  title: string;
  /** "3:12:09 left to call" */
  state: string;
  /** Taking calls right now. */
  live: boolean;
}

const hm = (t: number | bigint) => nyWhen(t, { hour: "numeric", minute: "2-digit" });
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** The Floors button for a table: its round's page and the time left to call. */
export function floorsEntry(coin: Coin, r: StreetRound | undefined, now: number): Entry {
  const phase = phaseOf(r, now);
  const l = r?.round?.ladder;
  const closesAt = l ? Number(l.settlesAt) : r?.closesAt ?? null;
  const title = closesAt ? `Floors: ${closeDay(closesAt, now)} ${closeHour(closesAt)} close` : "Floors: the 4 PM close";
  const to = r?.round ? `/m/${r.round.pubkey.toBase58()}` : `${coinPath(coin)}#calendar`;
  const state = phase === "live" ? `${clock(Number(l!.locksAt) - now)} left to call`
    : phase === "locked" ? `Calls closed. Bell at ${hm(l!.settlesAt)}`
    : phase === "opening" ? `Opens ${hm(l!.opensAt)}`
    : phase === "settled" ? "Landed. See where"
    : phase === "void" ? "No round today"
    : r?.series ? "Next round soon" : "Not open yet";
  return { to, title, state, live: phase === "live" };
}

/** The Cone button for a table, or null when the coin has no Cone table. */
export function coneEntry(symbol: string, now: number): Entry | null {
  const t = CONE_TABLES.find((x) => x.sym.toUpperCase() === symbol.toUpperCase());
  if (!t) return null;
  const o = coneOpen(t, now);
  const title = "The Cone: the next hour";
  if (!o.open) return { to: conePath(t), title, state: `Opens ${o.label}`, live: false };
  if (coneDrain(now)) return { to: conePath(t), title, state: "Daily reset", live: false };
  return { to: conePath(t), title, state: `Next result in ${mmss(RUSH.periodSecs - (now % RUSH.periodSecs))}`, live: true };
}

/** One game button: the game's name on top, its live state under it. */
export function GameButton({ kind, e, short, onPick }: { kind: "floors" | "cone"; e: Entry; short?: boolean; onPick?: () => void }) {
  const name = short ? e.title.split(":")[0] : e.title;
  return (
    <Link to={e.to} className={`gc-btn gc-${kind} ${e.live ? "gc-on" : ""}`} aria-label={`${e.title}. ${e.state}`} onClick={onPick}>
      <span className="gc-btn-k">{name}</span>
      <span className="gc-btn-s"><i aria-hidden="true" />{e.state}</span>
    </Link>
  );
}

/** The two choices side by side, for under a table. */
export function GameButtons({ floors, cone, short }: { floors: Entry; cone: Entry | null; short?: boolean }) {
  return (
    <div className={`gc-pair ${cone ? "" : "gc-pair-one"}`}>
      <GameButton kind="floors" e={floors} short={short} />
      {cone && <GameButton kind="cone" e={cone} short={short} />}
    </div>
  );
}

const phoneQuery = "(max-width: 640px)";
const isPhone = () => typeof window !== "undefined" && window.matchMedia(phoneQuery).matches;

/** The chooser: the same two choices, for a tap on the table itself. Esc or a
 *  tap outside closes it; Tab stays inside it while it is open. */
export function GameChooser({ anchor, name, sub, floors, cone, onClose }: { anchor: HTMLElement | null; name: string; sub?: ReactNode; floors: Entry; cone: Entry | null; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  const [phone] = useState(isPhone);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  // The parent re-renders every second (its clock): keep the latest close without re-running the effects.
  const close = useRef(onClose);
  close.current = onClose;

  // On a wide screen the popover sits under the table, or over it if there is no room below.
  useLayoutEffect(() => {
    if (phone || !anchor || !box.current) return;
    const r = anchor.getBoundingClientRect(), b = box.current.getBoundingClientRect();
    const left = Math.min(Math.max(16, r.left + r.width / 2 - b.width / 2), window.innerWidth - b.width - 16);
    const below = r.bottom + 8, above = r.top - b.height - 8;
    setPos({ left, top: below + b.height <= window.innerHeight - 16 || above < 16 ? Math.min(below, window.innerHeight - b.height - 16) : above });
  }, [phone, anchor]);

  // Focus the first game once the box can be seen (the popover is hidden until it is placed).
  const shown = phone || !!pos;
  useEffect(() => { if (shown) box.current?.querySelector<HTMLElement>(".gc-btn")?.focus(); }, [shown]);

  useEffect(() => {
    const el = box.current;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); close.current(); return; }
      if (e.key !== "Tab" || !el) return;
      const f = [...el.querySelectorAll<HTMLElement>("a[href], button:not([disabled])")];
      if (!f.length) return;
      const first = f[0]!, last = f[f.length - 1]!;
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    // A wide-screen popover follows nothing: a scroll or resize closes it.
    const away = () => { if (!phone) close.current(); };
    document.addEventListener("keydown", key);
    window.addEventListener("resize", away);
    window.addEventListener("scroll", away, { passive: true });
    return () => {
      document.removeEventListener("keydown", key);
      window.removeEventListener("resize", away);
      window.removeEventListener("scroll", away);
      anchor?.focus({ preventScroll: true });
    };
  }, [anchor, phone]);

  return createPortal(
    <div className={`gc-back ${phone ? "gc-back-sheet" : ""}`} onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={box} className={phone ? "gc-sheet" : "gc-pop"} role="dialog" aria-modal="true" aria-labelledby={id}
        style={phone ? undefined : pos ? { left: pos.left, top: pos.top } : { visibility: "hidden" }}>
        <div className="gc-choose-head">
          <div>
            <h3 id={id}>{name}</h3>
            {sub && <p>{sub}</p>}
          </div>
          <button className="gc-x" onClick={onClose} aria-label="Close">×</button>
        </div>
        <p className="gc-choose-q">How do you want to play?</p>
        <div className="gc-choose">
          <GameButton kind="floors" e={floors} onPick={onClose} />
          {cone && <GameButton kind="cone" e={cone} onPick={onClose} />}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** A table's own card (top of its coin page): the coin, then the tab row
 *  Floors | The Cone | Earn. Earn is the page you are on. */
export function TableCard({ coin, anchorName, floors, cone }: { coin: Coin; anchorName: string; floors: Entry; cone: Entry | null }) {
  const [open, setOpen] = useState(false);
  const body = useRef<HTMLButtonElement>(null);
  return (
    <section className="card gc" aria-label={`${coin.symbol} table`}>
      <button ref={body} className="gc-body" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-expanded={open}>
        <span className="gc-logos" aria-hidden="true"><img src={coin.anchor.logo} alt="" /><img src={coin.logo} alt="" /></span>
        <span className="gc-id"><b>{coin.symbol} table</b><span>Calls on {anchorName}, paid in {coin.symbol}</span></span>
        <span className="gc-go" aria-hidden="true">Play ›</span>
      </button>
      <nav className="gc-tabs" aria-label="This table">
        <GameButton kind="floors" e={floors} />
        {cone && <GameButton kind="cone" e={cone} />}
        <a href="#house" className="gc-btn gc-earn" aria-current="page">
          <span className="gc-btn-k">Earn</span>
          <span className="gc-btn-s"><i aria-hidden="true" />Back a house, keep 90% of fees</span>
        </a>
      </nav>
      {open && <GameChooser anchor={body.current} name={`${coin.symbol} table`} sub={`Calls on ${anchorName}`} floors={floors} cone={cone} onClose={() => setOpen(false)} />}
    </section>
  );
}
