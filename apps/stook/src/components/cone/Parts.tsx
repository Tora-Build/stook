// The Cone's smaller pieces: the bot strip, the gate readout, the dock, the
// result, Ghost Race and how it works.
import { forwardRef, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ConnectWallet } from "../ConnectWallet";
import { Loading } from "../ui";
import { hm, mmss, money, multText, rangeText, ghostSoFar, type GhostLine, type LegResult } from "./model";
import type { SureName } from "./pathApi";

// ── bot ─────────────────────────────────────────────────────────────────────

export function Bot({ text }: { text: string }) {
  return (
    <div className="cone-bot" aria-live="polite">
      <svg className="cone-bot-face" viewBox="0 0 8 8" width="16" height="16" aria-hidden="true" shapeRendering="crispEdges">
        <rect x="1" y="1" width="6" height="5" className="b" /><rect x="2" y="2" width="1" height="1" className="e" /><rect x="5" y="2" width="1" height="1" className="e" />
        <rect x="3" y="4" width="2" height="1" className="e" /><rect x="3" y="0" width="2" height="1" className="b" /><rect x="2" y="6" width="1" height="2" className="b" /><rect x="5" y="6" width="1" height="2" className="b" />
      </svg>
      <span key={text} className="cone-bot-t">{text}</span>
    </div>
  );
}

// ── gate readout ────────────────────────────────────────────────────────────

export interface CellView {
  t: number;
  kind: "empty" | "closing" | "draft" | "out" | "small" | "open" | "locked" | "settling" | "late" | "hit" | "miss" | "void" | "soon";
  range: string | null;
  chance: number | null;
  mult: number | null;
  result: LegResult | null;
  countdown: string | null;
  /** A "soon" cell's reason, when the round will not come: closed hours, the daily reset, learning, paused. */
  why?: { mid: string; foot: string } | null;
  /** An empty cell a tap fills (a gate that opened after the stroke). */
  add?: boolean;
}

