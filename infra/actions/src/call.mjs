// GET and POST /api/call/:SYM, in the Solana Actions shape. GET is the card,
// POST is the unsigned transaction for one call.
import { AccountLayout } from "@solana/spl-token";
import { stook } from "@sooth/sdk-solana";
import { resolveRound } from "./round.mjs";
import { livePrice, usdRate, site } from "./price.mjs";
import {
  BUTTONS, SURE, USD_AMOUNTS, COIN_AMOUNTS, DEFAULT_USD, DEFAULT_COINS, USD_MIN, USD_MAX, COIN_MAX, MAX_S,
  ataOf, callTx, floorOf, fromUsd, nearShape, priceText, quoteCall, rawPrice, shapeKey, txBase64, walletKey,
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

export async function cardFor(conn, sym, env, now = Date.now(), get = fetch) {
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
    message: `${r.coin.feed.symbol} near $${c.price}. Pays up to ${whole(quote.toWin)} ${r.coin.key} for ${whole(quote.pays)}.`,
    // Beside the spec: what the share page needs to send the tx and draw the call.
    stook: { ladder: r.ladder.toBase58(), shape: shapeKey(shape), shares: quote.shares.toString(), pays: quote.pays.toString(), limit: quote.limit.toString(), toWin: quote.toWin.toString(), decimals: dec, lastValidBlockHeight },
  };
}
