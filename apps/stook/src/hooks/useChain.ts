import { useCallback, useMemo } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import * as chain from "../lib/chain";
import { keyOf, poolCoinOf } from "../lib/coins";
import { doneTitle, stagedWallet, useToast } from "../components/Toast";
import type { ErrCtx } from "../lib/errors";
import { collectTxs } from "../lib/collect";

export const useLadders = () => {
  const { connection } = useConnection();
  return useQuery({ queryKey: ["ladders"], queryFn: () => chain.fetchLadders(connection), refetchInterval: 15_000 });
};

export const useLadder = (pubkey: PublicKey | null) => {
  const { connection } = useConnection();
  return useQuery({
    queryKey: ["ladder", pubkey?.toBase58()],
    queryFn: () => chain.fetchLadder(connection, pubkey!),
    enabled: !!pubkey,
    refetchInterval: 5_000,
  });
};

export const useSeries = (key: PublicKey | null) => {
  const { connection } = useConnection();
  return useQuery({ queryKey: ["series", key?.toBase58()], queryFn: () => chain.fetchSeries(connection, key!), enabled: !!key, refetchInterval: 60_000 });
};

/** A month of a series' rounds, read by address: day index → round. */
export const useSeriesRounds = (series: PublicKey | null, indices: number[]) => {
  const { connection } = useConnection();
  const keys = useMemo(() => (series ? indices.map((index) => stook.deriveLadderPda({ series, index })) : []), [series, indices.join(",")]);
  return useQuery({
    queryKey: ["series-rounds", series?.toBase58(), indices[0], indices.length],
    queryFn: async () => {
      const found = await chain.fetchLaddersAt(connection, keys);
      const byIndex = new Map<number, chain.LadderRow>();
      indices.forEach((index, n) => { const l = found.get(keys[n]!.toBase58()); if (l) byIndex.set(index, { pubkey: keys[n]!, ladder: l }); });
      return byIndex;
    },
    enabled: !!series && indices.length > 0,
    refetchInterval: 15_000,
  });
};

/** Everything `owner` holds, across rounds. */
export const useHoldings = (owner: PublicKey | null) => {
  const { connection } = useConnection();
  return useQuery({ queryKey: ["holdings", owner?.toBase58()], queryFn: () => chain.fetchHoldings(connection, owner!), enabled: !!owner, refetchInterval: 20_000 });
};

export const usePositions = (ladder: PublicKey | null) => {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  return useQuery({
    queryKey: ["positions", ladder?.toBase58(), publicKey?.toBase58()],
    queryFn: () => chain.fetchPositions(connection, ladder!, publicKey!),
    enabled: !!ladder && !!publicKey,
    // Read from a different node than the one that confirmed the trade, so
    // one refetch after a send can come back a slot behind. Keep reading.
    refetchInterval: 8_000,
  });
};

export const useTranches = (ladder: PublicKey | null, mineOnly: boolean) => {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  return useQuery({
    queryKey: ["tranches", ladder?.toBase58(), mineOnly ? publicKey?.toBase58() : "all"],
    queryFn: () => chain.fetchTranches(connection, ladder!, mineOnly ? publicKey! : undefined),
    enabled: !!ladder && (!mineOnly || !!publicKey),
    refetchInterval: 15_000,
  });
};

export const useMint = (mint: PublicKey | null) => {
  const { connection } = useConnection();
  // The transfer fee in force can change at an epoch boundary (an issuer's
  // scheduled change), so the mint is read again every few minutes.
  return useQuery({ queryKey: ["mint", mint?.toBase58()], queryFn: () => chain.fetchMint(connection, mint!), enabled: !!mint, staleTime: 60_000, refetchInterval: 5 * 60_000 });
};

export const useBalance = (mint: PublicKey | null, tokenProgram: PublicKey | undefined) => {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  return useQuery({
    queryKey: ["balance", mint?.toBase58(), publicKey?.toBase58()],
    queryFn: () => chain.fetchTokenBalance(connection, mint!, publicKey!, tokenProgram!),
    enabled: !!mint && !!publicKey && !!tokenProgram,
    refetchInterval: 10_000,
  });
};

export const useLivePrice = (feedId: Uint8Array | null) => {
  const { connection } = useConnection();
  const key = useMemo(() => (feedId ? Array.from(feedId).join(",") : null), [feedId]);
  return useQuery({ queryKey: ["live", key], queryFn: () => livePrice(connection, feedId!), enabled: !!feedId, refetchInterval: 20_000 });
};

