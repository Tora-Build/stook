//! Stook's market instructions: create a ladder, open it from the oracle, trade
//! a shape on it.
//!
//! Every token movement goes through `token_interface`, so a market quotes in
//! classic SPL (USDC) or Token-2022 (xStocks, STONK) through one code path. The
//! mints Token-2022 makes dangerous are refused at creation by `token_guard`.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    self, Mint, TokenAccount, TokenInterface, TransferChecked,
};

use crate::error::SoothCoreError;
use crate::math::ladder::{apply_trade, band_width, bin_for, depth_at, liquidity_for_deposit, prior, tranche_pnl, Shape};
use crate::math::{scalar_for, wad_to_amount_ceil, wad_to_amount_floor};
use crate::oracle::{check_live_price, check_settlement_instant, read_price_update, PUSH_MAX_GAP_SECS};
use crate::posted_oracle::is_posted;
use crate::pool_oracle::{is_pool, pool_latest_price, price_for_instant, POOL_LIVE_MAX_AGE_SECS};
use crate::state::ladder::*;
use crate::state::{require_not_paused, ProtocolConfig, Series, PROTOCOL_CONFIG_SEED};

/// The fee every round charges for most of its day. Fixed rather than chosen,
/// so a round's address implies its terms and the first funder cannot poison
/// a slot for everyone.
pub const LADDER_FEE_BPS: u16 = 200;

/// The fee rises over a round's last stretch, when the close is mostly known
/// and trading against the house is sharpest: from `LADDER_FEE_BPS` six lock
/// gaps before the close, in a straight line, to `FEE_PEAK_BPS` one gap before
/// (the lock), and no higher. A daily round's gap is an hour, so 6 h to 1 h
/// out, as replayed over 4,493 real daily rounds (`scripts/backtest/house.py`):
/// 2% rising to 5% broke the house even at about 3x its deposit in daily
/// volume, where a flat 1% lost 9%. Measured in gaps, an hour-long round
/// ramps over its last 15 minutes instead of paying 5% all its life.
pub const FEE_PEAK_BPS: u16 = 500;
pub const FEE_RAMP_START_GAPS: i64 = 6;

/// The fee rate for a trade at `now` in a round locking at `locks_at` and
/// closing at `settles_at`. The gap is read from `locks_at`, which a late
/// open never moves, so the ramp is fixed when the round is made.
pub fn fee_bps_at(base: u16, now: i64, locks_at: i64, settles_at: i64) -> u16 {
    let left = settles_at - now;
    let end = (settles_at - locks_at).max(1);
    let start = end * FEE_RAMP_START_GAPS;
    let peak = FEE_PEAK_BPS.max(base) as i64;
    if left >= start {
        return base;
    }
    if left <= end {
        return peak as u16;
    }
    let base = base as i64;
    (base + (peak - base) * (start - left) / (start - end)) as u16
}

/// The longest a round trades. A round started further ahead than its span
/// waits in Seeding (deposits welcome) and opens one span before its close,
/// so its centre is read at an instant fixed by the round, not by whoever
/// started it.
pub const ROUND_SECS: i64 = 24 * 60 * 60;

/// How many rounds of a short series trade at once: each trades for four
/// periods (and never more than a day), so a fifteen-minute series has four
/// overlapping hour-long rounds, and a round funded ahead opens at the close
/// of the round four before it, on that close's price.
pub const ROUND_PERIODS: i64 = 4;

/// A series' round span: `ROUND_PERIODS` periods, at most `ROUND_SECS`. A
/// daily series (period 0) trades a day, as before.
pub fn round_span(period_secs: u32) -> i64 {
    if period_secs == 0 {
        return ROUND_SECS;
    }
    (ROUND_PERIODS * period_secs as i64).min(ROUND_SECS)
}

/// How long after its close an opened round with no proof voids: a week,
/// or `POT_VOID_FALLBACK_SECS` for a house round shorter than a day on a
/// devnet build (a multi house's round). One stuck round holds up the whole
/// pot's drain, so it may not wait a week.
pub fn void_wait(l: &Ladder) -> i64 {
    if !cfg!(feature = "mainnet") && l.shared_vault() && l.settles_at - l.opens_at < ROUND_SECS {
        crate::state::house::POT_VOID_FALLBACK_SECS
    } else {
        VOID_FALLBACK_SECS
    }
}

/// Below a day, a series' own-vault rounds thin toward the lock as house
/// rounds do (`depth_at`), and take deposits only before they open.
pub fn thins_for(period_secs: u32) -> bool {
    period_secs > 0 && (period_secs as i64) < ROUND_SECS
}

/// Opens fall on whole minutes, the grain prices are posted at.
pub const OPEN_STEP_SECS: i64 = 60;

/// The gap between the last trade and the settlement read: a twenty-fourth of
/// the trading window, between two minutes and an hour. Nobody should trade
/// against a price they can already watch forming, and the last hour of a day
/// is mostly that.
pub const LOCK_GAP_MIN_SECS: i64 = 120;
pub const LOCK_GAP_MAX_SECS: i64 = 60 * 60;

/// The earliest a round opens after it is started: enough for the keeper to
/// post the price the grid centres on.
pub const OPEN_DELAY_SECS: i64 = 60;

/// A round must be started at least this long before it settles, and at
/// most this long.
pub const MIN_ROUND_SECS: i64 = 15 * 60;
pub const MAX_LEAD_SECS: i64 = 31 * 24 * 60 * 60;

/// The widest confidence interval accepted at open: 1% of the price (as a
/// settlement step: half of 200 bps).
pub const OPEN_CONF_STEP_BPS: u16 = 200;

/// Guardian-signature floor. Devnet posts are Partial without exception (3–5
/// signatures observed, zero Full); mainnet posts are Full. 255 is unreachable
/// by a Partial update, so on mainnet only Full passes.
#[cfg(feature = "mainnet")]
pub const ORACLE_MIN_SIGNATURES: u8 = 255;
#[cfg(not(feature = "mainnet"))]
pub const ORACLE_MIN_SIGNATURES: u8 = 3;

// ── pure helpers, tested below ───────────────────────────────────────────────

/// Fee on `amount`, never zero — a dust trade that paid no fee would be a free
/// way to churn state — and never more than the amount itself, so a dust
/// position can always be sold.
pub fn fee_on(amount: u64, fee_bps: u16) -> u64 {
    let raw = (amount as u128 * fee_bps as u128 + 9_999) / 10_000;
    (raw.max(1) as u64).min(amount)
}

/// 90% to the depositors, the remainder to the protocol (half of which pays
/// whoever settles). Nothing to the round's first funder: a bonus for being
/// first could be taken with a one-token seed on every round, so the first
/// funder is simply the first depositor. The protocol takes the remainder so
/// the parts always sum to the fee exactly. (The middle element is the
/// creator's share, kept at zero so the account layout does not change.)
pub fn split_fee(fee: u64) -> (u64, u64, u64) {
    let lp = (fee as u128 * 90 / 100) as u64;
    (lp, 0, fee - lp)
}

/// Cost basis released by selling `sold` of `held` shares. Rounds up, so the
/// basis left on the position — what a void would refund — never exceeds what
/// the holder actually still has at stake.
pub fn basis_released(net_paid: u64, sold: u64, held: u64) -> u64 {
    if held == 0 {
        return 0;
    }
    let num = net_paid as u128 * sold as u128;
    (((num + held as u128 - 1) / held as u128) as u64).min(net_paid)
}

fn math<T>(r: core::result::Result<T, crate::math::MathError>) -> Result<T> {
    r.map_err(|_| error!(SoothCoreError::MathOverflow))
}

/// A tranche's depth and the odds it joined at: stored for a deposit made
/// while trading, recomputed for one made before open from its size and the
/// bell the round opened on (the same function, the same inputs, the same
/// result as `open` used). Returns `(b, w_join[k], sum_join)`.
pub fn tranche_terms(l: &Ladder, t: &LadderTranche, k: usize) -> Result<(i128, i128, i128)> {
    if t.b_wad() != 0 || l.var_bands_e9 == 0 {
        return Ok((t.b_wad(), t.join_weight(k), t.join_sum()));
    }
    let (w, sum) = math(prior(l.var_bands()))?;
    let deposit_wad = (t.deposit as i128)
        .checked_mul(scalar_for(l.quote_decimals) as i128)
        .ok_or(SoothCoreError::MathOverflow)?;
    Ok((math(liquidity_for_deposit(&w, sum, deposit_wad))?, w[k], sum))
}

/// A round's trading window, fixed by its close and the moment it was
/// started: `(opens_at, locks_at)`. Pure so the SDK and the calendar can
/// predict it. `span` is the series' (`round_span`). Started late, a round
/// opens at the next whole minute after the delay, so its opening price is a
/// minute's price, as posted; started ahead, exactly one span before its
/// close, which for a short series is an earlier round's close.
pub fn round_times(now: i64, settles_at: i64, span: i64) -> (i64, i64) {
    let soon = (now + OPEN_DELAY_SECS + OPEN_STEP_SECS - 1).div_euclid(OPEN_STEP_SECS) * OPEN_STEP_SECS;
    let opens_at = soon.max(settles_at - span);
    let gap = ((settles_at - opens_at) / 24).clamp(LOCK_GAP_MIN_SECS, LOCK_GAP_MAX_SECS);
    (opens_at, settles_at - gap)
}

/// The least a tranche may deposit: one whole quote token. Below that `b`
/// rounds toward nothing and the deposit buys no depth worth accounting for.
pub(crate) fn one_token(decimals: u8) -> Result<u64> {
    10u64.checked_pow(decimals as u32).ok_or_else(|| error!(SoothCoreError::MathOverflow))
}

/// Move `net` quote tokens from `from` into the vault, on a mint that may
/// take a transfer fee. Sends the gross the mint's fee schedule implies, then
/// believes only what the vault says arrived: the pool's books are credited
/// with `net`, and a shortfall of any size reverts. A mint whose fee authority
/// raised the rate between the quote and the send fails here rather than
/// leaving the vault holding less than the curve believes. `max_gross` caps
/// what leaves the payer's wallet, fee included: a buy's limit, a deposit's
/// signed cap. A fee raised after the quote can make a transfer fail, never
/// take more than the wallet agreed to.
pub(crate) fn pull<'info>(
    net: u64,
    max_gross: u64,
    from: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    mint: &InterfaceAccount<'info, Mint>,
    vault: &mut InterfaceAccount<'info, TokenAccount>,
    token_program: &Interface<'info, TokenInterface>,
) -> Result<()> {
    let fee = crate::token_guard::transfer_fee(&mint.to_account_info().try_borrow_data()?, Clock::get()?.epoch);
    let gross = gross_within(net, fee, max_gross)?;
    let before = vault.amount;
    token_interface::transfer_checked(
        CpiContext::new(
            token_program.to_account_info(),
            TransferChecked {
                from: from.clone(),
                mint: mint.to_account_info(),
                to: vault.to_account_info(),
                authority: authority.clone(),
            },
        ),
        gross,
        mint.decimals,
    )?;
    vault.reload()?;
    let arrived = vault.amount.checked_sub(before).ok_or(SoothCoreError::MathOverflow)?;
    require!(arrived >= net, SoothCoreError::LadderDepositShort);
    Ok(())
}

/// What must leave the payer's wallet for `net` to arrive under `fee`, if
/// that is no more than the `max_gross` they signed for.
fn gross_within(net: u64, fee: Option<(u16, u64)>, max_gross: u64) -> Result<u64> {
    let gross = crate::token_guard::gross_for(net, fee).ok_or(SoothCoreError::UnsupportedMintExtension)?;
    require!(gross <= max_gross, SoothCoreError::SlippageExceeded);
    Ok(gross)
}

