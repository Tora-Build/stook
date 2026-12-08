//! A house: one standing pool of liquidity per series that funds the series'
//! rounds one after another, so depositors stay in from day to day without
//! joining each round by hand.
//!
//! # Lifecycle
//!
//! ```text
//!   idle ──house_join──▶ in a round ──(round settles or voids)──house_collect──▶ idle
//!    ▲                                                                            │
//!    └────────────────────────────────────────────────────────────────────────────┘
//! ```
//!
//! The house is a depositor like any other: it joins a round as one tranche
//! (`LadderTranche`, owned by the house's address) and is paid by the round's
//! own rules. Depositors hold SHARES of the house. While the house is idle a
//! deposit mints and a withdrawal pays at once, at the share price of the
//! moment. While its money is in a round nobody knows that price, so deposits
//! and withdrawals queue and are all processed at one price, the price after
//! the round's result, when the house collects (`HouseEpoch`). Each depositor's
//! entry is booked lazily, on their next call, from that epoch's record.
//!
//! The house never chooses anything: it joins only a round nobody has traded
//! yet (its odds are the opening prior) and is collected from by anyone once
//! the round is final.
//!
//! # How much goes into a round
//!
//! A market maker that quotes all day loses to traders who know where the
//! price is going, and fees make that back only when ordinary trading is large
//! next to the depth (`scripts/backtest/`: with the 2%-to-5% fee the house
//! breaks even at about three times its depth in daily volume). More capital
//! buys more depth, not more trading, so the house takes into each round only
//! `commit_for`: `HOUSE_FEE_MULTIPLE` times its recent fee income per round,
//! which at the average fee is about a third of the volume, never less than a
//! tenth of what it holds and never more than all of it. The rest waits in the
//! vault and still belongs to the shares. A house with no fee history yet
//! takes everything, as there is nothing to size by.

use anchor_lang::prelude::*;

pub const HOUSE_SEED: &[u8] = b"house";
pub const HOUSE_VAULT_SEED: &[u8] = b"house_vault";
pub const HOUSE_STAKE_SEED: &[u8] = b"house_stake";
pub const HOUSE_EPOCH_SEED: &[u8] = b"house_epoch";

/// Shares a fresh house mints per quote base unit, and the virtual shares
/// against the first-depositor inflation attack: the price is
/// `(assets + 1) / (shares + VIRTUAL_SHARES)`, so a donation straight to the
/// vault cannot make one share worth more than a deposit can buy.
pub const VIRTUAL_SHARES: u128 = 1_000_000;

/// A round gets at most this many times the house's average fee income per
/// round: about a third of the day's volume at the average LP fee (2.2%).
pub const HOUSE_FEE_MULTIPLE: u64 = 15;
/// A round gets at least this fraction of what the house holds (1/10), so a
/// quiet house still makes a market worth trading.
pub const HOUSE_MIN_COMMIT_DIV: u64 = 10;
/// The fee average weighs the last round 1/7: about a week of daily rounds.
pub const HOUSE_FEE_EMA_DIV: u64 = 7;

#[account]
#[derive(Debug)]
pub struct House {
    pub series: Pubkey,
    pub quote_mint: Pubkey,
    /// The house's token account, owned by the house's address.
    pub vault: Pubkey,
    /// The round the house's money is in; the default key while idle.
    pub round: Pubkey,
    /// Who paid the rent of the house's tranche in `round`; gets it back.
    pub rent_payer: Pubkey,

    /// Capital that belongs to the shares and is in the vault now. Excludes
    /// queued deposits and processed withdrawals waiting to be claimed.
    pub assets: u64,
    /// What the house took into `round`.
    pub in_round: u64,
    /// Queued deposits, in the vault, minted at the next collect.
    pub pending_deposits: u64,
    /// Processed withdrawals not yet claimed, in the vault.
    pub claimable: u64,

