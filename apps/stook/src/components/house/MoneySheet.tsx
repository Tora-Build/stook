// One sheet to put money in or take it out, for the Floors house and the
// Cone pot alike: an amount, three quick picks, up to three summary lines,
// and one button pinned at the bottom.
import { useEffect, useState } from "react";
import { parseAmount } from "../../lib/format";
import { fromUsd, toUsd } from "../../lib/usd";
import { Seg, Sheet } from "../ui";
import { useFaucet } from "../Faucet";
import type { Pool } from "./usePools";

export type MoneyTab = "in" | "out";

interface Props { pool: Pool; tab: MoneyTab; open: boolean; onTab: (t: MoneyTab) => void; onClose: () => void }

/** Base units as digits the input reads back exactly: never "1e-7", never a float's tail. */
const plain = (u: bigint, dec: number) => { const t = u.toString().padStart(dec + 1, "0"); const i = t.slice(0, t.length - dec), f = t.slice(t.length - dec).replace(/0+$/, ""); return f ? `${i}.${f}` : i; };

const IN_PCTS = [25, 50, 100] as const;
const OUT_PCTS = [25, 50, 75, 100] as const;

export function MoneySheet({ pool, tab, open, onTab, onClose }: Props) {
  const [unitPicked, setUnit] = useState<"usd" | "coin" | null>(null);
  const unit = unitPicked ?? (pool.rate !== null ? "usd" : "coin");
  const [text, setText] = useState("");
  const [pick, setPick] = useState<number | null>(null);
  const [outPct, setOutPct] = useState<number>(100);
  const [done, setDone] = useState<MoneyTab | null>(null);
  const faucet = useFaucet();
  // A fresh sheet each time it opens, or when the pool changes.
  useEffect(() => { if (open) { setText(""); setPick(null); setOutPct(100); setDone(null); } }, [open, pool.kind]);

  const { rate, decimals: dec, symbol } = pool;
  const typed = unit === "usd" && rate !== null ? fromUsd(Number(text.replace(/,/g, "")) || 0, dec, rate) : parseAmount(text, dec);
  const amount = typed && typed > 0n ? typed : null;
  const gross = amount ? pool.grossFor(amount) : null;
  const short = pool.balance !== undefined && gross !== null && pool.balance < gross;
  const tiny = amount !== null && pool.minDeposit !== null && amount < pool.minDeposit;
  const asText = (v: bigint, u: "usd" | "coin") => (u === "usd" && rate !== null ? (Math.floor(toUsd(v, dec, rate) * 100) / 100).toString() : plain(v, dec));
  const fromPct = (pct: number) => { const n = pool.fromWallet(pct); if (n === null) return; setPick(pct); setDone(null); setText(asText(n, unit)); };
  const swapUnit = () => {
    if (rate === null) return;
    const next = unit === "usd" ? "coin" : "usd";
    if (amount) setText(asText(amount, next));
    setUnit(next);
  };

  const m = pool.mine;
  const free = m?.free ?? 0n;
  const outWorth = pool.outWorth(outPct);
  const after = pool.kind === "floors" ? "after the 4 PM bell" : "at 00:00 UTC";
  const where = pool.kind === "floors" ? "Floors house" : "Cone pot";
  const title = tab === "in" ? `Deposit to ${where}` : `Withdraw from ${where}`;

  const footer = tab === "in"
    ? <button type="button" className="u-btn" disabled={!amount || short || tiny || pool.pending.deposit}
        onClick={() => amount && pool.deposit(amount, () => { setText(""); setPick(null); setDone("in"); })}>
        {pool.pending.deposit ? <><span className="u-spin" aria-hidden="true" />Depositing</> : done === "in" ? "Deposited" : "Deposit"}
      </button>
    : <button type="button" className="u-btn" disabled={!!pool.locked || free <= 0n || pool.pending.withdraw}
        onClick={() => pool.withdraw(outPct, () => setDone("out"))}>
        {pool.pending.withdraw ? <><span className="u-spin" aria-hidden="true" />Withdrawing</> : done === "out" ? "Sent" : "Withdraw"}
      </button>;

  return (
    <Sheet open={open} title={title} onClose={onClose} footer={footer}>
      <div className="hm">
        <Seg wide label="Deposit or withdraw" value={tab} onChange={(t) => { setDone(null); onTab(t); }} options={[{ id: "in", label: "Deposit" }, { id: "out", label: "Withdraw" }]} />

        {tab === "in" ? <>
          <div className="hm-amt">
            <label className="hm-input">
              {unit === "usd" && <span className="u-display" aria-hidden="true">$</span>}
              <input className="u-display" value={text} onChange={(e) => { setText(e.target.value); setPick(null); setDone(null); }} inputMode="decimal" placeholder="0" autoComplete="off"
                aria-label={unit === "usd" ? "Amount in dollars" : `Amount in ${symbol}`} />
            </label>
            <button type="button" className="hm-unit" onClick={swapUnit} disabled={rate === null} aria-label={rate !== null ? `Switch to ${unit === "usd" ? symbol : "dollars"}` : undefined}>
              <span className="u-num">{unit === "usd" ? (amount ? pool.coin(amount) : symbol) : amount && rate !== null ? pool.usd(amount) : rate !== null ? "USD" : symbol}</span>
              {rate !== null && <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 2v12M2 5l3-3 3 3M11 14V2M8 11l3 3 3-3" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>}
            </button>
          </div>
          <div className="hm-chips" role="group" aria-label="Part of your wallet">
            {IN_PCTS.map((pct) => <button key={pct} type="button" className="hm-chip" aria-pressed={pick === pct} disabled={pool.balance === undefined} onClick={() => fromPct(pct)}>{pct === 100 ? "Max" : `${pct}%`}</button>)}
          </div>
          <div className="hm-sum">
            <Line k="Wallet" v={pool.balance !== undefined ? pool.coin(pool.balance) : "..."} />
            <Line k="Joins" v={pool.busy ? after : "now"} />
            {gross !== null && amount !== null && gross > amount && pool.fee && <Line k={`You send, with the ${(pool.fee.bps / 100).toFixed(0)}% transfer fee`} v={pool.coin(gross)} />}
            {tiny && pool.minDeposit !== null && <Line k="Least you can deposit" v={pool.coin(pool.minDeposit)} tone="down" />}
          </div>
          {short && <p className="u-cap hm-warn" role="alert">Not enough {symbol}.</p>}
          {short && faucet.ready && <button type="button" className="u-btn2 u-full" style={{ width: "100%" }} disabled={faucet.busy} onClick={() => void faucet.mint()}>
            {faucet.busy ? <><span className="u-spin" aria-hidden="true" />Minting</> : "Get free test coins"}
          </button>}
          <p className="u-cap">The house can lose. Deposit only what you can lose.</p>
        </> : <>
          {free <= 0n ? <p className="u-body hm-none">{m && m.leaving > 0n ? `All of your money leaves ${after}.` : "Nothing to withdraw yet."}</p> : <>
            <div className="hm-amt">
              <span className="u-display">{pool.money(outWorth)}</span>
              <span className="u-cap u-num">{rate !== null ? pool.coin(outWorth) : `${outPct}%`}</span>
            </div>
            <div className="hm-chips" role="group" aria-label="Part of your money">
              {OUT_PCTS.map((pct) => <button key={pct} type="button" className="hm-chip" aria-pressed={outPct === pct} onClick={() => { setOutPct(pct); setDone(null); }}>{pct === 100 ? "All" : `${pct}%`}</button>)}
            </div>
            <div className="hm-sum">
              <Line k="Leaves" v={pool.busy ? `${after.replace("the 4 PM ", "the ")}, at the ${pool.kind === "floors" ? "house" : "pot"}'s value then` : "now"} />
              {pool.locked && <Line k="Locked" v={pool.locked.replace(/^Locked until /, "until ")} tone="down" />}
            </div>
          </>}
        </>}
      </div>
    </Sheet>
  );
}

function Line({ k, v, tone }: { k: string; v: string; tone?: "down" }) {
  return <div className="hm-line"><span className="u-cap">{k}</span><span className={`u-num hm-v ${tone === "down" ? "u-down" : ""}`}>{v}</span></div>;
}