/// What a payout landed as in the receiver's wallet, measured on the wallet
/// (`before` and `after` its balance), if that is at least the `min_net` they
/// signed for. The coin's transfer fee comes off on the way at the rate of
/// the moment it moves, which no quote can promise.
fn received_at_least(before: u64, after: u64, min_net: u64) -> Result<u64> {
    let got = after.checked_sub(before).ok_or(SoothCoreError::MathOverflow)?;
    require!(got >= min_net, SoothCoreError::SlippageExceeded);
    Ok(got)
}

/// Price a deposit against the curve as it stands, and book it: the tranche
/// records what it joined at, the market gains its cash and its depth.
pub(crate) fn join(l: &mut Ladder, t: &mut LadderTranche, deposit: u64) -> Result<()> {
    // Before a round opens its odds are not set yet, so a deposit records only
    // its size; `open` sizes the pool and each early deposit's depth follows
    // from its size (`tranche_terms`). A round funded under the earlier rule
    // already has depth while seeding and takes the path below.
    if l.status == STATUS_SEEDING && l.b_wad() == 0 {
        t.deposit = deposit;
        t.record_join(0, &[0; crate::math::ladder::BINS], 0, 0);
        l.cash = l.cash.checked_add(deposit).ok_or(SoothCoreError::MathOverflow)?;
        l.deposit_total = l.deposit_total.checked_add(deposit).ok_or(SoothCoreError::MathOverflow)?;
        return Ok(());
    }
    let deposit_wad = (deposit as i128)
        .checked_mul(scalar_for(l.quote_decimals) as i128)
        .ok_or(SoothCoreError::MathOverflow)?;
    let (w, sum) = l.load_curve();
    let b = math(liquidity_for_deposit(&w, sum, deposit_wad))?;
    require!(b > 0, SoothCoreError::LadderSeedTooSmall);

    t.deposit = deposit;
    t.record_join(b, &w, sum, l.acc_fee());

    // Every trade divides by B; `wad_div` is exact only up to 2^96. A pool
    // deeper than that would refuse every trade until it settled.
    let deeper = l.b_wad().checked_add(b).ok_or(SoothCoreError::MathOverflow)?;
    require!(deeper as u128 <= crate::math::wad::MAX_WAD_DIVISOR, SoothCoreError::LadderTooDeep);
    l.set_b_wad(deeper);
    l.cash = l.cash.checked_add(deposit).ok_or(SoothCoreError::MathOverflow)?;
    l.deposit_total = l.deposit_total.checked_add(deposit).ok_or(SoothCoreError::MathOverflow)?;
    Ok(())
}

// ── create ───────────────────────────────────────────────────────────────────

/// A round's window from its series' close, if it may be started now:
/// `(opens_at, locks_at, settles_at)`.
pub(crate) fn round_window(series: &Series, index: u32, now: i64) -> Result<(i64, i64, i64)> {
    require!(series.has_round(index), SoothCoreError::LadderBadTimes);
    let settles_at = series.close_of(index);
    // Not so soon that nobody can trade it. Far ahead is fine: the band width
    // is read from the volatility when the round opens, not now.
    require!(
        now + MIN_ROUND_SECS <= settles_at && settles_at <= now + MAX_LEAD_SECS,
        SoothCoreError::LadderBadTimes
    );
    let (opens_at, locks_at) = round_times(now, settles_at, round_span(series.period_secs));
    Ok((opens_at, locks_at, settles_at))
}

/// Everything about a new round that does not depend on who starts it.
#[allow(clippy::too_many_arguments)]
pub(crate) fn init_round(
    l: &mut Ladder,
    series: &Account<Series>,
    index: u32,
    (opens_at, locks_at, settles_at): (i64, i64, i64),
    quote_mint: Pubkey,
    decimals: u8,
    vault: Pubkey,
    creator: Pubkey,
    sponsor: Pubkey,
) {
    l.opens_at = opens_at;
    l.locks_at = locks_at;
    l.settles_at = settles_at;
    l.index = index;
    l.series = series.key();
    l.fee_bps = LADDER_FEE_BPS;
    l.feed_id = series.feed_id;
    l.quote_mint = quote_mint;
    l.vault = vault;
    l.creator = creator;
    l.sponsor = sponsor;
    // A placeholder until open sets the real odds; nothing trades before.
    let (w, sum) = crate::math::ladder::fresh();
    l.store_curve(&w, sum);
    l.status = STATUS_SEEDING;
    l.settled_bin = NO_BIN;
    l.quote_decimals = decimals;
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct LadderCreateArgs {
    /// Which day (or period) of the series. The series turns it into the
    /// settlement second; everything else about the round follows from that
    /// and from the series' volatility.
    pub index: u32,
    /// The starter's deposit, in quote base units — the round's first liquidity.
    pub seed: u64,
    /// Who the round is presented as funded by. Attribution only.
    pub sponsor: Pubkey,
    /// The most that may leave the starter's wallet for the seed, the coin's
    /// transfer fee included. A fee raised after the quote fails the round's
    /// creation instead of taking more.
    pub max_gross: u64,
}

#[derive(Accounts)]
#[instruction(args: LadderCreateArgs)]
pub struct LadderCreate<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,

    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(
        constraint = series.active @ SoothCoreError::SeriesInactive,
        constraint = series.quote_mint == quote_mint.key() @ SoothCoreError::LadderWrongAccount,
    )]
    pub series: Box<Account<'info, Series>>,

    /// One round per day of a series. Whoever funds it first starts it;
    /// everyone after adds liquidity to the same round. Nothing about a
    /// round is its starter's choice: the fee is fixed, the times follow the
    /// series' close, the band width follows the series' volatility.
    #[account(
        init,
        payer = creator,
        space = Ladder::SPACE,
        seeds = [LADDER_SEED, series.key().as_ref(), &args.index.to_le_bytes()],
        bump,
    )]
    pub ladder: AccountLoader<'info, Ladder>,

    /// CHECK: PDA that owns the vault; holds no data and signs payouts.
    #[account(seeds = [LADDER_AUTHORITY_SEED, ladder.key().as_ref()], bump)]
    pub authority: UncheckedAccount<'info>,

    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        init,
        payer = creator,
        seeds = [LADDER_VAULT_SEED, ladder.key().as_ref()],
        bump,
        token::mint = quote_mint,
        token::authority = authority,
        token::token_program = token_program,
    )]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = quote_mint,
        token::authority = creator,
        token::token_program = token_program,
    )]
    pub creator_token: Box<InterfaceAccount<'info, TokenAccount>>,

    /// The creator is the first LP, recorded the same way as any other.
    #[account(
        init,
        payer = creator,
        space = LadderTranche::SPACE,
        seeds = [LADDER_TRANCHE_SEED, ladder.key().as_ref(), creator.key().as_ref(), &[0u8]],
        bump,
    )]
    pub tranche: AccountLoader<'info, LadderTranche>,

    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,

    /// Present only for a mint whose issuer holds powers over holders (every
    /// xStock). Its address is derived from the mint, so it cannot be an
    /// approval of something else.
    #[account(seeds = [MINT_APPROVAL_SEED, quote_mint.key().as_ref()], bump = mint_approval.bump)]
    pub mint_approval: Option<Box<Account<'info, MintApproval>>>,
}

#[event]
pub struct LadderCreated {
    pub ladder: Pubkey,
    pub creator: Pubkey,
    pub series: Pubkey,
    pub index: u32,
    pub opens_at: i64,
    pub locks_at: i64,
    pub settles_at: i64,
    pub seed: u64,
}

#[event]
pub struct LadderOpened {
    pub ladder: Pubkey,
    pub p0: i64,
    pub exponent: i32,
    pub b: u128,
    pub step_bps: u16,
}

#[event]
pub struct LadderVoided {
    pub ladder: Pubkey,
    pub refundable: u64,
}

pub fn create_handler(ctx: Context<LadderCreate>, args: LadderCreateArgs) -> Result<()> {
    require_not_paused(&ctx.accounts.config)?;

    // Can this protocol hold the quote token at all? Asked before anything is
    // written: a market around a transfer-fee mint fails at its first deposit.
    crate::token_guard::assert_mint_allowed(
        &ctx.accounts.quote_mint.to_account_info(),
        ctx.accounts.mint_approval.is_some(),
    )?;

    let now = Clock::get()?.unix_timestamp;
    let (opens_at, locks_at, settles_at) = round_window(&ctx.accounts.series, args.index, now)?;

    // At least one whole quote token. Below that `b` rounds to nothing and a
    // single small trade moves a bin from 2% to 80%.
    let decimals = ctx.accounts.quote_mint.decimals;
    require!(args.seed >= one_token(decimals)?, SoothCoreError::LadderSeedTooSmall);

    pull(
        args.seed,
        args.max_gross,
        &ctx.accounts.creator_token.to_account_info(),
        &ctx.accounts.creator.to_account_info(),
        &ctx.accounts.quote_mint,
        &mut ctx.accounts.vault,
        &ctx.accounts.token_program,
    )?;

    let mut l = ctx.accounts.ladder.load_init()?;
    let sponsor = if args.sponsor == Pubkey::default() { ctx.accounts.creator.key() } else { args.sponsor };
    init_round(
        &mut l,
        &ctx.accounts.series,
        args.index,
        (opens_at, locks_at, settles_at),
        ctx.accounts.quote_mint.key(),
        decimals,
        ctx.accounts.vault.key(),
        ctx.accounts.creator.key(),
        sponsor,
    );
    l.vault_mode = VAULT_OWN;
    l.thins = thins_for(ctx.accounts.series.period_secs) as u8;
    l.bump = ctx.bumps.ladder;
    l.authority_bump = ctx.bumps.authority;
    l.vault_bump = ctx.bumps.vault;

    let mut t = ctx.accounts.tranche.load_init()?;
    t.ladder = ctx.accounts.ladder.key();
    t.owner = ctx.accounts.creator.key();
    t.index = 0;
    t.bump = ctx.bumps.tranche;
    join(&mut l, &mut t, args.seed)?;
    l.open_tranches = 1;

    emit!(LadderCreated {
        ladder: ctx.accounts.ladder.key(),
        creator: ctx.accounts.creator.key(),
        series: ctx.accounts.series.key(),
        index: args.index,
        opens_at,
        locks_at,
        settles_at,
        seed: args.seed,
    });
    Ok(())
}

// ── open ─────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct LadderOpen<'info> {
    /// Anyone may open a market once its time comes; nothing here is a choice.
    pub cranker: Signer<'info>,

    #[account(mut)]
    pub ladder: AccountLoader<'info, Ladder>,

    /// CHECK: a Pyth `PriceUpdateV2`, or the Raydium pool the round's feed
    /// names (its observation account then the first remaining account).
    /// Ownership, layout, feed, freshness, signatures and confidence are all
    /// checked in `oracle` and `pool_oracle`.
    pub price_update: UncheckedAccount<'info>,

    /// The round's series: its volatility sets the band width. Opening at a
    /// close also teaches it that close.
    #[account(mut, address = ladder.load()?.series @ SoothCoreError::LadderWrongAccount)]
    pub series: Box<Account<'info, Series>>,
}

