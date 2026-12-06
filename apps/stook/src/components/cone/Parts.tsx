// The Cone's smaller pieces: the bot strip, the gate readout, the dock, the
// place sheet, the result, Ghost Race and how it works.
import { forwardRef, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ConnectWallet } from "../ConnectWallet";
import { Loading, Seg, Sheet } from "../ui";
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
  if (c.kind === "closing") return "Locked. No call here.";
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
    case "closing": return { tag: null, mid: <span className="dim">Locked</span>, foot: <small>no call</small> };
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

export interface GoButtonProps { text: string; disabled: boolean; onClick?: () => void; connect?: boolean; tone?: "warn" }

export interface DockProps {
  mode: "empty" | "draft" | "placed" | "result";
  /** A short line over the button: "4 calls · pays up to $11.60". */
  summary: string | null;
  /** The small control that opens the amount sheet. */
  amount: { value: string; onOpen(): void } | null;
  button: GoButtonProps;
  note: string | null;
  result: ReactNode;
  practice: boolean;
  /** Combo mode, short: "All 4 must hit. Pays about 2.6x." Null hides it. */
  combo?: string | null;
  /** The Normal | Combo switch. Absent: no switch (combos are off here). */
  bet?: ModeSwitchProps | null;
  /** Practice link for a visitor with no wallet, shown under the connect button. */
  tryHref?: string | null;
  /** The empty dock's line, when it should say more than how to draw. */
  emptyText?: string | null;
}

export type BetMode = "normal" | "combo";
export interface ModeSwitchProps { value: BetMode; onChange(m: BetMode): void }

const MODE_HELP: Record<BetMode, string> = { normal: "Normal: each point pays on its own.", combo: "Combo: one stake. All points must hit." };

/** Normal or Combo, with one line that says what the choice means. */
export function ModeSwitch(p: ModeSwitchProps & { compact?: boolean }) {
  return (
    <div className={`cone-mode ${p.compact ? "compact" : ""}`}>
      <Seg wide label="How the line pays" value={p.value} onChange={p.onChange} options={[{ id: "normal", label: "Normal" }, { id: "combo", label: "Combo" }]} />
      <p className="u-cap cone-mode-help">{MODE_HELP[p.value]}</p>
    </div>
  );
}

/** The one gold button: place, connect, or a quiet ghost after a line is placed. */
function GoButton({ b, ghost, tryHref }: { b: GoButtonProps; ghost?: boolean; tryHref?: string | null }) {
  if (b.connect) return <>
    <div className="cone-connect"><ConnectWallet>{b.text}</ConnectWallet></div>
    {tryHref && <Link className="cone-try" to={tryHref}>No wallet? Try it first</Link>}
  </>;
  return <button type="button" className={`btn btn-block cone-go ${b.tone === "warn" ? "warn" : ""} ${ghost ? "btn-ghost" : ""}`} disabled={b.disabled} onClick={b.onClick}>{b.text}</button>;
}

export function Dock(p: DockProps) {
  // Only the result opens rows over the bar now. The amount lives in its own sheet.
  const open = p.mode === "result";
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
      <div className="cone-dock-rows" aria-hidden={!open}>{open ? p.result : null}</div>
      <div className="cone-dock-bar">
        {p.mode === "empty" && <p className="cone-dock-empty">{p.emptyText ?? "Drag from the white dot through the gold cone. Up to four points and their odds show here."}</p>}
        {p.mode === "draft" && (
          <div className="cone-dock-line">
            <span className="cone-dock-sum">{p.summary ?? " "}</span>
            {p.amount && (
              <button type="button" className="cone-amt" onClick={p.amount.onOpen} aria-haspopup="dialog">
                <small>Amount</small><b>{p.amount.value}</b>
                <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M4 2.5L7.5 6 4 9.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </button>
            )}
          </div>
        )}
        {p.mode === "draft" && p.bet && <ModeSwitch compact {...p.bet} />}
        {p.mode === "draft" && p.combo && <p className="cone-dock-combo">{p.combo}</p>}
        {p.note && <p className="cone-note">{p.note}</p>}
        {p.mode === "empty" ? <p className="u-cap cone-dock-hint">{p.button.text}</p> : <GoButton b={p.button} ghost={p.mode === "placed" || p.mode === "result"} tryHref={p.tryHref} />}
      </div>
    </div>
  );
}