    pub total_shares: u128,
    /// Shares queued to be withdrawn at the next collect. Still counted in
    /// `total_shares`, so they bear the round's result.
    pub pending_withdraw_shares: u128,

    /// Rounds collected so far. A queued entry belongs to the epoch in force
    /// when it was queued and is processed when that epoch ends.
    pub epoch: u32,
    /// Bumped when a round leaves the shares worth nothing: the old shares
    /// stay void and new capital starts a fresh generation.
    pub generation: u32,
    /// Index of the last round the house joined.
    pub last_index: u32,

    pub bump: u8,
    pub vault_bump: u8,
    /// The house's fee income per settled round, averaged (`next_fee_ema`);
    /// 0 until its first round with fees. Sizes each round (`commit_for`).
    pub fee_ema: u64,
    /// A listed coin's house (`coin_list`): when its series may go live
    /// (`coin_activate`); `HOUSE_REJECTED` if the protocol turned it down;
    /// 0 for every other house, and once live.
    pub opens_after: i64,
    /// A multi house (`is_multi`): how many of its rounds hold its money now.
    /// Always 0 on a daily house. (The first byte of what was `_reserved`.)
    pub live_rounds: u8,
    /// A multi house: the highest share price (`share_price`) seen at a
    /// collect, the mark the drawdown pause is measured from. 0 until the
    /// first start, and after a round wipes the shares.
    pub peak_price: u64,
    /// A multi house: the drain day (`drain_day`) on which the house last had
    /// no live round. A start is refused until the house has drained on the
    /// day of the start.
    pub drained_day: u32,
    pub _reserved: [u8; 3],
}

impl House {
    pub const SPACE: usize = 8 + 32 * 5 + 8 * 4 + 16 * 2 + 4 * 3 + 1 + 1 + 8 + 8 + 16;

    pub fn idle(&self) -> bool {
        self.round == Pubkey::default()
    }
}

// ── the multi house: one pot that funds a short series' overlapping rounds ──
//
// A house whose series runs rounds of fifteen minutes or less (`is_pot`) funds
// several rounds at once from one fund: each round gets a small slice of it
// (`multi_commit`), so a loss in one round costs the fund little, and the
// money never leaves the house's vault between rounds. Deposits and
// withdrawals queue until the daily drain: the moment no round is live, so
// they are priced on booked results only. A fall of 20% from the peak share
// price stops new rounds until the protocol authority rearms the house.

/// The longest series period whose house is a multi house. A longer series
/// keeps the daily flow: the drain window grows with the round, and an hourly
/// or longer pot would lose hours of rounds after each drain.
pub const POT_MAX_PERIOD_SECS: u32 = 900;

/// Is a house of a series with this period a multi house? Devnet only for
/// now: a mainnet build keeps every house on the daily flow.
pub fn is_pot(period_secs: u32) -> bool {
    !cfg!(feature = "mainnet") && period_secs > 0 && period_secs <= POT_MAX_PERIOD_SECS
}

/// An opened multi round with no proof that it cannot settle voids this long
/// after its close (not `VOID_FALLBACK_SECS`): while one round is stuck the
/// house cannot drain, so every deposit and withdrawal waits on it.
pub const POT_VOID_FALLBACK_SECS: i64 = 2 * 60 * 60;

/// Each round of a multi house takes 1% of the fund.
pub const MULTI_COMMIT_DIV: u64 = 100;
/// At most this many rounds of a multi house hold its money at once.
pub const MULTI_MAX_LIVE: u8 = 8;
/// A multi round may be started at most this long before it opens.
pub const MULTI_START_LEAD_SECS: i64 = 600;
/// The drain instant: this second of each UTC day (00:00).
pub const MULTI_DRAIN_SECS_OF_DAY: i64 = 0;
/// New rounds stop when the share price is 20% under its peak.
pub const DRAWDOWN_PAUSE_BPS: u64 = 2_000;
/// The share price's scale: value per share, times 10^12.
pub const PRICE_SCALE: u128 = 1_000_000_000_000;

