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
  const { parsed } = await q(30);
  assert.equal(parsed.price.publish_time % 60, 0);
  assert.ok(parsed.price.publish_time <= NOW);
  assert.equal((await q(301)).parsed, undefined);
});

// A late open, with the quote and the chart answered apart.
const OPENS = AT, LADDER = { feedId: stook.postedFeedId("zcash"), opensAt: BigInt(OPENS) };
const late = async (now, quoteAt, points, connection = empty) => {
  const logs = [], urls = [];
  const get = async (url) => { urls.push(url); return { ok: true, json: async () => (url.includes("/simple/") ? { zcash: { usd: 900, last_updated_at: quoteAt } } : { prices: points.map(([t, p]) => [t * 1e3, p]) }) }; };
  const r = await geckoPrices(connection, { now: () => now, get, log: (l) => logs.push(l) }).price(ZEC, "0", true);
  return { ...r, logs, urls };
};
// What the program asks of it: a whole minute, not ahead of the clock, at most 900 s old.
const accepted = (r, now) => {
  const t = Number(r.vaas.posted.at);
  assert.equal(t, r.parsed.price.publish_time);
  assert.ok(t % 60 === 0 && t <= now - 20 && t >= now - 900, `${now - t}s old`);
  assert.equal(stook.openProblem(r.parsed, LADDER, BigInt(now)), null);
};

test("a late open takes the quote, stamped with the quote's own minute", async () => {
  const now = OPENS + 700;
  const r = await late(now, OPENS + 430, []);   // 270 s old
  assert.equal(r.vaas.posted.at, BigInt(OPENS + 420));
  assert.equal(r.urls.length, 1);
  accepted(r, now);
});

test("an old quote's age is logged, and the newest chart point under 300 s old opens the round", async () => {
  const now = OPENS + 700;
  const r = await late(now, now - 301, [[OPENS + 600, 910], [OPENS + 300, 905], [OPENS + 725, 999]]);
  assert.deepEqual([r.parsed.price.price, r.vaas.posted.at], [String(910e8), BigInt(OPENS + 600)]);
  assert.deepEqual(r.logs, ["coingecko: zcash quote refused, 301s old"]);
  accepted(r, now);
  // the first point of its minute, as the rule for an instant has it
  const two = await late(now, 0, [[OPENS + 600, 910], [OPENS + 630, 912]]);
  assert.equal(two.parsed.price.price, String(910e8));
  // 300 s old, or ahead of the clock: neither opens
  assert.equal((await late(now, now - 301, [[now - 300, 905], [now + 5, 911]])).parsed, undefined);
  assert.equal((await late(now, now + 5, [])).parsed, undefined);
});

test("a late open never puts a quote on a minute that can be a close", async () => {
  const now = OPENS + 700, quoteAt = OPENS + 610;
  assert.equal((await late(now, quoteAt, [])).parsed, undefined);
  const r = await late(now, quoteAt, [[OPENS + 600, 910]]);
  assert.deepEqual([r.parsed.price.price, r.vaas.posted.at], [String(910e8), BigInt(OPENS + 600)]);
  accepted(r, now);
});

test("a half-hour close is answered for a day, from five-minute points", async () => {
  const at = AT - 1_800, g = make({ prices: [[at * 1e3, 880]] }, { now: at + 20 * 3600 });
  assert.equal((await g.price(ZEC, String(at))).parsed.price.price, String(880e8));
  assert.match(calls[0].url, new RegExp(`from=${at - 600}&to=${at + 900}$`));
});

test("an empty history is a fault, not a close without a price", async () => {
  await assert.rejects(make({ prices: [] }, { now: AT + 2 * 86_400 }).price(ZEC, String(AT)), /empty history/);
});

test("the key goes in the header of the paid API only, and an error throws without it", async () => {
  await make({ prices: [] }, { key: "k" }).price(ZEC, String(AT));
  assert.ok(calls[0].url.startsWith("https://pro-api.coingecko.com/") && !calls[0].url.includes("key"));
  assert.equal(calls[0].init.headers["x-cg-pro-api-key"], "k");
  await make({ prices: [] }).price(ZEC, String(AT));
  assert.ok(calls[0].url.startsWith("https://api.coingecko.com/") && !("x-cg-pro-api-key" in calls[0].init.headers));
  await assert.rejects(make({}, { ok: false }).price(ZEC, String(AT)), /coingecko: 429/);
});

