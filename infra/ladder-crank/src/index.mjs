#!/usr/bin/env node
// Keeper for Stook ladders.
//
//   node src/index.mjs --plan     list what each market is waiting for; send nothing
//   node src/index.mjs            do one pass
//   node src/index.mjs --watch    pass every CRANK_INTERVAL_SECS (default 5)
//
// `--plan` goes alone: with --learn, --clear-up or --watch it is refused,
// since those would send. Every send also goes through one guard that
// refuses in plan mode, so no path can slip past it.
//
// Every decision is made by `@sooth/sdk-solana`'s `stook.nextStep`,
// `stook.openProblem` and `stook.settlementProblem`, which are unit-tested.
// This file is the I/O around them: read ladders, ask for the price (CoinGecko,
// a pool or Pyth), post it, and consume it in a transaction of our own.
//
// A CoinGecko price may be posted only by the POSTER wallet (gecko.mjs). Every
// other step may be sent by anyone.
//
// ENV
//   RPC_URL              Solana RPC (default: the devnet proxy, infra/rpc-proxy)
//   KEYPAIR              fee payer, path to a JSON keypair (default ~/.config/solana/id.json)
//   COINGECKO_API_KEY    the paid CoinGecko API; without it the public one
//   GATES_FILE           where the latest CoinGecko refusals per series go, by gate
//                        (gecko.mjs GATES), for the ledger's /gates (default
//                        ~/ladder-crank.gates.json)
//   ORACLE_SOURCE        Pyth feeds only. "push" (default): read Pyth's push-feed account on chain,
//                        free and keyless; the program takes the first push price
//                        at or after an instant (devnet build only). "hermes":
//                        fetch THE update from Hermes and post it (needs a paid key).
//   PYTH_API_KEY         for ORACLE_SOURCE=hermes; Hermes serves only paid keys
//   HERMES_URL           default https://hermes.pyth.network
//   FULL_VERIFICATION=1  post fully verified updates. Required on mainnet, where
//                        the program accepts nothing less; devnet accepts partial.
//   LEARN_SOURCE         where past closes come from: "history" (default with
//                        ORACLE_SOURCE=push) rebuilds the push feed's first update
//                        after each close from chain history (src/history.mjs), so
//                        a new series learns its last 45 days at once, free;
//                        otherwise the oracle source.
//   HISTORY_RPC_URL      RPC for that history (getSignaturesForAddress,
//                        getTransaction); default LEDGER_RPC_URL, then RPC_URL
//   SCAN_RPC_URL, WS_URL default to devnet's public endpoints: set both on mainnet
//   RUSH_SERIES          15-minute rounds: series keys (comma separated, any number of coins)
//                        whose rounds the keeper makes and funds itself (src/rush.mjs).
//                        Others keep their house flow.
//   RUSH_DEPOSIT         the keeper's deposit per 15-minute round, in whole tokens (default 1000)
//   RUSH_HOUSE=1         fund each 15-minute round from its series' shared pot (its house,
//                        `house_start`: 1% of the pot a round, no transfer) instead of a
//                        deposit of our own. Each series apart: one with no pot yet keeps
//                        the deposit.
//   RUSH_HOURS_<COIN>    e.g. RUSH_HOURS_SI=09:30-16:00: make that coin's 15-minute rounds
//                        only inside these New York hours, on NYSE trading days (each
//                        round's whole hour inside them). Unset: all day, every day. A
//                        series key in place of the coin works too.
//   COMBO_CRANK          on-chain combos (src/combo.mjs): settle each open combo once
//                        its legs decide it. On by default, but only when the RPC's
//                        genesis is devnet (pots are devnet only). "0" turns it off.
//                        Every house_collect_round carries the pot's ComboBook either way.

import { appendFileSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Wallet, utils as anchorUtils } from "@coral-xyz/anchor";
const bs58 = (b) => anchorUtils.bytes.bs58.encode(Buffer.from(b));
import { stook, SOOTH_CORE_PROGRAM_ID } from "@sooth/sdk-solana";

// The receiver's ESM build imports `jito-ts/dist/sdk/block-engine/types`
// without an extension, which Node's ESM loader refuses. Its CJS build is fine.
import pyth from "./pyth.cjs";
import { historyConnection, historyPrices } from "./history.mjs";
import { poolPrices, routed } from "./pools.mjs";
import { gateBook, gateOf, geckoPrices, geckoRouted, WIDE_GAP_SECS } from "./gecko.mjs";
import { startOdds } from "./odds.mjs";
import { rateGate } from "./rpcgate.mjs";
import {
  comboFilters, comboOutcome, comboSettleIx, decodeCombo, decodeComboBook, deriveComboBook, freshTokenAccount, isComboOpen, isDevnet, refusesPayment, withComboBook,
} from "./combo.mjs";
import {
  parseRushSeries, rushToCreate, RUSH_DEPOSIT_DEFAULT, POSTED_DISCRIMINATOR, POSTED_SLICE, postedMaxAge, decodePostedSlice, closePostedIx,
  LADDER_BRIEF_SLICE, decodeLadderBrief, roundRent, trancheRent, postedRent, txFee, createStats,
  parseRushHouse, potRoundRent, ladderRent, potState, potLine, potPausedNote,
  rushHoursFrom, roundInHours, nextHoursStart, newYorkLabel, seriesLine,
} from "./rush.mjs";
const { PythSolanaReceiver } = pyth;

const RPC_URL = process.env.RPC_URL ?? "https://soo-rpc.zak-a35.workers.dev";
const HERMES = (process.env.HERMES_URL ?? "https://hermes.pyth.network").replace(/\/$/, "");
const KEYPAIR = process.env.KEYPAIR ?? `${homedir()}/.config/solana/id.json`;
const INTERVAL = Number(process.env.CRANK_INTERVAL_SECS ?? 5) * 1000;
const HEARTBEAT = process.env.HEARTBEAT_FILE ?? `${homedir()}/ladder-crank.beat`;
const HEALTH = process.env.HEALTH_FILE ?? `${homedir()}/ladder-crank.health`;
// The latest CoinGecko refusals per series (gecko.mjs `gateBook`), for the
// ledger to serve to the round page.
const GATES_FILE = process.env.GATES_FILE ?? `${homedir()}/ladder-crank.gates.json`;
const FULL = process.env.FULL_VERIFICATION === "1";

const hex = (b) => Buffer.from(b).toString("hex");
// Priority fee per compute unit. Devnet is not congested; mainnet may want more.
const PRIORITY = Number(process.env.PRIORITY_MICROLAMPORTS ?? 1_000);

async function hermes(path, feedId) {
  if (!process.env.PYTH_API_KEY) throw new Error("PYTH_API_KEY is not set; Hermes answers 401 without it");
  const res = await fetch(`${HERMES}${path}?ids%5B%5D=${feedId}&encoding=base64`, {
    headers: { authorization: `Bearer ${process.env.PYTH_API_KEY}` },
  });
  if (!res.ok) throw new Error(`hermes ${path}: ${res.status}`);
  const body = await res.json();
  return { parsed: body.parsed?.[0], vaas: body.binary?.data ?? [] };
}

const ORACLE_SOURCE = process.env.ORACLE_SOURCE ?? "push";
const PYTH_PUSH_ORACLE = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
const PYTH_RECEIVER = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";

/** Pyth's push-feed account for a feed (shard 0). */
export const pushFeedAddress = (feedHex) => PublicKey.findProgramAddressSync([Buffer.from([0, 0]), Buffer.from(feedHex, "hex")], PYTH_PUSH_ORACLE)[0];

/** A `PriceUpdateV2` account's price, in Hermes' `parsed` shape (as `oracle::parse_price_update` reads it). */
export function parsePriceUpdate(data) {
  let o = 8 + 32;
  o += data[o] === 0 ? 2 : 1; // Partial { signatures } or Full
  const id = data.subarray(o, o + 32).toString("hex"); o += 32;
  const price = data.readBigInt64LE(o); o += 8;
  const conf = data.readBigUInt64LE(o); o += 8;
  const expo = data.readInt32LE(o); o += 4;
  const publish = data.readBigInt64LE(o); o += 8;
  const prev = data.readBigInt64LE(o);
  return { id, price: { price: String(price), conf: String(conf), expo, publish_time: Number(publish) }, metadata: { prev_publish_time: Number(prev) } };
}

/**
 * The push feed in Hermes' clothes: whatever the instant asked for, the price
 * Pyth's push oracle holds now, marked `push`. The SDK's checks then ask for
 * the first push price at or after the instant, and posting is no more than
 * naming the account (`vaas: { push }`).
 */
export function pushPrices(connection) {
  return async (_path, feedHex) => {
    const push = pushFeedAddress(feedHex);
    const a = await connection.getAccountInfo(push);
    if (!a || a.owner.toBase58() !== PYTH_RECEIVER) return { parsed: undefined, vaas: { push } };
    return { parsed: { ...parsePriceUpdate(a.data), push: true }, vaas: { push } };
  };
}

