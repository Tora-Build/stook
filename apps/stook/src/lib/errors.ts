// Every error a send can hit, said in one short sentence plus what to do.
// No raw program codes, simulation logs or wallet jargon reach the page.
// Pure: no imports, so `node src/lib/errors.check.ts` can run it.

/** What kind of failure it was, for callers that act on it. */
export type ErrKind = "declined" | "short" | "fee" | "network" | "unsure" | "moved" | "closed" | "small" | "stale" | "wallet" | "program" | "other";
export interface Plain { kind: ErrKind; text: string; /** The program's error name or code, for logs only. Never shown. */ code?: string }

/** What the caller knows, to make the sentence exact. */
export interface ErrCtx {
  /** The coin the action pays in, for "Not enough ZCAT." */
  coin?: string;
  /** How much more of it the wallet needs, already formatted ("12.5"). */
  need?: string;
  /** Devnet: point to the faucet when coins run short. */
  faucet?: boolean;
}

/** sooth-core's errors, in the order Anchor numbers them from 6000 (error.rs). Append, never reorder. */
export const PROGRAM_ERRORS = [
  "MathOverflow", "SlippageExceeded", "Unauthorized", "ProtocolPaused", "NoPendingAuthority",
  "UnsupportedMintExtension", "MintNeedsApproval",
  "OracleWrongOwner", "OracleAccountMalformed", "OracleWrongFeed", "OracleUnderVerified", "OracleStale", "OracleNonPositive", "OracleTooUncertain", "OracleNotTheSettlementInstant", "OracleExponentChanged",
  "LadderBadTier", "LadderBadFee", "LadderBadTimes", "LadderSeedTooSmall", "LadderNotSeeding", "LadderNotOpen", "LadderZeroTrade", "LadderInsufficientShares", "LadderInsolvent", "LadderNotSettleable", "LadderNotVoidable", "LadderNotFinal", "LadderWrongAccount", "LadderNotJoinable", "LadderCurveMoved", "LadderDepositShort", "LadderTooDeep",
  "SeriesInactive", "SeriesBadParams", "LadderNotClosable", "LadderPositionOwed", "LadderNotYours", "SeriesWarmingUp", "SeriesAlreadyObserved", "SeriesOutOfOrder", "SeriesNotCaughtUp", "LadderStillSettleable",
  "HouseBusy", "HouseIdle", "HouseTooSmall", "HouseEpochMissing", "HouseNotEnoughShares", "HouseRoundJoin",
  "ListAnchorInactive", "ListSeedTooSmall", "ListSeedTooLarge", "ListNotPending", "ListRejected", "ListNotYet",
  "HouseStakeLocked", "SeriesNotSeedable", "PostedTooYoung", "HousePaused", "HouseMultiOnly", "HouseInDrain",
  "ComboNotPot", "ComboBadLegs", "ComboLegLate", "ComboTooBig", "ComboNotWorth", "ComboNotAlone", "ComboWrongAccount", "ComboNotDone", "ComboOpen",
] as const;
export type ProgramError = (typeof PROGRAM_ERRORS)[number];

const STALE = "Something changed since you opened this. Refresh and try again.";
const PRICE = "The price feed is late. Wait a minute and try again.";

