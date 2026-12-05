// The Cone's plot, without React: one canvas (the crowd's cone, the gates,
// the real price, the ghosts) under one SVG (your line, its ribbon, brackets
// and nodes). One requestAnimationFrame loop runs only while something moves,
// and stops while the tab is hidden. Pointer moves never touch React: the page
// hears about a line only when a node lands in a new bin, and on release.
import { binMid } from "../../lib/rushGrid";
import { coneAt, easeIO, easeOut, easePop, monotone, resample, zoneOf, type Cone, type KnotState, type YRange, yRange } from "../../lib/cone";

export interface Pt { t: number; p: number }

/** One of the four closes on screen. */
export interface EngineGate {
  roundIndex: number; t: number; locksAt: number; state: KnotState;
  /** Null when the round is not priced yet: no node, no violin. */
  p0: number; stepBps: number; probs: number[] | null;
  /** The word on a gate with no round yet, when there will be none: "closed" (outside the hours) or "reset". Default "soon". */
  tag?: string;
}

export interface DraftNode { price: number | null; hollow: boolean; dropped: boolean }

export type LegVis = "draft" | "open" | "locked" | "settling" | "late" | "hit" | "miss" | "void" | "out";
export interface FocusLeg {
  roundIndex: number; t: number; locksAt: number; price: number; lo: number; hi: number; state: LegVis;
  closed: number | null; gain: string | null; off: string | null; hollow: boolean; dropped: boolean;
}
/** `guess`: the start is not a price seen then (a call rebuilt from the chain with no saved start). */
export interface FocusLine { id: string; start: Pt; placedAt: number; legs: FocusLeg[]; perfect: boolean; guess?: boolean }
/** Another line of yours still in play: drawn grey behind the draft, with its time tag (e.g. "4:58") at its end. */
export interface CanvasLine { id?: string; tag?: string; start: Pt; pts: Pt[]; gold: boolean }
export interface GhostDraw { pts: Pt[]; lead: boolean }

export interface EngineState {
  now: number;
  price: number | null;
  cone: Cone | null;
  history: Pt[];
  gates: EngineGate[];
  drafting: boolean;
  placed: FocusLine | null;
  others: CanvasLine[];
  ghosts: GhostDraw[];
  window: [number, number] | null;
  sending: boolean;
  dim: boolean;
  loading: boolean;
  selected: number | null;
  late: boolean;
}

export interface EngineHooks {
  clock(): number;
  band(gate: number, price: number): { lo: number; hi: number } | null;
  snap(gate: number, price: number): number;
  onDraft(nodes: DraftNode[], why: "stroke" | "edit" | "end"): void;
  onSelect(i: number | null): void;
  onDrop(i: number): void;
  onHint(kind: "left"): void;
  /** A tap on one of your other open lines (by its id): show it. */
  onOther?(id: string): void;
  onSure(c: number): void;
  sure(): number;
  onReplay(step: number, done: boolean): void;
  fmtTime(t: number): string;
  fmtPrice(p: number): string;
  fmtRange(lo: number, hi: number): string;
  /** The x scale, after each frame: x = (t - t0) * k in plot pixels, `w` the plot's width. The page lines its cells up with it. */
  onXMap?(t0: number, k: number, w: number): void;
}

interface Colors { taxi: string; text: string; ink2: string; ink3: string; now: string; up: string; down: string; bg2: string; card: string; line: string; goldText: string }

const SVGNS = "http://www.w3.org/2000/svg";
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const lerp = (a: number, b: number, w: number) => a + (b - a) * w;
/** A gate takes a point only while it is open: priced, and 90 s or more before its lock. */
const drawable = (g: EngineGate | undefined) => !!g && !!g.probs && g.p0 > 0 && g.state === "open";
/** A gate past its open window: it takes no point, and the chart says so. */
const shut = (g: EngineGate) => g.state === "locking" || g.state === "locked" || g.state === "closing";
/** A new gate fades in over this long. */
const GATE_IN_MS = 600;
/** The last gate sits this far left of the price axis, so its violin shows whole. */
const EDGE = 24;

/** A number that moves toward its target over a set time. */
class Tw {
  v: number; from: number; to: number; t0 = 0; dur = 0; ease: (x: number) => number = (x) => x;
  constructor(v: number) { this.v = this.from = this.to = v; }
  set(to: number, dur: number, ease: (x: number) => number, now: number) {
    // Already there, or already on its way: no new tween (a fresh one would keep the loop awake for nothing).
    if (to === this.to && (this.active(now) || this.v === to)) return;
    if (dur <= 0) { this.v = this.from = this.to = to; this.dur = 0; return; }
    this.from = this.v; this.to = to; this.t0 = now; this.dur = dur; this.ease = ease;
  }
  get(now: number) { if (this.dur > 0) { const w = clamp((now - this.t0) / this.dur, 0, 1); this.v = lerp(this.from, this.to, this.ease(w)); if (w >= 1) this.dur = 0; } return this.v; }
  active(now: number) { return this.dur > 0 && now - this.t0 < this.dur; }
}

interface Gesture {
  kind: "stroke" | "node" | "pinch" | "maybe";
  id: number; x0: number; y0: number; node: number; moved: boolean; timer: number; lastX: number;
  ink: [number, number][];
  before: DraftNode[];
  /** A stroke that began left of the now line: its ink starts on the line. A tap there that never moves shows the hint. */
  left?: boolean;
  pinch?: { a: number; b: number; d0: number; c0: number };
}

export class ConeEngine {
  private ctx: CanvasRenderingContext2D;
  private st: EngineState | null = null;
  private W = 0; private H = 0; private dpr = 1;
  private axisW = 44; private timeH = 20;
  private raf = 0; private hidden = false;
  private reduced: boolean;
  private col!: Colors;
  private hatch: CanvasPattern | null = null;
  // Tweens.
  private yLo = new Tw(0); private yHi = new Tw(1); private yr: YRange | null = null; private yTarget: YRange | null = null; private yHoldUntil = 0;
  private headP = new Tw(0);
  private xFrozen = new Tw(0);
  /** The last gate's time: the right edge of the live view. It glides when a round closes and a new one joins. */
  private lastGate = new Tw(0);
  private frozenWin: [number, number] = [0, 1];
  /** The frozen window glides from one line to the next. */
  private winFrom: [number, number] = [0, 1]; private winTw = new Tw(1);
  private coneFrom: Float64Array | null = null; private coneTo: Float64Array | null = null; private coneT: Float64Array | null = null; private coneTFrom: Float64Array | null = null;
  private coneTw = new Tw(1); private coneMeta: Cone | null = null; private coneSig = "";
  private revealAt = -1;
  // The draft.
  private draft: DraftNode[] = [];
  private dpos: { y: Tw; lo: Tw; hi: Tw; pop: Tw; stamp: Tw }[] = [];
  private morph: { from: [number, number][]; at: number } | null = null;
  private solid = new Tw(1);
  private g: Gesture | null = null;
  /** A draft the page sent while a stroke or a node drag was down: applied on release. */
  private pendingDraft: { nodes: DraftNode[]; how: "jump" | "detent" | "sure" | "new" } | null = null;
  private pointers = new Map<number, { x: number; y: number }>();
  private seen = new Map<string, LegVis>();
  private perfectSeen = new Map<string, boolean>();
  private lastPlacedId: string | null = null;
  /** When each gate (by round) first showed, so a new one fades in. */
  private gateSeen = new Map<number, number>();
  // The replay.
  private rp: { line: FocusLine; truth: Pt[]; cone: Cone | null; win: [number, number]; t0: number; step: number; still: boolean; ghosts: GhostDraw[] } | null = null;
  private confetti: { cv: HTMLCanvasElement; parts: { x: number; y: number; vx: number; vy: number; r: number; kind: number }[]; t0: number } | null = null;
  private el: {
    ribbon: SVGPathElement; ink: SVGPathElement; line: SVGPathElement; sweep: SVGPathElement; head: SVGGElement; brackets: SVGPathElement[];
    nodes: SVGGElement[]; gaps: SVGGElement[]; fx: SVGGElement; cross: SVGGElement; crossText: SVGTextElement; nowTag: SVGGElement;
  };

  constructor(private canvas: HTMLCanvasElement, private svg: SVGSVGElement, private host: HTMLElement, private hooks: EngineHooks) {
    this.ctx = canvas.getContext("2d")!;
    this.reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const q = <T extends Element>(s: string) => svg.querySelector(s) as unknown as T;
    const all = <T extends Element>(s: string) => Array.from(svg.querySelectorAll(s)) as unknown as T[];
    this.el = {
      ribbon: q("[data-ribbon]"), ink: q("[data-ink]"), line: q("[data-line]"), sweep: q("[data-sweep]"), head: q("[data-head]"),
      brackets: all("[data-bracket]"), nodes: all("[data-node]"), gaps: all("[data-gap]"), fx: q("[data-fx]"), cross: q("[data-cross]"), crossText: q("[data-cross] text"), nowTag: q("[data-nowtag]"),
    };
    for (let i = 0; i < 4; i++) this.dpos.push({ y: new Tw(0), lo: new Tw(0), hi: new Tw(0), pop: new Tw(1), stamp: new Tw(1) });
    this.readColors();
    svg.addEventListener("pointerdown", this.down);
    svg.addEventListener("pointermove", this.move);
    svg.addEventListener("pointerup", this.up);
    svg.addEventListener("pointercancel", this.up);
    svg.addEventListener("pointerleave", this.leave);
    svg.addEventListener("wheel", this.wheel, { passive: false });
    document.addEventListener("visibilitychange", this.vis);
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.svg.removeEventListener("pointerdown", this.down);
    this.svg.removeEventListener("pointermove", this.move);
    this.svg.removeEventListener("pointerup", this.up);
    this.svg.removeEventListener("pointercancel", this.up);
    this.svg.removeEventListener("pointerleave", this.leave);
    this.svg.removeEventListener("wheel", this.wheel);
    document.removeEventListener("visibilitychange", this.vis);
    this.confetti?.cv.remove();
  }

  readColors() {
    const cs = getComputedStyle(this.host);
    const v = (n: string, d: string) => cs.getPropertyValue(n).trim() || d;
    this.col = { taxi: v("--taxi", "#ffc629"), text: v("--text", "#f5eedb"), ink2: v("--ink2", "#a9b4cc"), ink3: v("--ink3", "#6f7c99"), now: v("--now", "#62d0ff"), up: v("--up", "#3ddc84"), down: v("--down", "#ff6b5e"), bg2: v("--bg2", "#0c1426"), card: v("--card", "#111b31"), line: v("--line", "#22314f"), goldText: v("--gold-text", "#ffc629") };
    this.hatch = null;
    this.paint();
  }

