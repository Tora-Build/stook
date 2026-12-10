#!/usr/bin/env node
// A second (or any) table for The Cone: make a coin's 15-minute series, then
// its shared pot, funded once. Dry run by default: it prints each step and
// what it costs in SOL and tokens, and sends nothing.
//
//   node cone-series-setup.mjs                          SI (Super Inu on NVDAx), 100,000 SI pot: plan only
//   node cone-series-setup.mjs --coin SI --amount 50000 another amount (whole tokens)
//   node cone-series-setup.mjs --send                   send the steps this wallet may sign
//
// Steps, each skipped when already done:
//   1. series_create: feed coingecko:<id>, period 900 s, UTC clock. The
//      protocol authority signs it. Another wallet skips it and says so.
//   2. house_create: the pot of that series. Anyone may make it.
//   3. house_deposit of --amount from the wallet, while the pot is idle.
// One run with the authority key does all three. Or: step 1 with the
// authority key, then steps 2 and 3 with the keeper's key on the box.
//
// On the box (no node_modules): bash scripts/devnet/bundle.sh on the Mac, ship
// the bundle, then
//   KEYPAIR=~/.config/solana/keeper.json DEVNET_MINTS='{"SI":"<mint>"}' node cone-series-setup.bundle.mjs
//
// ENV: DEVNET_MINTS ({"SI": "<mint>", ...}; else the VITE_DEVNET_MINTS line of
//      apps/stook/.env.local, else ~/sim/sim.env), RPC_URL (default public
//      devnet), KEYPAIR (default ~/.config/solana/id.json)

import { stook } from "@sooth/sdk-solana";
import { argOf, coinArg, coneContext, connect, loadPayer, potNow, potPlan, run, sendSteps, seriesPlan, sol } from "./cone.mjs";

await run(async () => {
  const args = process.argv.slice(2);
  const send = args.includes("--send");
  const { coin, geckoId } = coinArg(args, "SI");
  const amountWhole = Number(argOf(args, "--amount", "100000"));
  if (!(amountWhole >= 1)) throw new Error(`--amount must be at least 1 whole ${coin}`);

  const c = connect();
  const payer = loadPayer();
  const x = await coneContext(c, coin, geckoId);
  console.log(`${coin} 15-minute table: series ${x.series.toBase58()}`);
  console.log(`  payer ${payer.publicKey.toBase58()}, SOL ${sol(await c.getBalance(payer.publicKey))}`);

  const one = await seriesPlan(c, payer, x);
  one.lines.forEach((l, i) => console.log(`  ${i ? "  " : "1. "}${l}`));
  const seriesReady = !!x.s || !!one.step;
  const pot = await potPlan(c, payer, x, amountWhole, { seriesReady });
  let n = 2;
  for (const l of pot.lines) console.log(/^(house_create|house_deposit)/.test(l) ? `  ${n++}. ${l}` : `  ${l}`);

  const steps = [...(one.step ? [one.step] : []), ...pot.steps];
  const lamports = one.lamports + pot.lamports;
  console.log(`\n  Cost of what this run would send: ${sol(lamports)} SOL, ${steps.some((s) => s.what === "house_deposit") ? x.fmt(pot.gross) : "0"} ${coin}.`);
  const perRound = (await c.getMinimumBalanceForRentExemption(stook.LADDER_SIZE)) + (await c.getMinimumBalanceForRentExemption(stook.TRANCHE_SIZE));
  console.log(`  Running cost after: each pot round locks ${sol(perRound)} SOL of rent until the keeper closes it (rent back), up to 8 live at once, plus a few fees.`);
  console.log("\n  Then:");
  console.log(`   - keeper (~/stook.env): add ${x.series.toBase58()} to RUSH_SERIES (comma list); RUSH_HOUSE=1 as now.`);
  if (coin === "SI") console.log("   - keeper: RUSH_HOURS_SI=09:30-16:00 (rounds only in US market hours).");
  console.log(`   - odds bot: add it to ODDS_SERIES; its wallet needs ${coin} (ODDS_MAX_DAY a day; 1,000 is plenty at 200).`);
  const anchor = { ZCAT: "ZEC", SI: "NVDAx", WIF: "WIF" }[coin] ?? coin;
  // ZCAT's series is derived from its mint by the app, so the list needs no address for it.
  const tables = coin === "ZCAT" ? [{ sym: "ZCAT", anchor: "ZEC" }] : [{ sym: "ZCAT", anchor: "ZEC" }, { sym: coin, series: x.series.toBase58(), anchor }];
  console.log(`   - app build: VITE_CONE_SERIES='${JSON.stringify(tables)}' (JSON list, ZCAT first; the Cone and Earn pages both read it).`);
  console.log("   - restart: sudo systemctl restart stook-keeper (the ledger and the bell need nothing).");

  if (one.blocked && !x.s) console.log(`\n  Step 1 needs the authority: ${one.blocked}`);
  if (!send) {
    console.log(`\n  plan only: would send ${steps.map((s) => s.what).join(", ") || "nothing"}. Add --send to send.`);
    return;
  }
  if (!steps.length) { console.log("\n  nothing to send."); return; }
  if (one.step) {
    await sendSteps(c, payer, [one.step]);
    // The pot's steps were planned for a series that now exists.
    const again = await potPlan(c, payer, await coneContext(c, coin, geckoId), amountWhole);
    await sendSteps(c, payer, again.steps);
  } else {
    await sendSteps(c, payer, pot.steps);
  }
  const now = await potNow(c, x);
  if (now) console.log(`  ${now}`);
  const s = await c.getAccountInfo(x.series);
  if (s) console.log(`  series: ${stook.decodeSeries(s.data).observations}/${stook.WARMUP_OBSERVATIONS} closes learned.`);
});
