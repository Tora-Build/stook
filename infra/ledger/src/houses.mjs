// Each house's share value, once a day. The app turns the change over 7 or 30
// days into a past yearly return. The chain keeps only the value now, so the
// ledger writes one row per house per UTC day into houses.json in its data
// dir: { day, house, series, sharePrice, assets }. sharePrice is the SDK's
// houseSharePrice (one share's value times 1e12), as a string; assets is the
// house's money (vault plus what is in a round), in base units, as a string.
//
// Which houses: every series the ledger has seen a round of. A series with
// no house has no account at its house address and is skipped.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";

const DAY = 86_400;
/** Rows kept per house: a little over a year. */
export const KEEP_DAYS = 400;

export const dayOf = (unix) => Math.floor(unix / DAY);

/** The rows, kept in houses.json under `dir`. A bad or missing file starts empty. */
export function openHouses(dir, { file = "houses.json" } = {}) {
  const path = join(dir, file);
  let rows = [];
  try { if (existsSync(path)) { const j = JSON.parse(readFileSync(path, "utf8")); if (Array.isArray(j)) rows = j.filter(okRow); } } catch { rows = []; }
  const save = () => { const tmp = `${path}.tmp`; writeFileSync(tmp, JSON.stringify(rows)); renameSync(tmp, path); };
  return {
    /** Does `house` have a row for `day`? */
    has: (house, day) => rows.some((r) => r.house === house && r.day === day),
    /** Add rows (one per house and day; a later row for the same day is ignored) and save. */
    add(fresh) {
      let n = 0;
      for (const r of fresh) {
        if (!okRow(r) || rows.some((x) => x.house === r.house && x.day === r.day)) continue;
        rows.push(r); n++;
      }
      if (!n) return 0;
      const newest = rows.reduce((m, r) => Math.max(m, r.day), 0);
      rows = rows.filter((r) => r.day > newest - KEEP_DAYS).sort((a, b) => a.day - b.day || (a.house < b.house ? -1 : 1));
      save();
      return n;
    },
    /** One house's rows, oldest first. */
    rowsFor: (house) => rows.filter((r) => r.house === house).map(({ day, sharePrice, assets }) => ({ day, sharePrice, assets })),
    /** Every house the book has a row of, by its series. */
    bySeries: () => new Map(rows.filter((r) => typeof r.series === "string").map((r) => [r.series, r.house])),
    count: () => rows.length,
  };
}

const okRow = (r) => !!r && typeof r.house === "string" && Number.isInteger(r.day) && /^\d+$/.test(String(r.sharePrice)) && /^\d+$/.test(String(r.assets));

/** A row from a house account's bytes, or null when it is not a house. */
export function rowOf(data, house, series, day) {
  try {
    const h = stook.decodeHouse(data);
    return { day, house, series, sharePrice: String(stook.houseSharePrice(h)), assets: String(stook.houseCapital(h)) };
  } catch { return null; }
}

/** Every series the ledger has a round of. */
export const seriesOf = (rounds) => [...new Set(rounds.map(([, r]) => r?.series).filter(Boolean))].sort();

/**
 * Today's rows for every house that has none yet. Reads the house accounts in
 * batches of 100 and adds one row per house found. Returns how many it added.
 */
export async function snapshot({ book, series, rpc, programId, now, batch = 100 }) {
  const day = dayOf(now);
  const pid = new PublicKey(programId);
  const want = series.map((s) => ({ s, house: stook.deriveHouse(new PublicKey(s), pid).toBase58() })).filter((x) => !book.has(x.house, day));
  const fresh = [];
  for (let i = 0; i < want.length; i += batch) {
    const part = want.slice(i, i + batch);
    const res = await rpc.call("getMultipleAccounts", [part.map((x) => x.house), { encoding: "base64", commitment: "finalized" }]);
    res.value.forEach((a, n) => {
      if (!a || a.owner !== programId) return;
      const row = rowOf(Buffer.from(a.data[0], "base64"), part[n].house, part[n].s, day);
      if (row) fresh.push(row);
    });
  }
  return book.add(fresh);
}
