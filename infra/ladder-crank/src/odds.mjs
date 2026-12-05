// The odds bot: the house trades its own rounds toward fair odds.
//
// Every 15 to 30 s (random), it looks at the open rounds of ODDS_SERIES. It
// works out fair odds for each band from the live price (a lognormal with the
// series' learned variance, `fairOdds` in infra/sim/src/arb.mjs), picks the
// rounds whose crowd odds are furthest from fair, reads the first fresh, and
// makes at most one small trade (when that round has none worth making, it
// tries the next, up to ODDS_TRY_ROUNDS): it sells a held line the crowd prices too high, else
// it buys the band the crowd prices too low. It trades only when the gain at
// fair odds beats the trade fee, the coin's transfer fee and a margin, and
// only inside its budgets. Its trades come from its own wallet (ODDS_KEYPAIR),
// which the ledger lists as an operator.
//
// It runs beside the keeper's passes, on its own timer. Its errors are logged
// and counted in its own line. They never count toward the keeper's failing
// steps or its watchdog.
//
// Every 10 ticks it collects its winning lines in settled rounds. The
// keeper's clear-up sweeps the losing ones.
//
// RPC per tick: one price read (CoinGecko is cached 20 s), one read of the
// chosen round, at most one send. The list of rounds comes from the keeper's
// last pass when it is under 5 minutes old, else from the bot's own scan
// (at most one every 5 minutes). At startup one scan finds the wallet's lines.
//
// A send that throws may still have landed. Its spend is booked before the
// send (the round's, the day's, the balance), and the trade is kept as
// `pending`. Before the bot trades that round again, it reads the line from
// the chain: if the shares moved, the trade is booked as sent; if not, the
// spend is given back.
//
// ENV (all optional except ODDS=1 and ODDS_SERIES to turn it on)
//   ODDS=1                  turn the bot on (off by default)
//   ODDS_KEYPAIR            its wallet, a JSON keypair file (default ~/.config/solana/stook-odds.json)
//   ODDS_SERIES             series keys (comma separated) whose rounds it trades
//   ODDS_STATE              its state file (default ~/stook-odds-state.json)
//   ODDS_MARGIN             0.02: the edge over fees a band needs before it trades
//   ODDS_DEPTH_FRAC         0.02: the most one trade spends, as a share of the round's depth now
//   ODDS_MAX_ROUND          200: the most it has out in one round, whole tokens (buys less sales)
//   ODDS_MAX_DAY            2000: the most it has out in a UTC day, whole tokens (each coin):
//                           what it spent that day less what came back (sales and payouts)
//   ODDS_MAX_TRADES_DAY     600: trades per UTC day
//   ODDS_TRY_ROUNDS         3: rounds it reads in one tick before it gives up
//   ODDS_MIN_EDGE_FRAC      0.005: the least gain at fair odds, as a share of the trade
//   ODDS_MIN_EDGE_TOKENS    0.02: the least gain at fair odds, whole tokens
//   ODDS_STOP_SECS          90: no trades this close to a short round's lock
//   ODDS_STOP_SECS_DAILY    1800: the same for a daily round
//   ODDS_MAX_PRICE_AGE      90: seconds; an older price is skipped
//   ODDS_SOL_DAY            0.02: SOL spent on fees in a UTC day before it stops for the day
//   ODDS_MIN_SOL            0.05: below this SOL in the wallet it stops trading
//   ODDS_LINES_ROUND        4: separate lines it may hold in one round (each locks rent)
//   ODDS_TICK_MIN_SECS      15, ODDS_TICK_MAX_SECS 30: the timer
//
// Devnet only: on mainnet (FULL_VERIFICATION=1) the bot stays off.

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { Keypair as Keys, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { buyBelow, crowdOdds, fairOdds, planArbBuy, planArbSell, sellAbove } from "../../sim/src/arb.mjs";
import { txFee } from "./rush.mjs";

const num = (v, d) => (v === undefined || v === "" ? d : Number(v));

/** The bot's settings from the environment. Off unless ODDS=1 and ODDS_SERIES names a series. */
export function oddsConfig(env = process.env) {
  const series = new Set((env.ODDS_SERIES ?? "").split(/[\s,]+/).filter(Boolean).map((k) => new PublicKey(k).toBase58()));
  const cfg = {
    on: env.ODDS === "1" && series.size > 0,
    keypair: env.ODDS_KEYPAIR || `${homedir()}/.config/solana/stook-odds.json`,
    statePath: env.ODDS_STATE || `${homedir()}/stook-odds-state.json`,
    series,
    margin: num(env.ODDS_MARGIN, 0.02),
    depthFrac: num(env.ODDS_DEPTH_FRAC, 0.02),
    maxRound: num(env.ODDS_MAX_ROUND, 200),
    maxDay: num(env.ODDS_MAX_DAY, 2000),
    maxTradesDay: num(env.ODDS_MAX_TRADES_DAY, 600),
    tryRounds: num(env.ODDS_TRY_ROUNDS, 3),
    minEdgeFrac: num(env.ODDS_MIN_EDGE_FRAC, 0.005),
    minEdgeTokens: num(env.ODDS_MIN_EDGE_TOKENS, 0.02),
    stopSecs: num(env.ODDS_STOP_SECS, 90),
    stopSecsDaily: num(env.ODDS_STOP_SECS_DAILY, 1800),
    maxPriceAge: num(env.ODDS_MAX_PRICE_AGE, 90),
    solDay: num(env.ODDS_SOL_DAY, 0.02),
    minSol: num(env.ODDS_MIN_SOL, 0.05),
    linesPerRound: num(env.ODDS_LINES_ROUND, 4),
    tickMinSecs: num(env.ODDS_TICK_MIN_SECS, 15),
    tickMaxSecs: num(env.ODDS_TICK_MAX_SECS, 30),
    // Fixed: the fair spread's floor, how often it collects, a band's least fair odds.
    minFairSecs: 60,
    collectEvery: 10,
    minFair: 0.005,
    maxWidth: 3,
  };
  for (const k of ["margin", "depthFrac", "maxRound", "maxDay", "maxTradesDay", "tryRounds", "minEdgeFrac", "minEdgeTokens", "stopSecs", "stopSecsDaily", "maxPriceAge", "solDay", "minSol", "linesPerRound", "tickMinSecs", "tickMaxSecs"]) {
    if (!Number.isFinite(cfg[k]) || cfg[k] < 0) throw new Error(`odds: ${k} must be a number 0 or more`);
  }
  if (cfg.tickMaxSecs < cfg.tickMinSecs) throw new Error("odds: ODDS_TICK_MAX_SECS is under ODDS_TICK_MIN_SECS");
  return cfg;
}

// ── pure parts ───────────────────────────────────────────────────────────────

/** Whole tokens (a decimal number) in base units. */
export const units = (tokens, decimals) => (BigInt(Math.round(Number(tokens) * 1e6)) * 10n ** BigInt(decimals)) / 1_000_000n;
const min = (...xs) => xs.reduce((a, b) => (b < a ? b : a));
const pos = (x) => (x > 0n ? x : 0n);

/** The wait before the next tick, ms: random in [min, max] seconds, doubled for each error in a row (at most 5 minutes). */
export function nextDelay(rng, cfg, errorsInRow = 0) {
  const base = (cfg.tickMinSecs + rng() * (cfg.tickMaxSecs - cfg.tickMinSecs)) * 1000;
  return Math.min(base * 2 ** Math.min(errorsInRow, 4), Math.max(300_000, cfg.tickMaxSecs * 1000));
}

/** How close to the lock the bot stops: short series (`thinsFor`) and daily ones differ. */
export const stopSecsFor = (sdk, periodSecs, cfg) => (sdk.thinsFor(Number(periodSecs ?? 0)) ? cfg.stopSecs : cfg.stopSecsDaily);

/** Is this round one the bot may trade now? Not while its series has no learned variance (warming up, or restarted by a jump): fair odds would then put all the chance on one band. */
export function tradeable(sdk, l, s, now, cfg) {
  if (!l || !s || l.status !== "open") return false;
  if (!sdk.warmedUp(s)) return false;
  if (!(l.p0 > 0n) || !(l.b > 0n)) return false;
  return now < l.locksAt - BigInt(stopSecsFor(sdk, s.periodSecs, cfg)) && now >= l.opensAt;
}

/**
 * How far a round's crowd is from fair, counting only what the bot can act
 * on: bands the crowd prices under fair (it may buy them, when `canBuy`),
 * and bands of its own lines the crowd prices over fair (it may sell them).
 * The largest |log(crowd / fair)| over bands with some fair odds, counting
 * only bands under `buyBelow` (or a held one over `sellAbove`) times fair.
 * `held[i]` is true when the bot holds a line over band i.
 */
export function mispricing(fair, crowd, minFair = 0.005, { held = null, canBuy = true, buyBelow = 1, sellAbove = 1 } = {}) {
  let worst = 0;
  for (let i = 0; i < fair.length; i++) {
    if (!(fair[i] >= minFair) || !(crowd[i] > 0)) continue;
    const under = crowd[i] < fair[i];
    if (under ? !canBuy : !held?.[i]) continue;
    // Only a band past the fees and the margin can be traded.
    if (under ? crowd[i] >= fair[i] * buyBelow : crowd[i] <= fair[i] * sellAbove) continue;
    worst = Math.max(worst, Math.abs(Math.log(crowd[i] / fair[i])));
  }
  return worst;
}

/** The round's depth now in base units: its deposits, thinned as its depth is (`depthAt`). */
export function depthNow(sdk, l, now) {
  if (!(l.b > 0n)) return 0n;
  return (l.depositTotal * sdk.depthAt(l, now)) / l.b;
}

/**
 * The most this trade may spend, base units: the smallest of `depthFrac` of
 * the depth now, what is left of the round's limit and of the day's, and 98%
 * of the wallet's balance.
 */
export function budgetFor(sdk, l, now, { cfg, spentRound, spentDay, balance }) {
  const frac = BigInt(Math.round(cfg.depthFrac * 10_000));
  return pos(min(
    (depthNow(sdk, l, now) * frac) / 10_000n,
    units(cfg.maxRound, l.decimals) - spentRound,
    units(cfg.maxDay, l.decimals) - spentDay,
    (balance * 98n) / 100n,
  ));
}

/**
 * What the bot has out in a coin today, base units: what it spent less what
 * came back (sales and payouts), never under 0. A bot that sells and collects
 * keeps trading; one that only loses stops at ODDS_MAX_DAY.
 */
export const dayOut = (t, mint) => pos((t.spent[mint] ?? 0n) - (t.back[mint] ?? 0n));

/** A plan's gain at fair odds, base units: what the shares are worth less what they cost (a buy), or what the sale pays less their worth. */
export const edgeOf = (p) => (p.side === "buy" ? p.worth - p.pays : p.gets - p.worth);

/** The least gain a trade must show: `minEdgeFrac` of its size, and at least `minEdgeTokens`. */
export function minEdge(p, decimals, cfg) {
  const size = p.side === "buy" ? p.pays : p.gets;
  const frac = (size * BigInt(Math.round(cfg.minEdgeFrac * 1e6))) / 1_000_000n;
  const floor = units(cfg.minEdgeTokens, decimals);
  return frac > floor ? frac : floor;
}

/**
 * The one trade for a round, or why none: sell a held line the crowd prices
 * too high first, else buy the band it prices too low. Each must gain at
 * fair odds at least `minEdge`. `held` is [{ shape, shares }].
 */
export function planTrade(sdk, l, fair, { now, feeBps, transferFee, held, budget, cfg, allow = () => true }) {
  const at = now + 10n; // priced at the clock it will land at
  const sell = held.length ? planArbSell(l, fair, { feeBps, transferFee, held, margin: cfg.margin, now: at }) : null;
  const buy = sell ? null : budget > 0n ? planArbBuy(l, fair, { feeBps, transferFee, budget, margin: cfg.margin, minFair: cfg.minFair, maxWidth: cfg.maxWidth, allow, now: at }) : null;
  const p = sell ?? buy;
  if (!p) return { why: budget > 0n || held.length ? "no band far enough from fair" : "no budget" };
  const edge = edgeOf(p), need = minEdge(p, l.decimals, cfg);
  if (edge < need) return { why: `edge ${edge} under ${need}`, under: p };
  return { plan: { ...p, edge } };
}

// ── state ────────────────────────────────────────────────────────────────────

const today = (ms) => new Date(ms).toISOString().slice(0, 10);
const freshDay = (day) => ({ day, trades: 0, errors: 0, solLamports: 0n, spent: {}, back: {}, realized: {} });

/** A new state: today's counts, the lines held, the spend per round. */
export const emptyState = (ms) => ({ v: 1, today: freshDay(today(ms)), lines: {}, rounds: {}, mints: {} });

/** BigInts kept as `{ $n: "…" }` in the file. */
const toJson = (x) => JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? { $n: v.toString() } : v), 1);
const fromJson = (t) => JSON.parse(t, (_k, v) => (v && typeof v === "object" && typeof v.$n === "string" && Object.keys(v).length === 1 ? BigInt(v.$n) : v));

