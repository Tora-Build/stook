import { aiChatter, bellIn, grammarChatter } from "./chatter.js";
import { apply } from "./apply.js";
import FEEDS from "../apps/stook/src/lib/feeds.json";

// The feeds the app can show; /pyth answers for these only, so the key it
// holds cannot be spent on anything else.
const FEED_IDS = new Set(FEEDS.map((f) => f.id.toLowerCase()));
// The live price's fallback for the crypto feeds (/pyth), by Pyth feed id.
const LIVE_FALLBACK = {
  e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43: "BTC-USD",
  ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d: "SOL-USD",
  dcef50dd0a4cd2dcc17e45df1676dcb336a11a61c69df7a0299b0150c672d25c: "DOGE-USD",
};

// stookstreet.xyz: static assets, plus two small data routes the page and the app
// read. Market data for display comes from public sources (Yahoo, CoinGecko,
// GeckoTerminal); a round settles only on the price the
// program reads on chain, never on these routes. Cached at the edge so the sources see one request a minute, not one per visitor.
const COINS = {
  ZCAT: { kind: "coingecko", id: "zcash", fallback: { kind: "yahoo", symbol: "ZEC-USD" } },
  SI: { kind: "coingecko", id: "nvidia-xstock", fallback: { kind: "yahoo", symbol: "NVDA" } },
  WIF: { kind: "coingecko", id: "dogwifcoin" },
};
const UA = { "user-agent": "Mozilla/5.0 stook-street", accept: "application/json" };

// Each coin's own mint on mainnet, for its dollar price (Jupiter). The app
// shows what a trade costs and pays in dollars as well as in the coin.
const BASE_MINTS = {
  ZCAT: "HcRLc9VDgjLeK154xDawfb1dmVJ98DoSqcwTHGqiDeJR",
  SI: "DEW9dSN6QpWyNthphCpMmAbZP1Q4cEKR9xQXAri98WDP",
  WIF: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
};

/** Jupiter's price API for the coins: { ZCAT: { usd, change24h }, … }; a coin it lacks is left out. */
async function coinQuotes(env) {
  // CoinGecko's on-chain prices (COINGECKO_API_KEY); Jupiter for a coin it
  // did not answer for.
  const [cg, out] = await Promise.all([geckoCoins(env), jupiterQuotes().catch((e) => { if (env.COINGECKO_API_KEY) return {}; throw e; })]);
  return { ...out, ...cg };
}
/** CoinGecko with the paid key when there is one. The key is only ever a header. */
const gecko = (env, path) => fetch((env?.COINGECKO_API_KEY ? "https://pro-api.coingecko.com" : "https://api.coingecko.com") + "/api/v3" + path, { headers: { ...UA, ...(env?.COINGECKO_API_KEY ? { "x-cg-pro-api-key": env.COINGECKO_API_KEY } : {}) }, signal: AbortSignal.timeout(4000) });
async function geckoCoins(env) {
  if (!env.COINGECKO_API_KEY) return {};
  try {
    const r = await gecko(env, `/onchain/simple/networks/solana/token_price/${Object.values(BASE_MINTS).join(",")}?include_24hr_price_change=true`);
    const a = r.ok ? (await r.json())?.data?.attributes : null, out = {};
    for (const [sym, mint] of Object.entries(BASE_MINTS)) {
      const usd = Number(a?.token_prices?.[mint]), chg = a?.h24_price_change_percentage?.[mint];
      if (usd > 0) out[sym] = { usd, change24h: chg == null ? null : Number(chg), source: "coingecko" };
    }
    return out;
  } catch { return {}; }
}
async function jupiterQuotes() {
  const MINTS = BASE_MINTS;
  const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${Object.values(MINTS).join(",")}`, { headers: UA });
  if (!r.ok) throw new Error(`jupiter ${r.status}`);
  const j = await r.json();
  const out = {};
  for (const [sym, mint] of Object.entries(MINTS)) {
    const q = j?.[mint], p = q?.usdPrice;
    if (typeof p === "number" && p > 0) out[sym] = { usd: p, change24h: typeof q.priceChange24h === "number" ? q.priceChange24h : null };
  }
  return out;
}

const RPC = "https://solana-rpc.publicnode.com";

/** A Raydium CLMM pool's spot price of token1 in token0, from sqrt_price_x64. */
async function clmmPrice(pool, dec0, dec1) {
  const j = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [pool, { encoding: "base64" }] }) })).json();
  const d = Uint8Array.from(atob(j.result.value.data[0]), (c) => c.charCodeAt(0));
  const o = 8 + 1 + 32 * 7 + 2 + 2 + 16;                       // …tick_spacing, liquidity, then sqrt_price_x64
  const dv = new DataView(d.buffer);
  const sqrt = Number(dv.getBigUint64(o, true)) + Number(dv.getBigUint64(o + 8, true)) * 2 ** 64;
  const p = sqrt / 2 ** 64;
  return p * p * 10 ** (dec0 - dec1);                          // token1 per token0
}

// KV is read through a minute of memory: an isolate serves many requests, and
// the free plan counts every read. (A cached-at-the-edge read still counts.)
const memo = new Map();
async function kvJson(kv, key, ttl = 60_000) {
  const m = memo.get(key); if (m && Date.now() - m.at < ttl) return m.v;
  const v = await kv.get(key, "json"); memo.set(key, { at: Date.now(), v }); return v;
}

/** [ [unix seconds, price], … ] over roughly the last day, oldest first.
 *  Requests only read the stored day; `record` (the five-minute cron, one
 *  writer for the whole world) appends to it. */
async function series(src, record = false) {
  if (src.kind === "raydium-clmm" || src.kind === "jupiter") {
    let price;
    if (src.kind === "jupiter") {
      const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${src.mint}`, { headers: UA });
      price = (await r.json())?.[src.mint]?.usdPrice;
      if (typeof price !== "number" || !(price > 0)) return [];
    } else {
      const [perQuote, quote] = await Promise.all([clmmPrice(src.pool, src.quoteDecimals, src.baseDecimals), series({ kind: "yahoo", symbol: src.quoteSymbol })]);
      const q = quote[quote.length - 1];
      if (!q) return [];
      price = q[1] / perQuote;
    }
    const point = [Math.floor(Date.now() / 1000), price];
    // Keep our own day of history: one point per five minutes in KV.
    if (!src.kv) return [point];
    const key = `series:${src.key}`, dayAgo = point[0] - 86_400;
    let pts = ((record ? await src.kv.get(key, "json") : await kvJson(src.kv, key)) || []).filter((p) => p[0] >= dayAgo);
    if (record) { pts.push(point); await src.kv.put(key, JSON.stringify(pts)); memo.delete(key); return pts; }
    return [...pts, point];
  }
  if (src.kind === "yahoo") {
    const j = await (await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${src.symbol}?range=1d&interval=5m`, { headers: UA })).json();
    const r = j.chart.result[0]; const close = r.indicators.quote[0].close;
    return r.timestamp.map((t, i) => [t, close[i]]).filter((p) => p[1] != null);
  }
  if (src.kind === "coingecko") {
    try {
      const r = await gecko(src.env, `/coins/${src.id}/market_chart?vs_currency=usd&days=1`);
      const pts = r.ok ? (await r.json()).prices.map(([ms, p]) => [Math.floor(ms / 1000), p]) : [];
      if (pts.length) return pts;
    } catch { /* the fallback */ }
    return src.fallback ? series(src.fallback) : [];
  }
  if (src.kind === "geckoterminal") {
    const r = await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${src.pool}/ohlcv/minute?aggregate=15&limit=96`, { headers: UA });
    const j = await r.json();
    if (!j.data) throw new Error(`geckoterminal ${r.status}: ${JSON.stringify(j).slice(0, 80)}`);
    return j.data.attributes.ohlcv_list.map(([t, , , , close]) => [t, close]).reverse();
  }
  return [];
}

