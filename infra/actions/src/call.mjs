// GET and POST /api/call/:SYM, in the Solana Actions shape. GET is the card,
// POST is the unsigned transaction for one call.
import { AccountLayout } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { SOOTH_CORE_PROGRAM_ID, stook } from "@sooth/sdk-solana";
import { COINS, NotFound, coinOf, resolveRound } from "./round.mjs";
import { livePrice, usdRate, site } from "./price.mjs";
import {
  BUTTONS, SURE, USD_AMOUNTS, COIN_AMOUNTS, DEFAULT_USD, DEFAULT_COINS, USD_MIN, USD_MAX, COIN_MAX, MAX_S,
  ataOf, callTx, collectChunks, collectTx, floorOf, fromUsd, nearShape, parseShapes, positionKeys, priceText, quoteCall, rawPrice, shapeKey, txBase64, walletKey,
} from "./build.mjs";

/** A request the caller can fix; `status` and `message` are what they see. */
export class BadCall extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const CLOSED = { none: "The next round has not started yet.", opening: "The next round is about to open.", locked: "Calls are closed. The round settles at the bell.", settled: "This round has settled.", void: "This round was void." };
const closedText = (phase) => CLOSED[phase] ?? "Calls are closed.";

/** "4 PM New York" on the round's own day: "Thu, Dec 3". */
const dayOf = (secs) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric" }).format(new Date(secs * 1000));

