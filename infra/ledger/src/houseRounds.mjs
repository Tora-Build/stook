// What each house put into its rounds and what came home, round by round.
// The program says it at every collect: `HouseCollected` (a daily house) and
// `HouseRoundCollected` (a pot) carry `sent` and `returned` (principal and
// fees). decode.mjs writes them to the round's facts as `houseOut`.
//
// The ledger read most of the program's history before it decoded these
// events, and the backfill does not run twice. So, once, each finished round
// of a series that has a house is checked: the house's tranche account of
// that round (`deriveLadderTranche(ladder, house, 0)`) is touched only by
// `house_start` and the collect, so its two signatures are the two
// transactions to read again. A round checked is marked `houseChecked`, found
// or not, and never asked again. Rounds the ledger has no series for (a round
// nobody traded that closed before it was filled in) stay unread.

import { PublicKey } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";

const HOUR = 3600;
const big = (v) => (typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : null);
/** `net / sent` to six places, as a number; null with nothing sent. */
const ratio = (net, sent) => (sent > 0n ? Number((net * 1_000_000n) / sent) / 1_000_000 : null);

/**
 * One house's collected rounds, oldest first, with a running total, and a
 * summary: how many, won and lost, the totals, the best and the worst round
 * by what came back for each unit put in. Only the last `last` rounds are
 * listed; the summary counts all of them. Amounts are base-unit strings.
 */
export function houseRounds(rounds, house, { last = 10 } = {}) {
  const list = [];
  for (const [ladder, r] of rounds) {
    const o = r?.houseOut;
    if (!o || o.house !== house) continue;
    const sent = big(o.sent), back = big(o.returned);
    if (sent === null || back === null) continue;
    list.push({ ladder, index: r.index ?? null, settlesAt: r.settlesAt ?? null, time: o.time ?? null, void: !!r.voided, sent, back });
  }
  list.sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || (a.index ?? 0) - (b.index ?? 0));
  let total = 0n, sent = 0n, back = 0n, won = 0, lost = 0, voided = 0, best = null, worst = null;
  const rows = list.map((x) => {
    const net = x.back - x.sent;
    total += net; sent += x.sent; back += x.back;
    if (x.void) voided++;
    else if (net > 0n) won++;
    else if (net < 0n) lost++;
    const row = { ladder: x.ladder, index: x.index, settlesAt: x.settlesAt, time: x.time, void: x.void, sent: String(x.sent), returned: String(x.back), net: String(net), ratio: ratio(net, x.sent), total: String(total) };
    // A void hands the deposit back: it says nothing about the house's risk.
    if (!x.void && row.ratio !== null) {
      if (!best || row.ratio > best.ratio) best = row;
      if (!worst || row.ratio < worst.ratio) worst = row;
    }
    return row;
  });
  return { count: rows.length, won, lost, voided, sent: String(sent), returned: String(back), net: String(total), ratio: ratio(total, sent), best, worst, last: rows.slice(-last) };
}

/** Finished rounds of a house's series whose collect the ledger has not read, and never checked. */
export function unchecked(rounds, houseOf, now) {
  const out = [];
  for (const [ladder, r] of rounds) {
    if (!r || r.houseOut || r.houseChecked || !r.series || !houseOf.has(r.series)) continue;
    const done = r.settled?.time ?? r.voided?.time ?? (r.settled || r.voided ? r.settlesAt : null);
    if (!done || now - done < HOUR) continue;   // the keeper collects within minutes; give it an hour
    out.push([ladder, houseOf.get(r.series), r.houseTries ?? 0]);
  }
  return out;
}

/**
 * Check up to `max` unchecked rounds: read the transactions on each one's
 * house tranche with `take` (index.mjs: read one signature into the store),
 * then mark it. A signature the node has not served yet leaves the round
 * unmarked, for the next run, up to MAX_TRIES runs: then the round is marked
 * `houseMissed` and the catch-up can finish. Returns { checked, left }.
 */
/** Runs a round's transactions may stay unserved before it is given up. */
export const MAX_TRIES = 5;

export async function fillHouseRounds({ store, rpc, programId, houseOf, take, now, max = 100 }) {
  const want = unchecked(store.rounds(), houseOf, now);
  const pid = new PublicKey(programId);
  let checked = 0;
  for (const [ladder, house, tries] of want.slice(0, max)) {
    const tranche = stook.deriveLadderTranche(new PublicKey(ladder), new PublicKey(house), 0, pid).toBase58();
    const sigs = await rpc.call("getSignaturesForAddress", [tranche, { limit: 20, commitment: "finalized" }]);
    let all = true;
    for (const s of sigs ?? []) if (!s.err && !(await take(s.signature))) all = false;
    if (!all) {
      if (tries + 1 < MAX_TRIES) { store.apply({ rounds: { [ladder]: { houseTries: tries + 1 } } }); continue; }
      store.apply({ rounds: { [ladder]: { houseChecked: now, houseMissed: true } } });
      checked++;
      continue;
    }
    store.apply({ rounds: { [ladder]: { houseChecked: now } } });
    checked++;
  }
  return { checked, left: want.length - checked };
}