// ── place sheet ──────────────────────────────────────────────────────────────

/** One call of the line, as the sheet lists it. */
export interface CallRow { t: number; range: string; chance: number; cost: string | null; pays: string | null; out?: string }

export interface PlaceSheetProps {
  open: boolean; onClose(): void;
  sure: SureName | "custom";
  sureMult: Record<SureName, number | null>;
  onSure(s: SureName): void;
  spend: number; spendMode: "per" | "total";
  onSpend(v: number): void; onSpendMode(m: "per" | "total"): void;
  spendDisabled(v: number): boolean;
  /** The most the wallet can spend, in whole dollars. Null: not known, so no Max. */
  max: number | null;
  calls: CallRow[];
  /** "These rounds are small…", when a round takes less than asked. */
  small: string | null;
  total: { pay: string; upTo: string | null } | null;
  note: string | null;
  button: GoButtonProps;
  /** The Normal | Combo switch. Absent: no switch (combos are off here). */
  bet?: ModeSwitchProps | null;
  /** Combo mode: what the combo pays, or why it will not go. */
  combo?: ComboView | null;
  /** The price the rounds settle on: "ZEC". */
  anchor: string;
  /** Practice link for a visitor with no wallet, shown under the connect button. */
  tryHref?: string | null;
}

/**
 * The sheet's combo box. `head`: "All 4 must hit. Pays about 2.6x."
 * `gets`: "You get 1,240 ZCAT." (after the coin's fee). `why`: why the pot
 * will not take it, or null. `room`: "Room in the pot: 120 ZCAT."
 */
export interface ComboView { head: string; gets: string | null; why: string | null; room: string | null; pay: string | null }

const CHIPS = [5, 20];
const amountText = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(2));

