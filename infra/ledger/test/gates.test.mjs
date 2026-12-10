import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatesFor, readGates } from "../src/gates.mjs";

const FILE = {
  at: 1_000,
  gates: [{ id: "point", says: "CoinGecko has a price." }],
  series: {
    S1: [{ instant: 600, step: "settle", gate: "pool", says: "Near the pool.", detail: "4.2% apart", numbers: { offPct: 4.2 }, first: 900, last: 1_000, extra: "dropped" }],
  },
};

test("one series' refusals, with their gate and numbers, and nothing else", () => {
  const g = gatesFor(JSON.stringify(FILE), "S1");
  assert.equal(g.at, 1_000);
  assert.deepEqual(g.gates.map((x) => x.id), ["point"]);
  assert.deepEqual(g.refusals, [{ instant: 600, step: "settle", gate: "pool", says: "Near the pool.", detail: "4.2% apart", numbers: { offPct: 4.2 }, first: 900, last: 1_000 }]);
  assert.deepEqual(gatesFor(JSON.stringify(FILE), "S2").refusals, []);
});

test("a missing or broken file is no refusals, not an error", async () => {
  assert.deepEqual(gatesFor("{not json", "S1"), { at: null, gates: [], refusals: [] });
  assert.deepEqual((await readGates("/nonexistent/gates.json", "S1")).refusals, []);
  const dir = mkdtempSync(join(tmpdir(), "gates-"));
  writeFileSync(join(dir, "g.json"), JSON.stringify(FILE));
  assert.equal((await readGates(join(dir, "g.json"), "S1")).refusals[0].gate, "pool");
});
