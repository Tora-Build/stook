// The Cone's rounds: short series (e.g. 15-minute ZCAT) whose rounds the keeper funds,
// with its own deposit or (RUSH_HOUSE=1) from the series' shared pot. Pure
// helpers, kept apart so the keeper's I/O in index.mjs stays readable and the
// tests can check the arithmetic alone.
//
// The program change these rely on (packages/programs-core, sdk-solana):
//  - a round trades for `roundSpan(period)` = min(24 h, 4 * period) before
//    its close, so a 15-minute round made in time opens at settles_at - 3600,
//    on a close;
//  - `closePostedPriceIx({ closer, posted, poster })`: anyone may close a
//    posted price older than POSTED_MAX_AGE_SECS (8 days) + 1 h, rent back
//    to the poster.
// Each place that touches that contract is one function here (`roundSpan`,
// `postedMaxAge`, `closePostedIx`), with a fallback for an SDK build from
// before the change, so a rename is a one-line change.

import { PublicKey } from "@solana/web3.js";

const DAY = 86_400n;

/** Make a round from 10 to 2 minutes before it opens. */
export const RUSH_MIN_LEAD_SECS = 120n;
export const RUSH_MAX_LEAD_SECS = 600n;
/** Look this many closes ahead of the next one (rounds i .. i+5). */
export const RUSH_AHEAD = 5;
/** The default deposit per round, in whole tokens (env RUSH_DEPOSIT). */
export const RUSH_DEPOSIT_DEFAULT = 1000;

/** The series named in RUSH_SERIES (comma or space separated base58 keys). */
export function parseRushSeries(text = "") {
  const out = new Set();
  for (const k of text.split(/[\s,]+/).filter(Boolean)) out.add(new PublicKey(k).toBase58());
  return out;
}

/** How long a round trades before its close: the program's round span. */
export function roundSpan(sdk, periodSecs) {
  if (typeof sdk.roundSpan === "function") return BigInt(sdk.roundSpan(periodSecs));
  const p = BigInt(periodSecs);
  return p > 0n && 4n * p < DAY ? 4n * p : DAY;
}

/**
 * The rounds of series `s` the keeper should make now: the next close and the
 * five after it, each only while its opening is 10 to 2 minutes away. A
 * round made then opens exactly `span` before its close, on an earlier close,
 * so its open shares that close's posted price with a settle.
 */
export function rushToCreate(sdk, s, now) {
  if (!(s.periodSecs > 0)) return [];
  const span = roundSpan(sdk, s.periodSecs);
  const next = sdk.indexAtOrBefore(s, now) + 1;
  const out = [];
  for (let index = next; index <= next + RUSH_AHEAD; index++) {
    if (!sdk.hasRound(s, index)) continue;
    const settlesAt = sdk.closeOf(s, index), opensAt = settlesAt - span;
    const lead = opensAt - now;
    if (lead >= RUSH_MIN_LEAD_SECS && lead <= RUSH_MAX_LEAD_SECS) out.push({ index, opensAt, settlesAt });
  }
  return out;
}

// ── posted prices ────────────────────────────────────────────────────────────

/** Anchor's discriminator of `PostedPrice` (also in sdk posted.ts, not exported). */
export const POSTED_DISCRIMINATOR = Uint8Array.from([166, 228, 85, 4, 196, 17, 224, 145]);
/** A scan returns bytes 8..56 of each posted price: feed id, price, at. */
export const POSTED_SLICE = { offset: 8, length: 48 };

/** How old a posted price must be before it may be closed (`postedClosable`). */
export function postedMaxAge(sdk) {
  return (sdk.POSTED_MAX_AGE_SECS !== undefined ? BigInt(sdk.POSTED_MAX_AGE_SECS) : 8n * DAY) + (sdk.POSTED_CLOSE_MARGIN_SECS !== undefined ? BigInt(sdk.POSTED_CLOSE_MARGIN_SECS) : 3600n);
}

/** A posted price's feed id and instant, from the scan's slice. */
export function decodePostedSlice(d) {
  const b = Uint8Array.from(d);
  return { feedId: b.slice(0, 32), at: new DataView(b.buffer).getBigInt64(40, true) };
}

/** The close instruction (`close_posted_price`): `caller` signs, the rent goes to `poster`. */
export function closePostedIx(sdk, { account, caller, poster }) {
  if (typeof sdk.closePostedPriceIx !== "function") throw new Error("sdk has no closePostedPriceIx: rebuild @sooth/sdk-solana");
  return sdk.closePostedPriceIx({ closer: caller, posted: account, poster });
}

// ── rounds, read in slices ───────────────────────────────────────────────────

/**
 * What a clear-up scan needs of a finished round, in 12 bytes: its index and
 * how many positions and deposits are still in it (`decodeLadder`: index at
 * 640, then openPositions, openTranches). The rest is read once, in full,
 * when there is something to do.
 */
export const LADDER_BRIEF_SLICE = { offset: 640, length: 12 };
export function decodeLadderBrief(d) {
  const b = Uint8Array.from(d), v = new DataView(b.buffer);
  return { index: v.getUint32(0, true), openPositions: v.getUint32(4, true), openTranches: v.getUint32(8, true) };
}