  setReduced(r: boolean) { this.reduced = r; }

  resize(w: number, h: number) {
    this.W = w; this.H = h; this.dpr = Math.min(2, devicePixelRatio || 1);
    this.axisW = w >= 600 ? 64 : 44;
    this.canvas.width = Math.round(w * this.dpr); this.canvas.height = Math.round(h * this.dpr);
    this.svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    this.coneFrom = this.coneTo = null; this.coneSig = ""; // sample count follows the width
    this.paint();
  }

  /** How many cone samples to ask for: one per 2 px of plot. */
  samples() { return Math.max(40, Math.round((this.W - this.axisW) / 2)); }

  // ── state in ───────────────────────────────────────────────────────────────

  update(s: EngineState) {
    const t = performance.now(), prev = this.st;
    this.st = s;
    // The cone: tween the arrays when the sample count is the same.
    if (s.cone && s.cone !== prev?.cone) {
      const n = s.cone.samples.length, arr = new Float64Array(n * 7), ts = new Float64Array(n);
      s.cone.samples.forEach((smp, i) => { ts[i] = smp.t; for (let k = 0; k < 7; k++) arr[i * 7 + k] = smp.q[k]!; });
      // Tween only a change you can see (2 px or more, or new rounds); a small step from the clock or the odds swaps in place.
      const sig = s.cone.knots.map((k) => k.key).join("|");
      let tween = sig !== this.coneSig;
      this.coneSig = sig;
      if (!tween && this.coneTo && this.coneTo.length === arr.length) {
        const k = (this.ph - 16) / Math.max(1e-9, this.yHi.v - this.yLo.v);
        for (let i = 0; i < arr.length && !tween; i++) if (Math.abs(arr[i]! - this.coneTo[i]!) * k >= 2) tween = true;
      }
      if (tween && this.coneTo && this.coneTo.length === arr.length && !this.reduced) {
        this.coneFrom = this.curCone(t); this.coneTFrom = this.curConeT(t);
        this.coneTw = new Tw(0); this.coneTw.set(1, 900, easeIO, t);
      } else { this.coneFrom = arr; this.coneTFrom = ts; this.coneTw = new Tw(1); }
      this.coneTo = arr; this.coneT = ts; this.coneMeta = s.cone;
      if (this.revealAt < 0 && !s.dim && !s.loading) this.revealAt = this.reduced ? 0 : t;
    }
    if (!s.cone) { this.coneTo = this.coneFrom = null; this.coneMeta = null; this.coneSig = ""; }
    // The price head glides on a real move, and steps on a small one (so an idle page draws once a tick, with no loop).
    if (s.price !== null) {
      if (!prev || prev.price === null || this.headP.to === 0) { this.headP = new Tw(s.price); }
      else if (s.price !== this.headP.to) {
        const big = Math.abs(this.Y(s.price) - this.Y(this.headP.to)) >= 3;
        this.headP.set(s.price, this.reduced || !big ? 0 : 1000, (x) => x, t);
      }
    }
    // The y range: kept while the data fits; never moved during a drag.
    // On a placed line (the frozen view) it fits that line, its closes and the real price in its window;
    // the live cone counts only while the line still runs (it is on screen then).
    const frozen = !!s.window && !s.drafting;
    if (frozen && s.window) {
      const [a, b] = s.window, recent: number[] = [];
      for (const h of s.history) if (h.t >= a && h.t <= b + 60) recent.push(h.p);
      if (s.placed) {
        recent.push(s.placed.start.p);
        for (const l of s.placed.legs) { recent.push(l.price); if (Number.isFinite(l.lo)) recent.push(l.lo); if (Number.isFinite(l.hi)) recent.push(l.hi); if (l.closed) recent.push(l.closed); }
      }
      const live = s.cone && s.now < b ? s.cone : { knots: [], samples: [], endT: 0, fadeFrom: null };
      this.yTarget = yRange(live, recent, this.yTarget);
      this.applyY(t);
    } else if (s.cone) {
      const recent = s.history.filter((h) => h.t >= s.now - 900).map((h) => h.p);
      if (s.price) recent.push(s.price);
      for (const l of s.others) for (const p of l.pts) recent.push(p.p);
      if (s.placed) for (const l of s.placed.legs) { recent.push(l.price); if (l.closed) recent.push(l.closed); }
      this.yTarget = yRange(s.cone, recent, this.yTarget);
      this.applyY(t);
    }
    // The gates moved on while a finger is down (a round closed): carry the draft over by round, not by slot.
    if (this.g && (this.g.kind === "stroke" || this.g.kind === "node") && prev && prev.gates.map((g) => g.roundIndex).join(",") !== s.gates.map((g) => g.roundIndex).join(",")) this.remapGates(prev.gates, s.gates);
    // A gate that joins after the first draw fades in; the first gates are just there.
    for (const g of s.gates) if (!this.gateSeen.has(g.roundIndex)) this.gateSeen.set(g.roundIndex, prev && prev.gates.length && !this.reduced ? t : -Infinity);
    // The x window: sliding with the clock, or frozen on a placed line.
    if (s.window && (s.window[0] !== this.frozenWin[0] || s.window[1] !== this.frozenWin[1])) {
      // From one line to another: pan and zoom over 450 ms. From the live view the frozen tween does it.
      if (frozen && prev?.window && !prev.drafting && !this.reduced) { this.winFrom = this.curWin(t); this.winTw = new Tw(0); this.winTw.set(1, 450, easeIO, t); }
      else this.winTw = new Tw(1);
      this.frozenWin = s.window;
    }
    const lastT = s.gates.length ? Math.max(...s.gates.map((g) => g.t)) : 0;
    if (lastT > 0 && lastT !== this.lastGate.to) {
      if (this.lastGate.to === 0 || this.reduced) this.lastGate = new Tw(lastT);
      else this.lastGate.set(lastT, 600, easeIO, t);
    }
    this.xFrozen.set(frozen ? 1 : 0, this.reduced || !prev ? 0 : 450, easeIO, t);
    // A line just placed: the dashes draw out, the rings stamp.
    if (s.placed && s.placed.id !== this.lastPlacedId) {
      const fresh = this.lastPlacedId !== null || this.draft.some((d) => d.price !== null);
      this.lastPlacedId = s.placed.id;
      if (fresh && !this.reduced && !s.placed.id.startsWith("held")) {
        this.solid = new Tw(0); this.solid.set(1, 400, easeOut, t);
        this.dpos.forEach((d, i) => { d.stamp = new Tw(1); d.stamp.t0 = t + i * 60; d.stamp.from = 1; d.stamp.to = 1; d.stamp.dur = 240; });
      }
    }
    if (s.placed && !s.drafting) this.watchOutcomes(s.placed, t);
    this.el.ribbon.classList.toggle("dim", s.sending);
    this.el.sweep.classList.toggle("on", s.sending && !this.reduced);
    this.el.head.classList.toggle("paused", !!this.g);
    this.paint();
  }

  /** Slot i was gate `from[i]`; now the slots are `to`. The draft, its positions and the gesture follow their rounds. */
  private remapGates(from: EngineGate[], to: EngineGate[]) {
    const g = this.g!, empty = (): DraftNode => ({ price: null, hollow: false, dropped: false });
    const idx = to.map((x) => from.findIndex((y) => y.roundIndex === x.roundIndex));
    const pick = <T>(arr: T[], fill: () => T) => idx.map((k) => (k >= 0 && arr[k] !== undefined ? arr[k]! : fill()));
    const fresh = () => ({ y: new Tw(0), lo: new Tw(0), hi: new Tw(0), pop: new Tw(1), stamp: new Tw(1) });
    this.draft = pick(this.draft, empty);
    g.before = pick(g.before, empty);
    const old = this.dpos.slice();
    this.dpos = idx.map((k) => (k >= 0 && old[k] ? old[k]! : fresh()));
    while (this.dpos.length < 4) this.dpos.push(fresh());
    if (g.kind === "node") {
      g.node = idx.indexOf(g.node);
      // The gate being dragged has closed: let go.
      if (g.node < 0) { clearTimeout(g.timer); this.g = null; this.el.head.classList.remove("paused"); this.host.parentElement?.classList.remove("drawing"); this.applyPending(); }
    }
  }

  private applyPending() {
    const p = this.pendingDraft;
    this.pendingDraft = null;
    if (p) this.setDraft(p.nodes, p.how);
  }

  /** The draft from the page (keys, stepper, follow the crowd, clear, undo). While a finger is down it waits for the release. */
  setDraft(nodes: DraftNode[], how: "jump" | "detent" | "sure" | "new") {
    if (this.g && (this.g.kind === "stroke" || this.g.kind === "node")) { this.pendingDraft = { nodes, how }; return; }
    const t = performance.now();
    const prev = this.draft;
    this.draft = nodes.map((n) => ({ ...n }));
    this.draft.forEach((n, i) => {
      const d = this.dpos[i]!;
      if (n.price === null) return;
      const dur = this.reduced || how === "jump" ? 0 : how === "detent" ? 80 : how === "sure" ? 220 : 220;
      const y = this.Y(n.price);
      if (!prev[i] || prev[i]!.price === null) { d.y = new Tw(y); if (how === "new" && !this.reduced) { d.pop = new Tw(0); d.pop.set(1, 180, easePop, t + i * 40); } }
      else d.y.set(y, dur, easeIO, t);
    });
    this.refreshBands(how === "sure" ? 220 : how === "detent" ? 80 : 0, how === "sure" || how === "new" ? 40 : 0);
    this.paint();
  }

  private refreshBands(dur: number, stagger: number) {
    const t = performance.now();
    this.draft.forEach((n, i) => {
      const d = this.dpos[i]!;
      if (n.price === null) return;
      const b = this.hooks.band(i, n.price);
      if (!b) return;
      const lo = this.Ycl(b.lo), hi = this.Ycl(b.hi);
      if (dur <= 0 || this.reduced) { d.lo = new Tw(lo); d.hi = new Tw(hi); return; }
      d.lo.set(lo, dur, easeIO, t + i * stagger); d.hi.set(hi, dur, easeIO, t + i * stagger);
      d.lo.t0 = t + i * stagger; d.hi.t0 = t + i * stagger;
    });
  }

  // ── the replay ─────────────────────────────────────────────────────────────

