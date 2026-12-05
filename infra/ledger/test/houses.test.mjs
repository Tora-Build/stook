import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import { dayOf, openHouses, rowOf, seriesOf, snapshot } from "../src/houses.mjs";

const PID = "55kGEMHJyNbD3qcdonCD8UPTqzM85yg2kr6M5UF5P353";
const S1 = "Ek3x8n5W2yQExes1AUEyRsgXFnE7CKGMNgZYifzZoe9z", S2 = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const houseOf = (s) => stook.deriveHouse(new PublicKey(s), new PublicKey(PID)).toBase58();

/** A House account's bytes, laid out as decodeHouse reads them. */
function houseBytes({ assets = 0n, inRound = 0n, totalShares = 0n } = {}) {
  const b = Buffer.alloc(8 + 160 + 32 + 32 + 12 + 2 + 8 + 8 + 1 + 8 + 4);
  Buffer.from([21, 145, 94, 109, 254, 199, 210, 151]).copy(b, 0);   // the House discriminator
  let o = 8 + 160;
  b.writeBigUInt64LE(assets, o); o += 8;
  b.writeBigUInt64LE(inRound, o); o += 8;
  o += 16;   // pending deposits, claimable
  b.writeBigUInt64LE(totalShares & ((1n << 64n) - 1n), o); b.writeBigUInt64LE(totalShares >> 64n, o + 8);
  return b;
}

const tmp = () => mkdtempSync(join(tmpdir(), "houses-"));

test("rowOf reads the share price and the money; a non-house is null", () => {
  const r = rowOf(houseBytes({ assets: 900n, inRound: 100n, totalShares: 1000n }), "H", "S", 5);
  assert.deepEqual(r, { day: 5, house: "H", series: "S", sharePrice: String(stook.sharePrice(1000n, 1000n)), assets: "1000" });
  assert.equal(rowOf(Buffer.alloc(300), "H", "S", 5), null);
});

test("the book keeps one row per house and day, saves, and reads back", () => {
  const dir = tmp();
  try {
    const b = openHouses(dir);
    assert.equal(b.add([{ day: 10, house: "H", series: "S", sharePrice: "1", assets: "2" }, { day: 10, house: "H", series: "S", sharePrice: "9", assets: "9" }]), 1);
    assert.equal(b.add([{ day: 11, house: "H", series: "S", sharePrice: "3", assets: "4" }, { day: 11, house: "bad", sharePrice: "x", assets: "1" }]), 1);
    assert.ok(b.has("H", 10) && !b.has("H", 12));
    const again = openHouses(dir);
    assert.deepEqual(again.rowsFor("H"), [{ day: 10, sharePrice: "1", assets: "2" }, { day: 11, sharePrice: "3", assets: "4" }]);
    assert.deepEqual(again.rowsFor("other"), []);
    writeFileSync(join(dir, "houses.json"), "not json");
    assert.equal(openHouses(dir).count(), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("snapshot reads each series' house once a day and skips series with none", async () => {
  const dir = tmp();
  try {
    const book = openHouses(dir);
    const calls = [];
    const rpc = { call: async (m, [keys]) => { calls.push(keys); return { value: keys.map((k) => (k === houseOf(S1) ? { owner: PID, data: [houseBytes({ assets: 5_000n, totalShares: 4_000n }).toString("base64"), "base64"] } : null)) }; } };
    const now = 1_796_400_000;
    const series = seriesOf([["L1", { series: S1 }], ["L2", { series: S2 }], ["L3", { series: S1 }], ["L4", {}]]);
    assert.deepEqual(series, [S2, S1].sort());
    assert.equal(await snapshot({ book, series, rpc, programId: PID, now }), 1);
    assert.deepEqual(book.rowsFor(houseOf(S1)), [{ day: dayOf(now), sharePrice: String(stook.sharePrice(5_000n, 4_000n)), assets: "5000" }]);
    // The same day again: only the series with no house is asked for.
    assert.equal(await snapshot({ book, series, rpc, programId: PID, now: now + 3600 }), 0);
    assert.deepEqual(calls[1], [houseOf(S2)]);
    // The next day: a new row.
    assert.equal(await snapshot({ book, series, rpc, programId: PID, now: now + 86_400 }), 1);
    assert.equal(JSON.parse(readFileSync(join(dir, "houses.json"), "utf8")).length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
