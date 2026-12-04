// The home page below the tables: the coins communities listed, the last
// bells, and the house beside them.
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { stook } from "@sooth/sdk-solana";
import { coinPath, COINS, keyOf } from "../../lib/coins";
import { nyWhen } from "../../lib/time";
import type { ListedCoin } from "../../lib/listed";
import { fmtAnchor, type Bell, type StreetRound } from "./useStreet";

export function Listed({ coins, ready }: { coins: ListedCoin[]; ready: boolean }) {
  if (!coins.length) return (
    <div className="home-open">
      <div className="home-open-table" aria-hidden="true"><span className="pix">+</span></div>
      <div className="home-open-copy">
        <span className="kicker taxi">AN EMPTY TABLE</span>
        <h3>Your coin could be here</h3>
        <p className="dim">{ready ? "Lock some of your coin as its house. Its holders get a daily round." : "Reading the chain…"}</p>
      </div>
      <Link className="btn btn-sm" to="/list">List a coin <span aria-hidden="true">→</span></Link>
    </div>
  );
  return (
    <div className="home-listed">
      {coins.map((c) => (
        <Link key={c.mint} to={`/c/${c.symbol}`} className="card home-chip" title={c.mint}>
          <img src={c.logo} alt="" />
          <span className="home-chip-id"><b>{c.symbol}</b><span className="label">on {c.anchor.symbol}</span></span>
          {c.listing.state === "pending" && <span className="tag2">Live {nyWhen(Number(c.listing.opensAfter), { weekday: "short", hour: "numeric" })}</span>}
        </Link>
      ))}
    </div>
  );
}

interface LedgerDay { index: number; status: "settled" | "void"; bin: number | null; p0: string | null; expo: number | null; stepBps: number | null }

/** The featured coin's last bells: settled rounds still on chain, plus the
 *  ledger's (/days) for rounds already closed. Nothing shows without either. */
export function LastBells({ r }: { r: StreetRound }) {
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
  const bells = [...byIndex.values()].sort((x, y) => y.index - x.index).slice(0, 5);
  if (!bells.length) return null;
  const dp = r.anchor.dp;
  return (
    <section className="home-bells-sec">
      <div className="sec"><h2>Last bells <span className="home-sec-sub">{r.anchor.symbol} at 4 PM</span></h2><Link to={`${coinPath(r.coin)}#calendar`}>All days <span aria-hidden="true">→</span></Link></div>
      <div className="home-stubs">
        {bells.map((b, i) => (
          <div key={b.index} className={`home-stub ${i === 0 ? "home-stub-last" : ""}`}>
            <svg className="home-stub-bell" width="28" height="28" viewBox="0 0 16 16" shapeRendering="crispEdges" aria-hidden="true"><g fill="#ffc629"><rect x="7" y="0" width="2" height="2" /><rect x="5" y="2" width="6" height="2" /><rect x="4" y="4" width="8" height="6" /><rect x="2" y="10" width="12" height="2" /></g><rect x="7" y="13" width="2" height="2" fill="#f5eedb" /><rect x="5" y="5" width="1" height="4" fill="#fff4c4" /></svg>
            <span className="home-stub-day">{nyWhen(b.settlesAt, { weekday: "short", month: "short", day: "numeric" })} · 4 PM</span>
            <span className="home-stub-k">LANDED</span>
            <b className="home-stub-px num">{b.lo > 0 ? fmtAnchor(b.lo, dp) : "below"}</b>
            <span className="home-bell-to">{!Number.isFinite(b.hi) ? "and up" : b.lo > 0 ? `to ${fmtAnchor(b.hi, dp)}` : fmtAnchor(b.hi, dp)}</span>
          </div>
        ))}
      </div>
    </section>
  );
}


/** The house, beside the last bells: back a table and keep 90% of its
 *  fees. On a phone it is a slim strip. Home's "Earn" link lands here. */
export function HouseCard() {
  return (
    <section className="card home-house" id="house" aria-labelledby="home-house-h">
      <svg className="home-vault" viewBox="0 0 64 44" shapeRendering="crispEdges" aria-hidden="true">
        <rect x="4" y="40" width="56" height="4" fill="#0a1020" />
        <rect x="8" y="14" width="48" height="26" fill="#127a4a" /><rect x="8" y="14" width="48" height="2" fill="#3ddc84" />
        <rect x="6" y="10" width="52" height="4" fill="#f5eedb" /><rect x="24" y="2" width="16" height="8" fill="#f5eedb" /><rect x="26" y="4" width="12" height="4" fill="#127a4a" />
        <g fill="#0d5c38">{[12, 20, 40, 48].map((x) => <rect key={x} x={x} y="18" width="4" height="20" />)}</g>
        <rect x="27" y="22" width="10" height="18" fill="#0a1020" /><rect x="29" y="24" width="6" height="16" fill="#1d2d50" /><rect x="33" y="31" width="1" height="2" fill="#ffc629" />
        <g className="home-vault-coins">{[[4, 34], [10, 36], [52, 34], [58, 36]].map(([x, y]) => <g key={x}><rect x={x! - 3} y={y} width="6" height="2" fill="#ffc629" /><rect x={x! - 3} y={y! - 2} width="6" height="2" fill="#c88a14" /><rect x={x! - 3} y={y! - 4} width="6" height="2" fill="#ffc629" /></g>)}</g>
      </svg>
      <div className="home-house-copy">
        <span className="kicker taxi">EARN</span>
        <h3 id="home-house-h">Be the house</h3>
        <p className="dim">Take the other side of every call. Keep <b>90% of the fees</b>.</p>
      </div>
      <div className="home-house-chips">
        {COINS.map((c) => (
          <Link key={c.symbol} className="home-house-chip" to={`${coinPath(c)}#house`}>
            <img src={c.logo} alt="" />Back {c.symbol} <span aria-hidden="true">›</span>
          </Link>
        ))}
      </div>
    </section>
  );
}
