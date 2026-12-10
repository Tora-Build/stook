// The Cone's table picker: one chip per table, like the floors' coin picker.
// Each chip shows the coin, the price it follows, that price now, and whether
// the table takes lines: open, or why not (learning, closed, paused, reset).
import { useMemo } from "react";
import { Link, useLocation } from "react-router-dom";
import { stook } from "@sooth/sdk-solana";
import { useLivePrice, useSeries, useSeriesRounds } from "../../hooks/useChain";
import { useHouse } from "../../hooks/useHouse";
import { coneDrain, coneOpen, conePath, rushIndices, type ConeTable } from "../../lib/rush";
import { priceText } from "./model";

export type TableStatus = "open" | "soon" | "learning" | "closed" | "paused" | "reset";
export const STATUS_TEXT: Record<TableStatus, string> = { open: "open", soon: "opens soon", learning: "learning", closed: "closed", paused: "paused", reset: "reset" };
/** A series must see this many closes before its rounds open. */
export const LEARN_CLOSES = 20;

export interface TableState { price: number | null; status: TableStatus | null; learned: number | null; opens: string | null }

/**
 * A table's price now and whether it takes lines, read from chain. When it
 * does not, the first reason that holds, in this order: still learning its
 * price (under 20 closes), outside its hours, paused, the daily reset.
 */
export function useTableStatus(t: ConeTable, now: number, on: boolean): TableState {
  const series = useSeries(on ? t.series : null);
  const s = series.data ?? null;
  // Read once a quarter hour (the indices move then), not every tick.
  const q = Math.floor(now / 900);
  const next = useMemo(() => (s ? rushIndices(s, now).next : []), [s, q]); // eslint-disable-line react-hooks/exhaustive-deps
  const rounds = useSeriesRounds(on ? t.series : null, next);
  const house = useHouse(on && s ? t.series : null);
  const live = useLivePrice(on && s ? s.feedId : null);
  const price = live.data && live.data.price > 0n ? Number(live.data.price) * 10 ** live.data.expo : null;
  const learned = s ? s.observations : null;
  const hours = coneOpen(t, now);
  const opens = hours.open ? null : hours.label;
  const out = (status: TableStatus | null): TableState => ({ price, status, learned, opens });
  if (!on) return { price: null, status: null, learned: null, opens: null };
  if (series.isLoading || (s && rounds.isLoading)) return out(null);
  if (!s) return out("soon");
  if (s.observations < LEARN_CLOSES) return out("learning");
  if (!hours.open) return out("closed");
  if (!s.active) return out("paused");
  if ([...(rounds.data?.values() ?? [])].some((r) => r.ladder.status === "open" && r.ladder.p0 > 0n)) return out("open");
  const h = house.data ?? null;
  const why = h && next.length ? stook.startBlocked(h, s, next[0]!, BigInt(now), t.coin?.decimals ?? 9) : null;
  if (why && /paused/.test(why)) return out("paused");
  if (coneDrain(now)) return out("reset");
  return out("soon");
}

/** The picker. `practice` gives made-up prices and states. */
export function ConeTables(p: { tables: ConeTable[]; current: ConeTable; now: number; practice: { price: number; status: TableStatus }[] | null }) {
  if (p.tables.length < 2) return null;
  return (
    <nav className="cone-tables" aria-label="Cone tables">
      {p.tables.map((t, i) => <Chip key={t.sym} t={t} on={t.sym === p.current.sym} now={p.now} fake={p.practice?.[i] ?? null} />)}
    </nav>
  );
}

function Chip({ t, on, now, fake }: { t: ConeTable; on: boolean; now: number; fake: { price: number; status: TableStatus } | null }) {
  const real = useTableStatus(t, now, !fake);
  const price = fake ? fake.price : real.price, status = fake ? fake.status : real.status;
  const opens = fake ? (coneOpen(t, now).open ? null : (coneOpen(t, now) as { label: string }).label) : real.opens;
  // The chip says the reason in one word; when it opens is in its label and on the page.
  const text = status ? STATUS_TEXT[status] : null;
  // Keep practice mode (?practice= or ?mock=) across a switch, so a reload stays in practice.
  const q = new URLSearchParams(useLocation().search);
  const keep: Record<string, string> = {};
  for (const k of ["practice", "mock"]) { const v = q.get(k); if (v) keep[k] = v; }
  return (
    <Link to={conePath(t, keep)} replace className={`cone-tbl ${on ? "on" : ""}`} aria-current={on ? "page" : undefined}
      title={status === "closed" && opens ? `Closed. Opens ${opens} New York.` : undefined}>
      {t.coin?.logo && <img src={t.coin.logo} alt="" width={20} height={20} />}
      <span className="cone-tbl-n"><b>{t.sym}</b>{t.anchor !== t.sym && <span> · {t.anchor}</span>}</span>
      <span className="cone-tbl-p">{price !== null ? priceText(price) : "…"}</span>
      {status && text && <span className={`cone-tbl-s s-${status}`}>{text}</span>}
    </Link>
  );
}