pub fn open_handler(ctx: Context<LadderOpen>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let mut l = ctx.accounts.ladder.load_mut()?;

    require!(l.status == STATUS_SEEDING, SoothCoreError::LadderNotSeeding);
    require!(now >= l.opens_at && now < l.opens_at + OPEN_WINDOW_SECS && now < l.locks_at, SoothCoreError::LadderBadTimes);

    let source = ctx.accounts.price_update.to_account_info();
    let on_time = now < l.opens_at + OPEN_ON_TIME_SECS;
    // A pool opened late opens on its latest entry; otherwise the price for
    // `opens_at` (a pool's average to it, a Pyth update as given).
    let (price, push) = if is_pool(&source) && !on_time {
        let observation = ctx.remaining_accounts.first().ok_or(error!(SoothCoreError::OracleAccountMalformed))?;
        (pool_latest_price(&source, observation, &l.feed_id)?, false)
    } else {
        price_for_instant(&source, ctx.remaining_accounts, &l.feed_id, l.opens_at)?
    };
    let live_max_age = if is_pool(&source) || is_posted(&source) { POOL_LIVE_MAX_AGE_SECS } else { SETTLE_MAX_GAP_SECS };
    if on_time {
        // On time: the grid centres on THE price at `opens_at`, by the
        // settlement rule: the first update at or after it, within 30
        // seconds, confidence under 1%. Exactly one update qualifies, so
        // whoever opens, and whenever in these minutes, the round opens the
        // same way. (Not the price at creation: a round that sat in Seeding
        // through a 3% move must not open on a centre the first trader can
        // harvest.)
        check_settlement_instant(&price, &l.feed_id, ORACLE_MIN_SIGNATURES, l.opens_at, SETTLE_MAX_GAP_SECS, OPEN_CONF_STEP_BPS, push)?;

        // A round funded ahead opens at the previous close, and this update
        // is that close's price: teach it to the series, as `series_observe`
        // would.
        let s = &mut ctx.accounts.series;
        if let Some(i) = s.index_of(l.opens_at) {
            if s.may_observe(i, now) {
                let _ = s.observe(price.price, price.exponent, l.opens_at);
            }
        }
    } else {
        // Late: on the price now, and the round starts now. The update at
        // `opens_at` is minutes old by here; a grid on it would sell the band
        // the market has moved into at its old odds. On a live price there is
        // nothing to harvest, and which live update the opener brings moves
        // the centre by no more than the market moved in those seconds.
        check_live_price(&price, &l.feed_id, ORACLE_MIN_SIGNATURES, now, live_max_age, OPEN_CONF_STEP_BPS, push)?;
        l.opens_at = now;
    }
    l.p0 = price.price;
    l.p0_expo = price.exponent;

    // The band width and the opening odds, from the anchor's volatility at
    // this moment over the time left: nothing about them was read earlier,
    // so a round funded weeks ahead opens as fresh as one funded today. The
    // deposits made while seeding buy their depth now, all at these odds:
    // b = 0.9999 · deposits / ln(1/p_min), the most they fully cover.
    // (A round funded under the earlier rule already has both.)
    if l.b_wad() == 0 {
        // The one moment the volatility is needed. Funding never waits for it:
        // a series learns every day, so it has long finished by the time a
        // round opens. One that has not (a new series right after a Wormhole
        // guardian rotation) cannot open, and its round refunds after the lock.
        require!(ctx.accounts.series.warmed_up(), SoothCoreError::SeriesWarmingUp);
        // Nor on a stale one: a daily round opens only once its series has
        // taken the latest close before now (the open above takes it itself
        // when it opens at a close; anyone may submit any other), so nobody
        // can open before yesterday's move is counted.
        let s = &ctx.accounts.series;
        if s.period_secs == 0 {
            let prev = s.close_of(s.index_at_or_before(now));
            require!(s.last_at >= prev, SoothCoreError::SeriesNotCaughtUp);
        }
        // Over the round's own window, not the time left when someone opened
        // it: the width is the round's, not the opener's.
        let (step_bps, var_bands) = math(band_width(ctx.accounts.series.variance(), l.settles_at - l.opens_at))?;
        let var_bands_e9 = (var_bands / 1_000_000_000).max(1) as u64;
        l.step_bps = step_bps;
        l.var_bands_e9 = var_bands_e9;
        let (w, sum) = math(prior(l.var_bands()))?;
        l.store_curve(&w, sum);
        let deposits_wad = (l.deposit_total as i128)
            .checked_mul(scalar_for(l.quote_decimals) as i128)
            .ok_or(SoothCoreError::MathOverflow)?;
        let b = math(liquidity_for_deposit(&w, sum, deposits_wad))?;
        require!(b > 0, SoothCoreError::LadderSeedTooSmall);
        require!(b as u128 <= crate::math::wad::MAX_WAD_DIVISOR, SoothCoreError::LadderTooDeep);
        l.set_b_wad(b);
    }
    require!(l.b_wad() > 0, SoothCoreError::LadderSeedTooSmall);

    l.status = STATUS_OPEN;
    emit!(LadderOpened { ladder: ctx.accounts.ladder.key(), p0: l.p0, exponent: l.p0_expo, b: l.b_wad() as u128, step_bps: l.step_bps });
    Ok(())
}

// ── trade ────────────────────────────────────────────────────────────────────

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct LadderTradeArgs {
    pub lo: i16,
    pub hi: i16,
    pub h: u8,
    /// Shares in quote base units. Positive buys, negative sells.
    pub shares: i64,
    /// Buying: the most that may leave the trader's wallet, the trade fee and
    /// the coin's transfer fee included.
    /// Selling: the least that must land in the trader's wallet, the trade fee
    /// and the coin's transfer fee deducted.
    pub limit: u64,
}

#[derive(Accounts)]
#[instruction(args: LadderTradeArgs)]
pub struct LadderTrade<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut)]
    pub ladder: AccountLoader<'info, Ladder>,

    /// CHECK: PDA vault authority, re-derived from the ladder key.
    #[account(address = ladder.load()?.vault_authority(&ladder.key()) @ SoothCoreError::LadderWrongAccount)]
    pub authority: UncheckedAccount<'info>,

    #[account(address = ladder.load()?.quote_mint)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut, address = ladder.load()?.vault)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = quote_mint,
        token::authority = user,
        token::token_program = token_program,
    )]
    pub user_token: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        init_if_needed,
        payer = user,
        space = LadderPosition::SPACE,
        seeds = [
            LADDER_POSITION_SEED,
            ladder.key().as_ref(),
            user.key().as_ref(),
            &args.lo.to_le_bytes(),
            &args.hi.to_le_bytes(),
            &[args.h],
        ],
        bump,
    )]
    pub position: Box<Account<'info, LadderPosition>>,

    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[event]
pub struct LadderTraded {
    pub ladder: Pubkey,
    pub user: Pubkey,
    pub lo: i16,
    pub hi: i16,
    pub h: u8,
    pub shares: i64,
    /// Quote base units that moved between the trader and the pool, before fee.
    pub amount: u64,
    pub fee: u64,
}

pub fn trade_handler(ctx: Context<LadderTrade>, args: LadderTradeArgs) -> Result<()> {
    require_not_paused(&ctx.accounts.config)?;
    require!(args.shares != 0, SoothCoreError::LadderZeroTrade);

    let now = Clock::get()?.unix_timestamp;
    let shape = Shape { lo: args.lo, hi: args.hi, h: args.h };
    math(shape.validate())?;

    let ladder_key = ctx.accounts.ladder.key();
    let buying = args.shares > 0;
    let size = args.shares.unsigned_abs();

    // First touch of this shape by this wallet.
    let pos = &mut ctx.accounts.position;
    if pos.owner == Pubkey::default() {
        let mut l = ctx.accounts.ladder.load_mut()?;
        l.open_positions = l.open_positions.checked_add(1).ok_or(SoothCoreError::MathOverflow)?;
        drop(l);
        pos.ladder = ladder_key;
        pos.owner = ctx.accounts.user.key();
        pos.lo = args.lo;
        pos.hi = args.hi;
        pos.h = args.h;
        pos.bump = ctx.bumps.position;
    }
    if !buying {
        require!(pos.shares >= size, SoothCoreError::LadderInsufficientShares);
    }

    // ── price it, and update the pool's books ────────────────────────────────
    let (amount, fee, decimals, vault_signer) = {
        let mut l = ctx.accounts.ladder.load_mut()?;
        require!(l.tradeable(now), SoothCoreError::LadderNotOpen);

        let decimals = l.quote_decimals;
        let delta_wad = (args.shares as i128)
            .checked_mul(scalar_for(decimals) as i128)
            .ok_or(SoothCoreError::MathOverflow)?;

        // A house round, and a short series' own round, thin toward the lock
        // (`depth_at`). Other rounds keep their depth: a tranche that joins
        // while trading is valued in closed form at one `b`.
        let b = if l.thinning() { depth_at(l.b_wad(), l.opens_at, l.locks_at, now) } else { l.b_wad() };
        let (mut w, mut sum) = l.load_curve();
        let cost_wad = math(apply_trade(&mut w, &mut sum, b, shape, delta_wad))?;
        l.store_curve(&w, sum);

        // One base unit against the trader on top of ceil/floor. The scoring
        // rule is exact in reals; this keeps a round trip from ever paying in
        // integers — the audits measured −2 to −3 units per round trip with
        // this discipline and never a positive one.
        let (amount, fee) = if buying {
            require!(cost_wad > 0, SoothCoreError::MathOverflow);
            let pay = math(wad_to_amount_ceil(cost_wad as u128, decimals))?
                .checked_add(1)
                .ok_or(SoothCoreError::MathOverflow)?;
            (pay, fee_on(pay, fee_bps_at(l.fee_bps, now, l.locks_at, l.settles_at)))
        } else {
            require!(cost_wad < 0, SoothCoreError::MathOverflow);
            let got = math(wad_to_amount_floor((-cost_wad) as u128, decimals))?.saturating_sub(1);
            (got, fee_on(got, fee_bps_at(l.fee_bps, now, l.locks_at, l.settles_at)))
        };

        // The payout table moves with the position, per bin, by level.
        for i in shape.bins() {
            let owed = size
                .checked_mul(shape.level(i) as u64)
                .ok_or(SoothCoreError::MathOverflow)?;
            l.payout[i] = if buying {
                l.payout[i].checked_add(owed)
            } else {
                l.payout[i].checked_sub(owed)
            }
            .ok_or(SoothCoreError::MathOverflow)?;
        }

        l.cash = if buying { l.cash.checked_add(amount) } else { l.cash.checked_sub(amount) }
            .ok_or(SoothCoreError::MathOverflow)?;

        l.curve_seq = l.curve_seq.wrapping_add(1);

        let (to_lp, to_creator, to_protocol) = split_fee(fee);
        let b_units = Ladder::b_units(l.b_wad(), decimals);
        l.accrue_lp_fee(to_lp, b_units);
        l.fees_lp = l.fees_lp.checked_add(to_lp).ok_or(SoothCoreError::MathOverflow)?;
        l.fees_creator = l.fees_creator.checked_add(to_creator).ok_or(SoothCoreError::MathOverflow)?;
        l.fees_protocol = l.fees_protocol.checked_add(to_protocol).ok_or(SoothCoreError::MathOverflow)?;

        // Solvency as a comparison, not a belief. The LMSR bound says this
        // holds; the check is what makes a rounding or accounting bug revert a
        // trade instead of stranding a winner.
        require!(l.cash >= l.max_payout(), SoothCoreError::LadderInsolvent);

        (amount, fee, decimals, l.signer(&ladder_key))
    };

    // ── move the money and the position ──────────────────────────────────────
    let pos = &mut ctx.accounts.position;
    if buying {
        let total = amount.checked_add(fee).ok_or(SoothCoreError::MathOverflow)?;
        require!(total <= args.limit, SoothCoreError::SlippageExceeded);

        // The limit bounds what leaves the wallet, the coin's transfer fee
        // included, so a fee raised after the quote cannot take more.
        pull(
            total,
            args.limit,
            &ctx.accounts.user_token.to_account_info(),
            &ctx.accounts.user.to_account_info(),
            &ctx.accounts.quote_mint,
            &mut ctx.accounts.vault,
            &ctx.accounts.token_program,
        )?;
        pos.shares = pos.shares.checked_add(size).ok_or(SoothCoreError::MathOverflow)?;
        pos.net_paid = pos.net_paid.checked_add(total).ok_or(SoothCoreError::MathOverflow)?;
        let mut l = ctx.accounts.ladder.load_mut()?;
        l.basis_total = l.basis_total.checked_add(total).ok_or(SoothCoreError::MathOverflow)?;
    } else {
        let out = amount - fee; // fee_on never exceeds amount
        // A first check before anything moves; the one that counts is on what
        // the wallet received, below.
        require!(out >= args.limit, SoothCoreError::SlippageExceeded);

        let released = basis_released(pos.net_paid, size, pos.shares);
        pos.net_paid -= released;
        pos.shares -= size;
        {
            let mut l = ctx.accounts.ladder.load_mut()?;
            l.basis_total = l.basis_total.checked_sub(released).ok_or(SoothCoreError::MathOverflow)?;
        }

        let before = ctx.accounts.user_token.amount;
        if out > 0 {
            let seeds: &[&[&[u8]]] =
                &[&[vault_signer.seed, vault_signer.key.as_ref(), &[vault_signer.bump]]];
            token_interface::transfer_checked(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    TransferChecked {
                        from: ctx.accounts.vault.to_account_info(),
                        mint: ctx.accounts.quote_mint.to_account_info(),
                        to: ctx.accounts.user_token.to_account_info(),
                        authority: ctx.accounts.authority.to_account_info(),
                    },
                    seeds,
                ),
                out,
                decimals,
            )?;
        }
        // The limit is what the wallet was shown it would get at least, so it
        // is held to what arrived: a transfer fee raised after the quote
        // fails the sale rather than paying less.
        ctx.accounts.user_token.reload()?;
        received_at_least(before, ctx.accounts.user_token.amount, args.limit)?;
    }

    emit!(LadderTraded {
        ladder: ladder_key,
        user: ctx.accounts.user.key(),
        lo: args.lo,
        hi: args.hi,
        h: args.h,
        shares: args.shares,
        amount,
        fee,
    });
    Ok(())
}

