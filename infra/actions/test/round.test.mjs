import { test } from "node:test";
import assert from "node:assert/strict";
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { stook } from "@sooth/sdk-solana";
import { COINS, NotFound, coinOf, hexBytes, nextIndex, resolveRound, roundSummary } from "../src/round.mjs";
import { health } from "../src/index.mjs";
import { account, fakeConn, feeMintBytes, houseBytes, key, ladderBytes, mintAccount, openLadder, seriesBytes } from "./fixtures.mjs";

// The SOL feed, as a FEED_OVERRIDES entry points KNOTS at it on devnet.
const SOL = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
/** 11:00 New York on Thursday 2026-12-03 (EST), in ms; that day's round closes 21:00 UTC. */
const THU_11_NY = Date.UTC(2026, 11, 3, 16, 0, 0);
const SETTLES = BigInt(Date.UTC(2026, 11, 3, 21, 0, 0) / 1000);

/** A devnet world for one coin: its mint, series, house and (optionally) today's round. */
function world({ houseRound = true, ladder = true, override = true } = {}) {
  const mint = key();
  const env = {
    DEVNET_MINTS: JSON.stringify({ KNOTS: mint.toBase58() }),
    FEED_OVERRIDES: override ? JSON.stringify({ KNOTS: { symbol: "SOL", name: "Solana", feedId: SOL, dp: 2 } }) : "",
  };
  const feedHex = override ? SOL : COINS.KNOTS.anchor.feedId;
  const feedId = hexBytes(feedHex);
  const series = stook.deriveSeries(feedId, mint, 0);
  const s = stook.decodeSeries(seriesBytes({ feedId, quoteMint: mint }));
  const index = nextIndex(s, THU_11_NY / 1000);
  const ladderKey = houseRound ? key() : stook.deriveLadderPda({ series, index });
  const l = openLadder({ series, feedId, quoteMint: mint, index, settlesAt: SETTLES });
  const accounts = new Map([
    [series.toBase58(), account(seriesBytes({ feedId, quoteMint: mint }))],
    [stook.deriveHouse(series).toBase58(), account(houseBytes({ series, quoteMint: mint, round: houseRound ? ladderKey : null }))],
    [mint.toBase58(), mintAccount(feeMintBytes())],
  ]);
  if (ladder) accounts.set(ladderKey.toBase58(), account(ladderBytes(l)));
  return { env, mint, series, ladderKey, l, index, accounts };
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
});

test("the house's round decodes to the expected ladder", async () => {
  const w = world();
  const r = await resolveRound(fakeConn(w.accounts), "KNOTS", w.env, THU_11_NY);
  assert.ok(r.series.equals(w.series));
  assert.ok(r.ladder.equals(w.ladderKey));
  assert.equal(r.status, "open");
  assert.equal(r.index, w.index);
  for (const f of ["opensAt", "locksAt", "settlesAt", "p0", "p0Expo", "stepBps", "feeBps", "decimals", "b", "varBandsE9", "depositTotal", "curveSeq", "openPositions", "sharedVault"]) assert.deepEqual(r.l[f], w.l[f], f);
  assert.deepEqual(r.l.payout, w.l.payout);
  assert.deepEqual(r.l.curve, w.l.curve);
  assert.equal(r.l.settledBin, null);
  assert.ok(r.l.quoteMint.equals(w.mint));
  assert.ok(r.mint.tokenProgram.equals(TOKEN_2022_PROGRAM_ID));
  assert.deepEqual(roundSummary(r), {
    coin: "KNOTS", feed: "SOL", series: w.series.toBase58(), ladder: w.ladderKey.toBase58(), index: w.index, status: "open",
    locksAt: Number(SETTLES) - 3600, settlesAt: Number(SETTLES), epoch: 1224, feeBps: 300,
  });
});

test("an idle house falls back to the series' next day", async () => {
  const w = world({ houseRound: false });
  const r = await resolveRound(fakeConn(w.accounts), "KNOTS", w.env, THU_11_NY);
  assert.ok(r.ladder.equals(stook.deriveLadderPda({ series: w.series, index: w.index })));
  assert.equal(stook.closeOf(r.s, r.index), SETTLES);
  assert.equal(r.status, "open");
});

test("a round not made yet reads as status none", async () => {
  const w = world({ houseRound: false, ladder: false });
  const r = await resolveRound(fakeConn(w.accounts), "KNOTS", w.env, THU_11_NY);
  assert.equal(r.l, null);
  assert.equal(r.status, "none");
  assert.equal(r.index, w.index);
});

test("the fee follows the epoch: nothing is kept between reads", async () => {
  const w = world();
  const conn = fakeConn(w.accounts, { epoch: 1_999 });
  assert.equal((await resolveRound(conn, "KNOTS", w.env, THU_11_NY)).mint.report.transferFee.bps, 300);
  conn.epoch = 2_000;
  assert.equal((await resolveRound(conn, "KNOTS", w.env, THU_11_NY)).mint.report.transferFee.bps, 500);
  assert.equal(conn.reads, 6); // two reads (accounts + epoch) and the ladder, each time
});

test("a house round from another series is refused", async () => {
  const w = world();
  const other = openLadder({ ...w.l, series: key(), feedId: hexBytes(SOL), quoteMint: w.mint, index: w.index, settlesAt: SETTLES });
  w.accounts.set(w.ladderKey.toBase58(), account(ladderBytes(other)));
  await assert.rejects(resolveRound(fakeConn(w.accounts), "KNOTS", w.env, THU_11_NY), /is not in series/);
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