/** The two ways this keeper writes to the chain, both signed by `payer`. */
export function chainSenders(connection, payer) {
  return {
    sendTx: (tx) => sendAndConfirmTransaction(connection, tx, [payer]),
    /**
     * Post `vaas`, run our instruction against the posted account, close the
     * account. Three transactions on purpose. The receiver's builder batches
     * instructions by byte size, and once our instruction did not fit beside the
     * VAA post it was moved to a transaction of its own, without the heap frame
     * it needs. So the builder only posts; the consume transaction is ours.
     */
    async postAndConsume(vaas, feedHex, makeIxs, units = 200_000) {
      // A pool is on chain too: its observation account rides after it
      // (`pools.mjs`), and reading a hundred entries costs more.
      if (vaas?.pool) return sendAndConfirmTransaction(connection, new Transaction().add(...stook.withHeap(makeIxs(vaas.pool).map((ix) => stook.withObservation(ix, vaas.observation)), Math.max(units, 300_000), PRIORITY)), [payer]);
      // A CoinGecko price (`gecko.mjs`): posted and read in one transaction.
      if (vaas?.posted) {
        const { account, feedId, at, price, exists } = vaas.posted;
        const first = exists ? [] : [stook.postPriceIx({ poster: payer.publicKey, feedId, at, price })];
        return sendAndConfirmTransaction(connection, new Transaction().add(...stook.withHeap([...first, ...makeIxs(account)], units + 60_000, PRIORITY)), [payer]);
      }
      // The push feed is already on chain: nothing to post or close.
      if (vaas?.push) return sendAndConfirmTransaction(connection, new Transaction().add(...stook.withHeap(makeIxs(vaas.push), units, PRIORITY)), [payer]);
      const receiver = new PythSolanaReceiver({ connection, wallet: new Wallet(payer) });
      const builder = receiver.newTransactionBuilder({ closeUpdateAccounts: false });
      // A rebuilt past update carries the few signatures the push feed was
      // given, all of which fit a full verification.
      if (vaas?.rebuilt) await builder.addPostPriceUpdates(vaas.rebuilt);
      else if (FULL) await builder.addPostPriceUpdates(vaas);
      else await builder.addPostPartiallyVerifiedPriceUpdates(vaas);
      const priceUpdate = builder.getPriceUpdateAccount(`0x${feedHex}`);
      const posted = await builder.buildVersionedTransactions({ computeUnitPriceMicroLamports: PRIORITY });
      try {
        await receiver.provider.sendAll(posted, { skipPreflight: false });
        return await sendAndConfirmTransaction(connection, new Transaction().add(...stook.withHeap(makeIxs(priceUpdate), units, PRIORITY)), [payer]);
      } finally {
        // Rent back, whether or not the consume (or part of the post) landed:
        // the price update account and, when fully verified, the encoded VAA the
        // builder collected close instructions for. One per transaction, so a
        // close of an account that never landed fails alone.
        for (const { instruction } of builder.closeInstructions) {
          await sendAndConfirmTransaction(connection, new Transaction().add(instruction), [payer]).catch((e) => console.error("close update account:", e?.message));
        }
      }
    },
  };
}

// Hermes requests per series per learn pass, and how many round indices one
// search for the next close may look through, from the series' last close
// on (pure arithmetic; only the chosen close costs a request).
export const LEARN_FETCHES = 10;
export const LEARN_SCAN = 4096;
// Sweeps and payouts per clear-up run (see clearUp).
export const CLEAR_UP_SENDS = Number(process.env.CLEAR_UP_SENDS ?? 25);

/**
 * The closes a series may be asked to take next, oldest first:
 * `pendingObservations` from its last close, up to `LEARN_SCAN`, and for a
 * series still warming up the one close the program would let it jump to now
 * (`restartTarget`), wherever that is: after a long gap on a short period it
 * lies past any scan from the last close.
 */
export function learnCandidates(sdk, s, now, skippedTo = -1) {
  // Past the last close known unpostable: every close between it and the
  // last close learned is known unpostable too (the first close the program
  // would take is always the earliest, so none was passed over), and starting
  // there keeps a run longer than the scan from hiding what follows it.
  const from = s.lastAt > 0n && skippedTo >= 0 && sdk.closeOf(s, skippedTo) > s.lastAt ? { ...s, lastAt: sdk.closeOf(s, skippedTo) } : s;
  const head = sdk.pendingObservations(from, now, LEARN_SCAN);
  if (s.lastAt <= 0n || sdk.warmedUp(s)) return head;
  // Warming up: first the closes in order from where it stands (a series
  // anchored before the backfill head, at its restart target, walks forward
  // from there: an hourly series lands a week back), then the head, then the
  // restart target, for a series held behind closes that cannot be posted.
  const walk = sdk.pendingObservations({ ...from, observations: Math.max(1, from.observations) }, now, LEARN_SCAN);
  return [...new Set([...walk, ...head, sdk.restartTarget(s, now)])];
}

/** `--plan` alone, or any of the modes that send; never both. */
export function parseArgs(argv) {
  const args = new Set(argv);
  const mode = { plan: args.has("--plan"), watch: args.has("--watch"), learn: args.has("--learn"), clearUp: args.has("--clear-up") };
  if (mode.plan) {
    const clash = ["--watch", "--learn", "--clear-up"].filter((a) => args.has(a));
    if (clash.length) throw new Error(`--plan sends nothing, so it cannot go with ${clash.join(", ")}`);
  }
  return mode;
}

// The code for "this round still has something to pay out", the one refusal a
// clear-up expects (6035, 0x1793).
const NOT_CLOSABLE = /LadderNotClosable|custom program error: 0x1793\b/;
// The poster refuses a price for an instant out of its window (6011, 0x177b):
// older than 8 days, or ahead of the cluster's clock.
const ORACLE_STALE = /OracleStale|custom program error: 0x177b\b/i;

// A token account the coin's issuer has frozen takes no transfer in: byte 108
// of the account (classic SPL and Token-2022 alike) is its state, 2 frozen.
const frozen = (account) => account?.data?.[108] === 2;

/**
 * The keeper's passes over one chain. `connection` reads and sends, `scanner`
 * serves getProgramAccounts, `hermes(path, feedId)` answers Pyth updates, and
 * every write goes through `sendTx` or `postAndConsume`, which refuse in plan
 * mode. Each of `pass`, `learn` and `clearUp` returns how many of the things
 * it had to do are failing: a step that threw this time, or one still waiting
 * out its backoff after a failure. Waiting on the chain or on Hermes is not a
 * failure.
 */
// Which coin a feed's rounds are for: the anchors, and the test build's
// feeds (VITE_FEED_OVERRIDES), for the Telegram notes.
const FEED_COINS = {
  "2817b784": ["STOOK", "S&P 500"], "be9b59d1": ["ZCAT", "Zcash"], "f68272be": ["KNOTS", "STONK"], "e7d1138d": ["GP", "Gold"],
  "e62df6c8": ["STOOK", "BTC"], "ff61491a": ["ZCAT", "ETH"], "ef0d8b6f": ["KNOTS", "SOL"], "dcef50dd": ["GP", "DOGE"],
};
// CoinGecko feeds, by coin id.
const GECKO_COINS = { zcash: ["ZCAT", "Zcash"], "nvidia-xstock": ["SI", "Nvidia"], "stonk-3": ["KNOTS", "STONK"], dogwifcoin: ["WIF", "dogwifhat"] };
const SITE = process.env.SITE_URL ?? "https://stookstreet.xyz";
/** The coin a series' rounds are in, by its feed ("ZCAT", "SI"), or null. */
const coinOfFeed = (feedId) => (GECKO_COINS[stook.postedCoinId(feedId)] ?? FEED_COINS[hex(feedId).slice(0, 8)])?.[0] ?? null;

/** A line for Telegram about a round the keeper just moved; null for rounds of
 *  a series shorter than six hours (the hourly test series would say it 48
 *  times a day). A daily round funded late is short too, and still noted. */
export function roundNote(step, pubkey, ladder, parsed, extra = "", periodSecs = 0) {
  if (periodSecs > 0 && periodSecs < 6 * 3600) return null;
  const [coin, on] = GECKO_COINS[stook.postedCoinId(ladder.feedId)] ?? FEED_COINS[hex(ladder.feedId).slice(0, 8)] ?? ["A", "its feed"];
  const px = parsed ? Number(parsed.price.price) * 10 ** parsed.price.expo : null;
  const price = px == null ? "" : ` at ${px.toLocaleString("en-US", { maximumFractionDigits: px < 10 ? 4 : 2 })}`;
  const when = new Date(Number(ladder.settlesAt) * 1000).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "2-digit" });
  const link = `${SITE}/m/${pubkey.toBase58()}`;
  if (step === "open") return `🟢 ${coin} round open: ${on}${price}${extra}. Bell ${when} New York.\n${link}`;
  if (step === "settle") return `🔔 ${coin} round settled: ${on} closed${price}. Winners can collect.\n${link}`;
  return `⚪ ${coin} round voided${extra}. Everyone can take their money back.\n${link}`;
}

