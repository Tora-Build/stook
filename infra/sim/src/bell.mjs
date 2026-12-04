// The bell: once a round a followed wallet has calls in is settled or void,
// one note to each chat that follows it. Rounds of a short series (the
// 15-minute ZEC rounds, 96 a day) are not noted one by one: a line (one
// transaction that calls in 2 or more rounds) gets one note once its last
// point is over, and other calls in those rounds get one note per hour they
// were placed in. And, behind TG_CHANNEL_ROUNDS=1, one
// channel post per round as it opens.
//
// A note is marked on disk BEFORE it is sent. A crash in between, or a send
// that timed out with no answer, can then lose a note but never send it
// twice: the app shows the same thing, and the keeper pays out after 30 days
// in any case. The mark is taken back, to try again, only when the note
// surely did not go out (Telegram said "too many requests", or the connection
// was never made).

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { stook } from "@sooth/sdk-solana";
import { COINS } from "./config.mjs";
import { amount, esc, heldCalls, shortKey, urlButton } from "./userbot.mjs";

const DAY = 86_400;
/** A finished round older than this is not noted, even if the bot was down. */
export const NOTE_FOR = 7 * DAY;
const KEEP_MARKS = 14 * DAY, FEE_WAIT = 15 * 60, PRICE_WAIT = 2 * 3600;

/** When the round was over: the moment it was settled or voided, else its bell. */
export const overAt = (r) => r.actions?.find((a) => a.kind === (r.status === "void" ? "void" : "settle"))?.time ?? r.settlesAt;

/**
 * The note for one finished round: { text, buttons }, null when there is
 * nothing to say (running, or no call held at the close), "wait" while the
 * close or the coin's fee is not known yet. `fee` is the mint's transfer fee
 * in force, null for none, undefined when it could not be read. The round's
 * own fees were taken when the call was made; a payout only meets the mint's.
 */
export function noteFor(r, { wallet, site, fee, now, named = false }) {
  if (r.status !== "settled" && r.status !== "void") return null;
  const held = heldCalls(r);
  if (!held.length) return null;
  const name = esc(r.feed?.symbol ?? r.coin ?? "The round"), coin = esc(r.coin ?? "coins"), age = now - (overAt(r) ?? now);
  const tail = named ? `\nWallet <code>${esc(shortKey(wallet))}</code>` : "", n = held.length;
  const open = held.filter((p) => !p.closed);
  const desk = (text) => urlButton(text, `${site}/yours?tab=collect`), record = (text) => urlButton(text, `${site}/yours?tab=history`);
  if (r.status === "void") return open.length
    ? { text: `The ${name} round was void. Your money can be taken back.${tail}`, buttons: desk("Take it back") }
    : { text: `The ${name} round was void. Your money already came back.${tail}`, buttons: record("See it") };
  if (!r.settled) return age < PRICE_WAIT ? "wait" : { text: `The ${name} round has closed. See how your call did.${tail}`, buttons: record("See it") };
  // The ledger gives the price with the feed's own exponent already applied
  // (-8 for CoinGecko's). A round it read from its account has only the floor.
  const { price, band, bin } = r.settled;
  const closed = `${name} closed ${price && Number(price.replace(/,/g, "")) > 0 ? `at $${esc(price)}` : / to /.test(band ?? "") ? `between $${esc(band.replace(" to ", " and $"))}` : /^(above|below) /.test(band ?? "") ? esc(band.replace(" ", " $")) : "in its final band"}`;
  const gross = open.map((p) => p.shares * BigInt(stook.level(p.shape, bin)));
  if (gross.some((g) => g > 0n) && fee === undefined && age < FEE_WAIT) return "wait";
  const due = gross.reduce((a, g) => a + stook.netOf(g, fee ?? undefined), 0n);
  const got = held.reduce((a, p) => a + p.got, 0n);
  const call = n > 1 ? `Your ${n} calls` : "Your call", amt = (u) => `<b>${amount(u, r.decimals ?? 0)} ${coin}</b>`;
  if (due > 0n) return { text: `${closed}. ${call} ${n > 1 ? "pay" : "pays"} ${amt(due)}${fee === undefined ? " before the coin's transfer fee" : ""}.${got > 0n ? ` You already collected ${amt(got)}.` : ""} Collect it in the app.${tail}`, buttons: desk("Collect") };
  if (got > 0n) return { text: `${closed}. ${call} paid ${amt(got)}. You have it already.${tail}`, buttons: record("See it") };
  return { text: `${closed}. ${call} did not land this time. Thanks for playing. A round runs every day.${tail}`, buttons: COINS.some((c) => c.symbol === r.coin) ? urlButton("See today's round", `${site}/call/${r.coin}`) : undefined };
}

