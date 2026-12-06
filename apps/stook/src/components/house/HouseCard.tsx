// The coin's house as one card. Floors and the Cone are a switch inside it,
// not two houses: the big number, four tiles, one status line, what to do now,
// and Deposit and Withdraw, which open the same sheet for either pool.
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useWallet } from "@solana/wallet-adapter-react";
import { useConnect } from "../ConnectWallet";
import type { stook } from "@sooth/sdk-solana";
import { Empty, Loading, Pill, Seg } from "../ui";
import { IcDeposit, IcHouse, IcWithdraw } from "../ui/icons";
import { MoneySheet, type MoneyTab } from "./MoneySheet";
import { HouseStats } from "./HouseStats";
import type { Pool } from "./usePools";
import "../../web/combo.css";

type Kind = Pool["kind"];

/** The card's state when there is no Floors pool to show. */
export type FloorsState = "ready" | "loading" | "error" | "none" | "nonet";

interface Props {
  symbol: string;
  anchor: string;
  floors: Pool | null;
  floorsState: FloorsState;
  cone: Pool | null;
  /** Today's Floors round: null when there is none, undefined while it loads. */
  floorsRound?: stook.LadderAccount | null;
  onPickDay: () => void;
  onRetry: () => void;
}

const pctText = (p: number) => (p > 0 && p < 0.1 ? "under 0.1%" : `${p.toFixed(1)}%`);


export function HouseCard(p: Props) {
  const { publicKey, connecting } = useWallet();
  const connect = useConnect();
  const [params, setParams] = useSearchParams();
  const kind: Kind = params.get("pot") === "cone" && p.cone ? "cone" : "floors";
  const [sheet, setSheet] = useState<MoneyTab | null>(null);
  const pick = (k: Kind) => {
    setSheet(null);
    setParams((prev) => { const n = new URLSearchParams(prev); if (k === "cone") n.set("pot", "cone"); else n.delete("pot"); return n; }, { replace: true, preventScrollReset: true });
  };
  const pool = kind === "cone" ? p.cone : p.floors;
  const open = (t: MoneyTab) => { if (!publicKey) connect(); else setSheet(t); };
  // ?deposit=1 (from Earn): open the deposit sheet once, when the pool is read.
  const asked = useRef(params.get("deposit") === "1");
  useEffect(() => {
    if (!asked.current || !pool?.ready || connecting) return;
    asked.current = false;
    setParams((prev) => { const n = new URLSearchParams(prev); n.delete("deposit"); return n; }, { replace: true, preventScrollReset: true });
    if (publicKey) setSheet("in"); else connect();
  }, [pool?.ready, connecting, publicKey, connect, setParams]);

  return (
    <section className="u-card house-card" id="house" aria-labelledby="house-h">
      <div className="u-card-head">
        <h2 id="house-h" className="u-h u-h-ic"><span className="u-h-badge" aria-hidden="true"><IcHouse size={20} /></span>House</h2>
        <span className="u-cap">You keep 90% of the fees</span>
      </div>
      {p.cone && <Seg wide label="Which pool" value={kind} onChange={pick} options={[{ id: "floors", label: "Floors house" }, { id: "cone", label: "Cone pot" }]} />}
      <div className="house-card-body" role={p.cone ? "tabpanel" : undefined}>
        {pool ? <PoolView pool={pool} symbol={p.symbol} anchor={p.anchor} floorsRound={p.floorsRound} onOpen={open} onRetry={pool.retry} />
          : p.floorsState === "none" ? <Empty title="No house yet" line="Fund one day and you are its house." action={<button type="button" className="u-btn" onClick={p.onPickDay}>Pick a day</button>} />
          : p.floorsState === "error" ? <Trouble onRetry={p.onRetry} />
          : p.floorsState === "nonet" ? <Empty title="No rounds here yet" line="This coin has no rounds on this network." />
          : <Loading rows={3} />}
      </div>
      {pool && <MoneySheet pool={pool} tab={sheet ?? "in"} open={sheet !== null} onTab={setSheet} onClose={() => setSheet(null)} />}
    </section>
  );
}

function Trouble({ onRetry }: { onRetry: () => void }) {
  return <div className="house-trouble"><p className="u-body">Can't read the house.</p><button type="button" className="u-link" onClick={onRetry}>Try again</button></div>;
}