/** One sentence each, plus what to do. */
const PROGRAM: Record<ProgramError, [ErrKind, string]> = {
  MathOverflow: ["small", "That amount is too big. Try less."],
  SlippageExceeded: ["moved", "The price moved. Check the new price and try again."],
  Unauthorized: ["program", "Only the owner can do that."],
  ProtocolPaused: ["closed", "Stook is paused for now. Try again later."],
  NoPendingAuthority: ["program", "There is nothing to accept."],
  UnsupportedMintExtension: ["program", "This coin cannot be used here."],
  MintNeedsApproval: ["program", "This coin needs approval before it can be used."],
  OracleWrongOwner: ["program", "That price feed is not one Stook trusts."],
  OracleAccountMalformed: ["program", "That price feed could not be read."],
  OracleWrongFeed: ["program", "That price is for a different coin."],
  OracleUnderVerified: ["network", PRICE],
  OracleStale: ["network", PRICE],
  OracleNonPositive: ["network", PRICE],
  OracleTooUncertain: ["network", "The price is too jumpy right now. Wait a minute and try again."],
  OracleNotTheSettlementInstant: ["network", PRICE],
  OracleExponentChanged: ["program", "The price feed changed its format. This round cannot use it."],
  LadderBadTier: ["program", "That step size is not offered."],
  LadderBadFee: ["program", "That fee is too high."],
  LadderBadTimes: ["closed", "Too close to the close to start this round. Try the next one."],
  LadderSeedTooSmall: ["small", "Put in at least one whole coin."],
  LadderNotSeeding: ["closed", "This round has already opened."],
  LadderNotOpen: ["closed", "The round just locked. Try the next one."],
  LadderZeroTrade: ["small", "That amount is too small. Try more."],
  LadderInsufficientShares: ["program", "You hold less than that. Try less."],
  LadderInsolvent: ["small", "This round is too small for that amount. Try less."],
  LadderNotSettleable: ["closed", "This round cannot settle yet, or it already did."],
  LadderNotVoidable: ["closed", "This round can still finish, so it cannot be canceled yet."],
  LadderNotFinal: ["closed", "This round has not ended yet. Check back after the close."],
  LadderWrongAccount: ["stale", STALE],
  LadderNotJoinable: ["closed", "This round no longer takes deposits. Try the next one."],
  LadderCurveMoved: ["moved", "Someone traded first. Check the new price and try again."],
  LadderDepositShort: ["moved", "The coin's transfer fee changed. Check the amount and try again."],
  LadderTooDeep: ["small", "That is more than this round can take. Try less."],
  SeriesInactive: ["closed", "This coin is not starting new rounds right now."],
  SeriesBadParams: ["program", "This game is set up wrong. It cannot run."],
  LadderNotClosable: ["closed", "This round still has money to pay out."],
  LadderPositionOwed: ["closed", "This call is owed a payout. Its owner collects it."],
  LadderNotYours: ["program", "Only the owner can collect this for now."],
  SeriesWarmingUp: ["closed", "This coin is still warming up. Its rounds open soon."],
  SeriesAlreadyObserved: ["stale", "That close is already in. Nothing to do."],
  SeriesOutOfOrder: ["stale", "Closes go in order. Refresh and try again."],
  SeriesNotCaughtUp: ["network", "The next round is getting ready. Try again in a few minutes."],
  LadderStillSettleable: ["closed", "This round can still settle, so it cannot be canceled."],
  HouseBusy: ["closed", "The pool's money is in a round. Try again after it ends."],
  HouseIdle: ["closed", "The pool is not in a round right now."],
  HouseTooSmall: ["small", "The pool needs at least one whole coin to run a round."],
  HouseEpochMissing: ["stale", STALE],
  HouseNotEnoughShares: ["program", "You have less in the pool than that. Try less."],
  HouseRoundJoin: ["program", "This round is funded by the pool. Put money in the pool instead."],
  ListAnchorInactive: ["program", "Coins cannot be listed on that price right now."],
  ListSeedTooSmall: ["small", "The start money must be at least 0.5% of the coin's supply, and one whole coin."],
  ListSeedTooLarge: ["small", "The start money can be at most 5% of the coin's supply. Try less."],
  ListNotPending: ["closed", "This listing is not waiting to go live."],
  ListRejected: ["closed", "This listing was turned down."],
  ListNotYet: ["closed", "A listing goes live one day after it is made. Try again later."],
  HouseStakeLocked: ["closed", "This money is locked for a week after listing. Try again later."],
  SeriesNotSeedable: ["closed", "Only a new coin that is still warming up can get start money."],
  PostedTooYoung: ["closed", "That price is still fresh. Try again later."],
  HousePaused: ["closed", "The pot lost a fifth of its value. New rounds wait until Stook restarts it."],
  HouseMultiOnly: ["stale", STALE],
  HouseInDrain: ["closed", "The pot is paying out for the day. Try again in an hour."],
  ComboNotPot: ["closed", "Combos work only on a live Cone pot. Try again when rounds are running."],
  ComboBadLegs: ["program", "A combo needs 2 to 4 points, one per round, and at least 0.01 coin."],
  ComboLegLate: ["closed", "A point is too close to its lock. Drop it or wait for the next round."],
  ComboTooBig: ["small", "The pot is full for combos right now. Try a smaller stake."],
  ComboNotWorth: ["small", "This line pays too little as a combo. Make the points narrower."],
  ComboNotAlone: ["program", "Send the combo on its own."],
  ComboWrongAccount: ["stale", STALE],
  ComboNotDone: ["closed", "This combo is not done yet. A round is still open."],
  ComboOpen: ["closed", "The pot waits for open combos to settle. Try again in a few minutes."],
};

