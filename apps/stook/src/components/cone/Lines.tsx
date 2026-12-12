// "Your lines": the lines and calls you hold in the 15-minute rounds, what
// each point is worth now and what a hit pays. Sell a point, sell every open
// point at once, collect what settled, or show a line still in play on the chart.
// A done line stays here only, with its result and a link to its transaction.
import { useEffect, useState, type ReactNode } from "react";
import { hm, money, rangeShort } from "./model";
import { Loading } from "../ui";
import type { PointState, YourLine, YourPoint } from "./yours";
import { EXPLORER } from "../../lib/config";

const STATE: Record<PointState, string> = { open: "Open", locked: "Locked", waiting: "Waiting for price", hit: "Hit", miss: "Miss", void: "Void" };

export interface LinesProps {
  lines: YourLine[] | null;
  focused: string | null;
  usd(units: bigint): number | null;
  /** The line being sold, while its sale is out. */
  busy: string | null;
  onFocus(l: YourLine): void;
  onSell(l: YourLine, points: YourPoint[]): void;
  collect(l: YourLine): ReactNode;
  practice: boolean;
  /** One button for every settled point across your lines, when two or more lines have one. */
  collectAll?: ReactNode;
  /** Your combos on this pot, newest first: shown above the lines. */
  combos?: ReactNode;
}

export function YourLines(p: LinesProps) {
  const [open, setOpen] = useState<string | null>(null);
  const list = p.lines ?? [];
  // The line on the chart opens; otherwise the newest with a point still in play.
  const shown = open ?? p.focused ?? list.find((l) => l.settled < l.points.length)?.id ?? list[0]?.id ?? null;
  const usd = (u: bigint | null) => { if (u === null) return "…"; const v = p.usd(u); return v === null ? "…" : money(v); };
  return (
    <section className="cone-lines card" aria-labelledby="cone-lines-t">
      <div className="cone-card-head">
        <h2 id="cone-lines-t">Your lines</h2>
        {list.length > 0 && <span className="cone-lines-n">{list.length}</span>}
        {p.collectAll && <span style={{ marginLeft: "auto" }}>{p.collectAll}</span>}
      </div>
      {p.combos}
      {p.lines === null ? <Loading rows={2} />
        : !list.length ? (p.combos ? null : <p className="cone-empty">{p.practice ? "Lines you place in practice show here." : "No lines yet. Place one and it shows here, with what it is worth now."}</p>)
        : <ul className="cone-yl-list">
            {list.map((l) => (
              <Line key={l.id} l={l} expanded={shown === l.id} focused={p.focused === l.id} usd={usd} busy={p.busy}
                onToggle={() => { setOpen(shown === l.id ? "" : l.id); p.onFocus(l); }} onSell={(pts) => p.onSell(l, pts)} collect={p.collect(l)} practice={p.practice} />
            ))}
          </ul>}
    </section>
  );
}

function Line(p: { l: YourLine; expanded: boolean; focused: boolean; usd(u: bigint | null): string; busy: string | null; onToggle(): void; onSell(pts: YourPoint[]): void; collect: ReactNode; practice: boolean }) {
  const l = p.l, open = l.points.filter((x) => x.state === "open"), openWorth = open.reduce((a, x) => a + (x.value ?? 0n), 0n);
  const title = l.single ? `Single call · ${hm(l.points[0]!.settlesAt)}` : `Line from ${hm(l.placedAt!)}`;
  const status = l.settled === l.points.length ? `${l.points.filter((x) => x.state === "hit").length} of ${l.points.filter((x) => x.state !== "void").length} hit` : open.length ? `${open.length} open` : "In play";
  const selling = p.busy === l.id, done = l.settled === l.points.length, sig = p.practice ? null : l.sigs[0] ?? null;
  return (
    <li className={`cone-yl ${p.expanded ? "x" : ""} ${p.focused ? "on" : ""}`}>
      <button type="button" className="cone-yl-head" onClick={p.onToggle} aria-expanded={p.expanded} aria-label={`${title}. ${status}. Worth ${p.usd(l.worth)} now.${done ? "" : " Show it on the chart."}`}>
        <Spark l={l} />
        <span className="cone-yl-name">
          <b>{title}</b>
          <small>{status}{p.focused && !done ? " · on the chart" : ""}</small>
        </span>
        <span className="cone-yl-sum">
          <b>{p.usd(l.worth)}</b>
          <small>{done ? "to collect" : `best ${p.usd(l.best)}`}</small>
        </span>
      </button>
      {p.expanded && <>
        <ol className="cone-yl-pts">
          {l.points.map((x) => <Point key={x.pos} x={x} usd={p.usd} disabled={!!p.busy} onSell={() => p.onSell([x])} single={l.single} />)}
        </ol>
        <p className="cone-yl-total">
          <span>Worth now <b>{p.usd(l.worth)}</b></span>
          {l.settled < l.points.length && <span>{l.settled ? "If the rest hit" : l.points.length > 1 ? "If all hit" : "If it hits"} <b>{p.usd(l.best)}</b></span>}
        </p>
        {(open.length > 1 || l.settled > 0) && (
          <div className="cone-yl-acts">
            {open.length > 1 && <Confirm className="btn btn-sm" disabled={!!p.busy} onGo={() => p.onSell(open)} text={selling ? "Selling…" : `Sell ${open.length} open · ${p.usd(openWorth)}`} ask={`Sell all ${open.length} for ${p.usd(openWorth)}?`} />}
            {l.settled > 0 && p.collect}
          </div>
        )}
        {sig && <a className="cone-yl-tx" href={EXPLORER("tx", sig)} target="_blank" rel="noreferrer">See it on Solana Explorer ↗</a>}
      </>}
    </li>
  );
}

