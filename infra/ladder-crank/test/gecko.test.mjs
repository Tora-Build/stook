import test from "node:test";
import assert from "node:assert/strict";
import { stook } from "@sooth/sdk-solana";
import { geckoPrices, geckoRouted, priceAt } from "../src/gecko.mjs";

const hex = (id) => Buffer.from(stook.postedFeedId(id)).toString("hex");
const ZEC = hex("zcash"), AT = 1_796_331_600, NOW = AT + 400;
const answer = (body, ok = true) => async (url, init) => { calls.push({ url, init }); return { ok, status: ok ? 200 : 429, json: async () => body }; };
let calls = [];
const empty = { getAccountInfo: async () => null };
const make = (body, opts = {}) => { calls = []; return geckoPrices(opts.connection ?? empty, { key: opts.key, now: () => opts.now ?? NOW, get: answer(body, opts.ok) }); };

test("the first price at or after the instant, and never one too late", () => {
  const pts = [[(AT - 300) * 1e3, 1], [(AT + 280) * 1e3, 3], [(AT + 20) * 1e3, 2]];
  assert.equal(priceAt(pts, AT), 2);
  assert.equal(priceAt([[(AT - 1) * 1e3, 1]], AT), null);
  assert.equal(priceAt([[(AT + 301) * 1e3, 1]], AT), null);
  assert.equal(priceAt([[AT * 1e3, 5]], AT), 5);
});

test("a close is answered, ready to post, and passes the settle check", async () => {
  const g = make({ prices: [[AT * 1e3, 884.75695606]] });
  const { parsed, vaas } = await g.price(ZEC, String(AT));
  assert.equal(parsed.price.price, "88475695606");
  assert.deepEqual([vaas.posted.at, vaas.posted.exists], [BigInt(AT), false]);
  assert.equal(stook.settlementProblem(parsed, { feedId: stook.postedFeedId("zcash"), settlesAt: BigInt(AT), stepBps: 50, p0Expo: -8 }), null);
});

test("waits for CoinGecko, and asks at most once per cache window", async () => {
  const g = make({ prices: [[(AT - 300) * 1e3, 880]] });
  assert.equal((await g.price(ZEC, String(AT))).parsed, undefined);
  await g.price(ZEC, String(AT));
  assert.equal(calls.length, 1);
});

test("twenty past closes cost one request", async () => {
  const days = Array.from({ length: 20 }, (_, i) => AT - (i + 1) * 86_400);
  const g = make({ prices: days.map((t, i) => [t * 1e3, 800 + i]) });
  for (const [i, t] of days.entries()) assert.equal((await g.price(ZEC, String(t))).parsed.price.price, String((800 + i) * 1e8));
  assert.equal(calls.length, 1);
});

test("a price already on chain is the price, whatever CoinGecko says now", async () => {
  const data = new Uint8Array(stook.POSTED_SIZE);
  data.set([166, 228, 85, 4, 196, 17, 224, 145]); data.set(stook.postedFeedId("zcash"), 8);
  new DataView(data.buffer).setBigInt64(40, 123n, true); new DataView(data.buffer).setBigInt64(48, BigInt(AT), true);
  const g = make({}, { connection: { getAccountInfo: async () => ({ data }) } });
  const { parsed, vaas } = await g.price(ZEC, String(AT));
  assert.deepEqual([parsed.price.price, vaas.posted.exists, calls.length], ["123", true, 0]);
});

test("a live price must be fresh", async () => {
  const q = (age) => make({ zcash: { usd: 900, last_updated_at: NOW - age } }).price(ZEC, "0", true);
  const { parsed } = await q(60);
  assert.equal(parsed.price.publish_time % 60, 0);
  assert.ok(parsed.price.publish_time <= NOW);
  assert.equal((await q(301)).parsed, undefined);
});

test("the key goes in the header of the paid API only, and an error throws without it", async () => {
  await make({ prices: [] }, { key: "k" }).price(ZEC, String(AT));
  assert.ok(calls[0].url.startsWith("https://pro-api.coingecko.com/") && !calls[0].url.includes("key"));
  assert.equal(calls[0].init.headers["x-cg-pro-api-key"], "k");
  await make({ prices: [] }).price(ZEC, String(AT));
  assert.ok(calls[0].url.startsWith("https://api.coingecko.com/") && !("x-cg-pro-api-key" in calls[0].init.headers));
  await assert.rejects(make({}, { ok: false }).price(ZEC, String(AT)), /coingecko: 429/);
});

test("other feeds go where they went before", async () => {
  const f = geckoRouted(make({}), async () => "pyth");
  assert.equal(await f("/v2/updates/price/1", "ff".repeat(32)), "pyth");
});
