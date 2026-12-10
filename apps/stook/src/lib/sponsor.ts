// A wallet's first call is on Stook (infra/actions/src/sponsor.mjs). The server
// builds the call and pays for it, the wallet signs, the app sends it. When
// the server says no, or is slow, the call goes the way every call goes. One
// rule above the rest: one click never becomes two calls. So signed bytes are
// written down before they are sent, and nothing replaces them while they
// could still land.
import { useConnection, useWallet, type WalletContextState } from "@solana/wallet-adapter-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { Transaction, type Connection, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import type { stook } from "@sooth/sdk-solana";
import { doneTitle, stagedWallet, useToast } from "../components/Toast";
import type { ErrCtx } from "./errors";
import { coinByMint, keyOf, takesCalls } from "./coins";
import { CLUSTER, FAUCET_AUTHORITY_BYTES } from "./config";
import { askAgain, covers, declined, hideMs, isOrder, markOf, readOffer, type Offer } from "./sponsorOrder";
import { explainAll, send, sendBuilt, Unconfirmed } from "./chain";

export interface SponsoredOrder { coin: string; ladder: string; shape: stook.Shape; shares: bigint; limit: bigint; /** What was typed: the same spend on the same call is the same order. */ spend: string; trade: TransactionInstruction; tokenProgram: PublicKey; covered: boolean }
interface Order { ixs: TransactionInstruction[]; computeUnits: number; sponsor: SponsoredOrder | null; /** The wallet holds the coins itself. */ funded: boolean }
interface Built { key: string; trade: TransactionInstruction; tx: string; height: number; at: number }
interface Sent { raw: string; height: number; at: number; mark: string }

const ASK_MS = 6_000;
/** A built tx the wallet turned down is offered again for this long; its blockhash lives about a minute. */
const KEEP_MS = 40_000;
/** A second click this soon on the same call means the first one, not another. */
const AGAIN_MS = 5 * 60_000;
let built: Built | null = null;
/** How long this wallet's built tx is still worth offering. */
const heldMs = (who: string) => (built?.key.startsWith(`${who}|`) ? Math.max(0, built.at + KEEP_MS - Date.now()) : 0);
/** A round the server refused this wallet's free call on, until when; and wallets that cannot sign one. */
const refused = new Map<string, number>(), unfit = new Set<string>();
const shapeKey = (s: stook.Shape) => `${s.lo}-${s.hi}-${s.h}`;
const slot = (owner: string) => `stook:sponsored:${owner}`;
// Memory first: a browser that refuses storage still keeps the rule until a reload.
const mem = new Map<string, Sent>();
const sentOf = (owner: string): Sent | null => { const m = mem.get(owner); if (m) return m; try { return JSON.parse(localStorage.getItem(slot(owner)) ?? "null"); } catch { return null; } };
const note = (owner: string, s: Sent) => { mem.set(owner, s); try { localStorage.setItem(slot(owner), JSON.stringify(s)); } catch { /* memory has it */ } };
const forget = (owner: string) => { mem.delete(owner); try { localStorage.removeItem(slot(owner)); } catch { /* nothing to clear */ } };

/** Follow a sponsored tx to its end and then forget it. Null: it never landed and never can. */
async function finish(c: Connection, owner: string, s: Sent, again: boolean): Promise<string | null> {
  try {
    const sig = await sendBuilt(c, Buffer.from(s.raw, "base64"), s.height, again);
    forget(owner);
    return sig;
  } catch (e) { if (!(e instanceof Unconfirmed)) forget(owner); throw e; }
}

/** The server's tx for this order; null when unavailable, slow, or not the order; its own words when the last try still holds the place. */
async function ask(owner: PublicKey, o: SponsoredOrder): Promise<{ tx: Transaction; trade: TransactionInstruction; height: number } | string | null> {
  const who = owner.toBase58(), key = `${who}|${markOf(o.ladder, o.shape, o.spend)}`;
  try {
    if (!built || built.key !== key || Date.now() - built.at > KEEP_MS) {
      const r = await fetch("/api/sponsor", { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(ASK_MS), body: JSON.stringify({ account: who, coin: o.coin, ladder: o.ladder, shape: shapeKey(o.shape), shares: o.shares.toString(), limit: o.limit.toString() }) });
      if (!r.ok) {
        const why = ((await r.json().catch(() => null)) as { why?: string } | null)?.why, ms = hideMs(why ?? "chain");
        if (ms) refused.set(`${who}|${o.ladder}`, Date.now() + ms);
        return why === "pending" ? OPEN : null;
      }
      const j = (await r.json()) as { transaction: string; lastValidBlockHeight: number };
      built = { key, trade: o.trade, tx: j.transaction, height: j.lastValidBlockHeight, at: Date.now() };
    }
    const tx = Transaction.from(Buffer.from(built.tx, "base64"));
    return isOrder(tx, owner, built.trade, o.tokenProgram) ? { tx, trade: built.trade, height: built.height } : null;
  } catch { return null; }
}