// ── LP join ──────────────────────────────────────────────────────────────────

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct LadderLpJoinArgs {
    /// Which of this wallet's tranches this is. A wallet that joins twice joins
    /// at two sets of prices, so they are two tranches.
    pub index: u8,
    pub deposit: u64,
    /// `Ladder::curve_seq` as the LP read it. The join lands at exactly those
    /// prices or not at all.
    pub expected_seq: u64,
    /// The most that may leave the LP's wallet for the deposit, the coin's
    /// transfer fee included.
    pub max_gross: u64,
}

#[derive(Accounts)]
#[instruction(args: LadderLpJoinArgs)]
pub struct LadderLpJoin<'info> {
    #[account(mut)]
    pub lp: Signer<'info>,

    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut)]
    pub ladder: AccountLoader<'info, Ladder>,

    #[account(address = ladder.load()?.quote_mint)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut, address = ladder.load()?.vault)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = quote_mint,
        token::authority = lp,
        token::token_program = token_program,
    )]
    pub lp_token: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        init,
        payer = lp,
        space = LadderTranche::SPACE,
        seeds = [LADDER_TRANCHE_SEED, ladder.key().as_ref(), lp.key().as_ref(), &[args.index]],
        bump,
    )]
    pub tranche: AccountLoader<'info, LadderTranche>,

    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[event]
pub struct LadderLpJoined {
    pub ladder: Pubkey,
    pub owner: Pubkey,
    pub index: u8,
    pub deposit: u64,
    /// Liquidity bought, WAD. Less per token the longer the longest shot is.
    pub b: u128,
    pub curve_seq: u64,
}

/// Add liquidity — while the market is Seeding or Open, by anyone.
///
/// The deposit buys `b = 0.9999 · deposit / ln(1/p_min)` at the prices of this
/// moment: the most depth whose worst case the deposit covers alone. Late
/// liquidity therefore never leans on earlier LPs, and earlier LPs' results are
/// untouched by it — only future flow and future fees are shared.
pub fn lp_join_handler(ctx: Context<LadderLpJoin>, args: LadderLpJoinArgs) -> Result<()> {
    require_not_paused(&ctx.accounts.config)?;
    let now = Clock::get()?.unix_timestamp;

    let (b, seq) = {
        let mut l = ctx.accounts.ladder.load_mut()?;
        require!(
            (l.status == STATUS_SEEDING || l.status == STATUS_OPEN) && now < l.locks_at,
            SoothCoreError::LadderNotJoinable
        );
        // A round the house opened is funded through the house, which sizes
        // it to the trading it gets; a deposit here would deepen it past that.
        require!(!l.shared_vault(), SoothCoreError::HouseRoundJoin);
        // A thinning round's depth moves with the clock, so a layer that
        // joined mid-round has no closed-form value. Before open every layer
        // joins at the same odds and the pool splits by deposit, exactly.
        require!(l.thins == 0 || l.status == STATUS_SEEDING, SoothCoreError::LadderNotJoinable);
        require!(l.curve_seq == args.expected_seq, SoothCoreError::LadderCurveMoved);
        require!(args.deposit >= one_token(l.quote_decimals)?, SoothCoreError::LadderSeedTooSmall);

        let mut t = ctx.accounts.tranche.load_init()?;
        t.ladder = ctx.accounts.ladder.key();
        t.owner = ctx.accounts.lp.key();
        t.index = args.index;
        t.bump = ctx.bumps.tranche;
        join(&mut l, &mut t, args.deposit)?;
        l.open_tranches = l.open_tranches.checked_add(1).ok_or(SoothCoreError::MathOverflow)?;
        (t.b_wad(), l.curve_seq)
    };

    pull(
        args.deposit,
        args.max_gross,
        &ctx.accounts.lp_token.to_account_info(),
        &ctx.accounts.lp.to_account_info(),
        &ctx.accounts.quote_mint,
        &mut ctx.accounts.vault,
        &ctx.accounts.token_program,
    )?;

    emit!(LadderLpJoined {
        ladder: ctx.accounts.ladder.key(),
        owner: ctx.accounts.lp.key(),
        index: args.index,
        deposit: args.deposit,
        b: b as u128,
        curve_seq: seq,
    });
    Ok(())
}

// ── settle ───────────────────────────────────────────────────────────────────

/// Share of the protocol's fee take paid to whoever settles. Nobody is
/// obliged to run a keeper, so the market pays for its own ending: the
/// settler gets half the protocol's cut, the treasury the rest. A void pays
/// no bounty, and needs proof the round cannot settle (or a week without
/// any update), so it never competes with a settle.
pub const SETTLE_BOUNTY_NUM: u64 = 1;
pub const SETTLE_BOUNTY_DEN: u64 = 2;

pub fn settle_bounty(fees_protocol: u64) -> u64 {
    fees_protocol / SETTLE_BOUNTY_DEN * SETTLE_BOUNTY_NUM
}

#[derive(Accounts)]
pub struct LadderSettle<'info> {
    /// Anyone. Which update settles a market is fixed by the rule in
    /// `oracle::check_settlement_instant`, not by who posts it.
    pub cranker: Signer<'info>,

    #[account(mut)]
    pub ladder: AccountLoader<'info, Ladder>,

    /// CHECK: a Pyth `PriceUpdateV2`, or the Raydium pool the round's feed
    /// names (its observation account then the first remaining account);
    /// verified in `oracle` and `pool_oracle`.
    pub price_update: UncheckedAccount<'info>,

    /// The round's series: it learns the anchor's volatility from this price.
    #[account(mut, address = ladder.load()?.series @ SoothCoreError::LadderWrongAccount)]
    pub series: Box<Account<'info, Series>>,

    /// CHECK: PDA vault authority.
    #[account(address = ladder.load()?.vault_authority(&ladder.key()) @ SoothCoreError::LadderWrongAccount)]
    pub authority: UncheckedAccount<'info>,

    #[account(address = ladder.load()?.quote_mint)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut, address = ladder.load()?.vault)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Where the bounty goes.
    #[account(
        mut,
        token::mint = quote_mint,
        token::authority = cranker,
        token::token_program = token_program,
    )]
    pub cranker_token: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_program: Interface<'info, TokenInterface>,
}

#[event]
pub struct LadderSettled {
    pub ladder: Pubkey,
    pub price: i64,
    pub exponent: i32,
    pub bin: u8,
    pub owed_to_winners: u64,
    pub lp_pool: u64,
    pub bounty: u64,
}

pub fn settle_handler(ctx: Context<LadderSettle>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let ladder_key = ctx.accounts.ladder.key();
    let (bounty, decimals, vault_signer) = {
    let mut l = ctx.accounts.ladder.load_mut()?;
    require!(
        l.status == STATUS_OPEN && now >= l.settles_at,
        SoothCoreError::LadderNotSettleable
    );

    let (p, push) = price_for_instant(&ctx.accounts.price_update.to_account_info(), ctx.remaining_accounts, &l.feed_id, l.settles_at)?;
    check_settlement_instant(&p, &l.feed_id, ORACLE_MIN_SIGNATURES, l.settles_at, SETTLE_MAX_GAP_SECS, l.step_bps, push)?;
    // The grid is a ratio to p0, so both must be on the same scale.
    require!(p.exponent == l.p0_expo, SoothCoreError::OracleExponentChanged);

    let bin = math(bin_for(p.price, l.p0, l.step_bps))?;
    let owed = l.payout[bin as usize];
    // Solvency was enforced on every trade; this is the same comparison at the
    // moment it becomes a debt.
    require!(l.cash >= owed, SoothCoreError::LadderInsolvent);

    // Winners' money stays reserved in `cash`. The rest is what tranches draw
    // their principal from; LP fees stay in `fees_lp` and are drawn separately.
    l.lp_pool = l.cash - owed;
    l.cash = owed;
    l.settled_bin = bin;
    l.status = STATUS_SETTLED;

    let bounty = settle_bounty(l.fees_protocol);
    l.fees_protocol -= bounty;

    // The price at this round's close, against the last close the series
    // saw: tomorrow's band width is learned from it.
    // The price at this close teaches the series too, under the same bar a
    // `series_observe` must meet: confidence under 1%, and in order. A
    // settlement never fails because of it: a close it cannot teach is
    // skipped, and the round settles.
    if ctx.accounts.series.may_observe(l.index, now) {
        if (p.conf as u128).saturating_mul(10_000) <= (p.price as u128).saturating_mul(100) {
            let _ = ctx.accounts.series.observe(p.price, p.exponent, l.settles_at);
        } else {
            ctx.accounts.series.rebase(p.price, p.exponent, l.settles_at);
        }
    }

    emit!(LadderSettled {
        ladder: ladder_key,
        price: p.price,
        exponent: p.exponent,
        bin,
        owed_to_winners: owed,
        lp_pool: l.lp_pool,
        bounty,
    });
    (bounty, l.quote_decimals, l.signer(&ladder_key))
    };

    if bounty > 0 {
        let seeds: &[&[&[u8]]] = &[&[vault_signer.seed, vault_signer.key.as_ref(), &[vault_signer.bump]]];
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.quote_mint.to_account_info(),
                    to: ctx.accounts.cranker_token.to_account_info(),
                    authority: ctx.accounts.authority.to_account_info(),
                },
                seeds,
            ),
            bounty,
            decimals,
        )?;
    }
    Ok(())
}