// What the floor talks about: each coin's anchor (name, price, move) and the
// coin's own dollar price and move, and the time to the bell.
// A coin's ticker, where it differs from its key here.
const TICKER = {};
const ANCHORS = { ZCAT: ["Zcash", 2], SI: ["NVDAx", 2], WIF: ["dogwifhat", 4] };
// The test build's feeds, the text `coingecko:<coin id>` (program: posted_oracle).
const GECKO_FEEDS = Object.fromEntries(Object.values(COINS).map((c) => [[...`coingecko:${c.id}`].map((x) => x.charCodeAt(0).toString(16)).join("").padEnd(64, "0"), c.id]));

/** A coin page's link preview: crawlers read the HTML and run no script, so the
 *  page's title and description are set here, on the way out. Anything else
 *  passes through untouched. */
/** The asset as a byte range when the request asks for one ("bytes=a-b", "a-", "-n"), else whole with Accept-Ranges. */
async function videoRange(request, res) {
  if (res.status !== 200) return res;
  const headers = new Headers(res.headers);
  headers.set("accept-ranges", "bytes");
  const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") || "");
  if (!m || (m[1] === "" && m[2] === "")) return new Response(res.body, { status: 200, headers });
  const buf = await res.arrayBuffer(), size = buf.byteLength;
  let start, end;
  if (m[1] === "") { start = Math.max(0, size - Number(m[2])); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1); }
  if (start >= size || start > end) { headers.set("content-range", `bytes */${size}`); headers.delete("content-length"); return new Response(null, { status: 416, headers }); }
  headers.set("content-range", `bytes ${start}-${end}/${size}`);
  headers.set("content-length", String(end - start + 1));
  return new Response(request.method === "HEAD" ? null : buf.slice(start, end + 1), { status: 206, headers });
}

function coinPreview(url, res) {
  const call = url.pathname.match(/^\/call\/([A-Za-z]+)\/?$/), paid = call && call[1].toUpperCase();
  if (ANCHORS[paid] && (res.headers.get("content-type") || "").includes("text/html")) {
    const t = `Where will ${ANCHORS[paid][0]} close? Paid in ${paid} · Stook Street`, d = "Where will the price be at 4 PM New York? The closer you are, the more it pays.";
    const put = (v) => ({ element(e) { e.setAttribute("content", v); } });
    return new HTMLRewriter()
      .on("title", { element(e) { e.setInnerContent(t); } })
      .on('meta[property="og:title"]', put(t)).on('meta[name="twitter:title"]', put(t))
      .on('meta[name="description"]', put(d)).on('meta[property="og:description"]', put(d)).on('meta[name="twitter:description"]', put(d))
      .on('meta[property="og:url"]', put(url.origin + url.pathname))
      .transform(res);
  }
  const m = url.pathname.match(/^\/c\/([A-Za-z]+)\/?$/), sym = m && m[1].toUpperCase();
  if (!sym || !ANCHORS[sym] || !(res.headers.get("content-type") || "").includes("text/html")) return res;
  const tk = TICKER[sym] ?? sym;
  const title = `$${tk} · where will ${ANCHORS[sym][0]} close? · Stook Street`;
  const desc = `Call where ${ANCHORS[sym][0]} closes at 4 PM New York, paid in $${tk}. The closer you are, the more it pays.`;
  const set = (v) => ({ element(e) { e.setAttribute("content", v); } });
  return new HTMLRewriter()
    .on("title", { element(e) { e.setInnerContent(title); } })
    .on('meta[property="og:title"]', set(title)).on('meta[name="twitter:title"]', set(title))
    .on('meta[name="description"]', set(desc)).on('meta[property="og:description"]', set(desc)).on('meta[name="twitter:description"]', set(desc))
    .on('meta[property="og:url"]', set(url.origin + url.pathname))
    .transform(res);
}
async function floorData(env) {
  const [tape, coins] = await Promise.all([fromTape(env, "/prices").catch(() => null), coinQuotes(env).catch(() => ({}))]);
  const bell = bellIn();
  // The floor and its chatter: the coins that have a table.
  const out = await Promise.all(Object.keys(ANCHORS).map(async (k) => {
    let p = null, chg = null;
    const t = COINS[k].kind === "coingecko" ? null : tape?.[k];
    if (typeof t?.price === "number") { p = t.price; chg = typeof t.change24h === "number" ? t.change24h : null; }
    else {
      try { const pts = await series({ ...COINS[k], env, kv: env.SERIES, key: k }); const l = pts[pts.length - 1], f = pts[0]; if (l) { p = l[1]; chg = pts.length > 1 ? (l[1] / f[1] - 1) * 100 : null; } } catch {}
    }
    const [anchor, dp] = ANCHORS[k] ?? [k, 2];
    return { coin: k, ticker: TICKER[k] ?? k, anchor, dp, price: p, chg, usd: coins[k]?.usd ?? null, usdChg: coins[k]?.change24h ?? null, bell };
  }));
  return { coins: out };
}

/** The AI's latest conversations, written hourly by the cron, and the lines it has used lately. */
const AI_KEY = "chatter:ai", SEEN_KEY = "chatter:seen";
async function refreshAiChatter(env, why = {}) {
  const data = await floorData(env);
  const seen = new Set((await env.SERIES.get(SEEN_KEY, "json")) ?? []);
  const fresh = await aiChatter(env, data, seen, why);
  if (!fresh.length) return 0;
  await env.SERIES.put(AI_KEY, JSON.stringify({ at: Date.now(), convos: fresh }));
  await env.SERIES.put(SEEN_KEY, JSON.stringify([...seen].slice(-400)));
  return fresh.length;
}

