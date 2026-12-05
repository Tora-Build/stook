// The odds bot against a fake chain and a fake clock: it trades only when the
// edge beats the fees, keeps to its caps, stops before the lock, skips what it
// cannot read or price, sells before it buys, collects after the bell, keeps
// its state over a restart, and an error never stops its loop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { stook, SOOTH_CORE_PROGRAM_ID } from "@sooth/sdk-solana";

const show = (x) => JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? String(v) : v));
import { createOdds, startOdds, oddsConfig, nextDelay, mispricing, budgetFor, fileStore, memoryStore, oddsPrices, isRateLimit, units, dayOut } from "../src/odds.mjs";
import { crowdOdds, fairOdds } from "../../sim/src/arb.mjs";

const key = () => Keypair.generate().publicKey;
const T0 = Date.UTC(2026, 11, 4, 12, 0, 0); // ms, noon UTC
const FEE = { bps: 300, maxFee: 10n ** 15n };
const sdk = { ...stook, decodeLadder: (d) => d, decodeSeries: (d) => d, decodeLadderPosition: (d) => d, classifyMint: () => ({ verdict: "issuer-trusted", reasons: [], decimals: 6, transferFee: FEE }) };

/** A curve whose odds are `p` (normalised), in the program's units. */
function curveOf(p) {
  const s = p.reduce((a, x) => a + x, 0);
  const w = p.map((x) => { const v = BigInt(Math.round((x / s) * 64e18)); return v < stook.MIN_W ? stook.MIN_W : v; });
  return { w, sum: w.reduce((a, v) => a + v, 0n) };
}

/** A 15-minute series and one of its open house rounds, settling 30 minutes after `nowMs`, 1000 tokens deep. */
function fixture({ nowMs = T0, settleIn = 1800, shift = 0, deposit = 1000n } = {}) {
  const series = { pubkey: key(), periodSecs: 900, observations: 40, varWad: stook.varFromSigma(0.03), quoteMint: key(), feedId: new Uint8Array(32).fill(3) };
  const settlesAt = BigInt(Math.floor(nowMs / 1000) + settleIn), opensAt = settlesAt - 3600n;
  const [, authorityBump] = PublicKey.findProgramAddressSync([Buffer.from("house"), series.pubkey.toBytes()], SOOTH_CORE_PROGRAM_ID);
  const o = stook.openingTerms(series.varWad, settlesAt, opensAt);
  const dep = deposit * 10n ** 6n;
  const l = {
    status: "open", opensAt, locksAt: settlesAt - 150n, settlesAt, p0: 6_500_000_000_000n, p0Expo: -8, stepBps: o.stepBps, curve: o.curve,
    b: stook.liquidityForDeposit(o.curve, dep, 6), feeBps: stook.LADDER_FEE_BPS, decimals: 6, depositTotal: dep, curveSeq: 0n,
    quoteMint: series.quoteMint, vault: key(), series: series.pubkey, feedId: series.feedId, sharedVault: true, authorityBump, thins: false, creator: key(),
    basisTotal: 0n, voidTraderPot: 0n, settledBin: null,
  };
  const live = { price: l.p0, expo: -8, publishTime: Math.floor(nowMs / 1000) - 10 };
  // The crowd's odds: fair odds moved `shift` bands up (0: the crowd is fair).
  const fair = fairOdds(l, live, series.varWad, Number(settlesAt) - Math.floor(nowMs / 1000), 60);
  l.curve = curveOf(fair.map((_, i) => fair[Math.min(63, Math.max(0, i - shift))] + 1e-6));
  return { series, l, live, fair };
}

