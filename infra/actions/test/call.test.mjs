import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey, Transaction } from "@solana/web3.js";
import { ACCOUNT_SIZE, AccountLayout } from "@solana/spl-token";
import { stook } from "@sooth/sdk-solana";
import worker, { call, collect } from "../src/index.mjs";
import { decodePush, livePrice } from "../src/price.mjs";
import { ataOf, collectChunks, positionKeys, parseShape, parseShapes, priceText, rawPrice, rescale, sharesFor, shapeKey, slippageFor } from "../src/build.mjs";
import { THU_11_NY, account, fakeConn, key, mintAccount, world } from "./fixtures.mjs";

const T = THU_11_NY / 1000;
const P0 = 13_712_345_678n;
/** The site: a live Pyth price and a dollar rate for KNOTS. */
const site = ({ price = P0, at = T - 5, rate = 0.0025 } = {}) => async (u) => {
  const j = String(u).includes("/pyth") ? { price: String(price), expo: -8, publishTime: at } : rate === null ? {} : { KNOTS: { usd: rate } };
  return new Response(JSON.stringify(j));
};
const OWNER = key();
function withTokens(w, amount = 10n ** 12n) {
  const d = Buffer.alloc(ACCOUNT_SIZE);
  AccountLayout.encode({ mint: w.mint, owner: OWNER, amount, delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, d);
  const tp = mintAccount(new Uint8Array(0)).owner;
  w.accounts.set(ataOf(w.mint, OWNER, tp).toBase58(), account(d, tp));
  return w;
}
const connOf = (w) => Object.assign(fakeConn(w.accounts), { getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 99 }) });
const go = async (w, method, path, { body, now = THU_11_NY, get = site() } = {}) => {
  const url = new URL(path, "https://stookstreet.xyz");
  const req = new Request(url, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  const res = await call(req, url, "KNOTS", w.env, { conn: connOf(w), now, get });
  return { status: res.status, headers: res.headers, body: await res.json() };
};
const post = (w, href, o = {}) => go(w, "POST", href, { body: { account: OWNER.toBase58() }, ...o });
const PATH = (w, q = "price=140&s=3&amount=5") => `/api/call/KNOTS?round=${w.ladderKey.toBase58()}&unit=usd&${q}`;

test("the card: three buttons at the live price and one form, with the Actions headers", async () => {
  const w = world(), { status, headers, body } = await go(w, "GET", "/api/call/KNOTS");
  assert.equal(status, 200);
  assert.equal(headers.get("x-blockchain-ids"), "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1");
  assert.ok(headers.get("x-action-version"));
  assert.equal(body.title, "Where will SOL close at 4 PM New York?");
  assert.match(body.description, /SOL is \$137\.12 now\. The bell is Thu, Dec 3/);
  assert.deepEqual(body.links.actions.map((a) => a.label), ["Tight, $1", "Medium, $1", "Wide, $1", "Call your price"]);
  assert.match(body.links.actions[0].href, /price=137\.12345678&s=1&amount=1$/);
  assert.deepEqual(body.links.actions[3].parameters.map((p) => [p.name, p.type]), [["price", "number"], ["s", "select"], ["amount", "select"]]);
  assert.ok(!JSON.stringify(body).includes(w.mint.toBase58()), "no mint in a card");
});

test("without a dollar rate the card takes coins", async () => {
  const { body } = await go(world(), "GET", "/api/call/KNOTS", { get: site({ rate: null }) });
  assert.equal(body.links.actions[0].label, "Tight, 100 KNOTS");
});

test("the card is disabled when locked, before a round exists, or with a stale price", async () => {
  const w = world();
  const locked = await go(w, "GET", "/api/call/KNOTS", { now: (Number(w.l.locksAt) + 1) * 1000 });
  assert.ok(locked.body.disabled && /closed/.test(locked.body.error.message));
  const none = await go(world({ ladder: false, house: "idle" }), "GET", "/api/call/KNOTS");
  assert.ok(none.body.disabled);
  const stale = await go(w, "GET", "/api/call/KNOTS", { get: site({ at: T - 3600 }) });
  assert.ok(stale.body.disabled && !stale.body.links);
});

test("every button on the card builds a tx the wallet can sign", async () => {
  const w = withTokens(world()), { body: card } = await go(w, "GET", "/api/call/KNOTS");
  for (const a of card.links.actions) {
    const { status, body } = await post(w, a.href.replace("{price}", "141.5").replace("{s}", "6").replace("{amount}", "20"));
    assert.equal(status, 200, body.message);
    const tx = Transaction.from(Buffer.from(body.transaction, "base64"));
    assert.ok(tx.feePayer.equals(OWNER));
    assert.equal(tx.instructions.length, 5); // heap, CU limit, CU price, ATA, trade
    assert.deepEqual(tx.signatures.map((s) => [s.publicKey.toBase58(), s.signature]), [[OWNER.toBase58(), null]]);
  }
});

test("the order is the app's: the shares, the fee and the limit, quoted 10 s ahead, 4 h before the lock", async () => {
  const w = withTokens(world());
  for (const [q, s, usd] of [["price=137.2&s=1&amount=1", 1, 1], ["price=140&s=3&amount=5", 3, 5], ["price=120&s=6&amount=20", 6, 20]]) {
    const { body } = await post(w, PATH(w, q));
    const raw = rawPrice(new URLSearchParams(q).get("price"), -8), fee = { bps: 300, maxFee: 10n ** 12n };
    const shape = stook.tent(stook.binFor(raw, w.l.p0, w.l.stepBps), s + 1);
    const at = BigInt(T + 10), feeBps = stook.feeBpsAt(w.l.feeBps, at, w.l.settlesAt), budget = BigInt(Math.floor((usd / 0.0025) * 1e6));
    const shares = sharesFor(w.l, shape, budget, feeBps, fee, at);
    const total = (n) => stook.quoteTrade({ curve: w.l.curve, b: stook.depthAt(w.l, at), feeBps, decimals: 6 }, shape, n).total;
    assert.equal(body.stook.shape, shapeKey(shape));
    assert.equal(body.stook.shares, String(shares));
    assert.ok(stook.grossFor(total(shares), fee) <= budget);
    // It spends the whole budget, or all the round's depth can price (the $20 case).
    const next = () => stook.grossFor(total(shares + 10n), fee);
    if (usd === 20) assert.throws(next, /too large/); else assert.ok(next() >= budget - 10n);
    assert.equal(body.stook.limit, String(stook.maxGrossFor(total(shares), [fee], 150n)));
  }
});

test("slippage widens in the last six hours before the lock", () => {
  const { l } = world(), k = Number(l.locksAt);
  assert.equal(slippageFor(l, k - 6 * 3600 - 1), 50n);
  assert.equal(slippageFor(l, k - 6 * 3600), 150n);
});

test("a bad request is refused with a reason, and never builds a tx", async () => {
  const w = withTokens(world());
  for (const q of ["price=-1&s=3&amount=5", "price=abc&s=3&amount=5", "price=140&s=0&amount=5", "price=140&s=8&amount=5", "price=140&s=3&amount=101", "price=140&s=3&amount=0", "price=140&s=3&amount=NaN", "s=3&amount=5"]) {
    const r = await post(w, PATH(w, q));
    assert.equal(r.status, 400, q); assert.ok(r.body.message && !r.body.transaction);
  }
  assert.equal((await go(w, "POST", PATH(w), { body: { account: "nope" } })).status, 400);
  assert.equal((await go(w, "POST", PATH(w))).status, 400);
  const late = await post(w, PATH(w), { now: (Number(w.l.locksAt) + 1) * 1000 });
  assert.equal(late.status, 409);
  assert.equal((await post(w, PATH(w).replace(w.ladderKey.toBase58(), key().toBase58()))).status, 409);
  assert.equal((await post(w, PATH(w), { get: site({ rate: null }) })).status, 503);
});

test("an empty wallet is sent to the faucet, not into a failed tx", async () => {
  const w = world();
  assert.equal((await post(w, PATH(w))).status, 402);
  assert.equal((await post(withTokens(w, 1n), PATH(w))).status, 402);
});

test("a failed chain read is a 502 without the upstream's text", async () => {
  const w = world(), url = new URL(PATH(w), "https://x.test");
  const conn = { getMultipleAccountsInfo: async () => { throw new Error("secret upstream"); }, getEpochInfo: async () => ({ epoch: 1 }) };
  const err = console.error; console.error = () => {};
  const res = await call(new Request(url), url, "KNOTS", w.env, { conn }); console.error = err;
  assert.equal(res.status, 502); assert.ok(!(await res.text()).includes("secret"));
});

test("routes: OPTIONS answers with CORS; an unknown coin is a 404 with CORS", async () => {
  const o = await worker.fetch(new Request("https://x.test/api/call/KNOTS", { method: "OPTIONS" }), {});
  assert.equal(o.status, 204); assert.equal(o.headers.get("access-control-allow-origin"), "*");
  const n = await worker.fetch(new Request("https://x.test/api/call/NOPE"), { RPC_URL: "https://x.test" });
  assert.equal(n.status, 404); assert.equal(n.headers.get("access-control-allow-origin"), "*");
});

test("the push account is used while fresh, and a stale one is not", async () => {
  const w = world(), d = Buffer.alloc(134);
  Buffer.from(w.feedId).copy(d, 41); d.writeBigInt64LE(777n, 73); d.writeInt32LE(-8, 89); d.writeBigInt64LE(BigInt(T - 10), 93);
  assert.deepEqual(decodePush(d, w.feedId), { price: 777n, expo: -8, publishTime: T - 10 });
  const conn = { getAccountInfo: async () => ({ data: d }) }, hex = Buffer.from(w.feedId).toString("hex");
  assert.equal((await livePrice(conn, hex, {}, THU_11_NY, site())).price, 777n);
  assert.equal((await livePrice(conn, hex, {}, THU_11_NY + 600_000, async () => new Response("", { status: 500 }))), null);
});

test("prices are exact strings, and shapes parse only if the program takes them", () => {
  assert.equal(rawPrice("137.12345678", -8), P0);
  assert.equal(priceText(P0, -8), "137.12345678");
  assert.equal(rescale(1234n, -2, -4), 123400n);
  for (const bad of ["", "0", "1e5", "-3", "1.", " 1"]) assert.equal(rawPrice(bad, -8), null);
  const ok = stook.tent(0, 4);
  assert.deepEqual(parseShape(shapeKey(ok)), { lo: ok.lo, hi: ok.hi, h: ok.h });
  assert.equal(parseShape("10-20-3"), null);
  assert.equal(parseShapes("10-12-1,10-12-1").length, 1);
});

test("thirteen held calls pack into two collect txs, one ATA only", () => {
  const w = world(), held = Array.from({ length: 13 }, (_, i) => ({ lo: i, hi: i, h: 1 }));
  const c = collectChunks({ ladder: w.ladderKey, l: w.l, tokenProgram: mintAccount(new Uint8Array(0)).owner, owner: OWNER, held });
  assert.equal(c.flatMap((x) => x.shapes).length, 13);
  assert.deepEqual(c.map((x) => [x.shapes.length, x.ixs.length]), [[12, 13], [1, 1]]);
});

const collectGo = async (w, method, q, owner = OWNER, key = w.ladderKey.toBase58()) => {
  const url = new URL(`https://x.test/api/collect/${key}?s=${q}`);
  const res = await collect(new Request(url, { method, ...(method === "POST" ? { body: JSON.stringify({ account: owner.toBase58() }) } : {}) }), url, key, w.env, { conn: connOf(w) });
  return { status: res.status, body: await res.json() };
};
const hold = (w, shapes) => positionKeys(w.ladderKey, OWNER, shapes).forEach((k) => w.accounts.set(k.toBase58(), account(new Uint8Array(1))));

test("collect: only the calls the wallet holds are redeemed, and only after the bell", async () => {
  const w = world({ status: "settled" });
  hold(w, [{ lo: 5, hi: 5, h: 1 }]);
  assert.match((await collectGo(w, "GET", "5-5-1")).body.links.actions[0].href, /s=5-5-1$/);
  const r = await collectGo(w, "POST", "5-5-1,6-6-1");
  assert.equal(r.status, 200, r.body.message);
  assert.deepEqual(r.body.stook.collects, ["5-5-1"]);
  assert.equal(Transaction.from(Buffer.from(r.body.transaction, "base64")).instructions.length, 5);
  assert.equal((await collectGo(w, "POST", "5-5-1", key())).status, 404);
  const open = world();
  assert.equal((await collectGo(open, "POST", "5-5-1")).status, 409);
  assert.ok((await collectGo(open, "GET", "5-5-1")).body.disabled);
});

test("collect: thirteen calls give a tx for twelve and a card for the last", async () => {
  const w = world({ status: "settled" }), shapes = Array.from({ length: 13 }, (_, i) => ({ lo: i, hi: i, h: 1 }));
  hold(w, shapes);
  const { body } = await collectGo(w, "POST", shapes.map(shapeKey).join(","));
  assert.deepEqual([body.stook.collects.length, body.stook.left], [12, ["12-12-1"]]);
  assert.match(body.links.next.action.links.actions[0].href, /s=12-12-1$/);
  assert.ok(Buffer.from(body.transaction, "base64").length <= 1232, "fits a packet");
});

test("collect: a bad list, an unknown round, or one in another coin is refused", async () => {
  const w = world({ status: "settled" });
  assert.equal((await collectGo(w, "GET", "nope")).status, 400);
  assert.equal((await collectGo(w, "GET", "5-5-1", OWNER, key().toBase58())).status, 404);
  assert.equal((await collectGo(w, "GET", "5-5-1", OWNER, w.mint.toBase58())).status, 404);
  assert.equal((await collectGo({ ...w, env: { DEVNET_MINTS: JSON.stringify({ KNOTS: key().toBase58() }) } }, "GET", "5-5-1")).status, 404);
});

test("a coin that left takes no calls but still collects", async () => {
  const w = withTokens(world({ status: "settled" }));
  w.env.CALL_COINS = "ZCAT";
  assert.equal((await go(w, "GET", "/api/call/KNOTS")).status, 404);
  assert.equal((await post(w, PATH(w))).status, 404);
  hold(w, [{ lo: 5, hi: 5, h: 1 }]);
  assert.equal((await collectGo(w, "POST", "5-5-1")).status, 200);
});