/** The state file: read at start, written after every change (to a temporary file, then renamed). */
export function fileStore(path) {
  return {
    load() { try { return fromJson(readFileSync(path, "utf8")); } catch { return null; } },
    save(state) { writeFileSync(`${path}.tmp`, toJson(state)); renameSync(`${path}.tmp`, path); },
  };
}
/** A store in memory (tests). */
export function memoryStore(init = null) {
  let text = init ? toJson(init) : null;
  return { load: () => (text ? fromJson(text) : null), save: (s) => { text = toJson(s); } };
}

const lineKey = (ladder, shape) => `${ladder}:${shape.lo}:${shape.hi}:${shape.h}`;
const add = (map, k, v) => { map[k] = (map[k] ?? 0n) + v; };

// ── the bot ──────────────────────────────────────────────────────────────────

/** Is this error a rate limit (429) or a busy node? Those back off like any error, and are named in the log. */
export const isRateLimit = (e) => /\b429\b|Too Many Requests|rate limit/i.test(String(e?.message ?? e));

/**
 * The bot. `connection` reads and sends; `scanner` serves getProgramAccounts;
 * `wallet` signs; `prices(feedHex)` gives `{ price, expo, publishTime }` or
 * null; `rounds()` the keeper's last scan (`[{ pubkey, ladder }]`), or null to
 * scan itself; `send(tx)` signs and sends; `store` keeps the state; `clock()`
 * is ms.
 */