  replay(o: { line: FocusLine; truth: Pt[]; cone: Cone | null; win: [number, number]; ghosts: GhostDraw[]; step?: number }) {
    this.fxClear();
    this.rp = { ...o, t0: performance.now(), step: o.step ?? 0, still: o.step !== undefined };
    this.kick();
  }
  replayStep(k: number) { if (this.rp) { this.rp.step = k; this.kick(); } }
  stopReplay() { if (!this.rp) return; this.rp = null; this.fxClear(); this.hooks.onReplay(4, true); this.kick(); }
  get replaying() { return !!this.rp && !this.rp.still; }

  // ── coordinates ────────────────────────────────────────────────────────────

  private get pw() { return this.W - this.axisW; }
  private get ph() { return this.H - this.timeH; }
  private nowT() { return this.hooks.clock(); }
  private xMap(): { t0: number; k: number } {
    if (this.rp) { const [a, b] = this.rp.win; return { t0: a, k: (this.pw - EDGE) / Math.max(60, b - a) }; }
    const now = this.nowT(), w = this.xFrozen.get(performance.now());
    // The live view: 15 minutes of the past, then up to the last gate, which sits EDGE px from the axis.
    const end = this.lastGate.get(performance.now()) || now + 3600;
    const slide = { t0: now - 900, k: (this.pw - EDGE) / Math.max(1800, end - (now - 900)) };
    if (w <= 0) return slide;
    const [a, b] = this.curWin(performance.now()), fr = { t0: a, k: (this.pw - EDGE) / Math.max(60, b - a) };
    return { t0: lerp(slide.t0, fr.t0, w), k: lerp(slide.k, fr.k, w) };
  }
  private curWin(t: number): [number, number] {
    const w = this.winTw.get(t);
    return w >= 1 ? this.frozenWin : [lerp(this.winFrom[0], this.frozenWin[0], w), lerp(this.winFrom[1], this.frozenWin[1], w)];
  }
  private X(t: number, m = this.xMap()) { return (t - m.t0) * m.k; }
  private T(x: number, m = this.xMap()) { return m.t0 + x / m.k; }
  private Y(p: number) { const lo = this.yLo.v, hi = this.yHi.v; return 8 + ((hi - p) / Math.max(1e-9, hi - lo)) * (this.ph - 16); }
  private Ycl(p: number) { return Number.isFinite(p) ? clamp(this.Y(p), -4, this.ph + 4) : p > 0 ? -4 : this.ph + 4; }
  private P(y: number) { const lo = this.yLo.v, hi = this.yHi.v; return hi - ((y - 8) / (this.ph - 16)) * (hi - lo); }

  private applyY(t: number) {
    const tg = this.yTarget;
    if (!tg) return;
    if (!this.yr) { this.yr = tg; this.yLo = new Tw(tg.lo); this.yHi = new Tw(tg.hi); return; }
    if (tg === this.yr) return;
    // Never rescale during a drag, and wait 300 ms after the finger lifts.
    if (this.g || t < this.yHoldUntil) return;
    this.yr = tg;
    const d = this.reduced ? 0 : 450;
    this.yLo.set(tg.lo, d, easeIO, t); this.yHi.set(tg.hi, d, easeIO, t);
    // Nodes keep their price, so they move with the axis.
    this.draft.forEach((n, i) => { if (n.price !== null) { const dp = this.dpos[i]!; dp.y = new Tw(dp.y.v); } });
  }

  private curCone(t: number): Float64Array | null {
    if (!this.coneTo) return null;
    const w = this.coneTw.get(t);
    if (w >= 1 || !this.coneFrom || this.coneFrom.length !== this.coneTo.length) return this.coneTo;
    const out = new Float64Array(this.coneTo.length);
    for (let i = 0; i < out.length; i++) out[i] = lerp(this.coneFrom[i]!, this.coneTo[i]!, w);
    return out;
  }
  private curConeT(t: number): Float64Array | null {
    if (!this.coneT) return null;
    const w = this.coneTw.get(t);
    if (w >= 1 || !this.coneTFrom || this.coneTFrom.length !== this.coneT.length) return this.coneT;
    const out = new Float64Array(this.coneT.length);
    for (let i = 0; i < out.length; i++) out[i] = lerp(this.coneTFrom[i]!, this.coneT[i]!, w);
    return out;
  }

  // ── the loop ───────────────────────────────────────────────────────────────

  kick = () => { if (!this.raf && !this.hidden) this.raf = requestAnimationFrame(this.frame); };
  /** Draw now, with no animation frame, unless one is already due. The loop starts only if something moves. */
  private paint() { if (!this.raf && !this.hidden) this.frame(); }
  private vis = () => { this.hidden = document.hidden; if (this.hidden) { cancelAnimationFrame(this.raf); this.raf = 0; } else this.kick(); };

  private frame = () => {
    this.raf = 0;
    if (!this.W || !this.st) return;
    const t = performance.now();
    this.applyY(t);
    this.yLo.get(t); this.yHi.get(t);
    this.drawCanvas(t);
    this.drawSvg(t);
    if (this.hooks.onXMap) { const m = this.xMap(); this.hooks.onXMap(m.t0, m.k, this.pw); }
    this.stepConfetti(t);
    if (this.busy(t)) this.kick();
  };

  /** True while anything still moves. */
  private busy(t: number): boolean {
    if (this.g || this.rp && !this.rp.still || this.confetti || this.morph) return true;
    if (this.coneTw.active(t) || this.lastGate.active(t) || this.headP.active(t) || this.yLo.active(t) || this.yHi.active(t) || this.xFrozen.active(t) || this.winTw.active(t) || this.solid.active(t)) return true;
    if (this.revealAt >= 0 && t - this.revealAt < 1100) return true;
    if (this.st?.gates.some((g) => this.gateIn(g, t) < 1)) return true;
    if (this.yTarget !== this.yr && !this.g) return true;
    return this.dpos.some((d) => d.y.active(t) || d.lo.active(t) || d.hi.active(t) || d.pop.active(t) || (d.stamp.dur > 0 && t - d.stamp.t0 < d.stamp.dur));
  }

  /** How far a gate has faded in, 0 to 1. */
  private gateIn(g: EngineGate, t: number) { const a = this.gateSeen.get(g.roundIndex) ?? -Infinity; return a === -Infinity ? 1 : clamp((t - a) / GATE_IN_MS, 0, 1); }

  /** The page's clock moved: a 1 s tick (or faster in the fast clock). */
  tick() { this.kick(); }

  // ── canvas ─────────────────────────────────────────────────────────────────

  private pattern(): CanvasPattern | null {
    if (this.hatch) return this.hatch;
    const c = document.createElement("canvas"); c.width = c.height = 8;
    const x = c.getContext("2d")!;
    x.strokeStyle = this.col.ink3; x.globalAlpha = 0.28; x.lineWidth = 1;
    x.beginPath(); x.moveTo(0, 8); x.lineTo(8, 0); x.moveTo(-2, 2); x.lineTo(2, -2); x.moveTo(6, 10); x.lineTo(10, 6); x.stroke();
    this.hatch = this.ctx.createPattern(c, "repeat");
    return this.hatch;
  }

