// A per-address limit for the routes that read the chain on every request.
// All of them share soo-rpc's one budget for this Worker, so one script in a
// loop could make every card and every call fail for all users.
//
// The CALL_LIMITER binding (wrangler.toml [[ratelimits]]) counts per
// Cloudflare location. Without it, or if it throws, each isolate counts on its
// own: weaker, as a busy site has many isolates, but never open.

/** Requests per address per window; the binding's own numbers must match. */
export const RATE = { limit: 20, windowSecs: 10 };
const LOCAL_KEYS = 5_000;

/**
 * An address cut to its network: the first `groups` parts. IPv6 4 is the /64
 * one home has, 3 the wider /48; IPv4 4 is the address, 3 its /24.
 */
export function ipGroup(ip, groups = 4) {
  if (ip.includes(":") && !ip.includes(".")) {
    const [a, b] = ip.toLowerCase().split("%")[0].split("::"), head = a ? a.split(":") : [], tail = b ? b.split(":") : [];
    const full = b === undefined ? head : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail];
    return full.slice(0, groups).map((x) => parseInt(x || "0", 16).toString(16)).join(":");
  }
  // IPv4, or IPv4 in IPv6 (::ffff:a.b.c.d): its dotted part sets the network.
  const at = ip.lastIndexOf(":"), v4 = ip.slice(at + 1).split(".");
  return ip.slice(0, at + 1) + v4.slice(0, groups).join(".");
}

/** The address as the limit sees it: IPv4 whole, IPv6 by its /64. */
export function rateKey(request) {
  const ip = request.headers.get("cf-connecting-ip");
  return ip ? ipGroup(ip) : "none";
}

/** A fixed window per key in this isolate's memory; `now` in ms. */
export function localLimiter({ limit = RATE.limit, windowSecs = RATE.windowSecs, maxKeys = LOCAL_KEYS } = {}) {
  const seen = new Map();
  return (key, now = Date.now()) => {
    const win = Math.floor(now / (windowSecs * 1000));
    let e = seen.get(key);
    if (!e || e.win !== win) {
      // Old windows are worth nothing; clear them all before the map grows too big.
      if (!e && seen.size >= maxKeys) for (const [k, v] of seen) if (v.win !== win) seen.delete(k);
      if (!e && seen.size >= maxKeys) seen.clear();
      e = { win, n: 0 };
      seen.set(key, e);
    }
    return ++e.n <= limit;
  };
}
const local = localLimiter();

/** True when this request may go on. */
export async function allowed(request, env, { now = Date.now(), fallback = local } = {}) {
  const key = rateKey(request);
  if (env?.CALL_LIMITER?.limit) {
    try { return (await env.CALL_LIMITER.limit({ key })).success !== false; } catch (e) { console.error("limiter", e); }
  }
  return fallback(key, now);
}