export function createOdds({
  connection, scanner = connection, wallet, sdk, prices, rounds = null, cfg,
  clock = () => Date.now(), send, store = memoryStore(), log = console.log, rng = Math.random, priority = 0, programId,
}) {
  const me = wallet.publicKey;
  let state = store.load() ?? emptyState(clock());
  const nowSecs = () => BigInt(Math.floor(clock() / 1000));
  const save = () => { try { store.save(state); } catch (e) { log("odds: state not saved:", e?.message ?? e); } };
  const rollDay = () => {
    const d = today(clock());
    if (state.today.day !== d) { state.today = freshDay(d); save(); }
    return state.today;
  };

  // Caches: series (variance and period) 5 minutes, coins 10 minutes, the own scan 5 minutes.
  const seriesCache = new Map(), coinCache = new Map();
  let scanned = { at: -Infinity, list: [] };
  const seriesOf = async (key) => {
    const k = key.toBase58(), hit = seriesCache.get(k);
    if (hit && hit.until > clock()) return hit.v;
    const a = await connection.getAccountInfo(key);
    const v = a ? sdk.decodeSeries(a.data) : null;
    seriesCache.set(k, { v, until: clock() + 300_000 });
    return v;
  };
  const coinOf = async (mint) => {
    const k = mint.toBase58(), hit = coinCache.get(k);
    if (hit && hit.until > clock()) return hit;
    const a = await connection.getAccountInfo(mint);
    if (!a) throw new Error("quote mint not found");
    const epoch = await Promise.resolve(connection.getEpochInfo?.()).then((e) => (e ? BigInt(e.epoch) : undefined)).catch(() => undefined);
    const report = sdk.classifyMint(new Uint8Array(a.data), epoch);
    const c = { tokenProgram: a.owner, decimals: a.data[44], transferFee: report.transferFee, until: clock() + 600_000 };
    c.ata = getAssociatedTokenAddressSync(mint, me, false, c.tokenProgram);
    coinCache.set(k, c);
    state.mints[k] = { decimals: c.decimals };
    return c;
  };
  async function openRounds() {
    const fromKeeper = rounds?.();
    if (fromKeeper?.length) return fromKeeper;
    if (clock() - scanned.at < 300_000) return scanned.list;
    const list = await scanner.getProgramAccounts(programId, { filters: sdk.ladderFilters("open") });
    scanned = { at: clock(), list: list.map((a) => ({ pubkey: a.pubkey, ladder: sdk.decodeLadder(a.account.data) })) };
    return scanned.list;
  }

  // Balances: read at start and at each collect, then kept up to date from the trades.
  const balances = { sol: null, tokens: {} };
  async function readBalances() {
    const sol = BigInt(await connection.getBalance(me)), tokens = {};
    for (const series of cfg.series) {
      const s = await seriesOf(new PublicKey(series));
      if (!s) continue;
      const c = await coinOf(s.quoteMint);
      // No token account yet: nothing to spend in that coin.
      const b = await connection.getTokenAccountBalance(c.ata).catch(() => null);
      tokens[s.quoteMint.toBase58()] = b ? BigInt(b.value.amount) : 0n;
    }
    // All or nothing: a read that fails halfway changes nothing.
    balances.sol = sol;
    balances.tokens = tokens;
  }

  // Rounds whose last send failed without a clear answer: their lines are read
  // from the chain before the bot trades them again, so a send that did land
  // is never sent twice.
  const unsure = new Set();
  let ticks = 0, errorsInRow = 0, busy = false, lastWhy = "";
  const say = (why) => { if (why !== lastWhy) { lastWhy = why; log(`odds: ${why}`); } };

  /** Startup: one scan for the wallet's lines, merged with the state file's (the file keeps each line's cost). */
  async function init() {
    const [disc] = sdk.positionFilters(me);
    const found = await scanner.getProgramAccounts(programId, { filters: [disc, { memcmp: { offset: 40, bytes: me.toBase58() } }] });
    const seen = new Set();
    for (const { account } of found) {
      const p = sdk.decodeLadderPosition(account.data);
      if (p.shares <= 0n) continue;
      const k = lineKey(p.ladder.toBase58(), p.shape);
      seen.add(k);
      const old = state.lines[k];
      state.lines[k] = { ladder: p.ladder.toBase58(), shape: p.shape, shares: p.shares, cost: old?.cost ?? p.netPaid, mint: old?.mint ?? null, settlesAt: old?.settlesAt ?? 0n, fair: old?.fair ?? null };
    }
    // A line in the file but not on chain: redeemed or swept while the bot was
    // down. Not one a pending trade touches: `resync` books that one.
    const pendingLines = new Set(Object.entries(state.pending ?? {}).map(([r, p]) => lineKey(r, p.shape)));
    for (const k of Object.keys(state.lines)) if (!seen.has(k) && !pendingLines.has(k)) delete state.lines[k];
    // A trade whose send had no clear answer before the restart: checked before its round trades again.
    for (const r of Object.keys(state.pending ?? {})) unsure.add(r);
    save();
    await readBalances().catch((e) => log("odds: balances not read:", e?.message ?? e));
    log(`odds: ${Object.keys(state.lines).length} open line(s) from the chain; series ${[...cfg.series].map((k) => k.slice(0, 8)).join(", ")}`);
  }

  /**
   * Read a round's lines from the chain again (after an unsure send). The
   * pending trade is judged first: its line's shares moved from `before`, so
   * it landed and is booked as a sent trade; else its reserved spend is
   * given back.
   */
  async function resync(ladderKey) {
    const sharesOn = async (shape) => {
      const a = await connection.getAccountInfo(sdk.deriveLadderPosition(new PublicKey(ladderKey), me, shape));
      const p = a ? sdk.decodeLadderPosition(a.data) : null;
      return p && p.shares > 0n ? p.shares : 0n;
    };
    const pend = state.pending?.[ladderKey];
    if (pend) {
      const k = lineKey(ladderKey, pend.shape);
      const now = await sharesOn(pend.shape);
      const t = rollDay();
      if (now !== pend.before) {
        bookSent(t, pend, k, ladderKey);
        log(`odds: an unsure ${pend.side} in ${ladderKey.slice(0, 8)} did land; booked`);
      } else if (pend.side === "buy") {
        unreserve(t, pend, ladderKey);
      }
      delete state.pending[ladderKey];
    }
    for (const [k, line] of Object.entries(state.lines)) {
      if (line.ladder !== ladderKey) continue;
      const shares = await sharesOn(line.shape);
      if (shares <= 0n) delete state.lines[k];
      else line.shares = shares;
    }
    unsure.delete(ladderKey);
    save();
  }

  /** Book a buy's spend before its send: the day's, the round's, the balance. */
  function reserve(t, pend, roundKey) {
    add(t.spent, pend.mint, pend.pays);
    (state.rounds[roundKey] ??= { spent: 0n, settlesAt: pend.settlesAt }).spent += pend.pays;
    balances.tokens[pend.mint] = pos((balances.tokens[pend.mint] ?? 0n) - pend.pays);
  }
  /** Give a reserved spend back: the buy did not land. The day's part only if it is still that day. */
  function unreserve(t, pend, roundKey) {
    if (pend.day === t.day) add(t.spent, pend.mint, -pend.pays);
    const r = state.rounds[roundKey];
    if (r) r.spent = pos(r.spent - pend.pays);
    balances.tokens[pend.mint] = (balances.tokens[pend.mint] ?? 0n) + pend.pays;
  }
  /** Book a trade that landed (its buy spend was reserved before the send). */
  function bookSent(t, pend, lk, roundKey) {
    t.trades++;
    if (pend.side === "buy") {
      const line = (state.lines[lk] ??= { ladder: roundKey, shape: pend.shape, shares: 0n, cost: 0n, mint: pend.mint, settlesAt: pend.settlesAt, fair: null });
      line.shares += pend.shares; line.cost += pend.pays; line.mint = pend.mint; line.settlesAt = pend.settlesAt;
    } else {
      const line = state.lines[lk];
      const part = line && line.shares > 0n ? (line.cost * pend.shares) / line.shares : 0n;
      if (line) { line.shares -= pend.shares; line.cost -= part; if (line.shares <= 0n) delete state.lines[lk]; }
      add(t.back, pend.mint, pend.gets);
      add(t.realized, pend.mint, pend.gets - part);
      // A sale frees room in the round's limit: the bot can follow the price.
      const r = state.rounds[roundKey];
      if (r) r.spent = pos(r.spent - pend.gets);
      balances.tokens[pend.mint] = (balances.tokens[pend.mint] ?? 0n) + pend.gets;
    }
  }

  /** Why the bot is not trading today, or null. */
  function stopped() {
    const t = rollDay();
    if (t.trades >= cfg.maxTradesDay) return `stopped for the day: ${t.trades} trades`;
    if (t.solLamports >= BigInt(Math.round(cfg.solDay * 1e9))) return `stopped for the day: ${(Number(t.solLamports) / 1e9).toFixed(4)} SOL spent`;
    if (balances.sol !== null && balances.sol < BigInt(Math.round(cfg.minSol * 1e9))) return `stopped: the wallet holds ${(Number(balances.sol) / 1e9).toFixed(4)} SOL, under ${cfg.minSol}`;
    return null;
  }

  /**
   * One tick: at most one trade. Returns what it did: `{ traded }`, `{ skip }`
   * or `{ error }`. Never throws.
   */
  async function tick() {
    if (busy) return { skip: "the last tick is still running" };
    busy = true;
    try {
      ticks++;
      if (ticks % cfg.collectEvery === 0) await collect();
      const r = await tradeOnce();
      errorsInRow = 0;
      if (r.skip) say(r.skip);
      return r;
    } catch (e) {
      errorsInRow++;
      rollDay().errors++;
      save();
      log(`odds: tick failed${isRateLimit(e) ? " (rate limited, backing off)" : ""}:`, e?.message ?? e);
      return { error: e?.message ?? String(e) };
    } finally { busy = false; }
  }

  async function tradeOnce() {
    // Balances not read yet (the startup read failed): read them now.
    if (balances.sol === null) await readBalances();
    // Sends with no clear answer: settled first, in every round, so a buy that
    // did not land gives its spend back even when its round is not picked again.
    for (const k of [...unsure].slice(0, 4)) await resync(k);
    const halt = stopped();
    if (halt) return { skip: halt };
    const now = nowSecs();
    // Rank the rounds on the last scan: each one's crowd against fair.
    const all = (await openRounds()).filter(({ ladder }) => cfg.series.has(ladder.series.toBase58()));
    const livePrice = new Map();
    const liveOf = async (l) => {
      const feed = Buffer.from(l.feedId).toString("hex");
      if (!livePrice.has(feed)) livePrice.set(feed, await prices(feed));
      return livePrice.get(feed);
    };
    let stale = 0;
    const ranked = [];
    const dayLeft = (mint, decimals) => units(cfg.maxDay, decimals) - dayOut(rollDay(), mint) > 0n;
    for (const { pubkey, ladder: l } of all) {
      const s = await seriesOf(l.series);
      if (!tradeable(sdk, l, s, now, cfg)) continue;
      const rk = pubkey.toBase58();
      const lines = Object.values(state.lines).filter((x) => x.ladder === rk);
      // Buying is possible only with room in the round's and the day's limits.
      const canBuy = (state.rounds[rk]?.spent ?? 0n) < units(cfg.maxRound, l.decimals) && dayLeft(l.quoteMint.toBase58(), l.decimals);
      if (!canBuy && !lines.length) continue;
      const live = await liveOf(l);
      if (!live || now - BigInt(live.publishTime) > BigInt(cfg.maxPriceAge)) { stale++; continue; }
      const fair = fairOdds(l, live, sdk.seriesVariance(s), Number(l.settlesAt - now), cfg.minFairSecs);
      if (!fair) continue;
      const held = fair.map((_, i) => lines.some((x) => sdk.level(x.shape, i) > 0));
      // Only bands past the fee now and the margin count (the coin's transfer fee is left to the plan).
      const fee = sdk.feeBpsAt(l, now) / 10_000;
      const score = mispricing(fair, crowdOdds(l.curve), cfg.minFair, { held, canBuy, buyBelow: buyBelow(fee, cfg.margin), sellAbove: sellAbove(fee, cfg.margin) });
      if (score > 0) ranked.push({ pubkey, s, live, score });
    }
    if (!ranked.length) return { skip: stale ? `no fresh price (older than ${cfg.maxPriceAge}s)` : "no round to trade" };
    ranked.sort((a, b) => b.score - a.score);

    // The best rounds in turn, each read fresh, until one has a trade worth making.
    let why = "no round to trade";
    for (const best of ranked.slice(0, Math.max(1, cfg.tryRounds))) {
      const r = await tradeRound(best, now);
      if (!r.skip) return r;
      why = r.skip;
    }
    return { skip: why };
  }

  /** One round of the ranking, read fresh: its one trade, or why none. */
  async function tradeRound(best, now) {
    // The chosen round, read fresh. A round it cannot read, it does not trade.
    const key = best.pubkey.toBase58();
    if (unsure.has(key)) await resync(key);
    const a = await connection.getAccountInfo(best.pubkey);
    let l;
    try { l = a ? sdk.decodeLadder(a.data) : null; } catch { l = null; }
    if (!l) return { skip: `round ${key.slice(0, 8)} not readable` };
    if (!tradeable(sdk, l, best.s, now, cfg)) return { skip: `round ${key.slice(0, 8)} not tradeable now` };
    const fair = fairOdds(l, best.live, sdk.seriesVariance(best.s), Number(l.settlesAt - now), cfg.minFairSecs);
    if (!fair) return { skip: "no fair odds" };
    const c = await coinOf(l.quoteMint);
    const mint = l.quoteMint.toBase58();
    const feeBps = sdk.feeBpsAt(l, now + 10n);
    const mine = Object.values(state.lines).filter((x) => x.ladder === key);
    const held = mine.map((x) => ({ shape: x.shape, shares: x.shares }));
    const t = rollDay();
    const budget = budgetFor(sdk, l, now, { cfg, spentRound: state.rounds[key]?.spent ?? 0n, spentDay: dayOut(t, mint), balance: balances.tokens[mint] ?? 0n });
    const allow = (shape) => mine.some((x) => lineKey(key, x.shape) === lineKey(key, shape)) || mine.length < cfg.linesPerRound;
    const { plan, why } = planTrade(sdk, l, fair, { now, feeBps, transferFee: c.transferFee, held, budget, cfg, allow });
    // Each line's value at fair odds, for the health line.
    for (const x of mine) x.fair = sdk.netOf(BigInt(Math.floor(fair.reduce((acc, p, i) => acc + p * sdk.level(x.shape, i), 0) * Number(x.shares))), c.transferFee);
    if (!plan) return { skip: `${key.slice(0, 8)}: ${why}` };

    const refs = sdk.ladderRefs(best.pubkey, l, c.tokenProgram);
    const shares = plan.side === "buy" ? plan.shares : -plan.shares;
    const limit = plan.side === "buy" ? sdk.maxGrossFor(plan.q.total, [c.transferFee], 0n) : sdk.minNetOf(plan.q.total, [c.transferFee], 0n);
    const ix = sdk.tradeLadderIx(refs, { user: me, userToken: c.ata, shape: plan.shape, shares, limit });
    const tx = new Transaction().add(...sdk.withHeap([ix], sdk.tradeComputeUnits(plan.shape), priority));
    const lk = lineKey(key, plan.shape);
    // The trade is kept until its send has a clear answer, and a buy's spend
    // is booked now: a send that throws but lands still counts in the limits.
    const pend = {
      side: plan.side, shape: plan.shape, mint, settlesAt: l.settlesAt, day: t.day, shares: plan.shares,
      pays: plan.side === "buy" ? plan.pays : 0n, gets: plan.side === "sell" ? plan.gets : 0n, before: state.lines[lk]?.shares ?? 0n,
    };
    (state.pending ??= {})[key] = pend;
    if (pend.side === "buy") reserve(t, pend, key);
    save();
    let sig;
    try {
      sig = await send(tx);
    } catch (e) {
      // It may have landed: read the line from the chain before trading this round again.
      unsure.add(key);
      t.solLamports += 5_000n;
      save();
      throw e;
    }
    delete state.pending[key];
    t.solLamports += txFee(tx);
    bookSent(t, pend, lk, key);
    save();
    const size = plan.side === "buy" ? plan.pays : plan.gets;
    log(`odds: ${plan.side} ${key.slice(0, 8)} bands ${plan.shape.lo}-${plan.shape.hi}, ${fmt(size, c.decimals)} (edge ${fmt(plan.edge, c.decimals)}, crowd/fair ${plan.ratio.toFixed(3)})`, sig);
    return { traded: { side: plan.side, round: key, shape: plan.shape, shares: plan.shares, size, edge: plan.edge, sig } };
  }

  /**
   * Collect the bot's lines in finished rounds: a winner is redeemed, a loser
   * dropped (the keeper sweeps it). At most four sends. Also reads the
   * balances again. Throws on a failed read or send (the tick counts it).
   */
  async function collect() {
    await readBalances();
    const now = nowSecs();
    let sends = 0;
    const t = rollDay();
    // Spend per round is kept until the round is over.
    for (const [k, r] of Object.entries(state.rounds)) if (r.settlesAt < now) delete state.rounds[k];
    for (const [k, line] of Object.entries(state.lines)) {
      if (sends >= 4) break;
      if (line.settlesAt && line.settlesAt > now) continue;
      const ladderKey = new PublicKey(line.ladder);
      const a = await connection.getAccountInfo(ladderKey);
      const l = a ? sdk.decodeLadder(a.data) : null;
      const mint = line.mint ?? l?.quoteMint.toBase58();
      if (l && l.status !== "settled" && l.status !== "void") { line.settlesAt = l.settlesAt; continue; }
      const pa = l ? await connection.getAccountInfo(sdk.deriveLadderPosition(ladderKey, me, line.shape)) : null;
      const p = pa ? sdk.decodeLadderPosition(pa.data) : null;
      const owed = l && p ? sdk.owedTo(l, p) : 0n;
      if (owed > 0n) {
        const c = await coinOf(l.quoteMint);
        const tx = new Transaction().add(...sdk.withHeap([sdk.redeemLadderIx(sdk.ladderRefs(ladderKey, l, c.tokenProgram), me, c.ata, line.shape)], sdk.REDEEM_COMPUTE_UNITS, priority));
        sends++;
        const sig = await send(tx);
        t.solLamports += txFee(tx);
        const got = sdk.netOf(owed, c.transferFee);
        add(t.back, mint, got);
        add(t.realized, mint, got - line.cost);
        balances.tokens[mint] = (balances.tokens[mint] ?? 0n) + got;
        log(`odds: collected ${line.ladder.slice(0, 8)} ${fmt(got, c.decimals)}`, sig);
      } else if (mint) add(t.realized, mint, -line.cost);
      delete state.lines[k];
      save();
    }
    save();
  }

  const fmt = (v, decimals) => (Number(v) / 10 ** decimals).toLocaleString("en-US", { maximumFractionDigits: Number(v) / 10 ** decimals < 10 ? 2 : 0 });
  /** Amounts per coin: one coin plain, more than one by mint prefix. */
  const each = (map) => {
    const ks = Object.keys(map).filter((k) => map[k] !== 0n);
    if (!ks.length) return "0";
    const one = (k) => `${map[k] > 0n ? "" : "-"}${fmt(map[k] > 0n ? map[k] : -map[k], state.mints[k]?.decimals ?? 0)}`;
    return ks.length === 1 ? one(ks[0]) : ks.map((k) => `${k.slice(0, 4)} ${one(k)}`).join(" + ");
  };
  const signed = (map) => { const s = each(map); return s.startsWith("-") || s === "0" ? s : `+${s}`; };

  /** One line for the health file: today's trades, spend and PnL, the open lines, SOL, errors. */
  function line() {
    const t = rollDay();
    const cost = {}, fair = {};
    for (const x of Object.values(state.lines)) { if (!x.mint) continue; add(cost, x.mint, x.cost); add(fair, x.mint, x.fair ?? x.cost); }
    const why = stopped();
    return `odds: ${t.trades} trades, spent ${each(t.spent)}, back ${each(t.back)} (${signed(t.realized)} realized), open ${each(cost)} cost / ${each(fair)} fair, SOL ${(Number(t.solLamports) / 1e9).toFixed(4)}, ${t.errors} errors${why ? `, ${why}` : ""}`;
  }

  /** The timer: a tick, then a random 15 to 30 s wait (longer after errors), until `stop()`. */
  let running = false;
  async function run({ sleep = (ms) => new Promise((r) => setTimeout(r, ms)), ticks: most = Infinity } = {}) {
    running = true;
    try { await init(); } catch (e) { log("odds: startup scan failed (lines will be found as they trade):", e?.message ?? e); }
    for (let n = 0; running && n < most; n++) {
      await tick();
      if (running && n + 1 < most) await sleep(nextDelay(rng, cfg, errorsInRow));
    }
  }

  return { init, tick, collect, line, run, stop: () => { running = false; }, state: () => state, balances };
}

