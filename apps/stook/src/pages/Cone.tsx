// The Cone: the crowd's forecast for a price over the next hour, drawn as a
// fan from the four open 15-minute rounds. Swipe one line through it; one
// signature places four calls, one per close. Each point pays on its own.
// Same 15-minute rounds, fees and payouts as before: only the way in is new.
// One page per table (?t=ZCAT, ?t=SI): a coin, the price it follows, its series.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Link, useLocation } from "react-router-dom";
import { useWallet } from "@solana/wallet-adapter-react";
import "../web/cone.css";
import { useRush, type HeldCall, type RushData } from "../hooks/useRush";
import { useHoldings, useSeries } from "../hooks/useChain";
import { buildCone, coneAt, type Cone as ConeShape } from "../lib/cone";
import { CONE_TABLES, coneTable, type ConeTable } from "../lib/rush";
import { coinBySymbol, mintOf as mintOfCoin } from "../lib/coins";
import { binMid, mockPrice, mockRound, type RushRound } from "../lib/rushGrid";
import { toUsd } from "../lib/usd";
import { Title } from "../components/Title";
import { ConePlot, type NodeAria } from "../components/cone/ConePlot";
import type { ConeEngine, DraftNode, EngineGate, EngineHooks, EngineState, GhostDraw, Pt } from "../components/cone/engine";
import { bandFor, cOf, snapPrice, SURE_C, quotePath, usdToBase, useLineSell, usePath, type PathPoint, type SellPick, type Sure, type SureName } from "../components/cone/pathApi";
import { coneMock, makeClock, mockConeData, mockFinished, mockHistory, mockYours } from "../components/cone/mock";
import { focusOf, ghostPath, hm, legResult, mmss, money, multText, raceShape, rangeShort, rangeText, scoreLine, type GhostLine, type LegResult, type PlacedLine } from "../components/cone/model";
import { Bot, Dock, GhostRace, HowCone, Readout, ResultCard, type CellView, type DockProps } from "../components/cone/Parts";
import { CollectButton } from "../components/cone/Collect";
import { useGhosts } from "../components/cone/useGhosts";
import { YourLines } from "../components/cone/Lines";
import { ConeTables, type TableStatus } from "../components/cone/Tables";
import { placedOf, roundFromLadder, yourLines, type RoundHold, type SavedLine, type YourLine, type YourPoint } from "../components/cone/yours";
import { stook } from "@sooth/sdk-solana";

const EMPTY: DraftNode = { price: null, hollow: false, dropped: false };
const HINT_KEY = "cone-hint-seen";
/** A draft is kept per table. */
const draftKey = (sym: string) => `cone-draft-${sym}`;
/** Lines placed from this page, kept so a return visit rebuilds only those (not calls placed elsewhere). */
const LINES_KEY = "cone-lines";
const savedLines = (): SavedLine[] => { try { const v = JSON.parse(localStorage.getItem(LINES_KEY) ?? "[]") as SavedLine[]; return Array.isArray(v) ? v : []; } catch { return []; } };
function saveLine(l: SavedLine, now: number) {
  // Keep two hours: a line lasts one.
  const keep = savedLines().filter((x) => x.id !== l.id && Math.max(...x.legs.map((g) => g.settlesAt)) > now - 7200);
  try { localStorage.setItem(LINES_KEY, JSON.stringify([...keep, l].slice(-20))); } catch { /* private mode */ }
}
const store = {
  get(k: string): string | null { try { return sessionStorage.getItem(k) ?? localStorage.getItem(k); } catch { return null; } },
  set(k: string, v: string | null, local = false) { try { const s = local ? localStorage : sessionStorage; if (v === null) s.removeItem(k); else s.setItem(k, v); } catch { /* private mode */ } },
};
const usdShort = (v: number) => (Number.isInteger(v) ? `$${v}` : money(v));
/** Practice calls held, by round key: a placed line, a sale and a collect change them. */
type HeldBy = Record<string, HeldCall[]>;
const addHeld = (by: HeldBy, round: string, c: HeldCall): HeldBy => {
  const list = by[round] ?? [], was = list.find((x) => x.key === c.key);
  return { ...by, [round]: was ? list.map((x) => (x === was ? { ...x, shares: x.shares + c.shares, paid: x.paid + c.paid } : x)) : [...list, c] };
};
/** The open gate rule: open, and at least 90 s before its lock. */
const isOpen = (r: RushRound, now: number) => r.status === "open" && r.p0 > 0 && r.locksAt - now >= 90;
/** A gate past its open window: it takes no point. */
const isShut = (g: EngineGate) => g.state === "locking" || g.state === "locked" || g.state === "closing";
const binOf = (r: RushRound, price: number) => Math.max(0, Math.min(63, Math.floor(Math.log(price / r.p0) / (r.stepBps / 10_000)) + 32));

