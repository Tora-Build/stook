// The Cone's order and send: the player's line in, one quote for all four
// points out, and one signature that places them. Built on the same parts as
// a single call (useCallOrder): the same limits, the same send() with its
// rebroadcast and no double send, and the same free first call.
//
// One transaction holds the account create and all four trades: measured at
// 1108 bytes and 25 accounts with four own-vault rounds (packages/sdk-solana/
// tests/path.test.ts), under the 1232-byte packet, so no lookup table. If a
// line ever does not fit, it goes as two transactions, one after the other.
//
// The free first call is built and signed by the server for one trade only,
// so a sponsored line takes two prompts: the free point first (the existing
// sponsored path), then the rest in one transaction.
import { useCallback, useMemo, useRef, useState } from "react";
import { useConnection, useWallet, type WalletContextState } from "@solana/wallet-adapter-react";
import { useQueryClient } from "@tanstack/react-query";
import { PublicKey, SendTransactionError, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import { ataOf, ensureAta, explain, guardSign, sendBuilt, Unconfirmed } from "../lib/chain";
import { comboMinPayout, comboMoved, comboWhyText, quoteCombo, type ComboCtx, type ComboPathQuote } from "../lib/comboPath";
import { coinText, fewText, followToEnd, moved as movedLegs, pathComputeUnits, quotePath, quoteSells, type LegQuote, type PathPoint, type PathQuote, type SellLeg, type Sure } from "../lib/path";
import { sponsorCoin, useCallSend, useSponsorOffer } from "../lib/sponsor";
import { declined } from "../lib/sponsorOrder";
import { toUsd } from "../lib/usd";
import type { RushData } from "./useRush";
import { useBalance, useSend } from "./useChain";

export type PathStage = "idle" | "wallet" | "sending" | "placed" | "error";
/** roundIndex lists, and the quote the trades went at (taken again at send time: its shares are what was bought). */
export interface PathSendResult { sigs: string[]; placed: number[]; missed: number[]; quote: PathQuote }
/** A combo sent: its signature, its account's address, and the quote it went at. */
export interface ComboSendResult { sig: string; combo: string; quote: ComboPathQuote }
export type PathErrorKind = "moved" | "declined" | "network" | "unsure" | "short" | "few" | "partial" | "other";
export interface PathError { kind: PathErrorKind; text: string; legs?: number[] }

const PACKET = 1232;
const MOCK_MS = 900;
/** After a free point whose fate is not known, no new try for this long: its blockhash is dead by then. */
const UNSURE_HOLD_MS = 120_000;
const UNSURE_WAIT_MS = 5_000;

export const PATH_TEXT = {
  declined: "You said no in your wallet. Your line is still here.",
  network: "The network is busy. Nothing was placed. Try again.",
  unsure: "Your line may still go through. Check again in a moment.",
  moved: "The odds moved. Check them and place again.",
  short: "Not enough coin",
  few: "Only 1 point is still open. Wait for the next round to open.",
} as const;

/** "3 of 4 points placed. The other point was not." */
export function partialText(placed: number, of: number): string {
  const miss = of - placed;
  return `${placed} of ${of} points placed. ${miss === 1 ? "The other point was not." : `The other ${miss} were not.`}`;
}

const nowSecs = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function usePath(p: {
  data: RushData;
  points: PathPoint[] | null;
  spendPerPoint: bigint;
  sure: Sure;
  dropped: number[];
  /** "total" mode: base units split over the open points; spendPerPoint is then ignored. */
  total?: bigint | null;
  /** The coin calls are paid in, for "Not enough ZCAT". */
  coin?: string;
  /** Combo mode: one stake (net) on every point, and what the program prices it on (null in practice). Null: normal mode. */
  combo?: { stake: bigint; ctx: ComboCtx | null } | null;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const qc = useQueryClient();
  const mock = p.data.mock !== 0;
  const owner = wallet.publicKey;

  // The coin and its token program, from any round on chain.
  const refs = p.data.cols.find((c) => c.refs)?.refs ?? null;
  const mint = refs?.quoteMint ?? null, tokenProgram = refs?.tokenProgram;
  const balance = useBalance(mock ? null : mint, tokenProgram);

  const opts = { now: p.data.now, transferFee: p.data.transferFee, dropped: p.dropped, total: p.total ?? null };
  const raw = useMemo(
    () => (p.points && p.points.length ? quotePath(p.data.cols, p.points, p.spendPerPoint, p.sure, opts) : null),
    [p.data.cols, p.points, p.spendPerPoint, p.sure, p.dropped.join(","), p.total, p.data.now, p.data.transferFee], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // Combo mode: one quote for the whole line, priced as the program prices it.
  const comboOn = !!p.combo;
  const comboQ = useMemo(
    () => (p.combo && p.points && p.points.length ? quoteCombo(p.data.cols, p.points, p.combo.stake, p.sure, { now: p.data.now, transferFee: p.data.transferFee, dropped: p.dropped, ctx: p.combo.ctx }) : null),
    [p.data.cols, p.points, p.combo?.stake, p.combo?.ctx, p.sure, p.dropped.join(","), p.data.now, p.data.transferFee], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // The free first call covers the first included point only.
  const first = raw?.legs.find((l) => l.included) ?? null;
  const coin = !mock && mint ? sponsorCoin(mint) : null;
  const offer = useSponsorOffer(mock ? null : owner, coin, first?.key ?? "");
  const firstFunded = !!first && balance.data !== undefined && balance.data >= first.limit;
  // A combo skips the free call: its stake goes to the pot in one transaction.
  const sponsored = !comboOn && !!offer && !!first && p.data.usd !== null && offer(toUsd(first.cost, p.data.decimals, p.data.usd), firstFunded);
  const quote: PathQuote | null = raw ? { ...raw, sponsoredLeg: sponsored && first ? first.roundIndex : null } : null;

  // What the wallet must hold: every limit, less the free point's.
  const need = quote ? quote.legs.filter((l) => l.included && l.roundIndex !== quote.sponsoredLeg).reduce((s, l) => s + l.limit, 0n) : 0n;
  const short = !mock && !!owner && balance.data !== undefined && (comboOn ? !!comboQ && balance.data < comboQ.pays : !!quote && balance.data < need);

  const [stage, setStage] = useState<PathStage>("idle");
  const [error, setError] = useState<PathError | null>(null);
  const busy = useRef(false);
  const hold = useRef(0);
  const accept = useRef(false);
  const shown = useRef(quote); shown.current = quote;
  const shownCombo = useRef(comboQ); shownCombo.current = comboQ;
  const latest = useRef(p); latest.current = p;
  const callSend = useCallSend("Point placed");

  // The last error, readable right after send() resolves (state lags a render).
  const lastError = useRef<PathError | null>(null);
  const setErr = (e: PathError | null) => { lastError.current = e; setError(e); };
  const fail = (e: PathError) => { setErr(e); setStage("error"); return null; };
  const unsure = () => { setErr({ kind: "unsure", text: PATH_TEXT.unsure }); setStage("sending"); };

  /**
   * Sign one transaction, send it and follow it to its end. While its fate is
   * not known it may still land, so the stage stays blocked and nothing is
   * sent in its place: the same bytes are followed until they confirm, or
   * their blockhash dies and they are not there. Only then may the player try
   * again. A plain timeout with no doubt signs once more, as chain's send() does.
   */
  const sendOne = async (signer: WalletContextState, ixs: TransactionInstruction[], computeUnits: number): Promise<string> => {
    for (let attempt = 0; ; attempt++) {
      const tx = new Transaction().add(...stook.withHeap(ixs, computeUnits, 50_000));
      tx.feePayer = owner!;
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      tx.recentBlockhash = blockhash;
      const raw = (await signer.signTransaction!(tx)).serialize();
      // The node's own no (its simulation failed) is final. Any other trouble may still let it land: follow the bytes.
      try { await connection.sendRawTransaction(raw, { skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 0 }); }
      catch (e) { if (e instanceof SendTransactionError) throw e; }
      const { sig, doubt } = await followToEnd({
        follow: () => sendBuilt(connection, raw, lastValidBlockHeight, true),
        unsure: (e) => e instanceof Unconfirmed, onUnsure: unsure, wait: async () => { await sleep(UNSURE_WAIT_MS); },
      });
      if (sig) { if (doubt) setErr(null); return sig; }
      if (doubt || attempt >= 1) throw new Error("The network did not include the transaction in time.");
    }
  };

  const send = useCallback(async (): Promise<PathSendResult | null> => {
    if (busy.current || Date.now() < hold.current) return null;
    const seen = shown.current, q = latest.current;
    if (!seen || !q.points) return null;
    busy.current = true;
    setErr(null);
    try {
      // Quote again at the clock the trades land on. A leg now under 90 s to its lock drops out (why "soon").
      const fresh = quotePath(q.data.cols, q.points, q.spendPerPoint, q.sure, { now: mock ? q.data.now : nowSecs(), transferFee: q.data.transferFee, dropped: q.dropped, total: q.total ?? null });
      if (fresh.open < 2) return fail({ kind: "few", text: fewText(fresh) });
      const fell = movedLegs(seen, fresh);
      if (fell.length && !accept.current) return fail({ kind: "moved", text: PATH_TEXT.moved, legs: fell });
      accept.current = false;
      const legs = fresh.legs.filter((l) => l.included);
      const shownIn = seen.legs.filter((l) => l.included).map((l) => l.roundIndex);
      const lost = shownIn.filter((i) => !legs.some((l) => l.roundIndex === i));

      if (mock) {
        setStage("sending");
        await sleep(MOCK_MS);
        setStage("placed");
        if (lost.length) setErr({ kind: "partial", text: partialText(legs.length, legs.length + lost.length), legs: lost });
        return { sigs: legs.map((l) => `mock-${l.roundIndex}-${Date.now().toString(36)}`), placed: legs.map((l) => l.roundIndex), missed: lost, quote: fresh };
      }

      if (!owner || !wallet.signTransaction) return fail({ kind: "other", text: "Connect a wallet to place your line." });
      // A wallet is in, but the coin's details are still on their way: say so, not "connect a wallet".
      if (!mint || !tokenProgram) return fail({ kind: "other", text: "Still loading. Try again in a moment." });
      const freeLeg = seen.sponsoredLeg !== null && legs[0]?.roundIndex === seen.sponsoredLeg ? legs[0]! : null;
      const paid = freeLeg ? legs.slice(1) : legs;
      if (balance.data !== undefined && balance.data < paid.reduce((s, l) => s + l.limit, 0n)) return fail({ kind: "short", text: PATH_TEXT.short });

      const userToken = ataOf(mint, owner, tokenProgram);
      const colOf = (l: LegQuote) => q.data.cols.find((c) => c.round.index === l.roundIndex && c.refs)!;
      const tradeOf = (l: LegQuote) => stook.tradeLadderIx(colOf(l).refs!, { user: owner, userToken, shape: l.shape, shares: l.shares, limit: l.limit });
      // The stage turns to "sending" once the wallet hands back a signature.
      const signer: WalletContextState = { ...wallet, signTransaction: async (tx) => { const s = await guardSign(wallet.signTransaction!(tx)); setStage("sending"); return s; } };
      const sigs: string[] = [], placed: number[] = [];

      // 1. The free point, through the sponsored path (its own prompt).
      if (freeLeg) {
        setStage("wallet");
        const trade = tradeOf(freeLeg);
        const r = await callSend.mutateAsync({
          ixs: [ensureAta(mint, owner, tokenProgram), trade], computeUnits: stook.tradeComputeUnits(freeLeg.shape), funded: balance.data !== undefined && balance.data >= freeLeg.limit,
          sponsor: { coin: coin!, ladder: freeLeg.key, shape: freeLeg.shape, shares: freeLeg.shares, limit: freeLeg.limit, spend: `cone:${freeLeg.spend}`, trade, tokenProgram, covered: true },
        }).catch((e: unknown) => e);
        if (r instanceof Unconfirmed) {
          // The free point may still land. The sponsored path keeps its bytes and follows them first on the next try,
          // so after the hold a new click cannot place it twice.
          hold.current = Date.now() + UNSURE_HOLD_MS;
          unsure();
          setTimeout(() => { if (Date.now() >= hold.current) setStage("error"); }, UNSURE_HOLD_MS);
          return null;
        }
        if (r instanceof Error || !r || typeof r !== "object" || !("sig" in r)) return fail(errorOf(r, []));
        sigs.push((r as { sig: string }).sig); placed.push(freeLeg.roundIndex);
      }

      // 2. The rest in one transaction, or two when they do not fit one packet.
      const groups = fits(owner, [ensureAta(mint, owner, tokenProgram), ...paid.map(tradeOf)]) ? [paid] : [paid.slice(0, Math.ceil(paid.length / 2)), paid.slice(Math.ceil(paid.length / 2))];
      for (const g of groups) {
        if (!g.length) continue;
        setStage("wallet");
        try {
          sigs.push(await sendOne(signer, [ensureAta(mint, owner, tokenProgram), ...g.map(tradeOf)], pathComputeUnits(g.map((l) => l.shape))));
          placed.push(...g.map((l) => l.roundIndex));
        } catch (e) {
          const missed = legs.filter((l) => !placed.includes(l.roundIndex)).map((l) => l.roundIndex);
          if (!placed.length) return fail(errorOf(e, missed));
          // Some points are in: say how many, keep what landed, and leave the rest as a draft.
          void qc.invalidateQueries();
          const all = [...missed, ...lost];
          setErr({ kind: "partial", text: partialText(placed.length, placed.length + all.length), legs: all });
          setStage("error");
          return { sigs, placed, missed: all, quote: fresh };
        }
      }
      void qc.invalidateQueries();
      if (lost.length) { setErr({ kind: "partial", text: partialText(placed.length, placed.length + lost.length), legs: lost }); setStage("error"); }
      else setStage("placed");
      return { sigs, placed, missed: lost, quote: fresh };
    } finally {
      busy.current = false;
    }
  }, [mock, owner, wallet, mint, tokenProgram, balance.data, connection, coin, callSend, qc]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Send the combo: one combo_open, alone in its own transaction (a token
   * account create may go first; the program allows it). Quoted again at the
   * clock first. Under 2 points it refuses ("few"); a multiplier that fell
   * more than 3% asks again ("moved"). It signs for a payout 3% under the
   * quote and for at most the stake plus the coin's fee.
   */
  const sendCombo = useCallback(async (): Promise<ComboSendResult | null> => {
    if (busy.current || Date.now() < hold.current) return null;
    const seen = shownCombo.current, q = latest.current;
    if (!seen || !q.points || !q.combo) return null;
    busy.current = true;
    setErr(null);
    try {
      const fresh = quoteCombo(q.data.cols, q.points, q.combo.stake, q.sure, { now: mock ? q.data.now : nowSecs(), transferFee: q.data.transferFee, dropped: q.dropped, ctx: q.combo.ctx });
      if (fresh.n < 2) return fail({ kind: "few", text: "A combo needs at least 2 open points." });
      if (fresh.refusal) return fail({ kind: "other", text: comboWhyText(fresh, (u) => coinText(u, q.data, q.coin)) ?? "Refresh and try again." });
      if ((comboMoved(seen, fresh) || seen.key !== fresh.key) && !accept.current) return fail({ kind: "moved", text: PATH_TEXT.moved });
      accept.current = false;

      if (mock) {
        setStage("sending");
        await sleep(MOCK_MS);
        setStage("placed");
        return { sig: `mock-combo-${Date.now().toString(36)}`, combo: `mock-combo-${Date.now().toString(36)}`, quote: fresh };
      }

      const ctx = q.combo.ctx;
      if (!owner || !wallet.signTransaction || !mint || !tokenProgram || !ctx) return fail({ kind: "other", text: "Connect a wallet to place your combo." });
      if (balance.data !== undefined && balance.data < fresh.pays) return fail({ kind: "short", text: PATH_TEXT.short });
      const house = stook.deriveHouse(ctx.house.series), nonce = stook.comboNonce();
      const open = stook.comboOpenIx({
        owner, house, series: ctx.house.series, quoteMint: mint, tokenProgram, vault: ctx.house.vault, ownerToken: ataOf(mint, owner, tokenProgram),
        nonce, stake: fresh.stake, maxGross: stook.grossFor(fresh.stake, q.data.transferFee), minPayout: comboMinPayout(fresh),
        legs: fresh.open.map((l) => ({ ladder: new PublicKey(l.ladder), lo: l.lo, hi: l.hi })),
      });
      const signer: WalletContextState = { ...wallet, signTransaction: async (tx) => { const s = await guardSign(wallet.signTransaction!(tx)); setStage("sending"); return s; } };
      setStage("wallet");
      try {
        const sig = await sendOne(signer, [ensureAta(mint, owner, tokenProgram), open], stook.comboOpenComputeUnits);
        void qc.invalidateQueries();
        setStage("placed");
        return { sig, combo: stook.deriveCombo(house, owner, nonce).toBase58(), quote: fresh };
      } catch (e) {
        return fail(errorOf(e, []));
      }
    } finally {
      busy.current = false;
    }
  }, [mock, owner, wallet, mint, tokenProgram, balance.data, connection, qc]); // eslint-disable-line react-hooks/exhaustive-deps

  /** The next send() takes the new odds. */
  const confirmMoved = useCallback(() => { accept.current = true; setErr(null); setStage("idle"); }, []);
  /** A fresh start (a new stroke, another line): old errors leave the screen. Not while a send is out or its fate is unsure. */
  const reset = useCallback(() => {
    if (busy.current || Date.now() < hold.current) return;
    accept.current = false; setErr(null); setStage("idle");
  }, []);

  // "Not enough coin" names the table's coin.
  const errShown = error?.kind === "short" && p.coin ? { ...error, text: `Not enough ${p.coin}` } : error;
  return { quote, combo: comboQ, stage, error: errShown, short, sponsored, connected: mock || !!owner, send, sendCombo, confirmMoved, reset, lastError: () => lastError.current };
}

export type PathOrder = ReturnType<typeof usePath>;

/** A held call to sell, by its round's key. */
export interface SellPick { ladder: string; shape: stook.Shape; shares: bigint }

/**
 * Sell held calls of a line now: one sale, or every open point in one
 * transaction (several tradeLadderIx with negative shares, each with the
 * sell limit Ticket uses, withHeap and the trades' summed compute). Quoted
 * again at the moment of sending, from the rounds as last read. When the
 * sales do not fit one packet they go as two transactions.
 */
export function useLineSell(data: RushData, onPracticeSold?: (picks: SellPick[]) => void) {
  const wallet = useWallet();
  const send = useSend("Sold");
  const mock = data.mock !== 0;
  const [busy, setBusy] = useState<string | null>(null);
  const latest = useRef(data); latest.current = data;
  const sell = useCallback(async (id: string, picks: SellPick[]): Promise<boolean> => {
    if (busy || !picks.length) return false;
    const d = latest.current, now = mock ? d.now : nowSecs();
    const colOf = (k: string) => d.cols.find((c) => c.round.key === k && !c.past);
    const legs: SellLeg[] = picks.flatMap((p) => { const c = colOf(p.ladder), terms = c?.ladder ?? c?.mock; return c && terms && now < c.round.locksAt ? [{ ladder: p.ladder, terms, shape: p.shape, shares: p.shares }] : []; });
    const plan = quoteSells(legs, now, mock ? undefined : d.transferFee);
    if (!plan.legs.length) return false;
    setBusy(id);
    try {
      if (mock) { await sleep(MOCK_MS); onPracticeSold?.(plan.legs.map((l) => ({ ladder: l.ladder, shape: l.shape, shares: -l.shares }))); return true; }
      const owner = wallet.publicKey;
      const refs = d.cols.find((c) => c.refs)?.refs;
      if (!owner || !refs) return false;
      const mint = refs.quoteMint, tp = refs.tokenProgram, userToken = ataOf(mint, owner, tp);
      const ixOf = (l: (typeof plan.legs)[number]) => stook.tradeLadderIx(colOf(l.ladder)!.refs!, { user: owner, userToken, shape: l.shape, shares: l.shares, limit: l.limit });
      const ready = plan.legs.filter((l) => colOf(l.ladder)?.refs);
      const all = [ensureAta(mint, owner, tp), ...ready.map(ixOf)];
      const half = Math.ceil(ready.length / 2);
      const groups = fits(owner, all) ? [ready] : [ready.slice(0, half), ready.slice(half)];
      for (const g of groups) {
        if (!g.length) continue;
        await send.mutateAsync({ ixs: [ensureAta(mint, owner, tp), ...g.map(ixOf)], computeUnits: pathComputeUnits(g.map((l) => l.shape)) });
      }
      return true;
    } catch { return false; /* the toast says why */ } finally { setBusy(null); }
  }, [busy, mock, wallet.publicKey, send, onPracticeSold]);
  return { sell, busy };
}

/** Does one transaction with these instructions fit the packet, as send() builds it? */
function fits(owner: PublicKey, ixs: TransactionInstruction[]): boolean {
  try {
    const tx = new Transaction().add(...stook.withHeap(ixs, 1_400_000, 50_000));
    tx.feePayer = owner;
    tx.recentBlockhash = PublicKey.default.toBase58();
    return tx.serializeMessage().length + 1 + 64 <= PACKET;
  } catch { return false; }
}
function errorOf(e: unknown, legs: number[]): PathError {
  const text = e instanceof Error ? e.message : String(e ?? "");
  if (declined(e)) return { kind: "declined", text: PATH_TEXT.declined, legs };
  if (e instanceof Unconfirmed) return { kind: "unsure", text: PATH_TEXT.unsure, legs };
  if (/did not include the transaction in time|ran out of time|blockhash|expired|timed? ?out/i.test(text)) return { kind: "network", text: PATH_TEXT.network, legs };
  const why = explain(e);
  if (/^Not enough of the coin/.test(why)) return { kind: "short", text: PATH_TEXT.short, legs };
  return { kind: "other", text: why, legs };
}
