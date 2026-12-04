#!/usr/bin/env node
// The Cone: make a coin's 15-minute series (protocol authority). Its feed is
// the coin's CoinGecko price (ZCAT: zcash, SI: nvidia-xstock). The keeper makes
// and funds its rounds when the series key is in RUSH_SERIES (infra/ladder-crank).
// cone-series-setup.mjs does this and the pot in one run.
//
//   node rush-series.mjs                    dry run, ZCAT: print the series key and what it would send
//   node rush-series.mjs --coin SI          the same for SI
//   node rush-series.mjs [--coin SI] --send send the create transaction
//
// A new series has learned nothing. The keeper backfills its last closes from
// CoinGecko (series_observe). Rounds start once it has learned twenty.
//
// Bundle-friendly (scripts/devnet/bundle.sh): on the box, node rush-series.bundle.mjs.
//
// ENV: DEVNET_MINTS ({"ZCAT": "<mint>", ...}; else the VITE_DEVNET_MINTS line
//      of apps/stook/.env.local, else ~/sim/sim.env), RPC_URL (default public
//      devnet), KEYPAIR (default ~/.config/solana/id.json)

import { coinArg, coneContext, connect, loadPayer, run, sendSteps, seriesPlan, sol } from "./cone.mjs";

await run(async () => {
  const args = process.argv.slice(2);
  const send = args.includes("--send");
  const { coin, geckoId } = coinArg(args, "ZCAT");
  const c = connect();
  const payer = loadPayer();
  const x = await coneContext(c, coin, geckoId);
  console.log(`${coin} 15-minute series ${x.series.toBase58()}`);
  const plan = await seriesPlan(c, payer, x);
  for (const l of plan.lines) console.log(`  ${l}`);
  console.log(`  keeper env: RUSH_SERIES=<the others>,${x.series.toBase58()}`);
  if (x.s) return;
  if (plan.blocked) process.exit(2);
  if (!send) {
    console.log(`  dry run: would send series_create (${sol(plan.lamports)} SOL), signed by ${payer.publicKey.toBase58()} (the protocol authority). Add --send to send.`);
    return;
  }
  await sendSteps(c, payer, [plan.step]);
  console.log("  created; the keeper now learns its past closes.");
});
