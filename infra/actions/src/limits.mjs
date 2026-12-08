// Who may have a free first call: one Durable Object for the whole site, its
// rows in SQLite. One object runs one request at a time and no method here
// awaits, so a check and its write can never interleave with another's.
//
//   reserved  a tx was (or is about to be) signed for this wallet; it may land
//   landed    final: the signature is on chain, failed or not
//   released  final: its blockhash died and it never landed; not counted again

/**
 * Per UTC day: a wallet's tries from one address (from one, so nobody else can
 * spend them), an address's wallets and tries, the same for an IPv6 /48 or an
 * IPv4 /24, and everyone's calls, opened through the day (dayCap). Tries that
 * died do not count for everyone.
 */
export const LIMITS = { walletTries: 3, ipCalls: 5, ipTries: 20, netCalls: 20, netTries: 80, dayCalls: 200, dayOpen: 50 };

/**
 * How many of the day's calls are open at `now` (in s): dayOpen at 00:00 UTC,
 * and the rest a 24th each hour, so a script early in the UTC day cannot take
 * them all. What an hour does not use stays open for the hours after.
 */
export function dayCap(now) {
  const hours = Math.floor((now % 86_400) / 3_600) + 1;
  return LIMITS.dayOpen + Math.floor(((LIMITS.dayCalls - LIMITS.dayOpen) * hours) / 24);
}

/** Reservations older than this are worth asking the chain about: a blockhash lives about 60 to 90 s. */
export const STALE_SECS = 120;
/** How long a signed answer is worth giving out again: past this its blockhash is near its end. */
const SAME_SECS = 40;
const KEEP_SECS = 3 * 86_400;

export class Limits {
  /** `exec(sql, ...args)` runs one statement and returns its rows. */
  constructor(exec) {
    this.exec = exec;
    exec("CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY AUTOINCREMENT, wallet TEXT NOT NULL, ip TEXT NOT NULL, net TEXT NOT NULL, day INTEGER NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL, ord TEXT NOT NULL, height INTEGER NOT NULL, sig TEXT, answer TEXT, position TEXT)");
    // The rule itself, held by the database too: one live or landed row per wallet.
    exec("CREATE UNIQUE INDEX IF NOT EXISTS one_per_wallet ON calls (wallet) WHERE state != 'released'");
    exec("CREATE INDEX IF NOT EXISTS by_day ON calls (day, ip)");
    exec("CREATE INDEX IF NOT EXISTS by_net ON calls (day, net)");
    exec("CREATE INDEX IF NOT EXISTS by_state ON calls (state, at)");
  }
  n(sql, ...args) { return Number(this.exec(`SELECT COUNT(*) AS n FROM calls WHERE ${sql}`, ...args)[0].n); }

  /** Null when `wallet` may reserve now, else why not; `same` is the answer already given for this very order. */
  why({ wallet, ip, net = ip, order = null, now }) {
    const day = Math.floor(now / 86_400);
    const own = this.exec("SELECT state, ord, answer, at FROM calls WHERE wallet = ? AND state != 'released'", wallet)[0];
    if (own?.state === "landed") return { why: "used" };
    if (own) return order !== null && own.ord === order && own.answer && now - Number(own.at) <= SAME_SECS ? { why: "same", answer: own.answer } : { why: "pending" };
    if (this.n("wallet = ? AND ip = ? AND day = ?", wallet, ip, day) >= LIMITS.walletTries) return { why: "tries" };
    if (this.n("ip = ? AND day = ? AND state != 'released'", ip, day) >= LIMITS.ipCalls || this.n("ip = ? AND day = ?", ip, day) >= LIMITS.ipTries) return { why: "ip" };
    if (this.n("net = ? AND day = ? AND state != 'released'", net, day) >= LIMITS.netCalls || this.n("net = ? AND day = ?", net, day) >= LIMITS.netTries) return { why: "ip" };
    if (this.n("day = ? AND state != 'released'", day) >= dayCap(now)) return { why: "full" };
    return null;
  }

  /** Take the wallet's one place, before anything is signed. `height` is the last block its tx can land in. */
  reserve({ wallet, ip, net = ip, order, height, position = null, now }) {
    const no = this.why({ wallet, ip, net, order, now });
    if (no) return no;
    // Old addresses are forgotten, and old dead tries with them; a landed row stays.
    this.exec("DELETE FROM calls WHERE state = 'released' AND at < ?", now - KEEP_SECS);
    this.exec("UPDATE calls SET ip = '', net = '' WHERE at < ? AND ip != ''", now - KEEP_SECS);
    this.exec("INSERT INTO calls (wallet, ip, net, day, at, state, ord, height, position) VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?, ?)", wallet, ip, net, Math.floor(now / 86_400), now, order, height, position);
    return { id: Number(this.exec("SELECT id FROM calls WHERE wallet = ? AND state = 'reserved'", wallet)[0].id) };
  }

  /** Keep the signature and the signed answer. The tx leaves the server only after this says ok. */
  attach({ id, sig, answer }) {
    this.exec("UPDATE calls SET sig = ?, answer = ? WHERE id = ? AND state = 'reserved' AND sig IS NULL", sig, answer, id);
    return { ok: this.n("id = ? AND state = 'reserved' AND sig = ?", id, sig) === 1 };
  }

  /** Reservations to ask the chain about: this wallet's own, and the oldest stale ones. */
  open({ wallet, now }) {
    const rows = this.exec("SELECT id, sig, height, position, at FROM calls WHERE state = 'reserved' AND (wallet = ? OR at < ?) ORDER BY wallet = ? DESC, at LIMIT 20", wallet, now - STALE_SECS, wallet);
    return { rows: rows.map((r) => ({ id: Number(r.id), sig: r.sig, height: Number(r.height), position: r.position, at: Number(r.at) })) };
  }

  /** What the chain said: only a reservation moves, and only once. */
  settle({ id, state }) {
    if (state !== "landed" && state !== "released") throw new Error("bad state");
    this.exec("UPDATE calls SET state = ?, answer = NULL WHERE id = ? AND state = 'reserved'", state, id);
    return { ok: true };
  }
}

const METHODS = new Set(["why", "reserve", "attach", "open", "settle"]);

/** The Durable Object: the Limits above over its own SQLite. */
export class SponsorLimits {
  constructor(state) { this.limits = new Limits((sql, ...args) => state.storage.sql.exec(sql, ...args).toArray()); }
  async fetch(request) {
    const { method, args } = await request.json();
    if (!METHODS.has(method)) return new Response("no", { status: 404 });
    return Response.json(this.limits[method](args) ?? null);
  }
}

/** A caller for the one object: `limits("reserve", {...})`. */
export function limitsFor(env) {
  const stub = env.SPONSOR_LIMITS.get(env.SPONSOR_LIMITS.idFromName("all"));
  return async (method, args) => {
    const r = await stub.fetch("https://limits/", { method: "POST", body: JSON.stringify({ method, args }) });
    if (!r.ok) throw new Error(`limits ${r.status}`);
    return r.json();
  };
}
