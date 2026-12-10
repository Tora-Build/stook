// Shared parts of The Cone's devnet scripts (rush-series.mjs,
// cone-house-setup.mjs, cone-series-setup.mjs): which coin, its mint, its
// 15-minute series, its pot, and what each step costs.
//
// Bundle-friendly: no file is read beside the script except as a fallback,
// so the esbuild bundle (scripts/devnet/bundle.sh) runs on the box with no
// node_modules. Mints come from DEVNET_MINTS, the key from KEYPAIR.
//
// It prints addresses and amounts only, never key material.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { stook } from "@sooth/sdk-solana";

/** The Cone's tables: coin symbol → its CoinGecko id (the feed `coingecko:<id>`). */
export const CONE_COINS = { ZCAT: "zcash", SI: "nvidia-xstock" , WIF: "dogwifcoin" };
export const PERIOD_SECS = 900;
// Account sizes (programs-core state/house.rs: House::SPACE, HouseStake::SPACE).
export const HOUSE_SPACE = 278, STAKE_SPACE = 145;
// A token account: 165 bytes, a little more for a Token-2022 coin's extensions.
const vaultSpace = (tokenProgram) => (tokenProgram.equals(TOKEN_2022_PROGRAM_ID) ? 178 : 165);
/** One signature, no priority fee (withHeap sets none here). */
export const TX_FEE = 5_000;

export const sol = (l) => (Number(l) / 1e9).toFixed(6);

/** `--name value` from argv, or the default. */
export const argOf = (args, name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);

/** {symbol: mint}: DEVNET_MINTS, else the app's .env.local (on a Mac), else the sim's env (on the box). */
export function devnetMints() {
  const parse = (v) => { try { const j = JSON.parse(v); return j && typeof j === "object" ? j : null; } catch { return null; } };
  if (process.env.DEVNET_MINTS) {
    const j = parse(process.env.DEVNET_MINTS);
    if (!j) throw new Error("DEVNET_MINTS is not JSON");
    return j;
  }
  const lineOf = (path, re) => { try { return readFileSync(path, "utf8").match(re)?.[1] ?? null; } catch { return null; } };
  const app = lineOf(new URL("../../apps/stook/.env.local", import.meta.url), /^VITE_DEVNET_MINTS=(.+)$/m);
  if (app) return parse(app) ?? {};
  const sim = lineOf(join(homedir(), "sim", "sim.env"), /^\s*(?:export\s+)?DEVNET_MINTS=(.+)$/m);
  return sim ? parse(sim.trim().replace(/^'(.*)'$/, "$1")) ?? {} : {};
}

/** The coin from `--coin` (default `dflt`), checked against the tables. */
export function coinArg(args, dflt) {
  const coin = String(argOf(args, "--coin", dflt)).toUpperCase();
  if (!CONE_COINS[coin]) throw new Error(`--coin must be one of ${Object.keys(CONE_COINS).join(", ")}`);
  return { coin, geckoId: CONE_COINS[coin] };
}

export const connect = () =>
  new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", { commitment: "confirmed", wsEndpoint: process.env.WS_URL ?? "wss://api.devnet.solana.com/" });

/** The wallet from KEYPAIR (default ~/.config/solana/id.json). Only its public key is ever printed. */
export function loadPayer() {
  const path = process.env.KEYPAIR ?? `${homedir()}/.config/solana/id.json`;
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
}

/**
 * Everything about one coin's 15-minute table that does not need a send:
 * its mint and token program, its series and pot addresses, the coin's
 * transfer fee, and the protocol authority (who may make a series).
 */
