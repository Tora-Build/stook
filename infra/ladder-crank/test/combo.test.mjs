// On-chain combos: the layouts and builders in src/combo.mjs, and the keeper's
// combo crank and drain guard against mocked chain and scanner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { stook, SOOTH_CORE_PROGRAM_ID } from "@sooth/sdk-solana";
import { createKeeper } from "../src/index.mjs";
import {
  COMBO_DISC, COMBO_BOOK_DISC, COMBO_SETTLE_DISC, COMBO_SIZE, COMBO_BOOK_SIZE, DEVNET_GENESIS,
  comboFilters, comboOutcome, comboSettleIx, decodeCombo, decodeComboBook, deriveComboBook, isComboOpen, isDevnet, refusesPayment, withComboBook,
} from "../src/combo.mjs";

const PID = SOOTH_CORE_PROGRAM_ID;
const key = () => Keypair.generate().publicKey;
const now = () => BigInt(Math.floor(Date.now() / 1000));
const silenced = async (fn) => {
  const { log, error } = console;
  const lines = [];
  console.log = console.error = (...a) => lines.push(a.join(" "));
  try { return { result: await fn(), lines }; } finally { console.log = log; console.error = error; }
};

/** A Combo account's bytes, at the spec's offsets. */
function comboBytes({ owner, house, nonce = 7n, stake = 100n, payout = 260n, legs }) {
  const b = Buffer.alloc(COMBO_SIZE);
  Buffer.from(COMBO_DISC).copy(b, 0);
  owner.toBuffer().copy(b, 8); house.toBuffer().copy(b, 40);
  b.writeBigUInt64LE(nonce, 72); b.writeBigUInt64LE(stake, 80); b.writeBigUInt64LE(payout, 88); b.writeBigUInt64LE(payout - stake, 96);
  b.writeBigInt64LE(1_700_000_000n, 104); b.writeBigUInt64LE(10n ** 17n, 112);
  b[120] = legs.length; b[121] = 1; b[122] = 254; b.writeUInt16LE(1500, 123);
  legs.forEach((l, k) => {
    const o = 125 + k * 58;
    l.ladder.toBuffer().copy(b, o); b.writeBigInt64LE(l.settlesAt ?? 0n, o + 32); b[o + 40] = l.lo; b[o + 41] = l.hi;
    b.writeBigUInt64LE(l.pWad ?? 0n, o + 42); b.writeBigUInt64LE(l.cWad ?? 0n, o + 50);
  });
  return b;
}
function bookBytes({ house, open, locked = 0n }) {
  const b = Buffer.alloc(COMBO_BOOK_SIZE);
  Buffer.from(COMBO_BOOK_DISC).copy(b, 0);
  house.toBuffer().copy(b, 8); b[40] = 253; b.writeUInt32LE(open, 41); b.writeBigUInt64LE(locked, 45);
  return b;
}

test("discriminators are the Anchor hashes", async () => {
  const { createHash } = await import("node:crypto");
  const h = (s) => [...createHash("sha256").update(s).digest().subarray(0, 8)];
  assert.deepEqual([...COMBO_DISC], h("account:Combo"));
  assert.deepEqual([...COMBO_BOOK_DISC], h("account:ComboBook"));
  assert.deepEqual([...COMBO_SETTLE_DISC], h("global:combo_settle"));
});

