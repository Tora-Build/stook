// The bell: once a round a followed wallet has calls in is settled or void,
// one note to each chat that follows it. And, behind TG_CHANNEL_ROUNDS=1, one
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
      for (const wallet of wallets) {
        let h;
        try { h = await history(wallet); } catch (e) { log("bell:", e.message); continue; }
        // While the ledger still walks back it can know a close before the calls.
        if (!h?.indexed?.complete) continue;
        for (const r of h.rounds ?? []) {
          const over = overAt(r);
          if (!over || over < t - NOTE_FOR || (r.status === "settled" && (h.indexed.through ?? 0) < r.settlesAt)) continue;
          for (const [id, c] of book.chats()) {
            const since = c.wallets[wallet], key = `${wallet}:${r.ladder}`;
            // Nothing that was over when this chat began to follow.
            if (since === undefined || over <= since || book.sent(id, key)) continue;
            let fee;
            if (r.status === "settled" && BigInt(r.owed ?? 0) > 0n) {
              if (!fees.has(r.quoteMint)) fees.set(r.quoteMint, await within(feeOf(r.quoteMint), feeLimit));
              fee = fees.get(r.quoteMint);
            }
            const note = noteFor(r, { wallet, site, fee, now: now(), named: Object.keys(c.wallets).length > 1 });
            if (!note || note === "wait") continue;
            // The chat may have said /stop while this waited.
            if (book.chat(id)?.wallets[wallet] === undefined) continue;
            try { book.mark(id, key, t); } catch (e) { log("bell: not saved, so not sent:", e.message); return; }
            const d = await deliver(tg, message(id, note));
            if (d.state === "gone") book.drop(id);
            else if (d.state === "retry") { book.unmark(id, key); quietUntil = now() + (d.wait || 5); return; }
            else if (d.state === "failed") log("bell: a note was not sent:", d.why);
            await sleep(50);   // well under Telegram's 30 a second
          }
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
