// A wallet's first call is on Stook: GET says whether it may have one, POST
// builds its call, pays for it and signs the server's half. The wallet signs
// the rest and the app sends it. Off until the SPONSOR_KEY secret is set.
//
// What one wallet can cost (devnet rents, 2026-12-04): the position's rent
// 0.00061 SOL, its token account's 0.00080, the collect money 0.00038, and
// under 0.00006 in fees, so under 0.002 devnet SOL, and test coins worth
// MAX_USD. Rent goes back to the wallet at collect, so all of that can be
// kept: once per wallet, 5 wallets per address and 200 per day (limits.mjs),
// so at most 0.01 SOL per address and 0.4 SOL per day. A wallet that never
// sends its tx costs nothing. At the old, higher rents it would be 0.005 SOL
// per wallet; MAX_RENT refuses anything above them.
import { AccountLayout, MintLayout } from "@solana/spl-token";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import { BadCall } from "./call.mjs";
import { COINS, coinOf, resolveRound } from "./round.mjs";
import { usdRate } from "./price.mjs";
import { LATE_SLIPPAGE_BPS, QUOTE_AHEAD_SECS, ataOf, parseShape, positionKeys, shapeKey, sponsoredTx, txBase64, walletKey } from "./build.mjs";

export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
/** The most a free call may cost; the app offers it up to MAX_USD, the rest is room for two price reads. */
export const MAX_USD = 5, USD_ROOM = 1.05;
const POSITION_SIZE = 110;
/** A position's rent may not be above this: no cluster has charged more. */
const MAX_RENT = 3_000_000;
/** What a wallet needs over its own rent floor to pay for a collect (about 10,000 lamports) a few times. */
export const COLLECT_FEES = 50_000;
/** Below this the sponsor cannot pay for a call and keep its own rent floor. */
export const MIN_SPONSOR = 2_500_000;
const HEALTH_MS = 30_000;

const no = (message, why, status = 409) => Object.assign(new BadCall(message, status), { why });
const off = () => no("Free first calls are off.", "off", 404);

/** A secret's keypair, or null; what is in a bad one is never in an error. */
export function keyFrom(text) {
  try { const k = JSON.parse(text); return Array.isArray(k) && k.length === 64 ? Keypair.fromSecretKey(Uint8Array.from(k)) : null; } catch { return null; }
}
const ORIGINS = new Set(["https://stookstreet.xyz", "https://www.stookstreet.xyz", "https://stooks.xyz", "https://www.stooks.xyz"]);
/** A browser names its page on every POST, so one with no name is not our app. */
export function ourOrigin(request, env) {
  const o = request.headers.get("origin") ?? "";
  return ORIGINS.has(o) || (env.ALLOW_LOCALHOST === "1" && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o));
}
export const sponsorOn = (env) => !!env.SPONSOR_KEY && !!env.SPONSOR_LIMITS;

/**
 * Who is asking, as a hash. Cloudflare's edge sets cf-connecting-ip and drops
 * a client's own; the site Worker hands the same request over its binding, so
 * it is the visitor's on both ways in. An IPv6 home has a whole /64, so that
 * counts as one; `groups` 3 is the wider /48. Null without an address: then no free call.
 */
