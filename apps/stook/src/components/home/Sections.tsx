// The home page under the tables: the coins communities listed (off for
// now), the last bells of each table, and the house.
import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { stook } from "@sooth/sdk-solana";
import { coinPath, COINS, keyOf, type Coin } from "../../lib/coins";
import { nyWhen } from "../../lib/time";
import type { ListedCoin } from "../../lib/listed";
import { Seg } from "../ui/Seg";
import { Loading } from "../ui/Loading";
import { useHouseSummary } from "./useHouseSummary";
import { fmtAnchor, type Bell, type StreetRound } from "./useStreet";

export function Listed({ coins, ready }: { coins: ListedCoin[]; ready: boolean }) {
  if (!coins.length) return (
    <div className="u-card u-empty">
      <p className="u-h">Your coin could be here</p>
      <p className="u-cap">{ready ? "Lock some of your coin as its house. Its holders get a daily round." : "Loading"}</p>
      <Link className="u-btn2" to="/list">List a coin</Link>
    </div>
  );
  return (
    <div className="home-listed">
      {coins.map((c) => (
        <Link key={c.mint} to={`/c/${c.symbol}`} className="u-card home-chip">
          <img src={c.logo} alt="" />
          <span className="home-chip-id"><b>{c.symbol}</b><span className="u-cap">on {c.anchor.symbol}</span></span>
          {c.listing.state === "pending" && <span className="u-cap">Live {nyWhen(Number(c.listing.opensAfter), { weekday: "short", hour: "numeric" })}</span>}
        </Link>
      ))}
    </div>
  );
}

interface LedgerDay { index: number; status: "settled" | "void"; bin: number | null; p0: string | null; expo: number | null; stepBps: number | null }

/** A table's last 3 bells: settled rounds still on chain, plus the ledger's
 *  (/days) for rounds already closed. */
function useBells(r: StreetRound): { bells: Bell[]; loading: boolean } {
  const s = r.series;
  const to = r.index !== null ? r.index - 1 : 0;
  const ledger = useQuery({
    queryKey: ["days", r.coin.symbol, to - 9, to],
    enabled: !!s && r.index !== null,
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async () => {
      const res = await fetch(`/days?${new URLSearchParams({ coin: keyOf(r.coin), from: String(to - 9), to: String(to) })}`, { cache: "no-store" });
      if (!res.ok || !res.headers.get("content-type")?.includes("json")) return [] as LedgerDay[];
      return ((await res.json()).days ?? []) as LedgerDay[];
    },
  });
  const byIndex = new Map<number, Bell>();
  for (const d of ledger.data ?? []) {
    if (!s || d.status !== "settled" || d.bin === null || !d.p0 || d.expo === null || !d.stepBps) continue;
    const [lo, hi] = stook.binBounds(d.bin, BigInt(d.p0), d.stepBps), sc = 10 ** d.expo;
    byIndex.set(d.index, { index: d.index, settlesAt: Number(stook.closeOf(s, d.index)), lo: lo * sc, hi: hi * sc });
  }
  for (const b of r.bells) byIndex.set(b.index, b);
  return { bells: [...byIndex.values()].sort((x, y) => y.index - x.index).slice(0, 3), loading: !s || ledger.isLoading };
}

const BellIcon = () => (
  <svg width="18" height="18" viewBox="0 0 16 16" shapeRendering="crispEdges" aria-hidden="true"><g fill="currentColor"><rect x="7" y="0" width="2" height="2" /><rect x="5" y="2" width="6" height="2" /><rect x="4" y="4" width="8" height="6" /><rect x="2" y="10" width="12" height="2" /></g><rect x="7" y="13" width="2" height="2" fill="currentColor" /></svg>
);

function BellRows({ r }: { r: StreetRound }) {
  const { bells, loading } = useBells(r);
  const dp = r.anchor.dp;
  if (!bells.length) return loading ? <Loading rows={3} /> : <p className="u-cap home-none">No bells yet on this table.</p>;
  return (
    <div>
      {bells.map((b) => {
        const where = b.lo <= 0 ? `Below ${fmtAnchor(b.hi, dp)}` : !Number.isFinite(b.hi) ? `${fmtAnchor(b.lo, dp)} and up` : `${fmtAnchor(b.lo, dp)} to ${fmtAnchor(b.hi, dp)}`;
        return (
          <div key={b.index} className="u-row">
            <span className="u-row-ic"><BellIcon /></span>
            <span className="u-row-main">
              <span className="u-row-t">{nyWhen(b.settlesAt, { weekday: "short", month: "short", day: "numeric" })}</span>
              <span className="u-cap">4 PM bell</span>
            </span>
            <span className="home-bell-v">
              <span className="u-cap">Landed</span>
              <span className="u-row-v">{where}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** Where each table's price landed at the last 3 bells; "All days" has the rest. A switch picks the table. */
export function LastBells({ rounds }: { rounds: StreetRound[] }) {
  const [sym, setSym] = useState(rounds[0]?.coin.symbol ?? "");
  const r = rounds.find((x) => x.coin.symbol === sym) ?? rounds[0];
  if (!r) return null;
  return (
    <section className="u-card home-bells" aria-labelledby="home-bells-h">
      <div className="u-card-head">
        <h2 id="home-bells-h" className="u-h">Last bells</h2>
        <Link className="u-link" to={`${coinPath(r.coin)}#days`}>All days</Link>
      </div>
      {rounds.length > 1 && (
        <Seg label="Table" value={r.coin.symbol} onChange={setSym} options={rounds.map((x) => ({ id: x.coin.symbol, label: x.coin.symbol }))} wide />
      )}
      <BellRows key={r.coin.symbol} r={r} />
    </section>
  );
}

function HouseRow({ coin }: { coin: Coin }) {
  const h = useHouseSummary(coin);
  const cap = !h.ready ? "Loading" : h.none ? "No house yet" : h.mine ? `Your money ${h.mine}` : `Size ${h.size}`;
  return (
    <Link className="u-row" to={`${coinPath(coin)}#house`}>
      <span className="u-row-ic"><img src={coin.logo} alt="" /></span>
      <span className="u-row-main"><span className="u-row-t">{coin.symbol} house</span><span className="u-cap">{cap}</span></span>
      {h.perRound && <span className="home-bell-v"><span className="u-cap">Per round</span><span className="u-row-v">{h.perRound}</span></span>}
      <span className="u-row-go" aria-hidden="true">›</span>
    </Link>
  );
}

/** Be the house: one line on what it means, then one row per coin. */
export function EarnCard() {
  return (
    <section className="u-card home-earn" aria-labelledby="home-earn-h">
      <div className="u-card-head">
        <h2 id="home-earn-h" className="u-h">Be the house</h2>
        <Link className="u-link" to="/earn">Earn</Link>
      </div>
      <p className="u-body">Take the other side of every call. Keep 90% of the fees.</p>
      <div>{COINS.map((c) => <HouseRow key={c.symbol} coin={c} />)}</div>
    </section>
  );
}