test("the SDK's combo constants and builders match ours", () => {
  assert.deepEqual([...stook.COMBO_DISC.combo_settle], [...COMBO_SETTLE_DISC]);
  assert.deepEqual([...stook.COMBO_ACCOUNT_DISC.Combo], [...COMBO_DISC]);
  assert.deepEqual([...stook.COMBO_ACCOUNT_DISC.ComboBook], [...COMBO_BOOK_DISC]);
  const house = key(), owner = key(), mint = key(), tp = key(), cranker = key();
  const theirs = stook.deriveComboBook(house);
  assert.ok((Array.isArray(theirs) ? theirs[0] : theirs).equals(deriveComboBook(house, PID)));
  // combo_settle: same data and same account list as the SDK, for a loss and for a win.
  const ladders = [key(), key(), key()];
  const vault = (Array.isArray(stook.deriveHouseVault(house)) ? stook.deriveHouseVault(house)[0] : stook.deriveHouseVault(house));
  for (const pay of [false, true]) {
    const combo = key();
    const ownerToken = pay ? key() : undefined;
    const a = stook.comboSettleIx({ cranker, combo, account: { owner, house, legs: ladders.map((ladder) => ({ ladder })) }, quoteMint: mint, tokenProgram: tp, pay, vault, ownerToken, programId: PID });
    const b = comboSettleIx({ programId: PID, cranker, combo, house, owner, vault, ownerToken, quoteMint: mint, tokenProgram: tp, ladders });
    assert.deepEqual([...a.data], [...b.data]);
    assert.deepEqual(a.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), b.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]));
  }
});

test("the SDK decodes our Combo and ComboBook bytes the same way", () => {
  const owner = key(), house = key(), legs = [{ ladder: key(), lo: 30, hi: 33, settlesAt: 100n, pWad: 5n, cWad: 0n }, { ladder: key(), lo: 31, hi: 34, settlesAt: 1000n, pWad: 6n, cWad: 9n }];
  const bytes = comboBytes({ owner, house, legs });
  const ours = decodeCombo(bytes), theirs = stook.decodeCombo(bytes);
  for (const f of ["nonce", "stake", "payout", "locked", "n", "status", "edgeBps"]) assert.equal(theirs[f], ours[f], f);
  assert.ok(theirs.owner.equals(ours.owner) && theirs.house.equals(ours.house));
  assert.equal(theirs.legs.length, ours.legs.length);
  theirs.legs.forEach((g, k) => {
    const o = ours.legs[k];
    assert.ok(g.ladder.equals(o.ladder));
    assert.deepEqual([g.lo, g.hi, g.settlesAt, g.pWad, g.cWad], [o.lo, o.hi, o.settlesAt, o.pWad, o.cWad]);
  });
  const bb = bookBytes({ house, open: 3, locked: 99n });
  const b1 = decodeComboBook(bb), b2 = stook.decodeComboBook(bb);
  assert.equal(b2.open, b1.open); assert.equal(b2.locked, b1.locked); assert.ok(b2.house.equals(b1.house));
});

test("decode a Combo and a ComboBook at the spec's offsets; filters on disc and house", () => {
  const owner = key(), house = key(), legs = [{ ladder: key(), lo: 30, hi: 33, settlesAt: 100n, pWad: 5n, cWad: 0n }, { ladder: key(), lo: 31, hi: 34, settlesAt: 1000n, pWad: 6n, cWad: 9n }];
  const c = decodeCombo(comboBytes({ owner, house, legs }));
  assert.ok(c.owner.equals(owner) && c.house.equals(house));
  assert.equal(c.nonce, 7n); assert.equal(c.stake, 100n); assert.equal(c.payout, 260n); assert.equal(c.locked, 160n);
  assert.equal(c.n, 2); assert.equal(c.status, 1); assert.equal(c.edgeBps, 1500);
  assert.equal(c.legs.length, 2);
  assert.ok(c.legs[1].ladder.equals(legs[1].ladder));
  assert.deepEqual([c.legs[1].lo, c.legs[1].hi, c.legs[1].settlesAt, c.legs[1].pWad, c.legs[1].cWad], [31, 34, 1000n, 6n, 9n]);
  const b = decodeComboBook(bookBytes({ house, open: 3, locked: 99n }));
  assert.equal(b.open, 3); assert.equal(b.locked, 99n); assert.ok(b.house.equals(house));
  assert.throws(() => decodeCombo(Buffer.alloc(COMBO_SIZE)), /not a Combo/);
  const f = comboFilters(house);
  assert.equal(f[0].memcmp.offset, 0); assert.equal(f[1].memcmp.offset, 40); assert.equal(f[1].memcmp.bytes, house.toBase58());
});