/** A fake chain: accounts by key, a scan, balances, sends recorded. */
function chain({ series, l, live, roundKey = key(), balance = 10_000n * 10n ** 6n, sol = 1_000_000_000, positions = [], failReads = 0, failSends = 0 }) {
  const accounts = new Map();
  const mint = new Uint8Array(82); mint[44] = 6;
  accounts.set(series.pubkey.toBase58(), { data: series });
  accounts.set(series.quoteMint.toBase58(), { data: mint, owner: TOKEN_2022_PROGRAM_ID });
  accounts.set(roundKey.toBase58(), { data: l });
  const calls = { reads: 0, sends: [], scans: 0 };
  let reads = failReads, sendsLeft = failSends;
  const connection = {
    async getAccountInfo(k) {
      calls.reads++;
      if (reads > 0) { reads--; throw new Error("429 Too Many Requests"); }
      return accounts.get(k.toBase58()) ?? null;
    },
    async getBalance() { return sol; },
    async getTokenAccountBalance() { return { value: { amount: String(balance) } }; },
  };
  const scanner = { async getProgramAccounts() { calls.scans++; return positions.map((p) => ({ pubkey: key(), account: { data: p } })); } };
  const send = async (tx) => {
    if (sendsLeft > 0) { sendsLeft--; throw new Error("block height exceeded"); }
    calls.sends.push(tx);
    return `sig${calls.sends.length}`;
  };
  return { connection, scanner, send, calls, accounts, roundKey, prices: async () => live };
}

const cfgWith = (series, over = {}) => ({ ...oddsConfig({ ODDS: "1", ODDS_SERIES: series.pubkey.toBase58() }), ...over });

function bot(f, w, { cfg = cfgWith(f.series), clock = () => T0, store = memoryStore(), logs = [] } = {}) {
  return createOdds({
    connection: w.connection, scanner: w.scanner, wallet: Keypair.generate(), sdk, prices: w.prices, cfg, clock, send: w.send, store,
    rounds: () => [{ pubkey: w.roundKey, ladder: f.l }], log: (...a) => logs.push(a.join(" ")), rng: () => 0.5, programId: key(),
  });
}

test("config: off by default, on with ODDS=1 and a series; bad numbers are refused", () => {
  assert.equal(oddsConfig({}).on, false);
  assert.equal(oddsConfig({ ODDS: "1" }).on, false, "no series named: off");
  const s = key().toBase58();
  const c = oddsConfig({ ODDS: "1", ODDS_SERIES: s });
  assert.equal(c.on, true);
  assert.deepEqual([c.margin, c.depthFrac, c.maxTradesDay, c.tryRounds, c.minEdgeFrac, c.minEdgeTokens, c.stopSecs, c.stopSecsDaily, c.maxPriceAge, c.solDay, c.minSol], [0.02, 0.02, 600, 3, 0.005, 0.02, 90, 1800, 90, 0.02, 0.05]);
  assert.throws(() => oddsConfig({ ODDS: "1", ODDS_SERIES: s, ODDS_MARGIN: "x" }), /margin/);
  assert.throws(() => oddsConfig({ ODDS_SERIES: "nope" }));
});

test("no trade when the crowd is at fair; a trade when it is off by more than the fees", async () => {
  const fair = fixture();
  const w0 = chain(fair);
  const r0 = await bot(fair, w0).tick();
  assert.ok(r0.skip, show(r0));
  assert.equal(w0.calls.sends.length, 0);

  const off = fixture({ shift: 3 });
  const w1 = chain(off);
  const b = bot(off, w1);
  const r1 = await b.tick();
  assert.ok(r1.traded, show(r1));
  assert.equal(r1.traded.side, "buy");
  assert.equal(w1.calls.sends.length, 1);
  assert.ok(r1.traded.edge > 0n);
  // The crowd underprices the low bands (it leans up), so the bot buys low.
  assert.ok(r1.traded.shape.hi < 34, show(r1.traded.shape));
  assert.equal(mispricing(off.fair, crowdOdds(off.l.curve)) > mispricing(fair.fair, crowdOdds(fair.l.curve)), true);
});

test("a gain under the least edge is not sent", async () => {
  const off = fixture({ shift: 3 });
  const w = chain(off);
  const r = await bot(off, w, { cfg: cfgWith(off.series, { minEdgeTokens: 1_000 }) }).tick();
  assert.match(r.skip ?? show(r), /edge \d+ under \d+/);
  assert.equal(w.calls.sends.length, 0);
});

test("the trade's size: 2% of the depth now, the round's and the day's limits, the wallet", () => {
  const { l, series } = fixture();
  const cfg = cfgWith(series);
  const now = l.opensAt; // full depth at the start
  const base = { cfg, spentRound: 0n, spentDay: 0n, balance: 10n ** 12n };
  assert.equal(budgetFor(sdk, l, now, base), 20n * 10n ** 6n, "2% of 1000");
  assert.equal(budgetFor(sdk, l, now, { ...base, spentRound: units(cfg.maxRound, 6) - 5n * 10n ** 6n }), 5n * 10n ** 6n);
  assert.equal(budgetFor(sdk, l, now, { ...base, spentDay: units(cfg.maxDay, 6) }), 0n);
  assert.equal(budgetFor(sdk, l, now, { ...base, balance: 100n }), 98n);
  // Toward the lock the depth thins, and the budget with it.
  assert.ok(budgetFor(sdk, l, l.locksAt - 60n, base) < 20n * 10n ** 6n);
});