// ── spending ─────────────────────────────────────────────────────────────────

const LAMPORTS_PER_BYTE = 6_960n; // rent-exempt minimum: (size + 128) bytes at this rate
export const rentOf = (size) => (BigInt(size) + 128n) * LAMPORTS_PER_BYTE;
// A Token-2022 vault for a coin with a transfer fee (165 + type byte + its
// extension): an estimate within a few hundred lamports.
const VAULT_SIZE = 178;

/** The rent a round of our own holds: the round, its vault, our deposit's tranche. */
export const roundRent = (sdk) => rentOf(sdk.LADDER_SIZE) + rentOf(VAULT_SIZE) + rentOf(sdk.TRANCHE_SIZE);
/** The rent a pot's round holds: the round and the pot's tranche (the vault is the pot's). */
export const potRoundRent = (sdk) => rentOf(sdk.LADDER_SIZE) + rentOf(sdk.TRANCHE_SIZE);
export const ladderRent = (sdk) => rentOf(sdk.LADDER_SIZE);
export const trancheRent = (sdk) => rentOf(sdk.TRANCHE_SIZE);
export const postedRent = (sdk) => rentOf(sdk.POSTED_SIZE);

const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
/** A transaction's fee, as the cluster charges it: 5000 per signature and the priority fee on the units asked for. */
export function txFee(tx) {
  let units = 200_000n, price = 0n;
  for (const ix of tx.instructions ?? []) {
    if (ix.programId?.toBase58?.() !== COMPUTE_BUDGET) continue;
    const d = Buffer.from(ix.data);
    if (d[0] === 2) units = BigInt(d.readUInt32LE(1));
    if (d[0] === 3) price = d.readBigUInt64LE(1);
  }
  return 5_000n + (units * price + 999_999n) / 1_000_000n;
}

/**
 * Counts per UTC day: opens on time and late, how late, posted accounts made
 * (and how many of them were extra: a late open's own price), and SOL spent,
 * split into lost (fees) and locked (rent held in accounts, less rent back).
 */
export function createStats(clock = () => Date.now()) {
  const days = new Map();
  const today = () => {
    const d = new Date(clock()).toISOString().slice(0, 10);
    if (!days.has(d)) {
      days.set(d, { onTime: 0, late: 0, maxLateSecs: 0, posted: 0, extraPosted: 0, created: 0, closed: 0, postedClosed: 0, feeLamports: 0n, lockedLamports: 0n });
      for (const k of [...days.keys()].slice(0, -7)) days.delete(k);
    }
    return days.get(d);
  };
  let lockedTotal = 0n;
  return {
    open(lateSecs, late) {
      const t = today();
      if (late) t.late++; else t.onTime++;
      t.maxLateSecs = Math.max(t.maxLateSecs, Number(lateSecs));
    },
    posted(extra) { const t = today(); t.posted++; if (extra) t.extraPosted++; },
    count(what, n = 1) { today()[what] += n; },
    fee(lamports) { today().feeLamports += BigInt(lamports); },
    lock(lamports) { today().lockedLamports += BigInt(lamports); lockedTotal += BigInt(lamports); },
    today,
    /** One line for the log and the health file. */
    line() {
      const t = today(), sol = (l) => (Number(l) / 1e9).toFixed(4);
      return `today: opens ${t.onTime} on time, ${t.late} late (max ${t.maxLateSecs}s after opens_at); posted ${t.posted} (${t.extraPosted} extra), ${t.postedClosed} closed; rounds ${t.created} made, ${t.closed} closed; SOL lost ${sol(t.feeLamports)}, locked ${sol(t.lockedLamports)} (since start ${sol(lockedTotal)})`;
    },
  };
}

// ── the shared pot (RUSH_HOUSE=1) ────────────────────────────────────────────

/** RUSH_HOUSE: "1" funds each 15-minute round from the series' pot, when it has one. */
export const parseRushHouse = (v = "") => v === "1" || v.toLowerCase?.() === "true";

const whole = (units, decimals) => {
  const n = Number(units) / 10 ** decimals;
  return Math.round(n).toLocaleString("en-US");
};

/**
 * The pot's state, for the health line and the alerts: value (vault part
 * plus live rounds at cost), live rounds, how far the share price is from
 * its peak, and whether it is paused.
 */
export function potState(sdk, h) {
  const price = sdk.houseSharePrice(h);
  const peak = h.peakPrice;
  const drawdownBps = peak > 0n ? Number(((price - peak) * 10_000n) / peak) : 0;
  return { value: h.assets + h.inRound, inRound: h.inRound, live: h.liveRounds, drawdownBps, paused: sdk.drawnDown(price, peak), queued: h.pendingDeposits > 0n || h.pendingWithdrawShares > 0n };
}

