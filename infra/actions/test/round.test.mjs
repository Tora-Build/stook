import { test } from "node:test";
import assert from "node:assert/strict";
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { stook } from "@sooth/sdk-solana";
import { COINS, NotFound, Refused, coinOf, hexBytes, nextIndex, phaseOf, resolveRound, roundSummary } from "../src/round.mjs";
import { cachedHealth, health } from "../src/index.mjs";
import { account, fakeConn, feeMintBytes, houseBytes, key, ladderBytes, mintAccount, openLadder, seriesBytes } from "./fixtures.mjs";

// The SOL feed, as a FEED_OVERRIDES entry points KNOTS at it on devnet.
const SOL = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
/** 11:00 New York on Thursday 2026-12-03 (EST), in ms; that day's round closes 21:00 UTC. */
const THU_11_NY = Date.UTC(2026, 11, 3, 16, 0, 0);
const SETTLES = BigInt(Date.UTC(2026, 11, 3, 21, 0, 0) / 1000);
/** 21:30 UTC the same Thursday: after the bell, before a keeper has collected. */
const THU_AFTER_BELL = Date.UTC(2026, 11, 3, 21, 30, 0);
const DAY = 86_400n;

/**
 * A devnet world for one coin: its mint, series, house and (optionally) the
 * round whose bell is next at `now`. `house` is "today" (the house's money is
 * in that round), "idle", or "yesterday" (still in the round before it).
 */
function world({ house = "today", ladder = true, override = true, now = THU_11_NY, clock, status = "open" } = {}) {
  const mint = key();
  const env = {
    DEVNET_MINTS: JSON.stringify({ KNOTS: mint.toBase58() }),
    FEED_OVERRIDES: override ? JSON.stringify({ KNOTS: { symbol: "SOL", name: "Solana", feedId: SOL, dp: 2 } }) : "",
  };
  const feedHex = override ? SOL : COINS.KNOTS.anchor.feedId;
  const feedId = hexBytes(feedHex);
  const series = stook.deriveSeries(feedId, mint, 0);
  const sBytes = seriesBytes({ feedId, quoteMint: mint, clock });
  const s = stook.decodeSeries(sBytes);
  const index = nextIndex(s, now / 1000);
  const ladderKey = stook.deriveLadderPda({ series, index });
  const settlesAt = stook.closeOf(s, index);
  const l = openLadder({ series, feedId, quoteMint: mint, index, settlesAt, status, settledBin: status === "settled" ? 40 : null });
  const houseRound = house === "today" ? ladderKey : house === "yesterday" ? stook.deriveLadderPda({ series, index: index - 1 }) : null;
  const accounts = new Map([
    [series.toBase58(), account(sBytes)],
    [stook.deriveHouse(series).toBase58(), account(houseBytes({ series, quoteMint: mint, round: houseRound }))],
    [mint.toBase58(), mintAccount(feeMintBytes())],
  ]);
  if (ladder) accounts.set(ladderKey.toBase58(), account(ladderBytes(l)));
  if (house === "yesterday") {
    const y = openLadder({ series, feedId, quoteMint: mint, index: index - 1, settlesAt: stook.closeOf(s, index - 1), status: "settled", settledBin: 40 });
    accounts.set(houseRound.toBase58(), account(ladderBytes(y)));
  }
  return { env, mint, series, s, ladderKey, houseRound, l, index, accounts, feedId };
}

test("a symbol resolves to its devnet mint and the overriding feed", () => {
  const w = world();
  const c = coinOf("knots", w.env);
  assert.equal(c.key, "KNOTS");
  assert.ok(c.mint.equals(w.mint));
  assert.deepEqual(c.feed, { symbol: "SOL", name: "Solana", feedId: SOL, dp: 2 });
});

test("without an override the coin's own anchor feed is used", () => {
  const w = world({ override: false });
  assert.equal(coinOf("KNOTS", w.env).feed.feedId, COINS.KNOTS.anchor.feedId);
});