test("caps: the per-trade budget holds, the day's spend and trade count stop it, and so does the SOL spent", async () => {
  const off = fixture({ shift: 3 });
  const w = chain(off);
  const r = await bot(off, w).tick();
  assert.ok(r.traded.size <= 20n * 10n ** 6n, `spent ${r.traded.size}`);

  // The day's spend used up: nothing to buy.
  const store = memoryStore();
  const b1 = bot(off, chain(off), { store });
  const s = b1.state(); s.today.spent[off.series.quoteMint.toBase58()] = units(2000, 6);
  const r1 = await b1.tick();
  assert.match(r1.skip, /no budget|no band|no round to trade/);

  const b2 = bot(off, chain(off));
  b2.state().today.trades = 600;
  assert.match((await b2.tick()).skip, /stopped for the day: 600 trades/);

  const b3 = bot(off, chain(off));
  b3.state().today.solLamports = 20_000_000n;
  assert.match((await b3.tick()).skip, /SOL spent/);

  const w4 = chain({ ...off, sol: 10_000_000 });
  const b4 = bot(off, w4);
  await b4.init();
  assert.match((await b4.tick()).skip, /wallet holds 0.0100 SOL/);
});

test("the per-round limit: once spent, no more buys in that round", async () => {
  const off = fixture({ shift: 3 });
  const w = chain(off);
  const b = bot(off, w, { cfg: cfgWith(off.series, { maxRound: 1 }) });
  const r = await b.tick();
  assert.ok(r.traded.size <= units(1, 6));
  const again = await b.tick();
  assert.ok(again.skip, show(again));
});

test("no trades inside the stop window before the lock", async () => {
  const off = fixture({ shift: 3, settleIn: 220 }); // lock in 70 s, under 90
  const w = chain(off);
  const r = await bot(off, w).tick();
  assert.equal(r.skip, "no round to trade");
  assert.equal(w.calls.sends.length, 0);
});

test("a stale price is skipped", async () => {
  const off = fixture({ shift: 3 });
  const w = chain({ ...off, live: { ...off.live, publishTime: Math.floor(T0 / 1000) - 120 } });
  const r = await bot(off, w).tick();
  assert.match(r.skip, /no fresh price/);
  assert.equal(w.calls.sends.length, 0);
});

test("a round it cannot read is never traded", async () => {
  const off = fixture({ shift: 3 });
  const w = chain(off);
  w.accounts.delete(w.roundKey.toBase58());
  const r = await bot(off, w).tick();
  assert.match(r.skip, /not readable/);
  assert.equal(w.calls.sends.length, 0);
});

test("a held line the crowd prices too high is sold before anything is bought", async () => {
  const off = fixture({ shift: -3 }); // the crowd leans down: low bands rich, high bands cheap
  const w = chain(off);
  const b = bot(off, w);
  const shape = stook.band(26, 28);
  b.state().lines[`${w.roundKey.toBase58()}:26:28:1`] = { ladder: w.roundKey.toBase58(), shape, shares: 50n * 10n ** 6n, cost: 10n * 10n ** 6n, mint: off.series.quoteMint.toBase58(), settlesAt: off.l.settlesAt, fair: null };
  const r = await b.tick();
  assert.equal(r.traded?.side, "sell", show(r));
  assert.deepEqual(r.traded.shape, shape);
  assert.match(b.line(), /1 trades, spent 0, back [\d.,]+ \(\+[\d.,]+ realized\)/);
});

test("the tick waits 15 to 30 s, and longer after errors in a row", () => {
  const cfg = oddsConfig({ ODDS: "1", ODDS_SERIES: key().toBase58() });
  for (const r of [0, 0.25, 0.5, 0.999]) {
    const d = nextDelay(() => r, cfg);
    assert.ok(d >= 15_000 && d <= 30_000, String(d));
  }
  assert.equal(nextDelay(() => 0, cfg, 1), 30_000);
  assert.equal(nextDelay(() => 1, cfg, 9), 300_000, "at most five minutes");
  assert.ok(isRateLimit(new Error("429 Too Many Requests")));
});