/** One health segment: `pot: 98,400 ZCAT, 5 live (4,920 in rounds), peak -1.6%, ok`. */
export function potLine(state, decimals, symbol = "") {
  const unit = symbol ? ` ${symbol}` : "";
  const dd = (state.drawdownBps / 100).toFixed(1);
  const mark = state.paused ? "PAUSED, rearm needed" : "ok";
  return `pot: ${whole(state.value, decimals)}${unit}, ${state.live} live (${whole(state.inRound, decimals)} in rounds), peak ${state.drawdownBps > 0 ? "+" : ""}${dd}%, ${mark}${state.queued ? ", queue waits for the drain" : ""}`;
}

/** The Telegram note when the pot pauses. No em dashes: it is read by people. */
export function potPausedNote(state, decimals, symbol = "") {
  return `⏸ The Cone pot is paused: its value per share is ${(-state.drawdownBps / 100).toFixed(1)}% under its peak. No new rounds start. Value ${whole(state.value, decimals)}${symbol ? ` ${symbol}` : ""}. After a look, the owner lifts it with house_rearm.`;
}

// ── trading hours (RUSH_HOURS_<COIN>) ────────────────────────────────────────
//
// A coin whose price moves mostly while its market is open (SI on NVDAx: the
// token trades all week, the stock mostly 9:30 to 16:00 New York) can keep
// its 15-minute rounds to those hours. The program knows nothing of this: the
// series still learns every close, and the keeper just makes no round whose
// trading window falls outside the hours. A round trades for one span (an
// hour), so the first one opens at the start and the last settles at the end.

/** "09:30-16:00": New York time, on NYSE trading days. Empty: no limit (null). */
export function parseRushHours(text = "") {
  const t = String(text).trim();
  if (!t || /^(always|any|24\/7)$/i.test(t)) return null;
  const m = t.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  const from = m ? Number(m[1]) * 60 + Number(m[2]) : NaN, to = m ? Number(m[3]) * 60 + Number(m[4]) : NaN;
  if (!m || Number(m[2]) > 59 || Number(m[4]) > 59 || !(from < to) || to > 24 * 60) throw new Error(`RUSH_HOURS: "${t}" is not HH:MM-HH:MM in New York time`);
  return { from, to, text: t };
}

/** Every RUSH_HOURS_<COIN> (or RUSH_HOURS_<series key>) in the environment: Map name → hours. */
export function rushHoursFrom(env = process.env) {
  const out = new Map();
  for (const [k, v] of Object.entries(env)) {
    const m = k.match(/^RUSH_HOURS_([A-Za-z0-9]+)$/);
    if (!m) continue;
    const h = parseRushHours(v);
    if (h) out.set(m[1], h);
  }
  return out;
}

/** New York's local day (days since 1970-01-01) and seconds into it, at unix time `t`. */
export function newYorkTime(sdk, t) {
  const n = Number(t);
  let day = Math.floor(n / 86_400);
  for (let i = 0; i < 2; i++) {
    const d = Math.floor((n + sdk.newYorkOffset(day)) / 86_400);
    if (d === day) break;
    day = d;
  }
  return { day, secs: n + sdk.newYorkOffset(day) - day * 86_400 };
}

/** A weekday that is not an NYSE holiday. Day 0 (1970-01-01) was a Thursday. */
export const tradingDay = (sdk, day) => { const wd = (((day + 4) % 7) + 7) % 7; return wd !== 0 && wd !== 6 && !sdk.nyseHoliday(day); };

/** May a round trading from `opensAt` to `settlesAt` run inside `hours`? Always, with no hours. */
export function roundInHours(sdk, hours, opensAt, settlesAt) {
  if (!hours) return true;
  const o = newYorkTime(sdk, opensAt), c = newYorkTime(sdk, settlesAt);
  return o.day === c.day && tradingDay(sdk, o.day) && o.secs >= hours.from * 60 && c.secs <= hours.to * 60;
}

/** Unix time of the next start of `hours`, or null while they are on now (or with no hours). */
export function nextHoursStart(sdk, hours, now) {
  if (!hours) return null;
  const { day, secs } = newYorkTime(sdk, now);
  if (tradingDay(sdk, day) && secs >= hours.from * 60 && secs < hours.to * 60) return null;
  for (let d = day; d < day + 15; d++) {
    if (!tradingDay(sdk, d)) continue;
    const at = d * 86_400 + hours.from * 60 - sdk.newYorkOffset(d);
    if (at > Number(now)) return at;
  }
  return null;
}

/** "Mon 9:30 AM New York": how a person reads a start. */
export const newYorkLabel = (at) => `${new Date(Number(at) * 1000).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "2-digit" })} New York`;

/** One health segment per 15-minute series: `SI 15m: 12 made today, closed until Mon 9:30 AM New York, pot: ...`. */
export function seriesLine({ symbol, made = 0, closedUntil = null, pot = null, deposit = null, decimals = 0 }) {
  const parts = [`${symbol} 15m: ${made} made today`];
  if (closedUntil) parts.push(`closed until ${newYorkLabel(closedUntil)}`);
  if (pot) parts.push(potLine(pot, decimals, symbol));
  else if (deposit !== null) parts.push(`deposit ${deposit} a round`);
  return parts.join(", ");
}