// ── void ─────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct LadderVoid<'info> {
    pub cranker: Signer<'info>,
    #[account(mut)]
    pub ladder: AccountLoader<'info, Ladder>,
    /// CHECK: optional. For an opened round, the Pyth update that is the price
    /// at its close, showing it cannot settle; checked below.
    pub price_update: Option<UncheckedAccount<'info>>,
}

/// Give up on a market that cannot finish. Not a judgement call and not a
/// privilege:
/// - one that was never opened, once its opening window has passed;
/// - one that opened, on proof that it cannot settle: the one update for its
///   close (the first at or after it) is more than 30 s late, too unsure,
///   or on another exponent, and the push window (`PUSH_MAX_GAP_SECS`) has
///   passed without a push price settling it. While a valid update exists, only settling is
///   possible, so a losing trader can never void a round that could settle;
/// - one that opened, with no proof, `void_wait` after its close.
pub fn void_handler(ctx: Context<LadderVoid>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let mut l = ctx.accounts.ladder.load_mut()?;

    let never_opened = l.status == STATUS_SEEDING && (now >= l.opens_at + OPEN_WINDOW_SECS || now >= l.locks_at);
    let never_settled = l.status == STATUS_OPEN
        && now >= l.settles_at
        && match &ctx.accounts.price_update {
            Some(a) => {
                // A late or unsure tick proves nothing while a push price can
                // still settle the close (`check_settlement_instant`, `push`).
                require!(now > l.settles_at + PUSH_MAX_GAP_SECS, SoothCoreError::LadderStillSettleable);
                let p = read_price_update(&a.to_account_info())?;
                require!(p.feed_id == l.feed_id, SoothCoreError::OracleWrongFeed);
                require!(p.verification.meets(ORACLE_MIN_SIGNATURES), SoothCoreError::OracleUnderVerified);
                // THE update for the close: nothing else proves anything.
                require!(p.prev_publish_time < l.settles_at && l.settles_at <= p.publish_time, SoothCoreError::OracleNotTheSettlementInstant);
                let settleable = check_settlement_instant(&p, &l.feed_id, ORACLE_MIN_SIGNATURES, l.settles_at, SETTLE_MAX_GAP_SECS, l.step_bps, false).is_ok()
                    && p.exponent == l.p0_expo;
                require!(!settleable, SoothCoreError::LadderStillSettleable);
                true
            }
            None => now >= l.settles_at + void_wait(&l),
        };
    require!(never_opened || never_settled, SoothCoreError::LadderNotVoidable);

    // Fees go back into the pot: a void refunds what people PAID, fee included,
    // so nobody keeps a fee for a market that did not happen. Depositors are
    // made whole first; open positions share what is left (see `Ladder`).
    let vault = l
        .cash
        .checked_add(l.fees_lp)
        .and_then(|v| v.checked_add(l.fees_creator))
        .and_then(|v| v.checked_add(l.fees_protocol))
        .ok_or(SoothCoreError::MathOverflow)?;
    let (lp_pot, trader_pot) = void_pots(vault, l.deposit_total, l.basis_total);
    l.void_lp_pot = lp_pot;
    l.void_trader_pot = trader_pot;
    l.fees_lp = 0;
    l.fees_creator = 0;
    l.fees_protocol = 0;
    l.status = STATUS_VOID;
    emit!(LadderVoided { ladder: ctx.accounts.ladder.key(), refundable: vault });
    Ok(())
}

/// Split a voided market's vault: depositors up to what they put in, open
/// positions the remainder. The remainder is short of what traders paid by
/// exactly the gains sellers realised before the void (and long by their
/// losses), so those gains are paid by the traders who stayed, not the house.
pub fn void_pots(vault: u64, deposit_total: u64, basis_total: u64) -> (u64, u64) {
    // Nobody still holds a position: everything left is the depositors'.
    let lp = if basis_total == 0 { vault } else { vault.min(deposit_total) };
    (lp, vault - lp)
}

/// One claim's cut of a pot, pro rata and floored: `claim × pot / claims`.
/// Floors make the result independent of claim order and never overdraw.
pub fn void_share(claim: u64, pot: u64, claims: u64) -> u64 {
    if claims == 0 {
        return 0;
    }
    (claim as u128 * pot as u128 / claims as u128) as u64
}

// ── redeem ───────────────────────────────────────────────────────────────────

/// What a position is owed once its market is final.
///
/// Settled: `shares × level(settled_bin)` — the tent's taper, read at one bin.
/// Void: cost basis, as a share of the traders' pot.
pub fn redemption(
    status: u8,
    settled_bin: u8,
    shape: Shape,
    shares: u64,
    net_paid: u64,
    trader_pot: u64,
    basis_total: u64,
) -> Option<u64> {
    match status {
        STATUS_SETTLED => shares.checked_mul(shape.level(settled_bin as usize) as u64),
        STATUS_VOID => Some(void_share(net_paid, trader_pot, basis_total)),
        _ => None,
    }
}

#[derive(Accounts)]
pub struct LadderRedeem<'info> {
    /// The owner, or after `CLAIM_GRACE_SECS` anyone: the payout still goes
    /// only to the owner's token account and the rent only to the owner.
    pub caller: Signer<'info>,

    /// CHECK: bound to the position's (or tranche's) owner below; receives
    /// the rent and, through `owner_token`, the payout.
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,

    #[account(mut)]
    pub ladder: AccountLoader<'info, Ladder>,

    /// CHECK: PDA vault authority.
    #[account(address = ladder.load()?.vault_authority(&ladder.key()) @ SoothCoreError::LadderWrongAccount)]
    pub authority: UncheckedAccount<'info>,

    #[account(address = ladder.load()?.quote_mint)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut, address = ladder.load()?.vault)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = quote_mint,
        token::authority = owner,
        token::token_program = token_program,
    )]
    pub owner_token: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Closed on redemption whether it pays or not, so a losing position still
    /// returns its rent.
    #[account(
        mut,
        close = owner,
        constraint = position.owner == owner.key() @ SoothCoreError::LadderWrongAccount,
        constraint = position.ladder == ladder.key() @ SoothCoreError::LadderWrongAccount,
    )]
    pub position: Box<Account<'info, LadderPosition>>,

    pub token_program: Interface<'info, TokenInterface>,
}

/// How long after a round's close its positions and deposits wait for their
/// owners. After that anyone may pay them out, to the owner, so one absent
/// winner cannot keep a finished round open forever.
pub const CLAIM_GRACE_SECS: i64 = 30 * 24 * 60 * 60;

/// The owner may always collect; anyone else only after the grace period.
fn may_collect(caller: &Pubkey, owner: &Pubkey, settles_at: i64) -> Result<()> {
    if caller == owner {
        return Ok(());
    }
    require!(Clock::get()?.unix_timestamp >= settles_at + CLAIM_GRACE_SECS, SoothCoreError::LadderNotYours);
    Ok(())
}

pub fn redeem_handler(ctx: Context<LadderRedeem>) -> Result<()> {
    let ladder_key = ctx.accounts.ladder.key();
    may_collect(&ctx.accounts.caller.key(), &ctx.accounts.owner.key(), ctx.accounts.ladder.load()?.settles_at)?;
    let pos = &ctx.accounts.position;
    let shape = Shape { lo: pos.lo, hi: pos.hi, h: pos.h };

    let (owed, decimals, vault_signer) = {
        let mut l = ctx.accounts.ladder.load_mut()?;
        let owed = redemption(
            l.status, l.settled_bin, shape, pos.shares, pos.net_paid, l.void_trader_pot, l.basis_total,
        )
        .ok_or(SoothCoreError::LadderNotFinal)?;

        if l.status == STATUS_SETTLED {
            let bin = l.settled_bin as usize;
            l.payout[bin] = l.payout[bin].checked_sub(owed).ok_or(SoothCoreError::MathOverflow)?;
            l.cash = l.cash.checked_sub(owed).ok_or(SoothCoreError::MathOverflow)?;
        }
        l.open_positions = l.open_positions.saturating_sub(1);
        (owed, l.quote_decimals, l.signer(&ladder_key))
    };

    if owed > 0 {
        let seeds: &[&[&[u8]]] = &[&[vault_signer.seed, vault_signer.key.as_ref(), &[vault_signer.bump]]];
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.quote_mint.to_account_info(),
                    to: ctx.accounts.owner_token.to_account_info(),
                    authority: ctx.accounts.authority.to_account_info(),
                },
                seeds,
            ),
            owed,
            decimals,
        )?;
    }
    Ok(())
}

// ── LP claim ─────────────────────────────────────────────────────────────────

/// A tranche's principal after settlement: its deposit plus its P&L at the
/// settled bin, rounded against the tranche. Never negative — `b` was sized so
/// the worst bin costs less than the deposit.
pub fn tranche_principal(deposit: u64, pnl_wad: i128, decimals: u8) -> Option<u64> {
    if pnl_wad >= 0 {
        let gain = wad_to_amount_floor(pnl_wad as u128, decimals).ok()?;
        deposit.checked_add(gain)
    } else {
        let loss = wad_to_amount_ceil(pnl_wad.unsigned_abs(), decimals).ok()?;
        Some(deposit.saturating_sub(loss))
    }
}

/// LP fees a tranche earned: the growth of the per-unit-`b` accumulator since
/// it joined, times its `b`. Floors.
pub fn tranche_fees(b_units: u128, acc_now: u128, acc_at_join: u128) -> Option<u64> {
    let grown = acc_now.checked_sub(acc_at_join)?;
    u64::try_from(b_units.checked_mul(grown)? / FEE_ACC_SCALE).ok()
}

/// A tranche's share of what a void leaves once every trader is refunded, pro
/// rata to deposit. Floors, so the dust stays in the vault rather than the last
/// LP finding it a unit short.
pub fn lp_share(pool: u64, deposit: u64, deposit_total: u64) -> u64 {
    if deposit_total == 0 {
        return 0;
    }
    (pool as u128 * deposit as u128 / deposit_total as u128) as u64
}

/// A thinning round's tranche principal: its deposit's share of the pool
/// left, over the deposits not yet paid. Floors; the last claim (its deposit
/// is all that is left) takes the whole rest, so no dust is stranded.
pub fn thin_principal(pool: u64, deposit: u64, deposits_left: u64) -> u64 {
    if deposit >= deposits_left {
        return pool;
    }
    lp_share(pool, deposit, deposits_left)
}

#[derive(Accounts)]
pub struct LadderClaimLp<'info> {
    /// The owner, or after `CLAIM_GRACE_SECS` anyone: the payout still goes
    /// only to the owner's token account and the rent only to the owner.
    pub caller: Signer<'info>,

    /// CHECK: bound to the position's (or tranche's) owner below; receives
    /// the rent and, through `owner_token`, the payout.
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,

    #[account(mut)]
    pub ladder: AccountLoader<'info, Ladder>,

    /// CHECK: PDA vault authority.
    #[account(address = ladder.load()?.vault_authority(&ladder.key()) @ SoothCoreError::LadderWrongAccount)]
    pub authority: UncheckedAccount<'info>,

    #[account(address = ladder.load()?.quote_mint)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut, address = ladder.load()?.vault)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = quote_mint,
        token::authority = owner,
        token::token_program = token_program,
    )]
    pub owner_token: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        close = owner,
        constraint = tranche.load()?.owner == owner.key() @ SoothCoreError::LadderWrongAccount,
        constraint = tranche.load()?.ladder == ladder.key() @ SoothCoreError::LadderWrongAccount,
    )]
    pub tranche: AccountLoader<'info, LadderTranche>,

    pub token_program: Interface<'info, TokenInterface>,
}

#[event]
pub struct LadderLpClaimed {
    pub ladder: Pubkey,
    pub owner: Pubkey,
    pub index: u8,
    pub deposit: u64,
    pub principal: u64,
    pub fees: u64,
}

