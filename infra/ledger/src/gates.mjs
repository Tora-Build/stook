// The keeper's latest CoinGecko refusals, by gate (infra/ladder-crank
// gecko.mjs `gateBook`), for the round page while a round waits for its
// price. The keeper writes them to a file on this box; this reads it. Read
// only, and nothing in it is secret: a gate, its reason, its numbers, times.
//
// ENV  KEEPER_GATES_FILE (~/ladder-crank.gates.json)

import { readFile } from "node:fs/promises";

/** One series' refusals from the file's text, newest instant first. A file that is missing or broken is no refusals. */
export function gatesFor(text, series) {
  let o;
  try { o = JSON.parse(text); } catch { return { at: null, gates: [], refusals: [] }; }
  const list = Array.isArray(o?.series?.[series]) ? o.series[series] : [];
  const refusals = list
    .filter((e) => e && typeof e.gate === "string" && Number.isFinite(e.instant))
    .map(({ instant, step, gate, says, detail, numbers, first, last }) => ({ instant, step, gate, says, detail, numbers: numbers ?? {}, first, last }));
  return { at: Number.isFinite(o?.at) ? o.at : null, gates: Array.isArray(o?.gates) ? o.gates : [], refusals };
}

/** Read `file` and answer for `series`; a missing file is an empty answer. */
export async function readGates(file, series) {
  let text = "";
  try { text = await readFile(file, "utf8"); } catch {}
  return gatesFor(text, series);
}
