#!/usr/bin/env node
// The ledger: every sooth_core transaction read once, turned into rows per
// wallet, and served as a history the app's Yours page shows. Read only: it
// holds no key and sends nothing.
//
// Two loops share one RPC budget: the backfill walks the program's signatures
// newest first down to its first transaction, then stops for good; the poll
// asks every LEDGER_POLL_MS for what is newer than the last signature it
// took, and reads those oldest first. Both cursors are saved, so a restart
// carries on where it left off.
//
// ENV  LEDGER_RPC_URL (https://api.devnet.solana.com)  LEDGER_RPS (3)
//      LEDGER_DIR (~/ledger)  LEDGER_PORT (8792)  LEDGER_HOST (127.0.0.1)
//      LEDGER_POLL_MS (15000)  LEDGER_PROGRAM_ID  LEDGER_STORE (auto|sqlite|jsonl)
//      LEDGER_BACKFILL_MAX (0: all the way; else stop after that many signatures)
//      LEDGER_MINTS / DEVNET_MINTS ({symbol: mint}, see coins.mjs)
//      LEDGER_OPERATORS (our own wallets, see stats.mjs; /stats needs it)
//      LEDGER_USD_URL (https://stookstreet.xyz/usd: dollars per coin, for a
//      line's size class on /lines; "off" to never ask)
//      houses.json in LEDGER_DIR: each house's share value once a day (houses.mjs)
//      COMBO=1 and COMBO_*: the combo bonus on Cone lines, devnet only (combo.mjs).
//      The combo is the one part that sends: from its own wallet, COMBO_KEYPAIR.
//      KEEPER_GATES_FILE (~/ladder-crank.gates.json): the keeper's CoinGecko
//      refusals by gate, served on /gates (gates.mjs).
//      LEDGER_OPENINGS (25): settled rounds whose opening odds are read per
//      pass, every two minutes, for /calibration (opening.mjs); 0 turns it off.

import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROGRAM_ID, parseTransaction } from "./decode.mjs";
import { makeRpc } from "./rpc.mjs";
import { openStore } from "./store.mjs";
import { buildHistory, RESULTS } from "./history.mjs";
import { ALL, SEASON, loadBots, rankBoard, scoreAll, weekOf } from "./board.mjs";
import { buildStats, loadOperators } from "./stats.mjs";
import { coinBook, loadMints } from "./coins.mjs";
import { isPubkey } from "./b58.mjs";
import { hydrate } from "./hydrate.mjs";
import { buildLines, closesOf, LINES_MAX, roundsFor } from "./lines.mjs";
import { openHouses, seriesOf, snapshot } from "./houses.mjs";
import { fillHouseRounds, houseRounds } from "./houseRounds.mjs";
import { makeCombo } from "./combo.mjs";
import { readGates } from "./gates.mjs";
import { fillOpenings } from "./opening.mjs";
import { buildCalibration } from "./calibration.mjs";

const env = process.env;
const cfg = {
  rpcUrl: env.LEDGER_RPC_URL || "https://api.devnet.solana.com",
  rps: Number(env.LEDGER_RPS) > 0 ? Number(env.LEDGER_RPS) : 3,
  dir: env.LEDGER_DIR || join(homedir(), "ledger"),
  port: Number(env.LEDGER_PORT) || 8792,
  host: env.LEDGER_HOST || "127.0.0.1",
  pollMs: Number(env.LEDGER_POLL_MS) || 15_000,
  programId: env.LEDGER_PROGRAM_ID || PROGRAM_ID,
  backfillMax: Number(env.LEDGER_BACKFILL_MAX) || 0,
  store: env.LEDGER_STORE || "auto",
  usdUrl: env.LEDGER_USD_URL || "https://stookstreet.xyz/usd",
  gatesFile: env.KEEPER_GATES_FILE || join(homedir(), "ladder-crank.gates.json"),
  openings: /^\d+$/.test(env.LEDGER_OPENINGS ?? "") ? Number(env.LEDGER_OPENINGS) : 25,
};
const log = (...a) => console.log(new Date().toISOString(), ...a);