test("after a 429 nobody asks again until the cooldown is over", async () => {
  calls = [];
  const logs = [];
  let status = 429;
  const get = async (url) => { calls.push({ url }); return { ok: status === 200, status, headers: { get: (h) => (h === "retry-after" ? "1" : null) }, json: async () => ({ prices: [[AT * 1e3, 880]] }) }; };
  const g = geckoPrices(empty, { now: () => NOW, get, log: (m) => logs.push(m) });
  await assert.rejects(g.price(ZEC, String(AT)), /coingecko: 429$/);
  // A second close, an open and a settle: no request while cooling down.
  await assert.rejects(g.price(ZEC, String(AT + 900)), /429, waiting/);
  await assert.rejects(g.price(ZEC, String(AT)), /429, waiting/);
  assert.equal(calls.length, 1);
  assert.match(logs[0], /pausing requests 1s/);
  status = 200;
  await new Promise((r) => setTimeout(r, 1_050));
  assert.equal((await g.price(ZEC, String(AT))).parsed.price.price, "88000000000");
  assert.equal(calls.length, 2);
});

test("other feeds go where they went before", async () => {
  const f = geckoRouted(make({}), async () => "pyth");
  assert.equal(await f("/v2/updates/price/1", "ff".repeat(32)), "pyth");
});

test("spot: the live quote in the posted exponent, cached, null without a quote", async () => {
  const g = make({ zcash: { usd: 512.25, last_updated_at: NOW - 30 } });
  assert.deepEqual(await g.spot("zcash"), { price: 51_225_000_000n, expo: stook.POSTED_EXPONENT, publishTime: NOW - 30 });
  await g.spot("zcash");
  assert.equal(calls.length, 1, "a second ask inside 20 s is served from the cache");
  assert.match(calls[0].url, /simple\/price\?ids=zcash&vs_currencies=usd&include_last_updated_at=true/);
  assert.equal(await make({}).spot("zcash"), null);
});

test("one quote request answers two coins (two Cone tables share it)", async () => {
  calls = [];
  const body = { zcash: { usd: 512, last_updated_at: NOW - 30 }, "nvidia-xstock": { usd: 180, last_updated_at: NOW - 40 } };
  // CoinGecko answers only the ids asked for.
  const get = async (url, init) => {
    calls.push({ url, init });
    const ids = new URL(url).searchParams.get("ids").split(",");
    return { ok: true, status: 200, json: async () => Object.fromEntries(ids.map((i) => [i, body[i]])) };
  };
  const g = geckoPrices(empty, { now: () => NOW, get });
  await g.spot("zcash");
  await g.spot("nvidia-xstock");
  assert.equal(calls.length, 2, "a new coin joins the next request");
  assert.match(calls[1].url, /ids=nvidia-xstock,zcash&/);
  // From now on, both coins come in one request per 20 s.
  assert.equal((await g.spot("zcash")).price, 51_200_000_000n);
  assert.equal((await g.spot("nvidia-xstock")).price, 18_000_000_000n);
  assert.equal(calls.length, 2);
});

test("a prefetch window that already covers the closes is not asked again", async () => {
  const at = NOW - 3600 - (NOW % 900);
  const g = make({ prices: [] }, { now: NOW });
  assert.equal(await g.prefetch(ZEC, [at - 900, at]), 1);
  assert.equal(await g.prefetch(ZEC, [at]), 0, "the 15-minute series of the same coin reuses the window");
  assert.equal(calls.length, 1);
});

