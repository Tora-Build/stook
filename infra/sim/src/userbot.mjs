// What the Telegram bot does for everyone (the box's own commands stay in
// bot.mjs): a private chat follows wallets, gets a call link, sees its open
// calls. It keeps the chat id, the wallets with when each was followed (so no
// older round is ever noted) and which notes went out; nothing else.

import { chmodSync, existsSync, readFileSync, renameSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { COINS } from "./config.mjs";
import { writeJson } from "./store.mjs";

export const MAX_CHATS = 500, MAX_WALLETS = 5;
const PER_MIN = 15;

export const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const shortKey = (w) => `${w.slice(0, 4)}…${w.slice(-4)}`;
export const isWallet = (w) => { try { return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(w) && new PublicKey(w).toBase58() === w; } catch { return false; } };
export const urlButton = (text, url) => ({ inline_keyboard: [[{ text, url }]] });

/** Base units as people read them, rounded down so a note never promises more than arrives. */
export function amount(units, decimals) {
  const u = BigInt(units), one = 10n ** BigInt(decimals ?? 0);
  const keep = Math.min(decimals ?? 0, u >= one ? 2 : 6);
  const frac = ((u % one) / 10n ** BigInt((decimals ?? 0) - keep)).toString().padStart(keep, "0").slice(0, keep).replace(/0+$/, "");
  const text = (u / one).toLocaleString("en-US") + (frac ? `.${frac}` : "");
  return text === "0" && u > 0n ? "under 0.000001" : text;
}

/** The chats and their markers, one JSON file, written whole through a rename. */
export function openBook(path) {
  let d = { chats: {}, rounds: {} };
  if (existsSync(path)) {
    let text = readFileSync(path, "utf8");
    try { const j = JSON.parse(text); if (!j?.chats || typeof j.chats !== "object") throw new Error("no chats"); d = { chats: j.chats, rounds: j.rounds ?? {} }; }
    catch { renameSync(path, `${path}.bad-${Date.now()}`); }   // kept for a person to look at
    if (existsSync(path)) chmodSync(path, 0o600);
  }
  const save = () => writeJson(path, d, 0o600);
  /** Change and save as one step: a failed write (a full disk) leaves memory as the file is. */
  const commit = (fn) => { const was = structuredClone(d); try { const r = fn(d); save(); return r; } catch (e) { d = was; throw e; } };
  return {
    chat: (id) => (Object.hasOwn(d.chats, String(id)) ? d.chats[String(id)] : null),
    chats: () => Object.entries(d.chats),
    /** "ok", "already", "wallets" or "full". */
    follow(id, wallet, at) {
      const c = d.chats[String(id)];
      if (c?.wallets[wallet]) return "already";
      if (!c && Object.keys(d.chats).length >= MAX_CHATS) return "full";
      if (c && Object.keys(c.wallets).length >= MAX_WALLETS) return "wallets";
      commit((x) => { (x.chats[String(id)] ??= { wallets: {}, sent: {} }).wallets[wallet] = at; });
      return "ok";
    },
    /** Stop following one wallet, or all of it: the chat is forgotten. */
    drop(id, wallet = null) {
      const c = d.chats[String(id)];
      if (!c || (wallet && !c.wallets[wallet])) return false;
      commit((x) => { if (wallet) delete x.chats[String(id)].wallets[wallet]; if (!wallet || !Object.keys(x.chats[String(id)].wallets).length) delete x.chats[String(id)]; });
      return true;
    },
    sent: (id, key) => d.chats[String(id)]?.sent[key] !== undefined,
    mark: (id, key, at) => commit((x) => { if (x.chats[String(id)]) x.chats[String(id)].sent[key] = at; }),
    unmark: (id, key) => commit((x) => { if (x.chats[String(id)]) delete x.chats[String(id)].sent[key]; }),
    posted: (key) => d.rounds[key] !== undefined,
    markPost: (key, at) => commit((x) => { x.rounds[key] = at; }),
    unmarkPost: (key) => commit((x) => { delete x.rounds[key]; }),
    /** Markers older than `before` go: rounds that old are never looked at again. */
    prune(before) {
      const old = (m) => Object.keys(m).filter((k) => m[k] < before);
      if (!old(d.rounds).length && !Object.values(d.chats).some((c) => old(c.sent).length)) return;
      commit((x) => { for (const m of [x.rounds, ...Object.values(x.chats).map((c) => c.sent)]) for (const k of old(m)) delete m[k]; });
    },
  };
}

/** A wallet's rounds from the box's ledger, newest close first. */
export function ledgerReader(base = "http://127.0.0.1:8792", fetchImpl = globalThis.fetch) {
  return async (wallet, extra = "") => {
    const r = await fetchImpl(`${base}/history?wallet=${wallet}&limit=50${extra}`, { signal: AbortSignal.timeout(8_000) });
    if (!r.ok) throw new Error(`ledger ${r.status}`);
    return r.json();
  };
}

/** What a wallet holds in one round: each call still held at the close, by shape. */
export function heldCalls(round) {
  const by = new Map();
  for (const a of round.actions ?? []) {
    if (!a.shape) continue;
    const k = `${a.shape.lo}:${a.shape.hi}:${a.shape.h}`, p = by.get(k) ?? { shape: a.shape, name: a.name, shares: 0n, closed: false, got: 0n };
    if (a.kind === "call" || a.kind === "add" || a.kind === "sell") p.shares += BigInt(a.shares ?? 0);
    else if (a.kind === "collect" || a.kind === "refund" || a.kind === "sweep") { p.closed = true; p.got += BigInt(a.amountOut ?? 0); }
    by.set(k, p);
  }
  return [...by.values()].filter((p) => p.shares > 0n);
}

/** At most `perMin` messages a minute from one chat; the rest get no answer. */
export function chatLimit(perMin = PER_MIN, now = () => Date.now()) {
  const seen = new Map();
  return (id) => {
    const t = now(), w = seen.get(id);
    if (seen.size > 5_000) for (const [k, v] of seen) if (t - v.at > 60_000) seen.delete(k);
    if (!w || t - w.at > 60_000) { seen.set(id, { at: t, n: 1 }); return true; }
    return ++w.n <= perMin;
  };
}

/**
 * Takes one batch of messages. Everyone's answers run beside the poll, `max` at
 * once; a full house is waited for, up to `wait` ms a batch. Past that a message
 * is dropped, so stuck sends cannot hold up the admin's commands.
 */
export function createIntake({ adminChat, answer, allow = chatLimit(), max = 20, wait = 10_000, now = () => Date.now(), log = console.error }) {
  const running = new Set();
  const free = async (ms) => {
    let timer;
    await Promise.race([...running, new Promise((ok) => { timer = setTimeout(ok, ms); })]);
    clearTimeout(timer);
  };
  return async (messages) => {
    const until = now() + wait;
    let dropped = 0;
    for (const m of messages) {
      if (!m?.text || m.chat?.type !== "private") continue;
      const id = String(m.chat.id);
      if (id === String(adminChat)) { await answer(m); continue; }
      if (!allow(id)) continue;
      if (running.size >= max && now() < until) await free(until - now());
      if (running.size >= max) { dropped++; continue; }
      const p = Promise.resolve().then(() => answer(m)).catch((e) => log("bot:", e?.message ?? e)).finally(() => running.delete(p));
      running.add(p);
    }
    if (dropped) log(`bot: too busy, ${dropped} message(s) got no answer`);
  };
}

export const USER_COMMANDS = [
  { command: "call", description: "Call where the price closes: /call ZCAT" },
  { command: "calls", description: "Your open calls" },
  { command: "follow", description: "Get the bell for a wallet: /follow <wallet>" },
  { command: "stop", description: "Stop all notes and forget this chat" },
  { command: "help", description: "What this bot does" },
];
export const USER_HELP = `<b>Stook Street</b>
Call where a price closes at 4 PM New York. The closer you are, the more it pays.
Follow your wallet here and I tell you when your round closes.

/call ${COINS[0].symbol} make a call
/calls your open calls
/follow &lt;wallet&gt; get a note when a round closes
/stop stop all notes (/stop &lt;wallet&gt; for one)

I keep only this chat's id, the wallets you follow and which notes I sent.`;

export function createUserBot({ book, history, site, now = () => Math.floor(Date.now() / 1000) }) {
  const coinFor = (s) => COINS.find((c) => [c.symbol, c.feed].some((x) => x.toUpperCase() === s));
  const callKeys = (coins) => ({ inline_keyboard: coins.map((c) => [{ text: `Call ${c.feed}, paid in ${c.symbol}`, url: `${site}/call/${c.symbol}` }]) });

  function follow(id, wallet) {
    if (!isWallet(wallet)) return { text: "That is not a wallet address. Copy it from the app and try again." };
    let r;
    try { r = book.follow(id, wallet, now()); } catch { return { text: "I could not save that. Please try again in a minute." }; }
    const w = `<code>${esc(shortKey(wallet))}</code>`;
    if (r === "ok") return { text: `Following ${w}. When a round it has a call in closes, I send you one note here.\n/stop ends it.`, buttons: callKeys(COINS) };
    if (r === "already") return { text: `You already follow ${w}. I will tell you when its round closes.` };
    if (r === "wallets") return { text: `You can follow ${MAX_WALLETS} wallets. Drop one first: /stop &lt;wallet&gt;` };
    return { text: "I am full right now. Please try again later." };
  }

  async function calls(id) {
    const wallets = Object.keys(book.chat(id)?.wallets ?? {});
    if (!wallets.length) return { text: "You follow no wallet yet. /follow &lt;wallet&gt;" };
    const out = [];
    for (const w of wallets) {
      let h;
      try { h = await history(w, "&result=open"); } catch { return { text: "I cannot read the calls right now. Please try again in a minute." }; }
      for (const r of h.rounds ?? []) for (const p of heldCalls(r)) {
        const bell = r.settlesAt ? new Date(r.settlesAt * 1000).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "2-digit" }) : null;
        out.push(`• <a href="${site}/m/${esc(r.ladder)}">${esc(r.feed?.symbol ?? r.coin ?? "Round")}</a>: ${esc(p.name ?? "a call")}${bell ? `, bell ${esc(bell)} New York` : ""}${wallets.length > 1 ? ` (${esc(shortKey(w))})` : ""}`);
      }
    }
    if (!out.length) return { text: "No open calls.", buttons: callKeys(COINS) };
    return { text: `<b>Open calls</b>\n${out.slice(0, 20).join("\n")}${out.length > 20 ? `\nand ${out.length - 20} more` : ""}`, buttons: urlButton("See them in the app", `${site}/yours?tab=calls`) };
  }

  /** The answer to one message in a private chat: { text, buttons }. */
  return async function handle(id, cmd, arg) {
    switch (cmd) {
      case "/start": return arg ? follow(id, arg) : { text: USER_HELP, buttons: callKeys(COINS) };
      case "/follow": return arg ? follow(id, arg) : { text: "Which wallet? /follow &lt;wallet&gt;" };
      case "/call": {
        const c = arg ? coinFor(arg.replace(/^\$/, "").toUpperCase()) : null;
        if (c) return { text: `Where does ${esc(c.feed)} close at 4 PM New York? Pick a price. The closer you are, the more it pays.`, buttons: urlButton(`Call ${c.feed}`, `${site}/call/${c.symbol}`) };
        return { text: arg ? "No calls on that coin. Pick one of these." : "Which one?", buttons: callKeys(COINS) };
      }
      case "/calls": return calls(id);
      case "/stop": {
        if (arg && !isWallet(arg)) return { text: "That is not a wallet address." };
        try { return { text: book.drop(id, arg ?? null) ? (arg ? "Done. No more notes for that wallet." : "Done. No more notes. I forgot this chat.") : "You follow nothing here." }; }
        catch { return { text: "I could not save that. Please try again in a minute." }; }
      }
      default: return { text: USER_HELP };
    }
  };
}

const SHARED = new Set(["/follow", "/call", "/calls", "/stop"]);
/**
 * Who answers a message. The box's commands: only the admin, only in the
 * admin's own private chat. Everyone's: private chats only. Groups, channels
 * and messages for another bot get nothing.
 */
export function createRouter({ adminChat, admin, user, allow = chatLimit(), username = () => null }) {
  return async (m) => {
    if (!m?.text || m.chat?.type !== "private") return null;
    const [first, arg] = m.text.trim().split(/\s+/, 2);
    const [head, to] = first.toLowerCase().split("@");
    if (to && username() && to !== username().toLowerCase()) return null;
    const id = String(m.chat.id);
    if (adminChat && id === String(adminChat) && !SHARED.has(head) && !(head === "/start" && arg)) return { admin: true, text: await admin(m.text) };
    if (!allow(id)) return null;
    return user(id, head, arg);
  };
}
