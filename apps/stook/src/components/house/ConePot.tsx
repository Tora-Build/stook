// The Cone's pot on the Earn page: one card per Cone series paid in this coin.
// It sits beside the Floors house card with the same layout; its deposit box
// opens inside the card.
// A pot is a multi house: each 15-minute round takes 1% of it, several rounds
// run at once, and once a day (00:00 UTC) every round ends and the pot drains.
// While any round holds its money, deposits and withdrawals wait for that drain.
import { useState } from "react";
import { Link } from "react-router-dom";
import { useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import type { PublicKey } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import { fmtCompact, parseAmount } from "../../lib/format";
import { ataOf, ensureAta } from "../../lib/chain";
import { isDevnet } from "../../lib/coins";
import { coneSeries } from "../../lib/coneSeries";
import { coneHoursText, coneOpen, conePath, tableOfSeries } from "../../lib/rush";
import { useBalance, useMint, useSend, useSeries } from "../../hooks/useChain";
import { useHouseRead } from "../../hooks/useHouse";
import { useNow } from "../../hooks/useNow";
import { fmtUsd, toUsd, useUsdRates } from "../../lib/usd";

interface Props { mint: PublicKey; symbol: string; anchor: string }

/** Every Cone pot paid in this coin. Nothing when there is none. A series
 *  that belongs to another coin's table is skipped before any read, so no
 *  placeholder flashes up for it. */
export function ConePots(p: Props) {
  const mine = coneSeries().filter((s) => { const t = tableOfSeries(s); return !t?.coin || t.coin.symbol === p.symbol; });
  return <>{mine.map((s) => <ConePot key={s.toBase58()} series={s} {...p} />)}</>;
}

/** "5h 12m", "12m", "under a minute". */
function until(secs: number): string {
  if (secs < 60) return "under a minute";
  const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

const PCTS = [25, 50, 100] as const;

function ConePot(p: Props & { series: PublicKey }) {
  const { publicKey } = useWallet();
  const modal = useWalletModal();
  const sa = useSeries(p.series).data;
  const read = useHouseRead(p.series);
  const info = useMint(p.mint).data;
  const rate = useUsdRates().data?.[p.symbol] ?? null;
  const balance = useBalance(p.mint, info?.tokenProgram);
  const now = useNow();
  const [tab, setTab] = useState<"in" | "out">("in");
  const [text, setText] = useState("");
  const [outPct, setOutPct] = useState<number>(100);
  const [moneyOpen, setMoneyOpen] = useState(false);
  const deposit = useSend("Deposit");
  const withdraw = useSend("Withdrawal");
  const cancel = useSend("Deposit taken back");
  const claim = useSend("Claimed");

  const h = read.data?.h, s = read.data?.s ?? null;
  // Only a pot of this coin: its series is paid in this mint and runs 15-minute rounds.
  if (!isDevnet) return null;
  if (sa && (!sa.quoteMint.equals(p.mint) || !stook.isMultiSeries(sa))) return null;
  if (!sa || !h || !info) return read.isError && !read.data ? null : <div className="card house-two house-two-wait" aria-busy="true"><div className="label">The Cone pot</div><p className="dimmer">Reading the pot</p></div>;

  const house = read.house!;
  const dec = info.decimals;
  const coin = (v: bigint) => `${fmtCompact(v, dec)} ${p.symbol}`;
  const money = (v: bigint) => (rate !== null ? fmtUsd(toUsd(v, dec, rate)) : coin(v));
  const refs: stook.HouseRefs = { house, quoteMint: p.mint, tokenProgram: info.tokenProgram };
  const epoch = stook.epochFor(house, h, s);
  const busy = h.round !== null;
  const size = stook.houseCapital(h);
  const one = 10n ** BigInt(dec);

  // Peak and drawdown: the share price now against the highest seen.
  const price = stook.houseSharePrice(h);
  const down = h.peakPrice > 0n && price < h.peakPrice ? Number(((h.peakPrice - price) * 10_000n) / h.peakPrice) / 100 : 0;
  const paused = stook.drawnDown(price, h.peakPrice);
  const tooSmall = !busy && stook.multiCommit(h.assets, h.inRound) < one;
  // A table that only runs in market hours (SI on NVDAx) is shut outside them.
  const table = tableOfSeries(p.series);
  const shut = table ? coneOpen(table, now) : { open: true as const };
  const hours = table ? coneHoursText(table) : null;
  const status = !shut.open && h.liveRounds === 0 ? { tag: "Market closed", tone: "taxi", line: `Market closed. Opens ${shut.label} New York.` }
    : paused ? { tag: "Paused", tone: "down", line: "New rounds stopped: the pot is down 20% from its peak." }
    : !sa.active ? { tag: "Paused", tone: "down", line: "The series is paused." }
    : h.liveRounds > 0 ? { tag: "Live", tone: "up", line: `Backing ${h.liveRounds} round${h.liveRounds === 1 ? "" : "s"} now.` }
    : tooSmall ? { tag: "Waiting", tone: "taxi", line: `Too small for a round. A round needs 1 ${p.symbol}, 1% of the pot.` }
    : { tag: "Between rounds", tone: "taxi", line: "No round holds its money right now." };

  // The daily reset: 00:00 UTC. If rounds are live and today's drain has not
  // run yet, it is due now (the last rounds of the day are settling).
  const today = stook.drainDay(BigInt(now));
  const due = busy && h.drainedDay !== today;
  const nextReset = (today + 1) * 86_400;
  const resetWhen = due ? "any minute now" : `in ${until(nextReset - now)}`;
  const resetLine = `the next daily reset, about 00:00 UTC (${resetWhen})`;

  const mine = s ? stook.stakeValue(h, s) : null;
  const share = mine && h.totalShares > 0n ? Number((mine.shares * 10_000n) / h.totalShares) / 100 : 0;
  const worth = mine ? mine.value : 0n;
  const free = mine ? mine.shares - mine.queuedShares : 0n;
  const ata = publicKey ? ataOf(p.mint, publicKey, info.tokenProgram) : null;
  const fee = info.report.transferFee;
  const typed = parseAmount(text, dec);
  const amount = typed && typed > 0n ? typed : null;
  const gross = amount ? stook.grossFor(amount, fee) : null;
  const short = balance.data !== undefined && gross !== null && balance.data < gross;
  const tiny = amount !== null && amount < one;
  const outShares = (free * BigInt(outPct)) / 100n;
  const outWorth = mine && mine.shares > 0n ? (worth * outShares) / mine.shares : 0n;
  const hasStake = !!mine && (mine.shares > 0n || mine.queuedDeposit > 0n || mine.queuedShares > 0n || mine.claimable > 0n);
  const canClaim = !!mine && (mine.claimable > 0n || (!!epoch && mine.queuedShares > 0n));

  return (
    <section className="card house-two house-pot" aria-label={`The Cone pot, ${p.symbol}`}>
      <div className="house-pot-top">
        <span className="label">The Cone pot</span>
        <span className={`house-pot-tag ${status.tone}`}>{status.tag}</span>
      </div>
      <p className="house-pot-line">Takes the other side of every Cone line on {p.anchor}. A small part of it backs each 15-minute round.</p>
      {hours && <p className="house-pot-hours"><i aria-hidden="true" />Open {hours}.</p>}

      <div className="house-pot-stats">
        <div><span className="label">Pot size</span><b className="num">{money(size)}</b><small className="dimmer">{rate !== null ? coin(size) : ""}</small></div>
        <div><span className="label">In rounds now</span><b className="num">{money(h.inRound)}</b><small className="dimmer">{h.liveRounds} live round{h.liveRounds === 1 ? "" : "s"}</small></div>
        <div><span className="label">Fees per round</span><b className={`num ${h.feeEma > 0n ? "up" : ""}`}>{h.feeEma > 0n ? `+${money(h.feeEma)}` : "None yet"}</b><small className="dimmer">Average, 90% of fees</small></div>
        <div><span className="label">From its peak</span><b className={`num ${down >= 5 ? "down" : ""}`}>{h.peakPrice === 0n ? "No peak yet" : down > 0 ? `${down.toFixed(1)}% down` : "At its peak"}</b><small className="dimmer">Pauses at 20% down</small></div>
      </div>

      <p className={`house-note ${status.tone === "down" ? "down" : ""}`}>{status.line} {busy ? `Money in and out moves once a day, at ${resetLine}.` : "Deposits and withdrawals go through now."}</p>
      <div className="house-two-acts">
        <button className="btn btn-sm house-two-go" aria-expanded={moneyOpen} aria-controls={`pot-${p.series.toBase58()}`} onClick={() => setMoneyOpen((o) => !o)}>{moneyOpen ? "Hide deposit" : "Deposit or withdraw"}</button>
        <Link className="house-pot-play" to={table ? conePath(table) : "/cone"}>Play The Cone ›</Link>
      </div>

      {moneyOpen && <>
        <p className="house-pot-risk">The pot can lose. Each round puts in 1% of it, and at most 8 rounds run at once. New rounds stop if the pot falls 20% from its peak.</p>
        <div className="house-pot-side" id={`pot-${p.series.toBase58()}`}>
          <div className="seg2 house-tabs" role="tablist" aria-label="Deposit or withdraw">
            <button role="tab" aria-selected={tab === "in"} className={tab === "in" ? "on" : ""} onClick={() => setTab("in")}>Deposit</button>
            <button role="tab" aria-selected={tab === "out"} className={tab === "out" ? "on" : ""} onClick={() => setTab("out")}>Withdraw</button>
          </div>

          {tab === "in" ? <>
            <label className="house-amt">
              <input value={text} onChange={(e) => setText(e.target.value)} inputMode="decimal" placeholder="0" aria-label={`Deposit in ${p.symbol}`} />
              <span className="house-amt-alt">{amount && rate !== null ? fmtUsd(toUsd(amount, dec, rate)) : p.symbol}</span>
            </label>
            <div className="house-row dimmer">
              <span>{publicKey ? "Balance" : "Connect a wallet to see your balance"}</span>
              {publicKey && <b className="num">{balance.data !== undefined ? coin(balance.data) : "..."}</b>}
            </div>
            {fee && gross !== null && amount !== null && gross > amount && <div className="house-row dimmer"><span>You send, with the {(fee.bps / 100).toFixed(0)}% transfer fee</span><b className="num">{coin(gross)}</b></div>}
            {busy && <p className="house-note now">Your deposit joins at {resetLine}. You can take it back until then.</p>}
            {tiny && <p className="house-note down">The least you can deposit is 1 {p.symbol}.</p>}
            {short && <p className="house-note down">Not enough {p.symbol}. Get test coins with Faucet in the header.</p>}
            {!publicKey ? <button className="btn btn-block" onClick={() => modal.setVisible(true)}>Connect a wallet</button>
              : <button className="btn btn-block" disabled={!amount || tiny || short || deposit.isPending}
                  onClick={() => ata && amount && deposit.mutate([ensureAta(p.mint, publicKey, info.tokenProgram), stook.houseDepositIx(refs, publicKey, ata, amount, epoch, stook.maxGrossFor(amount, [fee]))], { onSuccess: () => setText("") })}>
                  {deposit.isPending ? "Sending..." : amount ? `Deposit ${coin(amount)}` : "Enter an amount"}
                </button>}
          </> : <>
            {!publicKey ? <>
              <p className="house-empty dimmer">Connect a wallet to see your stake.</p>
              <button className="btn btn-block" onClick={() => modal.setVisible(true)}>Connect a wallet</button>
            </> : free <= 0n ? <p className="house-empty dimmer">{mine && mine.queuedShares > 0n ? `All of your stake leaves at ${resetLine}.` : "Nothing to withdraw yet."}</p> : <>
              <div className="house-amt house-amt-read">
                <span className="house-amt-val num">{coin(outWorth)}</span>
                <span className="house-amt-alt">{outPct}%</span>
              </div>
              <div className="chips chips-sm" role="group" aria-label="Part of your stake">
                {PCTS.map((pct) => <button key={pct} className={`chip ${outPct === pct ? "on" : ""}`} onClick={() => setOutPct(pct)}>{pct === 100 ? "All" : `${pct}%`}</button>)}
              </div>
              {busy && <p className="house-note now">This leaves at {resetLine}, at the pot's value then. Claim it here after.</p>}
              <button className="btn btn-block" disabled={outShares <= 0n || withdraw.isPending}
                onClick={() => ata && withdraw.mutate([ensureAta(p.mint, publicKey, info.tokenProgram), stook.houseWithdrawIx(refs, publicKey, ata, outShares, epoch)])}>
                {withdraw.isPending ? "Sending..." : busy ? `Withdraw ${outPct === 100 ? "it all" : `${outPct}%`} at the reset` : `Withdraw ${coin(outWorth)}`}
              </button>
            </>}
          </>}

          {publicKey && hasStake && mine && (
            <div className="house-pot-yours" aria-label="Your share">
              <div className="house-row"><span className="label">Your share</span><b className="num">{share > 0 && share < 0.1 ? "Under 0.1%" : `${share.toFixed(1)}%`} of the pot</b></div>
              <div className="house-row dimmer"><span>{busy ? "Worth, at what went in" : "Worth now"}</span><b className="num">{coin(worth)}</b></div>
              {mine.queuedDeposit > 0n && <div className="house-row"><span>Joins at the reset</span><b className="num">{coin(mine.queuedDeposit)}</b></div>}
              {mine.queuedShares > 0n && <div className="house-row"><span>Leaves at the reset</span><b className="num">{((Number(mine.queuedShares) / Number(mine.shares || 1n)) * 100).toFixed(0)}% of your stake</b></div>}
              {mine.claimable > 0n && <div className="house-row"><span>Ready to claim</span><b className="num up">{coin(mine.claimable)}</b></div>}
              {(canClaim || (mine.queuedDeposit > 0n && busy && ata)) && <div className="house-yours-act">
                {canClaim && ata && <button className="btn btn-sm" disabled={claim.isPending} onClick={() => claim.mutate([ensureAta(p.mint, publicKey, info.tokenProgram), stook.houseClaimIx(refs, publicKey, ata, epoch)])}>
                  {claim.isPending ? "Claiming..." : mine.claimable > 0n ? `Claim ${coin(mine.claimable)}` : "Claim your withdrawal"}
                </button>}
                {mine.queuedDeposit > 0n && busy && ata && <button className="btn btn-sm btn-ghost" disabled={cancel.isPending} onClick={() => cancel.mutate([stook.houseCancelDepositIx(refs, publicKey, ata)])}>
                  {cancel.isPending ? "Sending..." : "Take back the deposit"}
                </button>}
              </div>}
            </div>
          )}
        </div>
      </>}
    </section>
  );
}
