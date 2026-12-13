// Reads and writes against the program. Every write goes through the wallet
// adapter with the heap frame prepended (`stook.withHeap`).

import { Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { directQuote } from "./direct";
import { AccountLayout, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { stook, SOOTH_CORE_PROGRAM_ID } from "@sooth/sdk-solana";
import type { WalletContextState } from "@solana/wallet-adapter-react";
import { FAUCET_AUTHORITY_BYTES, PYTH_PUSH_ORACLE, SCAN_RPC_URL } from "./config";
import { plainError, type ErrCtx, type Plain } from "./errors";

export interface LadderRow { pubkey: PublicKey; ladder: stook.LadderAccount }

// Account scans go to the public endpoint: keyed free tiers refuse
// getProgramAccounts, and the public one copes with a scan every few seconds.
const scanner = new Connection(SCAN_RPC_URL, "confirmed");

export async function fetchLadders(_c: Connection): Promise<LadderRow[]> {
  const accounts = await scanner.getProgramAccounts(SOOTH_CORE_PROGRAM_ID, { filters: stook.ladderFilters() });
  return accounts.map((a) => ({ pubkey: a.pubkey, ladder: stook.decodeLadder(a.account.data) }));
}

export async function fetchLadder(c: Connection, pubkey: PublicKey): Promise<stook.LadderAccount | null> {
  const a = await c.getAccountInfo(pubkey);
  return a ? stook.decodeLadder(a.data) : null;
}

export async function fetchSeries(c: Connection, key: PublicKey): Promise<stook.SeriesAccount | null> {
  const a = await c.getAccountInfo(key);
  return a ? stook.decodeSeries(a.data) : null;
}

/** The rounds at these addresses, by address; absent ones are simply missing. */
export async function fetchLaddersAt(c: Connection, keys: PublicKey[]): Promise<Map<string, stook.LadderAccount>> {
  const out = new Map<string, stook.LadderAccount>();
  for (let i = 0; i < keys.length; i += 100) {
    const chunk = keys.slice(i, i + 100);
    const infos = await c.getMultipleAccountsInfo(chunk);
    infos.forEach((a, n) => { if (a && a.data.length === stook.LADDER_SIZE) out.set(chunk[n]!.toBase58(), stook.decodeLadder(a.data)); });
  }
  return out;
}

export interface PositionRow { pubkey: PublicKey; position: stook.LadderPositionAccount }
export async function fetchPositions(_c: Connection, ladder: PublicKey, owner: PublicKey): Promise<PositionRow[]> {
  const accounts = await scanner.getProgramAccounts(SOOTH_CORE_PROGRAM_ID, {
    filters: [
      { memcmp: { offset: 0, bytes: base58(stook.POSITION_DISCRIMINATOR) } },
      { memcmp: { offset: 8, bytes: ladder.toBase58() } },
      { memcmp: { offset: 40, bytes: owner.toBase58() } },
    ],
  });
  return accounts.map((a) => ({ pubkey: a.pubkey, position: stook.decodeLadderPosition(a.account.data) }));
}

export interface TrancheRow { pubkey: PublicKey; tranche: stook.LadderTrancheAccount }
export async function fetchTranches(_c: Connection, ladder: PublicKey, owner?: PublicKey): Promise<TrancheRow[]> {
  const filters = [
    { memcmp: { offset: 0, bytes: base58(stook.TRANCHE_DISCRIMINATOR) } },
    { memcmp: { offset: 16, bytes: ladder.toBase58() } },
  ];
  if (owner) filters.push({ memcmp: { offset: 48, bytes: owner.toBase58() } });
  const accounts = await scanner.getProgramAccounts(SOOTH_CORE_PROGRAM_ID, { filters });
  return accounts.map((a) => ({ pubkey: a.pubkey, tranche: stook.decodeLadderTranche(a.account.data) }));
}

/** One round a wallet is in: its lines and its deposits there. */
export interface Holding { pubkey: PublicKey; ladder: stook.LadderAccount; positions: PositionRow[]; tranches: TrancheRow[] }

/**
 * Everything `owner` holds, in every round: two scans (positions and
 * deposits by owner), then the rounds they are in. Rounds in a layout this
 * program no longer reads are left out.
 */
export async function fetchHoldings(c: Connection, owner: PublicKey): Promise<Holding[]> {
  const [pos, trs] = await Promise.all([
    scanner.getProgramAccounts(SOOTH_CORE_PROGRAM_ID, { filters: [
      { memcmp: { offset: 0, bytes: base58(stook.POSITION_DISCRIMINATOR) } },
      { memcmp: { offset: 40, bytes: owner.toBase58() } },
    ] }),
    scanner.getProgramAccounts(SOOTH_CORE_PROGRAM_ID, { filters: [
      { dataSize: stook.TRANCHE_SIZE },
      { memcmp: { offset: 0, bytes: base58(stook.TRANCHE_DISCRIMINATOR) } },
      { memcmp: { offset: 48, bytes: owner.toBase58() } },
    ] }),
  ]);
  const by = new Map<string, { positions: PositionRow[]; tranches: TrancheRow[] }>();
  const slot = (k: PublicKey) => { const key = k.toBase58(); if (!by.has(key)) by.set(key, { positions: [], tranches: [] }); return by.get(key)!; };
  for (const a of pos) { const p = stook.decodeLadderPosition(a.account.data); slot(p.ladder).positions.push({ pubkey: a.pubkey, position: p }); }
  for (const a of trs) { const t = stook.decodeLadderTranche(a.account.data); slot(t.ladder).tranches.push({ pubkey: a.pubkey, tranche: t }); }
  const keys = [...by.keys()].map((k) => new PublicKey(k));
  const ladders = await fetchLaddersAt(c, keys);
  return keys.filter((k) => ladders.has(k.toBase58())).map((k) => ({ pubkey: k, ladder: ladders.get(k.toBase58())!, ...by.get(k.toBase58())! }));
}

export interface MintInfo { decimals: number; tokenProgram: PublicKey; report: stook.MintReport }
export async function fetchMint(c: Connection, mint: PublicKey): Promise<MintInfo | null> {
  // The transfer fee in force depends on the epoch: a scheduled change takes
  // effect two epochs later. Without it the SDK assumes the newer schedule,
  // which quoted a coin with a pending cut as fee-free and every buy failed
  // its own limit on chain.
  const [a, epoch] = await Promise.all([c.getAccountInfo(mint), c.getEpochInfo().then((e) => BigInt(e.epoch)).catch(() => undefined)]);
  if (!a) return null;
  const report = stook.classifyMint(new Uint8Array(a.data), epoch);
  return { decimals: report.decimals, tokenProgram: a.owner, report };
}

export async function fetchTokenBalance(c: Connection, mint: PublicKey, owner: PublicKey, tokenProgram: PublicKey): Promise<bigint> {
  const ata = getAssociatedTokenAddressSync(mint, owner, false, tokenProgram);
  const a = await c.getAccountInfo(ata);
  if (!a) return 0n;
  return AccountLayout.decode(a.data.subarray(0, AccountLayout.span)).amount;
}

export const ataOf = (mint: PublicKey, owner: PublicKey, tokenProgram: PublicKey) => getAssociatedTokenAddressSync(mint, owner, false, tokenProgram);

/** Makes the wallet's token account for `mint` if it does not exist yet; a no-op otherwise. */
export const ensureAta = (mint: PublicKey, owner: PublicKey, tokenProgram: PublicKey): TransactionInstruction =>
  createAssociatedTokenAccountIdempotentInstruction(owner, ataOf(mint, owner, tokenProgram), owner, mint, tokenProgram);

/** The live Pyth price for a feed, from the push oracle's account. */
export interface LivePrice { price: bigint; expo: number; publishTime: number; conf: bigint }
/** The live price for a feed: Pyth's on-chain price account when it is
 *  fresh, else the site's /pyth route (Hermes). Price accounts can be
 *  left stale for days, and a stale "now" misplaces the whole chart. */
export async function fetchLivePrice(c: Connection, feedId: Uint8Array): Promise<LivePrice | null> {
  const FRESH_SECS = 180;
  let onChain: LivePrice | null = null;
  // A CoinGecko feed has no Pyth account to read.
  if (!stook.postedCoinId(feedId)) try {
    const [pda] = PublicKey.findProgramAddressSync([Uint8Array.of(0, 0), feedId], PYTH_PUSH_ORACLE);
    const a = await c.getAccountInfo(pda);
    if (a) {
      const d = Buffer.from(a.data);
      // PriceUpdateV2: locate the feed id, the price message follows it.
      const at = d.indexOf(Buffer.from(feedId));
      if (at >= 0) onChain = { price: d.readBigInt64LE(at + 32), conf: d.readBigUInt64LE(at + 40), expo: d.readInt32LE(at + 48), publishTime: Number(d.readBigInt64LE(at + 52)) };
    }
  } catch { /* fall through to /pyth */ }
  if (onChain && Date.now() / 1000 - onChain.publishTime < FRESH_SECS) return onChain;
  try {
    const hex = Array.from(feedId, (b) => b.toString(16).padStart(2, "0")).join("");
    const r = await fetch(`/pyth?id=${hex}`, { cache: "no-store" });
    const id = stook.postedCoinId(feedId);
    const j = r.ok ? await r.json() : id ? await directQuote(id) : null;
    if (j) return { price: BigInt(j.price), conf: BigInt(j.conf), expo: Number(j.expo), publishTime: Number(j.publishTime) };
  } catch { /* keep what the chain had */ }
  return onChain;
}

/** Signed bytes whose fate is not known yet; nothing may be sent in their place. */
export class Unconfirmed extends Error {}

/** Re-send `raw` every two seconds until it confirms, or its blockhash dies
 *  (null: not landed, looked for once more). `patient`: a read that fails is
 *  asked again rather than thrown, for three minutes, then Unconfirmed. */
async function follow(c: Connection, raw: Uint8Array, sig: string, lastValidBlockHeight: number, patient = false): Promise<string | null> {
  const until = Date.now() + 180_000;
  // Read the block height BEFORE the status, so a transaction included in
  // the last valid block is seen as landed rather than declared expired.
  const landed = async () => {
    const st = (await c.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
    if (st?.err) throw new Error(`transaction failed: ${JSON.stringify(st.err)}`);
    return !!st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized");
  };
  const ask = async <T,>(read: () => Promise<T>): Promise<T> => {
    for (;;) {
      try { return await read(); } catch (e) {
        if (!patient || (e instanceof Error && e.message.startsWith("transaction failed"))) throw e;
        if (Date.now() > until) throw new Unconfirmed("The network did not answer. Your call may still go through. Check again in a moment.");
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  };
  for (;;) {
    await new Promise((r) => setTimeout(r, 2000));
    const dead = (await ask(() => c.getBlockHeight("confirmed"))) > lastValidBlockHeight;
    if (await ask(landed)) return sig;
    if (dead) break;
    await c.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
  }
  // Before anyone signs again, look once more: a node that answered late must
  // not turn one buy into two.
  await new Promise((r) => setTimeout(r, 2000));
  return (await ask(landed)) ? sig : null;
}

/**
 * Send bytes somebody else built and every signer has signed. Null means they
 * can never land; Unconfirmed means they still might. `again`: they went out
 * before, so a refusal now says nothing about the first time.
 */
export async function sendBuilt(c: Connection, raw: Uint8Array, lastValidBlockHeight: number, again = false): Promise<string | null> {
  if (!again) try { return await follow(c, raw, await c.sendRawTransaction(raw, { skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 0 }), lastValidBlockHeight, true); } catch (e) {
    // The program's own no, before anything was sent, is final. Any other
    // trouble (a node behind, a lost answer) says nothing: follow the bytes.
    if (e instanceof Unconfirmed || (e instanceof Error && (e.message.startsWith("transaction failed") || /custom program error|simulation failed/i.test(e.message)))) throw e;
  }
  return follow(c, raw, base58(Transaction.from(raw).signature!), lastValidBlockHeight, true);
}

export async function send(c: Connection, wallet: WalletContextState, ixs: TransactionInstruction[], computeUnits = 120_000, extraSigners: Keypair[] = [], opts?: { feePayer?: PublicKey }): Promise<string> {
  if (!wallet.publicKey || !wallet.signTransaction) throw new Error("connect a wallet first");
  // The wallet only signs. Broadcasting and confirming are done here: the
  // signed bytes are re-sent every two seconds until the network confirms
  // them or the blockhash dies — devnet drops transactions freely, and a
  // single send with a websocket wait is what produced "expired" for users.
  // If the blockhash does die, the transaction is rebuilt and signed again.
  for (let attempt = 0; ; attempt++) {
    const tx = new Transaction().add(...stook.withHeap(ixs, computeUnits, 50_000));
    tx.feePayer = opts?.feePayer ?? wallet.publicKey;
    const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    if (extraSigners.length) tx.partialSign(...extraSigners);
    // When others pay and sign for everything (the faucet for a wallet with no
    // SOL), the wallet is not a signer, so it is not asked: some wallets refuse.
    const me = wallet.publicKey;
    const walletSigns = tx.feePayer.equals(me) || ixs.some((ix) => ix.keys.some((k) => k.isSigner && k.pubkey.equals(me)));
    const signed = walletSigns ? await guardSign(wallet.signTransaction(tx)) : tx;
    // Once the bytes may have gone out, only following them says whether they
    // landed: a read that fails is never "nothing was sent" (sendBuilt).
    const sig = await sendBuilt(c, signed.serialize(), lastValidBlockHeight);
    if (sig) return sig;
    if (attempt >= 1) throw new Error("The network did not include the transaction in time, twice. Try again in a moment.");
  }
}

/** The wallet gave no answer: its window closed, or it never came back. Nothing was signed or sent. */
export class WalletNoAnswer extends Error {
  // "window closed" reads as a no (errors.ts, sponsorOrder.declined): every caller clears its busy state.
  constructor() { super("The wallet window closed without an answer."); this.name = "WalletSignTransactionError"; }
}

/** How long the page may hold its focus back, with the wallet still silent, before that counts as a no. */
const NO_ANSWER_AFTER_FOCUS_MS = 30_000;
/** The longest any signature may take. */
const NO_ANSWER_MS = 5 * 60_000;

/**
 * A signing promise that always ends. Some wallets never settle the promise
 * when their window is closed, which left "Check your wallet" spinning. The
 * window closing gives the page its focus back: if the wallet is still silent
 * 30 seconds later (or 5 minutes in all), it counts as a no. Giving up is safe
 * here: signing sends nothing (every send broadcasts the signed bytes itself),
 * and a late signature is dropped, never sent.
 */
export function guardSign<T>(p: Promise<T>): Promise<T> {
  if (typeof window === "undefined") return p;
  return new Promise<T>((resolve, reject) => {
    let away = !document.hasFocus(), grace: ReturnType<typeof setTimeout> | undefined;
    const giveUp = () => { stop(); reject(new WalletNoAnswer()); };
    const onBlur = () => { away = true; clearTimeout(grace); grace = undefined; };
    const onFocus = () => { if (away && document.visibilityState === "visible") { clearTimeout(grace); grace = setTimeout(giveUp, NO_ANSWER_AFTER_FOCUS_MS); } };
    const onVis = () => (document.visibilityState === "visible" ? onFocus() : onBlur());
    const cap = setTimeout(giveUp, NO_ANSWER_MS);
    const stop = () => {
      clearTimeout(cap); clearTimeout(grace);
      window.removeEventListener("blur", onBlur); window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onVis);
    };
    window.addEventListener("blur", onBlur); window.addEventListener("focus", onFocus); document.addEventListener("visibilitychange", onVis);
    p.then((v) => { stop(); resolve(v); }, (e: unknown) => { stop(); reject(e); });
  });
}

/** Signs `txs` with one wallet prompt when the wallet can (signAllTransactions), else one prompt each. */
async function signAll(wallet: WalletContextState, txs: Transaction[]): Promise<Transaction[]> {
  if (txs.length > 1 && wallet.signAllTransactions) return guardSign(wallet.signAllTransactions(txs));
  const out: Transaction[] = [];
  for (const tx of txs) out.push(await guardSign(wallet.signTransaction!(tx)));
  return out;
}

/** sendMany stopped part way: `sigs` landed, `cause` stopped the rest. */
export class PartlySent extends Error {
  sigs: string[]; of: number; why: unknown;
  constructor(sigs: string[], of: number, why: unknown) { super(why instanceof Error ? why.message : String(why)); this.sigs = sigs; this.of = of; this.why = why; }
}

/**
 * Several transactions with one wallet prompt: built on one blockhash, signed
 * together, then sent one after another, each followed until it confirms
 * (sendBuilt), in order, so a later one never runs before an earlier one.
 * `onStep(n, of)` before the n-th send. If a blockhash dies before its
 * transaction lands, the rest are signed again once. A failure after the
 * first landed throws PartlySent.
 */
export async function sendMany(c: Connection, wallet: WalletContextState, txs: { ixs: TransactionInstruction[]; computeUnits: number }[], onStep?: (n: number, of: number) => void): Promise<string[]> {
  if (!wallet.publicKey || !wallet.signTransaction) throw new Error("connect a wallet first");
  const sigs: string[] = [];
  let left = txs;
  try {
    for (let attempt = 0; left.length; attempt++) {
      if (attempt >= 2) throw new Error("The network did not include the transaction in time, twice. Try again in a moment.");
      const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
      const built = left.map((t) => {
        const tx = new Transaction().add(...stook.withHeap(t.ixs, t.computeUnits, 50_000));
        tx.feePayer = wallet.publicKey!; tx.recentBlockhash = blockhash;
        return tx;
      });
      const signed = await signAll(wallet, built);
      let n = 0;
      for (; n < signed.length; n++) {
        onStep?.(sigs.length + 1, txs.length);
        // A preflight that cannot find the blockhash (a slow approval of many) refused
        // before anything went out: the same as a dead blockhash, so sign the rest again.
        const sig = await sendBuilt(c, signed[n]!.serialize(), lastValidBlockHeight).catch((e: unknown) => {
          if (!(e instanceof Unconfirmed) && e instanceof Error && /simulation failed[\s\S]*blockhash not found/i.test(e.message)) return null;
          throw e;
        });
        if (!sig) break; // its blockhash died: so did every later one's. Sign the rest again.
        sigs.push(sig);
      }
      left = left.slice(n);
    }
    return sigs;
  } catch (e) {
    if (sigs.length) throw new PartlySent(sigs, txs.length, e);
    throw e;
  }
}

/** Any error a send can throw, as one short sentence a person can act on (lib/errors.ts). */
export function explain(e: unknown, ctx: ErrCtx = {}): string {
  return explainAll(e, ctx).text;
}
/** explain(), with the kind of failure. */
export const explainAll = (e: unknown, ctx: ErrCtx = {}): Plain =>
  // A wallet that went silent did not say no: say what happened.
  e instanceof WalletNoAnswer ? { kind: "declined", text: "Your wallet did not answer. Nothing was sent." } : plainError(e, { faucet: !!FAUCET_AUTHORITY_BYTES, ...ctx });

export const TOKEN_PROGRAMS = { classic: TOKEN_PROGRAM_ID, token2022: TOKEN_2022_PROGRAM_ID };

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let n = 0n; for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = ""; for (; n > 0n; n /= 58n) out = B58[Number(n % 58n)] + out;
  for (const b of bytes) { if (b !== 0) break; out = "1" + out; }
  return out;
}
