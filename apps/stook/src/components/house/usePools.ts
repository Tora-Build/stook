// One coin's two pools, the Floors house and the Cone pot, in the same shape,
// so the coin page shows one house card with a switch between them.
// The reads, the math and the instructions are the ones HouseBox and ConePot
// used; only the layout around them changed.
import type { PublicKey } from "@solana/web3.js";
import { useRef } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { stook } from "@sooth/sdk-solana";
import { fmtCompact } from "../../lib/format";
import { ataOf, ensureAta } from "../../lib/chain";
import { isDevnet } from "../../lib/coins";
import { coneSeries } from "../../lib/coneSeries";
import { coneOpen, tableOfSeries, type ConeTable } from "../../lib/rush";
import { useBalance, useMint, useSend, useSeries } from "../../hooks/useChain";
import { useHouseRead } from "../../hooks/useHouse";
import { useComboBook } from "../../hooks/useComboBook";
import { useNow } from "../../hooks/useNow";
import { toUsd, useUsdRates } from "../../lib/usd";
import { nyWhen } from "../../lib/time";
import { tinyUsd } from "../ui/money";

export type Tone = "up" | "down" | "taxi" | "now" | "mute";
type Fee = Parameters<typeof stook.grossFor>[1];

export interface Mine {
  /** What the stake is worth now (at what went in, while a round runs). */
  worth: bigint;
  sharePct: number;
  /** A deposit that waits for the bell or the reset. */
  queuedIn: bigint;
  claimable: bigint;
  /** Shares you can still withdraw. */
  free: bigint;
  /** The coin value of the part that leaves at the bell or the reset. */
  leaving: bigint;
  canClaim: boolean;
  canTakeBack: boolean;
}

export interface Pool {
  kind: "floors" | "cone";
  name: string;
  ready: boolean;
  error: boolean;
  retry: () => void;
  symbol: string;
  decimals: number;
  rate: number | null;
  size: bigint;
  feePerRound: bigint;
  rounds: number;
  /** The house account's address, for its daily history; null until known. */
  house: string | null;
  /** What one round gets from the house: the Floors house's money in today's
   *  round (or what the next one will take), or 1% of the Cone pot. */
  perRound: bigint;
  /** A few words under perRound. */
  perRoundNote: string;
  /** Deposits waiting for the bell or the reset (everyone's). */
  waiting: bigint;
  /** The Cone pot's table, for its open rounds. */
  table?: ConeTable;
  /** The Cone pot only: its money held for open combos (the ComboBook's locked) and what is in its rounds (in_round less that). */
  combos?: { held: bigint; inRounds: bigint } | null;
  busy: boolean;
  status: { tone: Tone; tag: string; line: string };
  /** When money in or out moves: "after the 4 PM bell", "at 00:00 UTC", "now". */
  joins: string;
  mine: Mine | null;
  /** Why a withdrawal can't go now, or null. */
  locked: string | null;
  balance: bigint | undefined;
  fee: Fee;
  /** The least you can deposit, or null when there is no floor. */
  minDeposit: bigint | null;
  /** What leaves the wallet for a deposit of `amount`. */
  grossFor: (amount: bigint) => bigint;
  /** The most a deposit can be from `pct`% of the wallet. */
  fromWallet: (pct: number) => bigint | null;
  /** The value of `pct`% of the free stake. */
  outWorth: (pct: number) => bigint;
  coin: (v: bigint) => string;
  money: (v: bigint) => string;
  usd: (v: bigint) => string | null;
  deposit: (amount: bigint, done?: () => void) => void;
  withdraw: (pct: number, done?: () => void) => void;
  claim: () => void;
  takeBack: () => void;
  pending: { deposit: boolean; withdraw: boolean; claim: boolean; takeBack: boolean };
  sent: { deposit: boolean; withdraw: boolean };
}

/** The most a wallet holding `bal` can deposit: the transfer fee comes on top. */
function netFor(bal: bigint, fee: Fee): bigint {
  if (!fee || fee.bps === 0) return bal;
  let n = (bal * BigInt(10_000 - fee.bps)) / 10_000n;
  for (let i = 0; i < 64 && n > 0n && stook.grossFor(n, fee) > bal; i++) n -= 1n;
  return n;
}