const DAY_SECS: i64 = 86_400;

/// What a multi house puts into one round: 1% of everything behind the shares
/// (in the vault and in live rounds), never more than what is in the vault.
pub fn multi_commit(assets: u64, in_round: u64) -> u64 {
    let fund = assets as u128 + in_round as u128;
    ((fund / MULTI_COMMIT_DIV as u128) as u64).min(assets)
}

/// The value of one share, scaled by `PRICE_SCALE`, as `assets_for` prices
/// it: `(value + 1) / (shares + VIRTUAL_SHARES)`. Saturates at `u64::MAX`.
pub fn share_price(value: u64, total_shares: u128) -> u64 {
    let v = (value as u128 + 1).saturating_mul(PRICE_SCALE) / total_shares.saturating_add(VIRTUAL_SHARES);
    u64::try_from(v).unwrap_or(u64::MAX)
}

/// Is `price` more than `DRAWDOWN_PAUSE_BPS` under `peak`? Never with no peak.
pub fn drawn_down(price: u64, peak: u64) -> bool {
    peak > 0 && (price as u128) * 10_000 < (peak as u128) * (10_000 - DRAWDOWN_PAUSE_BPS as u128)
}

/// The drain day an instant falls in: day N runs from drain N to drain N+1.
pub fn drain_day(t: i64) -> u32 {
    (t - MULTI_DRAIN_SECS_OF_DAY).div_euclid(DAY_SECS).clamp(0, u32::MAX as i64) as u32
}

/// How far ahead of its close a multi round may be started: one span (or the
/// least a round may run, `MIN_ROUND_SECS`, for a series of a minute or
/// two), plus `MULTI_START_LEAD_SECS`.
pub fn multi_reach(span: i64) -> i64 {
    span.max(crate::instructions::ladder::MIN_ROUND_SECS) + MULTI_START_LEAD_SECS
}

/// Is a round closing at `settles_at` inside the drain window? A round that
/// closes in `(D, D + multi_reach(span)]` (D the last drain instant at or
/// before its close) could be live at D or be started before the house has
/// drained, so none may.
pub fn in_drain(settles_at: i64, span: i64) -> bool {
    let d = settles_at - (settles_at - MULTI_DRAIN_SECS_OF_DAY).rem_euclid(DAY_SECS);
    settles_at > d && settles_at <= d + multi_reach(span)
}

/// One depositor's stake in one house.
#[account]
#[derive(Debug)]
pub struct HouseStake {
    pub house: Pubkey,
    pub owner: Pubkey,
    pub shares: u128,
    /// Shares queued to be withdrawn at the end of `pending_epoch`.
    pub pending_withdraw: u128,
    /// A deposit queued to be minted at the end of `pending_epoch`.
    pub pending_deposit: u64,
    /// Booked withdrawals, ready to be claimed.
    pub claimable: u64,
    pub pending_epoch: u32,
    /// The house generation `shares` belong to.
    pub generation: u32,
    pub bump: u8,
    /// No withdrawal before this time: a listed coin's seed (`coin_list`).
    /// 0 for every other stake.
    pub locked_until: i64,
    pub _reserved: [u8; 8],
}

impl HouseStake {
    pub const SPACE: usize = 8 + 32 * 2 + 16 * 2 + 8 * 2 + 4 * 2 + 1 + 8 + 8;

    pub fn has_pending(&self) -> bool {
        self.pending_deposit > 0 || self.pending_withdraw > 0
    }
}

/// The one price an epoch's queue was processed at. Written once, at collect.
#[account]
#[derive(Debug)]
pub struct HouseEpoch {
    pub house: Pubkey,
    pub epoch: u32,
    /// The shares' capital and the share count after the round, before the
    /// queue: the price every queued entry of this epoch is booked at.
    pub assets: u64,
    pub shares: u128,
    /// The round left the shares worth nothing: queued withdrawals are paid
    /// nothing and queued deposits start the next generation.
    pub wiped: bool,
    /// The house's generation once this epoch was processed.
    pub generation: u32,
    pub bump: u8,
}

