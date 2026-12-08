// The combo: a bonus on top of a Cone line. Devnet only, and off unless COMBO=1.
//
// A Cone line is 4 calls placed in one transaction on 4 back-to-back rounds of
// one series (lines.mjs). Each call still pays on its own. On top of that:
//   4 of 4 hit: a bonus of COMBO_PCT_4 % (100) of the line's profit
//   3 of 4 hit: a bonus of COMBO_PCT_3 % (20) of the line's profit, if it made one
// Profit is what the 4 legs pay (shares x level, in base units) minus what
// they cost (amountIn, the program's fee in).
//
// Profit is net of the coin's transfer fee: each leg's pay as it arrives
// (minus the fee) less what each leg's buy took from the wallet. That is the
// program's own transfer out of the wallet, gross of the fee (decode.mjs), so
// a top-up into the same account in the transaction cannot shrink it.
//
// Who gets it: exactly 4 legs in one transaction, on 4 rounds in a row; each
// leg exactly one plain band (one buy, h = 1); every leg at least
// COMBO_MIN_LEG_USD at entry; every leg's chance at entry (price per share) at
// most COMBO_MAX_CHANCE; no void leg; no leg sold before the close; not one of
// our wallets (LEDGER_OPERATORS, the sim's bots) unless it is on COMBO_ALLOW.
// When COMBO_CAPS is set, only the series in it. One bonus per line.
//
// Caps, first come first served by settle time: COMBO_CAPS per series
// ({"<series>":"20000"}, coin units, else COMBO_DAY_CAP) and
// COMBO_WALLET_DAY_CAP per wallet per series, both per UTC day, counted in
// what the bonus wallet sends (gross of the fee). A line past a cap is marked
// "cap reached" and never paid.
//
// Payment: the bonus wallet (COMBO_KEYPAIR) sends the coin to the owner's
// token account (made if missing), gross of the mint's transfer fee so the
// owner nets the bonus, with the memo "stook combo <lineId>". Every row is in
// combo.json in LEDGER_DIR, written whole (temp file, fsync, rename). A row is
// saved as "sending", with its signed transaction's sig, before it is sent.
// A send error never puts it back to "due": a retried send may have landed.
// A "sending" row goes back to "due" only when its sig failed on chain, or
// when its blockhash is 150 blocks past expiry at finalized and neither its
// sig nor its memo is on chain. Every run also reads the memos the bonus
// wallet has sent, and a "due" row whose memo is there is marked paid.
// A row that fails COMBO_MAX_TRIES times (5) is marked "error" and left for a
// person to check. One bad row never stops the others.
//
// Statuses: due (to pay), sending, paid, cap reached, no bonus, not eligible, error.

import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction,
  createTransferCheckedWithFeeInstruction, getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { stook } from "@sooth/sdk-solana";
import { b58encode, isPubkey } from "./b58.mjs";
import { idOf } from "./lines.mjs";
import { level } from "./history.mjs";

export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const MEMO_PROGRAM = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const LEGS = 4;
const DAY = 86_400;
const HELD = new Set(["due", "sending", "paid"]);   // these use up a cap
export const STATUSES = ["due", "sending", "paid", "cap reached", "no bonus", "not eligible", "error"];
const EXPIRY_MARGIN = 150;   // blocks past lastValid, at finalized, before a payout is called expired
export const memoOf = (lineId) => `stook combo ${lineId}`;
export const dayOf = (unix) => Math.floor(unix / DAY);

// ── config ───────────────────────────────────────────────────────────────────
const num = (v, d) => (v === undefined || v === "" ? d : Number.isFinite(Number(v)) ? Number(v) : NaN);
const coinAmount = (v) => /^\d+(\.\d+)?$/.test(String(v));
const keys = (s) => new Set((s ?? "").split(/[\s,]+/).filter(Boolean).map((x) => x.split(":").pop()));

