#!/usr/bin/env node
// The Cone's shared pot: make the 15-minute ZCAT series' house and fund it
// once, so its rounds are funded from one pot (house_start, 1% a round) and
// ZCAT's transfer fee is paid once, on this deposit, not on every round.
//
//   node cone-house-setup.mjs                    plan only: print what it would send, send nothing
//   node cone-house-setup.mjs --amount 100000    the same, for another amount (whole ZCAT)
//   node cone-house-setup.mjs --send             send it (the owner runs this, nobody else)
//   node cone-house-setup.mjs --rearm [--send]   lift a drawdown pause: the value per share
//                                                now becomes the peak (protocol authority)
//
// Steps, each skipped when already done:
//   1. house_create for the series (the payer pays about 0.0050 SOL of rent)
//   2. house_deposit of --amount ZCAT from the payer's wallet, while the pot
//      is idle, so the shares are minted at once. The wallet sends a little
//      more than the amount: the coin's transfer fee comes on top.
// Then set RUSH_HOUSE=1 for the keeper and restart it.
//
// It prints addresses and amounts only, never key material.
//
// ENV: DEVNET_MINTS ({"ZCAT": "<mint>", ...}; else the VITE_DEVNET_MINTS line
//      of apps/stook/.env.local), RPC_URL (default public devnet),
//      KEYPAIR (default ~/.config/solana/id.json: the keeper's wallet)

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { stook } from "@sooth/sdk-solana";

const COIN = "ZCAT", GECKO_ID = "zcash", PERIOD_SECS = 900;
const args = process.argv.slice(2);
const send = args.includes("--send");
const amountArg = args.includes("--amount") ? args[args.indexOf("--amount") + 1] : "100000";
const amountWhole = Number(amountArg);
if (!(amountWhole >= 1)) { console.error(`--amount must be at least 1 whole ${COIN}`); process.exit(2); }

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
if (!mintText) { console.error(`no ${COIN} mint: set DEVNET_MINTS='{"${COIN}":"<mint>"}'`); process.exit(2); }
const mint = new PublicKey(mintText);
const series = stook.deriveSeries(stook.postedFeedId(GECKO_ID), mint, PERIOD_SECS);
const house = stook.deriveHouse(series);
const c = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", { commitment: "confirmed", wsEndpoint: process.env.WS_URL ?? "wss://api.devnet.solana.com/" });
const keypair = process.env.KEYPAIR ?? `${homedir()}/.config/solana/id.json`;
// Only the public key is ever printed.
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keypair, "utf8"))));
const sol = (l) => (Number(l) / 1e9).toFixed(4);

const [seriesInfo, mintInfo, houseInfo] = await Promise.all([c.getAccountInfo(series), c.getAccountInfo(mint), c.getAccountInfo(house)]);
if (!seriesInfo) { console.error(`no ${COIN} 15-minute series at ${series.toBase58()}: run rush-series.mjs first`); process.exit(2); }
if (!mintInfo) { console.error(`the mint ${mint.toBase58()} is not on this cluster`); process.exit(2); }
const s = stook.decodeSeries(seriesInfo.data);
if (!stook.isMultiSeries(s)) { console.error("this series is longer than 15 minutes: its house would not be a pot"); process.exit(2); }
const tokenProgram = mintInfo.owner, decimals = mintInfo.data[44];
const epoch = BigInt((await c.getEpochInfo()).epoch);
const report = stook.classifyMint(new Uint8Array(mintInfo.data), epoch);
const trusted = !!(await c.getAccountInfo(stook.deriveMintApproval(mint)));
const net = BigInt(Math.round(amountWhole)) * 10n ** BigInt(decimals);
const gross = stook.maxGrossFor(net, [report.transferFee], 0n);
const fmt = (v) => (Number(v) / 10 ** decimals).toLocaleString("en-US", { maximumFractionDigits: 2 });

console.log(`${COIN} pot for the 15-minute series ${series.toBase58()}`);
console.log(`  house ${house.toBase58()}, vault ${stook.deriveHouseVault(house).toBase58()}`);
console.log(`  payer ${payer.publicKey.toBase58()}, SOL ${sol(await c.getBalance(payer.publicKey))}`);

