//! Errors of `sooth_core`. Numbered from 6000 by Anchor, in declaration order;
//! append, never reorder.

use anchor_lang::prelude::*;

#[error_code]
pub enum SoothCoreError {
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("Slippage: the trade moved past the limit given")]
    SlippageExceeded,
    #[msg("Caller is not authorized for this action")]
    Unauthorized,
    #[msg("Protocol is paused; trading, new liquidity and market creation are disabled")]
    ProtocolPaused,
    #[msg("No authority transfer is pending")]
    NoPendingAuthority,

    // ── Quote mints ──────────────────────────────────────────────────────────
    #[msg("Mint carries a Token-2022 extension that cannot be custodied")]
    UnsupportedMintExtension,
    #[msg("Mint gives its issuer power over holders; the protocol authority must approve it first")]
    MintNeedsApproval,

    // ── Oracle settlement ────────────────────────────────────────────────────
    // Each is its own code so a keeper can tell "post a fresher update and
    // retry" apart from "this feed cannot settle this market".
    #[msg("Oracle account is not owned by the Pyth receiver program")]
    OracleWrongOwner,
    #[msg("Oracle account is not a PriceUpdateV2")]
    OracleAccountMalformed,
    #[msg("Oracle price is for a different feed than the market committed to")]
    OracleWrongFeed,
    #[msg("Oracle update carries fewer guardian signatures than required")]
    OracleUnderVerified,
    #[msg("Oracle price is older than the market allows, or from the future")]
    OracleStale,
    #[msg("Oracle price is not positive")]
    OracleNonPositive,
    #[msg("Oracle confidence interval is wider than the market allows")]
    OracleTooUncertain,
    #[msg("Oracle update is not the first one at the settlement instant")]
    OracleNotTheSettlementInstant,
    #[msg("Oracle price exponent differs from the one the grid was centred on")]
    OracleExponentChanged,

    // ── Ladder markets ───────────────────────────────────────────────────────
    #[msg("Unknown step tier")]
    LadderBadTier,
    #[msg("Fee is above the ladder maximum")]
    LadderBadFee,
    #[msg("A round must be started at least fifteen minutes before it settles")]
    LadderBadTimes,
    #[msg("Seed is below one whole quote token")]
    LadderSeedTooSmall,
    #[msg("Ladder is not in its seeding phase")]
    LadderNotSeeding,
    #[msg("Ladder is not open for trading")]
    LadderNotOpen,
    #[msg("Trade size is zero")]
    LadderZeroTrade,
    #[msg("Position holds fewer shares than the sale")]
    LadderInsufficientShares,
    #[msg("Pool cash would not cover its largest payout")]
    LadderInsolvent,
    #[msg("Ladder cannot be settled yet, or already was")]
    LadderNotSettleable,
    #[msg("Ladder cannot be voided: it can still open or settle")]
    LadderNotVoidable,
    #[msg("Ladder is neither settled nor void")]
    LadderNotFinal,
    #[msg("Account does not belong to this ladder or owner")]
    LadderWrongAccount,
    #[msg("Ladder takes liquidity only while seeding or open, before lock")]
    LadderNotJoinable,
    #[msg("A trade landed since this join was priced; read the curve again")]
    LadderCurveMoved,
    #[msg("Less arrived in the vault than the deposit requires; the mint's transfer fee changed")]
    LadderDepositShort,
    #[msg("This deposit would make the pool deeper than its arithmetic allows")]
    LadderTooDeep,
    #[msg("This series is not starting new rounds")]
    SeriesInactive,
    #[msg("Not a series the program can run: bad clock, close or volatility")]
    SeriesBadParams,
    #[msg("The round still has positions or deposits to pay out")]
    LadderNotClosable,
    #[msg("This position is owed a payout; its owner collects it")]
    LadderPositionOwed,
    #[msg("Only the owner can collect this until 30 days after the round's close")]
    LadderNotYours,
    #[msg("This series has learned from fewer than 20 closes; its rounds open once it has")]
    SeriesWarmingUp,
    #[msg("This close, or a later one, has already been observed")]
    SeriesAlreadyObserved,
    #[msg("Closes are taken in order: this is not the next one, or not a close this series may start from")]
    SeriesOutOfOrder,
    #[msg("The series has not yet learned the latest close before this round opens; it will within minutes")]
    SeriesNotCaughtUp,
    #[msg("This round can still settle: its close has a valid Pyth update")]
    LadderStillSettleable,
    #[msg("The house's money is in a round; this waits for the round to finish")]
    HouseBusy,
    #[msg("The house is not in a round")]
    HouseIdle,
    #[msg("The house holds too little to fund a round: at least one whole token")]
    HouseTooSmall,
    #[msg("Pass the record of the epoch this stake's queued entry belongs to")]
    HouseEpochMissing,
    #[msg("More shares than this stake holds")]
    HouseNotEnoughShares,
    #[msg("This round is the house's: deposit in the house instead")]
    HouseRoundJoin,
    #[msg("This anchor is not on the list a coin may be listed on")]
    ListAnchorInactive,
    #[msg("The seed must be at least 0.5% of the coin's supply, and one whole coin")]
    ListSeedTooSmall,
    #[msg("The seed may be at most 5% of the coin's supply")]
    ListSeedTooLarge,
    #[msg("This house is not a listing waiting to go live")]
    ListNotPending,
    #[msg("This listing was turned down")]
    ListRejected,
    #[msg("A listing goes live a day after it is made")]
    ListNotYet,
    #[msg("A listed coin's seed stays in its house for a week")]
    HouseStakeLocked,
    #[msg("Only a pool-fed series still warming up may be seeded")]
    SeriesNotSeedable,
    #[msg("A posted price may be closed only once it is too old to post again")]
    PostedTooYoung,
    #[msg("This pot lost a fifth of its value from its peak: no new rounds until the protocol rearms it")]
    HousePaused,
    #[msg("This house funds several rounds at once: collect each with house_collect_round")]
    HouseMultiOnly,
    #[msg("The pot drains once a day: no round may close in the hour after the drain, nor start before the pot has drained")]
    HouseInDrain,

    // ── Cone combos ──────────────────────────────────────────────────────────
    #[msg("Combos run only on a warmed-up pot with a live round")]
    ComboNotPot,
    #[msg("A combo has 2 to 4 legs, each a band of a live round, closes rising, stake at least 0.01 coin")]
    ComboBadLegs,
    #[msg("A leg is not tradeable, or is less than 180 seconds before its lock")]
    ComboLegLate,
    #[msg("The pot is full for combos right now, or this combo pays too much for it")]
    ComboTooBig,
    #[msg("This line pays under 1.1x as a combo")]
    ComboNotWorth,
    #[msg("A combo must be the only sooth_core instruction in its transaction, and not called by another program")]
    ComboNotAlone,
    #[msg("Account does not belong to this combo or this pot")]
    ComboWrongAccount,
    #[msg("A leg of this combo is still open")]
    ComboNotDone,
    #[msg("A combo of this pot is still open: settle it before the pot drains")]
    ComboOpen,
}