  private drawCanvas(t: number) {
    const s = this.st!, c = this.ctx, col = this.col, pw = this.pw, ph = this.ph;
    const m = this.xMap(), now = this.rp ? this.replayNow(t) : this.nowT();
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.clearRect(0, 0, this.W, this.H);
    c.save();
    c.beginPath(); c.rect(0, 0, pw, ph); c.clip();

    // 1. Grid.
    const yr = this.yr;
    c.lineWidth = 1; c.strokeStyle = col.ink3; c.globalAlpha = 0.14;
    if (yr) {
      c.beginPath();
      for (let v = Math.ceil(this.yLo.v / yr.step) * yr.step; v <= this.yHi.v; v += yr.step) { const y = Math.round(this.Y(v)) + 0.5; c.moveTo(0, y); c.lineTo(pw, y); }
      c.stroke();
    }
    c.globalAlpha = 1;

    // 2. Past tint.
    const xn = this.X(now, m);
    c.fillStyle = col.bg2; c.globalAlpha = 0.55; c.fillRect(0, 0, clamp(xn, 0, pw), ph); c.globalAlpha = 1;

    const legGates = (legs: FocusLeg[]) => legs.map((l) => ({ roundIndex: l.roundIndex, t: l.t, locksAt: l.locksAt, state: "open" as KnotState, p0: 0, stepBps: 0, probs: null }));
    // A line in focus: its own closes get a dashed line and a time, even when their rounds left the live gates.
    const shown = !this.rp && s.placed && !s.drafting ? legGates(s.placed.legs.filter((l) => !s.gates.some((g) => g.t === l.t))) : [];
    const gates = this.rp ? legGates(this.rp.line.legs) : [...s.gates, ...shown].sort((a, b) => a.t - b.t);

    // 3. Lock hatching: the 2.5 minutes before each close.
    const pat = this.pattern();
    if (pat) {
      c.fillStyle = pat;
      for (const g of gates) {
        const a = this.X(g.locksAt, m), b = this.X(g.t, m);
        if (b < 0 || a > pw) continue;
        c.globalAlpha = g.state === "open" && now < g.locksAt ? 0.55 : 1;
        c.fillRect(a, 0, Math.max(1, b - a), ph);
      }
      c.globalAlpha = 1;
    }

    // 4. The cone.
    // The dim warming-up sample shows at once (the reveal waits for the real cone).
    const reveal = this.revealAt < 0 ? (s.dim ? 1 : 0) : this.reduced ? 1 : easeOut(clamp((t - this.revealAt) / 700, 0, 1));
    if (this.rp) {
      if (this.rp.cone) this.drawConeArrays(this.rp.cone, null, m, this.rp.still ? 1 : clamp((t - this.rp.t0) / 400, 0, 1), 1, t);
    } else if (s.loading) {
      this.drawOutline(m, now);
    } else if (this.coneTo && this.coneMeta) {
      c.save();
      if (reveal < 1) { c.beginPath(); c.rect(xn, 0, (pw - xn) * reveal + 1, ph); c.clip(); }
      // The first reveal: the middle draws left to right, and the bands open out of it.
      const open = this.revealAt < 0 || this.reduced ? 1 : easeOut(clamp((t - this.revealAt - 120) / 680, 0, 1));
      this.drawConeArrays(this.coneMeta, { arr: this.curCone(t)!, ts: this.curConeT(t)! }, m, s.dim ? 0.5 : 1, this.revealAt < 0 || this.reduced ? 1 : 0, t, open, !s.dim);
      c.restore();
    }

    // 5. Violins and 6. gate lines.
    if (!this.rp && !s.loading) {
      const vw = this.W >= 600 ? 12 : 10;
      for (const g of s.gates) {
        const x = this.X(g.t, m), fade = this.gateIn(g, t);
        if (x < -20 || x > pw + 20) continue;
        // A shut gate: a grey lane over it, so it reads as fixed.
        if (shut(g)) { c.fillStyle = col.bg2; c.globalAlpha = 0.7 * fade; c.fillRect(x - 16, 0, 32, ph); c.globalAlpha = 1; }
        c.globalAlpha = fade;
        if (g.probs && g.p0 > 0) {
          const pdf = g.probs, top = Math.max(...pdf) || 1;
          c.beginPath();
          const pts: [number, number][] = [];
          for (let i = 1; i < 63; i++) { const y = this.Y(binMid({ p0: g.p0, stepBps: g.stepBps }, i)); pts.push([y, (pdf[i]! / top) * vw]); }
          c.moveTo(x, pts[0]![0]);
          for (const [y, w] of pts) c.lineTo(x + w, y);
          for (let i = pts.length - 1; i >= 0; i--) c.lineTo(x - pts[i]![1], pts[i]![0]);
          c.closePath();
          c.fillStyle = col.taxi; c.globalAlpha = (s.dim ? 0.3 : 1) * (g.state === "open" ? 0.24 : 0.12) * reveal * fade; c.fill(); c.globalAlpha = 1;
        }
        const settling = g.state === "closing";
        c.strokeStyle = settling ? col.taxi : col.ink3;
        c.globalAlpha = (settling ? 0.4 + 0.4 * (this.reduced ? 0.5 : 0.5 + 0.5 * Math.sin((t / 1600) * Math.PI * 2)) : 0.45) * fade;
        c.setLineDash([2, 3]); c.beginPath(); c.moveTo(Math.round(x) + 0.5, 0); c.lineTo(Math.round(x) + 0.5, ph); c.stroke(); c.setLineDash([]);
        c.globalAlpha = 1;
      }
    }
    if (this.rp || shown.length) {
      c.strokeStyle = col.ink3; c.globalAlpha = 0.45; c.setLineDash([2, 3]);
      for (const g of this.rp ? gates : shown) { const x = Math.round(this.X(g.t, m)) + 0.5; c.beginPath(); c.moveTo(x, 0); c.lineTo(x, ph); c.stroke(); }
      c.setLineDash([]); c.globalAlpha = 1;
    }

    // The now line.
    if (xn >= 0 && xn <= pw) {
      c.strokeStyle = col.text; c.globalAlpha = 0.35; c.beginPath(); c.moveTo(Math.round(xn) + 0.5, 0); c.lineTo(Math.round(xn) + 0.5, ph); c.stroke(); c.globalAlpha = 1;
    }

    // Other lines of yours, at half strength.
    // Your other open lines: grey (ink3 at 40%), so they never read as the draft, each with its time at its end.
    if (!this.rp) for (const l of s.others) {
      this.drawPolyline([l.start, ...l.pts], m, l.gold ? col.taxi : col.ink3, 0.4, 2, true);
      const end = l.pts[l.pts.length - 1];
      if (l.tag && end && this.X(end.t, m) > 24 && this.X(end.t, m) < pw + 4) {
        c.font = "700 10px Inter, system-ui, sans-serif"; c.textBaseline = "middle"; c.textAlign = "right"; c.fillStyle = col.ink3; c.globalAlpha = 0.85;
        c.fillText(l.tag, clamp(this.X(end.t, m) - 6, 24, pw - 4), clamp(this.Y(end.p) - 10, 8, ph - 8)); c.globalAlpha = 1;
      }
    }

    // 7. Ghosts.
    const ghosts = this.rp ? this.rp.ghosts : s.ghosts;
    const ghostCut = this.rp ? now : Infinity;
    for (const g of ghosts) {
      const pts = g.pts.filter((p) => p.t <= ghostCut + 1);
      this.drawPolyline(pts, m, col.ink3, g.lead ? 0.7 : 0.35, g.lead ? 2 : 1.5, false);
      for (const p of pts.slice(1)) { c.globalAlpha = g.lead ? 0.8 : 0.45; c.fillStyle = col.ink3; c.beginPath(); c.arc(this.X(p.t, m), this.Y(p.p), 2.5, 0, Math.PI * 2); c.fill(); }
      c.globalAlpha = 1;
    }

    // 8. The real price.
    const hist = this.rp ? this.rp.truth.filter((h) => h.t <= now) : s.history;
    const draw = this.rp ? 1 : this.revealAt < 0 ? 1 : this.reduced ? 1 : clamp((t - this.revealAt) / 500, 0, 1);
    if (hist.length > 1) {
      const lo = m.t0, cut = this.rp ? now : lerp(lo, this.nowT(), draw);
      const pts = hist.filter((h) => h.t >= lo - 30 && h.t <= cut);
      if (!this.rp && s.price !== null && cut >= this.nowT() - 1) pts.push({ t: this.nowT(), p: this.headP.get(t) });
      if (this.rp && pts.length) { const last = this.truthAt(this.rp.truth, now); if (last !== null) pts.push({ t: now, p: last }); }
      this.drawPolyline(pts, m, col.text, 1, 2, false);
    }
    // 8b. Where no price trace was kept (a line from before this page loaded), the known prices
    // (where the line started, and each close) are joined by a dotted line, so the line never floats alone.
    if (!this.rp && s.placed && !s.drafting) this.drawKnown(s.placed, hist, m);
    // 9. Gate tags: a shut gate says it is shut, with a lock; a gate not priced yet says "soon".
    if (!this.rp && !s.loading && !s.dim) for (const g of s.gates) this.gateTag(g, m, t);
    this.drawNowEdge(m);
    c.restore();

    // Axes.
    c.fillStyle = col.ink3; c.font = `600 ${this.W >= 600 ? 12 : 11}px Inter, system-ui, sans-serif`; c.textBaseline = "middle"; c.textAlign = "left";
    if (yr) {
      const dp = yr.step < 1 ? 2 : 0;
      for (let v = Math.ceil(this.yLo.v / yr.step) * yr.step; v <= this.yHi.v + 1e-9; v += yr.step) {
        const y = this.Y(v);
        if (y < 6 || y > ph - 4) continue;
        c.fillText(`$${v.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp })}`, pw + 6, y);
      }
    }
    c.textAlign = "center"; c.textBaseline = "alphabetic";
    let lastX = -99;
    for (const g of gates) {
      const x = this.X(g.t, m);
      if (x < 12 || x > pw + 4 || x - lastX < 34) continue;
      c.fillStyle = col.ink2; c.fillText(this.hooks.fmtTime(g.t), clamp(x, 16, pw - 4), ph + 15); lastX = x;
    }
  }

  private drawKnown(line: FocusLine, hist: Pt[], m: { t0: number; k: number }) {
    const c = this.ctx, from = hist.length ? hist[0]!.t : Infinity;
    const known = [...(line.guess ? [] : [line.start]), ...line.legs.filter((l) => l.closed !== null).map((l) => ({ t: l.t, p: l.closed! }))].filter((p) => p.t < from + 30).sort((a, b) => a.t - b.t);
    if (!known.length) return;
    // Join up to the trace when it starts within the line, so the two read as one price.
    const lastT = line.legs[line.legs.length - 1]?.t ?? 0;
    if (Number.isFinite(from) && from <= lastT + 60 && known[known.length - 1]!.t < from) known.push(hist[0]!);
    c.setLineDash([2, 4]); this.drawPolyline(known, m, this.col.text, 0.6, 1.5, false); c.setLineDash([]);
    c.fillStyle = this.col.text; c.globalAlpha = 0.9;
    for (const p of known.slice(line.guess ? 0 : 1)) if (p.t < from) { c.beginPath(); c.arc(this.X(p.t, m), this.Y(p.p), 3, 0, Math.PI * 2); c.fill(); }
    c.globalAlpha = 1;
  }

  /** The live price when it is right of the view (an older line in focus): a tag on the right edge, held to the plot, with an arrow when the price is above or below it. */
  private drawNowEdge(m: { t0: number; k: number }) {
    const s = this.st!, c = this.ctx, col = this.col, pw = this.pw, ph = this.ph;
    if (this.rp || s.drafting || s.price === null || this.X(this.nowT(), m) <= pw - 2) return;
    const p = this.headP.v || s.price, y = this.Y(p), over = y < 10 ? -1 : y > ph - 10 ? 1 : 0;
    const text = `${over < 0 ? "▲ " : over > 0 ? "▼ " : ""}now ${this.hooks.fmtPrice(p)} ›`;
    c.font = "700 10px Inter, system-ui, sans-serif"; c.textBaseline = "middle"; c.textAlign = "right";
    const w = c.measureText(text).width + 12, x1 = pw - 4;
    // The last close sits on the right edge: the tag steps above or below a band it would cover.
    let yy = clamp(y, 12, ph - 12);
    for (const l of s.placed?.legs ?? []) {
      const x = this.X(l.t, m);
      if (x < x1 - w - 8 || x > pw + 8) continue;
      const top = Number.isFinite(l.hi) ? this.Y(l.hi) - 4 : 0, bot = Number.isFinite(l.lo) ? this.Y(l.lo) + 4 : ph;
      if (yy + 9 < top || yy - 9 > bot) continue;
      const up = top - 11, down = bot + 11, okUp = up >= 12, okDown = down <= ph - 12;
      if (okUp && (!okDown || Math.abs(up - yy) <= Math.abs(down - yy))) yy = up; else if (okDown) yy = down;
    }
    c.fillStyle = col.bg2; c.strokeStyle = col.line; c.lineWidth = 1; c.globalAlpha = 0.95;
    c.beginPath(); c.roundRect(x1 - w, yy - 9, w, 18, 9); c.fill(); c.stroke();
    c.globalAlpha = 1; c.fillStyle = col.now; c.fillText(text, x1 - 6, yy + 0.5);
  }