/** The rules from env. A bad value throws: the combo then stays off and /health says why. */
export function comboConfig(env = process.env) {
  const c = {
    enabled: env.COMBO === "1",
    pct4: num(env.COMBO_PCT_4, 100), pct3: num(env.COMBO_PCT_3, 20),
    minLegUsd: num(env.COMBO_MIN_LEG_USD, 1), maxChance: num(env.COMBO_MAX_CHANCE, 0.6),
    dayCap: String(env.COMBO_DAY_CAP ?? "20000"), walletDayCap: String(env.COMBO_WALLET_DAY_CAP ?? "5000"),
    caps: {}, maxPerRun: num(env.COMBO_MAX_PER_RUN, 5), maxTries: num(env.COMBO_MAX_TRIES, 5),
    keypair: env.COMBO_KEYPAIR || null, allow: keys(env.COMBO_ALLOW),
    since: env.COMBO_SINCE ? num(env.COMBO_SINCE, NaN) : null,
    lowCoins: String(env.COMBO_LOW ?? "1000"), lowSol: num(env.COMBO_LOW_SOL, 0.05),
  };
  for (const k of ["pct4", "pct3", "minLegUsd", "maxChance", "maxPerRun", "maxTries", "lowSol"]) if (!(c[k] >= 0)) throw new Error(`combo: bad ${k}`);
  if (c.pct4 > 1000 || c.pct3 > 1000 || c.maxChance > 1) throw new Error("combo: a percent or chance is out of range");
  if (c.since !== null && !(c.since >= 0)) throw new Error("combo: bad COMBO_SINCE");
  for (const k of ["dayCap", "walletDayCap", "lowCoins"]) if (!coinAmount(c[k])) throw new Error(`combo: bad ${k}`);
  if (env.COMBO_CAPS) {
    let j; try { j = JSON.parse(env.COMBO_CAPS); } catch { throw new Error("combo: COMBO_CAPS is not JSON"); }
    for (const [s, v] of Object.entries(j ?? {})) { if (!isPubkey(s) || !coinAmount(v)) throw new Error("combo: bad COMBO_CAPS entry"); c.caps[s] = String(v); }
  }
  for (const a of c.allow) if (!isPubkey(a)) throw new Error("combo: COMBO_ALLOW has an entry that is not an address");
  return c;
}

/** "20000.5" coins in base units. */
export function toBase(coins, decimals) {
  const [w, f = ""] = String(coins).split(".");
  return BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}
export const capOf = (cfg, series) => cfg.caps[series] ?? cfg.dayCap;
/** With COMBO_CAPS set, only the series in it are in the combo. */
export const inCombo = (cfg, series) => Object.keys(cfg.caps).length === 0 || Object.hasOwn(cfg.caps, series);

