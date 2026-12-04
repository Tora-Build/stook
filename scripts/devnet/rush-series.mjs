#!/usr/bin/env node
// Box Rush: make the 15-minute ZCAT series (protocol authority). Its feed is
// CoinGecko's zcash price. The keeper makes and funds its rounds when the
// series key is in RUSH_SERIES (infra/ladder-crank).
//
//   node rush-series.mjs          dry run: print the series key and what it would send
//   node rush-series.mjs --send   send the create transaction
//
// A new series has learned nothing. The keeper backfills its last closes from
// CoinGecko (series_observe). Rounds start once it has learned twenty.
//
// ENV: DEVNET_MINTS ({"ZCAT": "<mint>", ...}; else the VITE_DEVNET_MINTS line
//      of apps/stook/.env.local), RPC_URL (default public devnet),
//      KEYPAIR (default ~/.config/solana/id.json)

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";

const COIN = "ZCAT", GECKO_ID = "zcash", PERIOD_SECS = 900;
const send = process.argv.includes("--send");

function devnetMints() {
  if (process.env.DEVNET_MINTS) return JSON.parse(process.env.DEVNET_MINTS);
  try {
    const env = readFileSync(new URL("../../apps/stook/.env.local", import.meta.url), "utf8");
    return JSON.parse(env.match(/^VITE_DEVNET_MINTS=(.+)$/m)?.[1] ?? "{}");
  } catch {
    return {};
  }
}

const mintText = devnetMints()[COIN];
if (!mintText) {
  console.error(`no ${COIN} mint: set DEVNET_MINTS='{"${COIN}":"<mint>"}'`);
  process.exit(2);
}
const mint = new PublicKey(mintText);
const feedId = stook.postedFeedId(GECKO_ID);
const series = stook.deriveSeries(feedId, mint, PERIOD_SECS);
const c = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", { commitment: "confirmed", wsEndpoint: process.env.WS_URL ?? "wss://api.devnet.solana.com/" });

console.log(`${COIN} 15-minute series ${series.toBase58()}`);
console.log(`  feed coingecko:${GECKO_ID}, mint ${mint.toBase58()}, period ${PERIOD_SECS}s, closes on the UTC quarter hour`);

const info = await c.getAccountInfo(series);
if (info) {
  const s = stook.decodeSeries(info.data);
  console.log(`  exists: ${s.observations}/${stook.WARMUP_OBSERVATIONS} closes learned${s.active ? "" : ", PAUSED"}`);
  console.log(`  keeper env: RUSH_SERIES=${series.toBase58()}`);
  process.exit(0);
}
if (!(await c.getAccountInfo(mint))) {
  console.error(`  the mint ${mint.toBase58()} is not on this cluster`);
  process.exit(2);
}

const keypair = process.env.KEYPAIR ?? `${homedir()}/.config/solana/id.json`;
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keypair, "utf8"))));
const ix = stook.createSeriesIx({ authority: payer.publicKey, feedId, quoteMint: mint, periodSecs: PERIOD_SECS, closeSecs: 0, clock: stook.CLOCK_UTC });
if (!send) {
  console.log(`  dry run: would send series_create, signed by ${payer.publicKey.toBase58()} (the protocol authority). Add --send to send.`);
  process.exit(0);
}
const sig = await sendAndConfirmTransaction(c, new Transaction().add(...stook.withHeap([ix])), [payer]);
console.log(`  created; the keeper now learns its past closes. ${sig}`);
console.log(`  keeper env: RUSH_SERIES=${series.toBase58()}`);