test("redeem: a winning line in a settled round is collected once, to the bot's own wallet", async () => {
  const off = fixture({ shift: 3 });
  const w = chain(off);
  const wallet = Keypair.generate();
  const shape = stook.band(30, 33);
  const ladder = w.roundKey.toBase58();
  const store = memoryStore();
  const mk = (clock) => createOdds({ connection: w.connection, scanner: w.scanner, wallet, sdk, prices: w.prices, cfg: cfgWith(off.series), clock, send: w.send, store, rounds: () => [], log: () => {}, programId: key() });
  const b = mk(() => T0);
  b.state().lines[`${ladder}:30:33:1`] = { ladder, shape, shares: 4n * 10n ** 6n, cost: 2n * 10n ** 6n, mint: off.series.quoteMint.toBase58(), settlesAt: off.l.settlesAt, fair: null };
  Object.assign(off.l, { status: "settled", settledBin: 31 });
  w.accounts.set(stook.deriveLadderPosition(w.roundKey, wallet.publicKey, shape).toBase58(), { data: { ladder: w.roundKey, owner: wallet.publicKey, shape, shares: 4n * 10n ** 6n, netPaid: 2n * 10n ** 6n } });
  const later = mk(() => T0 + 3_600_000);
  later.state().lines = b.state().lines;
  await later.collect();
  assert.equal(w.calls.sends.length, 1, "one redeem");
  const ix = w.calls.sends[0].instructions.at(-1);
  assert.ok(ix.keys.some((k) => k.pubkey.equals(wallet.publicKey) && k.isSigner));
  assert.equal(Object.keys(later.state().lines).length, 0);
  // 4 shares at level 1 = 4 tokens, less the 3% transfer fee; it cost 2.
  assert.match(later.line(), /back 3\.88 \(\+1\.88 realized\)/);
  await later.collect();
  assert.equal(w.calls.sends.length, 1, "never twice");
});

test("the health line: trades, spend, PnL, open lines, SOL, errors", async () => {
  const off = fixture({ shift: 3 });
  const w = chain(off);
  const b = bot(off, w);
  assert.equal(b.line(), "odds: 0 trades, spent 0, back 0 (0 realized), open 0 cost / 0 fair, SOL 0.0000, 0 errors");
  await b.tick();
  assert.match(b.line(), /^odds: 1 trades, spent [\d.,]+, back 0 \(0 realized\), open [\d.,]+ cost \/ [\d.,]+ fair, SOL 0\.0000, 0 errors$/);
});

test("the state survives a restart; the day's counts start again at UTC midnight", async () => {
  const dir = mkdtempSync(join(tmpdir(), "odds-"));
  const store = fileStore(join(dir, "state.json"));
  const off = fixture({ shift: 3 });
  const w = chain(off);
  const b = bot(off, w, { store });
  const r = await b.tick();
  assert.ok(r.traded);
  const lines = Object.keys(b.state().lines);

  const again = bot(off, w, { store, clock: () => T0 + 60_000 });
  assert.equal(again.state().today.trades, 1);
  assert.deepEqual(Object.keys(again.state().lines), lines);
  assert.equal(typeof Object.values(again.state().lines)[0].cost, "bigint");

  const tomorrow = bot(off, w, { store, clock: () => Date.UTC(2026, 11, 5, 0, 0, 1) });
  assert.match(tomorrow.line(), /^odds: 0 trades/);
  assert.deepEqual(Object.keys(tomorrow.state().lines), lines, "lines carry over; only the counts reset");
});