export function createKeeper({
  connection, scanner, payer, sendTx, postAndConsume, hermes: fetchUpdate = hermes, history: fetchPast = fetchUpdate, plan = false, sdk = stook, notify = () => {},
  // The 15-minute rounds (src/rush.mjs): series whose rounds the keeper makes and funds.
  rush = new Set(), rushDeposit = RUSH_DEPOSIT_DEFAULT,
  // RUSH_HOUSE=1: those rounds are funded from the series' shared pot instead.
  rushHouse = false,
  // RUSH_HOURS_<COIN>: coin symbol (or series key) → New York hours its rounds keep to.
  rushHours = new Map(),
  // One CoinGecko request for many closes (gecko.mjs `prefetch`); a no-op elsewhere.
  prefetch = async () => 0,
  priority = 0, stats = createStats(), nowSecs = () => BigInt(Math.floor(Date.now() / 1000)),
  // A mainnet build: every round with no proof waits a week to void. Mainnet
  // needs FULL_VERIFICATION=1, so that flag tells the cluster. On devnet a pot
  // round (a house round shorter than a day) waits two hours.
  mainnet = FULL,
  // COMBO_CRANK: "0" off; anything else settles combos, on devnet only.
  // `comboCodec` decodes Combo and ComboBook accounts (tests pass mocks).
  comboCrank = "1", comboCodec = { decodeCombo, decodeComboBook },
  // Where a CoinGecko price's refusals go, by gate (gecko.mjs `gateBook`).
  gates = gateBook(),
}) {
  const stook = sdk;
  const decodeBrief = sdk.decodeLadderBrief ?? decodeLadderBrief;
  const refuse = (what) => { throw new Error(`plan mode sends nothing (${what})`); };
  // Every send is counted: its fee is SOL lost.
  const send = async (tx) => {
    if (plan) refuse("transaction");
    const sig = await sendTx(tx);
    stats.fee(txFee(tx));
    return sig;
  };
  // A post that makes a price account locks its rent; `extra` marks one made
  // only for a late open (every close has its own already).
  const post = async (vaas, feedHex, makeIxs, units, { extra = false } = {}) => {
    if (plan) refuse("oracle post");
    const sig = await postAndConsume(vaas, feedHex, makeIxs, units);
    const made = vaas?.posted && !vaas.posted.exists;
    stats.fee(5_000n + (BigInt((units ?? 200_000) + (vaas?.posted ? 60_000 : 0)) * BigInt(priority) + 999_999n) / 1_000_000n);
    if (made) { stats.posted(extra); stats.lock(postedRent(stook)); }
    return sig;
  };
  const sendPlain = (ix, units) => send(new Transaction().add(...stook.withHeap([ix], units)));
  const mine = (k) => k?.equals?.(payer.publicKey);

  // A step the program keeps refusing is not retried every pass: each failure
  // doubles the wait, from 30 s up to ten minutes (or `cap`). A success clears
  // it. A step waiting on Hermes backs off the same way but is not a failure.
  const backoff = new Map();
  const waiting = (key) => (backoff.get(key)?.until ?? 0) > Date.now();
  const failing = (key) => backoff.get(key)?.failing ?? false;
  const failed = (key, isFailure = true, cap = 600_000) => {
    const n = (backoff.get(key)?.n ?? 0) + 1;
    backoff.set(key, { n, until: Date.now() + Math.min(30_000 * 2 ** (n - 1), cap), failing: isFailure });
  };
  const succeeded = (key) => backoff.delete(key);
  // Telegram notes never hold up or fail a pass.
  const tell = (text) => { if (text) Promise.resolve().then(() => notify(text)).catch(() => {}); };
  // A CoinGecko refusal, by its gate: logged with its numbers and kept per
  // series for the round page. Only for CoinGecko feeds; a fault is no gate.
  const refused = (tag, series, feedId, step, instant, r) => {
    if (!r?.gate || stook.postedCoinId?.(feedId) == null) return;
    console.log(tag, `gate ${r.gate}:`, r.detail);
    try { gates.note(series, step, instant, r); } catch {}
  };
  // The note needs the round's series period; a failed read only costs the note.
  const note = (step, pubkey, ladder, parsed, extra, seriesOf) =>
    Promise.resolve(seriesOf(ladder.series)).then((s) => tell(roundNote(step, pubkey, ladder, parsed, extra, s?.periodSecs ?? 0))).catch(() => {});

  // The protocol config (the treasury) barely changes: read it every ten minutes.
  let config = null;
  const protocolConfig = async () => {
    if (!config || config.until < Date.now()) config = { v: stook.decodeProtocolConfig((await connection.getAccountInfo(stook.deriveProtocolConfig())).data), until: Date.now() + 600_000 };
    return config.v;
  };

  const isRush = (ladder) => rush.has(ladder.series.toBase58());
  // The order of a pass. At a 15-minute close, the settle of round i and the
  // open of round i+4 read the same price: the settle posts it, the open
  // reuses it, in this pass, before anything slower. Then voids, then the
  // houses (home from a finished round and into the next before it opens),
  // then the other opens.
  const rank = ({ step, ladder }, now) =>
    step === "settle" ? 0 : step === "open" && isRush(ladder) && !stook.opensLate(ladder, now) ? 1 : step === "void" ? 2 : 3;

  // Rounds of our own just settled: claim our deposit and close them now,
  // not at the next clear-up. A 15-minute pot round too: it is booked home
  // to the pot (`house_collect_round`), then closed.
  const finishing = new Set();
  const finishNow = (ladder) => (mine(ladder.creator) && !ladder.sharedVault) || (ladder.sharedVault && isRush(ladder));

  // The last pass's scan, for the odds bot (`rounds()`): only while fresh.
  let lastScan = { at: 0, found: [] };
  const rounds = () => (Date.now() - lastScan.at < 300_000 ? lastScan.found.filter((f) => f.ladder.status === "open") : null);
  // A pot round not settled an hour after its close holds up the whole pot:
  // nothing drains, so every deposit and withdrawal waits. One note each.
  const stuckNoted = new Set();
  const stuckPots = (found, now) => {
    for (const { pubkey, ladder: l } of found) {
      if (l.status !== "open" || !l.sharedVault || l.settlesAt - l.opensAt >= 86_400n || now < l.settlesAt + 3_600n) continue;
      const k = pubkey.toBase58();
      if (stuckNoted.has(k)) continue;
      if (stuckNoted.size > 1_000) stuckNoted.clear();
      stuckNoted.add(k);
      const mins = Number(now - l.settlesAt) / 60;
      console.error(k.slice(0, 8), `pot round not settled ${mins.toFixed(0)} min after its close`);
      tell(`Pot round ${k.slice(0, 8)} is not settled ${mins.toFixed(0)} min after its close. The pot cannot drain until it settles or voids (no-proof void ${Number(stook.voidWait(l, mainnet)) / 3600} h after the close).`);
    }
  };

  async function pass() {
    const now = nowSecs();
    let failures = 0;
    const found = [];
    const seriesCache = new Map();
    const seriesOf = async (key) => {
      const k = key.toBase58();
      if (!seriesCache.has(k)) { const a = await connection.getAccountInfo(key); seriesCache.set(k, a ? stook.decodeSeries(a.data) : null); }
      return seriesCache.get(k);
    };
    for (const status of ["seeding", "open"]) {
      const accounts = await scanner.getProgramAccounts(SOOTH_CORE_PROGRAM_ID, { filters: stook.ladderFilters(status) });
      for (const a of accounts) found.push({ pubkey: a.pubkey, ladder: stook.decodeLadder(a.account.data) });
    }

    lastScan = { at: Date.now(), found };
    stuckPots(found, now);
    const steps = found.map((f) => ({ ...f, step: stook.nextStep(f.ladder, now, mainnet) })).filter((f) => f.step);
    steps.sort((a, b) => rank(a, now) - rank(b, now));
    let housesDone = false;
    for (const { pubkey, ladder, step } of steps) {
      if (step === "open" && !housesDone && !isRush(ladder)) { housesDone = true; failures += await houses(found, now); }
      const tag = `${pubkey.toBase58().slice(0, 8)} ${step}`;
      if (plan) { console.log(tag); continue; }
      const key = `${pubkey.toBase58()}:${step}`;
      if (waiting(key)) { if (failing(key)) failures++; continue; }

      // Late or not is judged at the clock now, not at the start of the pass.
      const late = step === "open" && stook.opensLate(ladder, nowSecs());
      try {
        // An open the program would refuse costs a Pyth post and a close for
        // nothing: wait until the series has warmed up and learned the close
        // before this round's opening.
        if (step === "open") {
          const s = await seriesOf(ladder.series);
          const why = s ? stook.openBlocker(s, ladder.opensAt, now, late) : "series not found";
          if (why) { console.log(tag, "waiting:", why); continue; }
        }
        // Whichever token program owns the mint — classic SPL or Token-2022.
        const mint = await connection.getAccountInfo(ladder.quoteMint);
        if (!mint) { console.log(tag, "quote mint not found"); continue; }
        const refs = stook.ladderRefs(pubkey, ladder, mint.owner);
        if (step === "void") {
          console.log(tag, await sendPlain(stook.voidLadderIx(refs, payer.publicKey)));
          succeeded(key);
          if (finishNow(ladder)) finishing.add(pubkey.toBase58());
          note("void", pubkey, ladder, null, ladder.status === "seeding" ? " (it never opened)" : "", seriesOf);
          continue;
        }
        const feed = hex(ladder.feedId);
        // An on-time open and a settle take THE update for their instant (the
        // first at or after it), which Hermes returns for that second. A late
        // open (past the on-time minutes) takes a live one: the first update
        // from a few seconds ago, and the round starts when it lands.
        const at = step === "open" ? (late ? nowSecs() - 3n : ladder.opensAt) : ladder.settlesAt;
        const { parsed, vaas, refused: why } = await fetchUpdate(`/v2/updates/price/${at}`, feed, { live: late });
        if (!parsed) { if (why) refused(tag, ladder.series, ladder.feedId, step, at, why); else console.log(tag, "hermes returned no update yet"); continue; }

        const problem = step === "open" ? stook.openProblem(parsed, ladder, late ? nowSecs() : undefined) : stook.settlementProblem(parsed, ladder);
        if (problem) {
          // The close's one update cannot settle the round (late, unsure):
          // that update is the proof that voids it, at once.
          if (step === "settle" && stook.voidProof(parsed, ladder)) {
            console.log(tag, "cannot settle (" + problem + "); voiding with proof", await post(vaas, feed, (price) => [stook.voidLadderIx(refs, payer.publicKey, price)]));
            succeeded(key);
            if (finishNow(ladder)) finishing.add(pubkey.toBase58());
            note("void", pubkey, ladder, null, " (Pyth had no clean price at the bell)", seriesOf);
            continue;
          }
          // Otherwise Hermes has not got it yet, or (an open) Pyth was silent
          // at the opening and the round will void when its window passes.
          console.log(tag, "skipped:", problem); continue;
        }

        if (step === "open") {
          const sig = await post(vaas, feed, (price) => [stook.openLadderIx(refs, payer.publicKey, price, ladder.series)], undefined, { extra: late });
          // How late the open landed, after opens_at: on time is under
          // OPEN_ON_TIME_SECS; a late one opened on a live price.
          const lateBy = nowSecs() - ladder.opensAt;
          stats.open(lateBy, late);
          console.log(tag, late ? `LATE on a live price, ${lateBy}s after opens_at` : `on time, ${lateBy}s after opens_at`, sig);
          succeeded(key);
          note("open", pubkey, ladder, parsed, late ? " (opened late, on a live price)" : "", seriesOf);
        } else {
          // The settler is paid in the market's quote token. The token account is
          // made in its own transaction first: adding it beside the settle
          // instruction pushed the Pyth builder to split the transaction, and
          // the settle landed without its heap frame.
          const ata = getAssociatedTokenAddressSync(ladder.quoteMint, payer.publicKey, false, mint.owner);
          if (!(await connection.getAccountInfo(ata))) {
            await send(new Transaction().add(
              createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, ata, payer.publicKey, ladder.quoteMint, mint.owner)));
          }
          console.log(tag, await post(vaas, feed, (price) => [stook.settleLadderIx(refs, ladder.series, payer.publicKey, price, ata)]));
          succeeded(key);
          if (finishNow(ladder)) finishing.add(pubkey.toBase58());
          note("settle", pubkey, ladder, parsed, "", seriesOf);
        }
      } catch (e) {
        console.error(tag, "failed:", e?.message ?? e);
        if (step !== "void") refused(tag, ladder.series, ladder.feedId, step, step === "open" ? ladder.opensAt : ladder.settlesAt, gateOf(e));
        // An on-time open is tried again within seconds while it can still
        // be on time: a late one costs a second price account.
        if (step === "open" && !late) failed(key, true, 5_000);
        else failed(key);
        failures++;
      }
    }
    if (!housesDone) failures += await houses(found, now);
    // Combos after the settles and voids above, before the finished pot
    // rounds are booked home: a combo settled now frees the drain at once.
    failures += await settleCombos(found);
    if (!plan) {
      failures += await rushCreate(seriesOf);
      await finishSettled();
    }
    return failures;
  }

  // A house rolls from round to round: once its round is settled or void it is
  // booked home (the queue of deposits and withdrawals processed at the price
  // the round left), then it starts the next round of its series with as much
  // as its trading can carry. Its rounds keep their money in the house's vault, so neither step
  // moves a token. Both are permissionless; the keeper pays rent it gets back
  // (the round's and the tranche's) and the epoch record's.
  // A pot (a house of a series of 15 minutes or less) funds several rounds at
  // once; the 15-minute code starts and collects those one by one. Whether a
  // house is a pot never changes, so its series is read once.
  const potHouses = new Map();
  async function isPot(h) {
    const k = h.series.toBase58();
    if (!potHouses.has(k)) {
      const a = await connection.getAccountInfo(h.series);
      if (!a) return false;
      potHouses.set(k, stook.isMultiSeries(stook.decodeSeries(a.data)));
    }
    return potHouses.get(k);
  }

  async function houses(_found, now) {
    if (plan) return 0;
    let failures = 0;
    const all = await scanner.getProgramAccounts(SOOTH_CORE_PROGRAM_ID, { filters: stook.houseFilters() });
    for (const { pubkey } of all) {
      const tag = `${pubkey.toBase58().slice(0, 8)} house`;
      const key = `${pubkey.toBase58()}:house`;
      if (waiting(key)) { if (failing(key)) failures++; continue; }
      try {
        // A listed coin goes live once its day has passed (anyone may).
        const first = stook.decodeHouse((await connection.getAccountInfo(pubkey)).data);
        // A pot's rounds are the 15-minute code's. A round it began as a daily
        // house (before the upgrade) is still collected here, then it stops.
        const pot = await isPot(first);
        if (first.liveRounds > 0 || (pot && !first.round)) continue;
        if (first.opensAfter > 0n && first.opensAfter !== stook.HOUSE_REJECTED && now >= first.opensAfter) {
          console.log(tag, "listing goes live", await sendPlain(stook.coinActivateIx(first.series), 60_000));
        }
        // Twice at most: home from a finished round, then into the next.
        for (let i = 0; i < 2; i++) {
          const h = stook.decodeHouse((await connection.getAccountInfo(pubkey)).data);
          const mint = await connection.getAccountInfo(h.quoteMint);
          const round = h.round ? await connection.getAccountInfo(h.round).then((a) => a && stook.decodeLadder(a.data)) : null;
          const step = stook.houseStep(h, round, mint.data[44]);
          const refs = { house: pubkey, quoteMint: h.quoteMint, tokenProgram: mint.owner, series: h.series };
          if (step === "collect") {
            console.log(tag, "collect", await sendPlain(stook.houseCollectIx(refs, payer.publicKey, h), 400_000));
          } else if (step === "start" && !pot) {
            const series = stook.decodeSeries((await connection.getAccountInfo(h.series)).data);
            if (!series.active) break;
            // The next day nobody has started yet (a round of its own takes the
            // day). The program lets a daily house reach only the next two.
            let index = stook.houseStartIndex(series, now);
            if (await connection.getAccountInfo(stook.deriveLadderPda({ series: h.series, index }))) {
              index++;
              while (!stook.hasRound(series, index)) index++;
            }
            if (await connection.getAccountInfo(stook.deriveLadderPda({ series: h.series, index }))) { console.log(tag, "no free day in the next two; waiting"); break; }
            console.log(tag, "start", index, await sendPlain(stook.houseStartIx(refs, payer.publicKey, index), 200_000));
          } else break;
        }
        succeeded(key);
      } catch (e) {
        console.error(tag, "failed:", e?.message ?? e);
        failed(key);
        failures++;
      }
    }
    return failures;
  }

  // On-chain combos (src/combo.mjs). A combo is a bet on 2 to 4 rounds of one
  // pot at once. While any combo is open, the pot cannot drain (the program
  // refuses the last house_collect_round with 6069 ComboOpen), so every
  // deposit and withdrawal waits on these settles. combo_settle is open to
  // anyone and works while paused. Devnet only: pots exist only there.
  let combosLive = null; // null: not known yet (the genesis read failed or has not run)
  async function combosOn() {
    if (comboCrank === "0" || mainnet) return false;
    if (combosLive === null) {
      combosLive = await isDevnet(connection);
      if (combosLive === false) console.log("combo crank off: the RPC is not devnet");
    }
    return combosLive === true;
  }
  // The pots, from one house scan every five minutes (a new pot is rare).
  let potList = { at: 0, list: [] };
  async function potsNow() {
    if (Date.now() - potList.at < 300_000) return potList.list;
    const list = [];
    for (const { pubkey, account } of await scanner.getProgramAccounts(SOOTH_CORE_PROGRAM_ID, { filters: stook.houseFilters() })) {
      const h = stook.decodeHouse(account.data);
      if (await isPot(h)) list.push({ house: pubkey, series: h.series });
    }
    potList = { at: Date.now(), list };
    return list;
  }
  const readBook = async (house) => {
    const a = await connection.getAccountInfo(deriveComboBook(house, SOOTH_CORE_PROGRAM_ID));
    if (!a) return null;
    try { return comboCodec.decodeComboBook(a.data); } catch { return null; }
  };

  /** Settle every open combo whose legs decide it. Returns how many are failing. */
  async function settleCombos(found) {
    if (!(await combosOn())) return 0;
    let failures = 0;
    const known = new Map(found.map((f) => [f.pubkey.toBase58(), f.ladder]));
    const ladderAt = async (k) => {
      if (known.has(k.toBase58())) return known.get(k.toBase58());
      const a = await connection.getAccountInfo(k);
      const l = a ? stook.decodeLadder(a.data) : null;
      known.set(k.toBase58(), l);
      return l;
    };
    for (const { house } of await potsNow()) {
      // Only a pot whose book shows an open combo is scanned.
      const book = await readBook(house);
      if (!book || book.open === 0) continue;
      const combos = await scanner.getProgramAccounts(SOOTH_CORE_PROGRAM_ID, { filters: comboFilters(house) });
      for (const { pubkey, account } of combos) {
        const tag = `${pubkey.toBase58().slice(0, 8)} combo`;
        const key = `${pubkey.toBase58()}:combo`;
        let c;
        try { c = comboCodec.decodeCombo(account.data); } catch (e) { console.error(tag, "cannot decode:", e?.message ?? e); continue; }
        const ladders = await Promise.all(c.legs.map((leg) => ladderAt(leg.ladder)));
        const outcome = comboOutcome(c, ladders);
        if (plan) { console.log(tag, `${c.legs.length} legs`, outcome); continue; }
        if (outcome === "wait") continue;
        if (waiting(key)) { if (failing(key)) failures++; continue; }
        try {
          const ha = await connection.getAccountInfo(house);
          const h = stook.decodeHouse(ha.data);
          const mint = await connection.getAccountInfo(h.quoteMint);
          const tokenProgram = mint.owner;
          // A win or a refund pays the owner's token account. The keeper makes
          // it if it is missing (the spec's choice: otherwise one closed
          // account would hold up the whole pot). If the owner made it refuse
          // payments (MemoTransfer), the keeper pays a new account of theirs,
          // made in this transaction: else one owner could hold up the drain,
          // and every deposit and withdrawal of the pot, for good. A frozen
          // one is the issuer's choice: that combo waits, and so does the drain.
          let ownerToken = null;
          const pre = [];
          let note = "";
          if (outcome !== "lost") {
            ownerToken = getAssociatedTokenAddressSync(h.quoteMint, c.owner, true, tokenProgram);
            const ta = await connection.getAccountInfo(ownerToken);
            const why = refusesPayment(ta?.data);
            if (why === "frozen") { console.log(tag, outcome, "but the owner's token account is frozen; waiting"); failed(key, false); continue; }
            if (why) {
              const fresh = await freshTokenAccount({ connection, payer: payer.publicKey, owner: c.owner, mint: h.quoteMint, mintInfo: mint, tokenProgram, combo: pubkey });
              ownerToken = fresh.address;
              pre.push(...fresh.ixs);
              note = `(the owner's token account ${why}: paid a new one)`;
            } else if (!ta) {
              pre.push(createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, ownerToken, c.owner, h.quoteMint, tokenProgram));
              note = "(made the owner's token account)";
            }
          }
          const ix = comboSettleIx({
            programId: SOOTH_CORE_PROGRAM_ID, cranker: payer.publicKey, combo: pubkey, house, owner: c.owner, vault: h.vault,
            ownerToken, quoteMint: h.quoteMint, tokenProgram, ladders: c.legs.map((l) => l.ladder),
          });
          const sig = await send(new Transaction().add(...stook.withHeap([...pre, ix], 300_000, priority)));
          console.log(tag, outcome, note, sig);
          succeeded(key);
        } catch (e) {
          console.error(tag, "settle failed:", e?.message ?? e);
          failed(key);
          failures++;
        }
      }
    }
    return failures;
  }

  // A finished round keeps its rent and a few base units of dust until it is
  // closed, and it can close only once nothing in it is owed. Winners collect
  // their own; the positions nobody would bother to collect (a miss, a line
  // sold to zero) are swept, rent to their owners; our own deposit is claimed
  // at once (an owner may claim any time); the fee shares are sent to their
  // fixed homes; then the round closes, dust to the treasury, rent to whoever
  // funded it.
  //
  // What blocks a close: a position still owed (a winner who has not
  // collected; anyone may pay it out only after the 30-day grace), a deposit
  // of someone else's (the same grace), or, for a round voided early, its
  // close not reached yet. Such a round is remembered in `waitingOn` with its
  // counts. A clear-up scan reads only 12 bytes of each finished round
  // (`LADDER_BRIEF_SLICE`), and a round whose counts have not moved is not
  // read again, nor its positions scanned, until it could change.
  const waitingOn = new Map();
  const remember = (key, l, open, tranches, budget, now) => {
    if (budget.sends <= 0) return; // stopped short: not all was seen
    waitingOn.set(key, { open, tranches, recheckAt: now < l.settlesAt ? l.settlesAt : l.settlesAt + stook.CLAIM_GRACE_SECS });
  };

  /** Everything a finished round needs before it closes, then the close. Throws on a failed send. */
  async function finishRound(pubkey, l, budget, tag) {
    const key = `${pubkey.toBase58()}:clear`;
    const now = nowSecs();
    const mint = await connection.getAccountInfo(l.quoteMint);
    const refs = stook.ladderRefs(pubkey, l, mint.owner);
    // 30 days after the close, anything still uncollected is paid out to
    // its owner's token account, if they have one. The keeper does not
    // open token accounts for others: the owner could close it and keep
    // the rent, so it would be a way to drain the keeper. An owner with no
    // account collects it themselves, whenever they like. Nor to one the
    // issuer has frozen: the payout would fail, and it waits for them.
    const graceOver = now >= l.settlesAt + stook.CLAIM_GRACE_SECS;
    const ownerToken = async (owner) => {
      const ata = getAssociatedTokenAddressSync(l.quoteMint, owner, true, mint.owner);
      const a = await connection.getAccountInfo(ata);
      return a && !frozen(a) ? ata : null;
    };
    let open = l.openPositions, tranches = l.openTranches;
    // A pot's round: the pot's deposit is booked home first (anyone may, no
    // token moves), and the tranche's rent comes back to whoever started it.
    if (tranches > 0 && l.sharedVault) {
      const house = stook.deriveHouse(l.series);
      const [ha, ta] = await Promise.all([connection.getAccountInfo(house), connection.getAccountInfo(stook.deriveLadderTranche(pubkey, house, 0))]);
      const h = ha && stook.decodeHouse(ha.data);
      if (h && ta && h.liveRounds > 0) {
        const hrefs = { house, quoteMint: l.quoteMint, tokenProgram: mint.owner };
        // The last live round drains the pot, which the program refuses while
        // a combo is open (6069). Then this round waits for the combo settles,
        // and is tried again next pass. That is waiting, not a failure.
        const combosWait = () => { console.log(tag, "waiting on combos"); finishing.add(pubkey.toBase58()); return false; };
        if (h.liveRounds === 1 && ((await readBook(house))?.open ?? 0) > 0) return combosWait();
        // The pot's ComboBook always rides along: read on the drain, ignored otherwise.
        const ix = withComboBook(stook.houseCollectRoundIx(hrefs, payer.publicKey, pubkey, l, h), house);
        let sig;
        try { sig = await sendPlain(ix, 400_000); } catch (e) { if (isComboOpen(e)) return combosWait(); throw e; }
        console.log(tag, "booked home to the pot", sig);
        if (mine(l.creator)) stats.lock(-trancheRent(stook));
        tranches--;
        notePot(h.series, house, mint.data[44]);
      }
    }
    // Our own deposit (a 15-minute round's only one): claimed now, not after
    // the grace, so its tranche's rent and the round's come back fast.
    if (tranches > 0 && mine(l.creator) && !l.sharedVault && (await connection.getAccountInfo(stook.deriveLadderTranche(pubkey, payer.publicKey, 0)))) {
      const to = getAssociatedTokenAddressSync(l.quoteMint, payer.publicKey, false, mint.owner);
      await sendPlain(stook.claimLpIx(refs, payer.publicKey, to, 0, payer.publicKey), 180_000);
      stats.lock(-trancheRent(stook));
      console.log(tag, "claimed our deposit");
      tranches--;
    }
    if (open > 0) {
      const positions = await scanner.getProgramAccounts(SOOTH_CORE_PROGRAM_ID, { filters: stook.positionFilters(pubkey) });
      for (const p of positions) {
        if (budget.sends <= 0) break;
        const pos = stook.decodeLadderPosition(p.account.data);
        if (stook.owedTo(l, pos) === 0n) {
          budget.sends--;
          await sendPlain(stook.sweepPositionIx(refs, payer.publicKey, p.pubkey, pos.owner));
          console.log(tag, "swept", p.pubkey.toBase58().slice(0, 8));
        } else if (graceOver) {
          const to = await ownerToken(pos.owner);
          if (!to) continue;
          budget.sends--;
          await sendPlain(stook.redeemLadderIx(refs, pos.owner, to, pos.shape, payer.publicKey));
          console.log(tag, "paid out uncollected position to", pos.owner.toBase58().slice(0, 8));
        } else continue;
        open--;
      }
    }
    if (tranches > 0 && graceOver) {
      const ts = await scanner.getProgramAccounts(SOOTH_CORE_PROGRAM_ID, { filters: stook.trancheFilters(pubkey) });
      for (const t of ts) {
        if (budget.sends <= 0) break;
        const tr = stook.decodeLadderTranche(t.account.data);
        const to = await ownerToken(tr.owner);
        if (!to) continue;
        budget.sends--;
        await sendPlain(stook.claimLpIx(refs, tr.owner, to, tr.index, payer.publicKey), stook.claimComputeUnits(l, tr));
        console.log(tag, "paid out unclaimed deposit to", tr.owner.toBase58().slice(0, 8));
        tranches--;
      }
    }
    // A round voided before its close keeps its address until then; the
    // program refuses to close it sooner.
    if (open > 0 || tranches > 0 || now < l.settlesAt) { remember(key, l, open, tranches, budget, now); return false; }
    const { treasury } = await protocolConfig();
    const treasuryToken = getAssociatedTokenAddressSync(l.quoteMint, treasury, true, mint.owner);
    const creatorToken = getAssociatedTokenAddressSync(l.quoteMint, l.creator, true, mint.owner);
    // The dust goes to the treasury and the fee shares to it and the
    // creator; a frozen one of those holds the round until it thaws. A
    // missing one is made first (the treasury's once per coin).
    const fees = l.feesCreator + l.feesProtocol > 0n;
    const homes = [[treasuryToken, treasury], ...(fees ? [[creatorToken, l.creator]] : [])];
    const there = await Promise.all(homes.map(([k]) => connection.getAccountInfo(k)));
    if (there.some(frozen)) { console.log(tag, "a fee account is frozen; left for now"); return false; }
    const missing = homes.filter((_, i) => !there[i]);
    if (missing.length) {
      await send(new Transaction().add(...missing.map(([k, owner]) => createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, k, owner, l.quoteMint, mint.owner))));
    }
    if (fees) await sendPlain(stook.collectLadderFeesIx(refs, payer.publicKey, creatorToken, treasuryToken));
    console.log(tag, "closed", await sendPlain(stook.closeLadderIx(refs, payer.publicKey, l.creator, treasuryToken)));
    stats.count("closed");
    // The round's and its vault's rent come back to whoever funded it. A
    // pot's round has no vault of its own.
    if (mine(l.creator)) stats.lock(l.sharedVault ? -ladderRent(stook) : trancheRent(stook) - roundRent(stook));
    waitingOn.delete(key);
    return true;
  }

  // A round that cannot close yet is not a failure of the keeper's.
  const notClosable = (e) => NOT_CLOSABLE.test(`${e?.message ?? e} ${(e?.logs ?? []).join(" ")}`);

  async function clearUp() {
    if (plan) refuse("clear-up");
    let failures = 0;
    // At most CLEAR_UP_SENDS sweeps and payouts a run: a round with hundreds
    // of finished lines clears over several runs, and the pass that opens and
    // settles rounds never waits long behind it.
    const budget = { sends: CLEAR_UP_SENDS };
    for (const status of ["settled", "void"]) {
      const rounds = await scanner.getProgramAccounts(SOOTH_CORE_PROGRAM_ID, { filters: stook.ladderFilters(status), dataSlice: LADDER_BRIEF_SLICE });
      for (const { pubkey, account } of rounds) {
        const tag = `${pubkey.toBase58().slice(0, 8)} clear`;
        const key = `${pubkey.toBase58()}:clear`;
        if (waiting(key)) { if (failing(key)) failures++; continue; }
        const brief = decodeBrief(account.data);
        const seen = waitingOn.get(key);
        if (seen && seen.open === brief.openPositions && seen.tranches === brief.openTranches && nowSecs() < seen.recheckAt) continue;
        try {
          const a = await connection.getAccountInfo(pubkey);
          if (!a) continue;
          await finishRound(pubkey, stook.decodeLadder(a.data), budget, tag);
          succeeded(key);
        } catch (e) {
          // A round with something still to pay out cannot close yet; it is
          // tried again next time, and is not a failure of the keeper's.
          if (notClosable(e)) { console.log(tag, "not closable yet"); continue; }
          console.error(tag, "failed:", e?.message ?? e);
          failed(key);
          failures++;
        }
      }
    }
    return failures;
  }

  /** Our rounds settled or voided in this pass: finished at once. Logged, not counted, as a clear-up is. */
  async function finishSettled() {
    for (const k of [...finishing]) {
      finishing.delete(k);
      const pubkey = new PublicKey(k), tag = `${k.slice(0, 8)} finish`;
      try {
        const a = await connection.getAccountInfo(pubkey);
        if (a) await finishRound(pubkey, stook.decodeLadder(a.data), { sends: CLEAR_UP_SENDS }, tag);
      } catch (e) {
        if (notClosable(e)) console.log(tag, "not closable yet");
        else console.error(tag, "failed:", e?.message ?? e, "(the clear-up will try again)");
      }
    }
  }

  // 15-minute rounds: for each series in RUSH_SERIES, make the rounds that open in 10
  // to 2 minutes, funded by our own deposit (ladder_create). Made that early,
  // a round opens exactly on a close, so its open shares that close's price
  // with a settle. A series still warming up gets none: it could not open.
  const made = new Set(); // rounds known to exist
  const coins = new Map(); // quote mint → what a deposit in it needs, for ten minutes
  async function coinFor(quoteMint) {
    const k = quoteMint.toBase58(), hit = coins.get(k);
    if (hit && hit.until > Date.now()) return hit;
    const mint = await connection.getAccountInfo(quoteMint);
    if (!mint) throw new Error("quote mint not found");
    const epoch = await Promise.resolve(connection.getEpochInfo?.()).then((e) => (e ? BigInt(e.epoch) : undefined)).catch(() => undefined);
    const fee = stook.classifyMint(new Uint8Array(mint.data), epoch);
    // An issuer with powers over holders (every devnet twin) needs the protocol's approval named.
    const trusted = !!(await connection.getAccountInfo(stook.deriveMintApproval(quoteMint)));
    const c = { tokenProgram: mint.owner, decimals: mint.data[44], fee, trusted, until: Date.now() + 600_000 };
    coins.set(k, c);
    return c;
  }
  // The shared pots (RUSH_HOUSE=1): the last state seen of each, for the
  // health line, and one Telegram note when one pauses.
  const pots = new Map(); // series → { state, decimals, symbol }
  // Each 15-minute series, for its own health segment: its coin, rounds made
  // today (UTC), and when its hours next start while they are off.
  const cones = new Map(); // series → { symbol, day, made, closedUntil, decimals }
  const coneOf = (name, s) => {
    let c = cones.get(name);
    if (!c) { c = { symbol: (s && coinOfFeed(s.feedId)) ?? name.slice(0, 8), day: "", made: 0, closedUntil: null, decimals: 0 }; cones.set(name, c); }
    const d = new Date(Number(nowSecs()) * 1000).toISOString().slice(0, 10);
    if (c.day !== d) { c.day = d; c.made = 0; }
    return c;
  };
  function trackPot(seriesKey, h, decimals, feedId) {
    const k = seriesKey.toBase58(), was = pots.get(k);
    const coin = feedId && stook.postedCoinId ? stook.postedCoinId(feedId) : null;
    const symbol = was?.symbol ?? (coin && GECKO_COINS[coin] ? GECKO_COINS[coin][0] : "");
    const state = potState(stook, h);
    pots.set(k, { state, decimals, symbol });
    if (state.paused && !was?.state.paused) {
      console.error(k.slice(0, 8), "pot paused:", potLine(state, decimals, symbol));
      tell(potPausedNote(state, decimals, symbol));
    }
    return state;
  }
  // After a pot round is booked home: its new state, read in the background.
  const notePot = (seriesKey, house, decimals) => {
    Promise.resolve(connection.getAccountInfo(house))
      .then((a) => a && trackPot(seriesKey, stook.decodeHouse(a.data), decimals))
      .catch(() => {});
  };
  // A pot start the program would refuse is skipped, logged once, and not a failure.
  const skipped = new Set();
  const skipOnce = (text) => {
    if (skipped.size > 2_000) skipped.clear();
    if (!skipped.has(text)) { skipped.add(text); console.log(text); }
  };
  /** The series' pot, read fresh, or null when it has none (its rounds keep our deposit). */
  async function potFor(seriesKey) {
    const house = stook.deriveHouse(seriesKey);
    const a = await connection.getAccountInfo(house);
    if (!a) { skipOnce(`${seriesKey.toBase58().slice(0, 8)} rush: no pot yet; funding rounds with our deposit`); return null; }
    return { house, h: stook.decodeHouse(a.data) };
  }

  async function rushCreate(seriesOf) {
    let failures = 0;
    if (made.size > 5_000) made.clear();
    for (const name of rush) {
      const seriesKey = new PublicKey(name);
      const now = nowSecs();
      try {
        const s = await seriesOf(seriesKey);
        if (!s) { console.log(name.slice(0, 8), "rush: series not found"); continue; }
        const cone = coneOf(name, s);
        // After a restart: read the pot once so the health line shows it before the next round.
        if (rushHouse && !pots.has(name)) {
          pots.set(name, null); // read once; a round made later refreshes it
          const house = stook.deriveHouse(seriesKey);
          Promise.resolve(connection.getAccountInfo(house)).then(async (a) => {
            if (!a) return pots.delete(name);
            const h = stook.decodeHouse(a.data), m = await connection.getAccountInfo(h.quoteMint);
            if (m) trackPot(seriesKey, h, m.data[44], s.feedId);
          }).catch(() => pots.delete(name));
        }
        // RUSH_HOURS_<COIN>: only rounds whose whole hour is inside them.
        const hours = rushHours.get(name) ?? rushHours.get(cone.symbol) ?? null;
        cone.closedUntil = nextHoursStart(stook, hours, now);
        const ahead = rushToCreate(stook, s, now);
        const due = ahead.filter((d) => roundInHours(stook, hours, d.opensAt, d.settlesAt));
        if (ahead.length && !due.length && cone.closedUntil) skipOnce(`${cone.symbol} rush: outside its hours (${hours.text} New York); the next round opens ${newYorkLabel(cone.closedUntil)}`);
        if (!due.length || !s.active) continue;
        if (!stook.warmedUp(s)) { console.log(name.slice(0, 8), `rush: waiting, series warming up (${s.observations}/${stook.WARMUP_OBSERVATIONS})`); continue; }
        for (const { index, opensAt, settlesAt } of due) {
          const round = stook.deriveLadderPda({ series: seriesKey, index });
          const tag = `${round.toBase58().slice(0, 8)} create`, key = `${round.toBase58()}:create`;
          if (made.has(round.toBase58())) continue;
          if (waiting(key)) { if (failing(key)) failures++; continue; }
          try {
            // Cutover: a round that exists (ours from before the pot, or
            // anyone's) is left to finish as it is.
            if (await connection.getAccountInfo(round)) { made.add(round.toBase58()); continue; }
            const c = await coinFor(s.quoteMint);
            cone.decimals = c.decimals;
            const pot = rushHouse ? await potFor(seriesKey) : null;
            let ix, funded;
            if (pot) {
              trackPot(seriesKey, pot.h, c.decimals, s.feedId);
              // The program's own rules (live cap, lead, daily drain, 20% pause),
              // checked first so a refused start costs nothing.
              const why = stook.startBlocked(pot.h, s, index, nowSecs(), c.decimals);
              if (why) { skipOnce(`${tag} rush round ${index}: pot skips it (${why})`); continue; }
              ix = stook.houseStartIx({ house: pot.house, quoteMint: s.quoteMint, tokenProgram: c.tokenProgram, series: seriesKey }, payer.publicKey, index);
              funded = `from the pot, ${Number(stook.multiCommit(pot.h.assets, pot.h.inRound)) / 10 ** c.decimals}`;
            } else {
              const seed = (BigInt(Math.round(rushDeposit * 1e6)) * 10n ** BigInt(c.decimals)) / 1_000_000n;
              ix = stook.createLadderIx({
                series: seriesKey, index, quoteMint: s.quoteMint, creator: payer.publicKey, tokenProgram: c.tokenProgram,
                creatorToken: getAssociatedTokenAddressSync(s.quoteMint, payer.publicKey, false, c.tokenProgram),
                seed, maxGross: stook.maxGrossFor(seed, [c.fee.transferFee], 0n), issuerTrusted: c.trusted,
              });
              funded = `deposit ${rushDeposit}`;
            }
            const sig = await send(new Transaction().add(...stook.withHeap([ix], 250_000, priority)));
            made.add(round.toBase58());
            cone.made++;
            stats.count("created");
            stats.lock(pot ? potRoundRent(stook) : roundRent(stook));
            succeeded(key);
            console.log(tag, `rush round ${index}: opens in ${opensAt - nowSecs()}s, settles ${new Date(Number(settlesAt) * 1000).toISOString()}, ${funded}`, sig);
            if (pot) notePot(seriesKey, pot.house, c.decimals);
          } catch (e) {
            console.error(tag, "failed:", e?.message ?? e);
            // Tried again soon: the window to make it is eight minutes.
            failed(key, true, 30_000);
            failures++;
          }
        }
      } catch (e) {
        console.error(name.slice(0, 8), "rush failed:", e?.message ?? e);
        failures++;
      }
    }
    return failures;
  }

  // Once a day: close the price accounts older than the program keeps them
  // (8 days, and an hour), rent back to the poster, this keeper. The scan
  // reads 48 bytes of each (feed id, price, instant). Several closes go in
  // one transaction.
  const POSTED_CLOSE_BATCH = 8, POSTED_CLOSE_TXS = 60;
  async function daily() {
    if (plan) refuse("daily");
    // Only the poster gets the rent back; a keeper that is not the poster
    // posted nothing to close.
    if (stook.POSTER && !mine(stook.POSTER)) return 0;
    const cutoff = nowSecs() - postedMaxAge(stook);
    const rows = await scanner.getProgramAccounts(SOOTH_CORE_PROGRAM_ID, {
      filters: [{ dataSize: stook.POSTED_SIZE }, { memcmp: { offset: 0, bytes: bs58(POSTED_DISCRIMINATOR) } }],
      dataSlice: POSTED_SLICE,
    });
    const old = rows.map((r) => ({ account: r.pubkey, ...decodePostedSlice(r.account.data) })).filter((p) => p.at < cutoff);
    let failures = 0, closed = 0;
    for (let i = 0, txs = 0; i < old.length && txs < POSTED_CLOSE_TXS; i += POSTED_CLOSE_BATCH, txs++) {
      const batch = old.slice(i, i + POSTED_CLOSE_BATCH);
      try {
        const ixs = batch.map((p) => closePostedIx(stook, { ...p, caller: payer.publicKey, poster: stook.POSTER ?? payer.publicKey }));
        await send(new Transaction().add(...stook.withHeap(ixs, 20_000 + 15_000 * batch.length, priority)));
        closed += batch.length;
        stats.count("postedClosed", batch.length);
        stats.lock(-postedRent(stook) * BigInt(batch.length));
      } catch (e) {
        console.error("close posted prices failed:", e?.message ?? e);
        failures++;
      }
    }
    console.log(new Date().toISOString(), `posted prices: ${closed} of ${old.length} past ${cutoff} closed, ${(Number(postedRent(stook) * BigInt(closed)) / 1e9).toFixed(4)} SOL back`);
    return failures;
  }

  // Every series learns from every day's close, whether or not a round ran:
  // for each close it has not seen, fetch the Pyth update that is the price at
  // that second (Hermes keeps history) and submit it. The program checks it
  // against the settlement rule, so what is submitted is not a choice. A close
  // whose update can never be posted is remembered and passed over where the
  // program allows it. A new series backfills its first closes from history,
  // so it can take rounds as soon as it has twenty.
  const unobservable = new Set();
  const skippedTo = new Map(); // series → the latest close known unpostable
  const toldMissing = new Set(); // closes CoinGecko has no price for, noted once
  // Is a round of `series` at `index` still to settle or void?
  async function liveRoundAt(series, index) {
    const a = await connection.getAccountInfo(stook.deriveLadderPda({ series, index }));
    if (!a) return false;
    const status = stook.decodeLadder(a.data).status;
    return status !== "settled" && status !== "void";
  }

  async function learn() {
    if (plan) refuse("learn");
    let failures = 0;
    const now = BigInt(Math.floor(Date.now() / 1000));
    const all = await scanner.getProgramAccounts(SOOTH_CORE_PROGRAM_ID, { filters: [
      { dataSize: stook.SERIES_SIZE },
      { memcmp: { offset: 0, bytes: bs58(stook.SERIES_DISCRIMINATOR) } },
    ] });
    for (const { pubkey, account } of all) {
      let s = stook.decodeSeries(account.data);
      const feed = hex(s.feedId);
      const name = pubkey.toBase58();
      // One CoinGecko request answers every close this pass may take (a
      // 15-minute series catching up asks for hours of five-minute points
      // once, not once a close). A failure here only means close by close.
      try {
        const ahead = learnCandidates(stook, s, now, skippedTo.get(name) ?? -1).filter((i) => !unobservable.has(`${name}:${i}`)).slice(0, 2 * LEARN_FETCHES);
        if (ahead.length > 1) await prefetch(feed, ahead.map((i) => stook.closeOf(s, i)));
      } catch (e) { console.log(name.slice(0, 8), "prefetch failed; asking close by close:", e?.message ?? e); }
      // Each post is the first close, in order, that the program would take
      // now (`mayObserve`, on the series as it stands) and that is not known
      // to be unpostable. Closes known unpostable cost nothing to pass over,
      // nor do those the program would refuse (a jump over a close younger
      // than a week, or one a series still warming up may not start from),
      // so the search reaches a permitted close however many come first.
      // Hermes is asked at most `LEARN_FETCHES` times per series per pass.
      for (let fetches = 0; ; ) {
        const pending = learnCandidates(stook, s, now, skippedTo.get(name) ?? -1);
        const index = pending.find((i) => !unobservable.has(`${name}:${i}`) && stook.mayObserve(s, i, now));
        if (index === undefined) {
          // Nothing the program would take yet: waiting (a week to pass, the
          // backfill window to reach), not failing.
          if (pending.some((i) => !unobservable.has(`${name}:${i}`))) console.log(name.slice(0, 8), "waiting: no pending close may be taken yet");
          break;
        }
        const key = `${name}:${index}`;
        if (waiting(key)) { if (failing(key)) failures++; break; }
        if (fetches++ >= LEARN_FETCHES) break;
        const at = stook.closeOf(s, index);
        const tag = `${name.slice(0, 8)} observe ${new Date(Number(at) * 1000).toISOString()}`;
        const posted = stook.postedCoinId(s.feedId) !== null;
        try {
          let { parsed, vaas, refused: why } = await fetchPast(`/v2/updates/price/${at}`, feed);
          // No CoinGecko point within five minutes of a close two hours old:
          // the first one within the hour after it, so one gap in a thin
          // coin's chart, or hourly points only (a keeper down a day), does
          // not hold the series a week.
          // Only for a close no live round settles on: a posted price is
          // shared, and a round must settle on its close, not an hour after.
          if (!parsed && posted && now - at > 7_200n && !(await liveRoundAt(pubkey, index)))
            ({ parsed, vaas, refused: why } = await fetchPast(`/v2/updates/price/${at}`, feed, { maxGap: WIDE_GAP_SECS }));
          if (!parsed && why) refused(tag, pubkey, s.feedId, "learn", at, why);
          // Hermes answering without the update, or without its predecessor's
          // time, is a glitch to retry, not a close to give up on.
          // From the push feed, live or rebuilt from history, the price must
          // be from at or after the close (the program takes any lateness;
          // past its window it only moves the series on).
          const usable = parsed?.push || parsed?.rebuilt
            ? at <= BigInt(parsed.price.publish_time)
            : parsed?.metadata?.prev_publish_time && BigInt(parsed.metadata.prev_publish_time) < at && at <= BigInt(parsed.price.publish_time);
          // CoinGecko answered without a price, even within the hour (an
          // error would have thrown). Nothing to retry soon: one note, then
          // waiting (not a failure, so health still tells of other faults)
          // until the program may jump over the close, when it is given up.
          if (!parsed && posted && now - at > 7_200n) {
            if (now - at > stook.SKIP_AFTER_SECS) {
              unobservable.add(key);
              if (index > (skippedTo.get(name) ?? -1)) skippedTo.set(name, index);
              console.log(tag, "skipped for good: CoinGecko has no price");
              continue;
            }
            console.error(tag, "waiting: CoinGecko has no price within the hour; the series waits until the close is a week old");
            if (!toldMissing.has(key)) {
              toldMissing.add(key);
              tell(`CoinGecko has no ${stook.postedCoinId(s.feedId)} price for the close of ${new Date(Number(at) * 1000).toISOString()}. Series ${name.slice(0, 8)} waits until it is a week old.`);
            }
            failed(key, false, 3_600_000); break;
          }
          if (!usable) {
            console.log(tag, "hermes has no usable update yet; retrying later"); failed(key, false); break;
          }
          // An RPC node that has not seen the blockhash yet refuses the
          // simulation; that clears in seconds, so try again at once.
          for (let attempt = 0; ; attempt++) {
            try {
              // A weekday-clock series still warming up counts trading days
              // back on chain (anchoring, restarting): some 300-410k units.
              const units = s.clock === stook.CLOCK_NEW_YORK_WEEKDAYS && !stook.warmedUp(s) ? 600_000 : 200_000;
              console.log(tag, await post(vaas, feed, (price) => [stook.observeSeriesIx(pubkey, payer.publicKey, price, index)], units));
              succeeded(key);
              break;
            } catch (e) {
              if (attempt < 4 && /Blockhash not found|block height exceeded/i.test(String(e?.message ?? e))) { await new Promise((r) => setTimeout(r, 2500)); continue; }
              throw e;
            }
          }
        } catch (e) {
          const why = `${e?.message ?? e} ${(e?.logs ?? []).join(" ")}`;
          // Some closes can never be verified: signed by a Wormhole guardian set
          // the receiver no longer accepts, or not the settlement instant after
          // all. Remember those for good and search on; retry anything else
          // next pass, in order.
          // A CoinGecko close the poster refuses as stale is final too: past
          // its 8-day window it can never be posted (a new daily series
          // reaching 20 days back). Not for a close under an hour old, which
          // a lagging cluster clock may still call the future.
          const stale = posted && now - at > 3_600n && ORACLE_STALE.test(why);
          refused(tag, pubkey, s.feedId, "learn", at, gateOf(e));
          if (stale || /GuardianSetExpired|OracleWrongFeed|SeriesAlreadyObserved/.test(why)) {
            unobservable.add(key);
            if (index > (skippedTo.get(name) ?? -1)) skippedTo.set(name, index);
            console.log(tag, "skipped for good:", stale ? "OracleStale" : (why.match(/Error Code: (\w+)/) ?? [])[1] ?? "unverifiable");
            const fresh = await connection.getAccountInfo(pubkey);
            if (fresh) s = stook.decodeSeries(fresh.data);
            continue;
          }
          console.error(tag, "failed:", e?.message ?? e);
          failed(key);
          failures++;
          break;
        }
        // The next close is chosen from the series as the program left it. A
        // read that does not show this close taken yet ends the series' turn,
        // rather than fetch the same close again.
        const fresh = await connection.getAccountInfo(pubkey);
        const next = fresh ? stook.decodeSeries(fresh.data) : null;
        if (!next || next.lastAt !== at) break;
        s = next;
      }
    }
    return failures;
  }

  /**
   * The health line: the day's counts, then one segment per 15-minute series
   * (rounds made today, its hours, its pot or our deposit), then any pot of a
   * series not in RUSH_SERIES.
   */
  const line = () => {
    const parts = [stats.line()];
    for (const [k, c] of cones) {
      const p = pots.get(k) ?? undefined;
      parts.push(seriesLine({ symbol: c.symbol, made: c.made, closedUntil: c.closedUntil, pot: p?.state ?? null, decimals: p?.decimals ?? c.decimals, deposit: rushHouse && p ? null : rushDeposit }));
    }
    for (const [k, p] of pots) if (p && !cones.has(k)) parts.push(potLine(p.state, p.decimals, p.symbol));
    return parts.join("; ");
  };
  return { pass, learn, clearUp, daily, stats, line, pots, rounds };
}

