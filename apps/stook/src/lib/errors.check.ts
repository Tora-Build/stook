// A small check of the plain error sentences (lib/errors.ts). Run with Node
// 23+ from apps/stook: `node src/lib/errors.check.ts`. Not part of the build.
import type * as E from "./errors";
const { plainError, PROGRAM_ERRORS } = (await import(new URL("./errors.ts", import.meta.url).href)) as typeof E;

let failed = 0;
const ok = (cond: boolean, what: string) => { if (!cond) { failed++; console.error("FAIL", what); } else console.log("ok  ", what); };
const err = (message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), extra);
const RAW = /0x[0-9a-f]|simulation|custom program error|Error Code|blockhash|User rejected|InstructionError|\{|—/i;
const is = (e: unknown, kind: E.ErrKind, text: RegExp | string, what: string, ctx?: E.ErrCtx) => {
  const p = plainError(e, ctx);
  const good = p.kind === kind && (typeof text === "string" ? p.text === text : text.test(p.text)) && !RAW.test(p.text);
  ok(good, `${what} -> ${p.kind}: ${p.text}`);
};

// The program's errors, by hex, by decimal and by name.
is(err("Transaction simulation failed: Error processing Instruction 2: custom program error: 0x1771"), "moved", /price moved/, "SlippageExceeded by hex");
is(err('transaction failed: {"InstructionError":[2,{"Custom":6021}]}'), "closed", "The round just locked. Try the next one.", "LadderNotOpen by decimal (follow)");
is(err("Simulation failed.", { logs: ["Program log: AnchorError occurred. Error Code: LadderInsolvent. Error Number: 6024."] }), "small", "This round is too small for that amount. Try less.", "LadderInsolvent by name in logs");
is(err("custom program error: 0x1770"), "small", /too big/, "MathOverflow 0x1770");
is(err("custom program error: 0x178e"), "moved", /Someone traded first/, "LadderCurveMoved 0x178e");
is(err("x", { transactionLogs: ["Error Code: HouseInDrain"] }), "closed", /Try again in an hour/, "HouseInDrain via transactionLogs");
is(err("custom program error: 0x17ff"), "program", /Stook could not do that/, "an unknown program code");
ok(PROGRAM_ERRORS.length === 70 && PROGRAM_ERRORS[60] === "HouseInDrain" && PROGRAM_ERRORS[21] === "LadderNotOpen", "the list matches error.rs (70, 6060 HouseInDrain)");
ok(PROGRAM_ERRORS[61] === "ComboNotPot" && PROGRAM_ERRORS[69] === "ComboOpen", "the combo errors sit at 6061 to 6069");
// The combo errors, by decimal (6061 to 6069) and by name.
is(err('transaction failed: {"InstructionError":[3,{"Custom":6064}]}'), "small", /pot is full for combos/, "ComboTooBig 6064");
is(err("custom program error: 0x17af"), "closed", /too close to its lock/, "ComboLegLate 0x17af (6063)");
is(err("custom program error: 0x17b1"), "small", /pays too little as a combo/, "ComboNotWorth 0x17b1 (6065)");
is(err("custom program error: 0x17b2"), "program", "Send the combo on its own.", "ComboNotAlone 0x17b2 (6066)");
is(err("x", { logs: ["Error Code: ComboNotDone. Error Number: 6068."] }), "closed", /not done yet/, "ComboNotDone by name");
is(err("custom program error: 0x17ad"), "closed", /live Cone pot/, "ComboNotPot 0x17ad (6061)");
is(err("custom program error: 0x17b5"), "closed", /open combos to settle/, "ComboOpen 0x17b5 (6069)");
// Every program error has its own plain sentence, none raw.
const sentences = PROGRAM_ERRORS.map((_n, i) => plainError(err(`custom program error: 0x${(6000 + i).toString(16)}`)));
ok(sentences.every((p, i) => p.code === PROGRAM_ERRORS[i] && p.text.length < 110 && /\.$/.test(p.text) && !RAW.test(p.text)), "every program error has a short plain sentence");

// Anchor's own errors.
is(err("custom program error: 0xbc4"), "short", /You have no ZCAT yet/, "AccountNotInitialized names the coin", { coin: "ZCAT" });
is(err("Error Code: ConstraintSeeds. Error Number: 2006."), "stale", /Refresh/, "a constraint");

// Money.
is(err("Program log: Error: insufficient funds\ncustom program error: 0x1"), "short", "Not enough ZCAT. You need about 12.5 more.", "the coin, with how much more", { coin: "ZCAT", need: "12.5" });
is(err("custom program error: 0x1"), "short", /^Not enough of the coin in your wallet\./, "the coin, unnamed (usePath reads this start)");
is(err("custom program error: 0x1"), "short", /Faucet/, "the faucet on devnet", { coin: "SI", faucet: true });
is(err("Attempt to debit an account but found no record of a prior credit."), "fee", /Not enough SOL/, "no SOL");
is(err("Transfer: insufficient lamports 100, need 2039280\ncustom program error: 0x1"), "fee", /Not enough SOL/, "SOL short beats token short");

// The wallet.
is(err("User rejected the request."), "declined", "You said no in your wallet. Nothing was sent.", "Phantom no");
is(Object.assign(new Error(""), { name: "WalletWindowClosedError" }), "declined", /said no/, "wallet window closed");
is({ code: 4001, message: "rejected" }, "declined", /said no/, "code 4001");
is(err("connect a wallet first"), "wallet", "Connect your wallet first.", "no wallet");
is(Object.assign(new Error("Wallet not ready"), { name: "WalletNotReadyError" }), "wallet", /did not answer/, "wallet not ready");

// The network.
is(err("Transaction simulation failed: Blockhash not found"), "network", /network is busy/, "blockhash not found");
is(err("block height exceeded"), "network", /network is busy/, "block height exceeded");
is(err("429 Too Many Requests"), "network", /network is busy/, "rate limit");
is(err("Failed to fetch"), "network", /network is busy/, "offline");
is(err("The network did not include the transaction in time, twice. Try again in a moment."), "network", /network is busy/, "our own expiry");
is(Object.assign(new Error("The network did not answer. Your call may still go through. Check again in a moment."), { name: "Unconfirmed" }), "unsure", /may still go through/, "unsure stays unsure");
is(err("This transaction has already been processed"), "unsure", /already went through/, "already processed");

// Raw text never shows; our own sentences do.
is(err("Transaction simulation failed: Error processing Instruction 0: invalid account data for instruction"), "program", /would not go through/, "a raw simulation failure");
is(err("Cannot read properties of undefined (reading 'toBase58')"), "other", /Something went wrong/, "a code bug");
is(err("Your last try is still open. Try again in two minutes."), "other", "Your last try is still open. Try again in two minutes.", "our own sentence passes");
is(err("Transaction too large: 1300 > 1232"), "small", /too much to send at once/, "too big");
is(err("Computational budget exceeded"), "small", /too much work/, "compute");
is(undefined, "other", /Something went wrong/, "nothing at all");
is(err("Program consumed 4290 of 200000 compute units\nsomething odd"), "other", /Something went wrong/, "a number in logs is not a rate limit");

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log("all passed");