test("startup: the wallet's lines come from one scan, with each one's cost kept from the file", async () => {
  const off = fixture({ shift: 3 });
  const wallet = Keypair.generate();
  const shape = stook.band(30, 31), ladder = key();
  const w = chain({ ...off, positions: [{ ladder, owner: wallet.publicKey, shape, shares: 7n, netPaid: 9n }] });
  const k = `${ladder.toBase58()}:30:31:1`;
  const store = memoryStore({ v: 1, today: { day: "2026-12-04", trades: 0, errors: 0, solLamports: 0n, spent: {}, back: {}, realized: {} }, lines: { [k]: { ladder: ladder.toBase58(), shape, shares: 5n, cost: 4n, mint: null, settlesAt: 0n }, gone: { ladder: key().toBase58(), shape, shares: 1n, cost: 1n } }, rounds: {}, mints: {} });
  const b = createOdds({ connection: w.connection, scanner: w.scanner, wallet, sdk, prices: w.prices, cfg: cfgWith(off.series), clock: () => T0, send: w.send, store, log: () => {}, programId: key() });
  await b.init();
  assert.equal(w.calls.scans, 1);
  assert.deepEqual(Object.keys(b.state().lines), [k]);
  assert.equal(b.state().lines[k].shares, 7n, "shares from the chain");
  assert.equal(b.state().lines[k].cost, 4n, "cost from the file");
});

test("an RPC error never stops the loop, backs off, and is counted only in its own line", async () => {
  const off = fixture({ shift: 3 });
  const w = chain({ ...off, failReads: 2 });
  const logs = [];
  const b = bot(off, w, { logs });
  const waits = [];
  await b.run({ ticks: 4, sleep: async (ms) => { waits.push(ms); } });
  assert.equal(waits.length, 3);
  assert.ok(waits[0] > 30_000, "backs off after an error");
  assert.match(b.line(), /\d+ errors/);
  assert.ok(!/0 errors/.test(b.line()));
  assert.ok(logs.some((l) => /rate limited/.test(l)));
  assert.ok(w.calls.sends.length >= 1, "it traded once the reads came back");
});

test("a send that fails is not sent again blind: the round's lines are read from the chain first", async () => {
  const off = fixture({ shift: 3 });
  const w = chain({ ...off, failSends: 1 });
  const wallet = Keypair.generate();
  const b = createOdds({ connection: w.connection, scanner: w.scanner, wallet, sdk, prices: w.prices, cfg: cfgWith(off.series), clock: () => T0, send: w.send, store: memoryStore(), rounds: () => [{ pubkey: w.roundKey, ladder: off.l }], log: () => {}, programId: key() });
  const r1 = await b.tick();
  assert.ok(r1.error);
  const pend = b.state().pending[w.roundKey.toBase58()];
  assert.ok(pend, "the buy it tried is remembered");
  // It did land: the chain holds the position.
  w.accounts.set(stook.deriveLadderPosition(w.roundKey, wallet.publicKey, pend.shape).toBase58(), { data: { ladder: w.roundKey, owner: wallet.publicKey, shape: pend.shape, shares: 3n * 10n ** 6n, netPaid: 2n * 10n ** 6n } });
  const reads = w.calls.reads;
  await b.tick();
  assert.ok(w.calls.reads > reads);
  const line = b.state().lines[`${w.roundKey.toBase58()}:${pend.shape.lo}:${pend.shape.hi}:${pend.shape.h}`];
  assert.ok(line && line.shares >= 3n * 10n ** 6n, "the landed buy is now a line");
});

test("two ticks at once: the second does nothing", async () => {
  const off = fixture({ shift: 3 });
  const w = chain(off);
  const b = bot(off, w);
  const [a, c] = await Promise.all([b.tick(), b.tick()]);
  assert.equal(c.skip, "the last tick is still running");
  assert.ok(a.traded);
  assert.equal(w.calls.sends.length, 1);
});

test("prices: CoinGecko's quote, a pool's latest entry, else the Pyth push feed", async () => {
  const gecko = { coinId: (f) => (f === "aa" ? "zcash" : null), spot: async () => ({ price: 5n, expo: -8, publishTime: 9 }) };
  const pools = { isPool: async (f) => f === "bb", price: async () => ({ parsed: { price: { price: "7", expo: -6, publish_time: 11 } } }) };
  const push = async () => ({ parsed: { price: { price: "8", expo: -8, publish_time: 12 } } });
  const p = oddsPrices({ gecko, pools, push });
  assert.deepEqual(await p("aa"), { price: 5n, expo: -8, publishTime: 9 });
  assert.deepEqual(await p("bb"), { price: 7n, expo: -6, publishTime: 11 });
  assert.deepEqual(await p("cc"), { price: 8n, expo: -8, publishTime: 12 });
  assert.equal(await oddsPrices({ gecko, pools, push: async () => ({ parsed: undefined }) })("cc"), null);
});

