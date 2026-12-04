// The 15-minute rounds: made ahead, settle and open on one posted price, our
// deposit claimed and the round closed at once, old price accounts closed,
// one CoinGecko request per learn pass, and the day's counts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { stook, SOOTH_CORE_PROGRAM_ID } from "@sooth/sdk-solana";
import { createKeeper, watch } from "../src/index.mjs";
import { geckoPrices, geckoRouted } from "../src/gecko.mjs";
import {
  rushToCreate, parseRushSeries, roundSpan, txFee, decodeLadderBrief, decodePostedSlice, LADDER_BRIEF_SLICE, POSTED_SLICE,
  postedMaxAge, createStats, RUSH_DEPOSIT_DEFAULT, potState, potLine, potPausedNote, parseRushHouse,
  parseRushHours, rushHoursFrom, roundInHours, nextHoursStart, newYorkLabel,
} from "../src/rush.mjs";

const key = () => Keypair.generate().publicKey;
const feedId = stook.postedFeedId("zcash");
const feedHex = Buffer.from(feedId).toString("hex");
const P = 900, T0 = 1_800_000_000n - (1_800_000_000n % 900n); // a close
const silenced = async (fn) => {
  const { log, error } = console;
  console.log = console.error = () => {};
  try { return await fn(); } finally { console.log = log; console.error = error; }
};
const DISC = {
  settle: [124, 60, 106, 236], open: [88, 129, 233, 84], void: [210, 181, 54, 242], create: [165, 10, 127, 30],
  claimLp: [173, 17, 30, 112], close: [20, 102, 63, 170], sweep: [85, 148, 67, 229],
  houseStart: [56, 166, 149, 86], collectRound: [57, 8, 141, 241], houseCollect: [221, 204, 176, 83],
};
const kindOf = (ix) => {
  if (!ix.programId.equals(SOOTH_CORE_PROGRAM_ID)) return null;
  const head = [...ix.data.subarray(0, 4)];
  return Object.entries(DISC).find(([, d]) => d.every((b, i) => b === head[i]))?.[0] ?? "other";
};
const kinds = (tx) => tx.instructions.map(kindOf).filter(Boolean);
const series = (over = {}) => ({ feedId, quoteMint: key(), periodSecs: P, closeSecs: 0, clock: stook.CLOCK_UTC, active: true, observations: 30, varWad: 1n, lastAt: T0 - 900n, ...over });

test("rounds are made 10 to 2 minutes before they open, one span before their close", () => {
  const s = series();
  assert.equal(roundSpan(stook, 900), 3600n);
  assert.equal(roundSpan(stook, 0), 86_400n);
  assert.equal(roundSpan(stook, 6 * 3600 + 1), 86_400n);
  // Five minutes before close k: round k+4 opens at close k, in 300 s.
  const k = stook.indexAtOrBefore(s, T0);
  assert.deepEqual(rushToCreate(stook, s, T0 - 300n), [{ index: k + 4, opensAt: T0, settlesAt: T0 + 3600n }]);
  assert.equal(rushToCreate(stook, s, T0 - 601n).length, 0, "too early");
  assert.equal(rushToCreate(stook, s, T0 - 119n).length, 0, "too late: it would not open on the close");
  assert.equal(rushToCreate(stook, { ...s, periodSecs: 0 }, T0 - 300n).length, 0, "not for a daily series");
});

test("RUSH_SERIES, fees, slices", () => {
  const a = key().toBase58(), b = key().toBase58();
  assert.deepEqual([...parseRushSeries(` ${a}, ${b} `)], [a, b]);
  assert.equal(parseRushSeries("").size, 0);
  assert.throws(() => parseRushSeries("nonsense!"));
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }));
  assert.equal(txFee(tx), 5_000n + 300n);
  assert.equal(txFee(new Transaction()), 5_000n);
  // The brief is the same three numbers decodeLadder reads.
  const data = new Uint8Array(stook.LADDER_SIZE);
  data.set(stook.LADDER_DISCRIMINATOR);
  const v = new DataView(data.buffer);
  v.setUint32(640, 4242, true); v.setUint32(644, 3, true); v.setUint32(648, 1, true);
  const full = stook.decodeLadder(data);
  const brief = decodeLadderBrief(data.subarray(LADDER_BRIEF_SLICE.offset, LADDER_BRIEF_SLICE.offset + LADDER_BRIEF_SLICE.length));
  assert.deepEqual(brief, { index: full.index, openPositions: full.openPositions, openTranches: full.openTranches });
  assert.deepEqual([brief.index, brief.openPositions, brief.openTranches], [4242, 3, 1]);
  const posted = new Uint8Array(stook.POSTED_SIZE);
  posted.set(feedId, 8); new DataView(posted.buffer).setBigInt64(48, 1_799_000_000n, true);
  const p = decodePostedSlice(posted.subarray(POSTED_SLICE.offset, POSTED_SLICE.offset + POSTED_SLICE.length));
  assert.deepEqual([Buffer.from(p.feedId).toString("hex"), p.at], [feedHex, 1_799_000_000n]);
  assert.equal(postedMaxAge({}), 8n * 86_400n + 3600n);
});