test("outcome: a miss loses at once, open legs wait, a void refunds, all hits win", () => {
  const c = { legs: [{ lo: 10, hi: 12 }, { lo: 20, hi: 22 }, { lo: 30, hi: 32 }] };
  const S = (bin) => ({ status: "settled", settledBin: bin });
  const O = { status: "open", settledBin: null }, V = { status: "void", settledBin: null };
  assert.equal(comboOutcome(c, [S(9), O, O]), "lost");
  assert.equal(comboOutcome(c, [S(11), V, S(40)]), "lost", "a miss beats a void");
  assert.equal(comboOutcome(c, [S(11), O, O]), "wait");
  assert.equal(comboOutcome(c, [S(11), V, O]), "wait", "no refund while a leg is still open");
  assert.equal(comboOutcome(c, [S(11), V, S(31)]), "refund");
  assert.equal(comboOutcome(c, [S(10), S(22), S(31)]), "won");
  assert.equal(comboOutcome(c, [{ status: "seeding", settledBin: null }, S(21), S(31)]), "wait");
});

test("combo_settle: accounts in the program's order; a loss passes the program id for owner_token", () => {
  const a = { programId: PID, cranker: key(), combo: key(), house: key(), owner: key(), vault: key(), quoteMint: key(), tokenProgram: TOKEN_2022_PROGRAM_ID, ladders: [key(), key(), key()] };
  const win = comboSettleIx({ ...a, ownerToken: key() });
  assert.deepEqual([...win.data], [...COMBO_SETTLE_DISC]);
  assert.equal(win.keys.length, 9 + 3);
  assert.ok(win.keys[0].pubkey.equals(a.cranker) && win.keys[0].isSigner);
  assert.ok(win.keys[2].pubkey.equals(deriveComboBook(a.house, PID)) && win.keys[2].isWritable);
  assert.ok(win.keys[3].pubkey.equals(a.combo) && win.keys[4].pubkey.equals(a.owner) && win.keys[5].pubkey.equals(a.vault));
  assert.ok(win.keys[6].isWritable);
  assert.ok(win.keys[7].pubkey.equals(a.quoteMint) && win.keys[8].pubkey.equals(TOKEN_2022_PROGRAM_ID));
  a.ladders.forEach((l, k) => assert.ok(win.keys[9 + k].pubkey.equals(l) && win.keys[9 + k].isWritable));
  const lost = comboSettleIx({ ...a, ownerToken: null });
  assert.ok(lost.keys[6].pubkey.equals(PID) && !lost.keys[6].isWritable);
});

test("house_collect_round gets the ComboBook last, once", () => {
  const house = key();
  const ix = stook.houseCollectRoundIx({ house, quoteMint: key(), tokenProgram: TOKEN_2022_PROGRAM_ID }, key(), key(), { creator: key() }, { liveRounds: 2, epoch: 0, pendingDeposits: 0n, pendingWithdrawShares: 0n });
  const book = deriveComboBook(house, PID);
  const once = withComboBook(ix, house);
  assert.equal(once.keys.length, ix.keys.length + (ix.keys.at(-1).pubkey.equals(book) ? 0 : 1));
  assert.ok(once.keys.at(-1).pubkey.equals(book) && !once.keys.at(-1).isWritable && !once.keys.at(-1).isSigner);
  assert.equal(withComboBook(once, house).keys.length, once.keys.length, "already there: left alone");
  assert.throws(() => withComboBook(new TransactionInstruction({ programId: PID, data: Buffer.alloc(8), keys: [] }), house), /unexpected/);
});