export async function ipHash(request, env, day, groups = 4) {
  const ip = request.headers.get("cf-connecting-ip");
  if (!ip) return null;
  let who = ip;
  if (ip.includes(":") && !ip.includes(".")) {
    const [a, b] = ip.toLowerCase().split("%")[0].split("::"), head = a ? a.split(":") : [], tail = b ? b.split(":") : [];
    const full = b === undefined ? head : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail];
    who = full.slice(0, groups).map((x) => parseInt(x || "0", 16).toString(16)).join(":");
  }
  // Keyed with the secret and the day, so a row cannot be turned back into an address or followed.
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(`ip:${env.SPONSOR_KEY}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const h = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${day}:${who}`)));
  return [...h.slice(0, 16)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Reservations against the chain: landed ones become final, dead ones free. */
export async function reconcile(conn, limits, wallet, now) {
  const { rows } = await limits("open", { wallet, now });
  if (!rows.length) return;
  // The height first: a tx in its last block is then seen by the reads after.
  // Finalized, so the block it could have been in is history for every node.
  const height = await conn.getBlockHeight("finalized");
  const signed = rows.filter((r) => r.sig), seen = new Map();
  if (signed.length) (await conn.getSignatureStatuses(signed.map((r) => r.sig), { searchTransactionHistory: true })).value.forEach((s, i) => seen.set(signed[i].id, s));
  const dead = rows.filter((r) => !seen.get(r.id) && height > r.height);
  // A second look, in case a node has lost the signature: a position that was
  // not there before is a first call, whoever paid for it.
  const spots = dead.filter((r) => r.position);
  const made = spots.length ? await conn.getMultipleAccountsInfo(spots.map((r) => new PublicKey(r.position)), "finalized") : [];
  const held = new Set(spots.filter((_, i) => made[i]?.data.length).map((r) => r.id));
  for (const r of rows) {
    const st = seen.get(r.id)?.confirmationStatus;
    if (st === "confirmed" || st === "finalized") await limits("settle", { id: r.id, state: "landed" });
    else if (dead.includes(r)) await limits("settle", { id: r.id, state: held.has(r.id) ? "landed" : "released" });
  }
}

/** The RPC must be devnet's: asked once per RPC and isolate, and before anything is built. */
const devnet = new Set();
async function mustBeDevnet(conn) {
  if (devnet.has(conn.rpcEndpoint)) return;
  if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw no("Free first calls are on devnet only.", "cluster", 503);
  if (conn.rpcEndpoint) devnet.add(conn.rpcEndpoint);
}

/** The coins that take calls: CALL_COINS, or all of them when it is not set. */
const callCoins = (env) => { const on = String(env.CALL_COINS ?? "").toUpperCase().split(",").filter(Boolean); return on.length ? on : Object.keys(COINS); };

/** What a POST could pay for now: `funded` (the sponsor has SOL), the `coins` it takes, and those the `faucet` key can mint. */
const kept = new Map();
async function health(conn, env, now) {
  const sponsor = keyFrom(env.SPONSOR_KEY).publicKey, faucet = keyFrom(env.FAUCET_KEY)?.publicKey;
  const id = `${conn.rpcEndpoint}|${sponsor}|${faucet}`, hit = kept.get(id);
  if (conn.rpcEndpoint && hit && now - hit.at < HEALTH_MS) return hit.h;
  const list = callCoins(env).flatMap((k) => { try { return [coinOf(k, env)]; } catch { return []; } });
  const [purse, ...mints] = await conn.getMultipleAccountsInfo([sponsor, ...list.map((c) => c.mint)]);
  const mintable = (a) => { try { const m = MintLayout.decode(a.data.subarray(0, MintLayout.span)); return !!faucet && !!m.mintAuthorityOption && m.mintAuthority.equals(faucet); } catch { return false; } };
  const h = { funded: (purse?.lamports ?? 0) >= MIN_SPONSOR, coins: list.map((c) => c.key), faucet: list.filter((_, i) => mintable(mints[i])).map((c) => c.key) };
  kept.set(id, { at: now, h });
  return h;
}

/** GET: may this wallet have its first call free? `pending`: not now, its last try may still land. */
export async function sponsorState(conn, env, { wallet, ip, net, limits, now }) {
  if (!sponsorOn(env) || !keyFrom(env.SPONSOR_KEY)) return { on: false, eligible: false };
  const owner = walletKey(wallet);
  if (!owner || !ip) return { on: true, eligible: false, pending: false, maxUsd: MAX_USD };
  const t = Math.floor(now / 1000), ask = { wallet: owner.toBase58(), ip, net, now: t };
  let r = await limits("why", ask);
  // The same three a POST looks again at: dead tries may be all that holds the place.
  if (r && ["pending", "full", "ip"].includes(r.why)) { await reconcile(conn, limits, ask.wallet, t); r = await limits("why", ask); }
  if (r?.why === "used") return { on: true, eligible: false, pending: false, why: "used", maxUsd: MAX_USD };
  const h = await health(conn, env, now);
  return { on: true, eligible: !r && h.funded && h.faucet.length > 0, pending: r?.why === "pending", ...(r ? { why: r.why } : {}), maxUsd: MAX_USD, ...h };
}

/** The body of a POST, checked; throws BadCall. */
export function parseOrder(b) {
  const owner = walletKey(b?.account), shape = parseShape(b?.shape);
  if (!owner) throw new BadCall("Bad wallet address.");
  if (!shape) throw new BadCall("Bad call.");
  const num = (v) => (typeof v === "string" && /^[1-9]\d{0,18}$/.test(v) && BigInt(v) < 1n << 63n ? BigInt(v) : null);
  const shares = num(b.shares), limit = num(b.limit);
  if (shares === null || limit === null) throw new BadCall("Bad amount.");
  if (typeof b.coin !== "string" || typeof b.ladder !== "string") throw new BadCall("Bad round.");
  return { owner, shape, shares, limit, coin: b.coin, ladder: b.ladder };
}

/** POST: the wallet's first call, built here, paid and signed by the sponsor; the wallet's signature is the one left. */
export async function sponsorFor(conn, body, env, { ip, net, limits, now, get = fetch, resolve = resolveRound }) {
  if (!sponsorOn(env)) throw off();
  const sponsor = keyFrom(env.SPONSOR_KEY);
  if (!sponsor) throw off();
  const o = parseOrder(body);
  if (!ip) throw no("No address.", "ip", 403);
  if (!callCoins(env).includes(o.coin.toUpperCase())) throw no("No calls on that coin.", "coin", 404);
  const t = Math.floor(now / 1000), wallet = o.owner.toBase58();
  const order = [o.ladder, shapeKey(o.shape), o.shares, o.limit].join("|");
  const ask = { wallet, ip, net, order, now: t };
  const say = (r) => no(r.why === "pending" ? "Your last try is still open. Try again in two minutes." : r.why === "used" ? "This wallet has had its free call." : "No free calls left right now.", r.why, 409);

  // The cheap checks come before any work on the chain.
  let r = await limits("why", ask);
  if (r?.why === "same") return JSON.parse(r.answer);
  if (r && r.why !== "pending" && r.why !== "full" && r.why !== "ip") throw say(r);
  await mustBeDevnet(conn);
  await reconcile(conn, limits, wallet, t);
  if (r && (r = await limits("why", ask))) { if (r.why === "same") return JSON.parse(r.answer); throw say(r); }

  const rd = await resolve(conn, o.coin, env, now), l = rd.l;
  if (rd.phase !== "live" || !(l.b > 0n) || rd.ladder.toBase58() !== o.ladder) throw no("That round takes no calls.", "round");
  // Priced here, not as the caller says: no more than a few dollars, and no
  // limit above what this call could cost, so no more coins than it needs.
  const at = BigInt(t + QUOTE_AHEAD_SECS), feeBps = stook.feeBpsAt(l.feeBps, at, l.settlesAt), { transferFee } = rd.mint.report;
  let q = null;
  try { q = stook.quoteTrade({ curve: l.curve, b: stook.depthAt(l, at), feeBps, decimals: l.decimals }, o.shape, o.shares); } catch { /* refused below */ }
  if (!q || o.limit > stook.maxGrossFor(q.total, [transferFee], LATE_SLIPPAGE_BPS)) throw no("The price moved. Quote again.", "price");
  const rate = await usdRate(rd.coin.key, env, get);
  if (rate === null) throw no("No dollar price right now.", "price", 503);
  if ((Number(stook.grossFor(q.total, transferFee)) / 10 ** l.decimals) * rate > MAX_USD * USD_ROOM) throw no(`Free calls go up to $${MAX_USD}.`, "size");

  const tokenProgram = rd.mint.tokenProgram, [position] = positionKeys(rd.ladder, o.owner, [o.shape]);
  const [[ata, pos, mint, purse], rent, floor, { blockhash, lastValidBlockHeight }] = await Promise.all([
    conn.getMultipleAccountsInfo([ataOf(l.quoteMint, o.owner, tokenProgram), position, l.quoteMint, o.owner]),
    conn.getMinimumBalanceForRentExemption(POSITION_SIZE),
    conn.getMinimumBalanceForRentExemption(0),
    conn.getLatestBlockhash("confirmed"),
  ]);
  if (!(rent <= MAX_RENT) || !(floor <= rent)) throw no("No free calls right now.", "rent", 503);
  const held = ata ? AccountLayout.decode(ata.data.subarray(0, AccountLayout.span)).amount : 0n;
  const coins = held < o.limit ? o.limit - held : 0n;
  let faucet = null;
  if (coins > 0n) {
    faucet = keyFrom(env.FAUCET_KEY);
    const m = mint ? MintLayout.decode(mint.data.subarray(0, MintLayout.span)) : null;
    if (!faucet || !m?.mintAuthorityOption || !m.mintAuthority.equals(faucet.publicKey)) throw no("No test coins to give right now.", "coins", 503);
  }
  if (o.owner.equals(sponsor.publicKey) || (faucet && o.owner.equals(faucet.publicKey))) throw new BadCall("Bad wallet address.");
  const tx = sponsoredTx({
    ladder: rd.ladder, l, tokenProgram, owner: o.owner, shape: o.shape, shares: o.shares, limit: o.limit, blockhash,
    sponsor: sponsor.publicKey, faucet: faucet?.publicKey ?? null, coins,
    rent: pos?.data.length ? 0 : Math.max(0, rent - (pos?.lamports ?? 0)),
    tip: Math.max(0, floor + COLLECT_FEES - (purse?.lamports ?? 0)),
  });
  // Run unsigned first: a call that would fail is never signed, so it burns no fee.
  const sim = await conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" });
  if (sim.value.err) throw no("This call would not go through.", "simulation");

  const place = await limits("reserve", { ...ask, height: lastValidBlockHeight, position: pos?.data.length ? null : position.toBase58() });
  if (place.why === "same") return JSON.parse(place.answer);
  if (place.why) throw say(place);
  tx.partialSign(...(faucet && !faucet.publicKey.equals(sponsor.publicKey) ? [sponsor, faucet] : [sponsor]));
  const answer = { transaction: txBase64(tx), lastValidBlockHeight };
  // The fee payer's signature is the tx's id, so it can be looked up later without the wallet.
  const sig = base58(tx.signatures[0].signature);
  if (!(await limits("attach", { id: place.id, sig, answer: JSON.stringify(answer) })).ok) throw new Error("reservation lost");
  return answer;
}

// The only base58 web3.js gives out is a 32-byte key's; a signature is 64.
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes) {
  let n = 0n, out = "";
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  for (; n > 0n; n /= 58n) out = B58[Number(n % 58n)] + out;
  for (const b of bytes) { if (b) break; out = "1" + out; }
  return out;
}