// ── the book: combo.json ────────────────────────────────────────────────────
/** { since, rows: {lineId: row} } in `dir`. A bad file is never overwritten: it throws. */
export function openBook(dir, { file = "combo.json" } = {}) {
  const path = join(dir, file);
  let data = { since: null, rows: {} };
  if (existsSync(path)) {
    const j = JSON.parse(readFileSync(path, "utf8"));   // a broken file must stop payouts, not reset them
    if (!j || typeof j.rows !== "object") throw new Error("combo: combo.json is not a combo book");
    data = { since: j.since ?? null, rows: j.rows };
  }
  // fsync the file and then its folder, so a power cut never brings back an older book
  const save = () => {
    const tmp = `${path}.tmp`, fd = openSync(tmp, "w");
    try { writeSync(fd, JSON.stringify(data)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, path);
    try { const d = openSync(dirname(path), "r"); try { fsyncSync(d); } finally { closeSync(d); } } catch { /* some systems cannot fsync a folder */ }
  };
  return {
    path,
    get since() { return data.since; },
    setSince(t) { data.since = t; save(); },
    get: (id) => data.rows[id] ?? null,
    /** Set a row and write the file before returning. */
    put(row) { data.rows[row.lineId] = { ...row, updatedAt: Math.floor(Date.now() / 1000) }; save(); return data.rows[row.lineId]; },
    rows: () => Object.values(data.rows),
    forWallet: (w) => Object.values(data.rows).filter((r) => r.owner === w).sort((a, b) => (b.settledAt ?? 0) - (a.settledAt ?? 0)),
  };
}

// ── lines ────────────────────────────────────────────────────────────────────
/**
 * Every line placed at or after `since`: the buys that share a sig, by its
 * signer. `rounds` is [ladder, facts] pairs; `rowsOf(ladder)` gives a round's
 * rows. Lines of any size come back; `evaluate` keeps only 4-leg ones.
 */
export function findLines({ rounds, rowsOf, since }) {
  const facts = new Map(rounds), bySig = new Map(), sells = new Map();
  for (const [ladder, r] of rounds) {
    if ((r?.settlesAt ?? 0) < since) continue;
    for (const x of rowsOf(ladder)) {
      if (x.kind === "sell") { const k = `${x.wallet}|${ladder}`; sells.set(k, [...(sells.get(k) ?? []), x]); continue; }
      if (x.kind !== "buy" || !x.h || (x.time ?? 0) < since) continue;
      const g = bySig.get(x.sig) ?? { sig: x.sig, owner: x.wallet, time: x.time ?? 0, rows: [] };
      if (x.wallet !== g.owner) continue;   // one sig, one signer
      g.rows.push(x); bySig.set(x.sig, g);
    }
  }
  const out = [];
  for (const g of bySig.values()) {
    const byLadder = new Map();
    for (const x of g.rows) byLadder.set(x.ladder, [...(byLadder.get(x.ladder) ?? []), x]);
    if (byLadder.size < 2) continue;
    const legs = [...byLadder].map(([ladder, rows]) => ({ ladder, round: facts.get(ladder) ?? null, rows, sells: sells.get(`${g.owner}|${ladder}`) ?? [] }))
      .sort((a, b) => (a.round?.index ?? 0) - (b.round?.index ?? 0));
    out.push({ lineId: idOf(g.sig), owner: g.owner, time: g.time, legs });
  }
  return out;
}

const big = (v) => BigInt(v ?? 0);

/**
 * One line against the rules. Returns null while a leg is still running (or
 * the coin's size, its transfer fee or the dollar price is not known), else
 * the row's facts and status.
 *   excluded(wallet)  true for our own wallets that are not on the allow list
 *   usdOf(series)     dollars per whole coin, or null
 *   feeOf(mint)       the mint's transfer fee, null for none, undefined when not known
 */
export function evaluate(line, { cfg, excluded, usdOf, feeOf = () => null }) {
  if (line.legs.length !== LEGS) return { skip: true };   // not a 4-leg line: no combo, nothing to record
  const legs = line.legs, r0 = legs[0].round ?? {};
  if (legs.some((l) => !l.round || !(l.round.settled || l.round.voided))) return null;
  const series = r0.series ?? null, decimals = r0.decimals ?? null, mint = r0.quoteMint ?? null;
  if (decimals == null || !mint) return null;   // ask again once the coin is known
  const tf = feeOf(mint);
  if (tf === undefined) return null;            // ask again once the fee is known
  const fee = tf ?? undefined;
  const settledAt = Math.max(...legs.map((l) => l.round.settled?.time ?? l.round.voided?.time ?? l.round.settlesAt ?? 0));
  const base = { lineId: line.lineId, owner: line.owner, series, mint, decimals, placedAt: line.time, settledAt, day: dayOf(settledAt), legs: LEGS };
  const no = (reason, extra = {}) => ({ ...base, ...extra, status: "not eligible", reason, bonus: "0" });

  // What left the wallet (amountIn, already gross of the transfer fee) and what reaches it (net of it), per leg.
  const cost = legs.reduce((a, l) => a + l.rows.reduce((b, x) => b + big(x.amountIn), 0n), 0n);
  const payout = legs.reduce((a, l) => a + (l.round.settled ? stook.netOf(l.rows.reduce((b, x) => b + big(x.shares) * BigInt(level(x, l.round.settled.bin)), 0n), fee) : 0n), 0n);
  const hits = legs.filter((l) => l.round.settled && l.rows.some((x) => level(x, l.round.settled.bin) > 0)).length;
  const facts = { hits, cost: String(cost), payout: String(payout), profit: String(payout - cost) };

  if (excluded(line.owner)) return no("team wallet", facts);
  if (!inCombo(cfg, series)) return no("series not in the combo", facts);
  if (legs.some((l) => l.round.voided)) return no("a leg was void", facts);
  if (legs.some((l) => l.round.series !== series)) return no("legs in more than one series", facts);
  if (legs.some((l, i) => l.round.index == null || l.round.index !== r0.index + i)) return no("rounds not in a row", facts);
  if (legs.some((l) => l.sells.some((x) => (x.time ?? 0) >= line.time))) return no("a leg was sold before the close", facts);
  // One plain band per leg, as the Cone places it: two boxes or a tent on one leg can cover every bin.
  if (legs.some((l) => l.rows.length !== 1 || Number(l.rows[0].h) !== 1)) return no("a leg was not one band", facts);
  for (const l of legs) {
    const x = l.rows[0], shares = big(x.shares);
    // The price per share the program charged: what reached it, less its fee.
    const chance = shares > 0n ? Number(stook.netOf(big(x.amountIn), fee) - big(x.fee)) / Number(shares) : 1;
    if (chance > cfg.maxChance) return no(`a leg's chance was over ${Math.round(cfg.maxChance * 100)}%`, facts);
  }
  const usd = usdOf(series);
  if (cfg.minLegUsd > 0) {
    if (!(usd > 0)) return null;   // ask again once the price is known
    for (const l of legs) {
      const spent = l.rows.reduce((b, x) => b + big(x.amountIn), 0n);
      if ((Number(spent) / 10 ** decimals) * usd < cfg.minLegUsd - 1e-9) return no(`a leg was under $${cfg.minLegUsd}`, facts);
    }
  }
  const profit = payout - cost;
  const pct = hits === LEGS ? cfg.pct4 : hits === LEGS - 1 ? cfg.pct3 : 0;
  const bonus = profit > 0n && pct > 0 ? (profit * BigInt(Math.round(pct * 100))) / 10_000n : 0n;
  return { ...base, ...facts, pct, bonus: String(bonus), ...(bonus > 0n ? { gross: String(grossUp(bonus, tf).gross) } : {}), status: bonus > 0n ? "due" : "no bonus", reason: null };
}

/** What a row takes from a cap: what the bonus wallet sends, gross of the fee, when known. */
const sendOf = (r) => big(r.gross ?? r.bonus);

/** What is used of a series' day cap and a wallet's, in base units. */
export function used(rows, { series, day, owner = null }) {
  let all = 0n, mine = 0n;
  for (const r of rows) {
    if (r.series !== series || r.day !== day || !HELD.has(r.status)) continue;
    all += sendOf(r);
    if (owner && r.owner === owner) mine += sendOf(r);
  }
  return { all, mine };
}

/**
 * Put new lines in the book, oldest settle first, against the caps. A row
 * already in the book is never changed here. Returns how many were added.
 */
export function decide({ book, lines, cfg, excluded, usdOf, feeOf }) {
  const fresh = [];
  for (const line of lines) {
    if (book.get(line.lineId)) continue;
    const row = evaluate(line, { cfg, excluded, usdOf, feeOf });
    if (row && !row.skip) fresh.push(row);
  }
  fresh.sort((a, b) => a.settledAt - b.settledAt || (a.lineId < b.lineId ? -1 : 1));
  for (const row of fresh) {
    if (row.status === "due") {
      const u = used(book.rows(), { series: row.series, day: row.day, owner: row.owner });
      const b = sendOf(row), cap = toBase(capOf(cfg, row.series), row.decimals), wcap = toBase(cfg.walletDayCap, row.decimals);
      if (u.all + b > cap) { row.status = "cap reached"; row.reason = "the coin's daily combo cap is used up"; }
      else if (u.mine + b > wcap) { row.status = "cap reached"; row.reason = "this wallet's daily combo cap is used up"; }
    }
    book.put(row);
  }
  return fresh.length;
}

// ── paying ───────────────────────────────────────────────────────────────────
export function loadKeypair(path) {
  const k = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(k) || k.length !== 64) throw new Error("combo: COMBO_KEYPAIR is not a keypair file");
  return Keypair.fromSecretKey(Uint8Array.from(k));
}