/** On a phone, after the first stroke, scroll just enough that the chart and the four cells under it sit above the open dock. */
function fitAboveDock() {
  if (innerWidth >= 1024) return;
  const card = document.querySelector(".cone-card"), cells = document.querySelector(".cone-readout"), rows = document.querySelector<HTMLElement>(".cone-dock-rows"), bar = document.querySelector<HTMLElement>(".cone-dock-bar");
  if (!card || !cells || !rows || !bar) return;
  const r = card.getBoundingClientRect(), bottom = cells.getBoundingClientRect().bottom, top = innerHeight - rows.offsetHeight - bar.offsetHeight;
  const by = Math.min(bottom - top + 8, r.top - 8);
  if (by > 4) scrollBy({ top: by, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

function useClock(clock: () => number, ms: number): number {
  const [now, setNow] = useState(() => Math.floor(clock()));
  useEffect(() => { const t = setInterval(() => setNow(Math.floor(clock())), ms); return () => clearInterval(t); }, [clock, ms]);
  return now;
}

/** Practice with one table: a made-up second one, so the picker shows. */
const MOCK_TABLES: ConeTable[] = [
  { sym: "ZCAT", anchor: "ZEC", coin: coinBySymbol("ZCAT"), series: null },
  { sym: "SI", anchor: "NVDAx", coin: coinBySymbol("SI"), series: null },
];

export function Cone() {
  const loc = useLocation();
  const mock = useMemo(() => coneMock(loc.search), []); // eslint-disable-line react-hooks/exhaustive-deps
  const practice = mock !== 0;
  const tables = practice && CONE_TABLES.length < 2 ? MOCK_TABLES : CONE_TABLES;
  const want = new URLSearchParams(loc.search).get("t");
  const table = practice && tables === MOCK_TABLES ? tables.find((t) => !!want && t.sym === want.toUpperCase()) ?? tables[0]! : coneTable(want);
  // A new table is a new page: its own draft, lines and engine.
  return <ConePage key={table.sym} table={table} tables={tables} mock={mock} />;
}

function ConePage({ table, tables, mock }: { table: ConeTable; tables: ConeTable[]; mock: ReturnType<typeof coneMock> }) {
  const loc = useLocation();
  const practice = mock !== 0;
  const A = table.anchor, DRAFT_KEY = draftKey(table.sym);
  const coinMint = useMemo(() => (table.coin ? mintOfCoin(table.coin) : null), [table]);
  const clock = useMemo(() => makeClock(mock), [mock]);
  const now = useClock(clock, mock === 3 ? 250 : 1000);
  const live = useRush(table);
  // Practice: made-up lines and calls of yours, so the panel has something to show.
  const seed = useMemo(() => (practice ? mockYours(Math.floor(clock())) : null), [practice, clock]);
  const [pHeld, setPHeld] = useState<HeldBy>(() => seed?.held ?? {});
  const [pSaved, setPSaved] = useState<SavedLine[]>(() => seed?.saved ?? []);
  const data: RushData = useMemo(() => {
    if (!practice) return live;
    const d = mockConeData(now, mock);
    return { ...d, cols: d.cols.map((c) => ({ ...c, held: pHeld[c.round.key] ?? [] })) };
  }, [practice, now, mock, live, pHeld]);
  const series = useSeries(practice ? null : table.series);
  const learned = mock === "soon" ? 12 : series.data?.observations ?? null;

  // ── the real price, as it arrives ──────────────────────────────────────────
  const liveHist = useRef<Pt[]>([]);
  if (!practice && data.price !== null) {
    const h = liveHist.current, last = h[h.length - 1];
    if (!last || (last.t < now && (last.p !== data.price || now - last.t >= 15))) { h.push({ t: now, p: data.price }); if (h.length > 2000) h.splice(0, h.length - 2000); }
  }
  const history = useMemo(() => (practice ? mockHistory(now - 5400, now, mock === 3 ? 15 : 10) : liveHist.current.slice()), [practice, now, mock]);
  const truthAt = useCallback((t: number): number | null => {
    if (practice) return t <= now ? mockPrice(t) : null;
    let best: Pt | null = null;
    for (const h of liveHist.current) if (Math.abs(h.t - t) <= 60 && (!best || Math.abs(h.t - t) < Math.abs(best.t - t))) best = h;
    return best?.p ?? null;
  }, [practice, now]);

  // Rounds seen, so a line can read its result after its round leaves the screen.
  const seenRounds = useRef(new Map<string, RushRound>());
  for (const c of data.cols) seenRounds.current.set(c.round.key, c.round);
  const extraRounds = useRef(new Map<string, RushRound>());
  const roundOf = useCallback((key: string, index: number): RushRound | null => extraRounds.current.get(key) ?? (practice ? mockRound(index, now) : seenRounds.current.get(key) ?? null), [practice, now]);

  // ── the four gates and the cone ────────────────────────────────────────────
  const cols = useMemo(() => data.cols.filter((c) => !c.past).slice(0, 4), [data.cols]);
  const warming = data.state === "soon";
  // While the rounds warm up, no gate takes a point: the cone is a dim sample.
  const gates: EngineGate[] = useMemo(() => cols.map((c) => {
    const r = c.round, ok = !warming && r.p0 > 0 && r.probs.length === 64 && r.status !== "seeding";
    return { roundIndex: r.index, t: r.settlesAt, locksAt: r.locksAt, p0: r.p0, stepBps: r.stepBps, probs: ok ? r.probs : null,
      state: r.status === "settled" ? "settled" : r.status === "void" ? "void" : !ok ? "seeding" : now >= r.settlesAt ? "closing" : now >= r.locksAt ? "locked" : r.locksAt - now < 90 ? "locking" : "open" };
  }), [cols, now, warming]);
  const gatesRef = useRef(gates); gatesRef.current = gates;
  const colsRef = useRef(cols); colsRef.current = cols;
  const [samples, setSamples] = useState(180);
  const price = data.price ?? cols.find((c) => c.round.p0 > 0)?.round.p0 ?? null;
  // The cone is rebuilt when the rounds, their odds or the price change, and every 15 s so its start keeps up with the clock.
  // Not every tick: a new cone is work for the plot, and an idle page should draw once a second at most.
  const nowRef = useRef(now); nowRef.current = now;
  const roundSig = cols.map((c) => `${c.round.key}:${c.round.status}:${c.round.p0}:${c.round.probs.join(",")}`).join("|");
  const cone: ConeShape | null = useMemo(() => {
    const t = nowRef.current;
    if (warming) { const p = price ?? 420, rounds = [1, 2, 3, 4].map((k) => mockRound(Math.floor(t / 900) + k, t)); const f = p / mockPrice(t); return buildCone(p, t, rounds.map((r) => ({ ...r, p0: r.p0 * f })), samples); }
    if (!price || data.state !== "ready") return null;
    return buildCone(price, t, colsRef.current.map((c) => c.round), samples);
  }, [warming, price, roundSig, Math.floor(now / 15), samples, data.state]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── your draft ─────────────────────────────────────────────────────────────
  const [draftBy, setDraftBy] = useState<Record<number, DraftNode>>({});
  const [sure, setSure] = useState<Sure>("pretty");
  const sureRef = useRef(sure); sureRef.current = sure;
  const [spend, setSpend] = useState(1);
  const [spendMode, setSpendMode] = useState<"per" | "total">("per");
  const [selected, setSelected] = useState<number | null>(null);
  const [undo, setUndo] = useState<Record<number, DraftNode> | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [firstHint, setFirstHint] = useState(() => store.get(HINT_KEY) === null);
  const [lines, setLines] = useState<PlacedLine[]>([]);
  const [drafting, setDrafting] = useState(true);
  const eng = useRef<ConeEngine | null>(null);
  const walletKey = useWallet().publicKey;
  const wallet = walletKey?.toBase58() ?? null;

  const draftArr = useMemo(() => gates.map((g) => draftBy[g.roundIndex] ?? EMPTY), [gates, draftBy]);
  const hasDraft = drafting && draftArr.some((d) => d.price !== null);
  const toBy = useCallback((nodes: DraftNode[]) => { const o: Record<number, DraftNode> = {}; nodes.forEach((n, i) => { const g = gatesRef.current[i]; if (g && n.price !== null) o[g.roundIndex] = n; }); return o; }, []);
  const pushDraft = useCallback((by: Record<number, DraftNode>, how: "jump" | "detent" | "sure" | "new") => {
    setDraftBy(by);
    eng.current?.setDraft(gatesRef.current.map((g) => by[g.roundIndex] ?? EMPTY), how);
  }, []);
  // Gates move on when a round closes: the engine follows by round, not by slot.
  const gateKey = gates.map((g) => g.roundIndex).join(",");
  useEffect(() => { eng.current?.setDraft(draftArr, "jump"); }, [gateKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // A gate that shuts while you draw loses its point at once: the chart greys its lane and the bot says why.
  // Its point never comes back by itself; the gate leaves the chart when its round closes.
  const shutSig = gates.map((g) => `${g.roundIndex}:${isShut(g) ? 1 : 0}`).join(",");
  useEffect(() => {
    const gone = gates.filter((g) => isShut(g) && draftBy[g.roundIndex]?.price != null);
    if (!gone.length) return;
    const next = { ...draftBy };
    for (const g of gone) delete next[g.roundIndex];
    pushDraft(next, "jump");
    if (gone.some((g) => g.roundIndex === gatesRef.current[selected ?? -1]?.roundIndex)) setSelected(null);
  }, [shutSig]); // eslint-disable-line react-hooks/exhaustive-deps
  // A new gate joins on the right when a round closes: the chart fades it in, its cell slides in, the bot names it.
  const [joined, setJoined] = useState<number | null>(null);
  const prevGates = useRef<number[] | null>(null);
  useEffect(() => {
    const was = prevGates.current, ids = gates.map((g) => g.roundIndex);
    prevGates.current = ids;
    if (!was || !was.length) return;
    const fresh = gates.filter((g) => !was.includes(g.roundIndex));
    if (fresh.length) setJoined(fresh[fresh.length - 1]!.t);
  }, [gateKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (joined === null) return; const t = setTimeout(() => setJoined(null), 8000); return () => clearTimeout(t); }, [joined]);
  // A sure change: the ribbon and brackets tween.
  useEffect(() => { eng.current?.setDraft(draftArr, "sure"); }, [sure]); // eslint-disable-line react-hooks/exhaustive-deps
  // The undo chip lasts 5 s.
  useEffect(() => { if (!undo) return; const t = setTimeout(() => setUndo(null), 5000); return () => clearTimeout(t); }, [undo]);
  useEffect(() => { if (!hint) return; const t = setTimeout(() => setHint(null), 2500); return () => clearTimeout(t); }, [hint]);

  // A draft survives the hop into a wallet app.
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !gates.length || !gates.some((g) => g.probs)) return;
    restored.current = true;
    const raw = store.get(DRAFT_KEY);
    if (!raw) return;
    try {
      const by = JSON.parse(raw) as Record<number, DraftNode>;
      const keep = Object.fromEntries(Object.entries(by).filter(([k]) => gates.some((g) => g.roundIndex === Number(k) && g.probs && g.state === "open")));
      if (Object.keys(keep).length) pushDraft(keep, "new");
    } catch { /* ignore */ }
  }, [gates, pushDraft]);
  useEffect(() => { store.set(DRAFT_KEY, hasDraft ? JSON.stringify(draftBy) : null); }, [draftBy, hasDraft]);

  // ── quote and send (part B) ───────────────────────────────────────────────
  const points: PathPoint[] | null = useMemo(() => {
    if (!hasDraft) return null;
    return gates.map((g) => { const d = draftBy[g.roundIndex]; return d?.price != null ? { roundIndex: g.roundIndex, price: d.price } : null; }).filter((x): x is PathPoint => !!x);
  }, [hasDraft, gates, draftBy]);
  const dropped = useMemo(() => Object.entries(draftBy).filter(([, d]) => d.dropped).map(([k]) => Number(k)), [draftBy]);
  const openCount = useMemo(() => (points ?? []).filter((p) => { const c = cols.find((x) => x.round.index === p.roundIndex); return c && isOpen(c.round, now) && !dropped.includes(p.roundIndex); }).length, [points, cols, now, dropped]);
  const spendPerPoint = useMemo(() => {
    const per = spendMode === "per" ? spend : spend / Math.max(1, openCount);
    return usdToBase(per, data) ?? 0n;
  }, [spend, spendMode, openCount, data]);
  const path = usePath({ data, points, spendPerPoint, sure, dropped, coin: table.sym });
  const q = path.quote;
  const usdOf = useCallback((u: bigint) => (data.usd !== null ? toUsd(u, data.decimals, data.usd) : null), [data.usd, data.decimals]);
  // What each "how sure" would pay on average, for the labels under the choices.
  const sureMult = useMemo(() => {
    const out = { sure: null, pretty: null, unsure: null } as Record<SureName, number | null>;
    if (!points) return out;
    for (const s of ["sure", "pretty", "unsure"] as const) {
      const pq = quotePath(data.cols, points, spendPerPoint, s, { now: data.now, dropped });
      const inc = pq.legs.filter((l) => l.included && l.mult > 0);
      out[s] = inc.length ? inc.reduce((a, l) => a + l.mult, 0) / inc.length : null;
    }
    return out;
  }, [points, spendPerPoint, dropped, Math.floor(now / 5)]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── your lines: saved lines matched to the calls still held ──────────────
  const holdings = useHoldings(practice ? null : walletKey ?? null);
  const seriesKey = practice ? null : table.series;
  const [savedTick, setSavedTick] = useState(0);
  const saved = useMemo(() => (practice ? pSaved : wallet ? savedLines().filter((x) => x.wallet === wallet) : []), [practice, pSaved, wallet, savedTick]); // eslint-disable-line react-hooks/exhaustive-deps
  const holds: RoundHold[] | null = useMemo(() => {
    const out: RoundHold[] = data.cols.map((c) => ({ round: c.round, terms: c.ladder ?? c.mock ?? null, held: c.held }));
    const seen = new Set(out.map((h) => h.round.key));
    if (practice) {
      for (const [key, held] of Object.entries(pHeld)) {
        if (seen.has(key) || !held.length) continue;
        const r = mockRound(Number(key.slice(5)), now);
        out.push({ round: seed?.voids.includes(key) ? { ...r, status: "void", settledBin: null } : r, terms: null, held });
      }
    } else {
      if (!wallet) return [];
      if (!holdings.data) return null;
      for (const h of holdings.data) {
        const k = h.pubkey.toBase58();
        if (seen.has(k) || !seriesKey || !h.ladder.series.equals(seriesKey)) continue;
        const held = h.positions.filter((r) => r.position.shares > 0n).map((r) => ({ key: r.pubkey.toBase58(), shape: r.position.shape, shares: r.position.shares, paid: r.position.netPaid }));
        if (held.length) out.push({ round: roundFromLadder(k, h.ladder), terms: null, held });
      }
    }
    for (const h of out) extraRounds.current.set(h.round.key, h.round);
    return out;
  }, [data.cols, practice, pHeld, now, seed, wallet, holdings.data, seriesKey]);
  const mine: YourLine[] | null = useMemo(() => (holds ? yourLines(saved, holds, now, practice ? undefined : data.transferFee) : null), [holds, saved, now, practice, data.transferFee]);
  const [focusId, setFocusId] = useState<string | null>(null);
  const focusLine = useMemo(() => {
    if (!focusId) return null;
    const own = lines.find((l) => l.id === focusId);
    if (own) return own;
    const m = mine?.find((l) => l.id === focusId);
    return m ? placedOf(m, truthAt) : null;
  }, [focusId, lines, mine]); // eslint-disable-line react-hooks/exhaustive-deps
  const active = !drafting ? focusLine ?? lines[lines.length - 1] ?? null : null;
  const resultsOf = useCallback((l: PlacedLine): LegResult[] => l.legs.map((leg) => legResult(leg, roundOf(leg.key, leg.roundIndex), now, truthAt(leg.settlesAt), usdOf)), [roundOf, now, truthAt, usdOf]);
  const results = useMemo(() => (active ? resultsOf(active) : null), [active, resultsOf]);
  const score = useMemo(() => (active && results ? scoreLine(active, results) : null), [active, results]);

  // Returning mid-hour: the newest line still in play goes on the chart, with no entry animation.
  const rebuilt = useRef<string | null>(null);
  useEffect(() => {
    const who = practice ? "practice" : wallet;
    if (!who || rebuilt.current === who || !mine || data.state !== "ready" || lines.length || !price) return;
    rebuilt.current = who;
    if (practice) return;
    const want = new URLSearchParams(loc.search).get("line");
    const back = (want && mine.find((l) => l.id === want)) || mine.find((l) => !l.single && l.settled < l.points.length);
    if (back) { setFocusId(back.id); setDrafting(false); }
  }, [practice, wallet, mine, data.state, lines.length, price, loc.search]);

  // Selling from the panel. In practice the made-up calls shrink.
  const onPracticeSold = useCallback((picks: SellPick[]) => setPHeld((by) => {
    const next = { ...by };
    for (const p of picks) next[p.ladder] = (next[p.ladder] ?? []).flatMap((c) => (c.shape.lo === p.shape.lo && c.shape.hi === p.shape.hi && c.shape.h === p.shape.h ? (c.shares - p.shares > 0n ? [{ ...c, shares: c.shares - p.shares, paid: (c.paid * (c.shares - p.shares)) / c.shares }] : []) : [c]));
    return next;
  }), []);
  const seller = useLineSell(data, onPracticeSold);
  const sellPoints = (l: YourLine, pts: YourPoint[]) => { void seller.sell(l.id, pts.map((x) => ({ ladder: x.ladder, shape: x.shape, shares: x.shares }))); };
  const focusMine = (l: YourLine) => {
    eng.current?.stopReplay(); setReplay(null);
    setFocusId(l.id); setDrafting(false); setSelected(null);
    document.querySelector(".cone-card")?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "nearest" });
  };
  const collectFor = (l: YourLine) => {
    const done = l.points.filter((x) => x.owed !== null), keys = [...new Set(done.map((x) => x.ladder))];
    const owed = done.reduce((a, x) => a + (x.owed ?? 0n), 0n), payUsd = usdOf(owed) ?? 0;
    return <CollectButton mint={coinMint} keys={keys} payUsd={payUsd} practice={practice} done={false} empty="Clear settled points"
      onDone={() => { if (practice) setPHeld((by) => Object.fromEntries(Object.entries(by).map(([k, v]) => [k, keys.includes(k) ? [] : v]))); setLines((ls) => ls.map((x) => (x.id === l.id ? { ...x, collected: true } : x))); }} />;
  };

  // ?mock=result / ?mock=perfect: a finished line, played back on load.
  const finished = useMemo(() => (mock === "result" || mock === "perfect" ? mockFinished(now, mock === "perfect") : null), [mock]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (finished) { setLines([finished.line]); setDrafting(false); } }, [finished]);

  // ── cells under their gates ────────────────────────────────────────────────
  // On a wide screen each cell sits under its own gate, so cell and dot read as one.
  // The engine reports its x scale after each frame; the cells move with no React render.
  const readoutRef = useRef<HTMLDivElement>(null);
  const xMap = useRef<{ t0: number; k: number; w: number } | null>(null);
  const placeCells = useCallback(() => {
    const el = readoutRef.current, m = xMap.current;
    if (!el) return;
    const kids = Array.from(el.children) as HTMLElement[];
    const xs = kids.map((c) => (m ? (Number(c.dataset.t) - m.t0) * m.k : NaN));
    let gap = Infinity;
    for (let i = 1; i < xs.length; i++) gap = Math.min(gap, xs[i]! - xs[i - 1]!);
    const total = el.clientWidth, cw = Math.min(200, gap - 8);
    const fits = innerWidth >= 1024 && !!m && kids.length > 0 && xs.every((x) => Number.isFinite(x)) && cw >= 120;
    el.classList.toggle("aligned", fits);
    kids.forEach((c, i) => {
      // +1: the chart card's border.
      if (fits) { c.style.width = `${cw}px`; c.style.left = `${Math.round(Math.max(0, Math.min(total - cw, xs[i]! + 1 - cw / 2)))}px`; }
      else { c.style.width = ""; c.style.left = ""; }
    });
  }, []);
  useLayoutEffect(placeCells);
  useEffect(() => { addEventListener("resize", placeCells); return () => removeEventListener("resize", placeCells); }, [placeCells]);

  // ── engine hooks ───────────────────────────────────────────────────────────
  const [replay, setReplay] = useState<{ step: number; done: boolean; ghosts: boolean; still: boolean } | null>(null);
  const placeRef = useRef<() => void>(() => {});
  const hooks: EngineHooks = useMemo(() => ({
    clock,
    band: (i, p) => { const c = colsRef.current[i]; if (!c || c.round.p0 <= 0) return null; const b = bandFor(c.round, p, sureRef.current); return { lo: b.lo, hi: b.hi }; },
    snap: (i, p) => { const c = colsRef.current[i]; return c && c.round.p0 > 0 ? snapPrice(c.round, p) : p; },
    onDraft: (nodes, why) => {
      const by = toBy(nodes);
      if (why === "stroke") {
        setDraftBy((prev) => { if (Object.values(prev).some((d) => d.price !== null)) setUndo(prev); return by; });
        setFirstHint(false); store.set(HINT_KEY, "1", true);
        setSelected(null);
        requestAnimationFrame(() => setTimeout(fitAboveDock, 300));
      } else setDraftBy(by);
    },
    onSelect: (i) => setSelected(i),
    onDrop: (i) => setDraftBy((prev) => {
      const g = gatesRef.current[i];
      if (!g || !prev[g.roundIndex]) return prev;
      const next = { ...prev, [g.roundIndex]: { ...prev[g.roundIndex]!, dropped: !prev[g.roundIndex]!.dropped } };
      eng.current?.setDraft(gatesRef.current.map((x) => next[x.roundIndex] ?? EMPTY), "jump");
      return next;
    }),
    onHint: () => setHint("Start to the right of now."),
    onSure: (c) => setSure((Object.entries(SURE_C).find(([, v]) => Math.abs(v - c) < 0.001)?.[0] as SureName | undefined) ?? c),
    sure: () => cOf(sureRef.current),
    onReplay: (step, done) => setReplay((r) => (r ? { ...r, step, done } : r)),
    fmtTime: hm,
    fmtPrice: (p) => money(p),
    fmtRange: rangeText,
    onXMap: (t0, k, w) => { xMap.current = { t0, k, w }; placeCells(); },
  }), [clock, toBy]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── what the plot draws ────────────────────────────────────────────────────
  const ghosts = useGhosts(table.series, now, practice, data.state === "ready" || !!finished);
  const lineTruth = useCallback((l: PlacedLine): Pt[] => (practice ? mockHistory(l.placedAt - 900, Math.min(now, l.legs[l.legs.length - 1]!.settlesAt + 30), 10) : liveHist.current.filter((h) => h.t >= l.placedAt - 900)), [practice, now]);
  const ghostDraws = useCallback((l: PlacedLine, upTo: number): GhostDraw[] => {
    if (!ghosts?.length) return [];
    const closes = l.legs.map((leg) => ({ t: leg.settlesAt, truth: leg.settlesAt <= upTo ? truthAt(leg.settlesAt) : null }));
    return ghosts.slice(0, 5).map((g, k) => ({ pts: ghostPath(g, l.start, closes), lead: k === 0 }));
  }, [ghosts, truthAt]);
  const focus = useMemo(() => (active && results && score ? focusOf(active, results, score.perfect) : null), [active, results, score]);
  const others = useMemo(() => (mine ?? []).filter((l) => !l.single && l.start && l.id !== active?.id && `held-${l.id}` !== active?.id && l.settled === 0 && l.placedAt !== null && l.placedAt > now - 1800).slice(0, 3)
    .map((l) => ({ start: l.start!, pts: l.points.map((x) => ({ t: x.settlesAt, p: x.price })), gold: false })), [mine, active]);
  const [sending, setSending] = useState(false);
  const state: EngineState = useMemo(() => ({
    now, price: warming ? price ?? 420 : price, cone, history, gates, drafting, placed: focus, others,
    ghosts: [],
    window: active ? [active.placedAt - 900, active.legs[active.legs.length - 1]!.settlesAt] : null,
    sending: sending || path.stage === "wallet" || path.stage === "sending", dim: warming, loading: data.state === "loading" || (!cone && !warming), selected,
    late: !!results?.some((r) => r.state === "late"),
  }), [now, price, cone, history, gates, drafting, focus, others, active, sending, path.stage, warming, data.state, selected, results]);

  // ── actions ────────────────────────────────────────────────────────────────
  const stepNode = useCallback((i: number, d: number) => {
    const c = cols[i], node = draftArr[i];
    if (!c || !node || node.price === null || c.round.p0 <= 0) return;
    const b = Math.max(0, Math.min(63, binOf(c.round, node.price) + d));
    pushDraft({ ...draftBy, [c.round.index]: { ...node, price: binMid(c.round, b), hollow: false } }, "detent");
  }, [cols, draftArr, draftBy, pushDraft]);
  const medianOf = useCallback((i: number) => { const g = gates[i]; const qq = g && cone ? coneAt(cone, g.t) : null; return qq ? qq[3]! : null; }, [gates, cone]);
  const follow = () => {
    const by: Record<number, DraftNode> = {};
    gates.forEach((g, i) => { const m = medianOf(i), c = cols[i]; if (m !== null && c && g.probs && g.state === "open") by[g.roundIndex] = { price: snapPrice(c.round, m), hollow: false, dropped: draftBy[g.roundIndex]?.dropped ?? false }; });
    pushDraft(by, hasDraft ? "sure" : "new");
  };
  const clear = () => { if (hasDraft) setUndo(draftBy); pushDraft({}, "jump"); setSelected(null); };
  const raceThem = (g: GhostLine) => {
    if (!price) return;
    const shape = raceShape(g, price), by: Record<number, DraftNode> = {};
    gates.forEach((gt, i) => { const c = cols[i], p = shape[i]; if (c && gt.probs && gt.state === "open" && p) by[gt.roundIndex] = { price: snapPrice(c.round, p), hollow: false, dropped: false }; });
    setDrafting(true); pushDraft(by, "new");
    document.querySelector(".cone-card")?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "nearest" });
  };
  const place = async () => {
    if (!q) return;
    if (path.error?.kind === "moved") path.confirmMoved();
    setSending(true);
    const quoteAt = q, cone0 = cone, startP = price ?? 0;
    const r = await path.send();
    setSending(false);
    if (!r) return;
    const legs = quoteAt.legs.map((l) => ({
      roundIndex: l.roundIndex, key: l.key, settlesAt: l.settlesAt, locksAt: l.locksAt, price: draftBy[l.roundIndex]?.price ?? (l.lo + l.hi) / 2, bins: l.bins, lo: l.lo, hi: l.hi, chance: l.chance,
      included: l.included && r.placed.includes(l.roundIndex), spend: l.spend, pays: l.pays, mult: l.mult,
    }));
    const id = r.sigs[0] ?? `line-${now}`;
    const keep: SavedLine = { id, wallet: wallet ?? "practice", placedAt: now, start: { t: now, p: startP }, sure: cOf(sure), sigs: r.sigs, legs: legs.filter((l) => l.included).map((l) => ({ key: l.key, roundIndex: l.roundIndex, bins: l.bins, price: l.price, settlesAt: l.settlesAt })) };
    if (!practice && wallet) { saveLine(keep, now); setSavedTick((n) => n + 1); }
    if (practice) {
      setPSaved((ss) => [...ss, keep]);
      setPHeld((by) => quoteAt.legs.filter((l) => l.included && r.placed.includes(l.roundIndex)).reduce((b, l) => addHeld(b, l.key, { key: `pos-${l.key}-${l.bins[0]}-${l.bins[1]}`, shape: stook.band(l.bins[0], l.bins[1]), shares: l.shares, paid: l.cost }), by));
    }
    setFocusId(null);
    setLines((ls) => [...ls, { id, placedAt: now, start: { t: now, p: startP }, sure: cOf(sure), legs, cone: cone0, sigs: r.sigs, collected: false }]);
    setDrafting(false); setDraftBy({}); setSelected(null); setUndo(null);
    store.set(DRAFT_KEY, null);
  };
  placeRef.current = () => { void place(); };
  // A draft left when a line was shown comes back.
  const drawAnother = () => { setDrafting(true); setFocusId(null); pushDraft(draftBy, "jump"); setReplay(null); eng.current?.stopReplay(); };
  const reduced = typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const watch = (withGhosts: boolean) => {
    if (!active || !results || !score) return;
    const f = focusOf(active, results, score.perfect);
    setReplay({ step: 0, done: false, ghosts: withGhosts, still: reduced });
    eng.current?.replay({ line: f, truth: lineTruth(active), cone: active.cone, win: [active.placedAt - 900, active.legs[active.legs.length - 1]!.settlesAt], ghosts: withGhosts ? ghostDraws(active, Infinity) : [], step: reduced ? 0 : undefined });
    document.querySelector(".cone-card")?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "nearest" });
  };
  // The finished practice line plays back once the engine is up.
  const autoPlayed = useRef(false);
  const watchRef = useRef(watch); watchRef.current = watch;
  useEffect(() => { if (finished && active && results && !autoPlayed.current && eng.current) { autoPlayed.current = true; setTimeout(() => watchRef.current(true), 700); } });
  // The replay's score lands, holds, and goes.
  useEffect(() => { if (replay?.done && !replay.still) { const t = setTimeout(() => setReplay(null), 2200); return () => clearTimeout(t); } }, [replay?.done, replay?.still]);

  const onNodeKey = (i: number, e: KeyboardEvent<SVGGElement>) => {
    const k = e.key;
    if (k === "ArrowUp" || k === "ArrowDown") { e.preventDefault(); stepNode(i, (k === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 5 : 1)); }
    else if (k === "Home") { e.preventDefault(); const m = medianOf(i), c = cols[i], n = draftArr[i]; if (m !== null && c && n) pushDraft({ ...draftBy, [c.round.index]: { ...n, price: snapPrice(c.round, m), hollow: false } }, "detent"); }
    else if (k === "[" || k === "]") { e.preventDefault(); const order: SureName[] = ["sure", "pretty", "unsure"], at = typeof sure === "number" ? 1 : order.indexOf(sure); setSure(order[Math.max(0, Math.min(2, at + (k === "]" ? 1 : -1)))]!); }
    else if (k === "Enter") { e.preventDefault(); placeRef.current(); }
    else if (k === "Escape") setSelected(null);
  };
  const nodeAria: (NodeAria | null)[] = gates.map((g, i) => {
    const d = draftArr[i];
    if (!drafting || !d || d.price === null) return null;
    const leg = q?.legs.find((l) => l.roundIndex === g.roundIndex), r = cols[i]!.round, out = g.state !== "open";
    return { label: `${hm(g.t)} close`, value: `${leg ? rangeText(leg.lo, leg.hi) : money(d.price)}${leg ? `, ${Math.round(leg.chance * 100)}% chance` : ""}${out ? ". Locked, not placed" : ""}`, now: d.price, min: binMid(r, 0), max: binMid(r, 63), disabled: out };
  });

  // ── words ──────────────────────────────────────────────────────────────────
  const included = q?.legs.filter((l) => l.included) ?? [];
  const firstOut = q?.legs.find((l) => !l.included && l.why !== "dropped" && l.why !== "too-small");
  const spendUsd = included.length ? (spendMode === "per" ? spend * included.length : spend) : 0;
  const maxPaysUsd = q ? usdOf(q.maxPays) : null;
  const avgChance = included.length ? included.reduce((a, l) => a + l.chance, 0) / included.length : 0;
  const maxMult = Math.max(0, ...included.map((l) => l.mult));
  const nearMid = included.length > 0 && included.every((l) => { const i = gates.findIndex((g) => g.roundIndex === l.roundIndex), m = medianOf(i); return m !== null && m >= l.lo && m <= l.hi && l.bins[1] - l.bins[0] >= 2 && Math.abs((draftBy[l.roundIndex]?.price ?? 0) - m) < (l.hi - l.lo) / 4; });

  const nextLeg = active && results ? active.legs.findIndex((_, i) => !["hit", "miss", "void", "out"].includes(results[i]!.state)) : -1;
  const lastDone = active && results ? [...active.legs.keys()].reverse().find((i) => results[i]!.state === "hit" || results[i]!.state === "miss") ?? -1 : -1;
  const beat = score?.done && ghosts ? ghosts.filter((g) => g.score / Math.max(1, g.of) > score.hits / Math.max(1, score.of)).length : 0;
  const collectText = score ? (score.perfect ? `4 of 4. Perfect line. Collect ${money(score.payUsd)}.` : score.hits ? `${score.hits} of ${score.of} hit. Collect ${money(score.payUsd)}.` : `0 of ${score.of} hit. Try a wider line next.`) : "";
  // A gate past its open window, and how many still take a point.
  const shutGate = !active && !warming ? gates.find(isShut) ?? null : null;
  const shutWord = (g: EngineGate) => (g.state === "locking" ? "is closing" : "just closed");
  const openGates = gates.filter((g) => g.probs && g.state === "open").length;
  let bot = "Swipe a line through the cone.";
  if (!warming && !active && shutGate) bot = openGates >= 2 ? `${hm(shutGate.t)} ${shutWord(shutGate)}. Draw through the other ${openGates}.` : `${hm(shutGate.t)} ${shutWord(shutGate)}. The next round opens soon.`;
  if (warming) bot = "The Cone opens soon.";
  else if (hint) bot = hint;
  else if (replay && active && results && score) {
    const k = Math.min(replay.step, active.legs.length);
    if (replay.done) bot = active.collected ? `${score.hits} of ${score.of} hit. Collected.` : collectText;
    else if (k > 0) { const r = results[k - 1]!, t = hm(active.legs[k - 1]!.settlesAt), sofar = results.slice(0, k).filter((x) => x.state === "hit").length, of = results.slice(0, k).filter((x) => x.state === "hit" || x.state === "miss").length; bot = r.state === "hit" ? `${t} hit. ${sofar} of ${of} so far.` : r.state === "miss" ? `${t} missed by ${money(r.offUsd ?? 0)}. ${sofar} of ${of} so far.` : `${t} is void.`; }
    else bot = replay.still ? "Tap Next close to see each check." : "Watch it back. Tap to skip.";
  }
  else if (path.stage === "wallet") bot = `Check your wallet. One signature places all ${included.length}.`;
  else if (path.error?.kind === "unsure") bot = path.error.text;
  else if (path.stage === "sending" || sending) bot = `Placing ${included.length} calls…`;
  else if (active && results && score) {
    if (active.collected) bot = beat ? `${beat} lines beat yours this hour. Race them?` : "Collected. Draw your next line.";
    else if (score.done) bot = collectText;
    else if (nextLeg >= 0 && (results[nextLeg]!.state === "settling" || results[nextLeg]!.state === "late")) bot = results[nextLeg]!.state === "late" ? "The price is late. Your call is safe." : `Waiting for the ${hm(active.legs[nextLeg]!.settlesAt)} price.`;
    else if (lastDone >= 0) { const r = results[lastDone]!, t = hm(active.legs[lastDone]!.settlesAt), sofar = results.filter((x) => x.state === "hit").length, of = results.filter((x) => x.state === "hit" || x.state === "miss").length; bot = r.state === "hit" ? `${t} hit. ${sofar} of ${of} so far.` : `${t} missed by ${money(r.offUsd ?? 0)}. ${sofar} of ${of} so far.`; }
    else if (now - active.placedAt < 10 && nextLeg >= 0) bot = `Line placed. First check at ${hm(active.legs[nextLeg]!.settlesAt)}.`;
    else if (nextLeg >= 0) bot = `${hm(active.legs[nextLeg]!.settlesAt)} closes in ${mmss(active.legs[nextLeg]!.settlesAt - now)}.`;
  }
  else if (hasDraft && q) {
    const n = points?.length ?? 0, pts = `${n} point${n === 1 ? "" : "s"}`;
    if (joined !== null && gates.some((g) => g.t === joined && !draftBy[g.roundIndex])) bot = `${hm(joined)} just opened. Your line has ${pts}. Swipe again to add it.`;
    else if (!path.connected) bot = "Connect a wallet to place your line.";
    else if (shutGate) bot = `${hm(shutGate.t)} ${shutWord(shutGate)}. Your line has ${pts}.`;
    else if (firstOut) bot = `${hm(firstOut.settlesAt)} is locked. Your line has ${q.open} points.`;
    else if (draftArr.some((d) => d.hollow)) bot = "Drag the last points, or swipe again.";
    else if (nearMid) bot = "Right on the crowd's middle. Safer, pays less.";
    else if (maxMult >= 10) bot = `Far from the crowd. Pays ${multText(maxMult)} if it hits.`;
    else bot = `${q.open} points. About ${Math.round(avgChance * 100)}% chance each.`;
  }

  // ── readout ────────────────────────────────────────────────────────────────
  const cells: CellView[] = active && results
    ? active.legs.map((l, i) => {
        const r = results[i]!;
        const kind: CellView["kind"] = r.state === "draft" ? "draft" : r.state;
        const cd = r.state === "open" ? `locks ${mmss(l.locksAt - now)}` : r.state === "locked" ? `closes ${mmss(l.settlesAt - now)}` : r.state === "settling" ? "waiting…" : r.state === "late" ? "call is safe" : null;
        return { t: l.settlesAt, kind, range: rangeShort(l.lo, l.hi), chance: l.chance, mult: l.mult, result: r, countdown: cd };
      })
    : gates.map((g, i) => {
        const d = draftArr[i], c = cols[i]!;
        if (isShut(g)) return { t: g.t, kind: "closing", range: null, chance: null, mult: null, result: null, countdown: null };
        if (!g.probs) return { t: g.t, kind: "soon", range: null, chance: null, mult: null, result: null, countdown: null };
        if (!d || d.price === null) return { t: g.t, kind: g.state === "open" ? "empty" : "closing", range: null, chance: null, mult: null, result: null, countdown: null };
        const leg = q?.legs.find((l) => l.roundIndex === g.roundIndex);
        const b = leg ?? bandFor(c.round, d.price, sure);
        const out = g.state !== "open" || (leg && !leg.included && leg.why !== "too-small");
        return { t: g.t, kind: out ? "out" : "draft", range: rangeShort(b.lo, b.hi), chance: b.chance, mult: leg?.mult ?? null, result: null, countdown: null };
      });

  // ── dock ───────────────────────────────────────────────────────────────────
  const dockMode: DockProps["mode"] = active ? (score?.done ? "result" : "placed") : hasDraft ? "draft" : "empty";
  const sponsoredT = q?.sponsoredLeg != null ? q.legs.find((l) => l.roundIndex === q.sponsoredLeg)?.settlesAt : undefined;
  let button: DockProps["button"];
  if (dockMode === "empty") button = { text: "Draw on the chart to start", disabled: true };
  else if (dockMode === "placed" || dockMode === "result") button = { text: "Draw another line", disabled: false, onClick: drawAnother };
  else if (!path.connected) button = { text: "Connect to place", disabled: false, connect: true };
  else if (path.stage === "wallet") button = { text: "Check your wallet…", disabled: true };
  else if (path.stage === "sending" || sending) button = { text: "Placing…", disabled: true };
  else if (path.error?.kind === "moved") button = { text: "Odds moved. Check and place again.", disabled: false, onClick: () => void place(), tone: "warn" };
  else if (q && q.open < 2) button = { text: "Only 1 point is still open. Wait for the next round to open.", disabled: true };
  else if (path.short) button = { text: `Not enough ${table.sym}`, disabled: true };
  else if (practice) button = { text: "Place my line (practice)", disabled: !q || q.open < 2, onClick: () => void place() };
  else button = { text: `Place my line · ${usdShort(spendUsd)}`, disabled: !q || q.open < 2 || data.usd === null, onClick: () => void place() };
  const note = path.error && path.error.kind !== "moved" && path.error.kind !== "few" ? path.error.text
    : dockMode === "draft" && path.sponsored && sponsoredT ? `Your first call is on us. It covers the ${hm(sponsoredT)} point.` : null;
  const summary = q && included.length ? `${included.length} calls · ${usdShort(spendUsd)} · pays up to ${maxPaysUsd !== null ? money(maxPaysUsd) : "…"} if all ${included.length} hit` : null;
  const lineKeys = active ? active.legs.filter((l) => l.included).map((l) => l.key) : [];
  const result = active && score?.done ? (
    <ResultCard hits={score.hits} of={score.of} payUsd={score.payUsd} perfect={score.perfect} collected={active.collected}
      collect={<CollectButton mint={coinMint} keys={lineKeys} payUsd={score.payUsd} practice={practice} done={active.collected} onDone={() => setLines((ls) => ls.map((l) => (l.id === active.id ? { ...l, collected: true } : l)))} />}
      onWatch={() => watch(false)} onRace={() => watch(true)} canRace={!!ghosts?.length} />
  ) : null;

  // ── top rail ───────────────────────────────────────────────────────────────
  const railGate = warming ? null : active ? (nextLeg >= 0 ? { t: active.legs[nextLeg]!.settlesAt, lock: active.legs[nextLeg]!.locksAt } : null)
    // While drawing, the rail names the first gate that still takes a point (90 s or more to its lock).
    : (() => { const g = gates.find((x) => x.probs && x.state === "open") ?? gates.find((x) => x.probs && x.locksAt - now >= 0); return g ? { t: g.t, lock: g.locksAt } : null; })();
  const railLocked = railGate ? now >= railGate.lock : false;

  const youRace = active && results && score ? { hits: results.slice(0, replay ? replay.step : 4).filter((r) => r.state === "hit").length, marks: results.map((r) => (r.state === "hit" || r.state === "miss" || r.state === "void" || r.state === "out" ? r.state : null)) } : null;
  const raceStep = replay ? replay.step : results ? results.findIndex((r) => !["hit", "miss", "void", "out"].includes(r.state)) === -1 ? 4 : results.findIndex((r) => !["hit", "miss", "void", "out"].includes(r.state)) : 0;

  const loading = data.state === "loading";
  return (
    <div className={`page cone wrap ${dockMode !== "empty" ? "has-line" : ""}`}>
      <Title text="The Cone" />
      <header className="cone-top">
        <ConeTables tables={tables} current={table} now={now} practice={practice ? tables.map((_, i): { price: number; status: TableStatus } => ({ price: mockPrice(now) * (i ? 0.45 : 1), status: "open" })) : null} />
        <p className="kicker">{table.sym} · NEXT HOUR</p>
        <div className="cone-title">
          <h1>The Cone</h1>
          <div className="cone-now" aria-live="off">
            <span className="label">{A} now</span>
            <b>{price !== null && !warming ? money(price) : "…"}</b>
          </div>
        </div>
        <p className="cone-lede">The crowd's forecast for {A} over the next hour. Draw your path through it. Each point you hit pays.</p>
      </header>
      {practice && <p className="cone-mock">Practice: made-up prices. Nothing is sent.{import.meta.env.DEV && mock === 3 ? " Fast clock: 1 min is 1 s." : ""}</p>}

      <div className="cone-layout">
        <div className="cone-main">
          <section className="cone-card" aria-label={`The Cone: ${A}'s next hour`}>
            <div className="cone-rail">
              {railGate ? <span className="cone-rail-g"><b>{hm(railGate.t)}</b><span className={railLocked ? "locked" : ""}>{railLocked ? `closes ${mmss(railGate.t - now)}` : `locks ${mmss(railGate.lock - now)}`}</span></span>
                : active && score?.done ? <span className="cone-rail-g"><b>{hm(active.legs[active.legs.length - 1]!.settlesAt)}</b><span className="locked">line closed</span></span>
                : <span className="cone-rail-g"><b>{warming ? "Opens soon" : "…"}</b></span>}
              <span className="cone-rail-acts">
                {state.late && <span className="cone-tag">Price late</span>}
                {undo && drafting && <button type="button" className="cone-chip" onClick={() => { pushDraft(undo, "sure"); setUndo(null); }}>Undo</button>}
                {hasDraft && <button type="button" className="cone-chip" onClick={follow}>Follow the crowd</button>}
                {hasDraft && <button type="button" className="cone-x" aria-label="Clear the line" onClick={clear}>×</button>}
              </span>
            </div>
            <div className="cone-plotwrap">
              <ConePlot ref={eng} state={state} hooks={hooks} nodes={nodeAria} onNodeKey={onNodeKey} onNodeFocus={(i) => setSelected(i)}
                label={`The crowd's forecast for ${A}. Draw your line to the right of now.`} />
              {firstHint && drafting && !hasDraft && !loading && !warming && cone && (
                <div className="cone-hint" aria-hidden="true"><b>Drag from the dot</b><span>Draw where {A} goes</span></div>
              )}
              {warming && (
                <div className="cone-soon">
                  <h2>The Cone opens soon</h2>
                  <p>The 15-minute rounds are learning {A}'s moves. They need 20 closes first.</p>
                  {learned !== null && learned < 20 && <p className="cone-soon-n">{learned} of 20 closes learned</p>}
                  <Link className="cone-soon-link" to="/">Go to the street</Link>
                </div>
              )}
              {loading && <p className="cone-loading">Reading the market…</p>}
              {active && score?.perfect && !drafting && (!replay || replay.done) && <p className="cone-perfect pix" aria-hidden="true">PERFECT LINE</p>}
              {replay?.done && score && !replay.still && <p className="cone-score pix" aria-hidden="true">{score.hits}/{score.of}</p>}
              {replay?.still && active && (
                <div className="cone-stepper">
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => { const k = Math.min(active.legs.length, replay.step + 1); eng.current?.replayStep(k); setReplay({ ...replay, step: k, done: k >= active.legs.length }); }} disabled={replay.step >= active.legs.length}>Next close</button>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => { eng.current?.stopReplay(); setReplay(null); }}>Done</button>
                </div>
              )}
            </div>
            <Bot text={bot} />
          </section>
          <Readout ref={readoutRef} cells={cells} selected={selected} onSelect={setSelected} onStep={stepNode} />
          {/* The key sits right under the cells, not after the side panel. */}
          <footer className="cone-foot">
            <p className="cone-legend"><i className="k-gold" />Gold: where the crowd expects {A}. <i className="k-cyan" />Cyan: your line. <i className="k-cream" />Cream: the real price.</p>
            <p><a href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer">Data by CoinGecko API</a></p>
          </footer>
        </div>

        <aside className="cone-side">
          <YourLines lines={mine} focused={!drafting ? (focusId ?? (active ? active.id.replace(/^held-/, "") : null)) : null} usd={usdOf} busy={seller.busy}
            onFocus={focusMine} onSell={sellPoints} collect={collectFor} practice={practice} />
          <div className="cone-ticket">
            <Dock mode={dockMode} sure={typeof sure === "number" ? "custom" : sure} sureMult={sureMult} onSure={setSure}
              spend={spend} spendMode={spendMode} onSpend={setSpend} onSpendMode={setSpendMode}
              spendDisabled={(v) => path.short && v > spend} summary={summary} button={button} note={note} result={result} practice={practice} />
          </div>
          <GhostRace ghosts={ghosts} practice={practice} step={active ? raceStep : 0} you={active ? youRace : null} racing={!!replay?.ghosts || (!!active && !score?.done)} onRaceThem={raceThem} canDraw={!!cone && !warming} />
          <HowCone anchor={A} coin={table.sym} />
        </aside>
      </div>

      <SampleCount onSamples={setSamples} />
    </div>
  );
}

/** One cone sample per 2 px of plot: measured from the card, kept while the width holds. */
function SampleCount({ onSamples }: { onSamples(n: number): void }) {
  useEffect(() => {
    const el = document.querySelector(".cone-plotwrap");
    if (!el) return;
    const ro = new ResizeObserver(([e]) => { const w = e!.contentRect.width; onSamples(Math.max(40, Math.round((w - (w >= 600 ? 64 : 44)) / 2))); });
    ro.observe(el);
    return () => ro.disconnect();
  }, [onSamples]);
  return null;
}

