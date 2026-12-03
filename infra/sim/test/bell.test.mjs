import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarize } from "../../ledger/src/history.mjs";
import { coinBook } from "../../ledger/src/coins.mjs";
import { bellDay, createBell, createChannel, deliver, noteFor, openedIn, sharing } from "../src/bell.mjs";
import { openBook } from "../src/userbot.mjs";
import { key } from "./helpers.mjs";

const SITE = "https://x.test", BELL = 1_796_331_600, T = BELL + 60;
const W = key().toBase58(), L = key().toBase58(), MINT = key().toBase58();
const ZEC = "636f696e6765636b6f3a7a636173680000000000000000000000000000000000";
const file = () => join(mkdtempSync(join(tmpdir(), "bell-")), "b.json");

// Rounds made by the ledger's own code, so its fields and price conversion are the real ones.
const buy = (o = {}) => ({ sig: "a", ix: 0, sub: 0, slot: 1, time: BELL - 5_000, wallet: W, ladder: L, kind: "buy", lo: 30, hi: 34, h: 3, shares: "4000000000", position: "P1", tranche: null, by: null, amountIn: "5000000000", amountOut: "0", fee: "1", mint: MINT, decimals: 9, ...o });
const FACTS = { series: "S", index: 1, quoteMint: MINT, decimals: 9, settlesAt: BELL, p0: "88172000000", expo: -8, stepBps: 100 };
const settled = (bin = 32, price = "88654321000") => ({ settled: { price, expo: -8, bin, time: T, sig: "s" } });
const round = (facts = {}, rows = [buy()], now = T) => summarize(L, rows, { ...FACTS, ...facts }, { feedId: ZEC }, coinBook({}), now);
const reply = (r, o = {}) => ({ rounds: [r], indexed: { through: T, complete: true, ...o } });

function setup({ path = file(), facts = settled(), rows, tg, fee = { bps: 300, maxFee: 10n ** 18n }, now = T, follow = BELL - 9_000, chats = ["7"] } = {}) {
  const out = [], book = openBook(path), s = { out, book, path, now, res: reply(round(facts, rows, now)), tg: tg ?? (async () => ({ ok: true })) };
  if (follow) for (const c of chats) book.follow(c, W, follow);
  s.bell = createBell({ book, history: async () => s.res, feeOf: async () => { if (fee === "down") throw new Error("rpc"); return fee; }, tg: (m, b) => { out.push(b); return s.tg(m, b); }, site: SITE, now: () => s.now, sleep: async () => {}, log: () => {} });
  return s;
}

test("a win: the CoinGecko close, the payout less the mint's fee, one note, a Collect button", async () => {
  const s = setup();
  await s.bell.tick(); await s.bell.tick();
  assert.equal(s.out.length, 1);
  // 4 shares x level 3 = 12, less 3% = 11.64; 88654321000e-8 = 886.54
  assert.equal(s.out[0].text, "ZEC closed at $886.54. Your call pays <b>11.64 ZCAT</b>. Collect it in the app.");
  assert.deepEqual(s.out[0].reply_markup.inline_keyboard, [[{ text: "Collect", url: `${SITE}/yours?tab=collect` }]]);
  assert.equal(s.out[0].chat_id, "7");
});

test("the fee is taken on each call's own payout", () => {
  const r = round(settled(), [buy({ shares: "1" }), buy({ sub: 1, lo: 32, hi: 32, h: 1, shares: "1", position: "P2" })]);
  const n = noteFor({ ...r, decimals: 0 }, { wallet: W, site: SITE, fee: { bps: 300, maxFee: 100n }, now: T });
  assert.match(n.text, /Your 2 calls pay <b>2 ZCAT/);   // 3-1 and 1-1, not 4-1
});

test("a restart sends nothing again", async () => {
  const s = setup();
  await s.bell.tick();
  const again = setup({ path: s.path, follow: null });
  await again.bell.tick();
  assert.equal(again.out.length, 0);
});

test("it is marked before it is sent", async () => {
  const s = setup();
  s.tg = async () => { assert.ok(openBook(s.path).sent("7", `${W}:${L}`)); throw new Error("timed out"); };
  await s.bell.tick(); await s.bell.tick();
  assert.equal(s.out.length, 1, "no answer may mean it went out: never sent again");
});

test("too many requests and no connection are tried again, after the wait", async () => {
  const s = setup();
  s.tg = async () => ({ ok: false, error_code: 429, parameters: { retry_after: 30 } });
  await s.bell.tick(); await s.bell.tick();
  assert.equal(s.out.length, 1);
  s.now += 31;
  s.tg = async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); };
  await s.bell.tick();
  s.now += 31; s.tg = async () => ({ ok: true });
  await s.bell.tick(); await s.bell.tick();
  assert.equal(s.out.length, 3);
});