const SHORT = `The free first call is not available right now.${FAUCET_AUTHORITY_BYTES ? " Use test coins in the header." : ""}`;
const OPEN = "Your last try is still open. Try again in two minutes.";
const FAILED = "The free call did not work. Click again to pay for it yourself.";

/** Place a call: sponsored when offered, else as any other. */
async function place(c: Connection, wallet: WalletContextState, o: Order): Promise<{ sig: string; free: boolean }> {
  const owner = wallet.publicKey;
  if (!owner || !wallet.signTransaction) throw new Error("connect a wallet first");
  const who = owner.toBase58();
  // An earlier one that was never seen to land or die comes first.
  const before = sentOf(who);
  if (before) {
    const sig = await finish(c, who, before, true);
    const mark = o.sponsor ? markOf(o.sponsor.ladder, o.sponsor.shape, o.sponsor.spend) : "";
    if (sig && before.mark === mark && Date.now() - before.at < AGAIN_MS) return { sig, free: true };
    if (sig) throw new Error("Your earlier call went through. Check it, then place this one.");
  }
  const s = o.sponsor?.covered && !unfit.has(who) ? o.sponsor : null, got = s && (await ask(owner, s));
  if (s && got && typeof got !== "string") {
    let raw: Buffer | null = null, signed: Transaction | null = null;
    try {
      signed = await wallet.signTransaction(got.tx);
      // Throws when the wallet changed a byte: the server's signature no longer fits.
      raw = signed.serialize();
      if (!isOrder(signed, owner, got.trade, s.tokenProgram)) raw = null;
    } catch (e) { if (declined(e)) throw e; /* a wallet that cannot sign it: nothing was sent */ }
    // Told it was free, so it never turns into a paid prompt on the same click.
    if (!raw) { unfit.add(who); throw new Error(o.funded ? FAILED : SHORT); }
    if (raw && signed) {
      built = null;
      const sent: Sent = { raw: raw.toString("base64"), height: got.height, at: Date.now(), mark: markOf(s.ladder, s.shape, s.spend) };
      note(who, sent);
      const sig = await finish(c, who, sent, false);
      if (sig) return { sig, free: true };
      // The blockhash died and it is not there. Told it was free, so no paid prompt on this click.
      throw new Error("The free call ran out of time. Try again.");
    }
  }
  if (got === OPEN) throw new Error(OPEN);
  if (!o.funded) throw new Error(typeof got === "string" ? got : SHORT);
  return { sig: await send(c, wallet, o.ixs, o.computeUnits), free: false };
}

/** Whether this wallet's first call is on Stook, in this round's coin. Devnet only; off when the server does not answer. */
export function useSponsorOffer(owner: PublicKey | null, coin: string | null, ladder: string): ((usd: number, holds: boolean) => boolean) | null {
  const toast = useToast();
  const qc = useQueryClient();
  const who = owner?.toBase58();
  const q = useQuery({
    queryKey: ["sponsor", who], enabled: !!who && CLUSTER === "devnet", staleTime: 60_000, refetchInterval: (x) => askAgain(x.state.data, who ? heldMs(who) : 0), retry: false,
    queryFn: async (): Promise<Offer> => {
      try {
        const r = await fetch(`/api/sponsor?wallet=${who}`, { signal: AbortSignal.timeout(ASK_MS) }), j = r.ok ? await r.json() : { pending: true };
        return readOffer(j, qc.getQueryData<Offer>(["sponsor", who]), heldMs(who!) > 0);
      } catch { return readOffer({ pending: true }, qc.getQueryData<Offer>(["sponsor", who]), heldMs(who!) > 0); }
    },
  });
  const o = q.data, yes = !!o?.eligible && !!who && coin !== null && o.coins.includes(coin) && !unfit.has(who) && !((refused.get(`${who}|${ladder}`) ?? 0) > Date.now());
  // Said once a visit for each wallet.
  useEffect(() => {
    if (!yes || !who || told.has(who) || !o || coin === null || !covers(o, coin, 1, false)) return;
    told.add(who);
    toast.ok("First call is on us");
  }, [yes, who, o, coin, toast]);
  return yes && o && coin !== null ? (usd, holds) => covers(o, coin, usd, holds) : null;
}
const told = new Set<string>();

/** The server's name for the coin a round is paid in; null when it is not one of ours or has no call API (CALL_COINS). */
export const sponsorCoin = (mint: PublicKey): string | null => { const c = coinByMint(mint); return c && takesCalls(c) ? keyOf(c) : null; };

/** useSend for a call: the same toasts and refetches, the sponsored way first. */
export function useCallSend(label: string, ctx?: () => ErrCtx) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: async (o: Order) => {
      const tx = toast.begin();
      try {
        const r = await place(connection, stagedWallet(wallet, tx), o);
        tx.done(r.free ? `${doneTitle(label)}. This one was on us.` : doneTitle(label), r.sig);
        return r;
      } catch (e) { const why = explainAll(e, ctx?.()); (why.kind === "unsure" ? tx.unsure : tx.fail)(why.text); throw e; }
    },
    onSuccess: () => void qc.invalidateQueries(),
    onError: () => void qc.invalidateQueries({ queryKey: ["sponsor"] }),
  });
}