/** A mint's token program, decimals and the transfer fee in force now. */
export async function mintInfo(rpc, mint) {
  const [acc, ep] = await Promise.all([
    rpc.call("getAccountInfo", [mint, { encoding: "base64", commitment: "confirmed" }]),
    rpc.call("getEpochInfo", [{ commitment: "confirmed" }]),
  ]);
  const a = acc?.value;
  if (!a) throw new Error(`combo: mint ${mint} not found`);
  const program = a.owner === TOKEN_2022_PROGRAM_ID.toBase58() ? TOKEN_2022_PROGRAM_ID : a.owner === TOKEN_PROGRAM_ID.toBase58() ? TOKEN_PROGRAM_ID : null;
  if (!program) throw new Error("combo: the mint is not a token mint");
  const rep = stook.classifyMint(Buffer.from(a.data[0], "base64"), BigInt(ep.epoch));
  if (rep.verdict === "refused") throw new Error(`combo: mint refused: ${rep.reasons[0]}`);
  return { program, decimals: rep.decimals, transferFee: rep.transferFee ?? null };
}

/** What to send so `net` arrives, and the fee the mint takes on it. */
export function grossUp(net, transferFee) {
  const gross = stook.grossFor(net, transferFee ?? undefined);
  return { gross, fee: gross - stook.netOf(gross, transferFee ?? undefined) };
}