test("a wider gap finds the first point within the hour, for a recent close and an hourly one", async () => {
  // Five-minute data with a six-minute hole at the close.
  const at = AT, recent = { prices: [[(at - 60) * 1e3, 870], [(at + 360) * 1e3, 880], [(at + 900) * 1e3, 890]] };
  assert.equal((await make(recent, { now: at + 3 * 3600 }).price(ZEC, String(at))).parsed, undefined);
  const g = make(recent, { now: at + 3 * 3600 });
  assert.equal((await g.price(ZEC, String(at), false, 3600)).parsed.price.price, String(880e8));
  assert.match(calls[0].url, new RegExp(`from=${at - 600}&to=${at + 3900}$`));
  // Hourly points, 40 minutes off the close: only the wide gap takes one.
  const hourly = { prices: [[(at - 1200) * 1e3, 860], [(at + 2400) * 1e3, 875]] };
  assert.equal((await make(hourly, { now: at + 2 * 86_400 }).price(ZEC, String(at))).parsed, undefined);
  assert.equal((await make(hourly, { now: at + 2 * 86_400 }).price(ZEC, String(at), false, 3600)).parsed.price.price, String(875e8));
  // geckoRouted passes the gap through.
  const routed = geckoRouted(make(hourly, { now: at + 2 * 86_400 }), async () => { throw new Error("not CoinGecko"); });
  assert.equal((await routed(`/v2/updates/price/${at}`, ZEC, { maxGap: 3600 })).parsed.price.price, String(875e8));
});

// ── the pool check before posting ───────────────────────────────────────────
import { candlePrice, offBps, CHECK_MINTS } from "../src/gecko.mjs";

const routed = (chart, pools, ohlcv) => async (url) => {
  calls.push({ url });
  const body = url.includes("/onchain/networks/solana/tokens/") ? pools
    : url.includes("/ohlcv/") ? ohlcv
    : chart;
  if (body === "fail") return { ok: false, status: 500, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => body };
};
const POOLS = { data: [
  { attributes: { address: "Small", reserve_in_usd: "1000" } },
  { attributes: { address: "Deep", reserve_in_usd: "2900000" } },
] };
const candles = (open, close) => ({ data: { attributes: { ohlcv_list: [[AT, open, open, close, close, 1], [AT - 300, 1, 1, 1, 1, 1]] } } });
const checked = (chart, pools, ohlcv) => { calls = []; return geckoPrices(empty, { key: "k", now: () => NOW, get: routed(chart, pools, ohlcv), log: () => {} }); };

test("a candle gives the pool's price at the instant: its open on the instant, else its close", () => {
  assert.equal(candlePrice([[AT, 10, 11, 9, 10.5, 1]], AT), 10);
  assert.equal(candlePrice([[AT - 120, 10, 11, 9, 10.5, 1]], AT), 10.5);
  assert.equal(candlePrice([[AT - 300, 10, 11, 9, 10.5, 1]], AT), null);
  assert.equal(Math.round(offBps(103, 100)), 300);
});

test("a price near the deepest pool is posted; the pool asked is the deepest", async () => {
  const g = checked({ prices: [[AT * 1e3, 884.75]] }, POOLS, candles(884.2, 885));
  assert.equal((await g.price(ZEC, String(AT))).parsed.price.price, "88475000000");
  const ohlcv = calls.find((c) => c.url.includes("/ohlcv/")).url;
  assert.ok(ohlcv.includes("/pools/Deep/") && ohlcv.includes(`token=${CHECK_MINTS.zcash}`));
});

test("a price far from the pool is not posted, and says why", async () => {
  const g = checked({ prices: [[AT * 1e3, 950]] }, POOLS, candles(884, 885));
  await assert.rejects(g.price(ZEC, String(AT)), /Solana pool says 884\.0000 \(7\.47% apart\); not posted/);
});

test("no pool answer is no check, never a block", async () => {
  for (const [pools, ohlcv] of [["fail", null], [POOLS, "fail"], [{ data: [] }, null], [POOLS, { data: { attributes: { ohlcv_list: [] } } }]]) {
    const g = checked({ prices: [[AT * 1e3, 950]] }, pools, ohlcv);
    assert.equal((await g.price(ZEC, String(AT))).parsed.price.price, "95000000000");
  }
});

test("without the key nothing is checked", async () => {
  calls = [];
  const g = geckoPrices(empty, { now: () => NOW, get: routed({ prices: [[AT * 1e3, 950]] }, POOLS, candles(884, 885)) });
  assert.equal((await g.price(ZEC, String(AT))).parsed.price.price, "95000000000");
  assert.ok(!calls.some((c) => c.url.includes("/onchain/")));
});

// ── the gates: every refusal names its gate and its numbers ─────────────────
import { GATES, GateError, gateBook, gateOf, refusal } from "../src/gecko.mjs";

