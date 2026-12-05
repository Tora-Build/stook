// Your lines: the 15-minute calls from The Cone, kept apart from the
// daily rounds so 96 rounds a day never bury them. A line placed on this
// device (the Cone's "cone-lines" note in local storage) shows as one row
// with its four calls. Any other 15-minute call shows as a single point.
// Each row links back to its table's Cone; a line opens there with ?line=<id>.
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useWallet } from "@solana/wallet-adapter-react";
import type { PublicKey } from "@solana/web3.js";
import type { Holding } from "../../lib/chain";
import { collectPlan } from "../../lib/collect";
import { anchorOf, coinByMint } from "../../lib/coins";
import { CONE_TABLES, conePath, coneSeriesKeys, tableOfSeries } from "../../lib/rush";
import { coinText, fmtUsd, toUsd } from "../../lib/usd";
import { nyWhen } from "../../lib/time";
import { Fold } from "../Fold";
import { useComboRows } from "../../hooks/useCombo";
import { comboTag, type ComboRow } from "../../lib/combo";
import { EXPLORER } from "../../lib/config";
import { stageOf, value } from "./model";

/** What the Cone keeps per placed line (pages/Cone.tsx, "cone-lines"). Only the fields read here. */
interface SavedLine { id: string; wallet: string; placedAt: number; legs: { key: string; settlesAt: number }[] }

const readSaved = (wallet: string): SavedLine[] => {
  try {
    const v = JSON.parse(localStorage.getItem("cone-lines") ?? "[]") as SavedLine[];
    return Array.isArray(v) ? v.filter((l) => l && l.wallet === wallet && Array.isArray(l.legs) && l.legs.length > 0) : [];
  } catch { return []; }
};

/** Whether a round is one of the 15-minute rounds (any Cone table). */
export const quickOf = (series: PublicKey[]) => (h: Holding) => series.some((s) => h.ladder.series.equals(s));
export const quickSeries = () => coneSeriesKeys();

export type LegState = "live" | "waiting" | "hit" | "miss" | "void" | "gone";
export interface Leg { key: string; settlesAt: number; h: Holding | null; state: LegState; paid: bigint; ready: bigint }
export interface LineGroup { id: string | null; placedAt: number; legs: Leg[] }

function legOf(key: string, settlesAt: number, h: Holding | null, now: number): Leg {
  if (!h) return { key, settlesAt, h, state: settlesAt > now ? "waiting" : "gone", paid: 0n, ready: 0n };
  const c = coinByMint(h.ladder.quoteMint), v = value(h, now, c ? anchorOf(c).dp : 2);
  const calls = v.lines.filter((x) => x.kind === "line");
  const paid = calls.reduce((a, x) => a + x.cost, 0n);
  const st = stageOf(h.ladder, now);
  const state: LegState = st === "void" ? "void" : st === "settled" ? (v.ready > 0n ? "hit" : "miss") : st === "trading" ? "live" : "waiting";
  return { key, settlesAt, h, state, paid, ready: v.ready };
}

/** Group the 15-minute rounds held by the lines this device placed; the rest stand alone. Newest first. */
export function groupLines(quick: Holding[], wallet: string, now: number): LineGroup[] {
  const byKey = new Map(quick.map((h) => [h.pubkey.toBase58(), h]));
  const used = new Set<string>();
  const groups: LineGroup[] = [];
  for (const s of readSaved(wallet)) {
    const legs = s.legs.map((g) => { used.add(g.key); return legOf(g.key, g.settlesAt, byKey.get(g.key) ?? null, now); });
    // A line whose calls are all collected and gone has nothing left to show.
    if (legs.some((g) => g.h)) groups.push({ id: s.id, placedAt: s.placedAt, legs });
  }
  for (const h of quick) {
    const k = h.pubkey.toBase58();
    if (used.has(k)) continue;
    const leg = legOf(k, Number(h.ladder.settlesAt), h, now);
    if (leg.paid > 0n || leg.ready > 0n || leg.state === "miss" || leg.state === "void") groups.push({ id: null, placedAt: Number(h.ladder.opensAt), legs: [leg] });
  }
  return groups.sort((a, b) => b.placedAt - a.placedAt);
}

export const groupLive = (g: LineGroup) => g.legs.some((l) => l.state === "live" || l.state === "waiting");
export const groupReady = (g: LineGroup, finished: Holding[]) => g.legs.some((l) => !!l.h && finished.includes(l.h));

const DOT: Record<LegState, string> = { live: "live", waiting: "waiting for the close", hit: "hit", miss: "missed", void: "called off, money back", gone: "collected" };
const SHOWN = 3;