// ── short series: one note per line, or per hour ───────────────────────────

/** A round of a series shorter than a day (the ledger says its period). */
export const quick = (r) => r.period > 0 && r.period < DAY;
const bought = (a) => a.kind === "call" || a.kind === "add";

const shapeKey = (s) => `${s.lo}:${s.hi}:${s.h}`;

/**
 * A wallet's short-series rounds, in groups that each get one note. A line
 * (a sig that bought in 2 or more of these rounds) is one group, made of that
 * sig's own calls only. Other calls go by the hour they were placed in. One
 * round can be in more than one group: two lines that share rounds, or a
 * line and a call of its own. [{ key, line, hour, rounds, calls }], where
 * `calls` maps each round's ladder to the group's own buy actions in it.
 */
export function groupsOf(rounds) {
  const held = rounds.filter((r) => quick(r) && heldCalls(r).length);
  const span = new Map();
  for (const r of held) for (const a of r.actions ?? []) if (bought(a)) { if (!span.has(a.sig)) span.set(a.sig, new Set()); span.get(a.sig).add(r.ladder); }
  const out = new Map();
  const add = (key, line, hour, r, a) => {
    let g = out.get(key);
    if (!g) { g = { key, line, hour, rounds: [], calls: new Map() }; out.set(key, g); }
    if (!g.calls.has(r.ladder)) { g.calls.set(r.ladder, []); g.rounds.push(r); }
    g.calls.get(r.ladder).push(a);
  };
  for (const r of held) for (const a of r.actions ?? []) {
    if (!bought(a) || !a.shape) continue;
    if (span.get(a.sig).size >= 2) add(`line:${a.sig}`, true, null, r, a);
    else { const hour = Math.floor((a.time ?? r.settlesAt ?? 0) / 3600); add(`hour:${r.series}:${hour}`, false, hour, r, a); }
  }
  for (const g of out.values()) g.rounds.sort((a, b) => (a.settlesAt ?? 0) - (b.settlesAt ?? 0));
  return [...out.values()];
}

/**
 * The group's own part of each call held in round `r`: [{ shape, shares, got, closed }].
 * A held call can mix shares of this group with shares of another (the same
 * band bought twice), so the group gets its share of what is held and
 * collected, in proportion to the shares it bought.
 */
function partOf(r, calls) {
  const mine = new Map(), all = new Map();
  for (const a of r.actions ?? []) if (bought(a) && a.shape) all.set(shapeKey(a.shape), (all.get(shapeKey(a.shape)) ?? 0n) + BigInt(a.shares ?? 0));
  for (const a of calls) mine.set(shapeKey(a.shape), (mine.get(shapeKey(a.shape)) ?? 0n) + BigInt(a.shares ?? 0));
  return heldCalls(r).filter((p) => mine.get(shapeKey(p.shape)) > 0n).map((p) => {
    const m = mine.get(shapeKey(p.shape)), t = all.get(shapeKey(p.shape));
    return { shape: p.shape, closed: p.closed, shares: (p.shares * m) / t, got: (p.got * m) / t };
  });
}

/**
 * The one note for a group: { text, buttons }, "wait" while a point is still
 * running, its price or the coin's fee is not known yet, or null for nothing
 * to say. Void points are left out of the score: "2 of 3 hit".
 */
