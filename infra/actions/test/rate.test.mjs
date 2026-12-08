import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { cachedCard, call } from "../src/index.mjs";
import { RATE, allowed, ipGroup, localLimiter, rateKey } from "../src/rate.mjs";
import { THU_11_NY, fakeConn, key, world } from "./fixtures.mjs";

const T = THU_11_NY;
const site = async (u) => new Response(JSON.stringify(String(u).includes("/pyth") ? { price: "13712345678", expo: -8, publishTime: T / 1000 - 5 } : { KNOTS: { usd: 0.0025 } }));
const from = (ip, init = {}) => new Request("https://x.test/api/call/KNOTS", { ...init, headers: { ...(ip ? { "cf-connecting-ip": ip } : {}), ...init.headers } });
function fakeCache() {
  const m = new Map();
  return { m, async match(k) { const v = m.get(k.url); return v ? new Response(v.body, v.init) : undefined; },
    async put(k, res) { m.set(k.url, { body: await res.text(), init: { status: res.status, headers: res.headers } }); } };
}

test("an address is cut to its network: IPv4 by octets, IPv6 by groups", () => {
  assert.equal(ipGroup("203.0.113.7"), "203.0.113.7");
  assert.equal(ipGroup("203.0.113.7", 3), "203.0.113");
  assert.equal(ipGroup("::ffff:203.0.113.7", 3), "::ffff:203.0.113");
  assert.equal(ipGroup("2001:0db8:1:2:aaaa::9"), "2001:db8:1:2");
  assert.equal(ipGroup("2001:db8:1:2::9", 3), "2001:db8:1");
  assert.equal(ipGroup("2001:db8::1"), "2001:db8:0:0");
  assert.equal(rateKey(from("2001:db8:1:2::77")), rateKey(from("2001:db8:1:2:ffff::1")));
  assert.notEqual(rateKey(from("203.0.113.7")), rateKey(from("203.0.113.8")));
  assert.equal(rateKey(from(null)), "none");
});

test("the local limiter: a fixed window per key, and the map stays small", () => {
  const ok = localLimiter({ limit: 3, windowSecs: 10, maxKeys: 4 });
  assert.deepEqual([1, 2, 3, 4].map(() => ok("a", 0)), [true, true, true, false]);
  assert.equal(ok("b", 0), true, "another key has its own count");
  assert.equal(ok("a", 10_000), true, "a new window starts over");
  for (let n = 0; n < 50; n++) ok(`k${n}`, 20_000);
  assert.equal(ok("a", 20_000), true);
});

test("the binding decides when it is there; without it, or if it throws, the isolate does", async () => {
  const keys = [];
  const env = (success) => ({ CALL_LIMITER: { limit: async ({ key: k }) => { keys.push(k); return { success }; } } });
  assert.equal(await allowed(from("203.0.113.7"), env(true)), true);
  assert.equal(await allowed(from("203.0.113.7"), env(false)), false);
  assert.deepEqual(keys, ["203.0.113.7", "203.0.113.7"]);
  const err = console.error; console.error = () => {};
  const broken = { CALL_LIMITER: { limit: async () => { throw new Error("down"); } } };
  assert.equal(await allowed(from("203.0.113.7"), broken, { fallback: () => false }), false);
  console.error = err;
  const ok = localLimiter();
  const n = [];
  for (let i = 0; i <= RATE.limit; i++) n.push(await allowed(from("198.51.100.1"), {}, { now: T, fallback: ok }));
  assert.equal(n.filter(Boolean).length, RATE.limit);
});

test("routes: a POST over the limit is a 429 with CORS and Retry-After, and reads nothing", async () => {
  const env = { RPC_URL: "https://x.test", CALL_LIMITER: { limit: async () => ({ success: false }) } };
  const post = (path) => worker.fetch(new Request(`https://x.test${path}`, { method: "POST", headers: { "cf-connecting-ip": "203.0.113.7", "content-type": "application/json" }, body: "{}" }), env, {});
  for (const path of ["/api/call/KNOTS", `/api/collect/${key().toBase58()}`]) {
    const r = await post(path);
    assert.equal(r.status, 429, path);
    assert.equal(r.headers.get("access-control-allow-origin"), "*");
    assert.equal(r.headers.get("retry-after"), String(RATE.windowSecs));
  }
  // The sponsor's own: the app hides the offer for a minute on "chain".
  const s = await worker.fetch(new Request("https://x.test/api/sponsor", { method: "POST", headers: { "cf-connecting-ip": "203.0.113.7", origin: "https://stookstreet.xyz", "content-type": "application/json" }, body: "{}" }), { ...env, SPONSOR_KEY: "k", SPONSOR_LIMITS: {} }, {});
  assert.deepEqual([s.status, (await s.json()).why], [429, "chain"]);
  // A GET of /api/collect reads the chain too.
  assert.equal((await worker.fetch(new Request(`https://x.test/api/collect/${key().toBase58()}`, { headers: { "cf-connecting-ip": "203.0.113.7" } }), env, {})).status, 429);
});

test("the call card is kept at the edge per coin for a minute; a loop does not reach the chain", async () => {
  const w = world(), conn = fakeConn(w.accounts), cache = fakeCache();
  const run = (req, url, sym, env) => call(req, url, sym, env, { conn, now: T, get: site });
  const url = new URL("https://x.test/api/call/knots");
  const a = await cachedCard(new Request(url), url, "knots", w.env, undefined, { cache, run });
  assert.equal(a.status, 200);
  const card = await a.json(), reads = conn.reads;
  for (const u of ["https://x.test/api/call/KNOTS", "https://x.test/api/call/KNOTS?round=x&amount=5"]) {
    const b = await cachedCard(new Request(u), new URL(u), "KNOTS", w.env, undefined, { cache, run });
    assert.equal(b.status, 200);
    assert.equal(b.headers.get("x-action-version"), "2.4", "the Actions headers on a hit");
    assert.equal(b.headers.get("cache-control"), "no-store");
    assert.deepEqual(await b.json(), card);
  }
  assert.equal(conn.reads, reads);
  assert.deepEqual([...cache.m.keys()], ["https://x.test/api/call/KNOTS"]);
  assert.equal([...cache.m.values()][0].init.headers.get("cache-control"), "max-age=60");
  // Not a coin: read and answered, never kept.
  const nope = new URL("https://x.test/api/call/NOPE");
  assert.equal((await cachedCard(new Request(nope), nope, "NOPE", w.env, undefined, { cache, run })).status, 404);
  assert.equal(cache.m.size, 1);
});

test("the call card: a 502 is not kept", async () => {
  const cache = fakeCache(), url = new URL("https://x.test/api/call/KNOTS");
  await cachedCard(new Request(url), url, "KNOTS", {}, undefined, { cache, run: async () => new Response("{}", { status: 502 }) });
  assert.equal(cache.m.size, 0);
});