  private gateTag(g: EngineGate, m: { t0: number; k: number }, t: number) {
    const c = this.ctx, col = this.col, isShut = shut(g), soon = !g.probs || g.state === "seeding";
    if (!isShut && !soon) return;
    const x0 = this.X(g.t, m);
    if (x0 < -20 || x0 > this.pw + 20) return;
    const text = isShut ? (g.state === "locking" ? "closing" : "closed") : g.tag ?? "soon";
    c.font = "700 10px Inter, system-ui, sans-serif";
    const tw = c.measureText(text).width, lockW = isShut ? 11 : 0, w = tw + lockW + 12, h = 16;
    // Below the "now" tag, so the two never overlap.
    const x = clamp(x0, w / 2 + 2, this.pw - w / 2 - 2), y = 26;
    c.globalAlpha = this.gateIn(g, t);
    c.fillStyle = col.bg2; c.strokeStyle = col.line; c.lineWidth = 1;
    c.beginPath(); c.roundRect(x - w / 2, y, w, h, 8); c.fill(); c.stroke();
    c.fillStyle = isShut ? col.ink2 : col.ink3; c.strokeStyle = col.ink2;
    let tx = x - w / 2 + 6;
    if (isShut) {
      // A small padlock: a body and a shackle.
      const lx = tx + 4, ly = y + 9;
      c.lineWidth = 1.3;
      c.strokeRect(lx - 3.5, ly - 1, 7, 5);
      c.beginPath(); c.arc(lx, ly - 1.5, 2.2, Math.PI, 0); c.stroke();
      tx += lockW;
    }
    c.textAlign = "left"; c.textBaseline = "middle";
    c.fillText(text, tx, y + h / 2 + 0.5);
    c.globalAlpha = 1;
  }

  private drawOutline(m: { t0: number; k: number }, now: number) {
    const c = this.ctx, s = this.st!, p = s.price ?? (this.yLo.v + this.yHi.v) / 2;
    const xn = this.X(now, m), xe = this.pw - EDGE, spread = (this.ph - 16) * 0.32;
    c.strokeStyle = this.col.ink3; c.globalAlpha = 0.5; c.setLineDash([4, 4]); c.lineWidth = 1;
    c.beginPath(); c.moveTo(xn, this.Y(p));
    for (let i = 0; i <= 24; i++) { const w = i / 24; c.lineTo(lerp(xn, xe, w), this.Y(p) - spread * Math.sqrt(w)); }
    c.moveTo(xn, this.Y(p));
    for (let i = 0; i <= 24; i++) { const w = i / 24; c.lineTo(lerp(xn, xe, w), this.Y(p) + spread * Math.sqrt(w)); }
    c.stroke(); c.setLineDash([]); c.globalAlpha = 1;
  }

  /** The three bands and the dashed middle. `cur` overrides the cone's own samples (the tween). */
  private drawConeArrays(cone: Cone, cur: { arr: Float64Array; ts: Float64Array } | null, m: { t0: number; k: number }, alpha: number, stagger: number, t: number, open = 1, marks = false) {
    const c = this.ctx, n = cur ? cur.ts.length : cone.samples.length;
    const tAt = (i: number) => (cur ? cur.ts[i]! : cone.samples[i]!.t);
    const raw = (i: number, k: number) => (cur ? cur.arr[i * 7 + k]! : cone.samples[i]!.q[k]!);
    const qAt = open >= 1 ? raw : (i: number, k: number) => { const mid = raw(i, 3); return mid + (raw(i, k) - mid) * open; };
    const bands: [number, number, number][] = [[2, 4, 0.2], [1, 5, 0.12], [0, 6, 0.07]];
    const day = document.documentElement.dataset.theme === "day";
    bands.forEach(([a, b, op], j) => {
      const appear = stagger && !this.reduced && this.revealAt >= 0 ? clamp((t - this.revealAt - 120 - j * 90) / 360, 0, 1) : 1;
      c.beginPath();
      for (let i = 0; i < n; i++) { const x = this.X(tAt(i), m), y = this.Y(qAt(i, b)); if (i) c.lineTo(x, y); else c.moveTo(x, y); }
      for (let i = n - 1; i >= 0; i--) c.lineTo(this.X(tAt(i), m), this.Y(qAt(i, a)));
      c.closePath();
      c.fillStyle = day ? "#b8870f" : this.col.taxi;
      c.globalAlpha = alpha * appear * (day ? [0.22, 0.13, 0.08][j]! : op);
      c.fill();
    });
    // In day the pale gold vanishes into the bands, so the middle uses the darker gold text color at full strength.
    const midCol = day ? this.col.goldText : this.col.taxi;
    c.globalAlpha = alpha * (day ? 1 : 0.55); c.strokeStyle = midCol; c.setLineDash([2, 4]); c.lineWidth = day ? 1.25 : 1;
    c.beginPath();
    for (let i = 0; i < n; i++) { const x = this.X(tAt(i), m), y = this.Y(qAt(i, 3)); if (i) c.lineTo(x, y); else c.moveTo(x, y); }
    c.stroke(); c.setLineDash([]);
    // The crowd's middle at each close: a small gold dot. These four are the real numbers; the dashes between are a picture.
    if (marks) {
      c.fillStyle = midCol; c.globalAlpha = alpha * (day ? 1 : 0.9) * open;
      let i = 0;
      for (const k of cone.knots) {
        while (i < n - 1 && tAt(i) < k.t - 0.5) i++;
        if (Math.abs(tAt(i) - k.t) > 0.5) continue;
        c.beginPath(); c.arc(this.X(k.t, m), this.Y(qAt(i, 3)), 2.5, 0, Math.PI * 2); c.fill();
      }
    }
    c.globalAlpha = 1;
  }

  private drawPolyline(pts: Pt[], m: { t0: number; k: number }, color: string, alpha: number, width: number, dashed: boolean) {
    if (pts.length < 2) return;
    const c = this.ctx;
    c.strokeStyle = color; c.globalAlpha = alpha; c.lineWidth = width; c.lineJoin = "round"; c.lineCap = "round";
    if (dashed) c.setLineDash([]);
    c.beginPath();
    pts.forEach((p, i) => { const x = this.X(p.t, m), y = this.Y(p.p); if (i) c.lineTo(x, y); else c.moveTo(x, y); });
    c.stroke(); c.globalAlpha = 1; c.lineWidth = 1;
  }

  private truthAt(h: Pt[], t: number): number | null {
    if (!h.length) return null;
    if (t <= h[0]!.t) return h[0]!.p;
    for (let i = 1; i < h.length; i++) if (h[i]!.t >= t) { const a = h[i - 1]!, b = h[i]!; return lerp(a.p, b.p, (t - a.t) / Math.max(1e-9, b.t - a.t)); }
    return h[h.length - 1]!.p;
  }

  // ── svg ────────────────────────────────────────────────────────────────────

  /** The line on top: the draft while drawing, else the placed line, else the replayed one. */
  /** `slots[k]`: the gate (0 to 3) leg k sits on. A draft can skip a gate, so leg k is not always gate k. */
  private focus(t: number): { start: Pt; legs: FocusLeg[]; slots: number[]; placed: boolean; perfect: boolean } | null {
    const s = this.st!;
    const same = (legs: FocusLeg[]) => legs.map((_, k) => k);
    if (this.rp) { const legs = this.replayLegs(t); return { start: this.rp.line.start, legs, slots: same(legs), placed: true, perfect: this.rp.line.perfect && this.replayDone(t) }; }
    if (s.drafting && this.draft.some((d) => d.price !== null)) {
      const now = this.nowT();
      const slots = this.draft.flatMap((d, i) => (s.gates[i] && d.price !== null ? [i] : []));
      return {
        start: { t: now, p: this.headP.get(t) || (s.price ?? 0) }, placed: false, perfect: false, slots,
        legs: this.draft.map((d, i) => {
          const g = s.gates[i];
          if (!g || d.price === null) return null;
          const b = this.hooks.band(i, d.price);
          // A gate past its open window will not be placed: it shows as out, with no bracket.
          const out = g.state !== "open";
          const leg: FocusLeg = { roundIndex: g.roundIndex, t: g.t, locksAt: g.locksAt, price: d.price, lo: b?.lo ?? d.price, hi: b?.hi ?? d.price, state: out ? "out" : "draft", closed: null, gain: null, off: null, hollow: d.hollow, dropped: d.dropped };
          return leg;
        }).filter((x): x is FocusLeg => !!x),
      };
    }
    if (s.placed && !s.drafting) return { start: s.placed.start, legs: s.placed.legs, slots: same(s.placed.legs), placed: true, perfect: s.placed.perfect };
    return null;
  }