/// What a finished round owes one tranche, `(principal, fees)`, taken off the
/// round's books. The tranche is paid and closed by the caller. Shared by
/// `ladder_claim_lp` and the house's `house_collect`.
pub fn take_tranche_owed(l: &mut Ladder, t: &LadderTranche) -> Result<(u64, u64)> {
    let owed = match l.status {
        STATUS_SETTLED => {
            let k = l.settled_bin as usize;
            let (b, join_k, join_sum) = tranche_terms(l, t, k)?;
            // A house round has one tranche, the house's, and its depth
            // moved during the day, so the closed form below no longer adds
            // up: the house takes the whole pool the winners left.
            let principal = if l.shared_vault() && t.deposit == l.deposit_total {
                l.lp_pool
            } else if l.thins != 0 {
                // Every layer of a thinning round joined before open, at the
                // opening odds, with depth in proportion to its deposit: the
                // same layer, scaled. So the pool the winners left splits by
                // deposit. `deposit_total` counts the deposits not yet paid
                // (nothing else reads it once settled), so each claim takes
                // its share of what is left and the last takes the rest.
                let p = thin_principal(l.lp_pool, t.deposit, l.deposit_total);
                l.deposit_total = l.deposit_total.saturating_sub(t.deposit);
                p
            } else {
                let pnl = math(tranche_pnl(b, join_k, join_sum, l.weight(k), l.sum_wad()))?;
                // Both are drawn from pots that only shrink, so rounding that
                // sums a unit high is absorbed here, never by the vault.
                tranche_principal(t.deposit, pnl, l.quote_decimals)
                    .ok_or(SoothCoreError::MathOverflow)?
                    .min(l.lp_pool)
            };
            let fees = tranche_fees(
                Ladder::b_units(b, l.quote_decimals),
                l.acc_fee(),
                t.fee_snap(),
            )
            .ok_or(SoothCoreError::MathOverflow)?
            .min(l.fees_lp);
            l.lp_pool -= principal;
            l.fees_lp -= fees;
            (principal, fees)
        }
        // In a void a deposit comes back from the depositors' pot, which
        // is whole unless the vault itself is short of every deposit.
        // Fees were folded back into the pot.
        STATUS_VOID => (void_share(t.deposit, l.void_lp_pot, l.deposit_total), 0),
        _ => return err!(SoothCoreError::LadderNotFinal),
    };
    l.open_tranches = l.open_tranches.saturating_sub(1);
    Ok(owed)
}

pub fn claim_lp_handler(ctx: Context<LadderClaimLp>) -> Result<()> {
    let ladder_key = ctx.accounts.ladder.key();
    // A house's deposit comes home only through `house_collect`, which books
    // it. Paid in here (by anyone, after the grace period) it would land in
    // the house's vault behind its books and leave the house waiting forever.
    require!(ctx.accounts.owner.owner != &crate::ID, SoothCoreError::LadderNotYours);
    may_collect(&ctx.accounts.caller.key(), &ctx.accounts.owner.key(), ctx.accounts.ladder.load()?.settles_at)?;
    let (principal, fees, decimals, vault_signer) = {
        let mut l = ctx.accounts.ladder.load_mut()?;
        let t = ctx.accounts.tranche.load()?;
        let (principal, fees) = take_tranche_owed(&mut l, &t)?;
        emit!(LadderLpClaimed {
            ladder: ladder_key,
            owner: t.owner,
            index: t.index,
            deposit: t.deposit,
            principal,
            fees,
        });
        (principal, fees, l.quote_decimals, l.signer(&ladder_key))
    };
    let owed = principal.checked_add(fees).ok_or(SoothCoreError::MathOverflow)?;

    if owed > 0 {
        let seeds: &[&[&[u8]]] = &[&[vault_signer.seed, vault_signer.key.as_ref(), &[vault_signer.bump]]];
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.quote_mint.to_account_info(),
                    to: ctx.accounts.owner_token.to_account_info(),
                    authority: ctx.accounts.authority.to_account_info(),
                },
                seeds,
            ),
            owed,
            decimals,
        )?;
    }
    Ok(())
}

// ── clearing up ─────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct LadderSweep<'info> {
    /// Anyone: the rent goes to the position's owner, and only a position
    /// owed nothing can be swept.
    pub cranker: Signer<'info>,

    #[account(mut)]
    pub ladder: AccountLoader<'info, Ladder>,

    #[account(
        mut,
        close = owner,
        constraint = position.ladder == ladder.key() @ SoothCoreError::LadderWrongAccount,
    )]
    pub position: Box<Account<'info, LadderPosition>>,

    /// CHECK: receives the position's rent; bound to the position's owner.
    #[account(mut, address = position.owner @ SoothCoreError::LadderWrongAccount)]
    pub owner: UncheckedAccount<'info>,
}

/// Close a finished round's position that is owed nothing (a line that
/// missed, or one sold down to zero), returning its rent to its owner.
/// Winners collect their own; this only clears what nobody would bother to,
/// so the round itself can be closed.
pub fn sweep_handler(ctx: Context<LadderSweep>) -> Result<()> {
    let pos = &ctx.accounts.position;
    let mut l = ctx.accounts.ladder.load_mut()?;
    let owed = redemption(
        l.status,
        l.settled_bin,
        Shape { lo: pos.lo, hi: pos.hi, h: pos.h },
        pos.shares,
        pos.net_paid,
        l.void_trader_pot,
        l.basis_total,
    )
    .ok_or(SoothCoreError::LadderNotFinal)?;
    require!(owed == 0, SoothCoreError::LadderPositionOwed);
    l.open_positions = l.open_positions.saturating_sub(1);
    Ok(())
}

#[derive(Accounts)]
pub struct LadderClose<'info> {
    /// Anyone, once there is nothing left to pay.
    pub cranker: Signer<'info>,

    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut, close = creator)]
    pub ladder: AccountLoader<'info, Ladder>,

    /// CHECK: paid the round's and the vault's rent back; bound to the ladder.
    #[account(mut, address = ladder.load()?.creator @ SoothCoreError::LadderWrongAccount)]
    pub creator: UncheckedAccount<'info>,

    /// CHECK: PDA vault authority.
    #[account(address = ladder.load()?.vault_authority(&ladder.key()) @ SoothCoreError::LadderWrongAccount)]
    pub authority: UncheckedAccount<'info>,

    #[account(mut, address = ladder.load()?.quote_mint)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut, address = ladder.load()?.vault)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Where the rounding dust goes.
    #[account(
        mut,
        token::mint = quote_mint,
        token::authority = config.treasury,
        token::token_program = token_program,
    )]
    pub treasury_token: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_program: Interface<'info, TokenInterface>,
}

#[event]
pub struct LadderClosed {
    pub ladder: Pubkey,
    pub dust: u64,
}

/// Close a finished round: every position redeemed or swept, every deposit
/// claimed, the fee shares collected. What is left in the vault is rounding
/// dust (a few base units); it goes to the treasury, and the round's and the
/// vault's rent go back to whoever funded the round.
pub fn close_handler(ctx: Context<LadderClose>) -> Result<()> {
    let ladder_key = ctx.accounts.ladder.key();
    let (vault_signer, shared) = {
        let l = ctx.accounts.ladder.load()?;
        require!(l.status == STATUS_SETTLED || l.status == STATUS_VOID, SoothCoreError::LadderNotFinal);
        // Not before the day's close: a round voided early must keep its
        // address until then, or the same day could be started again on
        // different terms.
        require!(Clock::get()?.unix_timestamp >= l.settles_at, SoothCoreError::LadderNotClosable);
        require!(
            l.open_positions == 0 && l.open_tranches == 0 && l.fees_creator == 0 && l.fees_protocol == 0,
            SoothCoreError::LadderNotClosable
        );
        (l.signer(&ladder_key), l.shared_vault())
    };
    // A shared vault is the coin's, not the round's: it stays open, and the
    // round's few units of rounding dust stay in it, owed to nobody.
    if shared {
        emit!(LadderClosed { ladder: ladder_key, dust: 0 });
        return Ok(());
    }
    let seeds: &[&[&[u8]]] = &[&[vault_signer.seed, vault_signer.key.as_ref(), &[vault_signer.bump]]];
    let dust = ctx.accounts.vault.amount;
    if dust > 0 {
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.quote_mint.to_account_info(),
                    to: ctx.accounts.treasury_token.to_account_info(),
                    authority: ctx.accounts.authority.to_account_info(),
                },
                seeds,
            ),
            dust,
            ctx.accounts.quote_mint.decimals,
        )?;
    }
    // Token-2022 keeps each transfer's fee in the receiving account until
    // someone harvests it to the mint, and refuses to close an account that
    // still holds some. Harvesting is permissionless.
    let withheld = crate::token_guard::withheld_in_account(&ctx.accounts.vault.to_account_info().try_borrow_data()?);
    if withheld > 0 {
        let ix = anchor_lang::solana_program::instruction::Instruction {
            program_id: ctx.accounts.token_program.key(),
            accounts: vec![
                anchor_lang::solana_program::instruction::AccountMeta::new(ctx.accounts.quote_mint.key(), false),
                anchor_lang::solana_program::instruction::AccountMeta::new(ctx.accounts.vault.key(), false),
            ],
            // TransferFeeExtension (26) · HarvestWithheldTokensToMint (4)
            data: vec![26, 4],
        };
        anchor_lang::solana_program::program::invoke(
            &ix,
            &[ctx.accounts.quote_mint.to_account_info(), ctx.accounts.vault.to_account_info()],
        )?;
    }
    token_interface::close_account(CpiContext::new_with_signer(
        ctx.accounts.token_program.to_account_info(),
        token_interface::CloseAccount {
            account: ctx.accounts.vault.to_account_info(),
            destination: ctx.accounts.creator.to_account_info(),
            authority: ctx.accounts.authority.to_account_info(),
        },
        seeds,
    ))?;
    emit!(LadderClosed { ladder: ladder_key, dust });
    Ok(())
}

// ── fees ─────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct LadderCollectFees<'info> {
    /// Anyone: the destinations are fixed by the market and the protocol.
    pub cranker: Signer<'info>,

    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut)]
    pub ladder: AccountLoader<'info, Ladder>,

    /// CHECK: PDA vault authority.
    #[account(address = ladder.load()?.vault_authority(&ladder.key()) @ SoothCoreError::LadderWrongAccount)]
    pub authority: UncheckedAccount<'info>,

    #[account(address = ladder.load()?.quote_mint)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut, address = ladder.load()?.vault)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = quote_mint,
        token::authority = ladder.load()?.creator,
        token::token_program = token_program,
    )]
    pub creator_token: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = quote_mint,
        token::authority = config.treasury,
        token::token_program = token_program,
    )]
    pub treasury_token: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_program: Interface<'info, TokenInterface>,
}

/// Sweep the protocol's fee share (and the creator's, always zero) out of a
/// settled market.
/// Only a settled one: while the market runs, `fees_protocol` is what funds
/// the settler's bounty and a void folds every fee back into the refund pot,
/// so an early sweep would either starve the ending or short the refunds.
pub fn collect_fees_handler(ctx: Context<LadderCollectFees>) -> Result<()> {
    let ladder_key = ctx.accounts.ladder.key();
    let (to_creator, to_protocol, decimals, vault_signer) = {
        let mut l = ctx.accounts.ladder.load_mut()?;
        require!(l.status == STATUS_SETTLED, SoothCoreError::LadderNotFinal);
        let out = (l.fees_creator, l.fees_protocol, l.quote_decimals, l.signer(&ladder_key));
        l.fees_creator = 0;
        l.fees_protocol = 0;
        out
    };
    let seeds: &[&[&[u8]]] = &[&[vault_signer.seed, vault_signer.key.as_ref(), &[vault_signer.bump]]];
    for (amount, to) in [
        (to_creator, ctx.accounts.creator_token.to_account_info()),
        (to_protocol, ctx.accounts.treasury_token.to_account_info()),
    ] {
        if amount == 0 {
            continue;
        }
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.quote_mint.to_account_info(),
                    to,
                    authority: ctx.accounts.authority.to_account_info(),
                },
                seeds,
            ),
            amount,
            decimals,
        )?;
    }
    Ok(())
}

