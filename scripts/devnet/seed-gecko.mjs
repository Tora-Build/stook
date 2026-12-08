#!/usr/bin/env node
// Start a new CoinGecko daily series warm (`series_seed`). A posted price can
// be written only eight days back, so a new daily series could never reach the
// twenty closes its warm-up needs; the authority seeds it once instead:
//
//   node seed-gecko.mjs post KNOTS   on the box, as the poster (KEYPAIR): posts
//                                    CoinGecko's price for the series' latest
//                                    close, by the keeper's rule and pool check
//   node seed-gecko.mjs seed KNOTS   as the protocol authority: the variance of
//                                    CoinGecko's last 30 daily closes, and the
//                                    latest close at the posted price
//
// ENV: RPC_URL (public devnet), KEYPAIR (~/.config/solana/id.json), MINT (the
// coin's devnet mint, else from apps/stook/.env.local), COINGECKO_API_KEY.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import { geckoPrices } from "../../infra/ladder-crank/src/gecko.mjs";

const IDS = { ZCAT: "zcash", SI: "nvidia-xstock", KNOTS: "stonk-3" };
const [cmd, sym] = process.argv.slice(2);
const id = IDS[sym];
if (!id || !["post", "seed"].includes(cmd)) { console.error("usage: node seed-gecko.mjs post|seed <ZCAT|SI|KNOTS>"); process.exit(1); }

const c = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR ?? `${homedir()}/.config/solana/id.json`, "utf8"))));
const mint = new PublicKey(process.env.MINT ?? JSON.parse(readFileSync(new URL("../../apps/stook/.env.local", import.meta.url), "utf8").match(/^VITE_DEVNET_MINTS=(.+)$/m)[1])[sym]);
const feedId = stook.postedFeedId(id), feedHex = Buffer.from(feedId).toString("hex");
const series = stook.deriveSeries(feedId, mint, 0);
const s = stook.decodeSeries((await c.getAccountInfo(series)).data);
const now = BigInt(Math.floor(Date.now() / 1000));
const index = stook.indexAtOrBefore(s, now), at = stook.closeOf(s, index);
const posted = stook.derivePostedPrice(feedId, at);
console.log(`${sym} series ${series.toBase58()}, latest close ${new Date(Number(at) * 1000).toISOString()}`);
if (stook.warmedUp(s)) { console.log("already warm"); process.exit(0); }

if (cmd === "post") {
  const { parsed, vaas } = await geckoPrices(c).price(feedHex, String(at));
  if (!parsed) throw new Error("CoinGecko has no price for that close yet; try again in a few minutes");
  if (vaas.posted.exists) console.log("already posted:", parsed.price.price);
  else {
    const sig = await sendAndConfirmTransaction(c, new Transaction().add(...stook.withHeap([stook.postPriceIx({ poster: payer.publicKey, feedId, at, price: vaas.posted.price })])), [payer]);
    console.log("posted", parsed.price.price, "(1e-8 USD)", sig);
  }
} else {
  if (!(await c.getAccountInfo(posted))) throw new Error("no posted price for the latest close: run `post` on the box first");
  // CoinGecko's hourly points over 32 days; each close is the first point at
  // or within the hour after it, as the risk panel reads them.
  const base = process.env.COINGECKO_API_KEY ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
  const to = Number(at) + 3600, from = to - 32 * 86_400;
  const r = await fetch(`${base}/coins/${id}/market_chart/range?vs_currency=usd&from=${from}&to=${to}`, { headers: process.env.COINGECKO_API_KEY ? { "x-cg-pro-api-key": process.env.COINGECKO_API_KEY } : {} });
  const pts = ((await r.json()).prices ?? []).map(([ms, p]) => [ms / 1000, p]);
  const closes = [];
  for (let i = index - 30; i <= index; i++) {
    const t = Number(stook.closeOf(s, i)), hit = pts.find(([u]) => u >= t && u <= t + 3600);
    if (hit) closes.push(hit[1]);
  }
  if (closes.length < 21) throw new Error(`only ${closes.length} closes found on CoinGecko`);
  const varWad = stook.varianceFromCloses(closes);
  console.log(`${closes.length} CoinGecko closes: daily move ${(Math.sqrt(Number(varWad) / 1e18) * 100).toFixed(2)}%`);
  const sig = await sendAndConfirmTransaction(c, new Transaction().add(...stook.withHeap([stook.seriesSeedIx(payer.publicKey, series, posted, posted, varWad)])), [payer]);
  const after = stook.decodeSeries((await c.getAccountInfo(series)).data);
  console.log("seeded", sig, `warm: ${stook.warmedUp(after)}, ${after.observations} closes, last ${after.lastPrice}`);
}