/** The payout transaction for one row, signed. */
export function buildPayout({ row, payer, info, blockhash }) {
  const mint = new PublicKey(row.mint), owner = new PublicKey(row.owner);
  const from = getAssociatedTokenAddressSync(mint, payer.publicKey, false, info.program);
  const to = getAssociatedTokenAddressSync(mint, owner, true, info.program);   // an owner off the curve (a Squads vault) can still hold coins
  const { gross, fee } = grossUp(big(row.bonus), info.transferFee);
  const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash });
  tx.add(createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, to, owner, mint, info.program));
  tx.add(info.transferFee && info.program.equals(TOKEN_2022_PROGRAM_ID)
    ? createTransferCheckedWithFeeInstruction(from, mint, to, payer.publicKey, gross, info.decimals, fee, [], info.program)
    : createTransferCheckedInstruction(from, mint, to, payer.publicKey, gross, info.decimals, [], info.program));
  tx.add(new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(memoOf(row.lineId), "utf8") }));
  tx.sign(payer);
  return { tx, sig: b58encode(tx.signature), gross };
}

const landed = (st) => st && !st.err && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized");
const PAGE = 1000;

/**
 * Every line id the bonus wallet has paid, read from its memos: lineId -> sig.
 * Pages back until a page is short or older than a day before `since`. Throws
 * when it runs out of pages first, so no row is ever paid on a partial read.
 */
export async function paidMemos(rpc, payer, { since = 0, commitment = "confirmed", pages = 50 } = {}) {
  const out = new Map(), addr = payer.publicKey.toBase58();
  let before = null;
  for (let p = 0; p < pages; p++) {
    const list = (await rpc.call("getSignaturesForAddress", [addr, { limit: PAGE, commitment, ...(before ? { before } : {}) }])) ?? [];
    for (const s of list) {
      if (s.err || typeof s.memo !== "string") continue;
      for (const m of s.memo.matchAll(/stook combo ([0-9A-Za-z]+)/g)) if (!out.has(m[1])) out.set(m[1], s.signature);
    }
    const last = list[list.length - 1];
    if (list.length < PAGE || (last?.blockTime != null && last.blockTime < since - DAY)) return out;
    before = last.signature;
  }
  throw new Error("combo: too many payouts to read back; nothing is paid until this is fixed");
}

/**
 * Where a "sending" row stands on chain: "paid" (with the sig that paid),
 * "unsent" (it never landed and never can: safe to send again) or "wait".
 * `memos` is this run's paidMemos (lineId -> sig), read at confirmed.
 */