function Point(p: { x: YourPoint; usd(u: bigint | null): string; disabled: boolean; onSell(): void; single: boolean }) {
  const x = p.x;
  const right = x.state === "open" ? <><b>{p.usd(x.value)}</b><small>now · hit pays {p.usd(x.pays)}</small></>
    : x.state === "hit" ? <><b className="up">+{p.usd(x.owed)}</b><small>to collect</small></>
    : x.state === "miss" ? <><b className="down">{p.usd(0n)}</b><small>missed</small></>
    : x.state === "void" ? <><b>{p.usd(x.owed)}</b><small>spend back</small></>
    : <><b>{p.usd(x.pays)}</b><small>if it hits</small></>;
  return (
    <li className={`cone-yp s-${x.state}`}>
      <span className="cone-yp-t">{hm(x.settlesAt)}</span>
      <span className="cone-yp-r">
        <span className="cone-yp-range">{Number.isFinite(x.lo) || Number.isFinite(x.hi) ? rangeShort(x.lo, x.hi) : "…"}</span>
        <em>{STATE[x.state]}</em>
      </span>
      <span className="cone-yp-v">{right}</span>
      {x.state === "open"
        ? <Confirm className="cone-yp-sell" disabled={p.disabled || x.value === null} onGo={p.onSell} text="Sell" ask="Sure?" label={`Sell the ${hm(x.settlesAt)} point for ${p.usd(x.value)}`} />
        : <span className="cone-yp-sell-gap" aria-hidden="true" />}
    </li>
  );
}

/** A button that asks once: the first tap arms it for 4 s, the second sells. */
function Confirm(p: { className: string; disabled: boolean; text: string; ask: string; label?: string; onGo(): void }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => { if (!armed) return; const t = setTimeout(() => setArmed(false), 4000); return () => clearTimeout(t); }, [armed]);
  return (
    <button type="button" className={`${p.className} ${armed ? "armed" : ""}`} disabled={p.disabled} aria-label={armed ? `${p.ask} Tap again to confirm.` : p.label}
      onClick={() => { if (armed) { setArmed(false); p.onGo(); } else setArmed(true); }}>
      {armed ? p.ask : p.text}
    </button>
  );
}

/** The line's shape in 64 × 28: its start, then each point, coloured by what it did. */
function Spark({ l }: { l: YourLine }) {
  const W = 64, H = 28, pad = 4;
  const pts = [...(l.start ? [{ t: l.start.t, p: l.start.p, s: null as PointState | null }] : []), ...l.points.map((x) => ({ t: x.settlesAt, p: x.price, s: x.state }))];
  const bands = l.points.flatMap((x) => [x.lo, x.hi]).filter(Number.isFinite);
  const ps = [...pts.map((q) => q.p), ...bands];
  const lo = Math.min(...ps), hi = Math.max(...ps), t0 = Math.min(...pts.map((q) => q.t)), t1 = Math.max(...pts.map((q) => q.t));
  const X = (t: number) => (t1 > t0 ? pad + ((t - t0) / (t1 - t0)) * (W - pad * 2) : W / 2);
  const Y = (v: number) => (hi > lo ? pad + ((hi - v) / (hi - lo)) * (H - pad * 2) : H / 2);
  const d = pts.map((q, i) => `${i ? "L" : "M"}${X(q.t).toFixed(1)} ${Y(q.p).toFixed(1)}`).join(" ");
  return (
    <svg className="cone-spark" viewBox={`0 0 ${W} ${H}`} width={W} height={H} aria-hidden="true">
      {l.points.map((x) => Number.isFinite(x.lo) && Number.isFinite(x.hi) && <line key={`b${x.pos}`} className="b" x1={X(x.settlesAt)} x2={X(x.settlesAt)} y1={Y(x.hi)} y2={Y(x.lo)} />)}
      {pts.length > 1 && <path d={d} />}
      {pts.map((q, i) => <circle key={i} cx={X(q.t)} cy={Y(q.p)} r={q.s === null ? 1.6 : 2.6} className={q.s ?? "start"} />)}
    </svg>
  );
}
