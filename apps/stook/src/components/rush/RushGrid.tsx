// The Box Rush grid: closes across, ZEC price bands down. Each box shows the
// chance ZEC closes in it, and its colour gets stronger as the chance grows.
import type { CSSProperties } from "react";
import { stook } from "@sooth/sdk-solana";
import { pctText } from "../../lib/call";
import { nyWhen } from "../../lib/time";
import { touches, type RushGrid as Grid } from "../../lib/rushGrid";
import type { RushCol } from "../../hooks/useRush";

export interface ColView { col: RushCol; phase: "open" | "locked" | "waiting" | "settling" | "settled" | "void" | "soon"; leaving: boolean; result: "won" | "lost" | null }

const hm = (t: number) => nyWhen(t, { hour: "numeric", minute: "2-digit" }).replace(/\s?[AP]M$/, "");
const mmss = (s: number) => { const v = Math.max(0, Math.floor(s)); return `${Math.floor(v / 60)}:${String(v % 60).padStart(2, "0")}`; };

/** A price on the axis: whole dollars when the step is whole. */
export const axisPrice = (v: number, width: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: width >= 1 && Number.isInteger(width) ? 0 : 2, maximumFractionDigits: width >= 1 && Number.isInteger(width) ? 0 : 2 })}`;

export function RushGrid(p: { views: ColView[]; grid: Grid; now: number; price: number | null; soonest: number; pick: { col: number; row: number } | null; onPick: (col: number, row: number) => void }) {
  const { grid: g, views } = p;
  const N = g.rows.length;
  return (
    <div className="rush-grid" style={{ "--rows": N, "--cols": views.length } as CSSProperties} role="grid" aria-label="Boxes: closing time across, ZEC price down">
      <div className="rush-head" role="row">
        <div className="rush-axis-h" role="columnheader"><span>ZEC</span></div>
        {views.map((v, c) => <Head key={v.col.round.key} v={v} now={p.now} first={c === p.soonest} />)}
      </div>
      <div className="rush-body">
        <div className="rush-axis" aria-hidden="true">
          {g.rows.map((r, k) => (
            <div key={k} className="rush-ax">
              {k === 0 ? <em>above</em> : k === N - 1 ? <em>below</em> : null}
              {/* An edge under the live price tag is left out, so the two never overlap. */}
              {Number.isFinite(r.lo) && !(g.liveAt !== null && Math.abs((k + 1) / N - g.liveAt) < 0.45 / N) && <span className="rush-ax-edge">{axisPrice(r.lo, g.width)}</span>}
            </div>
          ))}
        </div>
        {views.map((v, c) => (
          <div key={v.col.round.key} className={`rush-col rush-${v.phase} ${v.leaving ? "rush-out" : ""}`} role="rowgroup">
            {g.rows.map((_, k) => {
              const box = g.cells[k]![c]!;
              const held = v.col.held.some((h) => touches(box, h.shape));
              const winner = v.phase === "settled" && v.col.round.settledBin !== null && !!box.bins && v.col.round.settledBin >= box.bins[0] && v.col.round.settledBin <= box.bins[1];
              const can = v.phase === "open" && !!box.shape;
              const on = p.pick?.col === c && p.pick.row === k;
              const label = !box.bins ? "No box here" : `${pctText(box.chance)} chance it closes ${k === 0 ? "above" : k === N - 1 ? "below" : "in"} this box${held ? ". You hold a call here" : ""}`;
              return (
                <button key={k} type="button" role="gridcell" className={`rush-box ${held ? "held" : ""} ${winner ? "win" : ""} ${on ? "on" : ""} ${!box.bins ? "none" : ""}`}
                  style={{ "--h": box.bins && v.phase !== "soon" ? box.heat.toFixed(3) : 0 } as CSSProperties}
                  disabled={!can} aria-label={label} onClick={() => p.onPick(c, k)}>
                  {box.bins && v.phase !== "soon" ? <>
                    <b>{pctText(box.chance)}</b>
                    {v.phase === "open" && box.chance > 0.001 && <small>{multText(1 / box.chance)}</small>}
                  </> : <i aria-hidden="true">·</i>}
                  {held && <span className="rush-you" aria-hidden="true">{winner ? "Won" : "You"}</span>}
                </button>
              );
            })}
          </div>
        ))}
        {g.liveAt !== null && p.price !== null && (
          <div className="rush-live" style={{ top: `${g.liveAt * 100}%` }} aria-label={`ZEC now ${axisPrice(p.price, 0.01)}`}>
            <span>{axisPrice(p.price, 0.01)}</span>
          </div>
        )}
      </div>
    </div>
  );
}

function Head({ v, now, first }: { v: ColView; now: number; first: boolean }) {
  const r = v.col.round;
  const sub = v.phase === "open" ? (first ? <b className="rush-count">{mmss(r.locksAt - now)}</b> : `locks ${Math.max(1, Math.ceil((r.locksAt - now) / 60))}m`)
    : v.phase === "locked" ? <>closes {mmss(r.settlesAt - now)}</>
    : v.phase === "waiting" ? "settling"
    : v.phase === "settling" ? "settling"
    : v.phase === "settled" ? (v.result === "won" ? <b className="up">Won</b> : v.result === "lost" ? <span className="down">Missed</span> : "closed")
    : v.phase === "void" ? "void"
    : "opens soon";
  return (
    <div className={`rush-h rush-h-${v.phase} ${first ? "first" : ""} ${v.leaving ? "rush-out" : ""}`} role="columnheader">
      <strong>{hm(r.settlesAt)}</strong>
      <span>{sub}</span>
    </div>
  );
}

/** "3.2×", "18×": about what a box pays per dollar, before the fee. */
export const multText = (v: number) => `${v >= 10 ? Math.round(v) : v.toFixed(1)}×`;

/** Whether one of your calls in a settled round paid. */
export const paid = (held: RushCol["held"], bin: number | null) => bin !== null && held.some((h) => stook.level(h.shape, bin) > 0);