/** The parts both pools share: the reads, your stake and the four sends. */
function usePoolCore(series: PublicKey | null, mint: PublicKey | null, symbol: string) {
  const { publicKey } = useWallet();
  const read = useHouseRead(series);
  const info = useMint(mint).data;
  const rate = useUsdRates().data?.[symbol] ?? null;
  const balance = useBalance(mint, info?.tokenProgram);
  // Failures name the coin, and for a deposit how much more it needs.
  const need = useRef<string | undefined>(undefined);
  const ctx = () => ({ coin: symbol, need: need.current });
  const deposit = useSend("Deposit", ctx);
  const withdraw = useSend("Withdrawal", () => ({ coin: symbol }));
  const cancel = useSend("Deposit taken back", () => ({ coin: symbol }));
  const claim = useSend("Claimed", () => ({ coin: symbol }));
  const h = read.data?.h ?? null, s = read.data?.s ?? null;
  const house = read.house;
  const ready = !!h && !!info && !!house && !!mint;
  const dec = info?.decimals ?? 0;
  const coin = (v: bigint) => `${fmtCompact(v, dec)} ${symbol}`;
  const usd = (v: bigint) => (rate !== null ? tinyUsd(toUsd(v, dec, rate)) : null);
  const money = (v: bigint) => usd(v) ?? coin(v);
  const fee = info?.report.transferFee;

  const mineRaw = h && s ? stook.stakeValue(h, s) : null;
  const worth = mineRaw ? mineRaw.value : 0n;
  const free = mineRaw ? mineRaw.shares - mineRaw.queuedShares : 0n;
  const epoch = h && house ? stook.epochFor(house, h, s) : undefined;
  const busy = !!h && h.round !== null;
  const hasStake = !!mineRaw && (mineRaw.shares > 0n || mineRaw.queuedDeposit > 0n || mineRaw.queuedShares > 0n || mineRaw.claimable > 0n);
  const mine: Mine | null = publicKey && hasStake && mineRaw && h ? {
    worth,
    sharePct: h.totalShares > 0n ? Number((mineRaw.shares * 10_000n) / h.totalShares) / 100 : 0,
    queuedIn: mineRaw.queuedDeposit,
    claimable: mineRaw.claimable,
    free,
    leaving: mineRaw.shares > 0n ? (worth * mineRaw.queuedShares) / mineRaw.shares : 0n,
    canClaim: mineRaw.claimable > 0n || (!!epoch && mineRaw.queuedShares > 0n),
    canTakeBack: mineRaw.queuedDeposit > 0n && busy,
  } : null;

  const refs = (): stook.HouseRefs | null => (house && mint && info ? { house, quoteMint: mint, tokenProgram: info.tokenProgram } : null);
  const ata = publicKey && mint && info ? ataOf(mint, publicKey, info.tokenProgram) : null;
  const outShares = (pct: number) => (free * BigInt(pct)) / 100n;

  return {
    read, h, s, info, rate, ready, dec, coin, usd, money, fee, busy, mine, worth,
    balance: balance.data,
    outWorth: (pct: number) => (mineRaw && mineRaw.shares > 0n ? (worth * outShares(pct)) / mineRaw.shares : 0n),
    fromWallet: (pct: number) => (balance.data === undefined ? null : netFor((balance.data * BigInt(pct)) / 100n, fee)),
    grossFor: (amount: bigint) => stook.grossFor(amount, fee),
    deposit: (amount: bigint, done?: () => void) => {
      const r = refs();
      if (!r || !ata || !publicKey || !mint || !info) return;
      const gross = stook.grossFor(amount, fee), bal = balance.data;
      need.current = bal !== undefined && gross > bal ? fmtCompact(gross - bal, dec) : undefined;
      deposit.mutate([ensureAta(mint, publicKey, info.tokenProgram), stook.houseDepositIx(r, publicKey, ata, amount, epoch, stook.maxGrossFor(amount, [fee]))], { onSuccess: () => done?.() });
    },
    withdraw: (pct: number, done?: () => void) => {
      const r = refs(), n = outShares(pct);
      if (!r || !ata || !publicKey || !mint || !info || n <= 0n) return;
      withdraw.mutate([ensureAta(mint, publicKey, info.tokenProgram), stook.houseWithdrawIx(r, publicKey, ata, n, epoch)], { onSuccess: () => done?.() });
    },
    claim: () => {
      const r = refs();
      if (!r || !ata || !publicKey || !mint || !info) return;
      claim.mutate([ensureAta(mint, publicKey, info.tokenProgram), stook.houseClaimIx(r, publicKey, ata, epoch)]);
    },
    takeBack: () => {
      const r = refs();
      if (!r || !ata || !publicKey) return;
      cancel.mutate([stook.houseCancelDepositIx(r, publicKey, ata)]);
    },
    pending: { deposit: deposit.isPending, withdraw: withdraw.isPending, claim: claim.isPending, takeBack: cancel.isPending },
    sent: { deposit: deposit.isSuccess, withdraw: withdraw.isSuccess },
  };
}

type Core = ReturnType<typeof usePoolCore>;