/** Anchor's own errors (100 to 5999): the page is out of date or an account is missing. */
function anchorError(n: number, c: ErrCtx): Plain | null {
  if (n === 3012) return { kind: "short", text: c.coin ? `You have no ${c.coin} yet.${faucet(c)}` : `You have none of this coin yet.${faucet(c)}`, code: "AccountNotInitialized" };
  if (n >= 100 && n < 1000) return { kind: "stale", text: "The app is out of date. Refresh the page.", code: String(n) };
  if (n >= 1000 && n < 6000) return { kind: "stale", text: STALE, code: String(n) };
  return null;
}

const faucet = (c: ErrCtx) => (c.faucet ? " Get test coins with Faucet at the top." : "");
function shortCoin(c: ErrCtx): Plain {
  const what = c.coin ? `Not enough ${c.coin}.` : "Not enough of the coin in your wallet.";
  const more = c.need && c.coin ? ` You need about ${c.need} more.` : "";
  return { kind: "short", text: `${what}${more}${faucet(c)}` };
}

/** All the text an error carries: its message, logs and causes, one string. */
function textOf(e: unknown, depth = 0): { msg: string; all: string } {
  if (e == null) return { msg: "", all: "" };
  if (typeof e === "string") return { msg: e, all: e };
  if (typeof e !== "object") return { msg: String(e), all: String(e) };
  const o = e as Record<string, unknown>;
  const msg = typeof o.message === "string" ? o.message : "";
  const parts = [msg, typeof o.name === "string" ? o.name : ""];
  for (const k of ["logs", "transactionLogs"]) { try { const v = o[k]; if (Array.isArray(v)) parts.push(v.join("\n")); } catch { /* a getter that throws */ } }
  for (const k of ["transactionMessage", "details"]) if (typeof o[k] === "string") parts.push(o[k] as string);
  if (depth < 3) for (const k of ["error", "cause", "originalError"]) if (o[k] && o[k] !== e) parts.push(textOf(o[k], depth + 1).all);
  if (!msg && parts.join("").trim() === "") try { parts.push(JSON.stringify(e)); } catch { /* circular */ }
  return { msg, all: parts.join("\n") };
}

/** The program error number in the text, if any: hex, decimal or by name. */
function codeOf(all: string): { name?: string; num?: number; programLog: boolean } {
  const named = all.match(/Error Code: (\w+)/);
  const hex = all.match(/custom program error: 0x([0-9a-f]+)/i);
  const dec = all.match(/"Custom"\s*:\s*(\d+)/) ?? all.match(/Error Number: (\d+)/);
  const num = hex ? parseInt(hex[1]!, 16) : dec ? Number(dec[1]) : undefined;
  return { name: named?.[1], num, programLog: !!hex || !!dec };
}