// ── mint approval ────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct ApproveQuoteMint<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        seeds = [PROTOCOL_CONFIG_SEED],
        bump = config.bump,
        constraint = config.authority == authority.key() @ SoothCoreError::Unauthorized,
    )]
    pub config: Box<Account<'info, ProtocolConfig>>,

    pub mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        init,
        payer = authority,
        space = MintApproval::SPACE,
        seeds = [MINT_APPROVAL_SEED, mint.key().as_ref()],
        bump,
    )]
    pub approval: Box<Account<'info, MintApproval>>,

    pub system_program: Program<'info, System>,
}

/// Accept a mint's issuer. This says "we know this issuer can claw back and
/// pause, and we quote markets in their token anyway" — it does not lower the
/// bar for anything `token_guard` refuses, and approving a refused mint fails
/// here rather than leaving a useless record.
pub fn approve_quote_mint_handler(ctx: Context<ApproveQuoteMint>) -> Result<()> {
    crate::token_guard::assert_mint_allowed(&ctx.accounts.mint.to_account_info(), true)?;
    let a = &mut ctx.accounts.approval;
    a.mint = ctx.accounts.mint.key();
    a.approved_by = ctx.accounts.authority.key();
    a.approved_at = Clock::get()?.unix_timestamp;
    a.bump = ctx.bumps.approval;
    Ok(())
}

#[derive(Accounts)]
pub struct RevokeQuoteMint<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        seeds = [PROTOCOL_CONFIG_SEED],
        bump = config.bump,
        constraint = config.authority == authority.key() @ SoothCoreError::Unauthorized,
    )]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(
        mut,
        close = authority,
        seeds = [MINT_APPROVAL_SEED, approval.mint.as_ref()],
        bump = approval.bump,
    )]
    pub approval: Box<Account<'info, MintApproval>>,
}