  private drawSvg(t: number) {
    const s = this.st!, el = this.el, m = this.xMap(), f = this.focus(t);
    const now = this.rp ? this.replayNow(t) : this.nowT();
    // The live price head.
    const xn = this.X(now, m), inside = xn >= 0 && xn <= this.pw - 2;
    if (!this.rp && s.price !== null && !s.loading && inside) {
      el.head.style.display = "";
      const hy = this.Y(this.headP.get(t));
      el.head.setAttribute("transform", `translate(${xn.toFixed(1)} ${hy.toFixed(1)})`);
      // The first-visit hint points at this dot.
      const wrap = this.host.parentElement;
      if (wrap) { wrap.style.setProperty("--head-x", `${xn.toFixed(0)}px`); wrap.style.setProperty("--head-y", `${hy.toFixed(0)}px`); }
    } else el.head.style.display = "none";
    el.nowTag.setAttribute("transform", `translate(${clamp(xn, 14, this.pw - 14).toFixed(1)} 0)`);
    el.nowTag.style.display = this.rp || s.loading || !inside ? "none" : "";

    // The ink while a stroke is down.
    if (this.g?.kind === "stroke" && this.g.ink.length) {
      el.ink.setAttribute("d", smoothPath([[this.X(this.nowT(), m), this.Y(this.headP.v)], ...this.g.ink]));
      el.ink.style.display = "";
    } else el.ink.style.display = "none";

    if (!f || !f.legs.length) {
      el.line.style.display = el.ribbon.style.display = el.sweep.style.display = "none";
      el.brackets.forEach((b) => (b.style.display = "none"));
      el.nodes.forEach((n) => (n.style.display = "none"));
      el.gaps.forEach((g) => (g.style.display = "none"));
      return;
    }
    const legs = f.legs, slots = f.slots;
    const drafting = !f.placed;
    // Node heights: the draft's own tweened y (kept per gate); placed legs straight from the price.
    const ys = legs.map((l, k) => (drafting ? this.dpos[slots[k]!]!.y.get(t) : this.Y(l.price)));
    const xs = legs.map((l) => this.X(l.t, m));
    const x0 = this.X(f.start.t, m), y0 = this.Y(f.start.p);
    // The line: a monotone spline through the start and the nodes.
    const fx = [x0, ...xs], fy = [y0, ...ys];
    const order = fx.map((_, i) => i).sort((a, b) => fx[a]! - fx[b]!);
    const sx = order.map((i) => fx[i]!), sy = order.map((i) => fy[i]!);
    const spline = monotone(sx, sy);
    const pts: [number, number][] = [];
    const xEnd = sx[sx.length - 1]!;
    for (let x = sx[0]!; x < xEnd; x += 3) pts.push([x, spline(x)]);
    pts.push([xEnd, spline(xEnd)]);
    let linePts = pts;
    if (this.morph) {
      const w = clamp((t - this.morph.at) / 320, 0, 1);
      if (w >= 1) this.morph = null;
      else { const a = this.morph.from, b = resample(pts, a.length), e = easeIO(w); linePts = a.map((p, i) => [lerp(p[0], b[i]![0], e), lerp(p[1], b[i]![1], e)]); }
    }
    // The replay draws your line in over 500 ms.
    let clipTo = Infinity;
    if (this.rp && !this.rp.still) { const w = clamp((t - this.rp.t0 - 400) / 500, 0, 1); clipTo = lerp(x0, xEnd, easeOut(w)); if (w <= 0) clipTo = -1; }
    const dline = this.pathOf(clipTo < Infinity ? linePts.filter((p) => p[0] <= clipTo) : linePts);
    el.line.setAttribute("d", dline);
    el.line.style.display = clipTo < 0 ? "none" : "";
    el.sweep.setAttribute("d", dline);
    el.sweep.style.display = "";
    el.line.classList.toggle("draft", drafting);
    el.line.classList.toggle("gold", f.perfect);
    const sw = this.solid.get(t);
    el.line.style.strokeDasharray = drafting ? "6 4" : sw < 1 ? `6 ${(4 * (1 - sw)).toFixed(2)}` : "";

    // The ribbon: your ranges joined smoothly, from nothing at the start.
    // An out or dropped point cuts the ribbon: it pinches to the line there.
    const cut = (l: FocusLeg) => l.state === "out" || l.dropped;
    const bl = legs.map((l, k) => (cut(l) ? ys[k]! : drafting ? this.dpos[slots[k]!]!.lo.get(t) : this.Ycl(l.lo)));
    const bh = legs.map((l, k) => (cut(l) ? ys[k]! : drafting ? this.dpos[slots[k]!]!.hi.get(t) : this.Ycl(l.hi)));
    const sh = monotone(sx, order.map((i) => (i === 0 ? y0 : bh[i - 1]!)));
    const slo = monotone(sx, order.map((i) => (i === 0 ? y0 : bl[i - 1]!)));
    const up: [number, number][] = [], dn: [number, number][] = [];
    for (let x = sx[0]!; x <= xEnd; x += 4) { up.push([x, sh(x)]); dn.push([x, slo(x)]); }
    up.push([xEnd, sh(xEnd)]); dn.push([xEnd, slo(xEnd)]);
    el.ribbon.setAttribute("d", `${this.pathOf(up)} L${dn.reverse().map((p) => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" L")} Z`);
    el.ribbon.style.display = clipTo < 0 ? "none" : "";

    // Brackets and nodes: node i belongs to gate i (its handle, its keys, its cell), whichever leg sits there.
    const legAt = new Map(slots.map((g, k) => [g, k]));
    for (let i = 0; i < 4; i++) {
      const b = el.brackets[i]!, n = el.nodes[i]!, gp = el.gaps[i]!, k = legAt.get(i), l = k === undefined ? undefined : legs[k];
      if (!l || k === undefined) { b.style.display = n.style.display = gp.style.display = "none"; continue; }
      const x = xs[k]!, y = ys[k]!, yl = bl[k]!, yh = bh[k]!;
      const grow = drafting ? this.dpos[i]!.pop.get(t) : 1;
      const hide = clipTo < x - 1;
      b.style.display = hide || l.dropped || l.state === "out" ? "none" : "";
      const ch = lerp(y, yh, grow), cl = lerp(y, yl, grow);
      b.setAttribute("d", `M${x - 4} ${ch.toFixed(1)}H${x + 4}M${x} ${ch.toFixed(1)}V${cl.toFixed(1)}M${x - 4} ${cl.toFixed(1)}H${x + 4}`);
      b.setAttribute("class", `cone-bracket s-${l.state}`);
      n.style.display = hide ? "none" : "";
      const d = this.dpos[i]!;
      let sc = drafting ? d.pop.get(t) : 1;
      if (d.stamp.dur > 0) { const w = (t - d.stamp.t0) / d.stamp.dur; if (w >= 1) d.stamp.dur = 0; else if (w > 0) sc *= 1 + 0.25 * Math.sin(Math.PI * w); }
      if (this.st!.selected === i && drafting) sc *= 1.2;
      n.setAttribute("transform", `translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${sc.toFixed(3)})`);
      const st = this.rp ? this.rp.line.legs[k] && this.replayVis(k, t) : l.state;
      n.setAttribute("class", `cone-node s-${st} ${l.hollow ? "hollow" : ""} ${l.dropped ? "dropped" : ""} ${this.st!.selected === i && drafting ? "sel" : ""}`);
      // The countdown arc to the lock, or the spinner while settling.
      const arc = n.querySelector("[data-arc]") as SVGPathElement, glyph = n.querySelector("[data-glyph]") as SVGPathElement;
      if (st === "open" && !this.rp && this.st!.placed) {
        const fr = clamp((l.locksAt - this.nowT()) / Math.max(1, l.locksAt - this.st!.placed.placedAt), 0, 1);
        arc.setAttribute("d", arcPath(10, fr)); arc.style.display = "";
      } else if (st === "settling" || st === "late") { arc.setAttribute("d", arcPath(10, 0.25)); arc.style.display = ""; }
      else arc.style.display = "none";
      const lock = "M-3-0.5h6v4h-6zM-1.8-0.5v-1.6a1.8 1.8 0 0 1 3.6 0v1.6";
      glyph.setAttribute("d", st === "hit" ? "M-3.5 0.2L-1.1 2.6L3.6-2.4" : st === "miss" ? "M-2.8-2.8L2.8 2.8M2.8-2.8L-2.8 2.8" : st === "locked" || (st === "out" && drafting) ? lock : st === "void" || st === "out" || l.dropped ? "M-3 0H3" : "");
      // A miss shows how far off it was.
      if (st === "miss" && l.closed !== null) {
        const yc = this.Y(l.closed), edge = l.closed > l.hi ? yh : yl;
        gp.style.display = "";
        gp.setAttribute("transform", `translate(${(x + 12).toFixed(1)} 0)`);
        (gp.querySelector("line") as SVGLineElement).setAttribute("y1", String(yc.toFixed(1)));
        (gp.querySelector("line") as SVGLineElement).setAttribute("y2", String(edge.toFixed(1)));
        const tx = gp.querySelector("text") as SVGTextElement;
        tx.setAttribute("y", String(((yc + edge) / 2 + 4).toFixed(1)));
        tx.setAttribute("x", x + 12 > this.pw - 70 ? "-22" : "6");
        tx.setAttribute("text-anchor", x + 12 > this.pw - 70 ? "end" : "start");
        tx.textContent = l.off ?? "";
      } else gp.style.display = "none";
    }
    // While the finger is down only the ink and the nodes show; the line, ribbon and brackets come on release (the ink morphs into the line).
    if (this.g?.kind === "stroke") {
      el.line.style.display = el.ribbon.style.display = el.sweep.style.display = "none";
      el.brackets.forEach((b) => (b.style.display = "none"));
    }
  }

  private pathOf(pts: [number, number][]) { return pts.length ? `M${pts.map((p) => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" L")}` : ""; }

  // ── outcomes ───────────────────────────────────────────────────────────────

  private watchOutcomes(line: FocusLine, t: number) {
    line.legs.forEach((l, i) => {
      const k = `${line.id}:${l.roundIndex}`, was = this.seen.get(k);
      this.seen.set(k, l.state);
      if (was === undefined || was === l.state) return;
      if (l.state === "hit" || l.state === "miss") this.settleFx(i, l, 1, t);
    });
    // A perfect line celebrates only when it becomes perfect on screen.
    const was = this.perfectSeen.get(line.id);
    this.perfectSeen.set(line.id, line.perfect);
    if (line.perfect && was === false) this.perfect(t);
  }


  /** The price lands at a close: a scan dot drops down the gate, then a hit fills or a miss shows its gap. */
  private settleFx(_i: number, l: FocusLeg, speed: number, _t: number) {
    if (this.reduced) return;
    const m = this.xMap(), x = this.X(l.t, m), yc = l.closed !== null ? this.Y(l.closed) : this.Y(l.price), y = this.Y(l.price);
    const fx = this.el.fx, mk = (tag: string, attrs: Record<string, string>, cls: string, ms: number, delay = 0) => {
      const e = document.createElementNS(SVGNS, tag);
      for (const [a, v] of Object.entries(attrs)) e.setAttribute(a, v);
      e.setAttribute("class", cls);
      (e as SVGElement).style.animationDuration = `${ms / speed}ms`;
      (e as SVGElement).style.animationDelay = `${delay / speed}ms`;
      fx.appendChild(e);
      setTimeout(() => e.remove(), (ms + delay) / speed + 60);
      return e;
    };
    const scan = mk("circle", { cx: String(x), cy: "0", r: "3.5" }, "fx-scan", 400);
    (scan as SVGElement).style.setProperty("--dy", `${yc.toFixed(1)}px`);
    if (l.state === "hit") {
      mk("circle", { cx: String(x), cy: String(y), r: "28" }, "fx-burst", 500, 400);
      const tx = mk("text", { x: String(x), y: String(y - 14), "text-anchor": "middle" }, "fx-float", 900, 420);
      tx.textContent = l.gain ?? "Hit";
    }
  }

  private perfect(_t: number) {
    if (this.reduced) return;
    this.el.sweep.classList.remove("gold-run"); void this.el.sweep.getBoundingClientRect(); this.el.sweep.classList.add("gold-run");
    // 24 pixel taxis and coins fall from the last gate for 1.2 s.
    const cv = document.createElement("canvas");
    cv.className = "cone-confetti"; cv.width = Math.round(this.W * this.dpr); cv.height = Math.round(this.H * this.dpr);
    this.host.appendChild(cv);
    const f = this.focus(performance.now()), last = f?.legs[f.legs.length - 1];
    const m = this.xMap(), x = last ? this.X(last.t, m) : this.pw * 0.8, y = last ? this.Y(last.price) : this.ph / 2;
    const parts = Array.from({ length: 24 }, (_, k) => ({ x, y, vx: (Math.random() - 0.5) * 260 - 60, vy: -Math.random() * 260 - 80, r: Math.random() * 6, kind: k % 3 }));
    this.confetti = { cv, parts, t0: performance.now() };
    this.kick();
  }

