// A check of collect packing (lib/collectPack.ts) with real redeem and claim
// instructions over made-up rounds. Run with Node 23+ from apps/stook, after
// the SDK is built: `node src/lib/collectPack.check.ts`. Not part of the build.
import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { stook } from "@sooth/sdk-solana";
import type * as P from "./collectPack";
const { pack, build, txBytes, PACKET } = (await import(new URL("./collectPack.ts", import.meta.url).href)) as typeof P;

let failed = 0;
const ok = (cond: boolean, what: string) => { if (!cond) { failed++; console.error("FAIL", what); } else console.log("ok  ", what); };

const owner = Keypair.generate().publicKey;
const key = () => Keypair.generate().publicKey;
const mintA = key(), mintB = key();

/** A made-up finished round: `lines` redeems, then `deposits` claims. */
function round(mint: PublicKey, tokenProgram: PublicKey, lines: number, deposits = 0, slowClaim = false): P.PackItem[] {
  const refs = stook.ladderRefs(key(), { quoteMint: mint, vault: key(), series: key() }, tokenProgram);
  const ata = getAssociatedTokenAddressSync(mint, owner, false, tokenProgram);
  return [
    ...Array.from({ length: lines }, (_, n) => ({ ix: stook.redeemLadderIx(refs, owner, ata, { lo: n, hi: n + 2, h: 1 }), units: stook.REDEEM_COMPUTE_UNITS, mint, tokenProgram })),
    ...Array.from({ length: deposits }, (_, n) => ({ ix: stook.claimLpIx(refs, owner, ata, n), units: slowClaim ? 180_000 : stook.REDEEM_COMPUTE_UNITS, mint, tokenProgram })),
  ];
}

const sizes = (txs: P.PackedTx[]) => txs.map((t) => txBytes(t, owner));
const allFit = (txs: P.PackedTx[]) => txs.every((t) => txBytes(t, owner) <= PACKET && t.computeUnits <= 1_300_000);
const flatIxs = (txs: P.PackedTx[]) => txs.flatMap((t) => t.ixs.filter((ix) => ix.programId.equals(stook.redeemLadderIx(stook.ladderRefs(key(), { quoteMint: mintA, vault: key(), series: key() }, TOKEN_PROGRAM_ID), owner, owner, { lo: 0, hi: 0, h: 1 }).programId)));

// The old packing: one round at a time, at least one transaction per round.
const oldCount = (rounds: P.PackItem[][]) => rounds.reduce((s, r) => s + stook.packByCompute(r.map((x) => ({ ix: x.ix, units: x.units }))).length, 0);

// 1. One round, one line: one transaction.
{
  const txs = pack(round(mintA, TOKEN_PROGRAM_ID, 1), owner);
  ok(txs.length === 1 && allFit(txs), `1 line -> 1 tx (${sizes(txs)} bytes)`);
}

// 2. Four Cone rounds, one line each (a 4-point line): was 4 transactions, now 1.
{
  const rounds = Array.from({ length: 4 }, () => round(mintA, TOKEN_2022_PROGRAM_ID, 1));
  const txs = pack(rounds.flat(), owner);
  ok(oldCount(rounds) === 4, `old packing: 4 rounds -> ${oldCount(rounds)} txs`);
  ok(txs.length === 1 && allFit(txs), `4 rounds x 1 line -> 1 tx (${sizes(txs)} bytes)`);
}

// 3. Many rounds: the fewest transactions. Each tx is full: the next item would not fit.
{
  const rounds = Array.from({ length: 12 }, () => round(mintA, TOKEN_PROGRAM_ID, 2));
  const items = rounds.flat();
  const txs = pack(items, owner);
  let taken = 0, full = true;
  for (const t of txs.slice(0, -1)) {
    const n = t.ixs.length - 1; // less the token account create
    if (txBytes(build(items.slice(taken, taken + n + 1), owner), owner) <= PACKET) full = false;
    taken += n;
  }
  ok(allFit(txs), `12 rounds x 2 lines -> ${txs.length} txs, all under ${PACKET} bytes (${sizes(txs)})`);
  ok(full, "each tx but the last is full: the next instruction would break the packet");
  ok(txs.length < oldCount(rounds), `fewer than the old ${oldCount(rounds)} txs`);
  ok(flatIxs(txs).length === items.length, `every instruction sent once (${flatIxs(txs).length} of ${items.length})`);
}

// 4. Order kept: each round's redeems before its claims, rounds in order.
{
  const a = round(mintA, TOKEN_PROGRAM_ID, 8, 2), b = round(mintA, TOKEN_PROGRAM_ID, 6, 1);
  const items = [...a, ...b];
  const txs = pack(items, owner);
  const out = txs.flatMap((t) => t.ixs).filter((ix) => items.some((it) => it.ix === ix));
  ok(txs.length > 1 && allFit(txs) && out.length === items.length && out.every((ix, n) => ix === items[n]!.ix), `order kept across ${txs.length} txs`);
}

// 5. Two coins: each tx makes the token account of every coin it pays in, before its first use.
{
  const items = [...round(mintA, TOKEN_PROGRAM_ID, 3), ...round(mintB, TOKEN_2022_PROGRAM_ID, 3)];
  const txs = pack(items, owner);
  const good = txs.every((t) => {
    const ensured = new Set<string>();
    for (const ix of t.ixs) {
      const it = items.find((x) => x.ix === ix);
      if (!it) { ensured.add(ix.keys[3]!.pubkey.toBase58()); continue; } // ATA create: keys [payer, ata, owner, mint, ...]
      if (!ensured.has(it.mint.toBase58())) return false;
    }
    return true;
  });
  ok(good && allFit(txs), `2 coins -> ${txs.length} tx(s), each coin's account made first (${sizes(txs)} bytes)`);
}

// 6. Compute caps too: slow claims (180K each) split by compute, not size.
{
  const items = Array.from({ length: 3 }, () => round(mintA, TOKEN_PROGRAM_ID, 0, 3, true)).flat();
  const txs = pack(items, owner);
  ok(allFit(txs) && txs.every((t) => t.computeUnits <= 1_300_000), `9 slow claims -> ${txs.length} txs, units ${txs.map((t) => t.computeUnits)}`);
}

// 7. Nothing to collect: no transaction.
ok(pack([], owner).length === 0, "nothing -> 0 txs");

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log("all ok");