/** A chain of mocks around one rush series. `log` records every write, in order. */
function world({ s = series(), ladders = {}, extra = new Map(), sdkOver = {}, now = T0 + 30n, rush = true, hermes, rushHouse = false, notify, houses = [], more = [], keeperOver = {} } = {}) {
  const payer = Keypair.generate(), S = key();
  // More 15-minute series in RUSH_SERIES (another coin's table): [key, series].
  const others = more.map((x) => [key(), x]);
  const log = [], posted = new Set(), scans = { positions: 0, ladderReads: 0 };
  const mint = { owner: TOKEN_2022_PROGRAM_ID, data: Object.assign(new Uint8Array(82), { 44: 9 }) };
  const accounts = new Map([
    [S.toBase58(), { data: s }],
    [s.quoteMint.toBase58(), mint],
    [stook.deriveProtocolConfig().toBase58(), { data: { treasury: key() } }],
    [stook.deriveMintApproval(s.quoteMint).toBase58(), { data: new Uint8Array(1) }],
    [getAssociatedTokenAddressSync(s.quoteMint, payer.publicKey, false, TOKEN_2022_PROGRAM_ID).toBase58(), { data: new Uint8Array(165) }],
    ...others.flatMap(([k, x]) => [
      [k.toBase58(), { data: x }],
      [x.quoteMint.toBase58(), mint],
      [stook.deriveMintApproval(x.quoteMint).toBase58(), { data: new Uint8Array(1) }],
      [getAssociatedTokenAddressSync(x.quoteMint, payer.publicKey, false, TOKEN_2022_PROGRAM_ID).toBase58(), { data: new Uint8Array(165) }],
    ]),
    ...extra,
  ]);
  const all = Object.values(ladders).flat();
  for (const l of all) { l.series ??= S; l.quoteMint ??= s.quoteMint; accounts.set(l.pubkey.toBase58(), { data: l }); }
  const sdk = {
    ...stook, decodeLadder: (d) => d, decodeSeries: (d) => d, decodeProtocolConfig: (d) => d, decodeLadderPosition: (d) => d, decodeLadderBrief: (d) => d, decodeHouse: (d) => d,
    classifyMint: () => ({ transferFee: undefined }), maxGrossFor: (seed) => seed, ...sdkOver,
  };
  const keeper = createKeeper({
    payer, sdk, rush: rush ? new Set([S.toBase58(), ...others.map(([k]) => k.toBase58())]) : new Set(), rushHouse, notify, priority: 1_000, nowSecs: () => now, ...keeperOver,
    connection: { async getAccountInfo(k) { if (all.some((l) => l.pubkey.equals(k))) scans.ladderReads++; return accounts.get(k.toBase58()) ?? null; } },
    scanner: {
      async getProgramAccounts(_p, { filters }) {
        for (const status of ["seeding", "open", "settled", "void"]) {
          if (JSON.stringify(filters) === JSON.stringify(stook.ladderFilters(status))) return (ladders[status] ?? []).map((l) => ({ pubkey: l.pubkey, account: { data: l } }));
        }
        if (JSON.stringify(filters) === JSON.stringify(stook.houseFilters())) return houses.map((h) => ({ pubkey: h.pubkey, account: { data: h } }));
        const pos = all.find((l) => JSON.stringify(filters) === JSON.stringify(stook.positionFilters(l.pubkey)));
        if (pos) { scans.positions++; return (pos.positions ?? []).map((p) => ({ pubkey: key(), account: { data: p } })); }
        return [];
      },
    },
    hermes: hermes ?? (async (path) => {
      const at = Number(path.split("/").pop());
      return { parsed: { id: feedHex, price: { price: "4500000000", conf: "0", expo: -8, publish_time: at }, metadata: { prev_publish_time: at - 1 }, pool: true }, vaas: { posted: { at, exists: posted.has(at) } } };
    }),
    sendTx: async (tx) => { log.push(...kinds(tx).map((k) => `send ${k}`)); return "sig"; },
    postAndConsume: async (vaas, _f, makeIxs) => { log.push(`post ${kindOf(makeIxs(key())[0])}${vaas.posted.exists ? "" : " +account"}`); posted.add(vaas.posted.at); return "sig"; },
  });
  return { keeper, log, payer, S, accounts, scans, posted, others };
}

