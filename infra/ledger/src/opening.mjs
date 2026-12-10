// The odds a round opened with, exactly as the program set them.
//
// `ladder_open` sets the odds to `prior(var_bands_e9 · 1e9)` (the bell of the
// series' volatility) and the depth to `b = liquidity_for_deposit(bell,
// deposits)`. The LadderOpened event carries `b` but not the bell's width, and
// most rounds are closed (their account gone) long before anyone asks. So the
// width is found from `b`: every deposit made before the open is in the
// round's own transactions (LadderCreated's seed, a house's HouseStarted, and
// each LadderLpJoined made while seeding), and the one width whose bell gives
// back exactly that `b`, to the last unit, is the width the program used. A
// round where no width gives back `b` exactly (one funded under an earlier
// rule, or a transaction the decoder cannot read) is left out, with the
// reason; nothing is guessed.

import { stook } from "@sooth/sdk-solana";
import { eventsByInstruction, PROGRAM_ID } from "./decode.mjs";

const E9 = 1_000_000_000n;
/** The widest bell searched, in 1e-9 bands² (1e5 bands²: far past any round). */
const HI = 100_000n * E9;
/** At most this many deposits before an open; more means something else is going on. */
const MAX_PRE_OPEN = 60;

const bells = new Map();
/** The opening bell of width `e9` (1e-9 bands²), as `prior`; kept, since rounds share widths. */
export function bell(e9) {
  const k = String(e9);
  let c = bells.get(k);
  if (!c) {
    c = stook.prior(BigInt(e9) * E9);
    if (bells.size > 5000) bells.clear();
    bells.set(k, c);
  }
  return c;
}

/** The depth a round opened with on a bell of width `e9`, as `ladder_open`; null where the program would refuse. */
function depthAt(e9, deposit, decimals) {
  try { return stook.liquidityForDeposit(bell(e9), deposit, decimals); } catch { return null; }
}

/** Where the bell's tails stop being clamped to the floor weight: below it a
 *  wider bell has a dearer long shot, above it a cheaper one. */
function turn() {
  const WAD = 10n ** 18n, clamped = (e9) => 3969n * ((WAD * WAD) / (8n * e9 * E9)) >= 7n * WAD;
  let lo = 1n, hi = HI;
  while (lo < hi) { const m = (lo + hi + 1n) / 2n; if (clamped(m)) lo = m; else hi = m - 1n; }
  return lo;
}
const TURN = turn();

/**
 * The bell widths (1e-9 bands²) whose depth for `deposit` is exactly `b`.
 * The depth falls as the width grows up to TURN and rises after it, so each
 * side is searched by halving, then walked while the depth still matches.
 * Returns { varBandsE9, matches } (the middle of the matching run, and how
 * many widths matched), or null.
 */
export function solveWidth({ b, deposit, decimals }) {
  b = BigInt(b); deposit = BigInt(deposit);
  if (b <= 0n || deposit <= 0n) return null;
  const found = [];
  for (const [lo0, hi0, falling] of [[1n, TURN, true], [TURN + 1n, HI, false]]) {
    // the first width whose depth is at or past b, in the side's direction
    const past = (e9) => { const d = depthAt(e9, deposit, decimals); return d !== null && (falling ? d <= b : d >= b); };
    let lo = lo0, hi = hi0;
    if (!past(hi)) continue;
    while (lo < hi) { const m = (lo + hi) / 2n; if (past(m)) hi = m; else lo = m + 1n; }
    let n = 0n;
    while (lo + n <= hi0 && n < 100_000n && depthAt(lo + n, deposit, decimals) === b) n++;
    if (n > 0n) found.push({ from: lo, n });
  }
  if (found.length !== 1) return null;   // none, or two far-apart bells: not pinned
  const { from, n } = found[0];
  return { varBandsE9: String(from + (n - 1n) / 2n), matches: Number(n) };
}

/**
 * What a round's own transactions say about its open: the deposits made
 * before it, and the depth it opened with. `txs` are jsonParsed
 * transactions, oldest first. Returns { deposit, b, stepBps, legacy } or
 * { fail } when they do not say.
 */
export function openingFacts(ladder, txs, programId = PROGRAM_ID) {
  let deposit = 0n, started = false, legacy = false, opened = null;
  for (const tx of txs) {
    if (!tx?.meta || tx.meta.err) continue;
    for (const { event: e } of eventsByInstruction(tx.meta.logMessages, programId)) {
      if (e.ladder !== ladder) continue;
      if (e.name === "LadderCreated") { deposit += e.seed; started = true; }
      else if (e.name === "HouseStarted") { deposit += e.amount; started = true; }
      else if (e.name === "LadderLpJoined" && !opened) { if (e.b === 0n) deposit += e.deposit; else legacy = true; }
      else if (e.name === "LadderOpened" && !opened) opened = { b: e.b, stepBps: e.step_bps };
    }
    if (opened) break;
  }
  if (!opened) return { fail: "open unreadable" };
  if (!started) return { fail: "start unreadable" };
  if (legacy) return { fail: "funded under the earlier rule" };
  return { deposit, b: opened.b, stepBps: opened.stepBps };
}

