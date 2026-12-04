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
  postedMaxAge, createStats, RUSH_DEPOSIT_DEFAULT,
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
function world({ s = series(), ladders = {}, extra = new Map(), sdkOver = {}, now = T0 + 30n, rush = true, hermes } = {}) {
  const payer = Keypair.generate(), S = key();
  const log = [], posted = new Set(), scans = { positions: 0, ladderReads: 0 };
  const mint = { owner: TOKEN_2022_PROGRAM_ID, data: Object.assign(new Uint8Array(82), { 44: 9 }) };
  const accounts = new Map([
    [S.toBase58(), { data: s }],
    [s.quoteMint.toBase58(), mint],
    [stook.deriveProtocolConfig().toBase58(), { data: { treasury: key() } }],
    [stook.deriveMintApproval(s.quoteMint).toBase58(), { data: new Uint8Array(1) }],
    [getAssociatedTokenAddressSync(s.quoteMint, payer.publicKey, false, TOKEN_2022_PROGRAM_ID).toBase58(), { data: new Uint8Array(165) }],
    ...extra,
  ]);
  const all = Object.values(ladders).flat();
  for (const l of all) { l.series ??= S; l.quoteMint ??= s.quoteMint; accounts.set(l.pubkey.toBase58(), { data: l }); }
  const sdk = {
    ...stook, decodeLadder: (d) => d, decodeSeries: (d) => d, decodeProtocolConfig: (d) => d, decodeLadderPosition: (d) => d, decodeLadderBrief: (d) => d,
    classifyMint: () => ({ transferFee: undefined }), maxGrossFor: (seed) => seed, ...sdkOver,
  };
  const keeper = createKeeper({
    payer, sdk, rush: rush ? new Set([S.toBase58()]) : new Set(), priority: 1_000, nowSecs: () => now,
    connection: { async getAccountInfo(k) { if (all.some((l) => l.pubkey.equals(k))) scans.ladderReads++; return accounts.get(k.toBase58()) ?? null; } },
    scanner: {
      async getProgramAccounts(_p, { filters }) {
        for (const status of ["seeding", "open", "settled", "void"]) {
          if (JSON.stringify(filters) === JSON.stringify(stook.ladderFilters(status))) return (ladders[status] ?? []).map((l) => ({ pubkey: l.pubkey, account: { data: l } }));
        }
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
  return { keeper, log, payer, S, accounts, scans, posted };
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