/** A price for people, at the feed's own places: "$137.12". */
const money = (p, dp) => `$${(Number(p.price) * 10 ** p.expo).toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;

/** Coins that take calls (CALL_COINS, all when unset). One that left still collects. */
function takesCalls(sym, env) {
  const on = String(env.CALL_COINS ?? "").split(",").filter(Boolean);
  if (on.length && !on.includes(String(sym).toUpperCase())) throw new NotFound(`no calls on ${String(sym).slice(0, 16)}`);
}

export async function cardFor(conn, sym, env, now = Date.now(), get = fetch) {
  takesCalls(sym, env);
  const r = await resolveRound(conn, sym, env, now);
  const [price, rate] = await Promise.all([livePrice(conn, r.coin.feed.feedId, env, now, get), usdRate(r.coin.key, env, get)]);
  const { key, feed } = r.coin, dp = feed.dp ?? 2;
  const live = r.phase === "live" && r.l.b > 0n;
  const base = {
    type: "action",
    icon: `${site(env)}/og.png`,
    title: `Where will ${feed.symbol} close at 4 PM New York?`,
    description: [
      price ? `${feed.symbol} is ${money(price, dp)} now.` : "",
      r.l ? `The bell is ${dayOf(Number(r.l.settlesAt))}, 4 PM New York.` : "",
      `Pick a price. The closer you are, the more it pays, in ${key} test coins on devnet.`,
    ].filter(Boolean).join(" "),
    label: "Call it",
  };
  if (!live || !price) return { ...base, disabled: true, error: { message: live ? "No live price right now. Try again in a minute." : closedText(r.phase) } };
  const usd = rate !== null, amounts = usd ? USD_AMOUNTS : COIN_AMOUNTS, amount = usd ? DEFAULT_USD : DEFAULT_COINS;
  const say = (n) => (usd ? `$${n}` : `${n} ${key}`);
  // The round and unit travel in the link, so a card left open over the bell,
  // or over a lost rate, is refused instead of meaning something else.
  const path = `/api/call/${key}?round=${r.ladder.toBase58()}&unit=${usd ? "usd" : "coin"}`;
  const at = priceText(price.price, price.expo);
  return {
    ...base,
    links: {
      actions: [
        ...BUTTONS.map(([label, s]) => ({ type: "transaction", label: `${label}, ${say(amount)}`, href: `${path}&price=${at}&s=${s}&amount=${amount}` })),
        {
          type: "transaction", label: "Call your price", href: `${path}&price={price}&s={s}&amount={amount}`,
          parameters: [
            { type: "number", name: "price", label: `${feed.symbol} price at the bell`, required: true },
            { type: "select", name: "s", label: "How sure?", required: true, options: SURE.map(([label, s], i) => ({ label, value: String(s), ...(i === 1 ? { selected: true } : {}) })) },
            { type: "select", name: "amount", label: "Spend", required: true, options: amounts.map((n) => ({ label: say(n), value: String(n), ...(n === amount ? { selected: true } : {}) })) },
          ],
        },
      ],
    },
  };
}

/** The call a link's query asks for, checked; throws BadCall. */
export function parseCall(q) {
  const s = Number(q.get("s"));
  if (!/^\d$/.test(q.get("s") ?? "") || s < 1 || s > MAX_S) throw new BadCall("Bad how sure value.");
  const unit = q.get("unit") ?? "usd";
  if (unit !== "usd" && unit !== "coin") throw new BadCall("Bad unit.");
  const amount = /^\d{1,10}(\.\d{1,6})?$/.test(q.get("amount") ?? "") ? Number(q.get("amount")) : NaN;
  if (!(amount >= USD_MIN && amount <= (unit === "usd" ? USD_MAX : COIN_MAX))) throw new BadCall("Bad amount.");
  if (rawPrice(q.get("price"), -8) === null) throw new BadCall("Bad price.");
  return { price: q.get("price"), s, unit, amount, round: q.get("round") };
}

export async function callFor(conn, sym, query, account, env, now = Date.now(), get = fetch) {
  const owner = walletKey(account);
  if (!owner) throw new BadCall("Bad wallet address.");
  takesCalls(sym, env);
  const c = parseCall(query);
  const r = await resolveRound(conn, sym, env, now);
  if (r.phase !== "live" || !(r.l.b > 0n)) throw new BadCall(closedText(r.phase), 409);
  if (c.round && c.round !== r.ladder.toBase58()) throw new BadCall("That round has closed. Load the page again for today's.", 409);
  const dec = r.l.decimals;
  let budget;
  if (c.unit === "usd") {
    const rate = await usdRate(r.coin.key, env, get);
    if (rate === null) throw new BadCall("No dollar price for this coin right now. Try again in a minute.", 503);
    budget = fromUsd(c.amount, dec, rate);
  } else budget = fromUsd(c.amount, dec, 1);
  const shape = nearShape(floorOf(r.l, rawPrice(c.price, r.l.p0Expo), r.l.p0Expo), c.s);
  const { transferFee, nextTransferFee } = r.mint.report;
  const quote = quoteCall({ l: r.l, shape, budget, transferFee, nextTransferFee, now: Math.floor(now / 1000) });
  if (!quote) throw new BadCall("The round can take no more of this call.", 409);
  const tokenProgram = r.mint.tokenProgram;
  const [ata, { blockhash, lastValidBlockHeight }] = await Promise.all([
    conn.getAccountInfo(ataOf(r.l.quoteMint, owner, tokenProgram)),
    conn.getLatestBlockhash("confirmed"),
  ]);
  const held = ata ? AccountLayout.decode(ata.data.subarray(0, AccountLayout.span)).amount : 0n;
  if (held < quote.limit) throw new BadCall(`Not enough ${r.coin.key} test coins. Get free ones from the faucet button on ${site(env)}`, 402);
  const tx = callTx({ ladder: r.ladder, l: r.l, tokenProgram, owner, quote, blockhash });
  const whole = (v) => (Number(v) / 10 ** dec).toLocaleString("en-US", { maximumFractionDigits: 2 });
  return {
    type: "transaction",
    transaction: txBase64(tx),
    message: `${r.coin.feed.symbol} near ${money({ price: rawPrice(c.price, r.l.p0Expo), expo: r.l.p0Expo }, r.coin.feed.dp ?? 2)}. Pays up to ${whole(quote.toWin)} ${r.coin.key} for ${whole(quote.pays)}.`,
    // Beside the spec: what the share page needs to send the tx and draw the call.
    stook: { ladder: r.ladder.toBase58(), shape: shapeKey(shape), shares: quote.shares.toString(), pays: quote.pays.toString(), limit: quote.limit.toString(), toWin: quote.toWin.toString(), decimals: dec, lastValidBlockHeight },
  };
}

// GET and POST /api/collect/:ladder?s=lo-hi-h,...: the calls come from the
// link, never from a scan of every position.

/** The finished or live round at `key`, if it is paid in one of our coins. */
async function roundAt(conn, key, env) {
  let ladder;
  try { ladder = new PublicKey(key); } catch { throw new NotFound("unknown round"); }
  const a = await conn.getAccountInfo(ladder);
  if (!a || !a.owner.equals(SOOTH_CORE_PROGRAM_ID) || a.data.length < stook.LADDER_SIZE) throw new NotFound("unknown round");
  let l;
  try { l = stook.decodeLadder(a.data); } catch { throw new NotFound("unknown round"); }
  const coin = Object.keys(COINS).map((k) => { try { return coinOf(k, env); } catch { return null; } }).find((c) => c?.mint.equals(l.quoteMint));
  if (!coin) throw new NotFound("unknown round");
  return { ladder, l, coin };
}

const isFinished = (l) => l.status === "settled" || l.status === "void";
const shapesOf = (query) => {
  const s = parseShapes(query.get("s"));
  if (!s) throw new BadCall("Bad list of calls.");
  return s;
};
const collectHref = (ladder, shapes) => `/api/collect/${ladder.toBase58()}?s=${shapes.map(shapeKey).join(",")}`;

function collectCard({ ladder, l, coin }, shapes, env) {
  const done = isFinished(l);
  const card = {
    type: "action", icon: `${site(env)}/og.png`,
    title: l.status === "void" ? "This round was void. Take your money back." : done ? "The bell rang. Collect your call." : "This round has not settled yet.",
    description: `${dayOf(Number(l.settlesAt))}, 4 PM New York, paid in ${coin.key} test coins on devnet.`,
    label: "Collect",
  };
  if (!done) return { ...card, disabled: true, error: { message: "Come back after the bell." } };
  return { ...card, links: { actions: [{ type: "transaction", label: "Collect", href: collectHref(ladder, shapes) }] } };
}

export async function collectCardFor(conn, key, query, env) {
  const shapes = shapesOf(query);
  return collectCard(await roundAt(conn, key, env), shapes, env);
}

export async function collectFor(conn, key, query, account, env) {
  const owner = walletKey(account);
  if (!owner) throw new BadCall("Bad wallet address.");
  const shapes = shapesOf(query), r = await roundAt(conn, key, env);
  if (!isFinished(r.l)) throw new BadCall("This round has not settled yet. Come back after the bell.", 409);
  const [mint, ...positions] = await conn.getMultipleAccountsInfo([r.l.quoteMint, ...positionKeys(r.ladder, owner, shapes)]);
  if (!mint) throw new NotFound("unknown round");
  const held = shapes.filter((_, i) => positions[i]);
  if (!held.length) throw new BadCall("Nothing to collect: this wallet holds none of these calls.", 404);
  const [first, ...rest] = collectChunks({ ladder: r.ladder, l: r.l, tokenProgram: mint.owner, owner, held });
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const left = rest.flatMap((c) => c.shapes);
  return {
    type: "transaction",
    transaction: txBase64(collectTx(first, owner, blockhash)),
    message: left.length ? `Collects ${first.shapes.length} of ${held.length} calls.` : "Collects your call.",
    // One round's calls can need more than one tx: the rest is the next card.
    ...(left.length ? { links: { next: { type: "inline", action: collectCard(r, left, env) } } } : {}),
    stook: { ladder: r.ladder.toBase58(), collects: first.shapes.map(shapeKey), left: left.map(shapeKey), lastValidBlockHeight },
  };
}