test("an unknown symbol, or a coin with no devnet mint, is NotFound", () => {
  const { env } = world();
  assert.throws(() => coinOf("NOPE", env), NotFound);
  assert.throws(() => coinOf("ZCAT", env), NotFound); // a street coin, but no devnet mint here
  assert.throws(() => coinOf("constructor", env), NotFound);
  assert.throws(() => coinOf("KNOTS", { DEVNET_MINTS: "not json" }), NotFound);
  // Valid JSON, but not a public key: a config error, never a chain read.
  assert.throws(() => coinOf("KNOTS", { DEVNET_MINTS: JSON.stringify({ KNOTS: "bad" }) }), NotFound);
  assert.throws(() => coinOf("KNOTS", { DEVNET_MINTS: JSON.stringify({ KNOTS: 7 }) }), NotFound);
});

test("vars set as JSON objects (a dashboard JSON var) work as strings do", () => {
  const w = world();
  const env = { DEVNET_MINTS: JSON.parse(w.env.DEVNET_MINTS), FEED_OVERRIDES: JSON.parse(w.env.FEED_OVERRIDES) };
  const c = coinOf("KNOTS", env);
  assert.ok(c.mint.equals(w.mint));
  assert.equal(c.feed.feedId, SOL);
});

test("an override feed id in upper case works, as it does in the app", () => {
  const w = world();
  const env = { ...w.env, FEED_OVERRIDES: JSON.stringify({ KNOTS: { symbol: "SOL", name: "Solana", feedId: SOL.toUpperCase(), dp: 2 } }) };
  const c = coinOf("KNOTS", env);
  assert.equal(c.feed.feedId, SOL);
  assert.ok(stook.deriveSeries(hexBytes(c.feed.feedId), c.mint, 0).equals(w.series));
});

test("the house's round decodes to the expected ladder", async () => {
  const w = world();
  const r = await resolveRound(fakeConn(w.accounts), "KNOTS", w.env, THU_11_NY);
  assert.ok(r.series.equals(w.series));
  assert.ok(r.ladder.equals(w.ladderKey));
  assert.ok(r.houseRound.equals(w.ladderKey));
  assert.equal(r.status, "open");
  assert.equal(r.phase, "live");
  assert.equal(r.index, w.index);
  for (const f of ["opensAt", "locksAt", "settlesAt", "p0", "p0Expo", "stepBps", "feeBps", "decimals", "b", "varBandsE9", "depositTotal", "curveSeq", "openPositions", "sharedVault"]) assert.deepEqual(r.l[f], w.l[f], f);
  assert.deepEqual(r.l.payout, w.l.payout);
  assert.deepEqual(r.l.curve, w.l.curve);
  assert.equal(r.l.settledBin, null);
  assert.ok(r.l.quoteMint.equals(w.mint));
  assert.ok(r.mint.tokenProgram.equals(TOKEN_2022_PROGRAM_ID));
  assert.deepEqual(roundSummary(r), {
    coin: "KNOTS", feed: "SOL", series: w.series.toBase58(), ladder: w.ladderKey.toBase58(), index: w.index, status: "open",
    phase: "live", houseRound: w.ladderKey.toBase58(),
    locksAt: Number(SETTLES) - 3600, settlesAt: Number(SETTLES), epoch: 1224, mintVerdict: "issuer-trusted", feeBps: 300,
  });
});

test("an idle house gives the same ladder as a busy one", async () => {
  const busy = world();
  const idle = world({ house: "idle" });
  const r = await resolveRound(fakeConn(idle.accounts), "KNOTS", idle.env, THU_11_NY);
  assert.equal(r.houseRound, null);
  assert.equal(r.index, busy.index);
  assert.ok(r.ladder.equals(stook.deriveLadderPda({ series: idle.series, index: idle.index })));
  assert.equal(stook.closeOf(r.s, r.index), SETTLES);
  assert.equal(r.status, "open");
});

test("after the bell, a house still in yesterday's round does not hold the link back", async () => {
  const w = world({ house: "yesterday", now: THU_AFTER_BELL });
  const r = await resolveRound(fakeConn(w.accounts), "KNOTS", w.env, THU_AFTER_BELL);
  assert.equal(stook.closeOf(r.s, r.index), SETTLES + DAY); // Friday's bell, as the app shows
  assert.ok(r.ladder.equals(w.ladderKey));
  assert.ok(r.houseRound.equals(w.houseRound));
  assert.ok(!r.ladder.equals(r.houseRound));
  assert.equal(r.phase, "live");
});

