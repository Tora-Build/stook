// On-chain combos, as a page reads them: the pot's combo book (what it holds
// for combos), the wallet's combos with each leg's result, and a settle the
// player can send when the keeper is late.
import { useMemo } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import { useQuery } from "@tanstack/react-query";
import { PublicKey } from "@solana/web3.js";
import { SOOTH_CORE_PROGRAM_ID, stook } from "@sooth/sdk-solana";
import * as chain from "../lib/chain";
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { useSend } from "./useChain";

/** The pot's ComboBook, next to its house. Null before the first combo, or with no pot. */
export function useComboBook(series: PublicKey | null) {
  const { connection } = useConnection();
  const house = series ? stook.deriveHouse(series) : null;
  const book = house ? stook.deriveComboBook(house) : null;
  return useQuery({
    queryKey: ["combo-book", book?.toBase58()],
    queryFn: async () => { const a = await connection.getAccountInfo(book!); return a && a.data.length >= stook.COMBO_BOOK_SIZE ? stook.decodeComboBook(a.data) : null; },
    enabled: !!book,
    refetchInterval: 15_000,
  });
}

/** A combo placed from this page, kept so its result still shows after it settles and its account closes. */
export interface SavedCombo {
  key: string; wallet: string; house: string; placedAt: number;
  stake: string; payout: string;
  legs: { ladder: string; lo: number; hi: number; settlesAt: number }[];
}
const SAVED_KEY = "cone-combos";
export function savedCombos(): SavedCombo[] {
  try { const v = JSON.parse(localStorage.getItem(SAVED_KEY) ?? "[]") as SavedCombo[]; return Array.isArray(v) ? v : []; } catch { return []; }
}
/** Keep a combo for two hours after its last close. */
export function saveCombo(c: SavedCombo, now: number) {
  const keep = savedCombos().filter((x) => x.key !== c.key && Math.max(...x.legs.map((g) => g.settlesAt)) > now - 7200);
  try { localStorage.setItem(SAVED_KEY, JSON.stringify([...keep, c].slice(-20))); } catch { /* private mode */ }
}

export type ComboStatus = "waiting" | "won" | "lost" | "refunded";
export type ComboLegState = "hit" | "miss" | "void" | "waiting";

export interface ComboItem {
  key: string;
  /** The account is still on chain: not settled yet. */
  live: boolean;
  account: stook.ComboAccount | null;
  status: ComboStatus;
  outcome: stook.ComboOutcome;
  stake: bigint; payout: bigint;
  legs: { ladder: string; lo: number; hi: number; settlesAt: number; state: ComboLegState; round: stook.LadderAccount | null }[];
  /** When the result was known (unix s): the miss's close, or the last close. Null while waiting. */
  dueSince: number | null;
  placedAt: number | null;
}

const STATUS: Record<stook.ComboOutcome, ComboStatus> = { wait: "waiting", won: "won", lost: "lost", refund: "refunded" };

function legState(l: stook.LadderAccount | null, lo: number, hi: number): ComboLegState {
  if (!l) return "waiting";
  if (l.status === "void") return "void";
  if (l.status === "settled") return l.settledBin !== null && l.settledBin >= lo && l.settledBin <= hi ? "hit" : "miss";
  return "waiting";
}

/** A combo from its legs and their rounds: its status, each leg's result, and when it was due. */
export function comboItem(key: string, live: boolean, account: stook.ComboAccount | null, saved: SavedCombo | null, rounds: Map<string, stook.LadderAccount>): ComboItem {
  const legs = account
    ? account.legs.map((g) => ({ ladder: g.ladder.toBase58(), lo: g.lo, hi: g.hi, settlesAt: Number(g.settlesAt) }))
    : saved!.legs;
  const withRound = legs.map((g) => { const round = rounds.get(g.ladder) ?? null; return { ...g, round, state: legState(round, g.lo, g.hi) }; });
  const outcome = stook.comboOutcome({ legs: legs.map((g) => ({ lo: g.lo, hi: g.hi })) as stook.ComboLeg[] }, withRound.map((g) => g.round));
  const missed = withRound.filter((g) => g.state === "miss").map((g) => g.settlesAt);
  const dueSince = outcome === "wait" ? null : outcome === "lost" ? Math.min(...missed) : Math.max(...legs.map((g) => g.settlesAt));
  return {
    key, live, account, outcome,
    // An account gone with no result to read was settled: its saved legs say how.
    status: STATUS[outcome],
    stake: account?.stake ?? BigInt(saved?.stake ?? "0"), payout: account?.payout ?? BigInt(saved?.payout ?? "0"),
    legs: withRound, dueSince, placedAt: account ? Number(account.openedAt) : saved?.placedAt ?? null,
  };
}

