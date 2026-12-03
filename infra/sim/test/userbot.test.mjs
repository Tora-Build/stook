import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_CHATS, MAX_WALLETS, amount, chatLimit, createIntake, createRouter, createUserBot, ledgerReader, openBook } from "../src/userbot.mjs";
import { key } from "./helpers.mjs";

const SITE = "https://x.test", ADMIN = "42", W = key().toBase58();
const OPEN = { rounds: [{ ladder: key().toBase58(), coin: "ZCAT", feed: { symbol: "ZEC" }, settlesAt: 1_796_331_600, actions: [{ kind: "call", shape: { lo: 30, hi: 34, h: 3 }, name: "Near <b>882", shares: "5" }] }] };

function setup({ fetched = [], body = OPEN, ok = true, allow } = {}) {
  const path = join(mkdtempSync(join(tmpdir(), "ub-")), "b.json"), book = openBook(path), ran = [];
  const history = ledgerReader("http://l", async (u) => { fetched.push(u); return { ok, status: 500, json: async () => body }; });
  const user = createUserBot({ book, history, site: SITE, now: () => 1000 });
  const route = createRouter({ adminChat: ADMIN, admin: async (t) => { ran.push(t); return "BOX DATA"; }, user, allow: allow ?? (() => true), username: () => "stook_bot" });
  return { book, path, ran, fetched, say: (text, id = "7", type = "private") => route({ text, chat: { id, type } }) };
}

test("/start and /follow follow a wallet; only id, wallets and markers are kept", async () => {
  const s = setup();
  assert.match((await s.say(`/start ${W}`)).text, /^Following/);
  assert.match((await s.say(`/follow ${W}`)).text, /already follow/);
  assert.deepEqual(JSON.parse(readFileSync(s.path, "utf8")).chats, { 7: { wallets: { [W]: 1000 }, sent: {} } });
  for (const bad of ["<b>x", "__proto__", "0".repeat(40), W.slice(0, 20)]) assert.match((await s.say(`/follow ${bad}`)).text, /not a wallet/);
  assert.match((await s.say("/follow")).text, /Which wallet/);
  assert.match((await s.say("/start")).text, /Stook Street/);
});

test("caps on wallets per chat and on chats", async () => {
  const s = setup();
  for (let n = 0; n < MAX_WALLETS; n++) await s.say(`/follow ${key().toBase58()}`);
  assert.match((await s.say(`/follow ${W}`)).text, /You can follow 5 wallets/);
  for (let n = s.book.chats().length; n < MAX_CHATS; n++) s.book.follow(`c${n}`, W, 1);
  assert.match((await s.say(`/follow ${W}`, "9")).text, /full right now/);
});

test("/call gives the call link as a url button", async () => {
  const s = setup(), url = async (t) => (await s.say(t)).buttons.inline_keyboard.map((r) => r[0].url);
  assert.deepEqual(await url("/call zcat"), [`${SITE}/call/ZCAT`]);
  assert.deepEqual(await url("/call $ZEC"), [`${SITE}/call/ZCAT`]);
  assert.deepEqual(await url("/call SI@"), [`${SITE}/call/ZCAT`, `${SITE}/call/SI`]);
  assert.deepEqual(await url("/call"), [`${SITE}/call/ZCAT`, `${SITE}/call/SI`]);
});

test("/calls lists the wallets' open calls, escaped; a dead ledger is said plainly", async () => {
  const s = setup();
  assert.match((await s.say("/calls")).text, /follow no wallet/);
  await s.say(`/follow ${W}`);
  const out = await s.say("/calls");
  assert.match(out.text, /ZEC<\/a>: Near &lt;b&gt;882, bell Thu/);
  assert.match(s.fetched[0], new RegExp(`/history\\?wallet=${W}&limit=50&result=open`));
  const d = setup({ ok: false });
  await d.say(`/follow ${W}`);
  assert.match((await d.say("/calls")).text, /cannot read the calls/);
});