test("6069 ComboOpen is recognised in messages and logs; devnet by genesis", async () => {
  assert.ok(isComboOpen(new Error("failed: custom program error: 0x17b5")));
  assert.ok(isComboOpen({ message: "x", logs: ["Program log: AnchorError ... Error Code: ComboOpen."] }));
  assert.ok(!isComboOpen(new Error("custom program error: 0x1793")));
  assert.equal(await isDevnet({ getGenesisHash: async () => DEVNET_GENESIS }), true);
  assert.equal(await isDevnet({ getGenesisHash: async () => "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" }), false);
  assert.equal(await isDevnet({ getGenesisHash: async () => { throw new Error("down"); } }), null);
  assert.equal(await isDevnet({}), false);
});

// ── the keeper ──────────────────────────────────────────────────────────────

const sdk = { ...stook, decodeLadder: (d) => d, decodeSeries: (d) => d, decodeHouse: (d) => d, decodeLadderBrief: (d) => d, decodeProtocolConfig: (d) => d, ladderRefs: () => ({}) };

/** One pot with combos. `legs` are the ladders' states; `combos` lists each combo's legs and bands. */
function potWorld({ genesis = DEVNET_GENESIS, combos = [], bookOpen = combos.length, ownerHasToken = false, ownerTokenData = Buffer.alloc(165, 1), plan = false, comboCrank = "1", extraLadders = {}, liveRounds = 3 } = {}) {
  const house = key(), series = key(), quoteMint = key(), vault = key();
  const accounts = new Map();
  const put = (k, v) => accounts.set(k.toBase58(), v);
  const h = { series, quoteMint, vault, liveRounds, epoch: 0, pendingDeposits: 0n, pendingWithdrawShares: 0n, round: null };
  put(house, { data: h });
  put(series, { data: { periodSecs: 900 } });
  put(quoteMint, { owner: TOKEN_2022_PROGRAM_ID, data: Buffer.alloc(82, 6) });
  put(deriveComboBook(house, PID), { owner: PID, data: bookBytes({ house, open: bookOpen }) });
  const comboAccounts = combos.map((c) => {
    const owner = key();
    if (ownerHasToken) put(getAssociatedTokenAddressSync(quoteMint, owner, true, TOKEN_2022_PROGRAM_ID), { owner: TOKEN_2022_PROGRAM_ID, data: ownerTokenData });
    for (const l of c.legs) put(l.ladder, { data: l.state });
    return { pubkey: key(), owner, account: { data: comboBytes({ owner, house, legs: c.legs }) } };
  });
  const scans = { combos: 0 };
  const scanner = {
    async getProgramAccounts(_p, { filters }) {
      if (JSON.stringify(filters) === JSON.stringify(stook.houseFilters())) return [{ pubkey: house, account: { data: h } }];
      if (JSON.stringify(filters) === JSON.stringify(comboFilters(house))) { scans.combos++; return comboAccounts; }
      for (const status of ["seeding", "open", "settled", "void"]) {
        if (JSON.stringify(filters) === JSON.stringify(stook.ladderFilters(status))) return (extraLadders[status] ?? []).map((l) => ({ pubkey: l.pubkey, account: { data: l } }));
      }
      return [];
    },
  };
  const connection = { getGenesisHash: async () => genesis, async getAccountInfo(k) { return accounts.get(k.toBase58()) ?? null; }, getMinimumBalanceForRentExemption: async (n) => 6_960 * (n + 128) };
  const sent = [];
  const payer = Keypair.generate();
  const keeper = createKeeper({
    connection, scanner, payer, plan, sdk, comboCrank,
    sendTx: async (tx) => { sent.push(tx); return "sig"; },
    postAndConsume: async () => "sig",
  });
  return { keeper, sent, scans, h, house, series, quoteMint, vault, comboAccounts, accounts, put, payer };
}
const leg = (state, lo = 30, hi = 33) => ({ ladder: key(), lo, hi, state });
const settled = (bin) => ({ status: "settled", settledBin: bin });
const open = { status: "open", settledBin: null };
const voided = { status: "void", settledBin: null };
const settleIxOf = (tx) => tx.instructions.find((i) => i.programId.equals(PID) && Buffer.from(i.data.subarray(0, 8)).equals(Buffer.from(COMBO_SETTLE_DISC)));
const ataIxOf = (tx) => tx.instructions.find((i) => i.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID));