/**
 * Pass every `interval` ms, learning every fourth pass and clearing up every
 * tenth. Two signals for the box's watchdog:
 *  - `beat()` after every pass that ran: the keeper is alive and can read the
 *    chain. A process can stay up with every request dead, as on 2026-09-25;
 *    then passes throw, the beat goes stale and the watchdog restarts it.
 *  - `healthy()` after a pass with nothing failing: the pass itself and the
 *    last learn (its count stands until it runs again). Reads can work while
 *    every send fails; then the beat stays fresh and this goes stale. A
 *    restart rarely cures that (a round the program keeps refusing stays
 *    refused), so the watchdog logs it and restarts at most once an hour.
 * Clear-up is logged, not counted: one finished round that cannot be cleared
 * (an account frozen by the coin's issuer, say) says nothing of the rounds
 * being opened and settled.
 */
export async function watch(keeper, { interval, beat, healthy = () => {}, passes = Infinity, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), clock = () => Date.now() }) {
  let learning = 0, last = 0, lastDaily = -Infinity, lastStats = clock();
  for (let n = 0; n < passes; n++) {
    // Once a day (and at start): close old price accounts for their rent.
    if (keeper.daily && clock() - lastDaily >= 86_400_000) {
      lastDaily = clock();
      const f = await keeper.daily().catch((e) => { console.error("daily failed:", e?.message ?? e); return 1; });
      if (f) console.error(new Date().toISOString(), `daily: ${f} batch(es) failing`);
    }
    if (keeper.stats && clock() - lastStats >= 3_600_000) { lastStats = clock(); console.log(new Date().toISOString(), keeper.stats.line()); }
    // Learn first, so a round opening at yesterday's close opens on a
    // series that has already counted it.
    if (n % 4 === 0) learning = await keeper.learn().catch((e) => { console.error("learn failed:", e?.message ?? e); return 1; });
    let ran = true;
    const passing = await keeper.pass().catch((e) => { console.error(new Date().toISOString(), "pass failed:", e?.message ?? e); ran = false; return 1; });
    if (ran) { try { beat(); } catch {} }
    const failing = passing + learning;
    if (failing === 0) { try { healthy(); } catch {} }
    else if (failing !== last) console.error(new Date().toISOString(), `${failing} step(s) failing`);
    last = failing;
    // finished rounds are not urgent: every ten passes
    if (n % 10 === 0) {
      const clearing = await keeper.clearUp().catch((e) => { console.error("clear-up failed:", e?.message ?? e); return 1; });
      if (clearing) console.error(new Date().toISOString(), `clear-up: ${clearing} round(s) failing`);
    }
    if (n + 1 < passes) await sleep(interval);
  }
}