function PoolView({ pool, symbol, anchor, floorsRound, onOpen, onRetry }: { pool: Pool; symbol: string; anchor: string; floorsRound?: stook.LadderAccount | null; onOpen: (t: MoneyTab) => void; onRetry: () => void }) {
  if (pool.error) return <Trouble onRetry={onRetry} />;
  if (!pool.ready) return <Loading rows={3} />;
  const m = pool.mine;
  const big = m ? m.worth : pool.size;
  const floors = pool.kind === "floors";
  const after = floors ? "after the bell" : "at 00:00 UTC";
  const bigCap = [pool.rate !== null ? pool.coin(big) : null, m ? `Your share ${pctText(m.sharePct)}` : null].filter(Boolean).join(". ");
  // The pot's epoch counts daily resets, not rounds: it runs several rounds at once.
  const n = pool.rounds.toLocaleString("en-US"), one = pool.rounds === 1;
  const rounds = floors ? `${n} round${one ? "" : "s"} played` : `${n} daily reset${one ? "" : "s"} so far`;
  // When the tiles show money waiting to join, what it earns a round moves here.
  const earned = pool.waiting > 0n && pool.feePerRound > 0n ? `Earns +${pool.money(pool.feePerRound)} a round. ` : "";
  return (
    <>
      <div className="house-big">
        <span className="u-cap">{m ? "Your money" : floors ? "House size" : "Pot size"}</span>
        <span className="u-display">{pool.money(big)}</span>
        {bigCap && <span className="u-cap u-num">{bigCap}</span>}
      </div>
      <HouseStats pool={pool} floorsRound={floorsRound} />
      <p className="u-cap">{earned}{rounds}.</p>
      {pool.combos && <div className="house-combos">
        <div className="u-row"><div className="u-row-main"><span className="u-row-t">In rounds</span><span className="u-cap">Backing the live rounds now</span></div><span className="u-num">{pool.money(pool.combos.inRounds)}</span></div>
        <div className="u-row"><div className="u-row-main"><span className="u-row-t">Held for combos</span><span className="u-cap">Set aside to pay open combos if they win</span></div><span className="u-num">{pool.money(pool.combos.held)}</span></div>
      </div>}
      <div className="house-status">
        <Pill tone={pool.status.tone}>{pool.status.tag}</Pill>
        <span className="u-body">{pool.status.line}</span>
      </div>
      <p className="u-cap house-how">
        {floors ? `Takes the other side of every Floors call on ${symbol}. Money in or out moves after the 4 PM bell.`
          : `Takes the other side of every Cone line on ${anchor}. Money in or out moves at the daily reset, 00:00 UTC.`}
      </p>
      {m && (m.canClaim || m.queuedIn > 0n || m.leaving > 0n) && <div className="house-acts">
        {m.canClaim && <div className="u-row">
          <div className="u-row-main"><span className="u-row-t">{m.claimable > 0n ? "Ready to claim" : "Your withdrawal is ready"}</span>{m.claimable > 0n && <span className="u-cap u-num">{pool.coin(m.claimable)}</span>}</div>
          <button type="button" className="u-btn2" disabled={pool.pending.claim} onClick={pool.claim}>{pool.pending.claim ? <><span className="u-spin" aria-hidden="true" />Claiming</> : "Claim"}</button>
        </div>}
        {m.queuedIn > 0n && <div className="u-row">
          <div className="u-row-main"><span className="u-row-t">Joins {after}</span><span className="u-cap u-num">{pool.coin(m.queuedIn)}</span></div>
          {m.canTakeBack && <button type="button" className="u-link u-nochev" disabled={pool.pending.takeBack} onClick={pool.takeBack}>{pool.pending.takeBack ? "Taking back" : "Take back"}</button>}
        </div>}
        {m.leaving > 0n && <div className="u-row">
          <div className="u-row-main"><span className="u-row-t">Leaving {after}</span><span className="u-cap u-num">{pool.coin(m.leaving)}</span></div>
        </div>}
      </div>}
      <div className="u-pair">
        <button type="button" className="u-btn" onClick={() => onOpen("in")}><IcDeposit />Deposit</button>
        <button type="button" className="u-btn2" onClick={() => onOpen("out")}><IcWithdraw />Withdraw</button>
      </div>
      {!floors && <p className="u-cap">The pot can lose. Each round uses 1% of it. New rounds stop if it falls 20% from its peak.</p>}
    </>
  );
}