test("it trades only the series it is given", async () => {
  const off = fixture({ shift: 3 });
  const w = chain(off);
  const r = await bot(off, w, { cfg: { ...cfgWith(off.series), series: new Set([key().toBase58()]) } }).tick();
  assert.equal(r.skip, "no round to trade");
  assert.equal(w.calls.sends.length, 0);
});

test("startOdds: off without ODDS=1, off on the keeper's own wallet, on with its own", async () => {
  const off = fixture({ shift: 3 });
  const w = chain(off);
  const payer = Keypair.generate(), own = Keypair.generate();
  const logs = [];
  const base = { connection: w.connection, scanner: w.scanner, payer, sdk, push: async () => ({}), programId: key(), log: (...a) => logs.push(a.join(" ")), Keypair, send: w.send };
  const series = off.series.pubkey.toBase58();
  assert.equal(startOdds({ ...base, env: {} }), null);
  assert.equal(startOdds({ ...base, env: { ODDS: "1", ODDS_SERIES: series }, readKey: () => { throw new Error("none"); } }), null);
  assert.equal(startOdds({ ...base, env: { ODDS: "1", ODDS_SERIES: series }, readKey: () => JSON.stringify([...payer.secretKey]) }), null);
  assert.ok(logs.some((l) => /keeper's own wallet/.test(l)));
  const dir = mkdtempSync(join(tmpdir(), "odds-start-"));
  const o = startOdds({ ...base, env: { ODDS: "1", ODDS_SERIES: series, ODDS_STATE: join(dir, "s.json") }, readKey: () => JSON.stringify([...own.secretKey]) });
  assert.ok(o);
  o.stop();
  assert.match(o.line(), /^odds: /);
  assert.ok(logs.some((l) => l.includes(own.publicKey.toBase58())));
});

test("a series with no learned variance (warming up or restarted) is not traded", async () => {
  const off = fixture({ shift: 3 });
  for (const s of [{ ...off.series, observations: 3 }, { ...off.series, varWad: 0n }]) {
    const f = { ...off, series: s };
    const w = chain(f);
    const r = await bot(f, w).tick();
    assert.equal(r.skip, "no round to trade", show(r));
    assert.equal(w.calls.sends.length, 0);
  }
});

test("a send that throws keeps its spend in the limits when it landed, and gives it back when it did not", async () => {
  for (const landed of [true, false]) {
    const off = fixture({ shift: 3 });
    const w = chain({ ...off, failSends: 1 });
    const wallet = Keypair.generate();
    const b = createOdds({ connection: w.connection, scanner: w.scanner, wallet, sdk, prices: w.prices, cfg: cfgWith(off.series), clock: () => T0, send: w.send, store: memoryStore(), rounds: () => [{ pubkey: w.roundKey, ladder: off.l }], log: () => {}, programId: key() });
    await b.init();
    const mint = off.series.quoteMint.toBase58(), rk = w.roundKey.toBase58();
    const bal = b.balances.tokens[mint];
    assert.ok((await b.tick()).error);
    const pend = b.state().pending[rk];
    // Booked before the answer: the day's, the round's, the balance.
    assert.equal(b.state().today.spent[mint], pend.pays);
    assert.equal(b.state().rounds[rk].spent, pend.pays);
    assert.equal(b.balances.tokens[mint], bal - pend.pays);
    if (landed) w.accounts.set(stook.deriveLadderPosition(w.roundKey, wallet.publicKey, pend.shape).toBase58(), { data: { ladder: w.roundKey, owner: wallet.publicKey, shape: pend.shape, shares: pend.shares, netPaid: pend.pays } });
    const r2 = await b.tick();
    const st = b.state();
    assert.equal(st.pending[rk], undefined);
    const lk = `${rk}:${pend.shape.lo}:${pend.shape.hi}:${pend.shape.h}`;
    if (landed) {
      assert.equal(st.lines[lk].cost >= pend.pays, true, "the landed buy is a line with its cost");
      // Both trades count: the unsure one and the one of this tick (if any).
      assert.equal(st.today.trades, r2.traded ? 2 : 1);
      assert.equal(st.today.spent[mint], pend.pays + (r2.traded?.side === "buy" ? r2.traded.size : 0n));
    } else {
      assert.equal(st.today.trades, r2.traded ? 1 : 0);
      assert.equal(st.today.spent[mint] ?? 0n, r2.traded?.side === "buy" ? r2.traded.size : 0n, "the spend of the buy that did not land is given back");
    }
  }
});

test("ranking: only what the bot can act on; a round out of budget with no lines is passed over", async () => {
  // Crowd under fair on band 1 (it can buy), over fair on band 2 (only if held).
  const fair = [0.25, 0.25, 0.25, 0.25], crowd = [0.25, 0.2, 0.5, 0.05];
  const tail = Math.log(0.5 / 0.25), under1 = Math.log(0.25 / 0.2), under3 = Math.log(0.25 / 0.05);
  assert.ok(Math.abs(mispricing(fair, crowd) - under3) < 1e-12, "the tail the crowd prices too high does not count");
  assert.ok(Math.abs(mispricing(fair, crowd, 0.005, { canBuy: false, held: [false, false, true, false] }) - tail) < 1e-12, "a held line priced too high counts");
  assert.equal(mispricing(fair, crowd, 0.005, { canBuy: false }), 0);
  assert.ok(under1 > 0);

  // Two rounds: the first has spent its round limit and holds nothing; the bot trades the second.
  const a = fixture({ shift: 5 }), c = fixture({ shift: 3 });
  c.series = a.series; Object.assign(c.l, { series: a.series.pubkey, quoteMint: a.series.quoteMint, feedId: a.series.feedId, authorityBump: a.l.authorityBump });
  const w = chain(a);
  const k2 = key();
  w.accounts.set(k2.toBase58(), { data: c.l });
  const store = memoryStore();
  const b = createOdds({ connection: w.connection, scanner: w.scanner, wallet: Keypair.generate(), sdk, prices: w.prices, cfg: cfgWith(a.series), clock: () => T0, send: w.send, store, rounds: () => [{ pubkey: w.roundKey, ladder: a.l }, { pubkey: k2, ladder: c.l }], log: () => {}, programId: key() });
  b.state().rounds[w.roundKey.toBase58()] = { spent: units(200, 6), settlesAt: a.l.settlesAt };
  const r = await b.tick();
  assert.ok(r.traded, show(r));
  assert.equal(r.traded.round, k2.toBase58());
});

// ── the Cone fix: the bot kept going quiet ("no round to trade") once its day
// limit was spent, though its sales and payouts had brought the money back.

test("the day's limit counts what is still out (spent less what came back), not every buy", async () => {
  const off = fixture({ shift: 3 });
  const mint = off.series.quoteMint.toBase58();
  const cfg = cfgWith(off.series, { maxDay: 200 });
  // As on the box: 1,317 bought in a day, with no sale or payout back: no buy.
  const b0 = bot(off, chain(off), { cfg });
  b0.state().today.spent[mint] = units(1317, 6);
  const r0 = await b0.tick();
  assert.equal(r0.skip, "no round to trade", show(r0));
  // The same day with 1,250 come back from sales and payouts: 67 out, room for more.
  const w1 = chain(off);
  const b1 = bot(off, w1, { cfg });
  Object.assign(b1.state().today, { spent: { [mint]: units(1317, 6) }, back: { [mint]: units(1250, 6) } });
  assert.equal(dayOut(b1.state().today, mint), units(67, 6));
  const r1 = await b1.tick();
  assert.ok(r1.traded, show(r1));
  assert.ok(r1.traded.size <= units(133, 6), "never past the limit: 200 less the 67 out");
  // More back than spent is never a bigger limit than ODDS_MAX_DAY.
  assert.equal(dayOut({ spent: { [mint]: 1n }, back: { [mint]: 5n } }, mint), 0n);
});

test("a sale frees room in the round's limit, so the bot can follow the price", async () => {
  const off = fixture({ shift: -3 });
  const w = chain(off);
  const b = bot(off, w);
  const rk = w.roundKey.toBase58(), shape = stook.band(26, 28);
  b.state().lines[`${rk}:26:28:1`] = { ladder: rk, shape, shares: 50n * 10n ** 6n, cost: 10n * 10n ** 6n, mint: off.series.quoteMint.toBase58(), settlesAt: off.l.settlesAt, fair: null };
  b.state().rounds[rk] = { spent: units(200, 6), settlesAt: off.l.settlesAt };
  const r = await b.tick();
  assert.equal(r.traded?.side, "sell", show(r));
  assert.equal(b.state().rounds[rk].spent, units(200, 6) - r.traded.size);
});

test("when the most mispriced round has no trade, the next one is tried in the same tick", async () => {
  const a = fixture({ shift: 6 }), c = fixture({ shift: 3 });
  c.series = a.series; Object.assign(c.l, { series: a.series.pubkey, quoteMint: a.series.quoteMint, feedId: a.series.feedId, authorityBump: a.l.authorityBump });
  const w = chain(a);
  const k2 = key();
  w.accounts.set(k2.toBase58(), { data: c.l });
  w.accounts.delete(w.roundKey.toBase58()); // the best round cannot be read now
  const b = createOdds({ connection: w.connection, scanner: w.scanner, wallet: Keypair.generate(), sdk, prices: w.prices, cfg: cfgWith(a.series), clock: () => T0, send: w.send, store: memoryStore(), rounds: () => [{ pubkey: w.roundKey, ladder: a.l }, { pubkey: k2, ladder: c.l }], log: () => {}, programId: key() });
  const r = await b.tick();
  assert.equal(r.traded?.round, k2.toBase58(), show(r));
  // With ODDS_TRY_ROUNDS=1 it stops at the first.
  const w1 = chain(a); w1.accounts.set(k2.toBase58(), { data: c.l }); w1.accounts.delete(w1.roundKey.toBase58());
  const b1 = createOdds({ connection: w1.connection, scanner: w1.scanner, wallet: Keypair.generate(), sdk, prices: w1.prices, cfg: cfgWith(a.series, { tryRounds: 1 }), clock: () => T0, send: w1.send, store: memoryStore(), rounds: () => [{ pubkey: w1.roundKey, ladder: a.l }, { pubkey: k2, ladder: c.l }], log: () => {}, programId: key() });
  assert.match((await b1.tick()).skip, /not readable/);
});

test("ranking: a band off by less than the fees and margin does not rank its round", () => {
  const fair = [0.5, 0.5], crowd = [0.49, 0.51];
  assert.ok(mispricing(fair, crowd) > 0, "plain: any gap counts");
  assert.equal(mispricing(fair, crowd, 0.005, { buyBelow: 1 / 1.04, sellAbove: 1.04 }), 0, "inside the fees: nothing to do");
  assert.ok(mispricing([0.5, 0.5], [0.3, 0.7], 0.005, { buyBelow: 1 / 1.04 }) > 0);
});

test("an unsure buy in a round no longer ranked still gets its spend back", async () => {
  const off = fixture({ shift: 3 });
  const w = chain({ ...off, failSends: 1 });
  const wallet = Keypair.generate();
  let list = [{ pubkey: w.roundKey, ladder: off.l }];
  const b = createOdds({ connection: w.connection, scanner: w.scanner, wallet, sdk, prices: w.prices, cfg: cfgWith(off.series), clock: () => T0, send: w.send, store: memoryStore(), rounds: () => list, log: () => {}, programId: key() });
  await b.init();
  const mint = off.series.quoteMint.toBase58(), rk = w.roundKey.toBase58();
  assert.ok((await b.tick()).error);
  assert.ok(b.state().pending[rk]);
  // The round drops off the list (it locked); the buy did not land.
  list = [];
  const r = await b.tick();
  assert.equal(r.skip, "no round to trade");
  assert.equal(b.state().pending[rk], undefined);
  assert.equal(b.state().today.spent[mint] ?? 0n, 0n);
});

test("startOdds: off on mainnet", () => {
  const off = fixture({ shift: 3 });
  const w = chain(off);
  const logs = [];
  const own = Keypair.generate();
  const o = startOdds({ connection: w.connection, scanner: w.scanner, payer: Keypair.generate(), sdk, push: async () => ({}), programId: key(), log: (...a) => logs.push(a.join(" ")), Keypair, send: w.send, mainnet: true, env: { ODDS: "1", ODDS_SERIES: off.series.pubkey.toBase58() }, readKey: () => JSON.stringify([...own.secretKey]) });
  assert.equal(o, null);
  assert.ok(logs.some((l) => /not run on mainnet/.test(l)));
});