const DECLINED = /user rejected|rejected the request|request rejected|declined|denied|cancel+ed by (the )?user|user cancel|transaction (was )?cancel+ed|walletwindowclosed|window closed|popup closed|plugin closed/i;
const NETWORK = /blockhash not found|block ?height exceeded|has expired|expired blockhash|did not include the transaction in time|ran out of time|failed to fetch|fetch failed|networkerror|network request failed|\b(429|502|503)\b(?!\s+of\b)|too many requests|service unavailable|bad gateway|timed? ?out|econnreset|socket hang up|node is behind|load failed/i;
const RAW = /\n|\bprogram\b|compute units|0x[0-9a-f]+|simulation|program error|instruction|custom|error code|logs?:|failed:|\{|\}|\[|\]|undefined|null|NaN|TypeError|cannot read/i;

/** One short sentence for any error a send can throw. */
export function plainError(e: unknown, c: ErrCtx = {}): Plain {
  const { msg, all } = textOf(e);
  const name = typeof (e as { name?: unknown })?.name === "string" ? (e as { name: string }).name : "";
  // The wallet: a no, a closed window, a locked or missing wallet.
  if (DECLINED.test(all) || (e as { code?: number })?.code === 4001) return { kind: "declined", text: "You said no in your wallet. Nothing was sent." };
  if (/connect a wallet first|wallet not connected|WalletNotConnected/i.test(all)) return { kind: "wallet", text: "Connect your wallet first." };
  if (/WalletNotReady|wallet.*not (ready|installed)|WalletDisconnected|WalletSignTransaction/i.test(all) && !/custom program error|"Custom"/.test(all)) return { kind: "wallet", text: "Your wallet did not answer. Open it and try again." };
  // Sent, fate unknown: say so, never "failed".
  if (name === "Unconfirmed" || /may still go through/i.test(msg)) return { kind: "unsure", text: "It may still go through. Check again in a moment." };
  if (/already been processed|AlreadyProcessed/i.test(all)) return { kind: "unsure", text: "That already went through. Refresh to see it." };
  // The program's own no.
  const code = codeOf(all);
  const byName = code.name && code.name in PROGRAM ? (code.name as ProgramError) : undefined;
  const byNum = code.num !== undefined && code.num >= 6000 && code.num < 6000 + PROGRAM_ERRORS.length ? PROGRAM_ERRORS[code.num - 6000] : undefined;
  const pe = byName ?? byNum;
  if (pe) { const [kind, text] = PROGRAM[pe]; return { kind, text, code: pe }; }
  if (code.num !== undefined && code.num >= 6000) return { kind: "program", text: "Stook could not do that. Refresh and try again.", code: String(code.num) };
  if (code.name === "AccountNotInitialized") return anchorError(3012, c)!;
  if (code.num !== undefined && code.num >= 100) { const a = anchorError(code.num, c); if (a) return a; }
  // Money: SOL for the fee, or the coin itself.
  if (/no record of a prior credit|insufficient lamports|insufficient funds for (fee|rent)|InsufficientFundsForFee|InsufficientFundsForRent|insufficient sol/i.test(all)) return { kind: "fee", text: c.faucet ? "Not enough SOL for the network fee. Tap Get test coins, it adds a little SOL." : "Not enough SOL for the network fee. Add a little SOL and try again." };
  if (/insufficient funds|insufficient balance/i.test(all) || code.num === 1) return shortCoin(c);
  // Too much in one go.
  if (/too large|encoding overruns|exceeds? .*size/i.test(all)) return { kind: "small", text: "That is too much to send at once. Try a smaller one." };
  if (/exceeded CUs|comput\w* budget exceeded|exceeded maximum compute/i.test(all)) return { kind: "small", text: "That took too much work for one send. Try a smaller amount." };
  // The network.
  if (NETWORK.test(all)) return { kind: "network", text: "The network is busy. Nothing was sent. Try again." };
  if (code.num !== undefined || /simulation failed|transaction failed|InstructionError/i.test(all)) return { kind: "program", text: "It would not go through. Nothing was sent. Try again." };
  // Our own sentences pass through; anything raw does not.
  const m = msg.trim();
  if (m && m.length <= 160 && /^[A-Z]/.test(m) && !RAW.test(m)) return { kind: "other", text: /[.!?]$/.test(m) ? m : `${m}.` };
  return { kind: "other", text: "Something went wrong. Nothing was sent. Try again." };
}