test("crank: a lost combo settles at once with no token account, while later legs are open", async () => {
  const w = potWorld({ combos: [{ legs: [leg(settled(10)), leg(open), leg(open)] }] });
  const { result } = await silenced(() => w.keeper.pass());
  assert.equal(result, 0);
  assert.equal(w.sent.length, 1);
  const ix = settleIxOf(w.sent[0]);
  assert.ok(ix, "a combo_settle was sent");
  assert.ok(!ataIxOf(w.sent[0]), "a loss makes no token account");
  assert.ok(ix.keys[6].pubkey.equals(PID), "owner_token is none");
  assert.ok(ix.keys[3].pubkey.equals(w.comboAccounts[0].pubkey) && ix.keys[4].pubkey.equals(w.comboAccounts[0].owner) && ix.keys[5].pubkey.equals(w.vault));
  assert.equal(ix.keys.length, 9 + 3);
});

test("crank: a win makes the owner's token account first when it is missing; a refund too", async () => {
  for (const [legs, outcome] of [[[leg(settled(31)), leg(settled(32))], "won"], [[leg(settled(31)), leg(voided)], "refund"]]) {
    const w = potWorld({ combos: [{ legs }] });
    const { lines } = await silenced(() => w.keeper.pass());
    assert.equal(w.sent.length, 1, outcome);
    const ata = getAssociatedTokenAddressSync(w.quoteMint, w.comboAccounts[0].owner, true, TOKEN_2022_PROGRAM_ID);
    assert.ok(ataIxOf(w.sent[0]), `${outcome}: the token account is made`);
    assert.ok(settleIxOf(w.sent[0]).keys[6].pubkey.equals(ata) && settleIxOf(w.sent[0]).keys[6].isWritable);
    assert.ok(lines.some((l) => l.includes(outcome)), lines.join("\n"));
  }
  const w = potWorld({ combos: [{ legs: [leg(settled(31)), leg(settled(32))] }], ownerHasToken: true });
  await silenced(() => w.keeper.pass());
  assert.ok(!ataIxOf(w.sent[0]), "an existing token account is not made again");
});

/** A Token-2022 token account whose owner turned on MemoTransfer (or froze it, state 2). */
function tokenAccountBytes({ memo = false, state = 1 } = {}) {
  const b = Buffer.alloc(165 + 1 + 4 + 1);
  b[108] = state;
  b[165] = 2; // AccountType::Account
  b.writeUInt16LE(8, 166); b.writeUInt16LE(1, 168); b[170] = memo ? 1 : 0; // MemoTransfer
  return b;
}

test("an account that needs a memo, or is frozen, refuses a payment; a plain one does not", () => {
  assert.equal(refusesPayment(tokenAccountBytes({ memo: true })), "needs a memo");
  assert.equal(refusesPayment(tokenAccountBytes({ memo: false })), null);
  assert.equal(refusesPayment(tokenAccountBytes({ state: 2 })), "frozen");
  assert.equal(refusesPayment(Buffer.alloc(165, 1)), null);
  assert.equal(refusesPayment(undefined), null);
});