export async function coneContext(c, coin, geckoId) {
  const mintText = devnetMints()[coin];
  if (!mintText) throw new Error(`no ${coin} mint: set DEVNET_MINTS='{"${coin}":"<mint>"}'`);
  const mint = new PublicKey(mintText);
  const feedId = stook.postedFeedId(geckoId);
  const series = stook.deriveSeries(feedId, mint, PERIOD_SECS);
  const house = stook.deriveHouse(series);
  const [mintInfo, seriesInfo, houseInfo, configInfo] = await Promise.all([
    c.getAccountInfo(mint), c.getAccountInfo(series), c.getAccountInfo(house), c.getAccountInfo(stook.deriveProtocolConfig()),
  ]);
  if (!mintInfo) throw new Error(`the ${coin} mint ${mint.toBase58()} is not on this cluster`);
  const tokenProgram = mintInfo.owner, decimals = mintInfo.data[44];
  const epoch = BigInt((await c.getEpochInfo()).epoch);
  const report = stook.classifyMint(new Uint8Array(mintInfo.data), epoch);
  const trusted = !!(await c.getAccountInfo(stook.deriveMintApproval(mint)));
  const fmt = (v) => (Number(v) / 10 ** decimals).toLocaleString("en-US", { maximumFractionDigits: 2 });
  return {
    coin, geckoId, mint, feedId, series, house, tokenProgram, decimals, report, trusted, fmt,
    s: seriesInfo ? stook.decodeSeries(seriesInfo.data) : null,
    h: houseInfo ? stook.decodeHouse(houseInfo.data) : null,
    authority: configInfo ? stook.decodeProtocolConfig(configInfo.data).authority : null,
  };
}

const rent = (c, size) => c.getMinimumBalanceForRentExemption(size);

/** Step 1: the series (series_create, protocol authority). { step?, lamports, lines, blocked } */
export async function seriesPlan(c, payer, x) {
  const lines = [];
  if (x.s) {
    lines.push(`series_create: done. ${x.s.observations}/${stook.WARMUP_OBSERVATIONS} closes learned${x.s.active ? "" : ", PAUSED"}.`);
    return { lines, lamports: 0, blocked: null };
  }
  const lamports = (await rent(c, stook.SERIES_SIZE)) + TX_FEE;
  lines.push(`series_create: not made yet. Rent ${sol(lamports - TX_FEE)} SOL and a fee of ${sol(TX_FEE)} SOL.`);
  lines.push(`   feed coingecko:${x.geckoId}, mint ${x.mint.toBase58()}, period ${PERIOD_SECS}s, closes on the UTC quarter hour.`);
  lines.push("   The keeper then backfills its last closes from CoinGecko; rounds start once it has learned twenty.");
  let blocked = null;
  if (x.authority && !x.authority.equals(payer.publicKey)) {
    blocked = `series_create must be signed by the protocol authority ${x.authority.toBase58()}, not ${payer.publicKey.toBase58()}. Run this step with KEYPAIR set to that key.`;
    lines.push(`   ${blocked}`);
  }
  const ix = stook.createSeriesIx({ authority: payer.publicKey, feedId: x.feedId, quoteMint: x.mint, periodSecs: PERIOD_SECS, closeSecs: 0, clock: stook.CLOCK_UTC });
  return { step: blocked ? null : { what: "series_create", ix }, lamports: blocked ? 0 : lamports, lines, blocked };
}

/**
 * Steps 2 and 3: the pot (house_create, anyone) and its first deposit
 * (house_deposit of `amountWhole` from the wallet, while the pot is idle).
 * `seriesReady`: the series exists, or step 1 sends first in this run.
 * { steps, lamports, gross, net, held, short, lines }
 */