const store = await openStore(cfg.dir, { kind: cfg.store });
const rpc = makeRpc({ url: cfg.rpcUrl, rps: cfg.rps, log });
const coins = coinBook(loadMints(env));
const houses = openHouses(cfg.dir);
const started = Date.now();
// usdNow is set by the usd loop below; the combo reads it through this.
const usdOfSeries = (s) => { const sf = store.series(s); const c = sf ? coins.coin(sf.quoteMint, sf.feedId) : null; const v = c ? Number(usdNow[c]) : NaN; return v > 0 ? v : null; };
// loadOperators throws on a bad entry: the combo then stops, so a team wallet is never paid by mistake.
const combo = makeCombo({ dir: cfg.dir, rpc, store, usdOf: usdOfSeries, operators: () => loadOperators(), bots: () => loadBots(), log });
const state = { pollOkAt: 0, pollError: null, backfillError: null, skippedFailed: 0 };
log(`ledger: ${store.kind} store in ${cfg.dir}, ${cfg.rps} req/s, program ${cfg.programId}`);

const COMMITMENT = "finalized";

/** Read one transaction into the store. False when the node has not got it yet. */
async function take(sig) {
  const tx = await rpc.call("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: COMMITMENT }]);
  if (!tx) return false;
  const p = parseTransaction(tx, cfg.programId);
  if (p.skipped === "failed") { state.skippedFailed++; store.apply({ sig }); return true; }
  if (p.skipped) return false;
  store.apply(p);
  return true;
}

const page = (opts) => rpc.call("getSignaturesForAddress", [cfg.programId, { limit: 1000, commitment: COMMITMENT, ...opts }]);

// ── backfill: newest first, down to the program's first transaction ─────────
async function backfill() {
  let bf = store.getKv("backfill") ?? { done: false, tail: null, count: 0 };
  while (!bf.done) {
    const sigs = await page(bf.tail ? { before: bf.tail } : {});
    if (!store.getKv("head") && sigs[0]) store.setKv("head", { sig: sigs[0].signature, time: sigs[0].blockTime });
    for (const s of sigs) {
      if (s.err) { state.skippedFailed++; }
      else if (!(await take(s.signature))) continue;   // not served yet: the poll will see it
      bf = { ...bf, tail: s.signature, tailTime: s.blockTime, count: bf.count + 1 };
      if (bf.count % 50 === 0) store.setKv("backfill", bf);
      if (cfg.backfillMax && bf.count >= cfg.backfillMax) break;
    }
    if (sigs.length < 1000 || (cfg.backfillMax && bf.count >= cfg.backfillMax)) bf.done = true;
    store.setKv("backfill", bf);
    log(`ledger: backfill at ${bf.tailTime ? new Date(bf.tailTime * 1000).toISOString() : "-"}, ${bf.count} read${bf.done ? ", done" : ""}`);
  }
}

// ── poll: what is newer than the head, oldest first ─────────────────────────
async function poll() {
  const head = store.getKv("head");
  if (!head) return;   // the backfill's first page sets it
  const fresh = [];
  let before;
  for (let n = 0; n < 20; n++) {
    const sigs = await page({ until: head.sig, ...(before ? { before } : {}) });
    fresh.push(...sigs);
    if (sigs.length < 1000) break;
    before = sigs[sigs.length - 1].signature;
  }
  for (const s of fresh.reverse()) {
    if (s.err) state.skippedFailed++;
    else if (!(await take(s.signature))) break;   // try again next poll
    store.setKv("head", { sig: s.signature, time: s.blockTime });
  }
}

async function loop(name, fn, everyMs) {
  for (;;) {
    try { await fn(); if (name === "poll") { state.pollOkAt = Date.now(); state.pollError = null; } }
    catch (e) { state[`${name}Error`] = String(e.message ?? e).slice(0, 200); log(`ledger: ${name}: ${state[`${name}Error`]}`); }
    if (!everyMs) {
      if (!state[`${name}Error`]) return;
      await new Promise((r) => setTimeout(r, 30_000));   // the backfill retries until it is done
      state[`${name}Error`] = null;
      continue;
    }
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

// ── HTTP ─────────────────────────────────────────────────────────────────────
const json = (res, status, body) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };

function health() {
  const head = store.getKv("head"), bf = store.getKv("backfill");
  const pollAge = state.pollOkAt ? Math.round((Date.now() - state.pollOkAt) / 1000) : null;
  const up = (Date.now() - started) / 1000;
  const st = rpc.stats();
  const total = Object.values(st.calls).reduce((a, b) => a + b, 0);
  return {
    ok: pollAge !== null && pollAge < Math.max(120, (cfg.pollMs / 1000) * 8),
    store: store.kind,
    pollAge,
    pollError: state.pollError,
    head: head ? { sig: head.sig, time: head.time } : null,
    backfill: bf ? { done: !!bf.done, read: bf.count, reachedTime: bf.tailTime ?? null, error: state.backfillError } : null,
    skippedFailed: state.skippedFailed,
    counts: store.counts(),
    houseRows: houses.count(),
    houseRounds: houseFill,
    combo: combo.health(),
    rpc: { ...st, perDayAtThisRate: Math.round((total / up) * 86_400) },
    uptime: Math.round(up),
  };
}

export function handle(req, res) {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/health") return json(res, 200, health());
  if (u.pathname === "/history") {
    const wallet = u.searchParams.get("wallet") ?? "";
    if (!isPubkey(wallet)) return json(res, 400, { error: "wallet must be a base58 address" });
    const limit = Math.max(1, Math.min(50, Number(u.searchParams.get("limit")) || 20));
    const before = u.searchParams.get("before");
    if (before && !/^\d{1,12}_[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(before)) return json(res, 400, { error: "bad before" });
    const coin = u.searchParams.get("coin");
    if (coin && !/^[A-Z]{1,10}$/.test(coin) && !isPubkey(coin)) return json(res, 400, { error: "bad coin" });
    const result = u.searchParams.get("result");
    if (result && !RESULTS.includes(result)) return json(res, 400, { error: "bad result" });
    const h = buildHistory({ wallet, rows: store.rowsFor(wallet), round: store.round, series: store.series, coins, limit, before, coin, result });
    const head = store.getKv("head"), bf = store.getKv("backfill");
    return json(res, 200, { ...h, indexed: { through: head?.time ?? null, complete: !!bf?.done } });
  }
  // /houses/history under the board's path too, as /lines: the tape passes it on.
  if (u.pathname === "/houses/history" || (u.pathname === "/leaderboard" && u.searchParams.has("houses"))) {
    const house = u.searchParams.get("house") ?? "";
    if (!isPubkey(house)) return json(res, 400, { error: "house must be a base58 address" });
    return json(res, 200, { house, rows: houses.rowsFor(house), rounds: roundsOf(house) });
  }
  // /combo and /combo/status under the board's path too, as /lines.
  const comboAsk = u.pathname === "/leaderboard" ? u.searchParams.get("combo") : null;
  if (u.pathname === "/combo/status" || comboAsk === "status") {
    const s = u.searchParams.get("series") ?? "";
    if (!isPubkey(s)) return json(res, 400, { error: "series must be a base58 address" });
    const w = u.searchParams.get("wallet");   // optional: also what is left of this wallet's daily cap
    if (w !== null && !isPubkey(w)) return json(res, 400, { error: "wallet must be a base58 address" });
    return json(res, 200, combo.status(s, w));
  }
  if (u.pathname === "/combo" || comboAsk === "1") {
    const wallet = u.searchParams.get("wallet") ?? "";
    if (!isPubkey(wallet)) return json(res, 400, { error: "wallet must be a base58 address" });
    return json(res, 200, combo.forWallet(wallet));
  }
  if (u.pathname === "/days") {
    const coin = u.searchParams.get("coin") ?? "";
    if (!/^[A-Z]{1,10}$/.test(coin)) return json(res, 400, { error: "coin must be a symbol" });
    const from = Number(u.searchParams.get("from")), to = Number(u.searchParams.get("to"));
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to - from > 62) return json(res, 400, { error: "from and to must be day indices at most 62 apart" });
    return json(res, 200, { coin, days: daysOf(coin, from, to) });
  }
  // /gates?series=: the keeper's latest CoinGecko refusals for one series, by
  // gate, from its file on this box. Under the board's path too, as /stats.
  if (u.pathname === "/gates" || (u.pathname === "/leaderboard" && u.searchParams.has("gates"))) {
    const s = u.searchParams.get("series") ?? "";
    if (!isPubkey(s)) return json(res, 400, { error: "series must be a base58 address" });
    return readGates(cfg.gatesFile, s).then((g) => json(res, 200, { series: s, ...g }), () => json(res, 503, { error: "gates unavailable" }));
  }
  // /calibration: are the opening odds right? Under the board's path too, as /stats.
  if (u.pathname === "/calibration" || (u.pathname === "/leaderboard" && u.searchParams.has("calibration"))) return json(res, 200, calibration());
  // /lines under the board's path too, for the same reason as /stats.
  if (u.pathname === "/lines" || (u.pathname === "/leaderboard" && u.searchParams.has("lines"))) return lines(u.searchParams, res);
  // /stats under the board's path too: the tape passes /leaderboard on, so
  // the site can ask without a tape restart (its tunnel would change address).
  if (u.pathname === "/stats" || (u.pathname === "/leaderboard" && u.searchParams.has("stats"))) {
    if (!scored) rescore();
    const head = store.getKv("head"), bf = store.getKv("backfill");
    if (!stats) return json(res, 503, { error: "stats unavailable" });
    return json(res, 200, { ...stats, at: scoredAt, indexed: { through: head?.time ?? null, complete: !!bf?.done } });
  }
  if (u.pathname === "/leaderboard") {
    const coin = u.searchParams.get("coin") ?? "";
    if (!/^[A-Z]{1,10}$/.test(coin)) return json(res, 400, { error: "coin must be a symbol" });
    const days = Number(u.searchParams.get("days") ?? 0);
    if (![0, 7, 30].includes(days)) return json(res, 400, { error: "days must be 0, 7 or 30" });
    const limit = Math.max(1, Math.min(100, Number(u.searchParams.get("limit")) || 50));
    const w = u.searchParams.get("week");
    if (w !== null && !/^\d{1,2}$/.test(w)) return json(res, 400, { error: "week must be 0 to 99" });
    return json(res, 200, board(coin, days, limit, w === null ? null : Number(w)));
  }
  json(res, 404, { error: "not found" });
}

// ── a house's rounds, for /houses/history ───────────────────────────────────
// Every round's facts are read for it, so an answer is kept a minute.
// `complete`: the one-time check of older rounds (houseRounds.mjs) is done.
const houseRoundsCache = new Map();
const houseFill = { left: null, done: false };
function roundsOf(house) {
  const hit = houseRoundsCache.get(house);
  if (hit && Date.now() - hit.at < 60_000) return hit.body;
  const body = { ...houseRounds(store.rounds(), house), complete: houseFill.done };
  if (houseRoundsCache.size > 100) houseRoundsCache.clear();
  houseRoundsCache.set(house, { at: Date.now(), body });
  return body;
}

// ── /lines: Ghost Race data ─────────────────────────────────────────────────
// GET /lines?series=<b58>&from=<unix>&to=<unix>[&limit=1..20]   lines whose last leg settles in [from, to]
// GET /lines?series=<b58>&index=<round index>[&n=1..8][&limit]   lines with a leg in rounds index .. index+n-1
// -> { lines, closes, indexed }. Answers are kept 15 s: a page of players asks once.
const linesCache = new Map();
let usdNow = {};
function lines(p, res) {
  const s = p.get("series") ?? "";
  if (!isPubkey(s)) return json(res, 400, { error: "series must be a base58 address" });
  const int = (k) => { const v = p.get(k); return v === null ? null : /^\d{1,12}$/.test(v) ? Number(v) : NaN; };
  const from = int("from"), to = int("to"), index = int("index"), n = int("n") ?? 4;
  if ([from, to, index, n].some(Number.isNaN)) return json(res, 400, { error: "from, to, index and n must be whole numbers" });
  if (index === null && (from === null || to === null || to < from || to - from > 7 * 86_400)) return json(res, 400, { error: "give from and to (at most 7 days apart), or index" });
  if (n < 1 || n > 8) return json(res, 400, { error: "n must be 1 to 8" });
  const limit = Math.max(1, Math.min(LINES_MAX, Number(p.get("limit")) || 5));
  const key = JSON.stringify([s, from, to, index, n, limit]), hit = linesCache.get(key);
  if (hit && Date.now() - hit.at < 15_000) return json(res, 200, hit.body);
  const w = { from, to, index, n };
  const all = store.rounds(), mine = roundsFor(all, s, w);
  const rows = mine.flatMap(([ladder]) => store.rowsForLadder(ladder));
  const facts = new Map(mine), sf = store.series(s);
  const coin = sf ? coins.coin(sf.quoteMint, sf.feedId) : null;
  const usd = coin && Number(usdNow[coin]) > 0 ? Number(usdNow[coin]) : null;
  const head = store.getKv("head"), bf = store.getKv("backfill");
  const body = {
    series: s, coin,
    lines: buildLines({ rows, round: (l) => facts.get(l) ?? store.round(l), series: s, ...w, limit, bots: loadBots(), usd }),
    closes: closesOf(mine, s, w),
    indexed: { through: head?.time ?? null, complete: !!bf?.done },
  };
  if (linesCache.size > 200) linesCache.clear();
  linesCache.set(key, { at: Date.now(), body });
  return json(res, 200, body);
}
async function readUsd() {
  if (cfg.usdUrl === "off") return;
  const r = await fetch(cfg.usdUrl, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`usd ${r.status}`);
  const j = await r.json();
  if (j && typeof j === "object") usdNow = j;
}

/** A coin's finished days from `from` to `to`, closed rounds included: the
 *  calendar reads a day's account while it exists and this once it is gone. */
function daysOf(coin, from, to) {
  const out = [];
  for (const [ladder, r] of store.rounds()) {
    if (r.index == null || r.index < from || r.index > to || !(r.settled || r.voided)) continue;
    const feedId = r.series ? store.series(r.series)?.feedId : null;
    if (coins.coin(r.quoteMint, feedId) !== coin) continue;
    out.push({ index: r.index, ladder, status: r.voided ? "void" : "settled", bin: r.settled?.bin ?? null, p0: r.p0 ?? null, expo: r.expo ?? null, stepBps: r.stepBps ?? null, closed: !!r.closed });
  }
  return out.sort((a, b) => a.index - b.index);
}

// ── /calibration ────────────────────────────────────────────────────────────
// Worked out from every settled round at most once every five minutes; each
// answer in between is the last one worked out.
let calib = null;
const CALIBRATION_MS = 5 * 60_000;
function calibration() {
  if (!calib || Date.now() - calib.at > CALIBRATION_MS) {
    const head = store.getKv("head"), bf = store.getKv("backfill");
    const body = buildCalibration({ rounds: store.rounds(), series: store.series, coins });
    calib = { at: Date.now(), body: { ...body, at: Math.floor(Date.now() / 1000), indexed: { through: head?.time ?? null, complete: !!bf?.done } } };
  }
  return calib.body;
}

// The board reads every row, so the rounds are scored every five minutes, in the
// background, and each answer ranks from the last scoring.
// The usage counts are taken from the same read.
let scored = null, scoredAt = 0, stats = null;
/** Our own wallets for the board; a bad LEDGER_OPERATORS only costs the marks (the stats say why). */
const operatorsOrNone = () => { try { return loadOperators(); } catch { return new Map(); } };
function rescore() {
  const t = Date.now();
  const walletRows = store.walletRows();
  scored = scoreAll({ walletRows, round: store.round, series: store.series, coins });
  scoredAt = Math.floor(Date.now() / 1000);
  try { stats = buildStats({ walletRows, rounds: store.rounds(), series: store.series, coins, bots: loadBots(), operators: loadOperators() }); }
  catch (e) { stats = null; log(`ledger: stats: ${e.message}`); }
  if (Date.now() - t > 5_000) log(`ledger: scoring the board took ${Date.now() - t} ms`);
}
/** A coin's board (or `ALL`'s) over the last `days` (0: all of it), or over prize week `week` back. */
function board(coin, days, limit, week) {
  if (!scored) rescore();
  const head = store.getKv("head"), bf = store.getKv("backfill");
  const w = week === null ? null : weekOf(week, scoredAt);
  const span = w ? { since: w.from, until: w.to } : { since: days ? scoredAt - days * 86_400 : SEASON.from };
  return { ...rankBoard(scored, { bots: loadBots(), operators: operatorsOrNone(), coin, limit, ...span }), days, week: w, season: coin === ALL ? SEASON.name : undefined, scoredAt, indexed: { through: head?.time ?? null, complete: !!bf?.done } };
}

const server = http.createServer((req, res) => {
  try { handle(req, res); } catch (e) { log("ledger: http", e.message); if (!res.headersSent) json(res, 500, { error: "internal" }); else res.end(); }
});
server.listen(cfg.port, cfg.host, () => log(`ledger: http on ${cfg.host}:${cfg.port}`));

const stop = () => { log("ledger: stopping"); server.close(); store.close(); process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

// Rounds whose events the ledger has not seen (a partial backfill, a
// truncated log) are filled in from their accounts, once the backfill is done.
const hydrated = new Map();
async function fill() {
  const bf = store.getKv("backfill");
  if (!bf?.done) return;
  const n = await hydrate({ store, rpc, programId: cfg.programId, seen: hydrated, now: Math.floor(Date.now() / 1000) });
  if (n) log(`ledger: filled ${n} rounds or series from their accounts`);
}

void loop("backfill", backfill, 0);
void loop("fill", fill, 10 * 60_000);
// The opening odds of settled rounds, for /calibration: a few rounds a pass,
// about three RPC calls each, once the backfill is done.
if (cfg.openings > 0) void loop("openings", async () => {
  if (!store.getKv("backfill")?.done) return;
  const n = await fillOpenings({ store, rpc, programId: cfg.programId, max: cfg.openings, log });
  if (n) log(`ledger: read the opening odds of ${n} round${n === 1 ? "" : "s"}`);
}, 2 * 60_000);
void loop("poll", poll, cfg.pollMs);
void loop("board", async () => rescore(), 5 * 60_000);
void loop("usd", readUsd, 5 * 60_000);
// Each house's share value once a UTC day (houses.mjs). Checked every hour,
// and at start, so a missed day is taken as soon as the ledger runs.
void loop("houses", async () => {
  const n = await snapshot({ book: houses, series: seriesOf(store.rounds()), rpc, programId: cfg.programId, now: Math.floor(Date.now() / 1000) });
  if (n) log(`ledger: house values for ${n} house${n === 1 ? "" : "s"}`);
}, 60 * 60_000);
// Older house rounds' collects, read once (houseRounds.mjs), 100 rounds every
// five minutes once the backfill is done, so the poll keeps most of the budget.
void loop("houseRounds", async () => {
  if (!store.getKv("backfill")?.done) return;
  const r = await fillHouseRounds({ store, rpc, programId: cfg.programId, houseOf: houses.bySeries(), take, now: Math.floor(Date.now() / 1000) });
  houseFill.left = r.left;
  if (r.left === 0) houseFill.done = true;   // later rounds come in by the poll
  if (r.checked) log(`ledger: house rounds: ${r.checked} checked, ${r.left} left`);
}, 5 * 60_000);
// The combo bonus, once a minute. run() catches its own errors, and the loop
// catches anything else, so the combo can never stop the ledger.
void loop("combo", () => combo.run(), 60_000);