  private stepConfetti(t: number) {
    const cf = this.confetti;
    if (!cf) return;
    const dt = (t - cf.t0) / 1000;
    if (dt > 1.2) { cf.cv.remove(); this.confetti = null; return; }
    const c = cf.cv.getContext("2d")!;
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.clearRect(0, 0, this.W, this.H);
    c.globalAlpha = dt > 0.9 ? (1.2 - dt) / 0.3 : 1;
    for (const p of cf.parts) {
      const px = Math.round(p.x + p.vx * dt), py = Math.round(p.y + p.vy * dt + 520 * dt * dt);
      if (p.kind === 0) { // a taxi: body, roof light, two wheels
        c.fillStyle = this.col.taxi; c.fillRect(px - 5, py - 2, 10, 4); c.fillRect(px - 3, py - 5, 6, 3);
        c.fillStyle = "#1b1505"; c.fillRect(px - 4, py + 2, 2, 2); c.fillRect(px + 2, py + 2, 2, 2); c.fillRect(px - 2, py - 4, 4, 1);
      } else { // a coin
        c.fillStyle = p.kind === 1 ? this.col.taxi : "#f0a83a"; c.fillRect(px - 3, py - 3, 6, 6); c.fillStyle = "#1b1505"; c.fillRect(px - 1, py - 2, 2, 4);
      }
    }
    c.globalAlpha = 1;
  }

  private fxClear() { while (this.el.fx.firstChild) this.el.fx.firstChild.remove(); }

  // ── replay timeline ────────────────────────────────────────────────────────
  // 0-400 ms the cone fades in, 400-900 ms your line draws, then four quarters
  // of 1250 ms (900 ms of price, a 350 ms hold for the hit or miss), then the
  // score lands at 5900-6400 ms.

  private qStart(i: number) { return 900 + i * 1250; }
  private replayNow(t: number): number {
    const r = this.rp!, legs = r.line.legs, start = r.line.placedAt;
    if (r.still) return r.step === 0 ? start : legs[Math.min(r.step, legs.length) - 1]!.t;
    const e = t - r.t0;
    if (e < 900) return start;
    for (let i = 0; i < legs.length; i++) {
      const a = this.qStart(i), from = i === 0 ? start : legs[i - 1]!.t, to = legs[i]!.t;
      if (e < a + 900) return lerp(from, to, easeIO(clamp((e - a) / 900, 0, 1)));
      if (e < a + 1250) { this.replayGate(i, t); return to; }
    }
    this.replayGate(legs.length - 1, t);
    if (e >= 6400 && r.step < 99) { r.step = 99; this.hooks.onReplay(legs.length, true); if (r.line.perfect) this.perfect(t); setTimeout(() => { if (this.rp && this.rp.step === 99) { this.rp.still = true; this.rp.step = legs.length; this.kick(); } }, 1300); }
    return legs[legs.length - 1]!.t;
  }
  private replayGate(i: number, t: number) {
    const r = this.rp!;
    if (r.step > i || r.still) return;
    r.step = i + 1;
    const l = r.line.legs[i]!;
    if (l.state === "hit" || l.state === "miss") this.settleFx(i, l, 0.7, t);
    this.hooks.onReplay(i + 1, false);
  }
  private replayDone(t: number) { const r = this.rp!; return r.still ? r.step >= r.line.legs.length : t - r.t0 >= 5900; }
  private replayVis(i: number, _t: number): LegVis {
    const r = this.rp!, l = r.line.legs[i]!;
    return r.step > i ? l.state : l.state === "out" ? "out" : "locked";
  }
  private replayLegs(t: number): FocusLeg[] { return this.rp!.line.legs.map((l, i) => ({ ...l, state: this.replayVis(i, t) })); }

  // ── gestures ───────────────────────────────────────────────────────────────

  private local(e: PointerEvent | WheelEvent) { const r = this.svg.getBoundingClientRect(); return { x: ((e.clientX - r.left) / r.width) * this.W, y: ((e.clientY - r.top) / r.height) * this.H }; }

  private nodeAt(x: number, y: number): number {
    const s = this.st!;
    if (!s.drafting) return -1;
    const m = this.xMap();
    let best = -1, bd = 22;
    this.draft.forEach((d, i) => {
      const g = s.gates[i];
      // Only a gate that still takes a point has a handle.
      if (!g || d.price === null || !drawable(g)) return;
      const dd = Math.hypot(this.X(g.t, m) - x, this.dpos[i]!.y.v - y);
      if (dd <= bd) { bd = dd; best = i; }
    });
    // A picked node takes the drag anywhere in its 64 px column.
    if (best < 0 && s.selected !== null && this.draft[s.selected]?.price != null) {
      const g = s.gates[s.selected];
      if (g && drawable(g) && Math.abs(this.X(g.t, m) - x) <= 32) best = s.selected;
    }
    return best;
  }

  private down = (e: PointerEvent) => {
    if (!this.st || this.st.loading) return;
    if (this.rp && !this.rp.still) { this.stopReplay(); return; }
    if (this.rp) return;
    const p = this.local(e);
    this.pointers.set(e.pointerId, p);
    if (this.pointers.size === 2 && this.st.drafting) {
      const [a, b] = [...this.pointers.values()];
      if (this.g?.timer) clearTimeout(this.g.timer);
      this.g = { kind: "pinch", id: e.pointerId, x0: p.x, y0: p.y, node: -1, moved: true, timer: 0, lastX: p.x, ink: [], before: this.draft, pinch: { a: 0, b: 0, d0: Math.max(20, Math.abs(a!.y - b!.y)), c0: this.hooks.sure() } };
      return;
    }
    if (!this.st.drafting) return;
    if (p.y > this.ph || p.x > this.pw) return;
    this.svg.setPointerCapture(e.pointerId);
    const node = this.nodeAt(p.x, p.y);
    if (node >= 0) {
      this.g = { kind: "node", id: e.pointerId, x0: p.x, y0: p.y, node, moved: false, lastX: p.x, ink: [], before: this.draft.map((d) => ({ ...d })), timer: 0 };
      // Hold 400 ms to drop the point.
      this.g.timer = window.setTimeout(() => {
        if (this.g && this.g.kind === "node" && !this.g.moved) { this.hooks.onDrop(this.g.node); if (!this.reduced) navigator.vibrate?.(6); this.g = null; this.yHoldUntil = performance.now() + 300; this.kick(); }
      }, 400);
      return;
    }
    // A stroke may start left of the now line: its ink starts on the line. Only a tap there that never moves gets the hint (on release).
    const m = this.xMap(), xn = Math.max(0, this.X(this.nowT(), m)), left = p.x < xn;
    this.g = { kind: "stroke", id: e.pointerId, x0: p.x, y0: p.y, node: -1, moved: false, lastX: Math.max(p.x, xn), ink: [[Math.max(p.x, xn), p.y]], before: this.draft.map((d) => ({ ...d })), timer: 0, left };
    // A new stroke starts a new line.
    this.draft = this.st.gates.map(() => ({ price: null, hollow: false, dropped: false }));
    this.el.head.classList.add("paused");
    this.host.parentElement?.classList.add("drawing");
    this.cross(null);
    this.kick();
  };

