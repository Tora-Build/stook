#!/usr/bin/env node
// The Cone's shared pot: make a 15-minute series' house and fund it once, so
// its rounds are funded from one pot (house_start, 1% a round) and the coin's
// transfer fee is paid once, on this deposit, not on every round.
// cone-series-setup.mjs makes the series and the pot in one run.
//
//   node cone-house-setup.mjs                    plan only, ZCAT: print what it would send, send nothing
//   node cone-house-setup.mjs --coin SI          the same for SI
//   node cone-house-setup.mjs --amount 100000    another amount (whole tokens)
//   node cone-house-setup.mjs --send             send it (the owner runs this, nobody else)
//   node cone-house-setup.mjs --rearm [--send]   lift a drawdown pause: the value per share
//                                                now becomes the peak (protocol authority)
//
// Steps, each skipped when already done:
//   1. house_create for the series (the payer pays the rent of the pot and its vault)
//   2. house_deposit of --amount from the payer's wallet, while the pot is
//      idle, so the shares are minted at once. The wallet sends a little
//      more than the amount: the coin's transfer fee comes on top.
// Then set RUSH_HOUSE=1 for the keeper and restart it.
//
// Bundle-friendly (scripts/devnet/bundle.sh): on the box, node cone-house-setup.bundle.mjs.
// It prints addresses and amounts only, never key material.
//
// ENV: DEVNET_MINTS ({"ZCAT": "<mint>", ...}; else the VITE_DEVNET_MINTS line
//      of apps/stook/.env.local, else ~/sim/sim.env), RPC_URL (default public
//      devnet), KEYPAIR (default ~/.config/solana/id.json: the keeper's wallet)

import { Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import { argOf, coinArg, coneContext, connect, loadPayer, potNow, potPlan, run, sendSteps, sol } from "./cone.mjs";

await run(async () => {
  const args = process.argv.slice(2);
  const send = args.includes("--send");
  const { coin, geckoId } = coinArg(args, "ZCAT");
  const amountWhole = Number(argOf(args, "--amount", "100000"));
  if (!(amountWhole >= 1)) throw new Error(`--amount must be at least 1 whole ${coin}`);

  const c = connect();
  const payer = loadPayer();
  const x = await coneContext(c, coin, geckoId);
  if (!x.s) throw new Error(`no ${coin} 15-minute series at ${x.series.toBase58()}: run rush-series.mjs --coin ${coin} first`);

  console.log(`${coin} pot for the 15-minute series ${x.series.toBase58()}`);
  console.log(`  house ${x.house.toBase58()}, vault ${stook.deriveHouseVault(x.house).toBase58()}`);
  console.log(`  payer ${payer.publicKey.toBase58()}, SOL ${sol(await c.getBalance(payer.publicKey))}`);

  if (args.includes("--rearm")) {
    if (!x.h) throw new Error("  no pot yet: nothing to rearm");
    const price = stook.houseSharePrice(x.h);
    const off = x.h.peakPrice > 0n ? Number(((price - x.h.peakPrice) * 10_000n) / x.h.peakPrice) / 100 : 0;
    console.log(`  value per share is ${off.toFixed(1)}% from its peak${stook.drawnDown(price, x.h.peakPrice) ? ": PAUSED" : ""}. Rearm makes the value of now the new peak.`);
    if (!send) { console.log("\n  plan only: would send house_rearm, signed by the payer (it must be the protocol authority). Add --send to send."); return; }
    const sig = await sendAndConfirmTransaction(c, new Transaction().add(...stook.withHeap([stook.houseRearmIx({ house: x.house, series: x.series }, payer.publicKey)], 60_000)), [payer]);
    console.log(`  sent house_rearm: ${sig}`);
    return;
  }

  const plan = await potPlan(c, payer, x, amountWhole);
  let n = 1;
  for (const l of plan.lines) console.log(/^(house_create|house_deposit)/.test(l) ? `  ${n++}. ${l}` : `  ${l}`);
  console.log(`  ${n}. keeper env: RUSH_HOUSE=1 (with this series in RUSH_SERIES), then restart the keeper.`);
  console.log(`\n  Cost of what this run would send: ${sol(plan.lamports)} SOL, ${plan.steps.some((s) => s.what === "house_deposit") ? x.fmt(plan.gross) : "0"} ${coin}.`);
  if (!send) {
    console.log(`\n  plan only: would send ${plan.steps.map((s) => s.what).join(", ") || "nothing"}. Add --send to send.`);
    return;
  }
  await sendSteps(c, payer, plan.steps);
  const now = await potNow(c, x);
  if (now) console.log(`  ${now}`);
});