export async function checkSending({ rpc, row, payer, memos }) {
  const statusOf = async () => (row.sig ? (await rpc.call("getSignatureStatuses", [[row.sig], { searchTransactionHistory: true }]))?.value?.[0] ?? null : null);
  const st = await statusOf();
  if (landed(st)) return { state: "paid", sig: row.sig };
  if (st?.err) return { state: "unsent", why: "the payout failed on chain" };
  // A payout under some other sig, from a run that crashed before it saved?
  memos ??= await paidMemos(rpc, payer, { since: row.settledAt ?? 0 });
  if (memos.has(row.lineId)) return { state: "paid", sig: memos.get(row.lineId) };
  if (row.lastValid != null) {
    // Expired only when a finalized block is well past the blockhash's last valid height.
    const height = await rpc.call("getBlockHeight", [{ commitment: "finalized" }]);
    if (!(height > row.lastValid + EXPIRY_MARGIN)) return { state: "wait" };
  }
  // Look once more, at finalized, by sig and by memo, before it may be sent again.
  const again = await statusOf();
  if (landed(again)) return { state: "paid", sig: row.sig };
  if (again?.err) return { state: "unsent", why: "the payout failed on chain" };
  const fin = await paidMemos(rpc, payer, { since: row.settledAt ?? 0, commitment: "finalized" });
  if (fin.has(row.lineId)) return { state: "paid", sig: fin.get(row.lineId) };
  return { state: "unsent", why: row.lastValid == null ? "no transaction was signed" : "the payout expired" };
}

/** A row that did not pay: "due" again, or "error" once it has failed `maxTries` times. Never call it on a row that may still land. */
export function retryOrStop(row, why, maxTries = 5) {
  const tries = row.tries ?? 0, stop = tries >= maxTries;
  return { ...row, status: stop ? "error" : "due", sig: null, lastValid: null, error: String(why).slice(0, 200), ...(stop ? { reason: "the payout failed, the team will check it" } : {}) };
}

/** Pay one "due" row: saved as "sending" first, then sent, then "paid" once it lands. */
export async function payRow({ rpc, book, row, payer, info, maxTries = 5, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 15 }) {
  const { blockhash, lastValidBlockHeight } = (await rpc.call("getLatestBlockhash", [{ commitment: "confirmed" }])).value;
  const { tx, sig, gross } = buildPayout({ row, payer, info, blockhash });
  row = book.put({ ...row, status: "sending", sig, gross: String(gross), lastValid: lastValidBlockHeight, error: null, tries: (row.tries ?? 0) + 1, sigs: [...(row.sigs ?? []), sig] });
  try {
    await rpc.call("sendTransaction", [tx.serialize().toString("base64"), { encoding: "base64", preflightCommitment: "confirmed" }]);
  } catch (e) {
    // Never back to "due" from a send error. The RPC retries sends, so an
    // error ("already processed", "blockhash not found", a timeout) may follow
    // a try that landed. The row stays "sending" and checkSending decides.
    return book.put({ ...row, error: String(e?.message ?? e).slice(0, 200) });
  }
  try {
    for (let i = 0; i < tries; i++) {
      const st = (await rpc.call("getSignatureStatuses", [[sig]]))?.value?.[0];
      if (landed(st)) return book.put({ ...row, status: "paid", paidAt: Math.floor(Date.now() / 1000) });
      if (st?.err) return book.put(retryOrStop(row, "the payout failed on chain", maxTries));   // failed on chain: it can never land
      await sleep(2000);
    }
  } catch (e) { return book.put({ ...row, error: String(e?.message ?? e).slice(0, 200) }); }
  return row;   // still "sending": the next run looks it up
}

// ── the runner ───────────────────────────────────────────────────────────────
/**
 * The combo as the ledger runs it. `run()` once a minute; it never throws.
 *   store    the ledger's store (rounds, rowsForLadder)
 *   usdOf    series -> dollars per whole coin, or null
 *   excluded wallet -> true for our own wallets (the allow list is applied here)
 */