const round = (over) => ({ pubkey: key(), creator: key(), feedId, stepBps: 100, p0Expo: -8, openPositions: 0, openTranches: 0, feesCreator: 0n, feesProtocol: 0n, ...over });

test("at a close: settle, then the open on the same posted price, before a void; and our round is finished at once", async () => {
  const T = T0;
  const settling = round({ status: "open", opensAt: T - 3600n, locksAt: T - 150n, settlesAt: T, openTranches: 1 });
  const opening = round({ status: "seeding", opensAt: T, locksAt: T + 3450n, settlesAt: T + 3600n });
  const stale = round({ status: "seeding", opensAt: T - 7200n, locksAt: T - 3750n, settlesAt: T - 3600n, series: key() });
  const w = world({ ladders: { seeding: [stale, opening], open: [settling] } });
  settling.creator = w.payer.publicKey;
  w.accounts.set(stook.deriveLadderTranche(settling.pubkey, w.payer.publicKey, 0).toBase58(), { data: new Uint8Array(1) });
  assert.equal(await silenced(() => w.keeper.pass()), 0);
  // One price account for the close; the void waits behind the open.
  assert.deepEqual(w.log.slice(0, 3), ["post settle +account", "post open", "send void"]);
  // Then our round: our deposit back, the treasury's token account, the close.
  assert.deepEqual(w.log.slice(3), ["send claimLp", "send close"]);
  const t = w.keeper.stats.today();
  assert.deepEqual([t.onTime, t.late, t.posted, t.extraPosted, t.closed, t.maxLateSecs], [1, 0, 1, 0, 1, 30]);
  assert.ok(t.feeLamports > 0n);
});