/** The decimals to try for a round: its own when known, else the usual ones. */
const decimalsFor = (d) => (Number.isInteger(d) ? [d] : [6, 9, 0, 2, 4, 5, 8, 18]);

/**
 * The opening record for a round from its facts: { varBandsE9, matches,
 * deposit, b } or { fail }.
 */
export function openingOf(facts, decimals) {
  if (facts.fail) return { fail: facts.fail };
  for (const d of decimalsFor(decimals)) {
    const w = solveWidth({ b: facts.b, deposit: facts.deposit, decimals: d });
    if (w) return { ...w, deposit: String(facts.deposit), b: String(facts.b), decimals: d };
  }
  return { fail: "no width gives the opening depth" };
}

const TX = { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "finalized" };

/** Signatures for `address` before `before` (all of them without it), newest first, failed ones left out. */
async function signatures(rpc, address, before) {
  const out = [];
  let cursor = before;
  for (let n = 0; n < 20; n++) {
    const page = await rpc.call("getSignaturesForAddress", [address, { limit: 1000, commitment: "finalized", ...(cursor ? { before: cursor } : {}) }]);
    out.push(...page.filter((s) => !s.err));
    if (page.length < 1000) return out;
    cursor = page[page.length - 1].signature;
  }
  return out;
}

/**
 * Read one round's opening from the chain: its transactions up to the open.
 * Throws on an RPC failure (try again later); returns { fail } when the
 * chain's answer does not give the opening.
 */
export async function readOpening({ rpc, ladder, openedSig, decimals, programId = PROGRAM_ID }) {
  let sigs;
  if (openedSig) sigs = [...(await signatures(rpc, ladder, openedSig)).map((s) => s.signature).reverse(), openedSig];
  else sigs = (await signatures(rpc, ladder)).map((s) => s.signature).reverse();
  if (sigs.length > MAX_PRE_OPEN + 1 && openedSig) return { fail: "too many deposits before the open" };
  const txs = [];
  for (const sig of sigs) {
    const tx = await rpc.call("getTransaction", [sig, TX]);
    if (!tx) throw new Error(`transaction ${sig.slice(0, 8)} not served yet`);
    txs.push(tx);
    if (eventsByInstruction(tx.meta?.logMessages, programId).some(({ event: e }) => e.name === "LadderOpened" && e.ladder === ladder)) break;
    if (txs.length > MAX_PRE_OPEN + 1) return { fail: "too many deposits before the open" };
  }
  return openingOf(openingFacts(ladder, txs, programId), decimals);
}

/** A settled round whose opening is still to read. */
// A failed read is tried again a day later, up to 3 times in all, except
// a round funded under the earlier rule: that answer cannot change.
const RETRY_MS = 86_400_000, MAX_TRIES = 3;
const retryable = (o, now) => !!o?.fail && o.fail !== "funded under the earlier rule" && (o.tries ?? 1) < MAX_TRIES && now - (o.failedAt ?? 0) >= RETRY_MS;
export const wantsOpening = (r, now = Date.now()) => !!(r && r.settled && r.settled.bin != null && !r.voided && r.p0 && (!r.opening || retryable(r.opening, now)));

/**
 * Read the openings of up to `max` settled rounds that lack one, newest
 * first, into the store. An RPC failure ends the pass; the round is tried
 * again next time. Returns how many were written.
 */
export async function fillOpenings({ store, rpc, programId = PROGRAM_ID, max = 25, log = () => {} }) {
  const want = store.rounds().filter(([, r]) => wantsOpening(r)).sort((a, b) => (b[1].settlesAt ?? 0) - (a[1].settlesAt ?? 0)).slice(0, max);
  let n = 0;
  for (const [ladder, r] of want) {
    let opening;
    try { opening = await readOpening({ rpc, ladder, openedSig: r.openedSig, decimals: r.decimals, programId }); }
    catch (e) { log(`ledger: opening ${ladder.slice(0, 8)}: ${String(e.message ?? e).slice(0, 120)}`); break; }
    if (opening?.fail) opening = { ...opening, failedAt: Date.now(), tries: (r.opening?.tries ?? 0) + 1 };
    store.apply({ rounds: { [ladder]: { opening } } });
    n++;
  }
  return n;
}