test("the gates, in the order they run, each with a plain reason", () => {
  assert.deepEqual(GATES.map((g) => g.id), ["minute", "point", "fresh", "pool", "chain"]);
  for (const g of GATES) assert.ok(g.says.length > 10 && !g.says.includes("—"), g.id);
});

test("minute: an instant off the minute is refused by name", async () => {
  const r = await make({ prices: [[AT * 1e3, 880]] }).price(ZEC, String(AT + 30));
  assert.equal(r.parsed, undefined);
  assert.deepEqual([r.refused.gate, r.refused.instant], ["minute", AT + 30]);
});

test("point: no CoinGecko price within the gap is refused by name, with the gap", async () => {
  const r = await make({ prices: [[(AT - 300) * 1e3, 880]] }).price(ZEC, String(AT));
  assert.deepEqual([r.refused.gate, r.refused.instant, r.refused.gapSecs], ["point", AT, 300]);
  const wide = await make({ prices: [[(AT - 1200) * 1e3, 860]] }, { now: AT + 3 * 3600 }).price(ZEC, String(AT), false, 3600);
  assert.deepEqual([wide.refused.gate, wide.refused.gapSecs], ["point", 3600]);
});

test("fresh: a late open with no recent price is refused by name", async () => {
  const r = await late(OPENS + 700, OPENS + 700 - 301, []);
  assert.equal(r.parsed, undefined);
  assert.deepEqual([r.refused.gate, r.refused.maxAgeSecs], ["fresh", 300]);
});

test("pool: a price far from the pool throws its gate and the numbers", async () => {
  const g = checked({ prices: [[AT * 1e3, 950]] }, POOLS, candles(884, 885));
  const e = await g.price(ZEC, String(AT)).catch((x) => x);
  assert.ok(e instanceof GateError);
  assert.equal(e.gate, "pool");
  assert.deepEqual(e.numbers, { instant: AT, price: 950, pool: 884, offPct: 7.47, maxPct: 3 });
  assert.deepEqual([gateOf(e).gate, gateOf(e).offPct], ["pool", 7.47]);
});

test("chain: the program's refusal of a post is the chain gate; a fault is no gate", () => {
  const stale = Object.assign(new Error("failed"), { logs: ["Program log: AnchorError occurred. Error Code: OracleStale. Error Number: 6011."] });
  assert.deepEqual([gateOf(stale).gate, gateOf(stale).detail], ["chain", "OracleStale"]);
  assert.equal(gateOf(new Error("custom program error: 0x177c")).gate, "chain");
  assert.equal(gateOf(new Error("coingecko: 429")), null);
  assert.equal(gateOf(new Error("primary RPC fetch failed")), null);
});

test("the gate book keeps the latest refusal per series and instant, and writes on change", () => {
  let t = 1_000_000;
  const writes = [];
  const b = gateBook({ write: (j) => writes.push(JSON.parse(j)), clock: () => t });
  const point = () => refusal("point", "no price", { instant: 600, gapSecs: 300 });
  b.note("S1", "settle", 600, point());
  b.note("S1", "settle", 600, point());
  assert.equal(writes.length, 1, "the same refusal again inside a minute writes nothing");
  t += 61_000;
  b.note("S1", "settle", 600, point());
  assert.equal(writes.length, 2, "seen again a minute on: written with its new time");
  b.note("S1", "settle", 600, refusal("pool", "4.2% apart", { offPct: 4.2 }));
  assert.equal(writes.length, 3, "a new gate is written at once");
  const [e] = writes[2].series.S1;
  assert.deepEqual([e.instant, e.step, e.gate, e.numbers.offPct, e.says.length > 0], [600, "settle", "pool", 4.2, true]);
  assert.deepEqual(writes[2].gates.map((g) => g.id), GATES.map((g) => g.id));
  b.note("S1", "settle", 600, null);
  assert.equal(writes.length, 3, "no gate, nothing kept");
  t += 2 * 86_400_000;
  b.note("S2", "learn", 900, refusal("chain", "OracleStale"));
  assert.deepEqual(Object.keys(JSON.parse(b.json()).series), ["S2"], "a day-old refusal is dropped");
});