/** One cell per gate, in the chart's order. On a wide screen the page moves each cell under its gate (`--cx`). */
export const Readout = forwardRef<HTMLDivElement, { cells: CellView[]; selected: number | null; onSelect(i: number | null): void; onStep(i: number, d: number): void; onAdd?(i: number): void }>(function Readout(p, ref) {
  // Before a line exists every cell would read "draw here": show nothing, the chart says it.
  // A gate that is already closing holds no point either, so it counts as empty here.
  const idle = p.cells.length > 0 && p.cells.every((c) => (c.kind === "empty" && !c.add) || c.kind === "closing");
  if (idle) return <div className="cone-readout cone-readout-idle" ref={ref} aria-hidden="true" />;
  return (
    <div className="cone-readout" role="group" aria-label={`Your ${p.cells.length} points`} ref={ref}>
      {p.cells.map((c, i) => {
        const sel = p.selected === i && c.kind === "draft";
        return (
          <div key={c.t} className={`cone-cell k-${c.kind} ${sel ? "sel" : ""}`} data-t={c.t}>
            <button type="button" className="cone-cell-b" onClick={() => (c.add && p.onAdd ? p.onAdd(i) : p.onSelect(sel ? null : i))} disabled={c.kind !== "draft" && !(c.add && p.onAdd)} aria-pressed={c.kind === "draft" ? sel : undefined}
              aria-label={`${hm(c.t)} close. ${c.add ? "Tap to add a point here." : cellLabel(c)}`}>
              <span className="cone-cell-t"><span>{hm(c.t)}{glyph(c.kind)}</span>{!sel && <CellTag c={c} />}</span>
              {!sel && <CellBody c={c} />}
            </button>
            {sel && (
              <div className="cone-step">
                <button type="button" aria-label="One band lower" onClick={() => p.onStep(i, -1)}>−</button>
                <button type="button" aria-label="One band higher" onClick={() => p.onStep(i, 1)}>+</button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
});

const glyph = (k: CellView["kind"]) => k === "hit" ? <i className="g up" aria-hidden="true">✓</i> : k === "miss" ? <i className="g down" aria-hidden="true">✕</i> : k === "locked" || k === "out" || k === "closing" ? <svg className="g" viewBox="-5 -6 10 11" width="10" height="11" aria-hidden="true"><path d="M-3.5-0.5h7v5h-7zM-2-0.5v-2a2 2 0 0 1 4 0v2" fill="none" stroke="currentColor" strokeWidth="1.4" /></svg> : null;

function cellLabel(c: CellView): string {
  if (c.kind === "hit" && c.result?.closed) return `Hit. Closed ${money(c.result.closed)}.`;
  if (c.kind === "miss" && c.result?.closed) return `Miss. Closed ${money(c.result.closed)}.`;
  if (c.kind === "out") return "Locked. Not placed.";
  if (c.kind === "small") return "Too small to place. Spend more.";
  if (c.kind === "soon" && c.why) return `${c.why.mid}, ${c.why.foot}.`;
  if (c.kind === "closing") return "Closed. No call here.";
  if (c.kind === "void") return "Void. Spend back.";
  return c.range ? `${c.range}. ${c.chance !== null ? `${Math.round(c.chance * 100)}% chance.` : ""}` : "No point yet.";
}

/** Three rows in 64 px: a tag beside the time, a small line, a bold line. */
function cellRows(c: CellView): { tag: ReactNode; mid: ReactNode; foot: ReactNode; cls?: string } {
  const r = c.result;
  switch (c.kind) {
    case "out": return { tag: null, mid: "Locked", foot: <small>not placed</small> };
    case "small": return { tag: null, mid: "Too small", foot: <small>spend more</small> };
    // A result: the word sits in the tag row, the closing price has the middle row to itself.
    case "hit": return { tag: <em className="up">Hit</em>, mid: money(r?.closed ?? 0), foot: `+${money(r?.gainUsd ?? 0)}`, cls: "up" };
    case "miss": return { tag: <em className="down">Miss</em>, mid: money(r?.closed ?? 0), foot: r?.offUsd != null ? `${money(r.offUsd)} off` : "", cls: "down" };
    case "void": return { tag: <em>Void</em>, mid: "no result", foot: <small>spend back</small> };
    case "empty": return c.add ? { tag: null, mid: <span className="add">+ tap to add</span>, foot: null } : { tag: null, mid: <span className="dim">draw here</span>, foot: null };
    case "soon": return c.why ? { tag: null, mid: <span className="dim">{c.why.mid}</span>, foot: <small>{c.why.foot}</small> } : { tag: null, mid: <span className="dim">opens soon</span>, foot: null };
    case "closing": return { tag: null, mid: <span className="dim">Closed</span>, foot: <small>no call</small> };
    case "draft": return { tag: <em className="roll" key={String(c.chance)}>{c.chance !== null ? `${Math.round(c.chance * 100)}%` : ""}</em>, mid: c.range, foot: c.mult ? <span className="roll" key={c.mult.toFixed(1)}>pays {multText(c.mult)}</span> : " ", cls: "up" };
    default: return { tag: <em className={c.kind === "late" ? "down" : ""}>{c.kind === "open" ? "Placed" : c.kind === "locked" ? "Locked" : c.kind === "late" ? "Late" : "Settling"}</em>, mid: c.range, foot: c.countdown ?? " " };
  }
}

function CellBody({ c }: { c: CellView }) {
  const r = cellRows(c);
  return <>
    <span className="cone-cell-mid">{r.mid}</span>
    <b className={`cone-cell-foot ${r.cls ?? ""}`}>{r.foot}</b>
  </>;
}

const CellTag = ({ c }: { c: CellView }) => <span className="cone-cell-tag">{cellRows(c).tag}</span>;

// ── dock ─────────────────────────────────────────────────────────────────────

export const SURE_LABEL: Record<SureName, string> = { sure: "Sure", pretty: "Pretty sure", unsure: "Not sure" };

const DOCK_TITLE: Record<DockProps["mode"], string> = { empty: "New line", draft: "Your ticket", placed: "Line placed", result: "Result" };

export interface DockProps {
  mode: "empty" | "draft" | "placed" | "result";
  sure: SureName | "custom";
  sureMult: Record<SureName, number | null>;
  onSure(s: SureName): void;
  spend: number; spendMode: "per" | "total";
  onSpend(v: number): void; onSpendMode(m: "per" | "total"): void;
  spendDisabled(v: number): boolean;
  summary: string | null;
  button: { text: string; disabled: boolean; onClick?: () => void; connect?: boolean; tone?: "warn" };
  note: string | null;
  result: ReactNode;
  practice: boolean;
}

export function Dock(p: DockProps) {
  const [other, setOther] = useState(false);
  const open = p.mode === "draft" || p.mode === "result";
  // The page leaves room for the dock as it really is (its rows, when open, and its bar): measured, not guessed.
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current, page = el?.closest<HTMLElement>(".cone");
    const rows = el?.querySelector<HTMLElement>(".cone-dock-rows"), bar = el?.querySelector<HTMLElement>(".cone-dock-bar");
    if (!page || !rows || !bar) return;
    // The root gets it too, so the site footer under the page can clear the fixed bar.
    const root = document.documentElement;
    const set = () => { const h = `${Math.ceil((open ? rows.offsetHeight : 0) + bar.offsetHeight)}px`; page.style.setProperty("--dock-h", h); root.style.setProperty("--cone-dock-h", h); };
    set();
    const ro = new ResizeObserver(set);
    ro.observe(rows); ro.observe(bar);
    return () => { ro.disconnect(); root.style.removeProperty("--cone-dock-h"); };
  }, [open]);
  return (
    <div className={`cone-dock ${open ? "open" : ""} m-${p.mode}`} ref={box}>
      <div className="cone-card-head cone-dock-head">
        <h2>{DOCK_TITLE[p.mode]}</h2>
        {p.practice && <span className="cone-pill">Practice</span>}
      </div>
      <div className="cone-dock-rows" aria-hidden={!open}>
        {p.mode === "result" ? p.result : <>
          <div className="cone-dock-row">
            <span className="cone-dock-k">How sure</span>
            <div className="cone-seg" role="radiogroup" aria-label="How sure">
              {(["sure", "pretty", "unsure"] as const).map((s) => (
                <button key={s} type="button" role="radio" aria-checked={p.sure === s} className={p.sure === s ? "on" : ""} onClick={() => p.onSure(s)}>
                  <span>{SURE_LABEL[s]}</span>
                  <small>{p.sureMult[s] ? `about ${multText(p.sureMult[s]!)}` : " "}</small>
                </button>
              ))}
            </div>
          </div>
          <p className="cone-help">{p.sure === "custom" ? "Custom. " : ""}Narrow pays more. Wide hits more.</p>
          <div className="cone-dock-row cone-spend">
            <div className="cone-chips" role="radiogroup" aria-label="Spend">
              {[1, 5, 20].map((v) => (
                <button key={v} type="button" role="radio" aria-checked={p.spend === v && !other} className={p.spend === v && !other ? "on" : ""} disabled={p.spendDisabled(v)} onClick={() => { setOther(false); p.onSpend(v); }}>${v}</button>
              ))}
              {other
                ? <input className="cone-other" type="number" inputMode="decimal" min={1} step={1} aria-label="Spend in dollars, at least $1" autoFocus defaultValue={p.spend}
                    onChange={(e) => { const v = Number(e.target.value); if (Number.isFinite(v) && v > 0) p.onSpend(Math.max(1, v)); }}
                    onBlur={(e) => { const v = Number(e.target.value); if (!(v >= 1)) { e.target.value = "1"; p.onSpend(1); } }} />
                : <button type="button" className={![1, 5, 20].includes(p.spend) ? "on" : ""} onClick={() => setOther(true)}>Other</button>}
            </div>
            <div className="cone-toggle" role="radiogroup" aria-label="Spend is">
              {(["per", "total"] as const).map((m) => <button key={m} type="button" role="radio" aria-checked={p.spendMode === m} className={p.spendMode === m ? "on" : ""} onClick={() => p.onSpendMode(m)}>{m === "per" ? "per point" : "total"}</button>)}
            </div>
          </div>
          <p className="cone-sum">{p.summary ?? " "}<small>Each point pays on its own.</small></p>
        </>}
      </div>
      <div className="cone-dock-bar">
        {p.mode === "empty" && <p className="cone-dock-empty">Swipe from the white dot, through the gold cone. Your four points and their odds show here.</p>}
        {p.note && <p className="cone-note">{p.note}</p>}
        {p.mode === "empty" ? <p className="u-cap cone-dock-hint">{p.button.text}</p>
          : p.button.connect ? <div className="cone-connect"><ConnectWallet>{p.button.text}</ConnectWallet></div>
          : <button type="button" className={`btn btn-block cone-go ${p.button.tone === "warn" ? "warn" : ""} ${p.mode === "placed" || p.mode === "result" ? "btn-ghost" : ""}`} disabled={p.button.disabled} onClick={p.button.onClick}>{p.button.text}</button>}
      </div>
    </div>
  );
}

// ── result ───────────────────────────────────────────────────────────────────

export function ResultCard(p: { hits: number; of: number; payUsd: number; perfect: boolean; collected: boolean; collect: ReactNode; onWatch(): void; onRace(): void; canRace: boolean }) {
  return (
    <div className={`cone-result ${p.perfect ? "perfect" : ""}`}>
      <div className="cone-result-score">
        <b className="pix">{p.hits}/{p.of}</b>
        <span>{p.perfect ? "Perfect line" : p.hits ? `${p.hits} of ${p.of} hit` : `0 of ${p.of} hit`}{p.payUsd > 0 && !p.collected ? `. It pays ${money(p.payUsd)}.` : "."}</span>
      </div>
      <div className="cone-result-acts">
        {p.collect}
        <button type="button" className="btn btn-sm btn-ghost" onClick={p.onWatch}>Watch it back</button>
        {p.canRace && <button type="button" className="btn btn-sm btn-ghost" onClick={p.onRace}>Race the ghosts</button>}
      </div>
    </div>
  );
}

// ── ghost race ───────────────────────────────────────────────────────────────

export interface RaceYou { hits: number; marks: ("hit" | "miss" | "void" | "out" | null)[] }

export function GhostRace(p: { ghosts: GhostLine[] | null; practice: boolean; step: number; you: RaceYou | null; racing: boolean; onRaceThem(g: GhostLine): void; canDraw: boolean }) {
  const list = (p.ghosts ?? []).slice(0, 5);
  const rows = [
    // A ghost's marks show one close at a time, as the race reaches it: never its score before the race.
    ...list.map((g) => ({ id: g.id, you: false, tag: g.tag, size: g.size, marks: g.legs.map((l, k) => (k < p.step ? (l.void ? "void" : l.hit ? "hit" : l.hit === false ? "miss" : null) : null)), hits: ghostSoFar(g, p.step), width: g.widthBins, g })),
    ...(p.you ? [{ id: "you", you: true, tag: "You", size: null, marks: p.you.marks.map((m, k) => (k < p.step ? m : null)), hits: p.you.hits, width: 999, g: null }] : []),
  ].sort((a, b) => b.hits - a.hits || (a.you ? -1 : b.you ? 1 : a.width - b.width));
  // Rows slide to their new place (FLIP), unless motion is reduced.
  const box = useRef<HTMLOListElement>(null), last = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const now = new Map<string, number>();
    el.querySelectorAll<HTMLElement>("[data-id]").forEach((li) => {
      const id = li.dataset.id!, top = li.offsetTop, was = last.current.get(id);
      now.set(id, top);
      if (was !== undefined && was !== top && !still) li.animate([{ transform: `translateY(${was - top}px)` }, { transform: "none" }], { duration: 300, easing: "cubic-bezier(.2,.8,.2,1)" });
    });
    last.current = now;
  });
  const leader = rows.find((r) => !r.you)?.id;
  if (p.ghosts !== null && !list.length) return (
    <section className="cone-ghosts card" aria-labelledby="cone-ghosts-t">
      <div className="cone-card-head"><h2 id="cone-ghosts-t">Ghost Race</h2></div>
      <p className="cone-empty">No other lines this hour yet. Yours sets the pace.</p>
    </section>
  );
  return (
    <section className="cone-ghosts card" aria-labelledby="cone-ghosts-t">
      <div className="cone-card-head"><h2 id="cone-ghosts-t">Ghost Race</h2>{p.practice && <span className="cone-pill">Practice</span>}</div>
      <p className="cone-sub">{p.practice ? "Made-up lines from the past hour. Race one to copy its shape." : "The best lines of the past hour. Race one to copy its shape."}</p>
      {p.ghosts === null ? <Loading rows={3} />
        : <ol className="cone-ghost-list" ref={box}>
            {rows.map((r) => (
              <li key={r.id} data-id={r.id} className={`${r.you ? "you" : ""} ${r.id === leader && p.racing ? "lead" : ""}`}>
                <span className="cone-gtag pix">{r.tag}</span>
                {r.size && <span className="cone-gsize">{r.size}</span>}
                <span className="cone-gmarks" aria-label={p.step > 0 ? `${r.hits} hit so far` : "Not raced yet"}>
                  {[0, 1, 2, 3].map((k) => { const m = r.marks[k]; return <i key={k} className={m ?? "wait"} aria-hidden="true">{m === "hit" ? "✓" : m === "miss" ? "✕" : m === "void" || m === "out" ? "–" : r.you ? "" : "?"}</i>; })}
                </span>
                <b className="cone-gscore">{p.step > 0 ? r.hits : "?"}</b>
                {r.g && p.canDraw ? <button type="button" className="cone-race" onClick={() => p.onRaceThem(r.g!)} aria-label={`Race ${r.tag}: copy its shape onto the cone`}>Race</button> : <span className="cone-race-gap" aria-hidden="true" />}
              </li>
            ))}
          </ol>}
    </section>
  );
}

// ── how it works ─────────────────────────────────────────────────────────────

export function HowCone({ anchor, coin }: { anchor: string; coin: string }) {
  return (
    <details className="cone-how card">
      <summary><h2>How it works</h2></summary>
      <ol>
        <li>Read the cone. It is the crowd's forecast for {anchor}. The darker gold is where most money says the price will be.</li>
        <li>Draw one line. It crosses four points: the next four quarter-hour closes.</li>
        <li>Pick how sure you are. Narrow points pay more. Wide points hit more. One signature places all four.</li>
        <li>Each point pays on its own. Hit 2 of 4 and you collect for 2. Hit all 4 for a perfect line.</li>
      </ol>
      <p className="cone-fine">You pay in {coin}. Each point is its own call in its own round. A gate stops taking new points 90 s before its lock, and calls lock 2.5 min before each close. You can sell an open point any time before its lock. Rounds settle on the CoinGecko price of {anchor} posted on chain. Between the closes the cone is drawn smooth. Only the four points pay.</p>
    </details>
  );
}

export const countdownText = (s: number) => mmss(s);
export { rangeText };