impl HouseEpoch {
    pub const SPACE: usize = 8 + 32 + 4 + 8 + 16 + 1 + 4 + 1;
}

// ── share price, pure and tested below ──────────────────────────────────────

/// Shares `amount` buys at `(assets, shares)`. Floors: the depositor gets no
/// more than they paid for.
pub fn shares_for(amount: u64, assets: u64, shares: u128) -> Option<u128> {
    // Full width: a 9-decimal coin's shares times a large deposit pass u128
    // long before the shares themselves do.
    crate::math::wad::mul_div_floor(amount as u128, shares.checked_add(VIRTUAL_SHARES)?, assets as u128 + 1)
}

/// Capital `n` shares redeem for at `(assets, shares)`. Floors: the house
/// keeps the rounding.
pub fn assets_for(n: u128, assets: u64, shares: u128) -> Option<u64> {
    let v = crate::math::wad::mul_div_floor(n, assets as u128 + 1, shares.checked_add(VIRTUAL_SHARES)?)?;
    u64::try_from(v).ok().map(|v| v.min(assets))
}

/// What the house takes into its next round out of `assets`, given its
/// average fee income per round.
pub fn commit_for(assets: u64, fee_ema: u64) -> u64 {
    if fee_ema == 0 {
        return assets;
    }
    fee_ema.saturating_mul(HOUSE_FEE_MULTIPLE).max(assets / HOUSE_MIN_COMMIT_DIV).min(assets)
}

/// The fee average after a settled round that paid the house `fees`.
pub fn next_fee_ema(ema: u64, fees: u64) -> u64 {
    if ema == 0 {
        return fees;
    }
    ema - ema / HOUSE_FEE_EMA_DIV + fees / HOUSE_FEE_EMA_DIV
}

/// What processing one epoch's whole queue does to the house: the price, then
/// withdrawals out, then deposits in. Returns `(paid, minted, wiped)`.
pub fn process_queue(h: &mut House) -> Option<(u64, u128, bool)> {
    // Nothing behind the shares: they are void, and new capital starts over.
    let wiped = h.assets == 0 && h.total_shares > 0;
    if wiped {
        h.generation = h.generation.checked_add(1)?;
        h.total_shares = 0;
        h.pending_withdraw_shares = 0;
    }
    // One price for the whole queue, both ways. The withdrawals floor, so what
    // stays behind is worth at least that price per share, and the deposits
    // minted at it dilute nobody by more than that rounding.
    let paid = assets_for(h.pending_withdraw_shares, h.assets, h.total_shares)?;
    let minted = shares_for(h.pending_deposits, h.assets, h.total_shares)?;
    h.assets = h.assets - paid + h.pending_deposits;
    h.total_shares = h.total_shares - h.pending_withdraw_shares + minted;
    h.claimable = h.claimable.checked_add(paid)?;
    h.pending_deposits = 0;
    h.pending_withdraw_shares = 0;
    Some((paid, minted, wiped))
}