test("crank: a winner whose token account needs a memo is paid in a new account of theirs, so the drain is not held up", async () => {
  for (const legs of [[leg(settled(31)), leg(settled(32))], [leg(settled(31)), leg(voided)]]) {
    const w = potWorld({ combos: [{ legs }], ownerHasToken: true, ownerTokenData: tokenAccountBytes({ memo: true }) });
    const { result, lines } = await silenced(() => w.keeper.pass());
    assert.equal(result, 0, lines.join("\n"));
    assert.equal(w.sent.length, 1, lines.join("\n"));
    const tx = w.sent[0], ix = settleIxOf(tx);
    const ata = getAssociatedTokenAddressSync(w.quoteMint, w.comboAccounts[0].owner, true, TOKEN_2022_PROGRAM_ID);
    const to = ix.keys[6].pubkey;
    assert.ok(!to.equals(ata), "not the account that refuses payments");
    assert.ok(to.equals(await PublicKey.createWithSeed(w.payer.publicKey, `combo${w.comboAccounts[0].pubkey.toBase58()}`.slice(0, 32), TOKEN_2022_PROGRAM_ID)));
    // Made and opened for the owner in the same transaction, before the settle.
    const at = tx.instructions.indexOf(ix);
    const make = tx.instructions.findIndex((i) => i.programId.equals(SystemProgram.programId) && i.keys.some((k) => k.pubkey.equals(to)));
    const init = tx.instructions.findIndex((i) => i.programId.equals(TOKEN_2022_PROGRAM_ID) && i.keys[0]?.pubkey.equals(to));
    assert.ok(make >= 0 && init > make && at > init, "create, initialize, settle");
    const initIx = tx.instructions[init];
    assert.equal(initIx.data[0], 18, "InitializeAccount3");
    assert.ok(new PublicKey(initIx.data.subarray(1, 33)).equals(w.comboAccounts[0].owner), "held by the combo's owner");
  }
});

test("crank: open legs wait; an empty book is not scanned; a failed settle backs off and counts", async () => {
  let w = potWorld({ combos: [{ legs: [leg(settled(31)), leg(open)] }] });
  assert.equal((await silenced(() => w.keeper.pass())).result, 0);
  assert.equal(w.sent.length, 0);

  w = potWorld({ combos: [{ legs: [leg(settled(1)), leg(open)] }], bookOpen: 0 });
  await silenced(() => w.keeper.pass());
  assert.equal(w.scans.combos, 0);
  assert.equal(w.sent.length, 0);

  const f = potWorld({ combos: [{ legs: [leg(settled(1)), leg(open)] }] });
  const k = createKeeper({
    connection: { getGenesisHash: async () => DEVNET_GENESIS, getAccountInfo: async (x) => f.accounts.get(x.toBase58()) ?? null },
    scanner: { getProgramAccounts: async (_p, { filters }) => (JSON.stringify(filters) === JSON.stringify(stook.houseFilters()) ? [{ pubkey: f.house, account: { data: f.accounts.get(f.house.toBase58()).data } }] : JSON.stringify(filters) === JSON.stringify(comboFilters(f.house)) ? f.comboAccounts : []) },
    payer: Keypair.generate(), sdk, sendTx: async () => { throw new Error("blockhash not found"); }, postAndConsume: async () => "sig",
  });
  assert.equal((await silenced(() => k.pass())).result, 1);
  assert.equal((await silenced(() => k.pass())).result, 1, "still failing while it backs off");
});