test("/stop forgets a wallet or the chat; /help and anything else is help", async () => {
  const s = setup(), w2 = key().toBase58();
  await s.say(`/follow ${W}`); await s.say(`/follow ${w2}`);
  await s.say(`/stop ${w2}`);
  assert.deepEqual(Object.keys(s.book.chat("7").wallets), [W]);
  await s.say("/stop");
  assert.equal(s.book.chat("7"), null);
  assert.match((await s.say("/stop")).text, /follow nothing/);
  for (const t of ["/help", "hello", "/nope"]) assert.match((await s.say(t)).text, /Stook Street/);
});

test("a stranger never reaches the box", async () => {
  const s = setup();
  for (const c of ["/status", "/fleet", "/activity 5", "/issues", "/rounds", "/wallet 3", "/pause", "/resume", "/PAUSE", "/pause@stook_bot"]) {
    const out = await s.say(c);
    assert.equal(out.admin, undefined); assert.match(out.text, /^<b>Stook Street<\/b>\nCall where/);
  }
  assert.deepEqual(s.ran, []);
  // not in a group either, even the admin's id; nobody is answered outside a private chat
  for (const type of ["group", "supergroup", "channel", null]) { assert.equal(await s.say("/status", ADMIN, type), null); assert.equal(await s.say(`/follow ${W}`, "7", type), null); }
  assert.deepEqual(s.ran, []);
});

test("the admin keeps the box's commands and has everyone's too", async () => {
  const s = setup();
  assert.deepEqual(await s.say("/status", ADMIN), { admin: true, text: "BOX DATA" });
  assert.match((await s.say(`/start ${W}`, ADMIN)).text, /^Following/);
  assert.match((await s.say("/call SI", ADMIN)).text, /NVDAx/);
  assert.deepEqual(s.ran, ["/status"]);
  const none = createRouter({ adminChat: undefined, admin: async () => "BOX", user: async () => ({ text: "u" }) });
  assert.equal((await none({ text: "/status", chat: { id: undefined, type: "private" } })).text, "u");
});

test("a command for another bot is not ours; one chat cannot flood", async () => {
  const s = setup({ allow: chatLimit(3, () => 0) });
  assert.equal(await s.say("/help@other_bot"), null);
  for (let n = 0; n < 3; n++) assert.ok(await s.say("/help@Stook_Bot"));
  assert.equal(await s.say("/help"), null);
  assert.ok(await s.say("/help", "8"));
  assert.ok(await s.say("/status", ADMIN));
});

const msg = (id, text = "/help") => ({ text, chat: { id, type: "private" } });

test("a full batch waits for places, so everyone in it is answered", async () => {
  const done = []; let now = 0, most = 0;
  const intake = createIntake({ adminChat: ADMIN, max: 20, answer: async (m) => { most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, 1)); now--; done.push(m.chat.id); } });
  await intake(Array.from({ length: 100 }, (_, i) => msg(i + 1000)));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(new Set(done).size, 100);
  assert.equal(most, 20);
});

test("stuck answers cannot hold up the admin, and one chat cannot take every place", async () => {
  const got = [], logs = [];
  const intake = createIntake({ adminChat: ADMIN, max: 4, wait: 20, allow: chatLimit(3, () => 0), log: (l) => logs.push(l), answer: async (m) => { got.push(String(m.chat.id)); if (String(m.chat.id) !== ADMIN) await new Promise(() => {}); } });
  await intake([...Array(20).fill(msg("7")), msg("8"), { text: "x", chat: { id: "9", type: "group" } }, undefined]);
  assert.deepEqual(got, ["7", "7", "7", "8"]);
  await intake([msg("10"), msg("11"), msg(ADMIN, "/status")]);
  assert.deepEqual(got.slice(4), [ADMIN]);
  assert.deepEqual(logs, ["bot: too busy, 2 message(s) got no answer"]);
});

test("amounts are rounded down", () => {
  assert.equal(amount(11_649_999_999n, 9), "11.64");
  assert.equal(amount(1_234_000_000_000n, 9), "1,234");
  assert.equal(amount(1_500n, 9), "0.000001");
  assert.equal(amount(1n, 9), "under 0.000001");
  assert.equal(amount(5n, 0), "5");
  assert.equal(amount(0n, 9), "0");
});