/** The wallet's combos on one pot: the open ones from chain, and the settled ones saved here. Newest first. */
export function useMyCombos(wallet: PublicKey | null, house: PublicKey | null, now: number) {
  const { connection } = useConnection();
  const q = useQuery({
    queryKey: ["my-combos", wallet?.toBase58(), house?.toBase58()],
    queryFn: async () => {
      const found = await connection.getProgramAccounts(SOOTH_CORE_PROGRAM_ID, { filters: stook.comboFilters({ owner: wallet!, house: house! }) });
      const open = found.flatMap((a) => { try { return [{ key: a.pubkey.toBase58(), account: stook.decodeCombo(a.account.data) }]; } catch { return []; } });
      const saved = savedCombos().filter((s) => s.wallet === wallet!.toBase58() && s.house === house!.toBase58());
      const ladders = new Set<string>();
      for (const o of open) for (const g of o.account.legs) ladders.add(g.ladder.toBase58());
      for (const s of saved) for (const g of s.legs) ladders.add(g.ladder);
      const rounds = await chain.fetchLaddersAt(connection, [...ladders].map((k) => new PublicKey(k)));
      return { open, saved, rounds };
    },
    enabled: !!wallet && !!house,
    refetchInterval: 15_000,
  });
  const items = useMemo(() => {
    if (!q.data) return null;
    const { open, saved, rounds } = q.data;
    const live = new Set(open.map((o) => o.key));
    const out = open.map((o) => comboItem(o.key, true, o.account, saved.find((s) => s.key === o.key) ?? null, rounds));
    // A saved combo whose account is gone has settled. One placed a moment ago may not be on chain yet: it waits.
    for (const s of saved) {
      if (live.has(s.key)) continue;
      const it = comboItem(s.key, false, null, s, rounds);
      if (it.outcome === "wait" && now - s.placedAt > 120) continue;
      out.push(it);
    }
    return out.sort((a, b) => (b.placedAt ?? 0) - (a.placedAt ?? 0));
  }, [q.data, now]);
  return { items, refetch: q.refetch };
}

/** The keeper settles a combo within a minute or so. After this long the player may send it. */
export const SETTLE_LATE_SECS = 120;

/** Is a settle due and the keeper late? */
export const settleDue = (c: ComboItem, now: number) => c.live && c.outcome !== "wait" && c.dueSince !== null && now - c.dueSince >= SETTLE_LATE_SECS;

/** Settle one combo: anyone may. A win or a refund needs the owner's token account, so it is made first if missing. */
export function useComboSettle(mint: PublicKey | null, tokenProgram: PublicKey | undefined) {
  const send = useSend("Combo settled");
  const settle = (cranker: PublicKey, c: ComboItem) => {
    if (!mint || !tokenProgram || !c.account) return;
    const pay = c.outcome !== "lost";
    const ix = stook.comboSettleIx({ cranker, combo: new PublicKey(c.key), account: c.account, quoteMint: mint, tokenProgram, pay });
    // The sender pays for the owner's token account if it is missing (a no-op when it exists).
    const owner = c.account.owner, ata = chain.ataOf(mint, owner, tokenProgram);
    const ixs = pay ? [createAssociatedTokenAccountIdempotentInstruction(cranker, ata, owner, mint, tokenProgram), ix] : [ix];
    send.mutate({ ixs, computeUnits: stook.comboSettleComputeUnits });
  };
  return { settle, busy: send.isPending };
}