/// Book a stake's queued entry at its epoch's price, the same arithmetic as
/// `process_queue` per entry. Each entry floors, so the stakes of an epoch
/// together never take more than the house set aside for them.
pub fn book_from_epoch(s: &mut HouseStake, e: &HouseEpoch) -> Option<()> {
    let (paid, minted) = if e.wiped {
        // Shares were void: the withdrawal is worth nothing, the deposit
        // mints at a fresh house's price.
        s.shares = 0;
        (0, shares_for(s.pending_deposit, 0, 0)?)
    } else {
        (
            assets_for(s.pending_withdraw, e.assets, e.shares)?,
            shares_for(s.pending_deposit, e.assets, e.shares)?,
        )
    };
    s.shares = s.shares.checked_sub(if e.wiped { 0 } else { s.pending_withdraw })?.checked_add(minted)?;
    s.claimable = s.claimable.checked_add(paid)?;
    s.pending_deposit = 0;
    s.pending_withdraw = 0;
    s.generation = e.generation;
    Some(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_round_is_sized_to_the_fees() {
        use super::{commit_for, next_fee_ema};
        // no history: everything
        assert_eq!(commit_for(1_000, 0), 1_000);
        // 15x the fee average, inside [a tenth, all]
        assert_eq!(commit_for(1_000, 20), 300);
        assert_eq!(commit_for(1_000, 1), 100);
        assert_eq!(commit_for(1_000, 500), 1_000);
        // the first round sets the average; later ones move it a seventh
        assert_eq!(next_fee_ema(0, 70), 70);
        assert_eq!(next_fee_ema(70, 0), 60);
        assert_eq!(next_fee_ema(70, 140), 80);
    }

    use super::*;

    #[test]
    fn a_large_queue_on_a_nine_decimal_coin_still_processes() {
        // 20M tokens at 9 decimals in the house, 20M more queued: the product
        // passes u128, the shares do not.
        let mut h = house();
        h.assets = 20_000_000 * 1_000_000_000;
        h.total_shares = shares_for(h.assets, 0, 0).unwrap();
        h.pending_deposits = 20_000_000 * 1_000_000_000;
        let (paid, minted, wiped) = process_queue(&mut h).unwrap();
        assert_eq!((paid, wiped), (0, false));
        assert!(minted > 0 && h.assets == 40_000_000 * 1_000_000_000);
        // The same deposit, priced the same: worth what was paid, to rounding.
        assert!(h.assets / 2 - assets_for(minted, h.assets, h.total_shares).unwrap() <= 1);
    }

    fn house() -> House {
        House {
            series: Pubkey::default(),
            quote_mint: Pubkey::default(),
            vault: Pubkey::default(),
            round: Pubkey::default(),
            rent_payer: Pubkey::default(),
            assets: 0,
            in_round: 0,
            pending_deposits: 0,
            claimable: 0,
            total_shares: 0,
            pending_withdraw_shares: 0,
            epoch: 0,
            generation: 0,
            last_index: 0,
            bump: 0,
            vault_bump: 0,
            fee_ema: 0,
            opens_after: 0,
            live_rounds: 0,
            peak_price: 0,
            drained_day: 0,
            _reserved: [0; 3],
        }
    }

    #[test]
    fn the_layout_is_unchanged() {
        // The new fields fill the old 16 reserved bytes exactly.
        assert_eq!(House::SPACE, 8 + 32 * 5 + 8 * 4 + 16 * 2 + 4 * 3 + 1 + 1 + 8 + 8 + 16);
        let mut h = house();
        h.opens_after = -2;
        let mut buf = Vec::new();
        h.try_serialize(&mut buf).unwrap();
        assert_eq!(buf.len(), House::SPACE);
        // A house written before the change: its reserved block is all zeros.
        let opens_at = House::SPACE - 16 - 8;
        assert_eq!(&buf[opens_at..opens_at + 8], &(-2i64).to_le_bytes());
        assert!(buf[House::SPACE - 16..].iter().all(|b| *b == 0));
        let back = House::try_deserialize(&mut &buf[..]).unwrap();
        assert_eq!((back.live_rounds, back.peak_price, back.drained_day, back.opens_after), (0, 0, 0, -2));
        // And the new fields land in that block, in order.
        let mut h = house();
        h.live_rounds = 7;
        h.peak_price = 0x0102_0304_0506_0708;
        h.drained_day = 0x0a0b_0c0d;
        let mut buf = Vec::new();
        h.try_serialize(&mut buf).unwrap();
        let tail = &buf[House::SPACE - 16..];
        assert_eq!(tail[0], 7);
        assert_eq!(&tail[1..9], &0x0102_0304_0506_0708u64.to_le_bytes());
        assert_eq!(&tail[9..13], &0x0a0b_0c0du32.to_le_bytes());
        assert_eq!(&tail[13..], &[0, 0, 0]);
    }

    #[test]
    fn only_a_short_series_on_devnet_is_a_pot() {
        use super::is_pot;
        let devnet = !cfg!(feature = "mainnet");
        assert_eq!(is_pot(900), devnet);
        assert_eq!(is_pot(60), devnet);
        assert!(!is_pot(0), "a daily series keeps the daily flow");
        assert!(!is_pot(3_600), "an hourly series keeps the daily flow");
        assert!(!is_pot(86_400));
    }

    #[test]
    fn a_multi_round_takes_one_percent_of_the_fund() {
        assert_eq!(multi_commit(100_000, 0), 1_000);
        // Money in live rounds counts toward the fund.
        assert_eq!(multi_commit(96_000, 4_000), 1_000);
        // Never more than the vault holds for the shares.
        assert_eq!(multi_commit(500, 99_500), 500);
        assert_eq!(multi_commit(99, 0), 0);
        assert_eq!(multi_commit(u64::MAX, u64::MAX), (((u64::MAX as u128) * 2 / 100) as u64).min(u64::MAX));
    }

    #[test]
    fn the_share_price_matches_assets_for() {
        let shares = shares_for(100_000, 0, 0).unwrap();
        let p = share_price(100_000, shares);
        assert_eq!(p, ((100_001u128 * PRICE_SCALE) / (shares + VIRTUAL_SHARES)) as u64);
        // A fresh house: one base unit buys a million shares.
        assert_eq!(share_price(0, 0), (PRICE_SCALE / VIRTUAL_SHARES) as u64);
        // Saturates instead of wrapping.
        assert_eq!(share_price(u64::MAX, 0), u64::MAX);
        // A gain raises it, a loss lowers it.
        assert!(share_price(110_000, shares) > p && share_price(90_000, shares) < p);
    }

    #[test]
    fn the_pause_trips_past_a_fifth_off_the_peak() {
        assert!(!drawn_down(0, 0));
        assert!(!drawn_down(1, 0));
        assert!(!drawn_down(8_000, 10_000)); // exactly 20% off: still runs
        assert!(drawn_down(7_999, 10_000));
        assert!(!drawn_down(12_000, 10_000));
        assert!(!drawn_down(u64::MAX, u64::MAX));
        assert!(drawn_down(u64::MAX / 2, u64::MAX));
    }

    #[test]
    fn the_drain_window_follows_each_drain_instant() {
        let d = 1_780_617_600i64; // a midnight UTC
        assert_eq!(d % 86_400, 0);
        let span = 3_600;
        // The round that closes at the drain is the last live one.
        assert!(!in_drain(d, span));
        // From just after it to span + lead later, none.
        assert!(in_drain(d + 1, span));
        assert!(in_drain(d + 900, span));
        assert!(in_drain(d + span + 600, span));
        assert!(!in_drain(d + span + 601, span));
        // On a 15-minute grid: closes at 00:15 .. 01:10 are out, 01:15 is in.
        assert!(in_drain(d + 4_200, span) && !in_drain(d + 4_500, span));
        // A one-minute series reaches the fifteen minutes a round must run.
        assert_eq!(multi_reach(240), 1_500);
        assert_eq!(multi_reach(3_600), 4_200);
        assert!(in_drain(d + 1_500, 240) && !in_drain(d + 1_501, 240));
        // Late in the day is fine.
        assert!(!in_drain(d - 900, span));
        assert!(!in_drain(d + 43_200, span));
        // Drain days turn at the drain instant.
        assert_eq!(drain_day(d) , drain_day(d - 1) + 1);
        assert_eq!(drain_day(d + 86_399), drain_day(d));
        assert_eq!(drain_day(-5), 0);
    }

    #[test]
    fn a_fresh_house_mints_a_million_shares_per_unit_and_redeems_them_whole() {
        let s = shares_for(1_000_000, 0, 0).unwrap();
        assert_eq!(s, 1_000_000 * VIRTUAL_SHARES);
        assert_eq!(assets_for(s, 1_000_000, s).unwrap(), 1_000_000);
    }

    #[test]
    fn a_donation_cannot_price_the_next_depositor_out() {
        // The attacker deposits one unit, then sends a million straight to the
        // vault (the books would not even see it; here we grant it anyway).
        let sh = shares_for(1, 0, 0).unwrap();
        let minted = shares_for(1_000_000, 1_000_001, sh).unwrap();
        assert!(minted > 0, "the victim got no shares");
        let back = assets_for(minted, 2_000_001, sh + minted).unwrap();
        assert!(back >= 999_000, "victim lost {} to the donation", 1_000_000 - back);
    }

    #[test]
    fn the_queue_is_processed_at_the_price_after_the_round() {
        let mut h = house();
        h.assets = 1_000;
        h.total_shares = shares_for(1_000, 0, 0).unwrap();
        // The round lost 10%. Half the shares asked out; 500 queued in.
        h.assets = 900;
        h.pending_withdraw_shares = h.total_shares / 2;
        h.pending_deposits = 500;
        let (paid, minted, wiped) = process_queue(&mut h).unwrap();
        assert!(!wiped);
        assert!((449..=450).contains(&paid), "paid {paid}");
        assert_eq!(h.assets, 900 - paid + 500);
        assert_eq!(h.claimable, paid);
        // The newcomer's shares are worth what they paid, to the unit.
        let worth = assets_for(minted, h.assets, h.total_shares).unwrap();
        assert!((499..=500).contains(&worth), "worth {worth}");
    }

    #[test]
    fn stakes_booked_one_by_one_never_take_more_than_the_house_set_aside() {
        let mut h = house();
        let a = shares_for(333, 0, 0).unwrap();
        let b = shares_for(667, 333, a).unwrap();
        h.assets = 1_000;
        h.total_shares = a + b;
        h.assets = 1_237; // the round won
        h.pending_withdraw_shares = a + b;
        h.pending_deposits = 0;
        let e_assets = h.assets;
        let e_shares = h.total_shares;
        let (paid, _, _) = process_queue(&mut h).unwrap();
        let e = HouseEpoch { house: Pubkey::default(), epoch: 0, assets: e_assets, shares: e_shares, wiped: false, generation: 0, bump: 0 };
        let mut sa = HouseStake { house: Pubkey::default(), owner: Pubkey::default(), shares: a, pending_withdraw: a, pending_deposit: 0, claimable: 0, pending_epoch: 0, generation: 0, bump: 0, locked_until: 0, _reserved: [0; 8] };
        let mut sb = HouseStake { shares: b, pending_withdraw: b, ..sa.clone() };
        book_from_epoch(&mut sa, &e).unwrap();
        book_from_epoch(&mut sb, &e).unwrap();
        assert!(sa.claimable + sb.claimable <= paid);
        assert!(paid - (sa.claimable + sb.claimable) <= 2, "dust {}", paid - sa.claimable - sb.claimable);
        assert_eq!(sa.shares + sb.shares, 0);
    }

    #[test]
    fn a_round_that_leaves_nothing_voids_the_shares_and_starts_over() {
        let mut h = house();
        h.total_shares = shares_for(1_000, 0, 0).unwrap();
        h.assets = 0;
        h.pending_withdraw_shares = h.total_shares;
        h.pending_deposits = 50;
        let (paid, minted, wiped) = process_queue(&mut h).unwrap();
        assert!(wiped);
        assert_eq!(paid, 0);
        assert_eq!(h.generation, 1);
        assert_eq!(h.total_shares, minted);
        assert_eq!(assets_for(minted, h.assets, h.total_shares).unwrap(), 50);
    }
}
