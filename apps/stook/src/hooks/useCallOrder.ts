// One order for the call on the tower: what you spend, the shares it buys,
// what leaves the wallet, the limit signed for, and the send. The ticket, the
// tower's WIN tag and the phone's call bar all read this one quote, so no two
// numbers on the page disagree.
import { useCallback, useDeferredValue, useMemo, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { stook } from "@sooth/sdk-solana";
import { fmtCompact, parseAmount } from "../lib/format";
import { coinByMint } from "../lib/coins";
import type { ErrCtx } from "../lib/errors";
import { ataOf, ensureAta, type PositionRow } from "../lib/chain";
import { fromUsd, toUsd } from "../lib/usd";
import { sameShape } from "../lib/call";
import { sponsorCoin, useCallSend, useSponsorOffer } from "../lib/sponsor";
import { useBalance, useMint } from "./useChain";

export type Unit = "coin" | "usd";

export function useCallOrder(p: { refs: stook.LadderRefs; ladder: stook.LadderAccount; shape: stook.Shape | null; transferFee?: stook.TransferFee; now: number; usd: number | null; positions: PositionRow[] }) {
  const { publicKey } = useWallet();
  // The amount is what you spend, in dollars or the coin: shares are the
  // program's unit, not the player's. Dollars first when the coin has a price.
  const [unitPicked, setUnitPicked] = useState<Unit | null>(null);
  const unit: Unit = unitPicked ?? (p.usd !== null ? "usd" : "coin");
  const [typed, setText] = useState<string | null>(null);
  const text = typed ?? (unit === "usd" ? "1" : "100");
  const setUnit = (u: Unit) => { setUnitPicked(u); setText(null); };
  const l = p.ladder, dec = l.decimals;
  const balance = useBalance(l.quoteMint, p.refs.tokenProgram);
  // A failed send names the coin and, when the wallet is short, how much more it needs.
  const failCtx = useRef<() => ErrCtx>(() => ({}));
  const send = useCallSend("Call placed", () => failCtx.current());
  // Dragging a tab changes the call every frame; the quote follows a beat behind.
  const s = useDeferredValue(p.shape);
  // Stale while the deferred shape has not caught up, including a call that
  // just went away (the first end of a range): never quote the call before.
  const stale = (s === null) !== (p.shape === null) || (!!s && !!p.shape && !sameShape(s, p.shape));
  // The fee rises over the last six hours; quote at the rate this trade lands at.
  const feeBps = stook.feeBpsAt(l, BigInt(p.now));
  const quoteOf = (sh: stook.Shape, n: bigint) => { try { return stook.quoteTrade({ curve: l.curve, b: stook.depthAt(l, BigInt(p.now)), feeBps, decimals: dec }, sh, n); } catch { return null; } };
  const quote = (n: bigint) => quoteOf(s!, n);
  // A spend becomes the most shares it buys, the coin's transfer fee included.
  const budget = unit === "coin" ? parseAmount(text, dec) : p.usd ? fromUsd(Number(text.replace(/,/g, "")) || 0, dec, p.usd) : null;
  const sharesOf = (sh: stook.Shape | null): bigint | null => {
    if (!sh || !budget || budget <= 0n || l.b === 0n) return null;
    const cost = (n: bigint) => { const x = quoteOf(sh, n); return x ? stook.grossFor(x.total, p.transferFee) : null; };
    let lo = 0n, hi = budget > 0n ? budget : 1n;
    for (let k = 0; k < 64; k++) { const c = cost(hi); if (c === null || c > budget) break; lo = hi; hi *= 2n; }
    for (let k = 0; k < 64 && hi - lo > 1n; k++) { const mid = (lo + hi) / 2n, c = cost(mid); if (c !== null && c <= budget) lo = mid; else hi = mid; }
    return lo > 0n ? lo : null;
  };
  const shares = useMemo(() => sharesOf(s), [unit, text, budget, s, l, dec, feeBps, p.transferFee]); // eslint-disable-line react-hooks/exhaustive-deps
  /** What another call would pay for the same spend, as a multiple: the How sure chips read it, so they match the order. */
  const multOf = (sh: stook.Shape): number | null => {
    const n = sharesOf(sh), x = n ? quoteOf(sh, n) : null;
    if (!x) return null;
    const cost = stook.grossFor(x.total, p.transferFee), win = stook.netOf(x.maxPayout, p.transferFee);
    return cost > 0n ? Number(win) / Number(cost) : null;
  };
  // A spend larger than the round can take on this line buys only what it can.
  const q = useMemo(() => (s && shares && shares > 0n ? quote(shares) : null), [s, shares, l, dec, feeBps]); // eslint-disable-line react-hooks/exhaustive-deps
  // Wallet numbers, not book numbers: what leaves the wallet includes the
  // coin's transfer fee, and what a payout lands as is net of it again.
  const pays = q ? stook.grossFor(q.total, p.transferFee) : null;
  const lands = (book: bigint) => stook.netOf(book, p.transferFee);
  // What may leave the wallet at most, the coin's transfer fee in force
  // included. A higher fee the issuer has scheduled would take more, so if it
  // starts first the order fails: that is said, not signed for.
  const next = useMint(l.quoteMint).data?.report.nextTransferFee;
  const limit = q ? stook.maxGrossFor(q.total, [p.transferFee]) : null;
  const rising = q ? stook.feeRaises(q.total, p.transferFee, next) : false;
  // Held to what the transaction may take, not the point quote: a balance
  // between the two would pass here and fail on chain.
  const funded = limit !== null && balance.data !== undefined && balance.data >= limit;
  // The Max spend: the most whose signed limit still fits the balance. The
  // limit is the gross plus a 0.5% slippage pad, so Max holds back 0.6%: the
  // pad and a little room for rounding.
  const maxBudget = balance.data !== undefined && balance.data > 0n ? (balance.data * 10_000n) / 10_060n : null;
  // A first call of a few dollars is on Stook, the coins it lacks included.
  const coin = sponsorCoin(l.quoteMint), offer = useSponsorOffer(publicKey, coin, p.refs.ladder.toBase58());
  const sponsored = !!offer && pays !== null && p.usd !== null && offer(toUsd(pays, dec, p.usd), funded);
  const short = limit !== null && balance.data !== undefined && !funded && !sponsored;
  const existing = s ? p.positions.find((r) => sameShape(r.position.shape, s)) ?? null : null;
  const toWin = q ? lands(q.maxPayout) : null;
  const mult = toWin !== null && pays ? Number(toWin) / Number(pays) : null;
  /** What the call lands as if the close is on a floor where it pays `lv`. */
  const at = useCallback((lv: number) => (shares ? stook.netOf(shares * BigInt(lv), p.transferFee) : 0n), [shares, p.transferFee]);
  const latest = useRef(p.shape); latest.current = p.shape;
  failCtx.current = () => ({ coin: coinByMint(l.quoteMint)?.symbol, need: limit !== null && balance.data !== undefined && limit > balance.data ? fmtCompact(limit - balance.data, dec) : undefined });
  const submit = () => {
    // The quote must be for the call on the tower right now, not one before it.
    if (!q || !s || !shares || !publicKey || limit === null || stale || !sameShape(s, latest.current)) return;
    const trade = stook.tradeLadderIx(p.refs, { user: publicKey, userToken: ataOf(l.quoteMint, publicKey, p.refs.tokenProgram), shape: s, shares, limit });
    send.mutate({
      computeUnits: stook.tradeComputeUnits(s), ixs: [ensureAta(l.quoteMint, publicKey, p.refs.tokenProgram), trade], funded: funded || balance.data === undefined,
      sponsor: coin ? { coin, ladder: p.refs.ladder.toBase58(), shape: s, shares, limit, spend: `${unit}:${text}`, trade, tokenProgram: p.refs.tokenProgram, covered: sponsored } : null,
    });
  };
  return { unit, setUnit, text, setText, budget, shape: s, stale, feeBps, shares, q, pays, lands, next, limit, maxBudget, rising, short, sponsored, existing, toWin, mult, multOf, at, submit, send, balance, connected: !!publicKey };
}

export type CallOrder = ReturnType<typeof useCallOrder>;