export function groupNote(g, { wallet, site, fee, now, named = false }) {
  const rs = g.rounds;
  if (!rs.length) return null;
  if (rs.some((r) => r.status !== "settled" && r.status !== "void")) return "wait";
  const first = rs[0], name = esc(first.feed?.symbol ?? first.coin ?? "Your"), coin = esc(first.coin ?? "coins");
  const age = now - Math.max(...rs.map((r) => overAt(r) ?? now));
  const tail = named ? `\nWallet <code>${esc(shortKey(wallet))}</code>` : "";
  const what = g.line ? `${name} line` : rs.length > 1 ? `${name} calls` : `${name} call`;
  const cone = (text) => urlButton(text, `${site}/cone`), desk = (text) => urlButton(text, g.line ? `${site}/cone` : `${site}/yours?tab=collect`);
  const record = (text) => urlButton(text, `${site}/yours?tab=history`);
  const live = rs.filter((r) => r.status === "settled"), voids = rs.filter((r) => r.status === "void");
  const callsIn = (r) => g.calls?.get(r.ladder) ?? (r.actions ?? []).filter((a) => bought(a) && a.shape);
  const backDue = voids.some((r) => partOf(r, callsIn(r)).some((p) => !p.closed));
  if (!live.length) return backDue
    ? { text: `Your ${what} was void. Your money can be taken back.${tail}`, buttons: urlButton("Take it back", `${site}/yours?tab=collect`) }
    : { text: `Your ${what} was void. Your money already came back.${tail}`, buttons: record("See it") };
  if (live.some((r) => !r.settled)) return age < PRICE_WAIT ? "wait" : { text: `Your ${what} has closed. See how it did.${tail}`, buttons: record("See it") };
  let due = 0n, got = 0n, hits = 0, owing = false;
  for (const r of live) {
    // A point is scored by the group's own calls, and paid by the group's own shares.
    const calls = callsIn(r), held = partOf(r, calls), bin = r.settled.bin;
    if (calls.some((a) => stook.level(a.shape, bin) > 0)) hits++;
    for (const p of held) {
      got += p.got;
      if (p.closed) continue;
      const gross = p.shares * BigInt(stook.level(p.shape, bin));
      if (gross > 0n) { owing = true; due += stook.netOf(gross, fee ?? undefined); }
    }
  }
  if (owing && fee === undefined && age < FEE_WAIT) return "wait";
  const of = live.length, last = live[live.length - 1].settled, dec = first.decimals ?? 0;
  const closed = last.price && Number(last.price.replace(/,/g, "")) > 0 ? ` ${name} closed at $${esc(last.price)}.` : "";
  const amt = (u) => `<b>${amount(u, dec)} ${coin}</b>`;
  const score = g.line || of > 1 ? `${hits} of ${of} hit` : hits ? "hit" : "missed";
  const head = g.line && hits === of && of >= 2 ? `Perfect line. ${hits} of ${of} hit.` : `Your ${what}${g.line || of > 1 ? ":" : ""} ${score}.`;
  const back = backDue ? ` ${voids.length > 1 ? `${voids.length} rounds were` : "One round was"} void. You can take that money back in the app.` : "";
  const feeNote = fee === undefined ? " before the coin's transfer fee" : "";
  if (due > 0n) return { text: `${head}${closed} It pays ${amt(due)}${feeNote}.${got > 0n ? ` You already collected ${amt(got)}.` : ""} Collect it in the app.${back}${tail}`, buttons: desk("Collect") };
  if (got > 0n) return { text: `${head}${closed} It paid ${amt(got)}. You have it already.${back}${tail}`, buttons: backDue ? urlButton("Take it back", `${site}/yours?tab=collect`) : record("See it") };
  if (backDue) return { text: `${head}${closed}${back}${tail}`, buttons: urlButton("Take it back", `${site}/yours?tab=collect`) };
  return { text: `${head}${closed} A new ${g.line ? "line" : "round"} opens every 15 minutes.${tail}`, buttons: cone("Draw a line") };
}

