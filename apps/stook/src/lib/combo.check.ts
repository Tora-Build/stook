// A small check of the Cone combo helpers (lib/combo.ts). Run with Node 23+
// from apps/stook: `node src/lib/combo.check.ts`. Not part of the build.
import { createHash } from "node:crypto";
import type * as C from "./combo";
const c = (await import(new URL("./combo.ts", import.meta.url).href)) as typeof C;

let failed = 0;
const ok = (cond: boolean, what: string) => { if (!cond) { failed++; console.error("FAIL", what); } else console.log("ok  ", what); };

const E = 10n ** 9n;                       // one whole coin, 9 decimals
const usdOf = (u: bigint) => Number(u) / 1e9; // $1 a coin, to keep the sums plain
const rules = { minLegUsd: 1, maxChance: 0.6, pct4: 100, pct3: 20, left: 1000n * E, walletCap: 500n * E, walletLeft: null as bigint | null };
const leg = (cost: number, pays: number, chance = 0.5, included = true): C.ComboLeg => ({ included, why: included ? null : "dropped", cost: BigInt(Math.round(cost * 1e9)), pays: BigInt(Math.round(pays * 1e9)), chance });

// ── the draft check ─────────────────────────────────────────────────────────
const four = [leg(1, 2), leg(1, 2.5), leg(1, 3), leg(1, 2)];
ok(c.comboCheck(four, usdOf, rules).ok, "4 points, $1 each, 50% each -> counts");
const three = [...four.slice(0, 3), leg(0, 0, 0.5, false)];
const r3 = c.comboCheck(three, usdOf, rules);
ok(!r3.ok && r3.why === "count" && r3.text === "Combo needs all 4 points", "a dropped point -> needs all 4");
ok(!c.comboCheck(four.slice(0, 3), usdOf, rules).ok, "only 3 legs in view -> does not count");
const safe = c.comboCheck([...four.slice(0, 3), leg(1, 1.4, 0.75)], usdOf, rules);
ok(!safe.ok && safe.why === "safe" && safe.text === "A point is too safe for the combo", "a 75% point -> too safe");
ok(c.comboCheck([...four.slice(0, 3), leg(1, 1.7, 0.58)], usdOf, rules).ok, "58% -> still counts");
ok(!c.comboCheck([...four.slice(0, 3), leg(1, 1.6, 0.6)], usdOf, rules).ok, "60% at the pool -> too safe: slippage could take it over");
ok(!c.comboCheck([...four.slice(0, 3), leg(1, 1.65, 0.59)], usdOf, rules).ok, "59% -> too safe, 2 points of room");
const small = c.comboCheck([...four.slice(0, 3), leg(0.5, 1)], usdOf, rules);
ok(!small.ok && small.why === "small" && small.text === "Each point needs at least $1", "a $0.50 point -> needs $1");
ok(!c.comboCheck([...four.slice(0, 3), leg(0.985, 2)], usdOf, rules).ok, "$0.985 -> under $1, as the ledger counts it");
ok(!c.comboCheck(four, () => null, rules).ok, "no dollar price -> does not count");

// ── the bonus ───────────────────────────────────────────────────────────────
const done = (hits: boolean[]) => four.map((l, k) => ({ cost: l.cost, pays: l.pays, hit: hits[k]! }));
// Profit when all hit: 2 + 2.5 + 3 + 2 - 4 = 5.5
ok(c.comboBonus(done([true, true, true, true]), rules) === 5_500_000_000n, "4 of 4 -> 100% of $5.50 profit");
// 3 of 4, the 3.0 leg misses: 6.5 - 4 = 2.5, 20% = 0.5
ok(c.comboBonus(done([true, true, false, true]), rules) === 500_000_000n, "3 of 4 -> 20% of $2.50 profit");
ok(c.comboBonus(done([true, false, false, true]), rules) === 0n, "2 of 4 -> no bonus");
ok(c.comboBonus([{ cost: E, pays: E / 2n, hit: true }, { cost: E, pays: E / 2n, hit: true }, { cost: E, pays: E / 2n, hit: true }, { cost: E, pays: 0n, hit: false }], rules) === 0n, "3 of 4 at a loss -> no bonus");
ok(c.comboBonus(done([true, true, true, true]).slice(0, 3), rules) === 0n, "not 4 legs -> no bonus");

// ── the estimate ────────────────────────────────────────────────────────────
const est = c.comboEstimate(four, rules);
// 3 of 4, worst case: the 3.0 leg misses -> $0.50
ok(est.all === 5_500_000_000n && est.three === 500_000_000n, `estimate: all $5.50, 3 of 4 $0.50 (${est.all}, ${est.three})`);
ok(c.comboLine(est, usdOf) === "Hit all 4: +$5.50 bonus. 3 of 4: +$0.50.", `sheet line (${c.comboLine(est, usdOf)})`);
const capped = c.comboEstimate(four, { ...rules, left: 2n * E });
ok(capped.all === 2n * E && capped.three === 500_000_000n, "held to what is left today");
ok(c.comboEstimate(four, { ...rules, walletCap: E }).all === E, "held to the wallet's daily cap");
ok(c.comboEstimate(four, { ...rules, walletLeft: 3n * E }).all === 3n * E, "held to what is left of the wallet's cap today");
ok(c.comboEstimate(four, { ...rules, walletLeft: 0n }).all === 0n, "no wallet cap left -> no bonus");
const thin = c.comboEstimate([leg(1, 1.2), leg(1, 1.2), leg(1, 1.2), leg(1, 1.2)], rules);
ok(thin.three === 0n && c.comboLine(thin, usdOf) === "Hit all 4: +$0.80 bonus.", "no 3-of-4 profit -> only the all-4 line");
ok(c.comboLine({ all: 0n, three: 0n }, usdOf) === null, "nothing to win -> no line");