export function YourLines({ groups, finished, own, rateOf, busy, onCollect }: {
  groups: LineGroup[]; finished: Holding[]; own: boolean; rateOf: (h: Holding) => number | null; busy: boolean; onCollect: (plan: Holding[]) => void;
}) {
  const [more, setMore] = useState(false);
  // Combo results (test coins only), matched to each line by its sig.
  const wallet = useWallet().publicKey?.toBase58() ?? null;
  const sigs = useMemo(() => groups.flatMap((g) => (g.id && /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(g.id) ? [g.id] : [])), [groups]);
  const combos = useComboRows(own ? wallet : null, sigs);
  if (!groups.length) return null;
  const row = (g: LineGroup) => <LineRow key={g.id ?? g.legs[0]!.key} g={g} finished={finished} own={own} rateOf={rateOf} busy={busy} onCollect={onCollect} combo={g.id ? combos.get(g.id) ?? null : null} />;
  return (
    <section className="yours-lines" aria-labelledby="yours-lines-t">
      <div className="yours-lines-head">
        <h2 id="yours-lines-t">Your lines</h2>
        <Link to={conePath(CONE_TABLES[0]!)} className="yours-link">Draw a line ›</Link>
      </div>
      <p className="dim yours-lines-intro">Your 15-minute calls from The Cone. A line is four calls, one for each close in the next hour.</p>
      <div className="yours-lines-list">
        {groups.slice(0, SHOWN).map(row)}
        {groups.length > SHOWN && <Fold open={more}>{groups.slice(SHOWN).map(row)}</Fold>}
      </div>
      {groups.length > SHOWN && <button className="yours-slip-more yours-lines-more" onClick={() => setMore(!more)} aria-expanded={more}>{more ? "Show fewer" : `Show ${groups.length - SHOWN} more`}</button>}
    </section>
  );
}

function LineRow({ g, finished, own, rateOf, busy, onCollect, combo }: {
  g: LineGroup; finished: Holding[]; own: boolean; rateOf: (h: Holding) => number | null; busy: boolean; onCollect: (plan: Holding[]) => void; combo: ComboRow | null;
}) {
  const h0 = g.legs.find((l) => l.h)?.h ?? null;
  const dec = h0?.ladder.decimals ?? 9;
  const rate = h0 ? rateOf(h0) : null;
  const table = h0 ? tableOfSeries(h0.ladder.series) : undefined;
  const sym = (h0 && coinByMint(h0.ladder.quoteMint)?.symbol) ?? table?.sym ?? "coin";
  const money = (u: bigint) => (rate !== null ? fmtUsd(toUsd(u, dec, rate)) : coinText(u, dec, sym));
  const paid = g.legs.reduce((a, l) => a + l.paid, 0n), ready = g.legs.reduce((a, l) => a + l.ready, 0n);
  const done = g.legs.every((l) => l.state === "hit" || l.state === "miss" || l.state === "void" || l.state === "gone");
  const hits = g.legs.filter((l) => l.state === "hit").length;
  const plan = collectPlan(g.legs.flatMap((l) => (l.h && finished.includes(l.h) ? [l.h] : [])));
  const time = (t: number) => nyWhen(t, { hour: "numeric", minute: "2-digit" });
  const title = g.id ? `Line placed ${time(g.placedAt)}` : `Call closing ${time(g.legs[0]!.settlesAt)}`;
  const status = done
    ? (g.id ? `${hits} of ${g.legs.length} hit` : hits ? "Hit" : g.legs[0]!.state === "void" ? "Called off" : "Missed")
    : g.legs.some((l) => l.state === "live") ? "Live" : "Waiting for the close";
  const tag = comboTag(combo, (u) => (rate !== null ? toUsd(u, dec, rate) : null));
  const t = table ?? CONE_TABLES[0]!;
  const to = conePath(t, g.id ? { line: g.id } : undefined);
  return (
    <div className="yours-line card">
      <div className="yours-line-top">
        <b>{title}{CONE_TABLES.length > 1 && <span className="dim"> · {t.anchor}</span>}</b>
        <span className={`yours-line-status ${done ? (hits ? "up" : "dimmer") : ""}`}>{status}</span>
      </div>
      <ol className="yours-line-legs" aria-label="Calls in this line">
        {g.legs.map((l) => (
          <li key={l.key} className={`yours-leg yours-leg-${l.state}`}>
            <i aria-hidden="true" />
            <span>{time(l.settlesAt)}</span>
            <span className="sr">{DOT[l.state]}</span>
          </li>
        ))}
      </ol>
      <div className="yours-line-foot">
        <span className="dim">{paid > 0n ? `Paid ${money(paid)}` : " "}{ready > 0n && <> · <b className="up">Pays {money(ready)}</b></>}
          {tag && <> · {tag.sig ? <a className={tag.state === "paid" ? "up" : ""} href={EXPLORER("tx", tag.sig)} target="_blank" rel="noreferrer">{tag.text}</a> : <b className={tag.state === "paid" ? "up" : ""}>{tag.text}</b>}</>}
        </span>
        <span className="yours-line-acts">
          {own && plan.length > 0 && <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => onCollect(plan)}>{ready > 0n ? `Collect ${money(ready)}` : "Close out"}</button>}
          <Link to={to} className="yours-link">{g.id ? "See the line ›" : "Open The Cone ›"}</Link>
        </span>
      </div>
    </div>
  );
}