export async function potPlan(c, payer, x, amountWhole, { seriesReady = !!x.s } = {}) {
  const lines = [], steps = [];
  let lamports = 0;
  if (x.s && !stook.isMultiSeries(x.s)) throw new Error("this series is longer than 15 minutes: its house would not be a pot");
  const vault = stook.deriveHouseVault(x.house);
  if (!x.h) {
    const r = (await rent(c, HOUSE_SPACE)) + (await rent(c, vaultSpace(x.tokenProgram)));
    lamports += r + TX_FEE;
    lines.push(`house_create: not made yet. Rent ${sol(r)} SOL (pot and its vault) and a fee of ${sol(TX_FEE)} SOL.`);
    lines.push(`   pot ${x.house.toBase58()}, vault ${vault.toBase58()}`);
    if (seriesReady) steps.push({ what: "house_create", ix: stook.createHouseIx({ payer: payer.publicKey, series: x.series, quoteMint: x.mint, tokenProgram: x.tokenProgram, issuerTrusted: x.trusted }) });
    else lines.push("   Waits for the series: it cannot be made before it.");
  } else {
    lines.push(`house_create: done. Pot value ${x.fmt(x.h.assets + x.h.inRound)} ${x.coin}, ${x.h.liveRounds} live rounds, ${x.fmt(x.h.pendingDeposits)} queued.`);
  }

  const net = BigInt(Math.round(amountWhole)) * 10n ** BigInt(x.decimals);
  const gross = stook.maxGrossFor(net, [x.report.transferFee], 0n);
  const ata = getAssociatedTokenAddressSync(x.mint, payer.publicKey, false, x.tokenProgram);
  const ataInfo = await c.getAccountInfo(ata);
  const held = ataInfo ? Buffer.from(ataInfo.data).readBigUInt64LE(64) : 0n;
  const idle = !x.h || (!x.h.round && x.h.liveRounds === 0);
  lines.push(`house_deposit: ${x.fmt(net)} ${x.coin} into the pot. The wallet sends ${x.fmt(gross)} (the coin's transfer fee on top: ${x.fmt(gross - net)}).`);
  lines.push(`   The wallet holds ${x.fmt(held)} ${x.coin}. Each round then takes 1% of the pot: ${x.fmt(net / 100n)} ${x.coin} at the start.`);
  const short = held < gross ? gross - held : 0n;
  if (short) {
    lines.push(`   NOT ENOUGH ${x.coin}: short by ${x.fmt(short)}. Fund the wallet or pass a smaller --amount.`);
  } else if (!idle) {
    lines.push("   The pot has live rounds: a deposit now would wait for the daily drain. Run this when it is idle.");
  } else if (!seriesReady) {
    lines.push("   Waits for the series and the pot.");
  } else {
    const stake = x.h ? await c.getAccountInfo(stook.deriveHouseStake(x.house, payer.publicKey)) : null;
    const ep = x.h ? stook.epochFor(x.house, x.h, stake ? stook.decodeHouseStake(stake.data) : null) : undefined;
    steps.push({ what: "house_deposit", ix: stook.houseDepositIx({ house: x.house, quoteMint: x.mint, tokenProgram: x.tokenProgram }, payer.publicKey, ata, net, ep, gross) });
    lamports += TX_FEE;
    if (!stake) {
      const r = await rent(c, STAKE_SPACE);
      lamports += r;
      lines.push(`   The first deposit also makes the wallet's stake account: rent ${sol(r)} SOL.`);
    }
  }
  return { steps, lamports, gross, net, held, short, lines };
}

/** Send each step in its own transaction, in order. */
export async function sendSteps(c, payer, steps, units = 200_000) {
  for (const step of steps) {
    const sig = await sendAndConfirmTransaction(c, new Transaction().add(...stook.withHeap([step.ix], units)), [payer]);
    console.log(`  sent ${step.what}: ${sig}`);
  }
}

/** The pot as it is now, after a send. */
export async function potNow(c, x) {
  const a = await c.getAccountInfo(x.house);
  if (!a) return null;
  const h = stook.decodeHouse(a.data);
  return `pot now: ${x.fmt(h.assets + h.inRound)} ${x.coin}, ${h.totalShares} shares.`;
}

/** Run `main`, print a thrown error as one line, exit 2. */
export async function run(main) {
  try { await main(); } catch (e) { console.error(e?.message ?? e); process.exit(2); }
}