const NOT_OUT = new Set(["ENOTFOUND", "ECONNREFUSED", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"]);
const noConn = (x) => NOT_OUT.has(x?.code) || x?.syscall === "connect";
/** Was the connection never made? Node tries IPv4 and IPv6, and then fails with both errors in one. */
const neverOut = (e) => { const c = e?.cause ?? e; return c?.errors?.length ? c.errors.every(noConn) : noConn(c); };
/** Send once: "sent", "retry" (surely not out), "gone" (the chat blocked the bot or is no more) or "failed". */
export async function deliver(tg, body) {
  let r;
  try { r = await tg("sendMessage", body); }
  catch (e) { return neverOut(e) ? { state: "retry", wait: 0 } : { state: "failed", why: e?.message ?? "no answer" }; }
  if (r?.ok) return { state: "sent" };
  if (r?.error_code === 429) return { state: "retry", wait: r.parameters?.retry_after ?? 5 };
  if (r?.error_code === 403 || (r?.error_code === 400 && /chat not found/i.test(r.description ?? ""))) return { state: "gone" };
  return { state: "failed", why: r?.description ?? "no answer" };
}

export const message = (chat, out) => ({ chat_id: chat, text: out.text, parse_mode: "HTML", disable_web_page_preview: true, ...(out.buttons ? { reply_markup: out.buttons } : {}) });

/** `fn`, but calls for the same key while one is running share its answer. */
export function sharing(fn) {
  const running = new Map();
  return (key) => {
    if (!running.has(key)) running.set(key, Promise.resolve().then(() => fn(key)).finally(() => running.delete(key)));
    return running.get(key);
  };
}

/** `p`, or undefined if it fails or takes over `ms`. */
async function within(p, ms) {
  let timer;
  try { return await Promise.race([p, new Promise((ok) => { timer = setTimeout(ok, ms); })]); }
  catch { return undefined; }
  finally { clearTimeout(timer); }
}

/** One look at every followed wallet. `feeOf(mint)`: the transfer fee in force, null for none; it throws when it cannot say. */
export function createBell({ book, history, feeOf, feeLimit = 5_000, tg, site, now = () => Math.floor(Date.now() / 1000), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.error }) {
  let running = false, quietUntil = 0;
  async function tick() {
    if (running || now() < quietUntil) return;
    running = true;
    try {
      const t = now();
      // Each mint's fee is looked up once a pass, failures too: a slow RPC must not hold up the notes behind it.
      const fees = new Map();
      try { book.prune(t - KEEP_MARKS); } catch (e) { log("bell: prune:", e.message); }
      const wallets = new Set(book.chats().flatMap(([, c]) => Object.keys(c.wallets)));
      const feeFor = async (rs) => {
        const r = rs.find((x) => x.status === "settled" && BigInt(x.owed ?? 0) > 0n);
        if (!r) return undefined;
        if (!fees.has(r.quoteMint)) fees.set(r.quoteMint, await within(feeOf(r.quoteMint), feeLimit));
        return fees.get(r.quoteMint);
      };
      /** Send one note to each chat that follows `wallet`, once per key. False: stop this pass. */
      const ring = async (wallet, key, over, make) => {
        for (const [id, c] of book.chats()) {
          const since = c.wallets[wallet];
          // Nothing that was over when this chat began to follow.
          if (since === undefined || over <= since || book.sent(id, key)) continue;
          const note = await make(Object.keys(c.wallets).length > 1);
          if (!note || note === "wait") continue;
          // The chat may have said /stop while this waited.
          if (book.chat(id)?.wallets[wallet] === undefined) continue;
          try { book.mark(id, key, t); } catch (e) { log("bell: not saved, so not sent:", e.message); return false; }
          const d = await deliver(tg, message(id, note));
          if (d.state === "gone") book.drop(id);
          else if (d.state === "retry") { book.unmark(id, key); quietUntil = now() + (d.wait || 5); return false; }
          else if (d.state === "failed") log("bell: a note was not sent:", d.why);
          await sleep(50);   // well under Telegram's 30 a second
        }
        return true;
      };
      for (const wallet of wallets) {
        let h;
        try { h = await history(wallet); } catch (e) { log("bell:", e.message); continue; }
        // While the ledger still walks back it can know a close before the calls.
        if (!h?.indexed?.complete) continue;
        const rounds = h.rounds ?? [], through = h.indexed.through ?? 0;
        const fresh = (r) => r.status !== "settled" || through >= r.settlesAt;
        for (const r of rounds) {
          if (quick(r)) continue;
          const over = overAt(r);
          if (!over || over < t - NOTE_FOR || !fresh(r)) continue;
          if (!(await ring(wallet, `${wallet}:${r.ladder}`, over, async (named) => noteFor(r, { wallet, site, fee: await feeFor([r]), now: now(), named })))) return;
        }
        // The page holds the newest rounds only: a group that reaches its oldest may be cut, so it waits.
        const cut = h.next ? Math.min(...rounds.map((r) => r.settlesAt ?? Infinity)) : -Infinity;
        for (const g of groupsOf(rounds)) {
          if (g.rounds.some((r) => (r.status !== "settled" && r.status !== "void") || !fresh(r)) || (g.rounds[0].settlesAt ?? 0) <= cut) continue;
          // An hour's group is whole only once the hour is over and the ledger has read past it.
          if (!g.line && (t < (g.hour + 1) * 3600 || through < (g.hour + 1) * 3600)) continue;
          const over = Math.max(...g.rounds.map((r) => overAt(r) ?? 0));
          if (!over || over < t - NOTE_FOR) continue;
          if (!(await ring(wallet, `${wallet}:${g.key}`, over, async (named) => groupNote(g, { wallet, site, fee: await feeFor(g.rounds), now: now(), named })))) return;
        }
      }
    } catch (e) { log("bell:", e?.message ?? e); }
    finally { running = false; }
  }
  return { tick };
}

// ── the channel ──────────────────────────────────────────────────────────────

/** The New York day whose 4 PM bell comes next after `ms`. */
export function bellDay(ms) {
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(ms));
  const [y, m, d] = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(ms).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + (hour >= 16 ? 1 : 0))).toISOString().slice(0, 10);
}