/** Pyth's price for a feed; for a pool-priced anchor, the pool's price from the site's /prices (display only). */
const livePrice = async (connection: Parameters<typeof chain.fetchLivePrice>[0], feedId: Uint8Array): Promise<chain.LivePrice | null> => {
  const coin = poolCoinOf(Array.from(feedId, (b) => b.toString(16).padStart(2, "0")).join(""));
  if (!coin) return chain.fetchLivePrice(connection, feedId);
  const q = ((await (await fetch("/prices", { cache: "no-store" })).json()) as Record<string, { price?: number; at?: number }>)[keyOf(coin)];
  if (typeof q?.price !== "number" || !(q.price > 0)) return null;
  return { price: BigInt(Math.round(q.price * 1e8)), expo: -8, conf: 0n, publishTime: Math.floor((q.at ?? Date.now()) / (q.at && q.at > 1e12 ? 1000 : 1)) };
};

/** A transaction, with the refetches and the toast it implies: check your
 *  wallet, sending, then done (`label`, with the explorer link) or failed (a
 *  plain sentence). `ctx` names the coin, for "Not enough ZCAT." */
export function useSend(label: string, ctx?: () => ErrCtx) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: async (ixs: TransactionInstruction[] | { ixs: TransactionInstruction[]; computeUnits: number }) => {
      const tx = toast.begin(), w = stagedWallet(wallet, tx);
      try {
        const sig = Array.isArray(ixs) ? await chain.send(connection, w, ixs) : await chain.send(connection, w, ixs.ixs, ixs.computeUnits);
        tx.done(doneTitle(label), sig);
        return sig;
      } catch (e) { const why = chain.explainAll(e, ctx?.()); (why.kind === "unsure" ? tx.unsure : tx.fail)(why.text); throw e; }
    },
    onSuccess: () => void qc.invalidateQueries(),
  });
}

/**
 * Collect finished rounds: all of them packed together (lib/collect.ts),
 * signed with one wallet prompt, sent in order, with one toast that counts
 * the steps ("Collecting 1 of 3"). `onStep` gets the same count. Resolves
 * true once everything landed; never throws (the toast says why).
 */
export function useCollect() {
  const { connection } = useConnection();
  const wallet = useWallet();
  const qc = useQueryClient();
  const toast = useToast();
  return useCallback(async (plan: chain.Holding[], onStep?: (n: number, of: number) => void): Promise<boolean> => {
    const owner = wallet.publicKey;
    if (!owner || !plan.length) return false;
    const refund = plan.every((h) => h.ladder.status === "void");
    const tx = toast.begin();
    try {
      const programs = new Map<string, PublicKey | null>();
      for (const h of plan) {
        const k = h.ladder.quoteMint.toBase58();
        if (!programs.has(k)) programs.set(k, (await qc.fetchQuery({ queryKey: ["mint", k], queryFn: () => chain.fetchMint(connection, h.ladder.quoteMint), staleTime: Infinity }))?.tokenProgram ?? null);
      }
      // A round whose coin could not be read would be left out: stop before any prompt, never say "Collected" for part.
      if ([...programs.values()].some((tp) => !tp)) { tx.fail("Could not read a coin. Refresh and try again."); return false; }
      const txs = collectTxs(plan, owner, (m) => programs.get(m.toBase58()));
      if (!txs.length) { tx.fail("Nothing to collect here. Refresh and try again."); return false; }
      const sigs = await chain.sendMany(connection, stagedWallet(wallet, tx), txs, (n, of) => {
        onStep?.(n, of);
        if (of > 1) tx.sending(`${refund ? "Refunding" : "Collecting"} ${n} of ${of}`);
      });
      tx.done(refund ? "Refunded" : "Collected", sigs[sigs.length - 1]);
      return true;
    } catch (e) {
      const part = e instanceof chain.PartlySent ? e : null;
      const why = chain.explainAll(part ? part.why : e);
      (why.kind === "unsure" ? tx.unsure : tx.fail)(part ? `${part.sigs.length} of ${part.of} went through. ${why.text}` : why.text);
      return false;
    } finally {
      void qc.invalidateQueries();
    }
  }, [connection, wallet, qc, toast]);
}

export const useRefs = (ladderKey: PublicKey | null, l: stook.LadderAccount | null | undefined, tokenProgram?: PublicKey): stook.LadderRefs | null =>
  useMemo(() => (ladderKey && l && tokenProgram ? stook.ladderRefs(ladderKey, l, tokenProgram) : null), [ladderKey, l, tokenProgram]);
