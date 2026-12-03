// The street's usage counts: how many calls, callers, collects and settled
// rounds, all time and since SINCE. The rows come from finalized transactions
// that succeeded, so a failed one is never counted.
//
// Wallets are in exactly one of three groups. `sim` is the sim's list
// (loadBots). `operators` is our own wallets: the keeper, deployer, houses,
// sponsor and the team's (LEDGER_OPERATORS). `people` is everyone else. With
// either list missing our own wallets would count as people, so there is no
// answer at all then.

import { isPubkey } from "./b58.mjs";

/** 2026-12-01 00:00 UTC. */
export const SINCE = Date.UTC(2026, 11, 1) / 1000;
export const OTHER = "OTHER";
export const GROUPS = ["people", "sim", "operators"];

/** The wallets in LEDGER_OPERATORS (addresses, by commas or spaces, each with
 *  an optional `name:` in front). A bad entry throws: a typo must not turn one
 *  of our wallets into a person. */
export function loadOperators(env = process.env) {
  const out = new Map();
  for (const item of (env.LEDGER_OPERATORS ?? "").split(/[\s,]+/).filter(Boolean)) {
    const [key, name] = item.split(":").reverse();
    if (!isPubkey(key)) throw new Error("LEDGER_OPERATORS: an entry is not an address");
    out.set(key, name || "operator");
  }
  return out;
}

const tally = () => ({ calls: 0, callers: new Set(), roundsCalled: new Set(), collects: 0, collectors: new Set() });
const plain = (t) => ({ calls: t.calls, callers: t.callers.size, roundsCalled: t.roundsCalled.size, collects: t.collects, collectors: t.collectors.size });
const coinsOf = (m, f) => Object.fromEntries([...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, f(v)]));

/** One period's counts, from `since` (null: all time). */
function period(since, { walletRows, round, rounds, groupOf, coinName }) {
  const within = (t) => since === null || (t ?? 0) >= since;
  const groups = Object.fromEntries(GROUPS.map((g) => [g, { all: tally(), coins: new Map() }]));
  for (const [wallet, rows] of walletRows) {
    const g = groups[groupOf(wallet)];
    for (const x of rows) {
      if (!within(x.time)) continue;
      const call = x.kind === "buy";
      // A collect is a payout the wallet asked for itself: a keeper's push to
      // it, a losing call cleared for 0 and a void's refund are none.
      if (!call && !(x.kind === "redeem" && !x.by && BigInt(x.amountOut) > 0n && !round(x.ladder)?.voided)) continue;
      const coin = coinName(x.ladder, x.mint);
      if (!g.coins.has(coin)) g.coins.set(coin, tally());
      for (const t of [g.all, g.coins.get(coin)]) {
        if (call) { t.calls++; t.callers.add(wallet); t.roundsCalled.add(x.ladder); }
        else { t.collects++; t.collectors.add(wallet); }
      }
    }
  }
  const none = () => ({ settled: 0, voided: 0 }), street = none(), streetCoins = new Map();
  for (const [ladder, r] of rounds) {
    // a round filled in from its account has no settle time of its own
    const k = r.voided ? "voided" : r.settled ? "settled" : null;
    if (!k || !within(r[k].time ?? r.settlesAt)) continue;
    const coin = coinName(ladder, r.quoteMint);
    if (!streetCoins.has(coin)) streetCoins.set(coin, none());
    street[k]++; streetCoins.get(coin)[k]++;
  }
  return {
    since,
    rounds: { ...street, coins: coinsOf(streetCoins, (v) => v) },
    ...Object.fromEntries(GROUPS.map((g) => [g, { ...plain(groups[g].all), coins: coinsOf(groups[g].coins, plain) }])),
  };
}

/** `walletRows` and `rounds` as the store gives them; throws without both wallet lists. */
export function buildStats({ walletRows, rounds, series, coins, bots, operators, since = SINCE }) {
  if (!bots.size || !operators.size) throw new Error("wallet lists not loaded");
  const facts = new Map(rounds), seriesMemo = new Map();
  const feedOf = (key) => { if (!key) return null; if (!seriesMemo.has(key)) seriesMemo.set(key, series(key)?.feedId ?? null); return seriesMemo.get(key); };
  const ctx = {
    walletRows, rounds, round: (k) => facts.get(k),
    // ours first: a wallet on both lists is ours
    groupOf: (w) => (operators.has(w) ? "operators" : bots.has(w) ? "sim" : "people"),
    coinName: (ladder, mint) => { const r = facts.get(ladder); return coins.coin(r?.quoteMint ?? mint, feedOf(r?.series)) ?? OTHER; },
  };
  return { sinceDec1: period(since, ctx), allTime: period(null, ctx), listed: { sim: bots.size, operators: operators.size } };
}