/** A line of the keeper's event log that says a street coin's round opened, or null. */
export function openedIn(line) {
  const m = /^(\S+Z) 🟢 ([A-Z]+) round open: (.+?) at ([\d.,]+)(?: \([^)]*\))?\. Bell (.+) New York\.$/.exec(line);
  const coin = m && COINS.find((c) => c.symbol === m[2]), at = m ? Date.parse(m[1]) : NaN;
  return coin && Number.isFinite(at) ? { at, coin, on: m[3], price: m[4], bell: m[5], key: `${coin.symbol}:${bellDay(at)}` } : null;
}

/** The end of a file, without reading all of it. */
export function tailOf(path, bytes = 64 * 1024) {
  const fd = openSync(path, "r");
  try { const size = fstatSync(fd).size, n = Math.min(size, bytes), b = Buffer.alloc(n); readSync(fd, b, 0, n, size - n); return b.toString("utf8"); }
  finally { closeSync(fd); }
}

/**
 * The rounds that just opened, from the keeper's own log: it alone knows which
 * rounds are the street's, and it needs no mint on this side. One post per
 * coin and bell; none once that bell has rung or three hours have passed.
 */
export function createChannel({ book, read, tg, channel, site, now = () => Date.now(), log = console.error }) {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      for (const line of read().split("\n")) {
        const o = openedIn(line);
        if (!o || now() - o.at > 3 * 3600_000 || bellDay(now()) !== o.key.split(":")[1] || book.posted(o.key)) continue;
        book.markPost(o.key, Math.floor(now() / 1000));
        const d = await deliver(tg, message(channel, {
          text: `<b>Where does ${esc(o.on)} close?</b>\nThe ${esc(o.coin.symbol)} round is open at $${esc(o.price)}. The bell rings ${esc(o.bell)} New York.\nPick a price. The closer you are, the more it pays.`,
          buttons: urlButton(`Call ${o.coin.feed}`, `${site}/call/${o.coin.symbol}`),
        }));
        if (d.state === "retry") { book.unmarkPost(o.key); return; }
        if (d.state !== "sent") log("channel: a post was not sent:", d.why ?? d.state);
      }
    } catch (e) { if (e?.code !== "ENOENT") log("channel:", e?.message ?? e); }
    finally { running = false; }
  }
  return { tick };
}
