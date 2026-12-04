// The Cone's table picker: one chip per table, like the floors' coin picker.
// Each chip shows the coin, the price it follows, that price now, and whether
// the table takes lines: open, opens soon, or paused.
import { useMemo } from "react";
import { Link, useLocation } from "react-router-dom";
import { stook } from "@sooth/sdk-solana";
import { useLivePrice, useSeries, useSeriesRounds } from "../../hooks/useChain";
import { useHouse } from "../../hooks/useHouse";
import { conePath, rushIndices, type ConeTable } from "../../lib/rush";
import { money } from "./model";

export type TableStatus = "open" | "soon" | "paused";
export const STATUS_TEXT: Record<TableStatus, string> = { open: "open", soon: "opens soon", paused: "paused" };

/** A table's price now and whether it takes lines, read from chain. */
export function useTableStatus(t: ConeTable, now: number, on: boolean): { price: number | null; status: TableStatus | null } {
  const series = useSeries(on ? t.series : null);
  const s = series.data ?? null;
  // Read once a quarter hour (the indices move then), not every tick.
  const q = Math.floor(now / 900);
  const next = useMemo(() => (s ? rushIndices(s, now).next : []), [s, q]); // eslint-disable-line react-hooks/exhaustive-deps
  const rounds = useSeriesRounds(on ? t.series : null, next);
  const house = useHouse(on && s ? t.series : null);
  const live = useLivePrice(on && s ? s.feedId : null);
  const price = live.data && live.data.price > 0n ? Number(live.data.price) * 10 ** live.data.expo : null;
  if (!on) return { price: null, status: null };
  if (series.isLoading || (s && rounds.isLoading)) return { price, status: null };
  if (!s) return { price, status: "soon" };
  if (!s.active) return { price, status: "paused" };
  if ([...(rounds.data?.values() ?? [])].some((r) => r.ladder.status === "open" && r.ladder.p0 > 0n)) return { price, status: "open" };
  const h = house.data ?? null;
  const why = h && next.length ? stook.startBlocked(h, s, next[0]!, BigInt(now), t.coin?.decimals ?? 9) : null;
  return { price, status: why && /paused/.test(why) ? "paused" : "soon" };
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
  // Keep practice mode (?mock=) across a switch, so a reload stays in practice.
  const mock = new URLSearchParams(useLocation().search).get("mock");
  return (
    <Link to={conePath(t, mock ? { mock } : undefined)} replace className={`cone-tbl ${on ? "on" : ""}`} aria-current={on ? "page" : undefined}>
      {t.coin?.logo && <img src={t.coin.logo} alt="" width={20} height={20} />}
      <span className="cone-tbl-n"><b>{t.sym}</b><span> · {t.anchor}</span></span>
      <span className="cone-tbl-p">{price !== null ? money(price) : "…"}</span>
      {status && <span className={`cone-tbl-s s-${status}`}>{STATUS_TEXT[status]}</span>}
    </Link>
  );
}
