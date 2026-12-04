// Box Rush: ZCAT's 15-minute rounds on ZEC, as one grid of boxes. Columns are
// the next four closes, rows are ZEC price bands. Tap a box to call it.
import { useCallback, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import "../web/rush.css";
import { useRush, type RushCol } from "../hooks/useRush";
import { RUSH } from "../lib/rush";
import { buildRushGrid } from "../lib/rushGrid";
import { RushGrid, axisPrice, paid, type ColView } from "../components/rush/RushGrid";
import { BoxSheet } from "../components/rush/BoxSheet";
import { RushHow } from "../components/rush/RushHow";
import { Title } from "../components/Title";

/** A just-closed round stays this long while it waits for its result. */
const SETTLING_SECS = 180;

export function Rush() {
  const data = useRush();
  const { now } = data;
  // When each closed round was first seen settled, so its result shows for a few seconds.
  const seen = useRef(new Map<string, number>());

  const views = useMemo<ColView[]>(() => {
    const out: ColView[] = [];
    for (const col of data.cols) {
      const r = col.round, onChain = !!col.ladder || !!col.mock;
      if (col.past) {
        const done = r.status === "settled" || r.status === "void";
        if (done && !seen.current.has(r.key)) seen.current.set(r.key, data.mock ? Math.max(r.settlesAt, now - RUSH.resultSecs + 2) : now);
        const since = now - (seen.current.get(r.key) ?? now);
        if (done && data.mock !== 2 && since >= RUSH.resultSecs) continue;
        if (!done && (r.status !== "open" || now - r.settlesAt > SETTLING_SECS)) continue;
        out.push({ col, phase: done ? r.status as "settled" | "void" : "settling", leaving: done && data.mock !== 2 && since >= RUSH.resultSecs - 1, result: r.status === "settled" && col.held.length ? (paid(col.held, r.settledBin) ? "won" : "lost") : null });
        continue;
      }
      const phase: ColView["phase"] = !onChain || r.status === "seeding" || r.p0 <= 0 ? "soon"
        : r.status === "open" ? (now < r.locksAt ? "open" : now < r.settlesAt ? "locked" : "waiting")
        : r.status === "settled" ? "settled" : r.status === "void" ? "void" : "soon";
      out.push({ col, phase, leaving: false, result: null });
    }
    return out;
  }, [data.cols, now, data.mock]);

  const price = data.price ?? views.find((v) => v.col.round.p0 > 0)?.col.round.p0 ?? null;
  const grid = useMemo(() => (price ? buildRushGrid({ rounds: views.map((v) => v.col.round), price, rows: 9 }) : null), [views, price]);
  const soonest = views.findIndex((v) => v.phase === "open");

  // The box picked, by round, so it stays on its round as columns move.
  const [pick, setPick] = useState<{ key: string; row: number } | null>(null);
  const pickCol = pick ? views.findIndex((v) => v.col.round.key === pick.key && v.phase === "open") : -1;
  const close = useCallback(() => setPick(null), []);
  const onPick = useCallback((c: number, row: number) => setPick({ key: views[c]!.col.round.key, row }), [views]);
  const box = grid && pick && pickCol >= 0 ? grid.cells[pick.row]?.[pickCol] ?? null : null;

  return (
    <div className="page rush wrap">
      <Title text="Box Rush" />
      <header className="rush-top">
        <div>
          <p className="kicker">ZCAT · every 15 minutes</p>
          <h1>Box Rush</h1>
          <p className="rush-lede">Where will ZEC close? Pick a box: a time and a price range. If ZEC closes in it, you win.</p>
        </div>
        {price !== null && data.state === "ready" && (
          <div className="rush-now" aria-live="off">
            <span className="label">ZEC now</span>
            <b className="num-m">{axisPrice(price, 0.01)}</b>
          </div>
        )}
      </header>
      {data.mock > 0 && <p className="rush-mock">Practice mode: made-up rounds and prices. Nothing is sent.</p>}

      <div className="rush-layout">
        <div className="rush-main">
          {data.state === "loading" ? <p className="rush-msg">Loading the rounds…</p>
            : data.state === "soon" || !grid ? <Soon />
            : <>
                <p className="rush-legend"><span>Closing time, New York</span><span>Chance it closes in the box · what it pays per $1</span></p>
                <RushGrid views={views} grid={grid} now={now} price={price} soonest={soonest} pick={pick && pickCol >= 0 ? { col: pickCol, row: pick.row } : null} onPick={onPick} />
                <p className="rush-foot">Each column locks {lockMin(views)} min before its close. <span className="rush-key"><i className="rush-key-you">You</i> your calls</span></p>
              </>}
        </div>
        <aside className="rush-side"><RushHow /></aside>
      </div>

      {box?.shape && pickCol >= 0 && <BoxSheet key={`${pick!.key}-${pick!.row}`} col={views[pickCol]!.col as RushCol} box={box} data={data} onClose={close} />}
    </div>
  );
}

/** Minutes between a round's lock and its close, from the first round on screen. */
const lockMin = (views: ColView[]) => { const r = views.find((v) => v.col.round.locksAt > 0)?.col.round; return r ? Math.round((r.settlesAt - r.locksAt) / 6) / 10 : 2.5; };

function Soon() {
  return (
    <div className="rush-soon card">
      <p className="kicker">Coming next</p>
      <h2>Box Rush opens soon</h2>
      <p>Rounds open every 15 minutes on ZEC, paid in ZCAT. Come back in a little while, or call today's close on the street.</p>
      <Link className="btn btn-sm" to="/">Go to the street</Link>
    </div>
  );
}