export async function main(argv = process.argv.slice(2)) {
  let mode;
  try { mode = parseArgs(argv); } catch (e) { console.error(e.message); process.exitCode = 2; return; }
  // Reads and sends go through RPC_URL; confirmations subscribe over a
  // websocket, which an HTTP proxy cannot carry, so that stays on the public
  // endpoint.
  // Each endpoint has one 429 gate (rpcgate.mjs), shared by the passes and the odds bot.
  const connection = new Connection(RPC_URL, { commitment: "confirmed", wsEndpoint: process.env.WS_URL ?? "wss://api.devnet.solana.com/", fetch: rateGate({ name: "rpc" }) });
  // Scanning for markets needs getProgramAccounts, which keyed free tiers refuse;
  // the public endpoint serves it fine at one scan per pass.
  const scanner = new Connection(process.env.SCAN_RPC_URL ?? "https://api.devnet.solana.com", { commitment: "confirmed", fetch: rateGate({ name: "scan rpc" }) });
  const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(KEYPAIR, "utf8"))));
  // Round notes to Telegram when the box has keys (~/stook-alerts.env).
  const { TG_BOT_TOKEN: tg, TG_CHAT_ID: chat } = process.env;
  // Each note also goes, time-stamped, to EVENTS_FILE, which the box's daily
  // report counts.
  const events = process.env.EVENTS_FILE ?? `${homedir()}/stook-events.log`;
  const notify = mode.plan ? undefined : async (text) => {
    try { appendFileSync(events, `${new Date().toISOString()} ${text.split("\n")[0]}\n`); } catch {}
    if (tg && chat) await fetch(`https://api.telegram.org/bot${tg}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }), signal: AbortSignal.timeout(10_000) });
  };
  const fromHistory = (process.env.LEARN_SOURCE ?? (ORACLE_SOURCE === "push" ? "history" : ORACLE_SOURCE)) === "history";
  // History wants getSignaturesForAddress and getTransaction, which the
  // ledger's RPC already serves on the box.
  const past = fromHistory ? { history: historyPrices(historyConnection(process.env.HISTORY_RPC_URL ?? process.env.LEDGER_RPC_URL ?? RPC_URL)) } : {};
  // Pool-fed anchors answer from their pool, whatever the Pyth source.
  const pools = poolPrices(connection);
  const gecko = geckoPrices(connection);
  const prices = ORACLE_SOURCE === "push" ? pushPrices(connection) : hermes;
  const rush = parseRushSeries(process.env.RUSH_SERIES ?? "");
  const rushHours = rushHoursFrom(process.env);
  const keeper = createKeeper({
    connection, scanner, payer, plan: mode.plan, notify, ...chainSenders(connection, payer),
    gates: gateBook({ write: mode.plan ? () => {} : (json) => writeFileSync(GATES_FILE, json) }), hermes: geckoRouted(gecko, routed(pools, prices)), history: geckoRouted(gecko, routed(pools, past.history ?? prices)),
    rush, rushDeposit: Number(process.env.RUSH_DEPOSIT ?? RUSH_DEPOSIT_DEFAULT), rushHouse: parseRushHouse(process.env.RUSH_HOUSE), rushHours, priority: PRIORITY,
    prefetch: (feedHex, ats) => (gecko.isPosted(feedHex) ? gecko.prefetch(feedHex, ats) : 0),
    comboCrank: process.env.COMBO_CRANK ?? "1",
  });
  if (rush.size) console.log("15-minute rounds:", [...rush].map((k) => k.slice(0, 8)).join(", "), parseRushHouse(process.env.RUSH_HOUSE) ? "· funded from each series' pot (1% a round)" : `· deposit ${process.env.RUSH_DEPOSIT ?? RUSH_DEPOSIT_DEFAULT} per round`);
  for (const [k, h] of rushHours) console.log(`15-minute rounds of ${k}: only ${h.text} New York, on NYSE trading days`);
  console.log(new Date().toISOString(), "oracle:", ORACLE_SOURCE === "push" ? "Pyth push feeds on chain" : `Hermes at ${HERMES}`, "· past closes:", fromHistory ? "chain history" : "the same");

  if (mode.watch) {
    // The odds bot (src/odds.mjs): off unless ODDS=1. Its own timer and wallet; its errors never count here.
    const odds = startOdds({ connection, scanner, payer, sdk: stook, gecko, pools, push: pushPrices(connection), priority: PRIORITY, programId: SOOTH_CORE_PROGRAM_ID, rounds: keeper.rounds, mainnet: FULL });
    // The watchdog reads the health file's age; its text is the day's counts.
    await watch(keeper, { interval: INTERVAL, beat: () => writeFileSync(HEARTBEAT, String(Date.now())), healthy: () => writeFileSync(HEALTH, `${Date.now()}\n${keeper.line()}${odds ? ` · ${odds.line()}` : ""}\n`) });
  } else {
    if (mode.learn) await keeper.learn();
    await keeper.pass();
    if (mode.clearUp) await keeper.clearUp();
  }
}

const entry = process.argv[1] ? (() => { try { return pathToFileURL(realpathSync(process.argv[1])).href; } catch { return null; } })() : null;
if (entry === import.meta.url) await main();