/// Stops NEW markets in this mint. Markets that exist run to their end: their
/// traders entered under the approval, and stranding them would be worse than
/// whatever prompted the revocation.
pub fn revoke_quote_mint_handler(_ctx: Context<RevokeQuoteMint>) -> Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fee_is_never_zero_and_never_more_than_the_amount() {
        assert_eq!(fee_on(10_000, 100), 100);
        // A daily round (locks an hour out): 2% most of the day, rising over
        // the last six hours to 5% an hour out
        let close = 1_000_000;
        let lock = close - 3600;
        assert_eq!(fee_bps_at(200, close - 86_400, lock, close), 200);
        assert_eq!(fee_bps_at(200, close - 6 * 3600, lock, close), 200);
        assert_eq!(fee_bps_at(200, close - 3 * 3600 - 1800, lock, close), 350, "halfway up");
        assert_eq!(fee_bps_at(200, close - 3600, lock, close), 500);
        assert_eq!(fee_bps_at(200, close - 120, lock, close), 500, "and no higher");
        // exactly the fixed 6 h to 1 h ramp it had before, every second of the day
        let before = |left: i64| -> u16 {
            if left >= 6 * 3600 { 200 } else if left <= 3600 { 500 } else { (200 + 300 * (6 * 3600 - left) / (5 * 3600)) as u16 }
        };
        for t in close - 86_400..=close {
            assert_eq!(fee_bps_at(200, t, lock, close), before(close - t), "{t}");
        }
        // it only ever rises toward the close
        let mut last = 0;
        for t in (close - 7 * 3600..close).step_by(60) {
            let f = fee_bps_at(200, t, lock, close);
            assert!(f >= last);
            last = f;
        }
        // An hour-long round (locks 2.5 min out): 2% until 15 min out, 5% from 2.5 min
        let lock = close - 150;
        assert_eq!(fee_bps_at(200, close - 3600, lock, close), 200);
        assert_eq!(fee_bps_at(200, close - 900, lock, close), 200);
        assert_eq!(fee_bps_at(200, close - 525, lock, close), 350, "halfway up");
        assert_eq!(fee_bps_at(200, close - 150, lock, close), 500);
        assert_eq!(fee_bps_at(200, close - 10, lock, close), 500, "and no higher");
        // a base above the peak never falls
        assert_eq!(fee_bps_at(700, close - 10, lock, close), 700);
        assert_eq!(fee_on(10_001, 100), 101, "rounds up");
        assert_eq!(fee_on(5, 100), 1, "dust still pays");
        assert_eq!(fee_on(1, 100), 1);
        assert_eq!(fee_on(0, 100), 0, "so a dust position can always be sold");
    }

    #[test]
    fn the_fee_split_sums_to_the_fee() {
        for fee in [0u64, 1, 2, 3, 9, 10, 11, 99, 100, 1_234_567, u64::MAX / 100] {
            let (lp, creator, protocol) = split_fee(fee);
            assert_eq!(lp + creator + protocol, fee, "fee {fee}");
        }
        assert_eq!(split_fee(100), (90, 0, 10));
    }

    #[test]
    fn selling_releases_basis_in_proportion_and_never_more_than_there_is() {
        assert_eq!(basis_released(1_000, 50, 100), 500);
        assert_eq!(basis_released(1_000, 100, 100), 1_000, "a full exit releases everything");
        assert_eq!(basis_released(1_001, 1, 3), 334, "rounds up");
        assert_eq!(basis_released(10, 100, 100), 10);
        assert_eq!(basis_released(10, 1, 0), 0);
        // Selling in pieces never leaves more basis than selling at once would.
        let mut basis = 1_000u64;
        let mut held = 7u64;
        for _ in 0..7 {
            basis -= basis_released(basis, 1, held);
            held -= 1;
        }
        assert_eq!(basis, 0);
    }

    #[test]
    fn a_settled_tent_pays_by_distance_and_a_miss_pays_nothing() {
        let tent = Shape::tent(33, 4);
        let pay = |bin: u8| redemption(STATUS_SETTLED, bin, tent, 100, 999, 0, 0).unwrap();
        assert_eq!(pay(33), 400);
        assert_eq!(pay(32), 300);
        assert_eq!(pay(35), 200);
        assert_eq!(pay(36), 100);
        assert_eq!(pay(37), 0);
        assert_eq!(redemption(STATUS_SETTLED, 40, Shape::band(20, 44), 200, 0, 0, 0), Some(200));
    }

    #[test]
    fn a_void_refunds_what_was_paid_not_what_it_was_marked_at() {
        let any = Shape::tent(10, 2);
        // nothing left before the void: exactly the cost basis, whatever the
        // shares were "worth" (vault == claims)
        assert_eq!(redemption(STATUS_VOID, NO_BIN, any, 1_000_000, 28_076_652, 9_000_000_000, 9_000_000_000), Some(28_076_652));
        // a shortfall is shared, not raced for
        assert_eq!(redemption(STATUS_VOID, NO_BIN, any, 5, 1_000, 750, 1_000), Some(750));
        assert_eq!(redemption(STATUS_VOID, NO_BIN, any, 5, 0, 0, 0), Some(0));
    }

    /// The attack the second audit measured: A buys a bin cheap, P pumps it,
    /// A sells into P, P holds into a void it saw coming. The vault is short
    /// by A's gain. Depositors must still get their deposit back; P wears
    /// A's gain, so the pair nets nothing from the house.
    #[test]
    fn a_void_pays_depositors_first_and_traders_share_the_rest() {
        let (deposit, p_paid, a_gain) = (5_000u64, 8_070u64, 4_434u64);
        let vault = deposit + p_paid - a_gain;
        let (lp, traders) = void_pots(vault, deposit, p_paid);
        assert_eq!(lp, deposit, "the house is whole");
        assert_eq!(traders, p_paid - a_gain);
        let p_back = void_share(p_paid, traders, p_paid);
        assert_eq!(p_back + a_gain, p_paid, "the pair nets zero");
        // two depositors, pro rata and never more than the pot
        assert_eq!(void_share(3_000, lp, deposit) + void_share(2_000, lp, deposit), deposit);
        // a vault short of every deposit: depositors share it, traders get nothing
        assert_eq!(void_pots(4_000, 5_000, 1), (4_000, 0));
        // nobody holds a line: all of it goes to the depositors
        assert_eq!(void_pots(5_150, 5_000, 0), (5_150, 0));
        // a seller who realised a loss leaves a surplus: it goes to open lines
        assert_eq!(void_pots(5_000 + 500 + 150, 5_000, 500), (5_000, 650));
    }

    /// Deposits made before open buy their depth at open. Each one's depth,
    /// recomputed from its size and the stored bell, adds up to the depth the
    /// pool opened with, to rounding; each is sized to cover itself.
    #[test]
    fn early_deposits_recompute_the_depth_the_pool_opened_with() {
        use bytemuck::Zeroable;
        let mut l = Ladder::zeroed();
        l.quote_decimals = 6;
        let (_, vb) = band_width(625_000_000_000_000, 86_400).unwrap();
        l.var_bands_e9 = (vb / 1_000_000_000) as u64;
        let (w, sum) = prior(l.var_bands()).unwrap();
        let deposits = [3_000_000_000u64, 2_000_000_000, 17_000_000];
        let total: u64 = deposits.iter().sum();
        let pool = liquidity_for_deposit(&w, sum, total as i128 * 1_000_000_000_000).unwrap();
        let mut sum_b = 0i128;
        for d in deposits {
            let mut t = LadderTranche::zeroed();
            t.deposit = d;
            let (b, jk, js) = tranche_terms(&l, &t, 31).unwrap();
            assert_eq!((jk, js), (w[31], sum), "joined at the opening odds");
            sum_b += b;
        }
        assert!(pool - sum_b >= 0 && pool - sum_b <= 3, "{pool} vs {sum_b}");
        // a deposit made while trading keeps what it stored
        let mut t = LadderTranche::zeroed();
        t.record_join(42, &w, sum, 0);
        assert_eq!(tranche_terms(&l, &t, 0).unwrap().0, 42);
    }

    /// A thinning own-vault round with three layers that joined while it was
    /// seeding: trades thin toward the lock, and at settlement the layers take
    /// exactly the pool the winners left, split by deposit. The closed form
    /// (constant depth) would not add up to it.
    #[test]
    fn a_thinning_rounds_layers_take_exactly_the_pool_by_deposit() {
        use bytemuck::Zeroable;
        let mut l = Ladder::zeroed();
        l.quote_decimals = 6;
        l.thins = 1;
        let (_, vb) = band_width(625_000_000_000_000, 3_600).unwrap();
        l.var_bands_e9 = (vb / 1_000_000_000) as u64;
        let (mut w, mut sum) = prior(l.var_bands()).unwrap();
        let deposits = [3_000_000_000u64, 2_000_000_000, 17_000_000];
        let total: u64 = deposits.iter().sum();
        let b0 = liquidity_for_deposit(&w, sum, total as i128 * 1_000_000_000_000).unwrap();
        l.set_b_wad(b0);
        l.deposit_total = total;
        l.cash = total;
        (l.opens_at, l.locks_at) = (0, 3_450);
        // Buy the bin that will settle, harder as the hour goes on.
        let k = 36usize;
        for step in 0..30i64 {
            let b = depth_at(l.b_wad(), l.opens_at, l.locks_at, step * 115);
            let size = 200_000_000u64;
            let cost = apply_trade(&mut w, &mut sum, b, Shape::band(k as u8, k as u8), size as i128 * 1_000_000_000_000).unwrap();
            l.cash += wad_to_amount_ceil(cost as u128, 6).unwrap() + 1;
            l.payout[k] += size;
            assert!(l.cash >= l.max_payout(), "solvent at step {step}");
        }
        l.store_curve(&w, sum);
        // settle at k
        l.status = STATUS_SETTLED;
        l.settled_bin = k as u8;
        l.lp_pool = l.cash - l.payout[k];
        let pool = l.lp_pool;
        let closed_form: u64 = deposits.iter().map(|&d| {
            let mut t = LadderTranche::zeroed();
            t.deposit = d;
            let (b, jk, js) = tranche_terms(&l, &t, k).unwrap();
            tranche_principal(d, tranche_pnl(b, jk, js, l.weight(k), l.sum_wad()).unwrap(), 6).unwrap()
        }).sum();
        assert!(closed_form.abs_diff(pool) > 1_000_000, "constant-depth maths is off by more than a token: {closed_form} vs {pool}");
        let mut paid = 0u64;
        for (n, &d) in deposits.iter().enumerate() {
            let mut t = LadderTranche::zeroed();
            t.deposit = d;
            let (p, _) = take_tranche_owed(&mut l, &t).unwrap();
            let fair = (pool as u128 * d as u128 / total as u128) as u64;
            assert!(p.abs_diff(fair) <= 1, "layer {n}: {p} vs {fair}");
            paid += p;
        }
        assert_eq!(paid, pool, "every unit of the pool, no more");
        assert_eq!((l.lp_pool, l.deposit_total), (0, 0));
    }

    #[test]
    fn a_round_trades_for_at_most_a_day_and_locks_a_twenty_fourth_before_its_close() {
        let close = 1_000_000_020; // a whole minute
        let day = round_span(0);
        // started a week ahead: opens a day before its close, locks an hour before
        assert_eq!(round_times(close - 7 * 86_400, close, day), (close - 86_400, close - 3_600));
        // started at noon for a 4pm close: opens in a minute, locks 10 minutes before
        let (o, l) = round_times(close - 4 * 3_600, close, day);
        assert_eq!(o, close - 4 * 3_600 + 60);
        assert_eq!(l, close - (4 * 3_600 - 60) / 24);
        // the shortest round still locks two minutes before
        let (o, l) = round_times(close - MIN_ROUND_SECS, close, day);
        assert!(o < l);
        assert_eq!(close - l, LOCK_GAP_MIN_SECS);
    }

    #[test]
    fn a_short_series_trades_four_periods_and_a_daily_one_a_day() {
        assert_eq!(round_span(0), ROUND_SECS, "daily: unchanged");
        assert_eq!(round_span(900), 3_600, "fifteen minutes: an hour");
        assert_eq!(round_span(60), 240);
        assert_eq!(round_span(3_600), 4 * 3_600);
        assert_eq!(round_span(21_600), ROUND_SECS, "never more than a day");
        assert_eq!(round_span(86_400), ROUND_SECS);
        assert!(thins_for(900) && thins_for(3_600) && thins_for(60));
        // A stuck pot round waits hours, not a week; nothing else changes.
        let mut l = <Ladder as bytemuck::Zeroable>::zeroed();
        l.opens_at = 0;
        l.settles_at = 3_600;
        assert_eq!(void_wait(&l), VOID_FALLBACK_SECS, "own vault: a week");
        l.vault_mode = VAULT_SHARED;
        let pot = if cfg!(feature = "mainnet") { VOID_FALLBACK_SECS } else { crate::state::house::POT_VOID_FALLBACK_SECS };
        assert_eq!(void_wait(&l), pot);
        l.settles_at = ROUND_SECS;
        assert_eq!(void_wait(&l), VOID_FALLBACK_SECS, "a daily house round: a week");
        assert!(!thins_for(0) && !thins_for(86_400), "daily rounds keep their depth");

        // A fifteen-minute series funded well ahead: round i opens exactly at
        // the close of round i - 4, an hour long, locking 2.5 min out.
        let close_of = |i: i64| i * 900 + 120;
        let i = 2_000_000;
        let (o, l) = round_times(close_of(i) - 7 * 86_400, close_of(i), round_span(900));
        assert_eq!(o, close_of(i - 4), "opens on an earlier round's close");
        assert_eq!(close_of(i) - l, 150);
        // the four rounds after it all trade at once with it
        for j in 1..4 {
            let (oj, _) = round_times(close_of(i) - 86_400, close_of(i + j), round_span(900));
            assert!(oj < close_of(i), "round i+{j} is open while round i is");
        }
        let (o4, _) = round_times(close_of(i) - 86_400, close_of(i + 4), round_span(900));
        assert_eq!(o4, close_of(i), "round i+4 opens as round i settles, on the same price");
    }

    #[test]
    fn a_late_round_opens_on_a_whole_minute() {
        let close = 1_000_000_020;
        for now in close - 3_000..close - 2_000 {
            let (o, l) = round_times(now, close, round_span(900));
            assert_eq!(o % OPEN_STEP_SECS, 0, "{now}");
            assert!(o >= now + OPEN_DELAY_SECS && o < now + OPEN_DELAY_SECS + OPEN_STEP_SECS, "{now}");
            assert!(o < l && l < close);
        }
        // already on a whole minute after the delay: no extra wait
        assert_eq!(round_times(close - 3_060, close, round_span(900)).0, close - 3_000);
        // one second past: the next minute
        assert_eq!(round_times(close - 3_059, close, round_span(900)).0, close - 2_940);
        // a close that is not a whole minute still opens one span before it when early
        assert_eq!(round_times(0, 1_000_000_007, round_span(0)).0, 1_000_000_007 - ROUND_SECS);
    }

    #[test]
    fn a_thinning_round_splits_its_pool_by_deposit_and_strands_nothing() {
        assert_eq!(thin_principal(1_000, 1_000, 1_000), 1_000, "one layer takes it all");
        // three layers, 1:2:3, in any order: each its share, the last the rest
        for order in [[1u64, 2, 3], [3, 2, 1], [2, 3, 1]] {
            let (mut pool, mut left, mut paid) = (1_001u64, 6u64, vec![]);
            for d in order {
                let p = thin_principal(pool, d, left);
                pool -= p;
                left -= d;
                paid.push((d, p));
            }
            assert_eq!(pool, 0, "nothing stranded");
            for (d, p) in paid {
                let fair = 1_001 * d / 6;
                assert!(p + 1 >= fair && p <= fair + 1, "{d}: {p} vs {fair}");
            }
        }
        assert_eq!(thin_principal(0, 5, 10), 0, "a pool the winners emptied pays nothing");
    }

    #[test]
    fn nothing_is_redeemable_before_the_market_is_final() {
        let s = Shape::band(1, 2);
        assert_eq!(redemption(STATUS_SEEDING, 0, s, 1, 1, 1, 1), None);
        assert_eq!(redemption(STATUS_OPEN, 0, s, 1, 1, 1, 1), None);
    }

    #[test]
    fn lps_share_pro_rata_and_never_more_than_the_pool() {
        assert_eq!(lp_share(1_000, 250, 1_000), 250);
        assert_eq!(lp_share(1_000, 1, 3), 333, "floors");
        let parts: u64 = [1u64, 1, 1].iter().map(|s| lp_share(1_000, *s, 3)).sum();
        assert!(parts <= 1_000);
        assert_eq!(lp_share(1_000, 5, 0), 0);
    }

    #[test]
    fn the_settler_takes_half_the_protocols_cut_and_the_split_never_over_pays() {
        assert_eq!(settle_bounty(1_000), 500);
        assert_eq!(settle_bounty(1), 0);
        assert_eq!(settle_bounty(0), 0);
        for f in [3u64, 999, 1_000_001] {
            assert!(settle_bounty(f) <= f);
        }
    }

    #[test]
    fn a_tranches_principal_rounds_against_it_and_never_goes_negative() {
        let wad = crate::math::WAD;
        assert_eq!(tranche_principal(1_000_000, 0, 6), Some(1_000_000));
        assert_eq!(tranche_principal(1_000_000, wad / 2 + 1, 6), Some(1_500_000), "gain floors");
        assert_eq!(tranche_principal(1_000_000, -(wad / 2 + 1), 6), Some(499_999), "loss ceils");
        assert_eq!(tranche_principal(1_000_000, -5 * wad, 6), Some(0));
    }

    #[test]
    fn a_tranche_earns_only_the_fees_accrued_after_it_joined() {
        let mut l: Ladder = bytemuck::Zeroable::zeroed();
        // Alone: the first tranche (b = 1,000) takes the whole of the first fee.
        l.accrue_lp_fee(800, 1_000);
        let snap = l.acc_fee();
        // A second tranche of b = 3,000 joins; the next fee splits 1:3.
        l.accrue_lp_fee(800, 4_000);
        let first = tranche_fees(1_000, l.acc_fee(), 0).unwrap();
        let second = tranche_fees(3_000, l.acc_fee(), snap).unwrap();
        assert_eq!(first, 800 + 200);
        assert_eq!(second, 600);
        assert_eq!(first + second, 1_600);
        assert_eq!(tranche_fees(1, 5, 9), None, "an accumulator never runs backwards");
    }

    /// The audit's LP join: 100 tokens quoted at a 1% fee, signed for its
    /// gross, landing after a scheduled 99% fee took effect.
    #[test]
    fn a_deposit_never_takes_more_than_the_wallet_signed_for() {
        let net = 100_000_000u64;
        let one_pct = Some((100u16, u64::MAX));
        let signed = crate::token_guard::gross_for(net, one_pct).unwrap();
        assert_eq!(signed, 101_010_102);
        assert_eq!(gross_within(net, one_pct, signed).unwrap(), signed, "the fee it was quoted at");
        assert_eq!(gross_within(net, None, signed).unwrap(), net, "a fee dropped costs less");
        let err = gross_within(net, Some((9_900, u64::MAX)), signed).unwrap_err();
        assert_eq!(err, error!(SoothCoreError::SlippageExceeded));
        // the fee's cap counts: 99% capped at 1 token costs less than 1%
        // did, capped at 2 tokens more
        assert_eq!(gross_within(net, Some((9_900, 1_000_000)), signed).unwrap(), net + 1_000_000);
        let capped = Some((9_900u16, 2_000_000u64));
        assert!(gross_within(net, capped, signed).is_err());
        assert_eq!(gross_within(net, capped, net + 2_000_000).unwrap(), net + 2_000_000);
        // an unbounded cap is the old behaviour, and the reason for this one
        assert_eq!(gross_within(net, Some((9_900, u64::MAX)), u64::MAX).unwrap(), 10_000_000_000);
    }

    /// The audit's sale: 28.25 tokens out of the vault, a 50% fee on the way,
    /// against a signed minimum of what lands.
    #[test]
    fn a_sale_is_held_to_what_the_wallet_received() {
        let (before, min_net) = (5_000_000_000u64, 27_968_472u64);
        assert_eq!(received_at_least(before, before + 27_968_473, min_net).unwrap(), 27_968_473);
        assert_eq!(received_at_least(before, before + min_net, min_net).unwrap(), min_net, "exactly the minimum lands");
        let err = received_at_least(before, before + 14_196_473, min_net).unwrap_err();
        assert_eq!(err, error!(SoothCoreError::SlippageExceeded));
        assert!(received_at_least(before, before + min_net - 1, min_net).is_err(), "a unit short of it");
        assert_eq!(received_at_least(before, before, 0).unwrap(), 0, "a dust sale that pays nothing");
    }
}