/** The tape's current public address (a quick tunnel, re-announced when it restarts). */
async function tapeUrl(env) { const m = memo.get("tape:url"); if (m && Date.now() - m.at < 60_000) return m.v; const v = await env.SERIES.get("tape:url"); memo.set("tape:url", { at: Date.now(), v }); return v; }

/** Ask the tape; null if it is down or slow. */
async function fromTape(env, path) {
  const base = await tapeUrl(env); if (!base) return null;
  try { const r = await fetch(base + path, { signal: AbortSignal.timeout(2500) }); if (!r.ok) return null; return await r.json(); } catch { return null; }
}

/** A route's copy at the edge, if there is one. The zone puts its own browser
 *  cache time (4 hours) on a hit, so it is set short again here: the edge, not
 *  the browser, decides how long an answer lives. */
async function cached(cache, key) {
  const hit = await cache.match(key); if (!hit) return null;
  const res = new Response(hit.body, hit);
  res.headers.set("cache-control", "public, max-age=5");
  return res;
}

// /gecko/history's prices for one coin. Kept at the edge for ten minutes, so
// CoinGecko sees two requests per coin per ten minutes from it:
// - hourly points for the last 32 days (any plan, auto granularity);
// - five-minute points for the last 22 hours (any plan: CoinGecko gives
//   them for a range within a day of now).
// Older five-minute points need `interval=5m`. CoinGecko's docs list it for
// the Enterprise plan only, at most 10 days a request. So it is asked only
// with the key, once per 10-day block; a block that is over is kept a week,
// the open one an hour. A refusal is kept a day, so it costs one request a day.
const HIST_TTL = 600, FIVE_MIN_BLOCK = 10 * 86_400, FIVE_MIN_RECENT = 22 * 3600;
async function chartPoints(r) {
  if (!r.ok) throw Object.assign(new Error(`coingecko ${r.status}`), { status: r.status });
  const j = await r.json();
  return (Array.isArray(j?.prices) ? j.prices : []).filter(([, p]) => p > 0).map(([ms, p]) => [Math.round(ms / 1000), p]).sort((a, b) => a[0] - b[0]);
}
/** True when the points are five minutes apart or closer: CoinGecko may answer hourly instead. */
const fiveMinutely = (pts) => pts.length > 2 && (pts[pts.length - 1][0] - pts[0][0]) / (pts.length - 1) <= 360;
/** The first point [unix s, price] at or up to `gap` seconds after `at`, or null. */
function firstAfter(points, at, gap) {
  let best = null;
  for (const pt of points) if (pt[0] >= at && pt[0] <= at + gap && pt[1] > 0 && (!best || pt[0] < best[0])) best = pt;
  return best;
}
/** A JSON value from the edge cache, or made now and kept `ttl` seconds. */
async function kept(ctx, key, ttl, make) {
  const hit = await caches.default.match(key);
  if (hit) return hit.json();
  const v = await make();
  ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(v), { headers: { "content-type": "application/json", "cache-control": `public, max-age=${ttl}` } })));
  return v;
}
function geckoHistory(env, ctx, origin, coinId) {
  const k = (what) => new Request(`${origin}/gecko/history-cache/${coinId}/${what}`);
  const range = (from, to) => `/coins/${coinId}/market_chart/range?vs_currency=usd&from=${from}&to=${to}`;
  return kept(ctx, k("all"), HIST_TTL, async () => {
    const to = Math.floor(Date.now() / 300_000) * 300, from = to - 46 * 86_400;
    const [hourly, recent] = await Promise.all([
      gecko(env, range(from, to)).then(chartPoints),
      gecko(env, range(to - FIVE_MIN_RECENT, to)).then(chartPoints).catch(() => []),
    ]);
    if (!hourly.length) throw new Error("empty");
    const fine = fiveMinutely(recent) ? [...recent] : [];
    if (env.COINGECKO_API_KEY && !(await caches.default.match(k("5m-refused")))) {
      const refused = () => ctx.waitUntil(caches.default.put(k("5m-refused"), new Response("1", { headers: { "cache-control": "public, max-age=86400" } })));
      for (let lo = Math.floor(from / FIVE_MIN_BLOCK) * FIVE_MIN_BLOCK; lo < to - FIVE_MIN_RECENT; lo += FIVE_MIN_BLOCK) {
        const hi = lo + FIVE_MIN_BLOCK;
        try {
          const pts = await kept(ctx, k(`5m-${lo}`), hi < to - FIVE_MIN_RECENT ? 7 * 86_400 : 3600, () => gecko(env, `${range(lo, hi)}&interval=5m`).then(chartPoints));
          if (!fiveMinutely(pts)) { refused(); break; }
          fine.push(...pts.filter(([t]) => t >= from && t < to - FIVE_MIN_RECENT));
        } catch (e) { if (e.status >= 400 && e.status < 500 && e.status !== 429) refused(); break; }
      }
      fine.sort((a, b) => a[0] - b[0]);
    }
    return { hourly, fine };
  });
}

const HOME = "stookstreet.xyz";