export function PlaceSheet(p: PlaceSheetProps) {
  const [txt, setTxt] = useState(amountText(p.spend));
  // A chip or Max changes the amount: the field follows, unless it already says the same number.
  useEffect(() => { setTxt((t) => (Number(t) === p.spend ? t : amountText(p.spend))); }, [p.spend]);
  const combo = p.bet?.value === "combo";
  const maxOn = p.max !== null && (combo || p.spendMode === "total") && p.spend === p.max;
  const n = p.calls.filter((c) => !c.out).length;
  return (
    <Sheet open={p.open} onClose={p.onClose} title={combo ? "Your combo" : "Your line"}
      footer={<>{p.note && <p className="cone-note">{p.note}</p>}<GoButton b={p.button} tryHref={p.tryHref} /></>}>
      <div className="cone-ps">
        {p.bet && <ModeSwitch {...p.bet} />}
        <div className="cone-ps-amt">
          <label className="cone-ps-in">
            <span className="u-sr">{combo ? "Your stake in dollars, at least $1" : "Amount in dollars, at least $1"}</span>
            <span className="cone-ps-cur" aria-hidden="true">$</span>
            <input type="text" inputMode="decimal" value={txt} size={Math.max(1, txt.length)}
              onChange={(e) => { const raw = e.target.value.replace(/[^0-9.]/g, ""); setTxt(raw); const v = Number(raw); if (Number.isFinite(v) && v >= 1) p.onSpend(v); }}
              onBlur={() => { const v = Number(txt); if (!(v >= 1)) { setTxt("1"); p.onSpend(1); } }} />
          </label>
          {combo ? <span className="u-cap cone-ps-one">one stake</span>
            : <Seg label="Amount is" value={p.spendMode} onChange={p.onSpendMode}
                options={[{ id: "per", label: "per point" }, { id: "total", label: "total" }]} />}
        </div>
        <div className="cone-ps-chips" role="group" aria-label="Quick amounts">
          {CHIPS.map((v) => (
            <button key={v} type="button" aria-pressed={p.spend === v && !maxOn} className={p.spend === v && !maxOn ? "on" : ""} disabled={p.spendDisabled(v)} onClick={() => p.onSpend(v)}>${v}</button>
          ))}
          {p.max !== null && (
            <button type="button" aria-pressed={maxOn} className={maxOn ? "on" : ""} disabled={p.max < 1}
              onClick={() => { if (p.max !== null) { if (!combo) p.onSpendMode("total"); p.onSpend(p.max); } }}>Max</button>
          )}
        </div>

        <h3 className="u-micro cone-ps-k">How sure</h3>
        <div className="cone-seg" role="radiogroup" aria-label="How sure">
          {(["sure", "pretty", "unsure"] as const).map((s) => (
            <button key={s} type="button" role="radio" aria-checked={p.sure === s} className={p.sure === s ? "on" : ""} onClick={() => p.onSure(s)}>
              <span>{SURE_LABEL[s]}</span>
              <small>{!combo && p.sureMult[s] ? `about ${multText(p.sureMult[s]!)}` : " "}</small>
            </button>
          ))}
        </div>
        <p className="u-cap cone-ps-help">{p.sure === "custom" ? "Custom. " : ""}Narrow pays more. Wide hits more.</p>

        <h3 className="u-micro cone-ps-k">{combo ? `Your ${n} point${n === 1 ? "" : "s"}` : `Your ${n} call${n === 1 ? "" : "s"}`}</h3>
        <ul className="cone-ps-calls">
          {p.calls.map((c) => (
            <li key={c.t} className={c.out ? "out" : ""}>
              <span className="cone-ps-l"><b>{hm(c.t)} close</b><small>{c.range}{c.out ? "" : ` · ${Math.round(c.chance * 100)}% chance`}</small></span>
              <span className="cone-ps-r">{c.out ? <small>{c.out}</small> : combo ? <small>must hit</small> : <><b>pays {c.pays ?? "…"}</b><small>you pay {c.cost ?? "…"}</small></>}</span>
            </li>
          ))}
        </ul>
        {p.small && <p className="cone-ps-small">{p.small}</p>}
        {!combo && p.total && (
          <p className="cone-ps-total"><span>You pay <b>{p.total.pay}</b>{p.total.upTo ? <>. Pays up to <b>{p.total.upTo}</b> if all {n} hit.</> : "."}</span><small>Each point pays on its own.</small><small className="cone-ps-fine">Includes the coin fee. Settles on the CoinGecko price of {p.anchor} at each close.</small></p>
        )}
        {combo && p.combo && (
          <div className={`cone-cb ${p.combo.why ? "no" : "ok"}`}>
            <b className="cone-cb-head">{p.combo.head}</b>
            {p.combo.why ? <span className="cone-cb-why">{p.combo.why}</span>
              : <span className="cone-cb-gets">{p.combo.pay && <>You pay <b>{p.combo.pay}</b>. </>}{p.combo.gets}</span>}
            {p.combo.room && <small>{p.combo.room}</small>}
            <small>If one point misses, the stake goes to the pot. If a round is called off, you get your stake back.</small>
          </div>
        )}
      </div>
    </Sheet>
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

export function GhostRace(p: { ghosts: GhostLine[] | null; practice: boolean; step: number; you: RaceYou | null; racing: boolean; onRaceThem(g: GhostLine): void; canDraw: boolean; closed?: boolean }) {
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
  if (p.closed || (p.ghosts !== null && !list.length)) return (
    <section className="cone-ghosts card" aria-labelledby="cone-ghosts-t">
      <div className="cone-card-head"><h2 id="cone-ghosts-t">Ghost Race</h2></div>
      <p className="cone-empty">{p.closed ? "No lines while the market is closed." : "No other lines this hour yet. Yours sets the pace."}</p>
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
        <li>Draw one line. It crosses up to four points: the next four quarter-hour closes.</li>
        <li>Pick how sure you are. Narrow points pay more. Wide points hit more. One signature places all your points.</li>
        <li>Each point pays on its own. Hit 2 of 4 and you collect for 2. Hit all 4 for a perfect line.</li>
      </ol>
      <p className="cone-fine">You pay in {coin}. Each point is its own call in its own round. You can add points until 4 min before each close. You can sell an open point until 2.5 min before its close. Rounds settle on the CoinGecko price of {anchor} posted on chain. Only the points pay, not the line between them.</p>
    </details>
  );
}

export const countdownText = (s: number) => mmss(s);
export { rangeText };
