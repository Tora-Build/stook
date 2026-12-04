// The sheet a box opens: how much to spend, what it pays if ZEC closes in the
// box, and one button to call. A live round uses the app's one call order
// (useCallOrder: the quote, the free first call, the send). Mock rounds
// quote the same way from the SDK and send nothing.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useCallOrder } from "../../hooks/useCallOrder";
import { pctText } from "../../lib/call";
import { nyWhen } from "../../lib/time";
import { fmtUsd, fromUsd, toUsd } from "../../lib/usd";
import { RUSH } from "../../lib/rush";
import { binsRange, quoteSpend, type Box } from "../../lib/rushGrid";
import type { RushCol, RushData } from "../../hooks/useRush";
import { ConnectWallet } from "../ConnectWallet";

export interface SheetProps { col: RushCol; box: Box; data: RushData; onClose: () => void }

const px = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: RUSH.dp, maximumFractionDigits: RUSH.dp })}`;

/** "between $412.30 and $413.33", "above $425.10": the prices the box pays on. */
function rangeText(col: RushCol, box: Box): string {
  const [lo, hi] = binsRange(col.round, box.bins![0], box.bins![1]);
  if (!Number.isFinite(lo) && !Number.isFinite(hi)) return "at any price";
  if (!Number.isFinite(lo)) return `below ${px(hi)}`;
  if (!Number.isFinite(hi)) return `above ${px(lo)}`;
  return `between ${px(lo)} and ${px(hi)}`;
}

export function BoxSheet(p: SheetProps) {
  // Esc closes it.
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === "Escape") p.onClose(); }; addEventListener("keydown", k); return () => removeEventListener("keydown", k); }, [p.onClose]); // eslint-disable-line react-hooks/exhaustive-deps
  return p.col.ladder && p.col.refs ? <LiveSheet {...p} /> : <MockSheet {...p} />;
}

function LiveSheet(p: SheetProps) {
  const { col, box, data } = p;
  const order = useCallOrder({ refs: col.refs!, ladder: col.ladder!, shape: box.shape, transferFee: data.transferFee, now: data.now, usd: data.usd, positions: [] });
  const [spend, setSpendRaw] = useState<number>(RUSH.spends[0]);
  const setSpend = (v: number) => { setSpendRaw(v); order.setText(String(v)); };
  useEffect(() => { if (order.send.isSuccess) p.onClose(); }, [order.send.isSuccess]); // eslint-disable-line react-hooks/exhaustive-deps
  const win = order.toWin !== null && data.usd !== null ? toUsd(order.toWin, data.decimals, data.usd) : null;
  const button: ReactNode = !order.connected ? <ConnectWallet>Connect to call</ConnectWallet>
    : <button className="btn btn-block rush-go" disabled={!order.q || order.stale || order.short || order.send.isPending || data.usd === null} onClick={order.submit}>
        {order.send.isPending ? "Calling…" : order.short ? `Not enough ${RUSH.coin}` : `Call for $${spend}`}
      </button>;
  return <SheetView {...p} spend={spend} setSpend={setSpend} win={win} mult={order.mult} button={button}
    note={data.usd === null ? `Reading the ${RUSH.coin} price…` : order.sponsored ? "Your first call is on us." : order.q ? null : "This box cannot take a call right now."} />;
}

function MockSheet(p: SheetProps) {
  const { col, box, data } = p;
  const [spend, setSpend] = useState<number>(RUSH.spends[0]);
  const q = useMemo(() => (col.mock && box.shape && data.usd ? quoteSpend(col.mock, box.shape, fromUsd(spend, data.decimals, data.usd), data.now) : null), [col.mock, box.shape, spend, data.now, data.usd, data.decimals]);
  const win = q && data.usd ? toUsd(q.pays, data.decimals, data.usd) : null;
  return <SheetView {...p} spend={spend} setSpend={setSpend} win={win} mult={q ? Number(q.pays) / Number(q.cost) : null}
    button={<button className="btn btn-block rush-go" disabled>{`Call for $${spend}`}</button>} note="Practice mode: made-up rounds. Nothing is sent." />;
}

function SheetView(p: SheetProps & { spend: number; setSpend: (v: number) => void; win: number | null; mult: number | null; button: ReactNode; note: string | null }) {
  const { col, box } = p;
  const when = nyWhen(col.round.settlesAt, { hour: "numeric", minute: "2-digit" });
  const range = rangeText(col, box);
  const held = col.held.filter((h) => box.bins && h.shape.lo <= box.bins[1] && h.shape.hi >= box.bins[0]);
  return (
    <div className="rush-sheet-wrap" onClick={(e) => { if (e.target === e.currentTarget) p.onClose(); }}>
      <section className="rush-sheet" role="dialog" aria-modal="true" aria-labelledby="rush-sheet-t">
        <button className="rush-x" onClick={p.onClose} aria-label="Close">×</button>
        <p className="rush-sheet-k">Closes {when} New York</p>
        <h3 id="rush-sheet-t">ZEC closes {range}</h3>
        <p className="rush-sheet-c"><b>{pctText(box.chance)}</b> chance, by the round's odds now</p>
        <div className="rush-spends" role="radiogroup" aria-label="Spend">
          {RUSH.spends.map((v) => (
            <button key={v} role="radio" aria-checked={p.spend === v} className={p.spend === v ? "on" : ""} onClick={() => p.setSpend(v)}>${v}</button>
          ))}
        </div>
        <div className="rush-pays">
          <span>Pays if ZEC closes in this box</span>
          <b className="up">{p.win !== null ? `≈ ${fmtUsd(p.win)}` : "…"}</b>
          {p.mult !== null && <small>{p.mult.toFixed(1)}× your spend</small>}
        </div>
        {p.button}
        {held.length > 0 && <p className="rush-sheet-n">You already hold a call in this box. A new call adds to it.</p>}
        {p.note && <p className="rush-sheet-n">{p.note}</p>}
        <p className="rush-sheet-f">You pay in {RUSH.coin}. Calls lock {Math.round((col.round.settlesAt - col.round.locksAt) / 6) / 10} min before the close. The round settles on the CoinGecko price of ZEC posted on chain at {when}.</p>
      </section>
    </div>
  );
}