test("crank: refused off devnet, or with COMBO_CRANK=0; plan mode prints a line and sends nothing", async () => {
  for (const opts of [{ genesis: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" }, { comboCrank: "0" }]) {
    const w = potWorld({ ...opts, combos: [{ legs: [leg(settled(1)), leg(open)] }] });
    await silenced(() => w.keeper.pass());
    assert.equal(w.scans.combos, 0, JSON.stringify(opts));
    assert.equal(w.sent.length, 0);
  }
  const w = potWorld({ plan: true, combos: [{ legs: [leg(settled(1)), leg(open)] }, { legs: [leg(settled(31)), leg(open)] }] });
  const { lines } = await silenced(() => w.keeper.pass());
  assert.equal(w.sent.length, 0);
  assert.ok(lines.some((l) => / combo 2 legs lost$/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => / combo 2 legs wait$/.test(l)), lines.join("\n"));
});

// The drain guard: a finished pot round is booked home with house_collect_round.
function finishedPotRound(w) {
  const l = { pubkey: key(), status: "settled", sharedVault: true, series: w.series, quoteMint: w.quoteMint, creator: key(), feedId: new Uint8Array(32),
    opensAt: now() - 3600n, locksAt: now() - 1000n, settlesAt: now() - 900n, openPositions: 0, openTranches: 1, feesCreator: 0n, feesProtocol: 0n };
  w.put(l.pubkey, { data: l });
  w.put(stook.deriveLadderTranche(l.pubkey, w.house, 0), { data: {} });
  w.put(stook.deriveHouse(w.series), { data: w.h });
  return l;
}
const collectIxOf = (tx) => tx.instructions.find((i) => i.programId.equals(PID) && i.keys.length >= 7 && i.keys[2] && i.keys.at(-2)?.pubkey.equals(SystemProgram.programId));

test("collect_round: the ComboBook rides along; the drain waits while a combo is open", async () => {
  // A round that is not the last: collected, with the book as its last account.
  let w = potWorld({ liveRounds: 3, bookOpen: 1 });
  w.house = stook.deriveHouse(w.series); // the keeper finds a round's pot by its series
  w.put(deriveComboBook(w.house, PID), { owner: PID, data: bookBytes({ house: w.house, open: 1 }) });
  let l = finishedPotRound(w);
  let k = createKeeper({
    connection: { getGenesisHash: async () => "not devnet", getAccountInfo: async (x) => w.accounts.get(x.toBase58()) ?? null },
    scanner: { getProgramAccounts: async (_p, { filters }) => (JSON.stringify(filters) === JSON.stringify(stook.ladderFilters("settled")) ? [{ pubkey: l.pubkey, account: { data: l } }] : []) },
    payer: Keypair.generate(), sdk, sendTx: async (tx) => { w.sent.push(tx); return "sig"; }, postAndConsume: async () => "sig",
  });
  await silenced(() => k.clearUp());
  const collect = w.sent.map(collectIxOf).find(Boolean);
  assert.ok(collect, "collected");
  assert.ok(collect.keys.at(-1).pubkey.equals(deriveComboBook(w.house, PID)));

  // The last live round with a combo open: no send, and it is not a failure.
  w = potWorld({ liveRounds: 1, bookOpen: 1 });
  w.house = stook.deriveHouse(w.series);
  w.put(deriveComboBook(w.house, PID), { owner: PID, data: bookBytes({ house: w.house, open: 1 }) });
  l = finishedPotRound(w);
  k = createKeeper({
    connection: { getGenesisHash: async () => "not devnet", getAccountInfo: async (x) => w.accounts.get(x.toBase58()) ?? null },
    scanner: { getProgramAccounts: async (_p, { filters }) => (JSON.stringify(filters) === JSON.stringify(stook.ladderFilters("settled")) ? [{ pubkey: l.pubkey, account: { data: l } }] : []) },
    payer: Keypair.generate(), sdk, sendTx: async (tx) => { w.sent.push(tx); return "sig"; }, postAndConsume: async () => "sig",
  });
  const { result, lines } = await silenced(() => k.clearUp());
  assert.equal(result, 0);
  assert.equal(w.sent.length, 0);
  assert.ok(lines.some((x) => x.includes("waiting on combos")), lines.join("\n"));

  // A race: the program refuses with 6069 after all. Still waiting, not a failure.
  w.put(deriveComboBook(w.house, PID), { owner: PID, data: bookBytes({ house: w.house, open: 0 }) });
  k = createKeeper({
    connection: { getGenesisHash: async () => "not devnet", getAccountInfo: async (x) => w.accounts.get(x.toBase58()) ?? null },
    scanner: { getProgramAccounts: async (_p, { filters }) => (JSON.stringify(filters) === JSON.stringify(stook.ladderFilters("settled")) ? [{ pubkey: l.pubkey, account: { data: l } }] : []) },
    payer: Keypair.generate(), sdk, sendTx: async () => { throw Object.assign(new Error("Simulation failed"), { logs: ["Program log: AnchorError occurred. Error Code: ComboOpen. Error Number: 6069."] }); }, postAndConsume: async () => "sig",
  });
  const again = await silenced(() => k.clearUp());
  assert.equal(again.result, 0);
  assert.ok(again.lines.some((x) => x.includes("waiting on combos")), again.lines.join("\n"));
});