  private move = (e: PointerEvent) => {
    const p = this.local(e);
    if (!this.g) { if (e.pointerType === "mouse" && !e.buttons) { this.cross(p); this.cursorAt(p); } return; }
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, p);
    const g = this.g, s = this.st!;
    if (g.kind === "pinch" && g.pinch && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const d = Math.max(20, Math.abs(a!.y - b!.y));
      this.sureTo(g.pinch.c0 * (d / g.pinch.d0));
      return;
    }
    if (e.pointerId !== g.id) return;
    if (Math.hypot(p.x - g.x0, p.y - g.y0) > 6) g.moved = true;
    if (g.kind === "node") {
      if (!g.moved) return;
      const i = g.node, gate = s.gates[i];
      if (!gate) return;
      const price = this.snapY(i, clamp(p.y, 0, this.ph), e.altKey);
      const d = this.draft[i]!;
      if (price !== d.price) {
        this.draft[i] = { ...d, price, hollow: false };
        const dp = this.dpos[i]!;
        dp.y.set(this.Y(price), this.reduced ? 0 : 80, easeIO, performance.now());
        const b = this.hooks.band(i, price);
        if (b) { dp.lo.set(this.Ycl(b.lo), this.reduced ? 0 : 80, easeIO, performance.now()); dp.hi.set(this.Ycl(b.hi), this.reduced ? 0 : 80, easeIO, performance.now()); }
        this.hooks.onDraft(this.draft.map((x) => ({ ...x })), "edit");
      }
      this.kick();
      return;
    }
    if (g.kind !== "stroke") return;
    // The raw ink follows the finger; each gate it crosses sets that node.
    const m = this.xMap(), xn = Math.max(0, this.X(this.nowT(), m)), events = (e.getCoalescedEvents?.() ?? []).map((ce) => this.local(ce));
    for (const q0 of events.length ? events : [p]) {
      // Ink left of now sits on the now line.
      const q = { x: Math.max(q0.x, xn), y: q0.y };
      const prev = g.ink[g.ink.length - 1]!;
      g.ink.push([q.x, clamp(q.y, 0, this.ph)]);
      s.gates.forEach((gate, i) => {
        if (!drawable(gate)) return;
        const x = this.X(gate.t, m);
        if ((prev[0] - x) * (q.x - x) > 0 || prev[0] === q.x) return;
        const y = lerp(prev[1], clamp(q.y, 0, this.ph), (x - prev[0]) / (q.x - prev[0]));
        const price = this.snapY(i, y, true);
        const had = this.draft[i]!.price !== null;
        this.draft[i] = { price, hollow: false, dropped: false };
        const dp = this.dpos[i]!;
        dp.y = new Tw(this.Y(price));
        const b = this.hooks.band(i, price);
        if (b) { dp.lo = new Tw(this.Y(price)); dp.hi = new Tw(this.Y(price)); }
        if (!had && !this.reduced) { dp.pop = new Tw(0); dp.pop.set(1, 180, easePop, performance.now()); this.ripple(x, this.Y(price), false); navigator.vibrate?.(6); }
      });
    }
    g.lastX = p.x;
    this.kick();
  };

  private up = (e: PointerEvent) => {
    this.pointers.delete(e.pointerId);
    const g = this.g;
    if (!g) return;
    if (g.kind === "pinch") { if (this.pointers.size === 0) this.g = null; return; }
    if (e.pointerId !== g.id) return;
    clearTimeout(g.timer);
    this.g = null;
    this.yHoldUntil = performance.now() + 300;
    this.el.head.classList.remove("paused");
    this.host.parentElement?.classList.remove("drawing");
    const pending = this.pendingDraft;
    this.pendingDraft = null;
    if (g.kind === "node") {
      if (pending) {
        // The page changed the draft during the drag (a gate shut or moved on): its draft wins, with the dragged point kept if its gate still takes one.
        const mine = this.draft[g.node];
        const nodes = pending.nodes.map((n, i) => (i === g.node && g.moved && mine?.price != null && drawable(this.st!.gates[i]) ? { ...mine } : n));
        this.setDraft(nodes, "jump");
        if (g.moved) this.hooks.onDraft(this.draft.map((x) => ({ ...x })), "end");
      } else if (!g.moved) this.hooks.onSelect(this.st!.selected === g.node ? null : g.node);
      else this.hooks.onDraft(this.draft.map((x) => ({ ...x })), "end");
      this.kick();
      return;
    }
    // A stroke: fill the gates it did not reach, then morph the ink into the spline.
    const s = this.st!;
    // A point on a gate that shut during the stroke does not count.
    this.draft = this.draft.map((d, i) => (d.price !== null && !drawable(s.gates[i]) ? { price: null, hollow: false, dropped: false } : d));
    const set = this.draft.map((d, i) => (d.price !== null && drawable(s.gates[i]) ? i : -1)).filter((i) => i >= 0);
    if (!set.length) {
      // Nothing drawn: the old draft (or the page's newer one) comes back. A tap left of now says where to start.
      if (pending) this.setDraft(pending.nodes, pending.how); else this.draft = g.before;
      const other = !g.moved ? this.otherAt(g.x0, g.y0) : null;
      if (other) this.hooks.onOther?.(other);
      else if (g.left && !g.moved) this.hooks.onHint("left");
      this.kick(); return;
    }
    const m = this.xMap(), lastY = g.ink[g.ink.length - 1]![1], startP = this.headP.v || (s.price ?? 0);
    const first = set[0]!;
    s.gates.forEach((gate, i) => {
      if (this.draft[i]!.price !== null || !drawable(gate)) return;
      let price: number;
      if (i < first) { const w = (gate.t - this.nowT()) / Math.max(1, s.gates[first]!.t - this.nowT()); price = this.hooks.snap(i, lerp(startP, this.draft[first]!.price!, w)); }
      else price = this.snapY(i, lastY, true);
      this.draft[i] = { price, hollow: true, dropped: false };
      this.dpos[i]!.y = new Tw(this.Y(price));
      if (!this.reduced) { this.dpos[i]!.pop = new Tw(0); this.dpos[i]!.pop.set(1, 180, easePop, performance.now() + 120); }
    });
    // Snap pulls (median, live price) after the stroke.
    this.draft.forEach((d, i) => {
      if (d.price === null) return;
      const p2 = this.snapY(i, this.Y(d.price), e.altKey);
      if (p2 !== d.price) { this.draft[i] = { ...d, price: p2 }; this.dpos[i]!.y.set(this.Y(p2), this.reduced ? 0 : 120, easeIO, performance.now()); }
    });
    if (!this.reduced) {
      const inkPts: [number, number][] = [[this.X(this.nowT(), m), this.Y(startP)], ...g.ink];
      this.morph = { from: resample(inkPts, 64), at: performance.now() };
      // Brackets grow in, 40 ms apart.
      this.draft.forEach((d, i) => {
        if (d.price === null) return;
        const dp = this.dpos[i]!, b = this.hooks.band(i, d.price), y = this.Y(d.price), t0 = performance.now() + i * 40;
        if (!b) return;
        dp.lo = new Tw(y); dp.hi = new Tw(y);
        dp.lo.set(this.Ycl(b.lo), 220, easeOut, t0); dp.hi.set(this.Ycl(b.hi), 220, easeOut, t0);
        dp.lo.t0 = dp.hi.t0 = t0;
      });
    } else this.refreshBands(0, 0);
    this.hooks.onDraft(this.draft.map((x) => ({ ...x })), "stroke");
    this.kick();
  };

  /** The id of your other open line within 12 px of (x, y), if any. */
  private otherAt(x: number, y: number): string | null {
    const s = this.st;
    if (!s || !s.others.length) return null;
    const m = this.xMap();
    let best: string | null = null, bd = 12;
    for (const l of s.others) {
      if (!l.id) continue;
      const pts = [l.start, ...l.pts].map((p) => [this.X(p.t, m), this.Y(p.p)] as const);
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1]!, [bx, by] = pts[i]!, dx = bx - ax, dy = by - ay;
        const w = clamp(((x - ax) * dx + (y - ay) * dy) / Math.max(1e-9, dx * dx + dy * dy), 0, 1);
        const d = Math.hypot(x - (ax + w * dx), y - (ay + w * dy));
        if (d < bd) { bd = d; best = l.id; }
      }
    }
    return best;
  }

  private leave = () => { if (!this.g) { this.cross(null); this.svg.style.cursor = ""; } };

  /** Over a shut gate the pointer says no: that close takes no point. */
  private cursorAt(p: { x: number; y: number }) {
    const s = this.st;
    let no = false;
    if (s && s.drafting && !this.rp && p.y <= this.ph) { const m = this.xMap(); no = s.gates.some((g) => shut(g) && Math.abs(this.X(g.t, m) - p.x) <= 16); }
    this.svg.style.cursor = no ? "not-allowed" : "";
  }

  private wheel = (e: WheelEvent) => {
    if (!e.shiftKey || !this.st?.drafting) return;
    e.preventDefault();
    this.sureTo(this.hooks.sure() * Math.exp(-(e.deltaY || e.deltaX) * 0.002));
  };

  private sureTo(c: number) {
    let v = clamp(c, 0.2, 1.6);
    for (const stop of [0.35, 0.7, 1.2]) if (Math.abs(v - stop) <= 0.05) v = stop;
    if (Math.abs(v - this.hooks.sure()) < 0.005) return;
    this.hooks.onSure(Math.round(v * 100) / 100);
  }

  /** A y on gate i as a price: snapped to its bin, pulled onto the crowd's middle or the live price within 8 px. */
  private snapY(i: number, y: number, noPull: boolean): number {
    const s = this.st!, g = s.gates[i]!;
    let price = this.hooks.snap(i, this.P(y));
    if (!noPull) {
      const q = this.coneMeta ? coneAt(this.coneMeta, g.t) : null;
      if (q && Math.abs(this.Y(q[3]!) - y) <= 8) { price = this.hooks.snap(i, q[3]!); if (price !== this.draft[i]?.price) this.ripple(this.X(g.t), this.Y(price), true); }
      else if (s.price !== null && Math.abs(this.Y(s.price) - y) <= 8) price = this.hooks.snap(i, s.price);
    }
    return price;
  }
  /** A ring that grows and fades at one point (CSS, so it costs the loop nothing). Gold when it lands on the crowd's middle. */
  private ripple(x: number, y: number, gold: boolean) {
    if (this.reduced) return;
    const e = document.createElementNS(SVGNS, "circle");
    e.setAttribute("cx", x.toFixed(1)); e.setAttribute("cy", y.toFixed(1)); e.setAttribute("r", "14");
    e.setAttribute("class", `fx-ripple ${gold ? "gold" : ""}`);
    this.el.fx.appendChild(e);
    setTimeout(() => e.remove(), 420);
  }

  /** The desktop crosshair: the time, the band under the pointer, and where it sits in the cone. */
  private cross(p: { x: number; y: number } | null) {
    const el = this.el.cross;
    if (!p || !this.st || this.st.loading || this.rp || p.x > this.pw || p.y > this.ph || !this.coneMeta) { el.style.display = "none"; return; }
    const m = this.xMap(), t = this.T(p.x, m), price = this.P(p.y);
    const gi = this.st.gates.findIndex((g) => Math.abs(this.X(g.t, m) - p.x) < 16);
    const tt = gi >= 0 ? this.st.gates[gi]!.t : t;
    const q = coneAt(this.coneMeta, tt);
    let text = `${this.hooks.fmtTime(tt)} · ${this.hooks.fmtPrice(price)}`;
    if (gi >= 0) { const b = this.hooks.band(gi, price); if (b && Number.isFinite(b.lo) && Number.isFinite(b.hi)) text = `${this.hooks.fmtTime(tt)} · ${this.hooks.fmtRange(b.lo, b.hi)}`; }
    if (q) text += ` · ${zoneOf(q, price)}`;
    el.style.display = "";
    (el.querySelector("[data-cx]") as SVGLineElement).setAttribute("transform", `translate(${p.x.toFixed(1)} 0)`);
    (el.querySelector("[data-cy]") as SVGLineElement).setAttribute("transform", `translate(0 ${p.y.toFixed(1)})`);
    const tx = this.el.crossText;
    tx.textContent = text;
    const right = p.x > this.pw * 0.55;
    tx.setAttribute("x", String(right ? p.x - 8 : p.x + 8)); tx.setAttribute("y", String(Math.max(14, p.y - 8)));
    tx.setAttribute("text-anchor", right ? "end" : "start");
  }
}

/** A smooth path through points: quadratic curves through the midpoints, so the ink has no corners. */
function smoothPath(p: [number, number][]): string {
  if (p.length < 3) return p.length ? `M${p.map((q) => `${q[0].toFixed(1)} ${q[1].toFixed(1)}`).join(" L")}` : "";
  let d = `M${p[0]![0].toFixed(1)} ${p[0]![1].toFixed(1)}`;
  for (let i = 1; i < p.length - 1; i++) {
    const a = p[i]!, b = p[i + 1]!;
    d += ` Q${a[0].toFixed(1)} ${a[1].toFixed(1)} ${((a[0] + b[0]) / 2).toFixed(1)} ${((a[1] + b[1]) / 2).toFixed(1)}`;
  }
  const z = p[p.length - 1]!;
  return `${d} L${z[0].toFixed(1)} ${z[1].toFixed(1)}`;
}

/** An arc of radius r from 12 o'clock, clockwise, `f` of a full turn. */
function arcPath(r: number, f: number): string {
  if (f <= 0) return "";
  if (f >= 0.999) return `M0 ${-r}A${r} ${r} 0 1 1 0 ${r}A${r} ${r} 0 1 1 0 ${-r}`;
  const a = f * Math.PI * 2, x = r * Math.sin(a), y = -r * Math.cos(a);
  return `M0 ${-r}A${r} ${r} 0 ${f > 0.5 ? 1 : 0} 1 ${x.toFixed(2)} ${y.toFixed(2)}`;
}