test("a late open is counted, with its extra price account", async () => {
  const T = T0;
  const opening = round({ status: "seeding", opensAt: T, locksAt: T + 3450n, settlesAt: T + 3600n });
  const w = world({ ladders: { seeding: [opening] }, now: T + 400n, rush: false });
  assert.equal(await silenced(() => w.keeper.pass()), 0);
  assert.deepEqual(w.log, ["post open +account"]);
  const t = w.keeper.stats.today();
  assert.deepEqual([t.onTime, t.late, t.posted, t.extraPosted, t.maxLateSecs], [0, 1, 1, 1, 400]);
  assert.match(w.keeper.stats.line(), /0 on time, 1 late \(max 400s/);
});

test("rush rounds are made ahead, funded by our deposit, once; a warming or unlisted series gets none", async () => {
  const k = stook.indexAtOrBefore(series(), T0);
  // createLadderIx records what it was asked for.
  const run = async (over) => {
    const sent = [];
    const w = world({ now: T0 - 300n, sdkOver: { createLadderIx: (a) => { sent.push(a); return stook.createLadderIx(a); } }, ...over });
    await silenced(() => w.keeper.pass());
    return { sent, w };
  };
  const { sent, w } = await run({});
  assert.equal(sent.length, 1);
  assert.equal(sent[0].index, k + 4);
  assert.equal(sent[0].seed, BigInt(RUSH_DEPOSIT_DEFAULT) * 10n ** 9n);
  assert.equal(sent[0].issuerTrusted, true);
  assert.ok(sent[0].creator.equals(w.payer.publicKey));
  assert.deepEqual(w.log, ["send create"]);
  assert.equal(await silenced(() => w.keeper.pass()), 0);
  assert.equal(sent.length, 1, "made once");
  assert.equal(w.keeper.stats.today().created, 1);
  assert.equal((await run({ s: series({ observations: 3 }) })).sent.length, 0, "warming up: it could not open");
  assert.equal((await run({ rush: false })).sent.length, 0, "a series not in RUSH_SERIES keeps its own flow");
});

test("clear-up: our deposit is claimed at once; a round left with a winner is not read again until its count moves", async () => {
  const done = round({ status: "settled", opensAt: T0 - 7200n, locksAt: T0 - 3750n, settlesAt: T0 - 3600n, openTranches: 1 });
  const winner = round({ status: "settled", opensAt: T0 - 7200n, locksAt: T0 - 3750n, settlesAt: T0 - 3600n, openTranches: 1, openPositions: 1, positions: [{ owner: key(), shape: { lo: 0, hi: 0, h: 1 } }] });
  const settled = [done, winner];
  const w = world({ ladders: { settled }, sdkOver: { owedTo: () => 5n } });
  for (const l of [done, winner]) {
    l.creator = w.payer.publicKey;
    w.accounts.set(stook.deriveLadderTranche(l.pubkey, w.payer.publicKey, 0).toBase58(), { data: new Uint8Array(1) });
  }
  assert.equal(await silenced(() => w.keeper.clearUp()), 0);
  assert.deepEqual(w.log, ["send claimLp", "send close", "send claimLp"]);
  // The mock's counts stand for what the chain would show after the sends.
  Object.assign(done, { openTranches: 0 }); Object.assign(winner, { openTranches: 0 });
  w.accounts.delete(stook.deriveLadderTranche(winner.pubkey, w.payer.publicKey, 0).toBase58());
  // `done` is gone once closed.
  settled.splice(settled.indexOf(done), 1);
  const before = { ...w.scans };
  w.log.length = 0;
  await silenced(() => w.keeper.clearUp());
  assert.equal(w.scans.positions, before.positions, "the winner's positions are not scanned again");
  assert.equal(w.scans.ladderReads, before.ladderReads, "nor the round read");
  assert.deepEqual(w.log, []);
  winner.openPositions = 0; // the winner collected
  w.log.length = 0;
  await silenced(() => w.keeper.clearUp());
  assert.ok(w.log.includes("send close"), "then it closes");
});

test("daily: price accounts past 8 days and an hour are closed, eight to a transaction", async () => {
  const now = T0;
  const cutoff = now - (8n * 86_400n + 3600n);
  const rows = [...Array.from({ length: 20 }, (_, i) => cutoff - 60n * BigInt(i + 1)), cutoff, cutoff + 600n, now - 900n].map((at) => {
    const d = new Uint8Array(48); d.set(feedId, 0); new DataView(d.buffer).setBigInt64(40, at, true);
    return { pubkey: key(), account: { data: d } };
  });
  const closed = [];
  const payer = Keypair.generate();
  let asked;
  const k = createKeeper({
    payer, nowSecs: () => now, connection: { getAccountInfo: async () => null },
    // This keeper is the poster.
    scanner: { async getProgramAccounts(_p, cfg) { asked = cfg; return rows; } },
    sdk: { ...stook, POSTER: payer.publicKey, closePostedPriceIx: (a) => { closed.push(a); return new TransactionInstruction({ programId: SOOTH_CORE_PROGRAM_ID, keys: [], data: Buffer.alloc(8) }); } },
    sendTx: async (tx) => { assert.ok(tx.instructions.length <= 8 + 2); return "sig"; },
    postAndConsume: async () => { throw new Error("no posts"); },
  });
  assert.equal(await silenced(() => k.daily()), 0);
  assert.equal(closed.length, 20, "only those older than the cutoff");
  const old = new Set(rows.slice(0, 20).map((r) => r.pubkey.toBase58()));
  assert.ok(closed.every((c) => old.has(c.posted.toBase58()) && c.closer.equals(payer.publicKey) && c.poster.equals(payer.publicKey)));
  assert.deepEqual(asked.dataSlice, POSTED_SLICE);
  assert.equal(k.stats.today().postedClosed, 20);
  // watch runs it once a day.
  let dailies = 0;
  const fake = { learn: async () => 0, pass: async () => 0, clearUp: async () => 0, daily: async () => { dailies++; return 0; } };
  let t = 0;
  await silenced(() => watch(fake, { interval: 0, beat: () => {}, passes: 5, sleep: async () => { t += 12 * 3_600_000; }, clock: () => t }));
  assert.equal(dailies, 3);
});

test("learn: one CoinGecko request serves every close of a 15-minute series this pass", async () => {
  const realNow = BigInt(Math.floor(Date.now() / 1000));
  const base = { feedId, quoteMint: key(), periodSecs: P, closeSecs: 0, clock: stook.CLOCK_UTC, active: true, observations: 30, varWad: 5n };
  const latest = stook.indexAtOrBefore(base, realNow - 60n);
  let s = { ...base, lastAt: stook.closeOf(base, latest - 10) };
  const pubkey = key();
  // Five-minute points, each 30 s after the grid.
  const from = Number(s.lastAt) - 1200, points = [];
  for (let t = from; t <= Number(realNow); t += 300) points.push([(t + 30) * 1000, 450 + (t % 7)]);
  let requests = 0;
  const get = async (url) => { requests++; assert.match(url, /market_chart\/range/); return { ok: true, json: async () => ({ prices: points }) }; };
  const connection = { async getAccountInfo(k) { return k.equals(pubkey) ? { data: s } : null; } };
  const gecko = geckoPrices(connection, { get, key: undefined });
  const fallback = async () => { throw new Error("not a CoinGecko feed"); };
  const posts = [];
  const k = createKeeper({
    connection, payer: Keypair.generate(), sdk: { ...stook, decodeSeries: (d) => d },
    scanner: { async getProgramAccounts() { return [{ pubkey, account: { data: s } }]; } },
    hermes: geckoRouted(gecko, fallback), prefetch: (f, ats) => gecko.prefetch(f, ats),
    sendTx: async () => { throw new Error("no sends"); },
    postAndConsume: async (_v, _f, mk) => {
      const index = mk(pubkey)[0].data.readUInt32LE(8);
      posts.push(index); s = { ...s, observations: s.observations + 1, lastAt: stook.closeOf(s, index) };
      return "sig";
    },
  });
  assert.equal(await silenced(() => k.learn()), 0);
  assert.deepEqual(posts, Array.from({ length: 10 }, (_, i) => latest - 9 + i), "ten closes, in order");
  assert.equal(requests, 1, "one request for all ten");
});

test("the day's counts: lost and locked SOL", () => {
  let t = Date.UTC(2026, 11, 4, 12);
  const st = createStats(() => t);
  st.fee(5_000); st.lock(1_000_000_000n); st.lock(-400_000_000n); st.posted(true); st.open(12n, false);
  assert.match(st.line(), /SOL lost 0\.0000, locked 0\.6000 \(since start 0\.6000\)/);
  assert.match(st.line(), /posted 1 \(1 extra\)/);
  t += 86_400_000;
  assert.match(st.line(), /opens 0 on time, 0 late .* locked 0\.0000 \(since start 0\.6000\)/);
});

// ── the shared pot (RUSH_HOUSE=1) ────────────────────────────────────────────

const UNIT9 = 10n ** 9n; // the mock coin has 9 decimals
/** A pot of `value` whole tokens, `live` rounds out at 1% each, at its peak. */
function pot(S, { value = 100_000n, live = 4, peakOff = 0n, queued = false, now = T0 - 300n } = {}) {
  const inRound = (value * UNIT9 * BigInt(live)) / 100n, assets = value * UNIT9 - inRound, totalShares = value * UNIT9 * 1_000_000n;
  const peak = stook.sharePrice(value * UNIT9, totalShares);
  return {
    series: S, quoteMint: null, vault: key(), round: live ? key() : null, rentPayer: key(), assets, inRound,
    pendingDeposits: queued ? UNIT9 : 0n, claimable: 0n, totalShares, pendingWithdrawShares: 0n, epoch: 3, generation: 0, lastIndex: 0,
    feeEma: 0n, opensAfter: 0n, liveRounds: live, peakPrice: peak + (peak * peakOff) / 100n, drainedDay: stook.drainDay(now),
  };
}
function potWorld(over = {}, potOver = {}) {
  const w0 = world({ now: T0 - 300n, rushHouse: true, ...over });
  const h = pot(w0.S, potOver);
  w0.accounts.set(stook.deriveHouse(w0.S).toBase58(), { data: h });
  return { ...w0, h };
}

test("RUSH_HOUSE=1: a 15-minute round is started from the pot, 1% of it, with no deposit of ours", async () => {
  assert.equal(parseRushHouse("1"), true);
  assert.equal(parseRushHouse(""), false);
  const started = [], created = [];
  const w = potWorld({ sdkOver: { houseStartIx: (r, c, i) => { started.push({ r, c, i }); return stook.houseStartIx(r, c, i); }, createLadderIx: (a) => { created.push(a); return stook.createLadderIx(a); } } });
  assert.equal(await silenced(() => w.keeper.pass()), 0);
  const k = stook.indexAtOrBefore(series(), T0);
  assert.equal(created.length, 0, "no deposit of ours");
  assert.equal(started.length, 1);
  assert.equal(started[0].i, k + 4);
  assert.ok(started[0].r.house.equals(stook.deriveHouse(w.S)) && started[0].r.series.equals(w.S) && started[0].c.equals(w.payer.publicKey));
  assert.deepEqual(w.log, ["send houseStart"]);
  assert.equal(w.keeper.stats.today().created, 1);
  // The health line shows the series and its pot.
  assert.match(w.keeper.line(), /; ZCAT 15m: 1 made today, pot: 100,000 ZCAT, 4 live \(4,000 in rounds\), peak 0\.0%, ok$/);
});

test("a round the pot may not start is skipped, logged once, and not a failure; a pause is told once", async () => {
  const notes = [];
  // 25% under its peak: paused.
  const w = potWorld({ notify: (t) => notes.push(t) }, { peakOff: 34n });
  const lines = [];
  const { log } = console;
  console.log = (...a) => lines.push(a.join(" "));
  try {
    assert.equal(await w.keeper.pass(), 0);
    assert.equal(await w.keeper.pass(), 0);
  } finally { console.log = log; }
  assert.deepEqual(w.log, [], "nothing sent");
  assert.equal(lines.filter((l) => l.includes("pot skips it (paused")).length, 1, "logged once");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(notes.length, 1);
  assert.match(notes[0], /Cone pot is paused/);
  assert.ok(!notes[0].includes("\u2014"), "no em dash");
  assert.match(w.keeper.line(), /PAUSED, rearm needed/);
  // The drain window and the live cap are skips too.
  const full = potWorld({}, { live: 8 });
  assert.equal(await silenced(() => full.keeper.pass()), 0);
  assert.deepEqual(full.log, []);
});

test("a series with no pot yet keeps our deposit; a round that exists is left as it is (the cutover)", async () => {
  const created = [];
  const w = world({ now: T0 - 300n, rushHouse: true, sdkOver: { createLadderIx: (a) => { created.push(a); return stook.createLadderIx(a); } } });
  assert.equal(await silenced(() => w.keeper.pass()), 0);
  assert.equal(created.length, 1, "no pot: our deposit");
  const k = stook.indexAtOrBefore(series(), T0);
  const p = potWorld();
  p.accounts.set(stook.deriveLadderPda({ series: p.S, index: k + 4 }).toBase58(), { data: new Uint8Array(1) });
  assert.equal(await silenced(() => p.keeper.pass()), 0);
  assert.deepEqual(p.log, [], "an own-vault round from before the pot finishes as it is");
});

test("a pot's round is booked home to the pot right after it settles, then closed", async () => {
  const T = T0;
  const settling = round({ status: "open", opensAt: T - 3600n, locksAt: T - 150n, settlesAt: T, openTranches: 1, sharedVault: true });
  const w = potWorld({ ladders: { open: [settling] }, now: T + 30n }, { live: 5, queued: true });
  settling.creator = w.payer.publicKey;
  const house = stook.deriveHouse(w.S);
  // A pot's round keeps its money in the pot's vault, signed for by the house.
  settling.vault = stook.deriveHouseVault(house);
  settling.authorityBump = PublicKey.findProgramAddressSync([Buffer.from("house"), w.S.toBuffer()], SOOTH_CORE_PROGRAM_ID)[1];
  w.accounts.set(stook.deriveLadderTranche(settling.pubkey, house, 0).toBase58(), { data: new Uint8Array(1) });
  assert.equal(await silenced(() => w.keeper.pass()), 0);
  assert.deepEqual(w.log, ["post settle +account", "send collectRound", "send close"]);
  // Our own deposit is not claimed: the round has none.
  assert.ok(!w.log.includes("send claimLp"));
});

test("the daily house loop leaves a pot alone", async () => {
  const S = key();
  // Idle (no live round), so only its series says it is a pot.
  const h = { ...pot(S, { live: 0 }), pubkey: key() };
  const w = world({ houses: [h], extra: new Map([[h.pubkey.toBase58(), { data: h }], [S.toBase58(), { data: series() }]]) });
  assert.equal(await silenced(() => w.keeper.pass()), 0);
  assert.deepEqual(w.log, []);
});

test("a pot still in a round it began as a daily house: the daily loop collects it, then starts nothing", async () => {
  const T = T0;
  // A round of another series that opens now, so the pass runs the house loop.
  const opening = round({ status: "seeding", opensAt: T, locksAt: T + 3450n, settlesAt: T + 3600n, series: key() });
  const houses = [];
  const w = world({ rush: false, ladders: { seeding: [opening] }, houses });
  const old = round({ status: "settled", opensAt: T - 86_400n, locksAt: T - 600n, settlesAt: T - 300n });
  const s = w.accounts.get(w.S.toBase58()).data;
  const h = { ...pot(w.S, { live: 0 }), round: old.pubkey, quoteMint: s.quoteMint, pubkey: key() };
  houses.push(h);
  w.accounts.set(h.pubkey.toBase58(), { data: h });
  w.accounts.set(old.pubkey.toBase58(), { data: old });
  await silenced(() => w.keeper.pass());
  assert.ok(w.log.includes("send houseCollect"), w.log.join(", "));
  assert.ok(!w.log.includes("send houseStart"), "a pot's rounds are started by the 15-minute code");
});

test("a pot round not settled an hour after its close is told once; on devnet it voids after two hours", async () => {
  const notes = [];
  const stuck = round({ status: "open", opensAt: T0 - 7_200n, locksAt: T0 - 3_750n, settlesAt: T0 - 3_600n, sharedVault: true });
  const w = world({ rush: false, ladders: { open: [stuck] }, notify: async (t) => { notes.push(t); }, now: T0 + 30n });
  await silenced(() => w.keeper.pass());
  await silenced(() => w.keeper.pass());
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(notes.filter((t) => /not settled/.test(t)).length, 1, notes.join(" | "));
  assert.equal(stook.nextStep(stuck, T0 + 3_600n), "void", "two hours after the close");
  assert.equal(stook.nextStep(stuck, T0 + 3_600n, true), "settle", "a mainnet build waits a week");
  assert.equal(stook.nextStep({ ...stuck, sharedVault: false }, T0 + 3_600n), "settle", "an own-vault round waits a week");
});

test("the pot's health segment and its pause note", () => {
  const h = pot(key(), { value: 98_400n, live: 5 });
  const st = potState(stook, { ...h, inRound: 4_920n * UNIT9, assets: (98_400n - 4_920n) * UNIT9 });
  assert.equal(potLine(st, 9, "ZCAT"), "pot: 98,400 ZCAT, 5 live (4,920 in rounds), peak 0.0%, ok");
  const down = potState(stook, { ...h, peakPrice: (h.peakPrice * 1016n) / 1000n });
  assert.match(potLine(down, 9), /^pot: 98,400, 5 live \(4,920 in rounds\), peak -1\.[56]%, ok$/);
  const paused = potState(stook, { ...h, peakPrice: h.peakPrice * 2n, pendingDeposits: 1n });
  assert.equal(paused.paused, true);
  assert.match(potLine(paused, 9, "ZCAT"), /PAUSED, rearm needed, queue waits for the drain$/);
  assert.match(potPausedNote(paused, 9, "ZCAT"), /50\.0% under its peak/);
});

// ── two tables, and trading hours ────────────────────────────────────────────

const nvdaFeed = stook.postedFeedId("nvidia-xstock");

test("two series: each its own pot or deposit, and one health segment each", async () => {
  const started = [], created = [];
  const si = series({ feedId: nvdaFeed });
  const w = potWorld({ more: [si], sdkOver: {
    houseStartIx: (r, c, i) => { started.push(r.series.toBase58()); return stook.houseStartIx(r, c, i); },
    createLadderIx: (a) => { created.push(a.series.toBase58()); return stook.createLadderIx(a); },
  } });
  assert.equal(await silenced(() => w.keeper.pass()), 0);
  // ZCAT has a pot, SI has none yet: SI keeps our deposit.
  assert.deepEqual(started, [w.S.toBase58()]);
  assert.deepEqual(created, [w.others[0][0].toBase58()]);
  const line = w.keeper.line();
  assert.match(line, /; ZCAT 15m: 1 made today, pot: 100,000 ZCAT/);
  assert.match(line, /; SI 15m: 1 made today, deposit 1000 a round/);
});

test("RUSH_HOURS: parsed in New York time; a round must fit inside them on a trading day", () => {
  assert.equal(parseRushHours(""), null);
  assert.equal(parseRushHours("always"), null);
  assert.deepEqual(parseRushHours("09:30-16:00"), { from: 570, to: 960, text: "09:30-16:00" });
  assert.throws(() => parseRushHours("16:00-09:30"));
  assert.throws(() => parseRushHours("9-4"));
  assert.deepEqual([...rushHoursFrom({ RUSH_HOURS_SI: "09:30-16:00", RUSH_HOURS_ZCAT: "", OTHER: "x" }).keys()], ["SI"]);
  const h = parseRushHours("09:30-16:00");
  const at = (y, m, d, hh, mm) => BigInt(Date.UTC(y, m - 1, d, hh, mm) / 1000);
  // Friday 4 Dec 2026, New York on EST (UTC-5): 9:30 is 14:30 UTC.
  assert.equal(roundInHours(stook, h, at(2026, 12, 4, 14, 30), at(2026, 12, 4, 15, 30)), true, "the first round");
  assert.equal(roundInHours(stook, h, at(2026, 12, 4, 20, 0), at(2026, 12, 4, 21, 0)), true, "the last one settles at 16:00");
  assert.equal(roundInHours(stook, h, at(2026, 12, 4, 14, 15), at(2026, 12, 4, 15, 15)), false, "opens before 9:30");
  assert.equal(roundInHours(stook, h, at(2026, 12, 4, 20, 15), at(2026, 12, 4, 21, 15)), false, "settles after 16:00");
  assert.equal(roundInHours(stook, h, at(2026, 12, 5, 14, 30), at(2026, 12, 5, 15, 30)), false, "Saturday");
  assert.equal(roundInHours(stook, h, at(2026, 12, 25, 14, 30), at(2026, 12, 25, 15, 30)), false, "Christmas");
  // Summer time (UTC-4): 9:30 is 13:30 UTC.
  assert.equal(roundInHours(stook, h, at(2026, 7, 6, 13, 30), at(2026, 7, 6, 14, 30)), true);
  assert.equal(roundInHours(stook, null, at(2026, 12, 5, 3, 0), at(2026, 12, 5, 4, 0)), true, "no hours: always");
  // Friday after the close: Monday 9:30.
  const next = nextHoursStart(stook, h, at(2026, 12, 4, 21, 5));
  assert.equal(next, Number(at(2026, 12, 7, 14, 30)));
  assert.equal(newYorkLabel(next), "Mon 9:30 AM New York");
  assert.equal(nextHoursStart(stook, h, at(2026, 12, 4, 15, 0)), null, "on now");
});

test("RUSH_HOURS_SI: no SI round outside its hours, one inside; ZCAT is not held to them", async () => {
  // T0 is 07:45 UTC on a Friday, 2:45 AM in New York.
  const si = series({ feedId: nvdaFeed });
  const closed = world({ s: si, now: T0 - 300n, keeperOver: { rushHours: rushHoursFrom({ RUSH_HOURS_SI: "09:30-16:00" }) } });
  assert.equal(await silenced(() => closed.keeper.pass()), 0);
  assert.deepEqual(closed.log, [], "closed: nothing made");
  assert.match(closed.keeper.line(), /SI 15m: 0 made today, closed until Fri 9:30 AM New York/);
  const open = world({ s: si, now: T0 - 300n, keeperOver: { rushHours: rushHoursFrom({ RUSH_HOURS_SI: "00:00-24:00" }) } });
  assert.equal(await silenced(() => open.keeper.pass()), 0);
  assert.deepEqual(open.log, ["send create"]);
  const zcat = world({ now: T0 - 300n, keeperOver: { rushHours: rushHoursFrom({ RUSH_HOURS_SI: "09:30-16:00" }) } });
  assert.equal(await silenced(() => zcat.keeper.pass()), 0);
  assert.deepEqual(zcat.log, ["send create"]);
});