const steps = [];
const h = houseInfo ? stook.decodeHouse(houseInfo.data) : null;
if (args.includes("--rearm")) {
  if (!h) { console.error("  no pot yet: nothing to rearm"); process.exit(2); }
  const price = stook.houseSharePrice(h);
  const off = h.peakPrice > 0n ? Number(((price - h.peakPrice) * 10_000n) / h.peakPrice) / 100 : 0;
  console.log(`  value per share is ${off.toFixed(1)}% from its peak${stook.drawnDown(price, h.peakPrice) ? ": PAUSED" : ""}. Rearm makes the value of now the new peak.`);
  if (!send) { console.log("\n  plan only: would send house_rearm, signed by the payer (it must be the protocol authority). Add --send to send."); process.exit(0); }
  const sig = await sendAndConfirmTransaction(c, new Transaction().add(...stook.withHeap([stook.houseRearmIx({ house, series }, payer.publicKey)], 60_000)), [payer]);
  console.log(`  sent house_rearm: ${sig}`);
  process.exit(0);
}
if (!h) {
  console.log("  1. house_create: not made yet. Rent about 0.0050 SOL (house and its vault), paid by the payer.");
  steps.push({ what: "house_create", ix: stook.createHouseIx({ payer: payer.publicKey, series, quoteMint: mint, tokenProgram, issuerTrusted: trusted }) });
} else {
  console.log(`  1. house_create: done. Pot value ${fmt(h.assets + h.inRound)} ${COIN}, ${h.liveRounds} live rounds, ${fmt(h.pendingDeposits)} queued.`);
}

const ata = getAssociatedTokenAddressSync(mint, payer.publicKey, false, tokenProgram);
const ataInfo = await c.getAccountInfo(ata);
const held = ataInfo ? Buffer.from(ataInfo.data).readBigUInt64LE(64) : 0n;
const idle = !h || (!h.round && h.liveRounds === 0);
console.log(`  2. house_deposit: ${fmt(net)} ${COIN} into the pot. The wallet sends ${fmt(gross)} (the coin's fee on top: ${fmt(gross - net)}).`);
console.log(`     The wallet holds ${fmt(held)} ${COIN}. Each round then takes 1% of the pot: ${fmt(net / 100n)} ${COIN} at the start.`);
if (held < gross) {
  console.log(`     NOT ENOUGH ${COIN}: short by ${fmt(gross - held)}. Fund the wallet or pass a smaller --amount.`);
} else if (!idle) {
  console.log("     The pot has live rounds: a deposit now would wait for the daily drain. Run this when it is idle.");
} else {
  const stake = await c.getAccountInfo(stook.deriveHouseStake(house, payer.publicKey));
  const ep = h ? stook.epochFor(house, h, stake ? stook.decodeHouseStake(stake.data) : null) : undefined;
  steps.push({ what: "house_deposit", ix: stook.houseDepositIx({ house, quoteMint: mint, tokenProgram }, payer.publicKey, ata, net, ep, gross) });
  if (!stake) console.log("     The first deposit also makes the payer's stake account (rent about 0.0019 SOL).");
}
console.log("  3. keeper env: RUSH_HOUSE=1 (with RUSH_SERIES as now), then restart the keeper.");

if (!send) {
  console.log(`\n  plan only: would send ${steps.map((x) => x.what).join(", ") || "nothing"}. Add --send to send.`);
  process.exit(0);
}
for (const step of steps) {
  const sig = await sendAndConfirmTransaction(c, new Transaction().add(...stook.withHeap([step.ix], 200_000)), [payer]);
  console.log(`  sent ${step.what}: ${sig}`);
}
const after = await c.getAccountInfo(house);
if (after) {
  const x = stook.decodeHouse(after.data);
  console.log(`  pot now: ${fmt(x.assets + x.inRound)} ${COIN}, ${x.totalShares} shares.`);
}