// ── the server's answers ────────────────────────────────────────────────────
const st = c.parseStatus({ enabled: true, day: "2026-12-05", cap: "20000000000000", used: "1500000000000", left: "18500000000000", pct4: 100, pct3: 20, minLegUsd: 1, maxChance: 0.6, walletCap: "5000000000000" });
ok(!!st && st.enabled && st.left === 18_500_000_000_000n && st.walletCap === 5_000_000_000_000n, "status parses, amounts as base units");
const led = c.parseStatus({ enabled: true, series: "S", day: "2026-12-05", rules: { pct4: 100, pct3: 25, minLegUsd: 2, maxChance: 0.5, legs: 4 } });
ok(!!led && led.pct3 === 25 && led.minLegUsd === 2 && led.maxChance === 0.5 && led.left === null && led.walletCap === null, "the ledger's nested rules parse; no coin size -> left unknown");
ok(c.comboEstimate(four, { ...led!, left: led!.left, walletCap: led!.walletCap, walletLeft: led!.walletLeft }).all === 5_500_000_000n, "left unknown -> no cap applied");
const num = c.parseStatus({ enabled: true, day: 20_427, cap: "10", used: "4", walletCap: "5", walletLeft: "2" });
ok(num?.day === "20427" && num.walletLeft === 2n, "a day number reads as text; the wallet's left parses");
ok(c.comboLeftText(led!, usdOf) === null, "left unknown -> no caption");
ok(c.parseRows({ rows: [{ lineId: "a1b2c3d4e5f6", status: "due" }, { lineId: "a1b2c3d4e5f7", status: "cap reached" }, { lineId: "a1b2c3d4e5f8", status: "not eligible", sig: null }] }).map((r) => r.status).join() === "pending,cap,none", "ledger states map: due, cap reached, not eligible");
ok(c.parseStatus({ cap: "1" }) === null, "a status with no enabled -> null");
ok(c.parseStatus({ enabled: true, cap: "10", used: "4" })?.left === 6n, "left from cap minus used when missing");
const sig = "5".repeat(88);
const rows = c.parseRows({ rows: [
  { lineId: "a1b2c3d4e5f6", series: "S", hits: 4, of: 4, bonus: "5500000000", status: "paid", sig },
  { lineId: "bad", status: "paid" },
  { lineId: "0123456789ab", hits: 3, bonus: "0", status: "weird" },
] });
ok(rows.length === 2 && rows[0]!.bonus === 5_500_000_000n && rows[0]!.sig === sig && rows[1]!.status === "none", "rows parse; a bad id is skipped; an unknown status is none");
ok(c.parseRows([{ lineId: "a1b2c3d4e5f6", status: "cap" }]).length === 1, "a bare array parses too");

// ── what a line shows ───────────────────────────────────────────────────────
const tag = c.comboTag(rows[0], usdOf);
ok(tag?.text === "Combo +$5.50 paid" && tag.sig === sig, "paid -> Combo +$5.50 paid, with its sig");
ok(c.comboTag({ ...rows[0]!, status: "sending" }, usdOf)?.text === "Combo pending", "sending -> Combo pending");
ok(c.comboTag({ ...rows[0]!, status: "cap" }, usdOf)?.text === "Combo cap reached today", "cap -> cap reached today");
ok(c.comboTag({ ...rows[0]!, status: "none" }, usdOf) === null && c.comboTag(null, usdOf) === null, "none with no reason, or no row -> nothing");
const why = c.parseRows({ rows: [{ lineId: "a1b2c3d4e5f6", status: "not eligible", reason: "a leg's chance was over 60%" }, { lineId: "a1b2c3d4e5f7", status: "error", reason: "the payout failed, the team will check it" }] });
ok(c.comboTag(why[0], usdOf)?.text === "No combo: a point's chance was over 60%", `not eligible -> the reason (${c.comboTag(why[0], usdOf)?.text})`);
ok(why[1]!.status === "none" && c.comboTag(why[1], usdOf)?.text === "No combo: the payout failed, the team will check it", "error -> the reason");
ok(c.comboLeftText({ left: 12_400_000_000n }, usdOf) === "Combo bonus today: $12.40 left", "left caption");

// ── the line id matches the ledger's ────────────────────────────────────────
const id = await c.lineIdOf(sig);
ok(id === createHash("sha256").update(sig).digest("hex").slice(0, 12), `line id is sha256(sig)[:12] (${id})`);

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log("all ok");