export default {
  // Every five minutes: one point of history for the pools only we record.
  // Hourly: a fresh batch of AI chatter about what happened.
  async scheduled(event, env, ctx) {
    if (event.cron === "*/5 * * * *") { ctx.waitUntil(Promise.all(Object.entries(COINS).filter(([, c]) => c.kind === "raydium-clmm" || c.kind === "jupiter").map(([k, c]) => series({ ...c, kv: env.SERIES, key: k }, true).catch(() => null)))); return; }
    ctx.waitUntil(refreshAiChatter(env));
  },

  async fetch(request, env, ctx) {
    // One home: stookstreet.xyz. Pages on the old name (and on www.) move
    // there for good, path and query kept; the data routes answer on every
    // name, since the keeper, the tape and aggregators call them by address
    // and a redirected POST would lose its body.
    {
      const u = new URL(request.url);
      const data = /^\/(prices|chart|usd|coins|supply|chatter|pyth|history|stats|lines)$|^\/actions\.json$|^\/(chatter|tape|hermes|api)\//.test(u.pathname);
      if (u.hostname !== HOME && !data && !u.hostname.endsWith(".workers.dev") && u.hostname !== "localhost") {
        return Response.redirect(`https://${HOME}${u.pathname}${u.search}`, 301);
      }
    }
    const url = new URL(request.url);
    // Call links: the Worker in infra/actions builds them; /actions.json tells
    // a Solana Actions client which address answers for a page.
    if (url.pathname.startsWith("/api/")) return env.ACTIONS ? env.ACTIONS.fetch(request) : new Response("not found", { status: 404 });
    if (url.pathname === "/actions.json") return new Response(JSON.stringify({ rules: [{ pathPattern: "/call/*", apiPath: "/api/call/*" }, { pathPattern: "/api/**", apiPath: "/api/**" }] }), { headers: { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-methods": "GET,OPTIONS", "access-control-allow-headers": "*" } });
    // Hermes for a keeper running away from the VPS: the price updates at one
    // second, for our feeds only, behind a token of its own. The Pyth key
    // stays here.
    if (url.pathname.startsWith("/hermes/v2/updates/price/")) {
      if (!env.HERMES_PROXY_TOKEN || request.headers.get("authorization") !== `Bearer ${env.HERMES_PROXY_TOKEN}`) return new Response("no", { status: 401 });
      const at = url.pathname.slice("/hermes/v2/updates/price/".length), ids = url.searchParams.getAll("ids[]").map((x) => x.toLowerCase().replace(/^0x/, ""));
      if (!/^\d{9,11}$/.test(at) || !ids.length || !ids.every((x) => FEED_IDS.has(x))) return new Response("bad request", { status: 400 });
      const q = ids.map((x) => `ids%5B%5D=${x}`).join("&") + "&encoding=base64";
      const r = await fetch(`https://hermes.pyth.network/v2/updates/price/${at}?${q}`, { headers: { authorization: `Bearer ${env.PYTH_API_KEY}` } });
      return new Response(r.body, { status: r.status, headers: { "content-type": "application/json" } });
    }
    // /pyth?id=: the live price for one of the app's feeds: CoinGecko for the
    // test tables, Pyth (Hermes) for Pyth feeds. Display only.
    if (url.pathname === "/pyth") {
      const id = (url.searchParams.get("id") ?? "").toLowerCase().replace(/^0x/, "");
      const coinId = Object.hasOwn(GECKO_FEEDS, id) ? GECKO_FEEDS[id] : null;
      if (!coinId && !FEED_IDS.has(id)) return new Response(JSON.stringify({ error: "unknown feed" }), { status: 404, headers: { "content-type": "application/json" } });
      const cache = caches.default, key = new Request(`${url.origin}/pyth?id=${id}`);
      const hit = await cached(cache, key); if (hit) return hit;
      let body, status = 200;
      if (coinId) {
        try {
          const q = (await (await gecko(env, `/simple/price?ids=${coinId}&vs_currencies=usd&include_last_updated_at=true`)).json())?.[coinId];
          if (!(q?.usd > 0)) throw new Error("coingecko");
          body = { price: String(Math.round(q.usd * 1e8)), conf: "0", expo: -8, publishTime: q.last_updated_at, source: "coingecko" };
        } catch { body = { error: "unavailable" }; status = 502; }
      } else try {
        if (!env.PYTH_API_KEY) throw new Error("no key");
        const r = await fetch(`https://hermes.pyth.network/v2/updates/price/latest?ids%5B%5D=${id}&parsed=true&encoding=hex`, { headers: { authorization: `Bearer ${env.PYTH_API_KEY}` } });
        const p = (await r.json())?.parsed?.[0]?.price;
        if (!p) throw new Error(`hermes ${r.status}`);
        body = { price: p.price, conf: p.conf, expo: p.expo, publishTime: p.publish_time };
      } catch (e) {
        // Hermes serves paid keys only (since 2026-10-06). For the live price on
        // a round page, display only, Coinbase's public ticker for the crypto
        // feeds: within a few hundredths of a percent of Pyth. Settlement
        // never reads this.
        const product = LIVE_FALLBACK[id];
        try {
          if (!product) throw new Error("no fallback");
          const t = await (await fetch(`https://api.exchange.coinbase.com/products/${product}/ticker`, { headers: { "user-agent": "stookstreet.xyz" } })).json();
          const px = Number(t.price), half = (Number(t.ask) - Number(t.bid)) / 2;
          if (!(px > 0)) throw new Error("coinbase");
          body = { price: String(Math.round(px * 1e8)), conf: String(Math.max(1, Math.round(Math.abs(half) * 1e8))), expo: -8, publishTime: Math.floor(Date.parse(t.time) / 1000) || Math.floor(Date.now() / 1000), source: "coinbase" };
        } catch { body = { error: "unavailable" }; status = 502; }
      }
      const res = new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": `public, max-age=${status === 200 ? 5 : 10}`, "access-control-allow-origin": "*", "x-content-type-options": "nosniff" } });
      if (status === 200) ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    // /gecko/at?id=<feed hex>&t=<unix>: CoinGecko's price for a round's
    // close, asked again now, by the keeper's rule (gecko.mjs): the first
    // point at or up to five minutes after the close. The round page shows it
    // beside the price posted on chain, so anyone can see the two agree.
    if (url.pathname === "/gecko/at") {
      const id = (url.searchParams.get("id") ?? "").toLowerCase().replace(/^0x/, "");
      const t = Number(url.searchParams.get("t"));
      const coinId = Object.hasOwn(GECKO_FEEDS, id) ? GECKO_FEEDS[id] : null;
      const nowS = Math.floor(Date.now() / 1000);
      const head = { "content-type": "application/json", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" };
      if (!coinId || !Number.isInteger(t) || t % 60 !== 0 || t > nowS - 300 || t < nowS - 90 * 86_400) return new Response(JSON.stringify({ error: "unknown feed or time" }), { status: 400, headers: head });
      const cache = caches.default, key = new Request(`${url.origin}/gecko/at?id=${id}&t=${t}`);
      const hit = await cached(cache, key); if (hit) return hit;
      let body, status = 200;
      try {
        const range = `/coins/${coinId}/market_chart/range?vs_currency=usd&from=${t - 600}&to=${t + 900}`;
        // Five-minute points for an old close need the paid API's interval.
        let r = env.COINGECKO_API_KEY ? await gecko(env, range + "&interval=5m") : null;
        if (!r?.ok) r = await gecko(env, range);
        const points = (await r.json())?.prices ?? [];
        let best = null;
        for (const [ms, p] of points) { const at = ms / 1000; if (at >= t && at <= t + 300 && p > 0 && (!best || at < best[0])) best = [at, p]; }
        body = best ? { coin: coinId, at: t, pointAt: Math.round(best[0]), price: String(Math.round(best[1] * 1e8)), expo: -8, source: "coingecko" } : { coin: coinId, at: t, price: null, source: "coingecko" };
      } catch { body = { error: "unavailable" }; status = 502; }
      const res = new Response(JSON.stringify(body), { status, headers: { ...head, "cache-control": `public, max-age=${status === 200 ? 300 : 10}` } });
      if (status === 200 && body.price) ctx.waitUntil(cache.put(key, new Response(res.clone().body, { headers: { ...head, "cache-control": "public, max-age=86400" } })));
      return res;
    }
    // /gecko/history?id=<feed hex>&t=<close>,<close>,…: CoinGecko's price for
    // each past close, for the round page's risk panel. Display only. Each
    // close is taken by the keeper's settlement rule (gecko.mjs) where
    // CoinGecko has five-minute points: the first point at or up to five
    // minutes after it ("5m"). Where it has only hourly points: the first
    // point within the hour after it ("1h"). Also `points`, the hourly
    // prices for the last 32 days, as before.
    if (url.pathname === "/gecko/history") {
      const id = (url.searchParams.get("id") ?? "").toLowerCase().replace(/^0x/, "");
      const coinId = Object.hasOwn(GECKO_FEEDS, id) ? GECKO_FEEDS[id] : null;
      const head = { "content-type": "application/json", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" };
      const nowS = Math.floor(Date.now() / 1000);
      const ts = (url.searchParams.get("t") ?? "").split(",").filter(Boolean).map(Number);
      if (!coinId || ts.length > 100 || ts.some((t) => !Number.isInteger(t) || t % 60 !== 0 || t > nowS || t < nowS - 90 * 86_400)) return new Response(JSON.stringify({ error: "unknown feed or time" }), { status: 400, headers: head });
      let body, status = 200;
      try {
        const raw = await geckoHistory(env, ctx, url.origin, coinId);
        const closes = ts.map((at) => {
          const fine = firstAfter(raw.fine, at, 300), hour = fine ? null : firstAfter(raw.hourly, at, 3600);
          const hit = fine ?? hour;
          return hit ? { at, pointAt: hit[0], price: hit[1], rule: fine ? "5m" : "1h" } : { at, price: null, rule: null };
        });
        body = { coin: coinId, source: "coingecko", fineFrom: raw.fine[0]?.[0] ?? null, closes, points: raw.hourly };
      } catch { body = { error: "unavailable" }; status = 502; }
      return new Response(JSON.stringify(body), { status, headers: { ...head, "cache-control": `public, max-age=${status === 200 ? 300 : 10}` } });
    }
    // /gecko/gates?series=<base58>: why the keeper has not posted a CoinGecko
    // price for this series yet, by gate (infra/ladder-crank gecko.mjs
    // GATES), from the ledger by the board's path (as /stats). The round page
    // asks only while a round waits for its price, once a minute; a minute at
    // the edge. Under /gecko/*, so wrangler.toml needs no new route.
    if (url.pathname === "/gecko/gates") {
      const cors = { "content-type": "application/json", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" };
      if (request.method !== "GET" && request.method !== "HEAD") return new Response('{"error":"read only"}', { status: 405, headers: { ...cors, allow: "GET, HEAD" } });
      const series = url.searchParams.get("series") ?? "";
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(series)) return new Response(JSON.stringify({ error: "series must be a base58 address" }), { status: 400, headers: cors });
      const cache = caches.default, key = new Request(`${url.origin}/gecko/gates?series=${series}`);
      const hit = await cached(cache, key); if (hit) return hit;
      const base = await tapeUrl(env);
      let body = '{"error":"gates unavailable"}', status = 503;
      if (base) {
        // a ledger without /gates answers this path with a board or an error: still "unavailable"
        try { const r = await fetch(`${base}/leaderboard?gates=1&series=${series}`, { signal: AbortSignal.timeout(8000) }); if (r.status === 200) { const t = await r.text(); if (Array.isArray(JSON.parse(t).refusals)) { body = t; status = 200; } } }
        catch { status = 502; }
      }
      const res = new Response(body, { status, headers: { ...cors, "cache-control": `public, max-age=${status === 200 ? 60 : 30}` } });
      if (status === 200) ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    // An application to list a coin (the list page's form; site/apply.js).
    if (url.pathname === "/apply" && request.method === "POST") return apply(request, env);
    // /chatter: conversations for the floor, from the grammar (new every
    // minute) and the AI's latest hourly batch, shuffled together.
    // The cron's job on demand, for the operator (the tape's token).
    if (url.pathname === "/chatter/refresh" && request.method === "POST") {
      if (!env.TAPE_TOKEN || request.headers.get("authorization") !== `Bearer ${env.TAPE_TOKEN}`) return new Response("no", { status: 401 });
      const why = url.searchParams.get("model") ? { only: url.searchParams.get("model") } : {};
      return new Response(JSON.stringify({ added: await refreshAiChatter(env, why), why }), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/chatter") {
      const cache = caches.default, key = new Request(url.origin + "/chatter");
      const hit = await cached(cache, key); if (hit) return hit;
      const data = await floorData(env);
      const ai = (await kvJson(env.SERIES, AI_KEY))?.convos ?? [];
      const minute = Math.floor(Date.now() / 60_000);
      const grammar = grammarChatter(data, 36, minute * 2654435761);
      const mixed = [...ai, ...grammar].map((c, i) => [((i * 2654435761 + minute) >>> 0) % 997, c]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
      const res = new Response(JSON.stringify({ at: Date.now(), convos: mixed }), { headers: { "content-type": "application/json", "cache-control": "public, max-age=60", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" } });
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    // The tape announces where it is.
    if (url.pathname === "/tape/register" && request.method === "POST") {
      if (!env.TAPE_TOKEN || request.headers.get("authorization") !== `Bearer ${env.TAPE_TOKEN}`) return new Response("no", { status: 401 });
      const { url: u } = await request.json(); if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(u)) return new Response("bad url", { status: 400 });
      await env.SERIES.put("tape:url", u); memo.delete("tape:url"); return new Response("ok");
    }
    // Live stream and candles straight from the tape (no cache). Only known
    // coins and plain numbers go through, and what comes back is served as
    // the type it must be, whatever the tape says.
    if (url.pathname === "/tape/stream" || url.pathname === "/tape/candles") {
      const base = await tapeUrl(env); if (!base) return new Response("tape offline", { status: 503 });
      if (url.pathname === "/tape/stream") {
        const r = await fetch(base + "/stream", { headers: { accept: "text/event-stream" } });
        return new Response(r.body, { status: r.status, headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-content-type-options": "nosniff" } });
      }
      const coin = url.searchParams.get("coin"), q = new URLSearchParams({ coin: coin ?? "" });
      if (!coin || !Object.hasOwn(COINS, coin)) return new Response("unknown coin", { status: 404 });
      for (const k of ["res", "from"]) { const v = url.searchParams.get(k); if (v !== null) { if (!/^\d{1,12}$/.test(v)) return new Response(`bad ${k}`, { status: 400 }); q.set(k, v); } }
      const r = await fetch(`${base}/candles?${q}`);
      return new Response(r.body, { status: r.status, headers: { "content-type": "application/json", "x-content-type-options": "nosniff" } });
    }
    // /history?wallet=: a wallet's rounds, from the ledger on the box (reached
    // through the tape's tunnel, which passes /history to it). Every round it
    // played, what went in and came out, and how each ended. Public data, read
    // only; 15 seconds at the edge so a page that re-renders asks once.
    if (url.pathname === "/history") {
      const p = url.searchParams, q = new URLSearchParams();
      const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
      const bad = (why) => new Response(JSON.stringify({ error: why }), { status: 400, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });
      const wallet = p.get("wallet") ?? "";
      if (!B58.test(wallet)) return bad("wallet must be a base58 address");
      q.set("wallet", wallet);
      const limit = p.get("limit"); if (limit !== null) { if (!/^\d{1,2}$/.test(limit)) return bad("bad limit"); q.set("limit", limit); }
      const before = p.get("before"); if (before !== null) { if (!/^\d{1,12}_[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(before)) return bad("bad before"); q.set("before", before); }
      const coin = p.get("coin"); if (coin !== null) { if (!/^[A-Z]{1,10}$/.test(coin) && !B58.test(coin)) return bad("bad coin"); q.set("coin", coin); }
      const result = p.get("result"); if (result !== null) { if (!["won", "missed", "refunded", "open", "unclaimed"].includes(result)) return bad("bad result"); q.set("result", result); }
      const cache = caches.default, key = new Request(`${url.origin}/history?${q}`);
      const hit = await cached(cache, key); if (hit) return hit;
      const base = await tapeUrl(env);
      let body = '{"error":"history unavailable"}', status = 503;
      if (base) {
        try { const r = await fetch(`${base}/history?${q}`, { signal: AbortSignal.timeout(8000) }); status = r.status; body = await r.text(); if (status === 200) JSON.parse(body); }
        catch { status = 502; body = '{"error":"history unavailable"}'; }
      }
      const res = new Response(body, { status, headers: { "content-type": "application/json", "cache-control": `public, max-age=${status === 200 ? 15 : 5}`, "access-control-allow-origin": "*", "x-content-type-options": "nosniff" } });
      if (status === 200) ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    // /days?coin=&from=&to=: a coin's finished days from the ledger, closed
    // rounds included, for the calendar. Five minutes at the edge.
    if (url.pathname === "/days") {
      const p = url.searchParams;
      const coin = p.get("coin") ?? "", from = p.get("from") ?? "", to = p.get("to") ?? "";
      if (!/^[A-Z]{1,10}$/.test(coin) || !/^\d{1,7}$/.test(from) || !/^\d{1,7}$/.test(to)) return new Response(JSON.stringify({ error: "coin, from and to" }), { status: 400, headers: { "content-type": "application/json" } });
      const q = new URLSearchParams({ coin, from, to });
      const cache = caches.default, key = new Request(`${url.origin}/days?${q}`);
      const hit = await cached(cache, key); if (hit) return hit;
      const base = await tapeUrl(env);
      let body = '{"error":"days unavailable"}', status = 503;
      if (base) {
        try { const r = await fetch(`${base}/days?${q}`, { signal: AbortSignal.timeout(8000) }); status = r.status; body = await r.text(); if (status === 200) JSON.parse(body); }
        catch { status = 502; body = '{"error":"days unavailable"}'; }
      }
      const res = new Response(body, { status, headers: { "content-type": "application/json", "cache-control": `public, max-age=${status === 200 ? 300 : 5}`, "x-content-type-options": "nosniff" } });
      if (status === 200) ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    // /leaderboard?coin=&days=[&week=]: the street's callers in one coin,
    // best net first, or in every coin (coin=ALL) by season points, over the
    // last days or one prize week back, from the ledger (as /history). The ledger rescores every five
    // minutes, so a minute at the edge loses nothing.
    if (url.pathname === "/leaderboard") {
      const p = url.searchParams, q = new URLSearchParams();
      const bad = (why) => new Response(JSON.stringify({ error: why }), { status: 400, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });
      const coin = p.get("coin") ?? ""; if (!/^[A-Z]{1,10}$/.test(coin)) return bad("coin must be a symbol"); q.set("coin", coin);
      const days = p.get("days") ?? "0"; if (!["0", "7", "30"].includes(days)) return bad("days must be 0, 7 or 30"); q.set("days", days);
      const limit = p.get("limit"); if (limit !== null) { if (!/^\d{1,3}$/.test(limit)) return bad("bad limit"); q.set("limit", limit); }
      const week = p.get("week"); if (week !== null) { if (!/^\d{1,2}$/.test(week)) return bad("bad week"); q.set("week", week); }
      const cache = caches.default, key = new Request(`${url.origin}/leaderboard?${q}`);
      const hit = await cached(cache, key); if (hit) return hit;
      const base = await tapeUrl(env);
      let body = '{"error":"leaderboard unavailable"}', status = 503;
      if (base) {
        try { const r = await fetch(`${base}/leaderboard?${q}`, { signal: AbortSignal.timeout(8000) }); status = r.status; body = await r.text(); if (status === 200) JSON.parse(body); }
        catch { status = 502; body = '{"error":"leaderboard unavailable"}'; }
      }
      const res = new Response(body, { status, headers: { "content-type": "application/json", "cache-control": `public, max-age=${status === 200 ? 60 : 5}`, "access-control-allow-origin": "*", "x-content-type-options": "nosniff" } });
      if (status === 200) ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    // /stats: the usage counts, people apart from the sim's wallets and our
    // own (infra/ledger/README.md says what each number is). From the ledger,
    // by the board's path, as the tape passes that on. Counted every five
    // minutes there; one minute at the edge.
    if (url.pathname === "/stats") {
      const cors = { "content-type": "application/json", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" };
      if (request.method !== "GET" && request.method !== "HEAD") return new Response('{"error":"read only"}', { status: 405, headers: { ...cors, allow: "GET, HEAD" } });
      const cache = caches.default, key = new Request(`${url.origin}/stats`);
      const hit = await cached(cache, key); if (hit) return hit;
      const base = await tapeUrl(env);
      let body = '{"error":"stats unavailable"}', status = 503;
      if (base) {
        // a ledger without /stats answers this path with an error: still "unavailable"
        try { const r = await fetch(`${base}/leaderboard?stats=1`, { signal: AbortSignal.timeout(8000) }); if (r.status === 200) { const t = await r.text(); if (JSON.parse(t).sinceDec1) { body = t; status = 200; } } }
        catch { status = 502; }
      }
      const res = new Response(body, { status, headers: { ...cors, "cache-control": `public, max-age=${status === 200 ? 60 : 5}` } });
      if (status === 200) ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    // /lines?series=&from=&to=[&limit=] or ?series=&index=[&n=][&limit=]:
    // The Cone's Ghost Race, the best lines in one 15-minute series, from the
    // ledger. Asked by the board's path (as /stats), since the tape passes
    // that on. 30 seconds at the edge; the ledger keeps its own answer 15 s.
    if (url.pathname === "/lines") {
      const cors = { "content-type": "application/json", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" };
      if (request.method !== "GET" && request.method !== "HEAD") return new Response('{"error":"read only"}', { status: 405, headers: { ...cors, allow: "GET, HEAD" } });
      const p = url.searchParams, q = new URLSearchParams({ lines: "1" });
      const bad = (why) => new Response(JSON.stringify({ error: why }), { status: 400, headers: cors });
      const series = p.get("series") ?? ""; if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(series)) return bad("series must be a base58 address"); q.set("series", series);
      for (const k of ["from", "to", "index"]) { const v = p.get(k); if (v !== null) { if (!/^\d{1,12}$/.test(v)) return bad(`bad ${k}`); q.set(k, v); } }
      if (!q.has("index") && !(q.has("from") && q.has("to"))) return bad("give from and to, or index");
      const n = p.get("n"); if (n !== null) { if (!/^[1-8]$/.test(n)) return bad("n must be 1 to 8"); q.set("n", n); }
      const limit = p.get("limit"); if (limit !== null) { if (!/^\d{1,2}$/.test(limit) || Number(limit) < 1 || Number(limit) > 20) return bad("limit must be 1 to 20"); q.set("limit", limit); }
      const cache = caches.default, key = new Request(`${url.origin}/lines?${q}`);
      const hit = await cached(cache, key); if (hit) return hit;
      const base = await tapeUrl(env);
      let body = '{"error":"lines unavailable"}', status = 503;
      if (base) {
        // a ledger without /lines answers this path with a board or an error: still "unavailable"
        try { const r = await fetch(`${base}/leaderboard?${q}`, { signal: AbortSignal.timeout(8000) }); if (r.status === 200) {
          const t = await r.text(), o = JSON.parse(t);
          if (Array.isArray(o.lines)) {
            // A ledger from before short ids sends the whole sig, and the sig leads to the wallet: hash it here too.
            const long = o.lines.filter((l) => typeof l?.id === "string" && !/^[0-9a-f]{12}$/.test(l.id));
            for (const l of long) l.id = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(l.id)))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
            body = long.length ? JSON.stringify(o) : t; status = 200;
          }
        } }
        catch { status = 502; }
      }
      const res = new Response(body, { status, headers: { ...cors, "cache-control": `public, max-age=${status === 200 ? 30 : 5}` } });
      if (status === 200) ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    // /combo?wallet= and /combo/status?series=: the Cone combo (test coins
    // only), from the ledger by the board's path (as /lines), since the tape
    // passes only that on. A wallet's combo rows (lineId, hits, bonus, status,
    // sig), and today's cap and rules for one series. A ledger with no combo
    // answers with a board or an error: still "unavailable", so the app hides it.
    if (url.pathname === "/combo" || url.pathname === "/combo/status") {
      const cors = { "content-type": "application/json", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" };
      if (request.method !== "GET" && request.method !== "HEAD") return new Response('{"error":"read only"}', { status: 405, headers: { ...cors, allow: "GET, HEAD" } });
      const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, st = url.pathname === "/combo/status";
      const k = st ? "series" : "wallet", v = url.searchParams.get(k) ?? "";
      if (!B58.test(v)) return new Response(JSON.stringify({ error: `${k} must be a base58 address` }), { status: 400, headers: cors });
      // /combo/status may also name a wallet, for what is left of its own daily cap
      const w = st ? url.searchParams.get("wallet") : null;
      if (w !== null && !B58.test(w)) return new Response('{"error":"wallet must be a base58 address"}', { status: 400, headers: cors });
      const q = new URLSearchParams({ combo: st ? "status" : "1", [k]: v, ...(w ? { wallet: w } : {}) });
      const cache = caches.default, key = new Request(`${url.origin}/combo?${q}`);
      const hit = await cached(cache, key); if (hit) return hit;
      const base = await tapeUrl(env);
      let body = '{"error":"combo unavailable"}', status = 503;
      if (base) {
        try { const r = await fetch(`${base}/leaderboard?${q}`, { signal: AbortSignal.timeout(8000) }); if (r.status === 200) {
          const t = await r.text(), o = JSON.parse(t);
          if (st ? typeof o?.enabled === "boolean" : Array.isArray(o?.rows) || Array.isArray(o)) { body = t; status = 200; }
        } }
        catch { status = 502; }
      }
      const res = new Response(body, { status, headers: { ...cors, "cache-control": `public, max-age=${status === 200 ? (st ? 30 : 15) : 5}` } });
      if (status === 200) ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    // /houses/history?house=: one house's share value, one row a day, from the
    // ledger, for the coin page's past return. Asked by the board's path (as
    // /lines), since the tape passes that on. Five minutes at the edge.
    if (url.pathname === "/houses/history") {
      const cors = { "content-type": "application/json", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" };
      if (request.method !== "GET" && request.method !== "HEAD") return new Response('{"error":"read only"}', { status: 405, headers: { ...cors, allow: "GET, HEAD" } });
      const house = url.searchParams.get("house") ?? "";
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(house)) return new Response('{"error":"house must be a base58 address"}', { status: 400, headers: cors });
      const q = new URLSearchParams({ houses: "1", house });
      const cache = caches.default, key = new Request(`${url.origin}/houses/history?house=${house}`);
      const hit = await cached(cache, key); if (hit) return hit;
      const base = await tapeUrl(env);
      let body = '{"error":"history unavailable"}', status = 503;
      if (base) {
        // a ledger without houses answers this path with a board or an error: still "unavailable"
        try { const r = await fetch(`${base}/leaderboard?${q}`, { signal: AbortSignal.timeout(8000) }); if (r.status === 200) { const t = await r.text(); if (Array.isArray(JSON.parse(t).rows)) { body = t; status = 200; } } }
        catch { status = 502; }
      }
      const res = new Response(body, { status, headers: { ...cors, "cache-control": `public, max-age=${status === 200 ? 300 : 5}` } });
      if (status === 200) ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    // /calibration.json: are the opening odds right? Every settled round's opening
    // odds against the band it settled in, from the ledger by the board's path
    // (as /houses/history). The ledger works it out every five minutes; ten
    // minutes at the edge, so the page costs about six Worker requests an hour.
    if (url.pathname === "/calibration.json") {
      const cors = { "content-type": "application/json", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" };
      if (request.method !== "GET" && request.method !== "HEAD") return new Response('{"error":"read only"}', { status: 405, headers: { ...cors, allow: "GET, HEAD" } });
      const cache = caches.default, key = new Request(`${url.origin}/calibration.json`);
      const hit = await cached(cache, key); if (hit) return hit;
      const base = await tapeUrl(env);
      let body = '{"error":"calibration unavailable"}', status = 503;
      if (base) {
        // a ledger without /calibration answers this path with a board or an error: still "unavailable"
        try { const r = await fetch(`${base}/leaderboard?calibration=1`, { signal: AbortSignal.timeout(8000) }); if (r.status === 200) { const t = await r.text(); const o = JSON.parse(t); if (o?.all && typeof o.all.n === "number") { body = t; status = 200; } } }
        catch { status = 502; }
      }
      const res = new Response(body, { status, headers: { ...cors, "cache-control": `public, max-age=${status === 200 ? 600 : 5}` } });
      if (status === 200) ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    // /usd: dollars per coin. /coins: the same with each coin's 24h move.
    if (url.pathname === "/usd" || url.pathname === "/coins") {
      const cache = caches.default, key = new Request(url.origin + url.pathname);
      const hit = await cached(cache, key); if (hit) return hit;
      let body, age = 60;
      try { const q = await coinQuotes(env); body = url.pathname === "/usd" ? Object.fromEntries(Object.entries(q).map(([k, v]) => [k, v.usd])) : q; } catch (e) { body = {}; }
      if (Object.keys(body).length < Object.keys(BASE_MINTS).length) age = 10; // a coin is missing: ask again soon
      const res = new Response(JSON.stringify(body), { headers: { "content-type": "application/json", "cache-control": `public, max-age=${age}`, "access-control-allow-origin": "*", "x-content-type-options": "nosniff" } });
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }
    // A video answers byte ranges (206): iPhone Safari will not play one otherwise.
    if (url.pathname.endsWith(".mp4")) return videoRange(request, await env.ASSETS.fetch(request));
    if (url.pathname !== "/prices" && url.pathname !== "/chart") return coinPreview(url, await env.ASSETS.fetch(request));
    const cache = caches.default;
    const key = new Request(url.origin + url.pathname + (url.pathname === "/chart" ? `?coin=${url.searchParams.get("coin")}&sym=${url.searchParams.get("sym")}` : ""));
    let maxAge;
    const hit = await cached(cache, key); if (hit) return hit;

    let body;
    if (url.pathname === "/chart") {
      // by coin (its anchor), or by a plain symbol Yahoo carries — used for
      // crypto feeds and for custom rounds
      const BY_ANCHOR = { ZEC: "ZCAT", NVDAx: "SI", WIF: "WIF" };
      const SYMS = { BTC: "BTC-USD", SOL: "SOL-USD", DOGE: "DOGE-USD", XRP: "XRP-USD", BNB: "BNB-USD", SPY: "SPY", GLDx: "GLD", GLD: "GLD", SPYx: "SPY" };
      const sym = url.searchParams.get("sym");
      const coinKey = url.searchParams.get("coin");
      const coin = sym && Object.hasOwn(BY_ANCHOR, sym) ? { ...COINS[BY_ANCHOR[sym]], env } : sym ? (Object.hasOwn(SYMS, sym) ? { kind: "yahoo", symbol: SYMS[sym] } : null) : coinKey && Object.hasOwn(COINS, coinKey) ? { ...COINS[coinKey], env, kv: env.SERIES, key: coinKey } : null;
      if (!coin) return new Response("unknown coin", { status: 404 });
      const tapeCoin = coin.kind === "coingecko" ? null : coinKey;
      const t = tapeCoin ? await fromTape(env, `/candles?coin=${tapeCoin}&res=300`) : null;
      if (t?.candles?.length > 12) { body = { points: t.candles.map((c) => [c[0], c[4]]), source: "pool" }; maxAge = 30; }
      else { try { body = { points: await series(coin) }; } catch (e) { body = { points: [], error: String(e).slice(0, 100) }; } maxAge = body.points.length ? 300 : 10; }
    } else {
      // The tape (live, from the pools) is the first source; each coin it
      // lacks falls through to the market-data sources below.
      body = {};
      const tape = await fromTape(env, "/prices");
      if (tape) for (const [sym, q] of Object.entries(tape)) if (Object.hasOwn(COINS, sym) && COINS[sym].kind !== "coingecko" && typeof q?.price === "number") body[sym] = { price: q.price, at: q.at, change24h: q.change24h ?? null, source: "pool" };
      await Promise.all(Object.entries(COINS).filter(([sym]) => !body[sym]).map(async ([sym, src0]) => {
        const src = { ...src0, env, kv: env.SERIES, key: sym };
        const qkey = new Request(`${url.origin}/q/${sym}`);
        try {
          const pts = await series(src);
          const last = pts[pts.length - 1], first = pts[0];
          if (!last) throw new Error("empty");
          body[sym] = { price: last[1], at: last[0], change24h: pts.length > 1 ? (last[1] / first[1] - 1) * 100 : null };
          ctx.waitUntil(cache.put(qkey, new Response(JSON.stringify(body[sym]), { headers: { "cache-control": "public, max-age=3600" } })));
        } catch {
          // GeckoTerminal drops requests now and then; DexScreener has the same pool's spot price.
          if (src.quoteFallback === "dexscreener") {
            try {
              const r = await fetch(`https://api.dexscreener.com/latest/dex/pairs/solana/${src.pool}`, { headers: UA });
              const j = await r.json();
              const p = j.pairs?.[0] ?? j.pair;
              if (p?.priceUsd) {
                body[sym] = { price: Number(p.priceUsd), at: Math.floor(Date.now() / 1000), change24h: p.priceChange?.h24 ?? null };
                ctx.waitUntil(cache.put(qkey, new Response(JSON.stringify(body[sym]), { headers: { "cache-control": "public, max-age=3600" } })));
                return;
              }
            } catch { /* the last good quote */ }
          }
          const old = await cache.match(qkey);
          if (old) body[sym] = { ...(await old.json()), stale: true };
        }
      }));
      maxAge = Object.keys(COINS).every((sym) => body[sym]) ? 60 : 10;
    }
    const res = new Response(JSON.stringify(body), { headers: { "content-type": "application/json", "cache-control": `public, max-age=${maxAge}`, "access-control-allow-origin": "*", "x-content-type-options": "nosniff" } });
    ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  },
};