test("a chat that blocked the bot is forgotten, the others still hear", async () => {
  const s = setup({ chats: ["7", "8"] });
  s.tg = async (_m, b) => (b.chat_id === "7" ? { ok: false, error_code: 403 } : { ok: true });
  await s.bell.tick();
  assert.deepEqual(s.out.map((b) => b.chat_id), ["7", "8"]);
  assert.equal(s.book.chat("7"), null);
  assert.equal((await deliver(async () => ({ ok: false, error_code: 400, description: "Bad Request: chat not found" }), {})).state, "gone");
});

test("a loss gets a kind short note, whatever the fee read says", async () => {
  const s = setup({ facts: settled(50), fee: "down" });
  await s.bell.tick();
  assert.match(s.out[0].text, /^ZEC closed at \$886\.54\. Your call did not land this time\./);
  assert.equal(s.out[0].reply_markup.inline_keyboard[0][0].url, `${SITE}/call/ZCAT`);
});

test("a void says the money can be taken back; a refund already taken says so", async () => {
  const s = setup({ facts: { voided: { time: T, sig: "v" } } });
  await s.bell.tick();
  assert.equal(s.out[0].text, "The ZEC round was void. Your money can be taken back.");
  const r = round({ voided: { time: T, sig: "v" } }, [buy(), buy({ kind: "redeem", lo: null, hi: null, h: null, shares: null, amountIn: "0", amountOut: "5", time: T + 1 })]);
  assert.match(noteFor(r, { wallet: W, site: SITE, now: T }).text, /already came back/);
});

test("already collected, sold out, house only", () => {
  const done = round(settled(), [buy(), buy({ kind: "redeem", lo: null, hi: null, h: null, shares: null, amountIn: "0", amountOut: "11640000000", time: T + 1 })]);
  assert.match(noteFor(done, { wallet: W, site: SITE, fee: null, now: T }).text, /Your call paid <b>11\.64 ZCAT<\/b>\. You have it already/);
  assert.equal(noteFor(round(settled(), [buy(), buy({ kind: "sell", shares: "-4000000000", time: BELL - 10 })]), { wallet: W, site: SITE, now: T }), null);
  assert.equal(noteFor(round(settled(), [buy({ kind: "deposit", h: null, lo: null, hi: null, tranche: 0 })]), { wallet: W, site: SITE, now: T }), null);
});

test("nothing while it runs, and nothing old at follow time", async () => {
  const open = setup({ facts: {}, now: BELL - 100 });
  await open.bell.tick();
  assert.equal(open.out.length, 0);
  const old = setup({ follow: T + 1 });
  await old.bell.tick();
  assert.equal(old.out.length, 0);
  const down = setup({ now: BELL + 8 * 86_400 });
  await down.bell.tick();
  assert.equal(down.out.length, 0);
});

test("stop, then follow again: the same round is not noted twice", async () => {
  const s = setup();
  await s.bell.tick();
  s.book.drop("7"); s.book.follow("7", W, T + 5);
  await s.bell.tick();
  assert.equal(s.out.length, 1);
});