function shape(c: Core, kind: Pool["kind"], symbol: string, extra: Pick<Pool, "status" | "joins" | "locked" | "minDeposit" | "perRound" | "perRoundNote" | "table" | "combos">): Pool {
  return {
    kind, name: kind === "floors" ? "Floors house" : "Cone pot",
    ready: c.ready, error: c.read.isError && !c.read.data, retry: () => void c.read.refetch(),
    symbol, decimals: c.dec, rate: c.rate,
    size: c.h ? stook.houseCapital(c.h) : 0n,
    feePerRound: c.h?.feeEma ?? 0n,
    rounds: c.h ? Number(c.h.epoch) : 0,
    house: c.read.house?.toBase58() ?? null,
    waiting: c.h?.pendingDeposits ?? 0n,
    busy: c.busy, mine: c.mine, balance: c.balance, fee: c.fee,
    grossFor: c.grossFor, fromWallet: c.fromWallet, outWorth: c.outWorth,
    coin: c.coin, money: c.money, usd: c.usd,
    deposit: c.deposit, withdraw: c.withdraw, claim: c.claim, takeBack: c.takeBack,
    pending: c.pending, sent: c.sent,
    ...extra,
  };
}

/** The coin's Floors house: one standing pool that funds every daily round. */
export function useFloorPool(series: PublicKey | null, mint: PublicKey | null, symbol: string): Pool {
  const c = usePoolCore(series, mint, symbol);
  const s = c.s, h = c.h;
  const locked = !!s && !!h && s.lockedUntil * 1000n > BigInt(Date.now()) && h.opensAfter !== stook.HOUSE_REJECTED
    ? `Locked until ${nyWhen(Number(s.lockedUntil), { weekday: "short", month: "short", day: "numeric", hour: "numeric" })} NY`
    : null;
  return shape(c, "floors", symbol, {
    status: c.busy ? { tone: "up", tag: "Live", line: "In today's round" } : { tone: "taxi", tag: "Queued", line: "Between rounds" },
    joins: c.busy ? "after the 4 PM bell" : "now",
    locked,
    minDeposit: null,
    // In a round: the money it has in today's round. Between rounds: what the
    // next round will take (the program's commit_for).
    perRound: !h ? 0n : c.busy ? h.inRound : stook.commitFor(h.assets, h.feeEma),
    perRoundNote: c.busy ? "In today's round" : "Next round",
  });
}

/** The first Cone series paid in this coin, or null. A series of another
 *  coin's table is skipped before any read. */
function coneSeriesOf(symbol: string): PublicKey | null {
  if (!isDevnet) return null;
  return coneSeries().find((s) => { const t = tableOfSeries(s); return !t?.coin || t.coin.symbol === symbol; }) ?? null;
}

/** The coin's Cone pot, or null when the coin has none. A multi house: each
 *  15-minute round takes 1% of it, and money in or out moves at 00:00 UTC. */
export function useConePool(mint: PublicKey | null, symbol: string): Pool | null {
  const key = coneSeriesOf(symbol);
  const sa = useSeries(key).data;
  const now = useNow();
  const c = usePoolCore(key, mint, symbol);
  const book = useComboBook(key).data ?? null;
  if (!key || !mint) return null;
  // Only a pot of this coin: paid in this mint, with 15-minute rounds.
  if (sa && (!sa.quoteMint.equals(mint) || !stook.isMultiSeries(sa))) return null;
  // A pot that can't be read at all is left out, as before.
  if (c.read.isError && !c.read.data) return null;
  const h = c.h;
  const one = 10n ** BigInt(c.dec);
  const price = h ? stook.houseSharePrice(h) : 0n;
  const paused = !!h && stook.drawnDown(price, h.peakPrice);
  const tooSmall = !!h && !c.busy && stook.multiCommit(h.assets, h.inRound) < one;
  const table = tableOfSeries(key);
  const shut = table ? coneOpen(table, now) : { open: true as const };
  const live = h?.liveRounds ?? 0;
  const status: Pool["status"] = !shut.open && live === 0 ? { tone: "mute", tag: "Closed", line: `Opens ${shut.label} NY` }
    : paused ? { tone: "down", tag: "Paused", line: "Down 20% from its peak. New rounds wait." }
    : sa && !sa.active ? { tone: "down", tag: "Paused", line: "The game is paused." }
    : live > 0 ? { tone: "up", tag: "Live", line: `${live} round${live === 1 ? "" : "s"} running` }
    : tooSmall ? { tone: "taxi", tag: "Waiting", line: `Too small for a round. A round needs 1 ${symbol}.` }
    : { tone: "taxi", tag: "Queued", line: "Between rounds" };
  return shape({ ...c, ready: c.ready && !!sa }, "cone", symbol, {
    status,
    joins: c.busy ? "at 00:00 UTC" : "now",
    locked: null,
    minDeposit: one,
    perRound: h ? stook.multiCommit(h.assets, h.inRound) : 0n,
    perRoundNote: "1% of the pot",
    table,
    // The pot's in_round counts what open combos could win too: show it apart.
    combos: h ? { held: book?.locked ?? 0n, inRounds: h.inRound - (book?.locked ?? 0n) > 0n ? h.inRound - (book?.locked ?? 0n) : 0n } : null,
  });
}