test("after the bell with tomorrow not made yet: phase none, the index still known", async () => {
  const w = world({ house: "yesterday", now: THU_AFTER_BELL, ladder: false });
  const r = await resolveRound(fakeConn(w.accounts), "KNOTS", w.env, THU_AFTER_BELL);
  assert.equal(r.l, null);
  assert.equal(r.phase, "none");
  assert.equal(r.index, w.index);
  assert.equal(roundSummary(r).index, w.index);
});

test("a weekday series on Saturday resolves to Monday", async () => {
  const sat = Date.UTC(2026, 11, 5, 16, 0, 0);
  const w = world({ clock: stook.CLOCK_NEW_YORK_WEEKDAYS, now: sat, house: "idle" });
  const r = await resolveRound(fakeConn(w.accounts), "KNOTS", w.env, sat);
  assert.equal(stook.closeOf(r.s, r.index), BigInt(Date.UTC(2026, 11, 7, 21, 0, 0) / 1000));
  assert.ok(r.ladder.equals(w.ladderKey));
});

test("a weekday series skips an NYSE holiday (Fri 25 Dec) and the weekend", async () => {
  const thu = Date.UTC(2026, 11, 24, 22, 0, 0); // after Thursday's bell
  const w = world({ clock: stook.CLOCK_NEW_YORK_WEEKDAYS, now: thu, house: "idle" });
  const r = await resolveRound(fakeConn(w.accounts), "KNOTS", w.env, thu);
  assert.equal(stook.closeOf(r.s, r.index), BigInt(Date.UTC(2026, 11, 28, 21, 0, 0) / 1000));
});

test("phase follows the app: locked after locksAt, then settled or void", async () => {
  const w = world();
  const lockedAt = Number(SETTLES) * 1000 - 1_800_000; // 30 min before the bell, past locksAt
  const r = await resolveRound(fakeConn(w.accounts), "KNOTS", w.env, lockedAt);
  assert.equal(r.status, "open");
  assert.equal(r.phase, "locked");
  for (const status of ["settled", "void", "seeding"]) {
    const x = world({ status });
    const y = await resolveRound(fakeConn(x.accounts), "KNOTS", x.env, THU_11_NY);
    assert.equal(y.phase, status === "seeding" ? "opening" : status);
    assert.equal(roundSummary(y).phase, y.phase);
  }
  assert.equal(phaseOf(null, 0), "none");
});

test("a refused mint is an error, never a 0 bps fee", async () => {
  const w = world();
  // Base mint + account type + an extension the program refuses (type 16).
  const data = feeMintBytes();
  new DataView(data.buffer).setUint16(166, 16, true);
  w.accounts.set(w.mint.toBase58(), mintAccount(data));
  assert.equal(stook.classifyMint(data, 1_224n).verdict, "refused");
  await assert.rejects(resolveRound(fakeConn(w.accounts), "KNOTS", w.env, THU_11_NY), Refused);
  const res = await health(new URL("https://x/api/health?coin=KNOTS"), w.env, fakeConn(w.accounts));
  assert.equal(res.status, 409);
});

test("the fee follows the epoch: nothing is kept between reads", async () => {
  const w = world();
  const conn = fakeConn(w.accounts, { epoch: 1_999 });
  assert.equal((await resolveRound(conn, "KNOTS", w.env, THU_11_NY)).mint.report.transferFee.bps, 300);
  conn.epoch = 2_000;
  assert.equal((await resolveRound(conn, "KNOTS", w.env, THU_11_NY)).mint.report.transferFee.bps, 500);
  assert.equal(conn.reads, 6); // two reads (accounts + epoch) and the ladder, each time
});