test("it waits for the close, the ledger and the fee; a fee never read is said", async () => {
  const s = setup({ fee: "down" });
  await s.bell.tick();
  assert.equal(s.out.length, 0);
  s.now = BELL + 16 * 60;
  await s.bell.tick();
  assert.match(s.out[0].text, /pays <b>12 ZCAT<\/b> before the coin's transfer fee/);
  const l = setup(); l.res.indexed.complete = false; await l.bell.tick(); assert.equal(l.out.length, 0);
  // closed in the ledger, its settle not read yet
  const u = setup({ facts: { closed: { time: T } } }); await u.bell.tick(); assert.equal(u.out.length, 0);
  // read from the account: a floor and no price
  const n = noteFor(round({ settled: { price: null, expo: -8, bin: 32, sig: null, time: BELL } }), { wallet: W, site: SITE, fee: null, now: T });
  assert.match(n.text, /^ZEC closed between \$881\.72 and \$890\.58\./);
});

test("a stuck fee lookup is asked once a pass and holds up nobody", async () => {
  const s = setup(); let asked = 0;
  const others = ["8", "9"], W2 = key().toBase58();
  for (const c of others) s.book.follow(c, W, BELL - 9_000);
  s.book.follow("10", W2, BELL - 9_000);
  const lost = reply({ ...round(settled(50)), ladder: key().toBase58() });
  const bell = createBell({ book: s.book, history: async (w) => (w === W ? s.res : lost), feeOf: () => { asked++; return new Promise(() => {}); }, feeLimit: 10, tg: async (_m, b) => { s.out.push(b); return { ok: true }; }, site: SITE, now: () => s.now, sleep: async () => {}, log: () => {} });
  await bell.tick();
  assert.equal(asked, 1);
  assert.deepEqual(s.out.map((b) => b.chat_id), ["10"], "the one who needs no fee hears at once");
  // the 15 minutes may end inside a pass: the clock is read for each note
  let n = 0;
  const b2 = createBell({ book: s.book, history: async () => s.res, feeOf: async () => { throw new Error("rpc"); }, tg: async (_m, b) => { s.out.push(b); return { ok: true }; }, site: SITE, now: () => (n++ < 2 ? T : T + 16 * 60), sleep: async () => {}, log: () => {} });
  await b2.tick();
  assert.match(s.out[1].text, /before the coin's transfer fee/);
});

test("lookups for one mint at the same time are one, and a failure is not kept", async () => {
  let n = 0;
  const f = sharing(async (k) => { n++; if (n === 1) throw new Error("rpc"); return k; });
  assert.deepEqual((await Promise.allSettled([f("a"), f("a")])).map((r) => r.status), ["rejected", "rejected"]);
  assert.deepEqual([n, await f("a"), n], [1, "a", 2]);
});

test("a connection that was never made is tried again, in all its shapes", async () => {
  const state = async (cause) => (await deliver(async () => { throw Object.assign(new TypeError("fetch failed"), { cause }); }, {})).state;
  const conn = (code) => Object.assign(new Error(code), { code, syscall: "connect" });
  for (const c of ["EHOSTUNREACH", "ENETUNREACH", "ENETDOWN"]) assert.equal(await state({ code: c }), "retry", c);
  assert.equal(await state(conn("ETIMEDOUT")), "retry");
  assert.equal(await state(Object.assign(new AggregateError([conn("ETIMEDOUT"), conn("ENETUNREACH")]), { code: "ETIMEDOUT" })), "retry");
  // these may have gone out
  assert.equal(await state({ code: "ETIMEDOUT", syscall: "read" }), "failed");
  assert.equal(await state(Object.assign(new AggregateError([conn("ETIMEDOUT"), { code: "ECONNRESET", syscall: "read" }]), { code: "ETIMEDOUT" })), "failed");
  assert.equal((await deliver(async () => ({ ok: false, error_code: 502 }), {})).state, "failed");
});

test("followed after the bell but before the settle: still a note", async () => {
  const s = setup({ follow: BELL + 30 });   // settled at BELL + 60
  await s.bell.tick();
  assert.equal(s.out.length, 1);
});

test("a disk that cannot be written sends nothing, and nothing throws", async () => {
  const s = setup();
  s.book.mark = () => { throw new Error("ENOSPC"); };
  await s.bell.tick();
  assert.equal(s.out.length, 0);
});

test("the file: 0600, whole, an unreadable one set aside", () => {
  const s = setup();
  assert.equal(statSync(s.path).mode & 0o777, 0o600);
  assert.ok(!existsSync(`${s.path}.tmp`));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(s.path, "utf8")).chats["7"]), ["wallets", "sent"]);
  const p = file(); writeFileSync(p, "{half");
  assert.equal(openBook(p).chats().length, 0);
  assert.ok(readdirSync(join(p, "..")).some((f) => f.includes(".bad-")));
});

test("the channel: one post per round as it opens, none again, none late", async () => {
  const at = Date.UTC(2026, 11, 3, 21, 0, 37), iso = new Date(at).toISOString();
  const log = `${iso} 🟢 ZCAT round open: Zcash at 1,881.72. Bell Fri 4:00 PM New York.\n${iso} 🟢 GP round open: DOGE at 0.0589. Bell Fri 4:00 PM New York.\n${iso} 🔔 SI round settled: Nvidia closed at 151.5. Winners can collect.\n`;
  const path = file(), out = [], mk = (now = at + 60_000) => createChannel({ book: openBook(path), read: () => log, tg: async (_m, b) => { out.push(b); return { ok: true }; }, channel: "@c", site: SITE, now: () => now });
  const c = mk(); await c.tick(); await c.tick(); await mk().tick();
  assert.equal(out.length, 1);
  assert.match(out[0].text, /Where does Zcash close\?/);
  assert.equal(out[0].reply_markup.inline_keyboard[0][0].url, `${SITE}/call/ZCAT`);
  assert.equal(bellDay(at), "2026-12-04");
  assert.equal(bellDay(Date.UTC(2026, 11, 3, 17)), "2026-12-03");
  assert.ok(openedIn(`${iso} 🟢 SI round open: Nvidia at 151.53 (opened late, on a live price). Bell Thu 4:00 PM New York.`));
  const late = []; await createChannel({ book: openBook(file()), read: () => log, tg: async (_m, b) => (late.push(b), { ok: true }), channel: "@c", site: SITE, now: () => at + 4 * 3600_000 }).tick();
  assert.equal(late.length, 0);
});