export function makeCombo({ env = process.env, dir, rpc, store, usdOf, operators = () => new Map(), bots = () => new Map(), log = () => {}, now = () => Math.floor(Date.now() / 1000), sleep, keypair = null }) {
  const st = { enabled: false, error: null, refused: null, lastRunAt: null, lastPaid: 0, wallet: null, sol: null, coins: {}, low: false };
  let cfg = null, book = null, payer = keypair, devnet = false;
  try {
    cfg = comboConfig(env);
    st.enabled = cfg.enabled;
    if (cfg.enabled) {
      book = openBook(dir);
      payer ??= cfg.keypair ? loadKeypair(cfg.keypair) : null;
      if (!payer) throw new Error("combo: COMBO_KEYPAIR is not set");
      st.wallet = payer.publicKey.toBase58();
    }
  } catch (e) { st.error = String(e.message).slice(0, 200); st.enabled = false; }

  /** Our own wallets, read once per run; the allow list lets the owner test with one. */
  const excludedNow = () => { const ops = operators(), bt = bots(); return (w) => !cfg.allow.has(w) && (ops.has(w) || bt.has(w)); };
  const infos = new Map();
  const infoOf = async (mint) => { if (!infos.has(mint)) infos.set(mint, await mintInfo(rpc, mint)); return infos.get(mint); };

  async function balances() {
    st.sol = Number(((await rpc.call("getBalance", [st.wallet, { commitment: "confirmed" }]))?.value ?? 0)) / 1e9;
    const mints = [...new Set(book.rows().map((r) => r.mint).filter(Boolean))];
    let low = st.sol < cfg.lowSol;
    for (const m of mints) {
      let info;
      try { info = await infoOf(m); } catch { continue; }   // a refused mint: its rows end as "error"
      const ata = getAssociatedTokenAddressSync(new PublicKey(m), payer.publicKey, false, info.program).toBase58();
      let have = 0n;
      try { have = big((await rpc.call("getTokenAccountBalance", [ata, { commitment: "confirmed" }]))?.value?.amount); } catch { have = 0n; }
      st.coins[m] = String(have);
      if (have < toBase(cfg.lowCoins, info.decimals)) low = true;
    }
    st.low = low;
  }

  async function run() {
    if (!st.enabled || !book) return 0;
    try {
      if (!devnet) {
        const g = await rpc.call("getGenesisHash", []);
        if (g !== DEVNET_GENESIS) { st.refused = "not devnet: the combo never runs here"; return 0; }
        devnet = true; st.refused = null;
      }
      if (book.since === null) book.setSince(cfg.since ?? now());   // lines from before the combo began are never paid
      const since = cfg.since ?? book.since;
      infos.clear();   // a mint's fee can change by epoch: read it fresh each run
      const rounds = store.rounds().filter(([, r]) => (r?.settlesAt ?? 0) >= since);
      // Each coin's transfer fee, for the profit. A mint that cannot be read stays unknown: its lines wait.
      const fees = new Map();
      for (const m of new Set(rounds.map(([, r]) => r?.quoteMint).filter(Boolean))) {
        try { fees.set(m, (await infoOf(m)).transferFee ?? null); } catch { /* unknown */ }
      }
      decide({ book, lines: findLines({ rounds, rowsOf: (l) => store.rowsForLadder(l), since }), cfg, excluded: excludedNow(), usdOf, feeOf: (m) => fees.get(m) });

      // Every line the bonus wallet has already paid, by its memo. A failed read stops the run before any send.
      const memos = await paidMemos(rpc, payer, { since });
      const paidBy = (row, sig) => book.put({ ...row, status: "paid", sig, paidAt: row.paidAt ?? now() });
      let n = 0;
      // first, rows a crash or a slow node left as "sending"
      for (const row of book.rows().filter((r) => r.status === "sending")) {
        try {
          const c = await checkSending({ rpc, row, payer, memos });
          if (c.state === "paid") paidBy(row, c.sig);
          else if (c.state === "unsent") book.put(retryOrStop(row, c.why, cfg.maxTries));
        } catch (e) { book.put({ ...row, error: String(e?.message ?? e).slice(0, 200) }); }   // stays "sending": looked up again next run
      }
      // a "due" row whose memo is on chain was paid already (an old book, or any other way back to "due")
      for (const row of book.rows().filter((r) => r.status === "due" && memos.has(r.lineId))) paidBy(row, memos.get(row.lineId));
      const due = book.rows().filter((r) => r.status === "due").sort((a, b) => a.settledAt - b.settledAt);
      for (const row of due.slice(0, cfg.maxPerRun)) {
        try {
          const info = await infoOf(row.mint);
          const done = await payRow({ rpc, book, row, payer, info, maxTries: cfg.maxTries, ...(sleep ? { sleep } : {}) });
          if (done.status === "paid") { n++; log(`combo: paid line ${row.lineId}`); }
        } catch (e) {
          // One bad row never stops the others. A row already saved as "sending" stays so; else it counts a try.
          const cur = book.get(row.lineId) ?? row, why = String(e?.message ?? e).slice(0, 200);
          if (cur.status === "sending") book.put({ ...cur, error: why });
          else book.put(retryOrStop({ ...cur, tries: (cur.tries ?? 0) + 1 }, why, cfg.maxTries));
          log(`combo: line ${row.lineId}: ${why}`);
        }
      }
      st.lastPaid = n;
      await balances();
      st.error = null;
      st.lastRunAt = now();
      return n;
    } catch (e) {
      st.error = String(e?.message ?? e).slice(0, 200);
      log(`combo: ${st.error}`);
      return 0;
    }
  }

  // Enabled to the outside only once a run has seen the devnet genesis.
  const on = () => st.enabled && devnet && !st.refused;
  const view = ({ lineId, series, hits, legs, bonus, gross, status, reason, sig, settledAt, profit }) => ({ lineId, series, hits, of: legs, profit: profit ?? null, bonus, gross: gross ?? null, status, reason: reason ?? null, sig: status === "paid" || status === "sending" ? sig : null, settledAt });
  return {
    run,
    /** A wallet's combo rows, newest first. */
    forWallet: (w) => ({ enabled: on(), wallet: w, rows: book ? book.forWallet(w).slice(0, 100).map(view) : [] }),
    /** Today's cap, used and left for a series (and for `wallet`, when given), and the rules. Amounts in base units. */
    status(series, wallet = null) {
      const rules = cfg ? { pct4: cfg.pct4, pct3: cfg.pct3, minLegUsd: cfg.minLegUsd, maxChance: cfg.maxChance, legs: LEGS } : null;
      const out = { enabled: on() && !!cfg && inCombo(cfg, series), series, day: dayOf(now()), rules };
      if (!book || !cfg) return out;
      const rows = book.rows(), anyRow = rows.find((r) => r.series === series && r.decimals != null);
      const decimals = anyRow?.decimals ?? store.rounds().find(([, r]) => r?.series === series && r.decimals != null)?.[1].decimals ?? null;
      const u = used(rows, { series, day: out.day, owner: wallet });
      out.capCoins = capOf(cfg, series); out.walletCapCoins = cfg.walletDayCap;
      if (decimals != null) {
        const cap = toBase(out.capCoins, decimals);
        const wcap = toBase(cfg.walletDayCap, decimals);
        Object.assign(out, { decimals, cap: String(cap), used: String(u.all), left: String(cap > u.all ? cap - u.all : 0n), walletCap: String(wcap) });
        if (wallet) Object.assign(out, { wallet, walletUsed: String(u.mine), walletLeft: String(wcap > u.mine ? wcap - u.mine : 0n) });
      } else Object.assign(out, { decimals: null, used: String(u.all) });
      return out;
    },
    health: () => ({
      enabled: st.enabled, refused: st.refused, error: st.error, wallet: st.wallet, sol: st.sol, coins: st.coins, low: st.low,
      lastRunAt: st.lastRunAt, lastPaid: st.lastPaid,
      rows: book ? Object.fromEntries(STATUSES.map((s) => [s, book.rows().filter((r) => r.status === s).length])) : null,
    }),
  };
}