test("a ladder that is not the PDA's series and day is refused", async () => {
  const w = world();
  const other = openLadder({ ...w.l, series: key(), feedId: hexBytes(SOL), quoteMint: w.mint, index: w.index, settlesAt: SETTLES });
  w.accounts.set(w.ladderKey.toBase58(), account(ladderBytes(other)));
  await assert.rejects(resolveRound(fakeConn(w.accounts), "KNOTS", w.env, THU_11_NY), /is not day/);
  const wrongDay = openLadder({ ...w.l, series: w.series, feedId: hexBytes(SOL), quoteMint: w.mint, index: w.index + 1, settlesAt: SETTLES });
  w.accounts.set(w.ladderKey.toBase58(), account(ladderBytes(wrongDay)));
  await assert.rejects(resolveRound(fakeConn(w.accounts), "KNOTS", w.env, THU_11_NY), /is not day/);
});

test("a missing series is NotFound", async () => {
  const w = world();
  w.accounts.delete(w.series.toBase58());
  await assert.rejects(resolveRound(fakeConn(w.accounts), "KNOTS", w.env, THU_11_NY), NotFound);
});

test("/api/health: an unknown symbol gives 404 JSON, a known one the round", async () => {
  const w = world();
  const conn = fakeConn(w.accounts);
  const miss = await health(new URL("https://x/api/health?coin=NOPE"), w.env, conn);
  assert.equal(miss.status, 404);
  assert.equal(miss.headers.get("content-type"), "application/json");
  assert.deepEqual(await miss.json(), { ok: false, error: "unknown coin: NOPE" });
  assert.equal(conn.reads, 0);

  const hit = await health(new URL("https://x/api/health"), { ...w.env, HEALTH_COIN: "KNOTS" }, conn);
  assert.equal(hit.status, 200);
  const j = await hit.json();
  assert.equal(j.ok, true);
  assert.equal(j.ladder, w.ladderKey.toBase58());
  assert.equal(j.status, "open");
  assert.ok(!JSON.stringify(j).includes(w.mint.toBase58()), "no mint in the answer");
});

test("/api/health: a failed chain read is a 502 without the upstream's text", async () => {
  const w = world();
  const conn = { ...fakeConn(w.accounts), async getEpochInfo() { throw new Error("upstream https://key@host failed"); } };
  const orig = console.error; console.error = () => {};
  try {
    const r = await health(new URL("https://x/api/health?coin=KNOTS"), w.env, conn);
    assert.equal(r.status, 502);
    assert.deepEqual(await r.json(), { ok: false, error: "chain read failed" });
  } finally { console.error = orig; }
});

/** A Cache stand-in: keeps what is put, by URL. */
function fakeCache() {
  const m = new Map();
  return { m, async match(k) { const v = m.get(k.url); return v ? new Response(v.body, v.init) : undefined; },
    async put(k, res) { m.set(k.url, { body: await res.text(), init: { status: res.status, headers: res.headers } }); } };
}

test("/api/health is kept at the edge per coin; a loop does not reach the chain", async () => {
  const w = world();
  const conn = fakeConn(w.accounts);
  const cache = fakeCache();
  const run = (url, env) => health(url, env, conn);
  const url = new URL("https://x/api/health?coin=knots");
  const a = await cachedHealth(url, w.env, undefined, cache, run);
  assert.equal(a.status, 200);
  const reads = conn.reads;
  for (let i = 0; i < 5; i++) {
    const b = await cachedHealth(new URL("https://x/api/health?coin=KNOTS"), w.env, undefined, cache, run);
    assert.equal(b.status, 200);
    assert.equal(b.headers.get("cache-control"), "no-store");
    assert.equal((await b.json()).ladder, w.ladderKey.toBase58());
  }
  assert.equal(conn.reads, reads);
  assert.equal([...cache.m.values()][0].init.headers.get("cache-control"), "max-age=10");
  // An unknown coin is neither kept nor read.
  assert.equal((await cachedHealth(new URL("https://x/api/health?coin=NOPE"), w.env, undefined, cache, run)).status, 404);
  assert.equal(cache.m.size, 1);
});

test("/api/health: a 502 is not kept", async () => {
  const cache = fakeCache();
  const run = async () => new Response("{}", { status: 502 });
  await cachedHealth(new URL("https://x/api/health?coin=KNOTS"), {}, undefined, cache, run);
  assert.equal(cache.m.size, 0);
});