/**
 * The live price of a feed, `{ price, expo, publishTime }`, from where its
 * rounds take theirs: CoinGecko's quote for a `coingecko:` feed, the pool's
 * latest entry for a pool, else Pyth's push feed on chain. Null when there is none.
 */
export function oddsPrices({ gecko, pools, push }) {
  return async (feedHex) => {
    const id = gecko?.coinId?.(feedHex);
    if (id) return gecko.spot(id);
    const parsed = pools && (await pools.isPool(feedHex)) ? (await pools.price(feedHex, 0, true)).parsed : (await push(`/latest`, feedHex)).parsed;
    if (!parsed) return null;
    return { price: BigInt(parsed.price.price), expo: Number(parsed.price.expo), publishTime: Number(parsed.price.publish_time) };
  };
}

/**
 * The keeper's one call (index.mjs `main`, watch mode only): read the
 * settings, load the bot's own wallet, and start its timer in the
 * background. Returns the bot (for its health segment), or null when it is
 * off, on mainnet, or cannot start. Never throws: the keeper runs on without it.
 */
export function startOdds({ connection, scanner, payer, sdk, gecko, pools, push, priority = 0, programId, rounds = null, env = process.env, log = console.log, readKey = (path) => readFileSync(path, "utf8"), Keypair = Keys, send, mainnet = false }) {
  let cfg;
  try { cfg = oddsConfig(env); } catch (e) { log("odds: off,", e.message); return null; }
  if (!cfg.on) return null;
  // Devnet only: on mainnet the house does not trade its own rounds.
  if (mainnet) { log("odds: off, not run on mainnet"); return null; }
  let wallet;
  try { wallet = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readKey(cfg.keypair)))); } catch { log(`odds: off, no wallet at ODDS_KEYPAIR (${cfg.keypair})`); return null; }
  // Its own wallet only: its trades and its PnL stay apart from the keeper's.
  if (payer && wallet.publicKey.equals(payer.publicKey)) { log("odds: off, ODDS_KEYPAIR is the keeper's own wallet"); return null; }
  const odds = createOdds({
    connection, scanner, wallet, sdk, cfg, prices: oddsPrices({ gecko, pools, push }), rounds, priority, programId, log,
    send: send ?? ((tx) => sendAndConfirmTransaction(connection, tx, [wallet])),
    store: fileStore(cfg.statePath),
  });
  log(`odds: on, wallet ${wallet.publicKey.toBase58()}, ${cfg.series.size} series`);
  odds.run().catch((e) => log("odds: stopped:", e?.message ?? e));
  return odds;
}
