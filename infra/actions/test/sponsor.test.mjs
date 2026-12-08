import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import worker, { sponsor } from "../src/index.mjs";
import { DEVNET_GENESIS, MIN_SPONSOR, ipHash, keyFrom, parseOrder } from "../src/sponsor.mjs";
import { parseShape } from "../src/build.mjs";
import { LIMITS, SponsorLimits, dayCap } from "../src/limits.mjs";
import { THU_11_NY, fakeConn, key, world } from "./fixtures.mjs";
import { memoryLimits } from "./limits.mjs";

const T = THU_11_NY / 1000, SPONSOR = Keypair.generate(), FAUCET = Keypair.generate();
const RENT = { 0: 329_600, 110: 612_850 };
const rates = (usd = 0.0025) => async () => new Response(JSON.stringify({ KNOTS: { usd } }));

/** A world with both keys, its mint the faucet's, and a chain that says yes. */
function setup(o = {}) {
  const w = world();
  // The mint's authority: COption tag, then the key.
  const m = w.accounts.get(w.mint.toBase58()).data;
  m.writeUInt32LE(1, 0); FAUCET.publicKey.toBuffer().copy(m, 4);
  w.accounts.set(SPONSOR.publicKey.toBase58(), { data: Buffer.alloc(0), lamports: 1_000_000_000 });
  const s = { genesis: DEVNET_GENESIS, height: 50, seen: {}, sims: 0, signedAtSim: null, simErr: null, statusReads: 0, now: THU_11_NY };
  const conn = Object.assign(fakeConn(w.accounts), {
    getGenesisHash: async () => s.genesis,
    getBlockHeight: async () => s.height,
    getLatestBlockhash: async () => ({ blockhash: key().toBase58(), lastValidBlockHeight: s.height + 150 }),
    getMinimumBalanceForRentExemption: async (n) => RENT[n],
    getSignatureStatuses: async (sigs) => { s.statusReads++; return { value: sigs.map((x) => s.seen[x] ?? null) }; },
    simulateTransaction: async (tx) => { s.sims++; s.signedAtSim = tx.signatures.some((g) => g.some((b) => b)); return { value: { err: s.simErr } }; },
  });
  const limits = memoryLimits();
  const env = { ...w.env, SPONSOR_KEY: JSON.stringify([...SPONSOR.secretKey]), FAUCET_KEY: JSON.stringify([...FAUCET.secretKey]), SPONSOR_LIMITS: {}, CALL_COINS: "KNOTS", ...o.env };
  const req = async (method, q, body, { ip = "203.0.113.7", get = rates(), origin = "https://stookstreet.xyz", type = "application/json" } = {}) => {
    const url = new URL(`https://stookstreet.xyz/api/sponsor${q}`);
    const r = await sponsor(new Request(url, { method, headers: { ...(ip ? { "cf-connecting-ip": ip } : {}), ...(method === "POST" ? { ...(origin ? { origin } : {}), ...(type ? { "content-type": type } : {}) } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }), url, env, { conn, limits, now: s.now, get });
    return { status: r.status, body: await r.json() };
  };
  const shares = 100_000_000n, at = BigInt(T), fee = stook.classifyMint(m, 1_224n).transferFee;
  const limitOf = (text) => { const sh = parseShape(text); return stook.maxGrossFor(stook.quoteTrade({ curve: w.l.curve, b: stook.depthAt(w.l, at), feeBps: stook.feeBpsAt(w.l, at), decimals: 6 }, sh, shares).total, [fee]); };
  const order = (who, x = {}) => { const sh = x.shape ?? "29-35-4"; return { account: who.toBase58(), coin: "KNOTS", ladder: w.ladderKey.toBase58(), shape: sh, shares: String(shares), limit: String(parseShape(sh) ? limitOf(sh) : 1n), ...x }; };
  return { w, s, conn, limits, env, req, order, post: (who, x, o2) => req("POST", "", order(who, x), o2), get: (who, o2) => req("GET", `?wallet=${who.toBase58()}`, null, o2) };
}
const shown = (b) => Transaction.from(Buffer.from(b.transaction, "base64"));
const sigOf = (c) => c.limits.l.exec("SELECT sig FROM calls ORDER BY id DESC")[0].sig;

test("the free call: the sponsor pays, mints what is missing, and signs only what it built", async () => {
  const c = setup(), me = key(), { status, body } = await c.post(me);
  assert.equal(status, 200, JSON.stringify(body));
  const tx = shown(body);
  assert.ok(tx.feePayer.equals(SPONSOR.publicKey));
  assert.deepEqual(tx.signatures.map((g) => [g.publicKey.toBase58(), !!g.signature]).sort(), [[SPONSOR.publicKey, true], [FAUCET.publicKey, true], [me, false]].map(([k, v]) => [k.toBase58(), v]).sort());
  const raw = Buffer.from(body.transaction, "base64");
  assert.ok(raw.length < 1232, `${raw.length} bytes`);
  const pays = tx.instructions.filter((i) => i.programId.equals(SystemProgram.programId));
  assert.deepEqual(pays.map((i) => Number(i.data.readBigUInt64LE(4))), [RENT[110], RENT[0] + 50_000]);
  assert.equal(c.s.signedAtSim, false, "run before it is signed");
  assert.ok(sigOf(c), "its signature is kept");
});

test("the same order asked again is the same tx; another order waits", async () => {
  const c = setup(), me = key(), a = await c.post(me), b = await c.post(me);
  assert.equal(a.body.transaction, b.body.transaction);
  const d = await c.post(me, { shape: "30-34-3" });
  assert.deepEqual([d.status, d.body.why], [409, "pending"]);
  c.s.now += 60_000;
  assert.equal((await c.post(me)).body.why, "pending", "not once its blockhash is nearly dead");
});

test("two at once for one wallet: one tx", async () => {
  const c = setup(), me = key(), [a, b] = await Promise.all([c.post(me), c.post(me, { shape: "30-34-3" })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
});

test("landed, even failed, is final; never landed is free again after its blockhash dies, three times a day", async () => {
  for (const st of [{ confirmationStatus: "confirmed", err: null }, { confirmationStatus: "finalized", err: { x: 1 } }]) {
    const c = setup(), me = key();
    await c.post(me);
    c.s.seen[sigOf(c)] = st;
    assert.equal((await c.get(me)).body.eligible, false);
    c.s.height = 10_000;
    assert.equal((await c.post(me)).body.why, "used");
  }
  const c = setup(), me = key();
  for (let n = 0; n < LIMITS.walletTries; n++) {
    assert.equal((await c.post(me, { shape: "30-34-3" })).status, 200, `try ${n}`);
    c.s.now += 60_000; c.s.height += 150;                                                    // the last block it can land in
    assert.equal((await c.post(me)).body.why, "pending");
    c.s.height += 1;
  }
  assert.equal((await c.post(me)).body.why, "tries");
  c.s.now += 86_400_000;
  assert.equal((await c.get(me)).body.eligible, true, "and the next day");
});

test("a processed status is neither; a node that lost the signature is caught by the position", async () => {
  const c = setup(), me = key();
  await c.post(me);
  c.s.seen[sigOf(c)] = { confirmationStatus: "processed", err: null };
  c.s.height = 10_000;
  assert.equal((await c.post(me, { shape: "30-34-3" })).body.why, "pending");
  c.s.seen = {};
  const pos = stook.deriveLadderPosition(c.w.ladderKey, me, stook.tent(32, 4));
  c.w.accounts.set(pos.toBase58(), { data: Buffer.alloc(110), lamports: RENT[110] });
  c.s.now += 60_000;
  assert.equal((await c.post(me)).body.why, "used");
});

test("a chain read that fails frees nothing", async () => {
  const c = setup(), me = key();
  await c.post(me);
  c.s.height = 10_000;
  c.conn.getSignatureStatuses = async () => { throw new Error("down"); };
  assert.equal((await c.post(me, { shape: "30-34-3" })).status, 502);
  assert.equal(c.limits.l.n("state = 'reserved'"), 1);
});

test("an address gets a few wallets, a /64 counts as one, and no address gets none", async () => {
  const c = setup();
  for (let n = 0; n < LIMITS.ipCalls; n++) assert.equal((await c.post(key(), {}, { ip: `2001:db8:1:2::${n + 1}` })).status, 200);
  assert.equal((await c.post(key(), {}, { ip: "2001:0db8:1:2:aaaa::9" })).body.why, "ip");
  assert.equal((await c.get(key(), { ip: "2001:db8:1:2::77" })).body.eligible, false);
  assert.equal((await c.post(key(), {}, { ip: "2001:db8:1:3::1" })).status, 200);
  assert.equal((await c.post(key(), {}, { ip: null })).body.why, "ip");
  const env = { SPONSOR_KEY: "k" }, h = (ip, d) => ipHash(new Request("https://x", { headers: { "cf-connecting-ip": ip } }), env, d);
  assert.notEqual(await h("203.0.113.7", 1), await h("203.0.113.8", 1));
  assert.notEqual(await h("203.0.113.7", 1), await h("203.0.113.7", 2));
  assert.ok(!(await h("203.0.113.7", 1)).includes("203"));
});

test("the day has a cap, and dead reservations do not hold it", async () => {
  const c = setup();
  for (let n = 0; n < LIMITS.dayCalls; n++) c.limits.l.reserve({ wallet: `w${n}`, ip: `ip${n}`, order: "o", height: 60, now: T });
  assert.equal((await c.post(key())).body.why, "full");
  c.s.now += 200_000; c.s.height = 500;                                   // all dead now
  assert.equal((await c.post(key())).status, 200);
});

test("refused with nothing signed and nothing reserved", async () => {
  const none = (c) => assert.equal(c.limits.l.n("1 = 1"), 0);
  for (const [why, o, x, x2] of [
    ["cluster", { genesis: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" }],
    ["simulation", { simErr: { InstructionError: [4, { Custom: 6054 }] } }],
    ["size", {}, {}, { get: rates(50) }],
    ["price", {}, {}, { get: async () => new Response("{}") }],
    ["price", {}, { limit: "900000000000" }],
    ["round", {}, { ladder: key().toBase58() }],
    ["coin", {}, { coin: "GP" }],
  ]) {
    const c = setup();
    Object.assign(c.s, o);
    const r = await c.post(key(), x, x2);
    assert.equal(r.body.why, why, JSON.stringify(r.body));
    none(c);
  }
  const c = setup();
  for (const x of [{ account: "x" }, { shape: "1-2" }, { shares: "-5" }, { shares: 5 }, { limit: "0" }, { coin: 1 }]) assert.equal((await c.post(key(), x)).status, 400);
  assert.equal((await c.req("POST", "", null)).status, 400);
  none(c);
  assert.throws(() => parseOrder(null));
});

test("a wallet that has the coins needs no faucet; one that does not is refused without it", async () => {
  const c = setup({ env: { FAUCET_KEY: "" } });
  assert.equal((await c.post(key())).body.why, "coins");
  const d = setup({ env: { FAUCET_KEY: JSON.stringify([...Keypair.generate().secretKey]) } });
  assert.equal((await d.post(key())).body.why, "coins", "not this mint's authority");
});

test("another wallet's tries are not yours to spend, and dead ones do not fill the day", () => {
  const { l } = memoryLimits(), take = (wallet, ip, now = T) => { const r = l.reserve({ wallet, ip, order: "o", height: 1, now }); if (r.id) l.settle({ id: r.id, state: "released" }); return r; };
  for (let n = 0; n < LIMITS.walletTries; n++) take("me", `bad${n}`);
  assert.equal(l.why({ wallet: "me", ip: "mine", now: T }), null);
  for (let n = 0; n < LIMITS.walletTries; n++) take("me", "mine");
  assert.equal(l.why({ wallet: "me", ip: "mine", now: T }).why, "tries");
  for (let n = 0; n < 1_100; n++) take(`w${n}`, `ip${n}`);
  assert.equal(l.why({ wallet: "new", ip: "new", now: T }), null);
});

test("a /48 has its own limit, for calls and for tries", async () => {
  const c = setup();
  for (let n = 0; n < LIMITS.netCalls; n++) assert.equal((await c.post(key(), {}, { ip: `2001:db8:1:${n}::1` })).status, 200);
  assert.equal((await c.post(key(), {}, { ip: "2001:db8:1:ffff::1" })).body.why, "ip");
  assert.equal((await c.post(key(), {}, { ip: "2001:db8:2:ffff::1" })).status, 200);
  const { l } = memoryLimits();
  for (let n = 0; n < LIMITS.netTries; n++) l.settle({ id: l.reserve({ wallet: `w${n}`, ip: `ip${n}`, net: "n", order: "o", height: 1, now: T }).id, state: "released" });
  assert.equal(l.why({ wallet: "new", ip: "new", net: "n", now: T }).why, "ip");
});

test("an IPv4 /24 shares one limit, as an IPv6 /48 does", async () => {
  const c = setup();
  for (let n = 0; n < LIMITS.netCalls; n++) assert.equal((await c.post(key(), {}, { ip: `198.51.100.${n}` })).status, 200);
  assert.equal((await c.post(key(), {}, { ip: "198.51.100.250" })).body.why, "ip");
  assert.equal((await c.post(key(), {}, { ip: "198.51.101.1" })).status, 200);
  const env = { SPONSOR_KEY: "k" }, h = (ip) => ipHash(new Request("https://x", { headers: { "cf-connecting-ip": ip } }), env, 1, 3);
  assert.equal(await h("198.51.100.7"), await h("198.51.100.200"));
  assert.notEqual(await h("198.51.100.7"), await h("198.51.101.7"));
});

test("the day's pool opens through the day: a script at 00:00 UTC cannot take it all", () => {
  const day = Math.floor(T / 86_400) * 86_400;
  assert.equal(dayCap(day), LIMITS.dayOpen + Math.floor((LIMITS.dayCalls - LIMITS.dayOpen) / 24));
  assert.ok(dayCap(day + 12 * 3_600) < LIMITS.dayCalls);
  assert.equal(dayCap(day + 23 * 3_600), LIMITS.dayCalls);
  assert.equal(dayCap(day + 86_399), LIMITS.dayCalls);
  const { l } = memoryLimits();
  let n = 0;
  while (!l.reserve({ wallet: `w${n}`, ip: `ip${n}`, order: "o", height: 1, now: day + 60 }).why) n++;
  assert.equal(n, dayCap(day));
  assert.equal(l.why({ wallet: "new", ip: "new", now: day + 3_599 }).why, "full");
  assert.equal(l.why({ wallet: "new", ip: "new", now: day + 3_600 }), null, "the next hour adds more");
  // What the morning did not use is still there in the evening.
  const { l: quiet } = memoryLimits();
  for (n = 0; n < LIMITS.dayCalls - 1; n++) assert.ok(quiet.reserve({ wallet: `w${n}`, ip: `ip${n}`, order: "o", height: 1, now: day + 23 * 3_600 }).id);
});

test("a POST comes from our own pages, as JSON", async () => {
  const c = setup();
  for (const origin of [null, "null", "https://evil.example", "https://stookstreet.xyz.evil.example", "http://stookstreet.xyz", "http://localhost:5173"]) {
    const r = await c.post(key(), {}, { origin });
    assert.deepEqual([r.status, r.body.why], [403, "origin"], String(origin));
  }
  for (const type of [null, "text/plain", "application/jsonx"]) assert.equal((await c.post(key(), {}, { type })).status, 415, String(type));
  assert.equal(c.limits.l.n("1 = 1"), 0);
  let n = 0;
  for (const origin of ["https://stookstreet.xyz", "https://www.stookstreet.xyz", "https://stooks.xyz", "https://www.stooks.xyz"]) assert.equal((await c.post(key(), {}, { origin, ip: `203.0.113.${n++}`, type: "application/json; charset=utf-8" })).status, 200);
  const d = setup({ env: { ALLOW_LOCALHOST: "1" } });
  assert.equal((await d.post(key(), {}, { origin: "http://localhost:5173" })).status, 200);
  assert.equal((await d.post(key(), {}, { origin: "http://localhost.evil.example" })).status, 403);
});

test("GET offers only what a POST would give", async () => {
  const c = setup(), me = key(), a = (await c.get(me)).body;
  assert.deepEqual(a, { on: true, eligible: true, pending: false, maxUsd: 5, funded: true, coins: ["KNOTS"], faucet: ["KNOTS"] });
  await c.post(me);
  const b = (await c.get(me)).body;
  assert.deepEqual([b.eligible, b.pending, b.why], [false, true, "pending"]);
  c.s.height = 10_000; c.s.now += 60_000;
  assert.equal((await c.get(me)).body.eligible, true, "free again once it is dead");
  const poor = setup();
  poor.w.accounts.get(SPONSOR.publicKey.toBase58()).lamports = MIN_SPONSOR - 1;
  assert.deepEqual([(await poor.get(me)).body.eligible, (await poor.get(me)).body.funded], [false, false]);
  for (const FAUCET_KEY of ["", "[1]", JSON.stringify([...Keypair.generate().secretKey])]) {
    const f = (await setup({ env: { FAUCET_KEY } }).get(me)).body;
    assert.deepEqual([f.eligible, f.faucet, f.coins], [false, [], ["KNOTS"]]);
  }
});

test("GET keeps the sponsor's state for half a minute", async () => {
  const c = setup(); let reads = 0;
  c.conn.rpcEndpoint = `https://rpc.example/${key()}`;
  const inner = c.conn.getMultipleAccountsInfo;
  c.conn.getMultipleAccountsInfo = async (k) => { reads++; return inner(k); };
  await c.get(key()); await c.get(key());
  assert.equal(reads, 1);
  c.s.now += 31_000;
  await c.get(key());
  assert.equal(reads, 2);
});

test("a day full of dead tries opens again on a GET", async () => {
  const c = setup();
  for (let n = 0; n < LIMITS.dayCalls; n++) c.limits.l.reserve({ wallet: `w${n}`, ip: `ip${n}`, order: "o", height: 60, now: T });
  assert.equal((await c.get(key())).body.why, "full");
  c.s.now += 200_000; c.s.height = 500;
  assert.equal((await c.get(key())).body.eligible, true);
});

test("off without the key, with a bad one, or without the limits; no secret in any answer", async () => {
  for (const env of [{ SPONSOR_KEY: "" }, { SPONSOR_LIMITS: undefined }, { SPONSOR_KEY: "[1,2,3]" }, { SPONSOR_KEY: "not json" }]) {
    const c = setup({ env });
    assert.deepEqual((await c.get(key())).body, { on: false, eligible: false });
    const p = await c.post(key());
    assert.equal(p.status, 404);
    assert.equal(p.body.why, "off");
  }
  assert.equal(keyFrom("{}"), null);
  const c = setup();
  assert.ok(!JSON.stringify((await c.post(key())).body).includes([...SPONSOR.secretKey].slice(0, 8).join(",")));
  const r = await worker.fetch(new Request("https://stookstreet.xyz/api/sponsor?wallet=x"), {}, {});
  assert.deepEqual(await r.json(), { on: false, eligible: false });
});

test("the Durable Object answers its five methods and no other", async () => {
  const m = memoryLimits();
  const d = new SponsorLimits({ storage: { sql: { exec: () => ({ toArray: () => [] }) } } });
  d.limits = m.l;
  const ask = (method, args) => d.fetch(new Request("https://limits/", { method: "POST", body: JSON.stringify({ method, args }) }));
  assert.equal(await (await ask("why", { wallet: "w", ip: "i", now: T })).json(), null);
  assert.ok((await (await ask("reserve", { wallet: "w", ip: "i", order: "o", height: 5, now: T })).json()).id > 0);
  assert.equal((await ask("exec", {})).status, 404);
});
