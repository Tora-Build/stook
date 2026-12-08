//! The house: one standing pool per series that rolls from round to round
//! (`state::house`). Every instruction here is permissionless except a
//! depositor's own deposit, withdrawal, cancel and claim.
//!
//! A day of a house: the keeper settles yesterday's round, `house_collect`
//! books the house's tranche home and processes the queue at the price the
//! round left, `house_start` starts today's round with as much as its
//! trading can carry (`commit_for`), and the round opens. Deposits and withdrawals asked for during the
//! day wait for the next collect.
//!
//! Every round a house starts keeps its money in the house's own vault (a
//! shared vault, `VAULT_SHARED`), so rolling from one round to the next moves
//! no tokens at all: a coin that takes a fee on every transfer loses nothing
//! between rounds. Tokens move only when someone deposits, withdraws, trades
//! or collects, exactly as on any round.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

use crate::error::SoothCoreError;
use crate::instructions::ladder::{init_round, join, one_token, pull, round_span, round_window, take_tranche_owed, MIN_ROUND_SECS};
use crate::state::combo::{ComboBook, COMBO_BOOK_SEED};
use crate::state::house::*;
use crate::state::ladder::*;
use crate::state::{require_not_paused, ProtocolConfig, Series, PROTOCOL_CONFIG_SEED};

/// Pay `amount` out of a vault the house signs for. Shared with the combo
/// instructions, which pay winners from the pot's vault.
pub(crate) fn send<'info>(
    amount: u64,
    from: &InterfaceAccount<'info, TokenAccount>,
    to: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    seeds: &[&[&[u8]]],
    mint: &InterfaceAccount<'info, Mint>,
    token_program: &Interface<'info, TokenInterface>,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            TransferChecked { from: from.to_account_info(), mint: mint.to_account_info(), to: to.clone(), authority: authority.clone() },
            seeds,
        ),
        amount,
        mint.decimals,
    )
}

/// Bring a stake up to date: its queued entry, if its epoch has ended, at
/// that epoch's price; and its shares, if a round since voided them.
fn book(stake: &mut HouseStake, house: &House, epoch: Option<&HouseEpoch>) -> Result<()> {
    if stake.has_pending() && stake.pending_epoch < house.epoch {
        let e = epoch.ok_or(SoothCoreError::HouseEpochMissing)?;
        require!(e.house == stake.house && e.epoch == stake.pending_epoch, SoothCoreError::HouseEpochMissing);
        book_from_epoch(stake, e).ok_or(SoothCoreError::MathOverflow)?;
    }
    if stake.generation != house.generation && !stake.has_pending() {
        stake.shares = 0;
        stake.generation = house.generation;
    }
    Ok(())
}

// ── create ───────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct HouseCreate<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,

    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    pub series: Box<Account<'info, Series>>,

    /// One house per series.
    #[account(init, payer = payer, space = House::SPACE, seeds = [HOUSE_SEED, series.key().as_ref()], bump)]
    pub house: Box<Account<'info, House>>,

    #[account(address = series.quote_mint @ SoothCoreError::LadderWrongAccount)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        init,
        payer = payer,
        seeds = [HOUSE_VAULT_SEED, house.key().as_ref()],
        bump,
        token::mint = quote_mint,
        token::authority = house,
        token::token_program = token_program,
    )]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(seeds = [MINT_APPROVAL_SEED, quote_mint.key().as_ref()], bump = mint_approval.bump)]
    pub mint_approval: Option<Box<Account<'info, MintApproval>>>,

    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

pub fn house_create_handler(ctx: Context<HouseCreate>) -> Result<()> {
    require_not_paused(&ctx.accounts.config)?;
    crate::token_guard::assert_mint_allowed(&ctx.accounts.quote_mint.to_account_info(), ctx.accounts.mint_approval.is_some())?;

    let h = &mut ctx.accounts.house;
    h.series = ctx.accounts.series.key();
    h.quote_mint = ctx.accounts.quote_mint.key();
    h.vault = ctx.accounts.vault.key();
    h.bump = ctx.bumps.house;
    h.vault_bump = ctx.bumps.vault;
    Ok(())
}

// ── deposit ──────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct HouseDeposit<'info> {
    #[account(mut)]
    pub lp: Signer<'info>,

    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut)]
    pub house: Box<Account<'info, House>>,

    #[account(address = house.quote_mint)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut, address = house.vault)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(mut, token::mint = quote_mint, token::authority = lp, token::token_program = token_program)]
    pub lp_token: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        init_if_needed,
        payer = lp,
        space = HouseStake::SPACE,
        seeds = [HOUSE_STAKE_SEED, house.key().as_ref(), lp.key().as_ref()],
        bump,
    )]
    pub stake: Box<Account<'info, HouseStake>>,

    /// The record of the epoch the stake's queued entry belongs to, when that
    /// epoch has ended; otherwise absent.
    pub epoch: Option<Box<Account<'info, HouseEpoch>>>,

    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[event]
pub struct HouseDeposited {
    pub house: Pubkey,
    pub owner: Pubkey,
    pub amount: u64,
    /// Zero when queued: minted at the next collect.
    pub shares: u128,
}

/// Idle house: mint shares now, at the price of the moment. House in a
/// round: queue the deposit for the price after the round. `amount` is what
/// the house is credited; on a coin with a transfer fee the wallet sends a
/// little more, at most `max_gross`.
pub fn house_deposit_handler(ctx: Context<HouseDeposit>, amount: u64, max_gross: u64) -> Result<()> {
    require_not_paused(&ctx.accounts.config)?;
    require!(amount >= one_token(ctx.accounts.quote_mint.decimals)?, SoothCoreError::LadderSeedTooSmall);
    pull(
        amount,
        max_gross,
        &ctx.accounts.lp_token.to_account_info(),
        &ctx.accounts.lp.to_account_info(),
        &ctx.accounts.quote_mint,
        &mut ctx.accounts.vault,
        &ctx.accounts.token_program,
    )?;

    let house_key = ctx.accounts.house.key();
    let h = &mut ctx.accounts.house;
    let s = &mut ctx.accounts.stake;
    if s.house == Pubkey::default() {
        s.house = house_key;
        s.owner = ctx.accounts.lp.key();
        s.generation = h.generation;
        s.bump = ctx.bumps.stake;
    }
    book(s, h, ctx.accounts.epoch.as_deref().map(|a| &**a))?;

    let shares = if h.idle() {
        let minted = shares_for(amount, h.assets, h.total_shares).ok_or(SoothCoreError::MathOverflow)?;
        h.assets = h.assets.checked_add(amount).ok_or(SoothCoreError::MathOverflow)?;
        h.total_shares = h.total_shares.checked_add(minted).ok_or(SoothCoreError::MathOverflow)?;
        s.shares = s.shares.checked_add(minted).ok_or(SoothCoreError::MathOverflow)?;
        minted
    } else {
        h.pending_deposits = h.pending_deposits.checked_add(amount).ok_or(SoothCoreError::MathOverflow)?;
        s.pending_deposit = s.pending_deposit.checked_add(amount).ok_or(SoothCoreError::MathOverflow)?;
        s.pending_epoch = h.epoch;
        0
    };
    emit!(HouseDeposited { house: house_key, owner: s.owner, amount, shares });
    Ok(())
}

// ── withdraw, cancel, claim ─────────────────────────────────────────────────

#[derive(Accounts)]
pub struct HouseLp<'info> {
    pub lp: Signer<'info>,

    #[account(mut)]
    pub house: Box<Account<'info, House>>,

    #[account(
        mut,
        seeds = [HOUSE_STAKE_SEED, house.key().as_ref(), lp.key().as_ref()],
        bump = stake.bump,
    )]
    pub stake: Box<Account<'info, HouseStake>>,

    pub epoch: Option<Box<Account<'info, HouseEpoch>>>,

    #[account(address = house.quote_mint)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut, address = house.vault)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(mut, token::mint = quote_mint, token::authority = lp, token::token_program = token_program)]
    pub lp_token: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_program: Interface<'info, TokenInterface>,
}

impl<'info> HouseLp<'info> {
    fn pay(&self, amount: u64) -> Result<()> {
        let series = self.house.series;
        let seeds: &[&[&[u8]]] = &[&[HOUSE_SEED, series.as_ref(), &[self.house.bump]]];
        send(amount, &self.vault, &self.lp_token.to_account_info(), &self.house.to_account_info(), seeds, &self.quote_mint, &self.token_program)
    }
}

#[event]
pub struct HouseWithdrawn {
    pub house: Pubkey,
    pub owner: Pubkey,
    pub shares: u128,
    /// Zero when queued: paid at the next collect, then claimed.
    pub paid: u64,
}

/// Idle house: burn and pay now. House in a round: queue the shares; they
/// bear the round's result and are paid at the price after it. Never paused:
/// a pause must not hold anyone's money. Only a listed coin's seed waits out
/// its lock, which its lister agreed to (`coin_list`).
pub fn house_withdraw_handler(ctx: Context<HouseLp>, shares: u128) -> Result<()> {
    let house_key = ctx.accounts.house.key();
    let paid = {
        let h = &mut ctx.accounts.house;
        let s = &mut ctx.accounts.stake;
        book(s, h, ctx.accounts.epoch.as_deref().map(|a| &**a))?;
        // A listed coin's seed stays its week, unless the listing was turned down.
        require!(s.locked_until <= Clock::get()?.unix_timestamp || h.opens_after == crate::state::listing::HOUSE_REJECTED, SoothCoreError::HouseStakeLocked);
        let free = s.shares.checked_sub(s.pending_withdraw).ok_or(SoothCoreError::MathOverflow)?;
        require!(shares > 0 && shares <= free, SoothCoreError::HouseNotEnoughShares);
        if h.idle() {
            let paid = assets_for(shares, h.assets, h.total_shares).ok_or(SoothCoreError::MathOverflow)?;
            h.assets -= paid;
            h.total_shares -= shares;
            s.shares -= shares;
            paid
        } else {
            s.pending_withdraw += shares;
            s.pending_epoch = h.epoch;
            h.pending_withdraw_shares = h.pending_withdraw_shares.checked_add(shares).ok_or(SoothCoreError::MathOverflow)?;
            0
        }
    };
    ctx.accounts.pay(paid)?;
    emit!(HouseWithdrawn { house: house_key, owner: ctx.accounts.lp.key(), shares, paid });
    Ok(())
}

/// Take back a deposit still queued in the round in progress.
pub fn house_cancel_deposit_handler(ctx: Context<HouseLp>) -> Result<()> {
    let back = {
        let h = &mut ctx.accounts.house;
        let s = &mut ctx.accounts.stake;
        require!(!h.idle() && s.pending_epoch == h.epoch && s.pending_deposit > 0, SoothCoreError::HouseIdle);
        let back = s.pending_deposit;
        s.pending_deposit = 0;
        h.pending_deposits -= back;
        back
    };
    ctx.accounts.pay(back)
}

/// Collect processed withdrawals.
pub fn house_claim_handler(ctx: Context<HouseLp>) -> Result<()> {
    let owed = {
        let h = &mut ctx.accounts.house;
        let s = &mut ctx.accounts.stake;
        book(s, h, ctx.accounts.epoch.as_deref().map(|a| &**a))?;
        let owed = s.claimable.min(h.claimable);
        s.claimable = 0;
        h.claimable -= owed;
        owed
    };
    ctx.accounts.pay(owed)
}

// ── start a round ───────────────────────────────────────────────────────────

#[derive(Accounts)]
#[instruction(index: u32)]
pub struct HouseStart<'info> {
    /// Anyone. Pays the round's and the tranche's rent; gets the tranche's
    /// back at collect and the round's when it is closed.
    #[account(mut)]
    pub cranker: Signer<'info>,

    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut, seeds = [HOUSE_SEED, series.key().as_ref()], bump = house.bump)]
    pub house: Box<Account<'info, House>>,

    #[account(constraint = series.active @ SoothCoreError::SeriesInactive)]
    pub series: Box<Account<'info, Series>>,

    /// The day's one round, the same address `ladder_create` would use: a day
    /// the house starts is a day nobody else can start, and the other way
    /// round.
    #[account(
        init,
        payer = cranker,
        space = Ladder::SPACE,
        seeds = [LADDER_SEED, series.key().as_ref(), &index.to_le_bytes()],
        bump,
    )]
    pub ladder: AccountLoader<'info, Ladder>,

    #[account(address = house.quote_mint)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        init,
        payer = cranker,
        space = LadderTranche::SPACE,
        seeds = [LADDER_TRANCHE_SEED, ladder.key().as_ref(), house.key().as_ref(), &[0u8]],
        bump,
    )]
    pub tranche: AccountLoader<'info, LadderTranche>,

    pub system_program: Program<'info, System>,
}

#[event]
pub struct HouseStarted {
    pub house: Pubkey,
    pub ladder: Pubkey,
    pub index: u32,
    pub amount: u64,
}

/// Start a round of the house's series, its money kept in the house's vault.
/// Nobody has traded it, nobody can have: it is created here. The house is
/// its first and, until others join, only depositor.
///
/// A daily house funds one round at a time, with as much as its trading can
/// carry (`commit_for`). A house of a series of fifteen minutes or less
/// (`is_pot`, devnet only) is a multi house: it funds several overlapping
/// rounds at once, 1% of the fund each
/// (`multi_start`).
pub fn house_start_handler(ctx: Context<HouseStart>, index: u32) -> Result<()> {
    require_not_paused(&ctx.accounts.config)?;
    let now = Clock::get()?.unix_timestamp;
    let decimals = ctx.accounts.quote_mint.decimals;
    let window = round_window(&ctx.accounts.series, index, now)?;
    let multi = is_pot(ctx.accounts.series.period_secs);
    let amount = if multi {
        multi_start(&ctx.accounts.house, &ctx.accounts.series, window.2, now)?
    } else {
        let h = &ctx.accounts.house;
        require!(h.idle(), SoothCoreError::HouseBusy);
        // Only one of the next two closes: nobody can tie the fund up in a
        // round weeks ahead, where its withdrawals would wait until it ends.
        require!(index <= daily_reach(&ctx.accounts.series, now), SoothCoreError::LadderBadTimes);
        // Sized to the fees the house has been earning; the rest waits in the vault.
        commit_for(h.assets, h.fee_ema)
    };
    require!(amount >= one_token(decimals)?, SoothCoreError::HouseTooSmall);

    {
        let h = &ctx.accounts.house;
        let mut l = ctx.accounts.ladder.load_init()?;
        init_round(
            &mut l,
            &ctx.accounts.series,
            index,
            window,
            h.quote_mint,
            decimals,
            h.vault,
            ctx.accounts.cranker.key(),
            h.key(),
        );
        l.vault_mode = VAULT_SHARED;
        l.authority_bump = h.bump;
        l.vault_bump = h.vault_bump;
        l.bump = ctx.bumps.ladder;

        let mut t = ctx.accounts.tranche.load_init()?;
        t.ladder = ctx.accounts.ladder.key();
        t.owner = h.key();
        t.index = 0;
        t.bump = ctx.bumps.tranche;
        // Bookkeeping only: the money is already in the vault the round uses.
        join(&mut l, &mut t, amount)?;
        l.open_tranches = 1;
    }

    let h = &mut ctx.accounts.house;
    h.round = ctx.accounts.ladder.key();
    h.rent_payer = ctx.accounts.cranker.key();
    h.assets -= amount;
    h.last_index = index;
    if multi {
        // `round` is the last round started: while any is live the house is
        // busy and deposits and withdrawals queue for the drain.
        if h.peak_price == 0 {
            h.peak_price = share_price(h.assets + h.in_round + amount, h.total_shares);
        }
        if h.live_rounds == 0 {
            h.drained_day = drain_day(Clock::get()?.unix_timestamp);
        }
        h.in_round = h.in_round.checked_add(amount).ok_or(SoothCoreError::MathOverflow)?;
        h.live_rounds += 1;
    } else {
        h.in_round = amount;
    }
    emit!(HouseStarted { house: h.key(), ladder: h.round, index, amount });
    Ok(())
}

/// The rules for one more round of a multi house closing at `settles_at`,
/// and what it takes: 1% of the fund. `house_start` is open to anyone, so
/// every limit on the pot lives here, not in the keeper.
/// The latest round a daily house may start at `now`: the second close that
/// can still be started (`MIN_ROUND_SECS` ahead). Two, not one, so that a
/// day somebody already took with a round of their own does not stop it.
fn daily_reach(series: &Series, now: i64) -> u32 {
    let mut i = series.next_round(series.index_at_or_before(now));
    if series.close_of(i) < now + MIN_ROUND_SECS {
        i = series.next_round(i);
    }
    series.next_round(i)
}

fn multi_start(h: &House, series: &Series, settles_at: i64, now: i64) -> Result<u64> {
    // A house still in a round it started as a daily house finishes it first.
    require!(h.live_rounds > 0 || h.idle(), SoothCoreError::HouseBusy);
    require!(h.live_rounds < MULTI_MAX_LIVE, SoothCoreError::HouseBusy);
    let span = round_span(series.period_secs);
    // Only rounds that open within ten minutes: nobody can tie the fund up
    // in rounds weeks ahead.
    require!(settles_at <= now + multi_reach(span), SoothCoreError::LadderBadTimes);
    // Once a day the house runs empty, so its queue is priced on booked
    // results only: no round may close in the window after the drain, and
    // after the drain instant nothing starts until the house has drained.
    require!(!in_drain(settles_at, span), SoothCoreError::HouseInDrain);
    require!(h.live_rounds == 0 || h.drained_day == drain_day(now), SoothCoreError::HouseInDrain);
    require!(!drawn_down(share_price(h.assets + h.in_round, h.total_shares), h.peak_price), SoothCoreError::HousePaused);
    Ok(multi_commit(h.assets, h.in_round))
}

// ── collect a round ─────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct HouseCollect<'info> {
    /// Anyone, once the round is final. Pays the epoch record's rent, when
    /// there is one.
    #[account(mut)]
    pub cranker: Signer<'info>,

    #[account(mut)]
    pub house: Box<Account<'info, House>>,

    #[account(
        mut,
        address = house.round @ SoothCoreError::HouseIdle,
        constraint = ladder.load()?.shared_vault() && ladder.load()?.vault == house.vault @ SoothCoreError::LadderWrongAccount,
    )]
    pub ladder: AccountLoader<'info, Ladder>,

    #[account(
        mut,
        close = rent_payer,
        seeds = [LADDER_TRANCHE_SEED, ladder.key().as_ref(), house.key().as_ref(), &[0u8]],
        bump,
    )]
    pub tranche: AccountLoader<'info, LadderTranche>,

    /// CHECK: paid the tranche's rent at start; bound to the house.
    #[account(mut, address = house.rent_payer @ SoothCoreError::LadderWrongAccount)]
    pub rent_payer: UncheckedAccount<'info>,

    /// The price this epoch's queue is processed at, for the stakes in it to
    /// book later. Only when something is queued: with an empty queue no
    /// stake belongs to this epoch, and the record's rent would be spent for
    /// nothing every day (it is never closed).
    #[account(
        init,
        payer = cranker,
        space = HouseEpoch::SPACE,
        seeds = [HOUSE_EPOCH_SEED, house.key().as_ref(), &house.epoch.to_le_bytes()],
        bump,
    )]
    pub epoch: Option<Box<Account<'info, HouseEpoch>>>,

    pub system_program: Program<'info, System>,
}

#[event]
pub struct HouseCollected {
    pub house: Pubkey,
    pub ladder: Pubkey,
    pub epoch: u32,
    pub sent: u64,
    pub returned: u64,
    pub withdrawals_paid: u64,
    pub deposits_minted: u64,
    pub wiped: bool,
}

/// Book the house's tranche home from a finished round, by the round's own
/// rules, and process the queue at the price it left. The round and the
/// house share one vault, so nothing moves: what the round owes the house
/// leaves the round's books and joins the house's.
pub fn house_collect_handler(ctx: Context<HouseCollect>) -> Result<()> {
    // A multi house collects each round on its own (`house_collect_round`).
    require!(ctx.accounts.house.live_rounds == 0, SoothCoreError::HouseMultiOnly);
    let ladder_key = ctx.accounts.ladder.key();
    let (returned, fees, settled) = {
        let mut l = ctx.accounts.ladder.load_mut()?;
        let t = ctx.accounts.tranche.load()?;
        let (principal, fees) = take_tranche_owed(&mut l, &t)?;
        (principal.checked_add(fees).ok_or(SoothCoreError::MathOverflow)?, fees, l.status == STATUS_SETTLED)
    };

    let house_key = ctx.accounts.house.key();
    let h = &mut ctx.accounts.house;
    let sent = h.in_round;
    h.assets = h.assets.checked_add(returned).ok_or(SoothCoreError::MathOverflow)?;
    h.in_round = 0;
    h.round = Pubkey::default();
    // A void refunds its fees, so it says nothing about what the house earns.
    if settled {
        h.fee_ema = next_fee_ema(h.fee_ema, fees);
    }

    let epoch = h.epoch;
    let bump = ctx.bumps.epoch;
    let (paid, deposits, wiped) = end_epoch(h, house_key, ctx.accounts.epoch.as_deref_mut().map(|a| &mut **a), bump)?;

    emit!(HouseCollected {
        house: house_key,
        ladder: ladder_key,
        epoch,
        sent,
        returned,
        withdrawals_paid: paid,
        deposits_minted: deposits,
        wiped,
    });
    Ok(())
}

/// The end of an epoch, once no round holds the house's money: the queue is
/// processed at the price the house stands at, recorded for the stakes in
/// it, and the next epoch begins. `(withdrawals paid, deposits minted, wiped)`.
fn end_epoch(h: &mut House, house_key: Pubkey, record: Option<&mut HouseEpoch>, bump: Option<u8>) -> Result<(u64, u64, bool)> {
    let queued = h.pending_deposits > 0 || h.pending_withdraw_shares > 0;
    require!(!queued || record.is_some(), SoothCoreError::HouseEpochMissing);
    // The price the queue is processed at, as `process_queue` reads it.
    let wipes = h.assets == 0 && h.total_shares > 0;
    let (assets, shares) = (h.assets, if wipes { 0 } else { h.total_shares });
    let epoch = h.epoch;
    let deposits = h.pending_deposits;
    let (paid, _, wiped) = process_queue(h).ok_or(SoothCoreError::MathOverflow)?;
    if let Some(e) = record {
        e.house = house_key;
        e.epoch = epoch;
        e.bump = bump.ok_or(SoothCoreError::HouseEpochMissing)?;
        e.assets = assets;
        e.shares = shares;
        e.wiped = wiped;
        e.generation = h.generation;
    }
    h.epoch = h.epoch.checked_add(1).ok_or(SoothCoreError::MathOverflow)?;
    Ok((paid, deposits, wiped))
}

// ── collect one round of a multi house ──────────────────────────────────────

#[derive(Accounts)]
pub struct HouseCollectRound<'info> {
    /// Anyone, once the round is final. Pays the epoch record's rent, when
    /// there is one.
    #[account(mut)]
    pub cranker: Signer<'info>,

    #[account(mut)]
    pub house: Box<Account<'info, House>>,

    /// One of the house's rounds: in its vault, of its series.
    #[account(
        mut,
        constraint = ladder.load()?.shared_vault()
            && ladder.load()?.vault == house.vault
            && ladder.load()?.series == house.series @ SoothCoreError::LadderWrongAccount,
    )]
    pub ladder: AccountLoader<'info, Ladder>,

    #[account(
        mut,
        close = creator,
        seeds = [LADDER_TRANCHE_SEED, ladder.key().as_ref(), house.key().as_ref(), &[0u8]],
        bump,
    )]
    pub tranche: AccountLoader<'info, LadderTranche>,

    /// CHECK: whoever started the round paid the tranche's rent; gets it back.
    #[account(mut, address = ladder.load()?.creator @ SoothCoreError::LadderWrongAccount)]
    pub creator: UncheckedAccount<'info>,

    /// As in `house_collect`: only when this collect drains the house and
    /// something is queued.
    #[account(
        init,
        payer = cranker,
        space = HouseEpoch::SPACE,
        seeds = [HOUSE_EPOCH_SEED, house.key().as_ref(), &house.epoch.to_le_bytes()],
        bump,
    )]
    pub epoch: Option<Box<Account<'info, HouseEpoch>>>,

    pub system_program: Program<'info, System>,
}

#[event]
pub struct HouseRoundCollected {
    pub house: Pubkey,
    pub ladder: Pubkey,
    pub sent: u64,
    pub returned: u64,
    /// Rounds still live after this one.
    pub live_rounds: u8,
    pub share_price: u64,
    pub peak_price: u64,
    /// This collect drained the house: the queue was processed and `epoch`
    /// ended (the fields below are zero otherwise).
    pub drained: bool,
    pub epoch: u32,
    pub withdrawals_paid: u64,
    pub deposits_minted: u64,
    pub wiped: bool,
}

/// Book one finished round of a multi house home. No token moves. When it
/// was the last live round, the house has drained: its queue is processed
/// exactly as `house_collect` processes a daily house's.
pub fn house_collect_round_handler(ctx: Context<HouseCollectRound>) -> Result<()> {
    require!(ctx.accounts.house.live_rounds > 0, SoothCoreError::HouseMultiOnly);
    let ladder_key = ctx.accounts.ladder.key();
    let (returned, fees, settled, sent) = {
        let mut l = ctx.accounts.ladder.load_mut()?;
        let t = ctx.accounts.tranche.load()?;
        let (principal, fees) = take_tranche_owed(&mut l, &t)?;
        (principal.checked_add(fees).ok_or(SoothCoreError::MathOverflow)?, fees, l.status == STATUS_SETTLED, t.deposit)
    };

    let house_key = ctx.accounts.house.key();
    let h = &mut ctx.accounts.house;
    h.assets = h.assets.checked_add(returned).ok_or(SoothCoreError::MathOverflow)?;
    h.in_round = h.in_round.checked_sub(sent).ok_or(SoothCoreError::MathOverflow)?;
    h.live_rounds -= 1;
    if settled {
        h.fee_ema = next_fee_ema(h.fee_ema, fees);
    }
    let price = share_price(h.assets + h.in_round, h.total_shares);
    h.peak_price = h.peak_price.max(price);

    let drained = h.live_rounds == 0;
    let epoch = h.epoch;
    let (paid, deposits, wiped) = if drained {
        // The pot drains only with no combo open: its queue must be priced
        // with every combo result booked. The book comes as the first extra
        // account; a collect that does not drain ignores it.
        let ai = ctx.remaining_accounts.first().ok_or(error!(SoothCoreError::ComboOpen))?;
        let (pda, _) = Pubkey::find_program_address(&[COMBO_BOOK_SEED, house_key.as_ref()], &crate::ID);
        require_keys_eq!(ai.key(), pda, SoothCoreError::ComboOpen);
        if ai.owner == &crate::ID && !ai.data_is_empty() {
            let b = ComboBook::try_deserialize(&mut &ai.try_borrow_data()?[..])?;
            require!(b.open == 0 && b.locked == 0, SoothCoreError::ComboOpen);
        }
        h.round = Pubkey::default();
        h.drained_day = drain_day(Clock::get()?.unix_timestamp);
        let bump = ctx.bumps.epoch;
        let r = end_epoch(h, house_key, ctx.accounts.epoch.as_deref_mut().map(|a| &mut **a), bump)?;
        if r.2 {
            // A new generation starts a new peak.
            h.peak_price = 0;
        }
        r
    } else {
        // Nothing is processed while rounds are live, so no record is made.
        require!(ctx.accounts.epoch.is_none(), SoothCoreError::HouseBusy);
        (0, 0, false)
    };

    emit!(HouseRoundCollected {
        house: house_key,
        ladder: ladder_key,
        sent,
        returned,
        live_rounds: h.live_rounds,
        share_price: price,
        peak_price: h.peak_price,
        drained,
        epoch: if drained { epoch } else { 0 },
        withdrawals_paid: paid,
        deposits_minted: deposits,
        wiped,
    });
    Ok(())
}

// ── rearm a paused multi house ──────────────────────────────────────────────

#[derive(Accounts)]
pub struct HouseRearm<'info> {
    pub authority: Signer<'info>,

    #[account(
        seeds = [PROTOCOL_CONFIG_SEED],
        bump = config.bump,
        constraint = config.authority == authority.key() @ SoothCoreError::Unauthorized,
    )]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut, has_one = series @ SoothCoreError::LadderWrongAccount)]
    pub house: Box<Account<'info, House>>,

    /// The house's series: only a multi house has a peak to rearm.
    pub series: Box<Account<'info, Series>>,
}

#[event]
pub struct HouseRearmed {
    pub house: Pubkey,
    pub old_peak: u64,
    pub peak_price: u64,
}

/// Take the share price of now as the new peak, which lifts a drawdown
/// pause. The protocol authority only: a loss of a fifth is a reason for a
/// person to look before the pot trades on.
pub fn house_rearm_handler(ctx: Context<HouseRearm>) -> Result<()> {
    require!(is_pot(ctx.accounts.series.period_secs), SoothCoreError::HouseMultiOnly);
    let h = &mut ctx.accounts.house;
    let old_peak = h.peak_price;
    h.peak_price = share_price(h.assets + h.in_round, h.total_shares);
    emit!(HouseRearmed { house: h.key(), old_peak, peak_price: h.peak_price });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::calendar::days_from_civil;
    use crate::state::series::{CLOCK_NEW_YORK_WEEKDAYS, VAR_MIN};

    fn weekdays() -> Series {
        Series { feed_id: [0; 32], quote_mint: Pubkey::default(), period_secs: 0, close_secs: 16 * 3600, clock: CLOCK_NEW_YORK_WEEKDAYS, active: true, bump: 0, var_wad: 4 * VAR_MIN * 100, last_price: 0, last_expo: 0, last_at: 0, observations: 0 }
    }

    #[test]
    fn a_daily_house_starts_only_one_of_the_next_two_closes() {
        let s = weekdays();
        // Tuesday 1 Dec 2026, just after the close: Wednesday and Thursday.
        let tue = days_from_civil(2026, 12, 1) as u32;
        assert_eq!(daily_reach(&s, s.close_of(tue) + 60), tue + 2);
        // Ten minutes before Tuesday's close it is too late for Tuesday.
        assert_eq!(daily_reach(&s, s.close_of(tue) - 600), tue + 2);
        // Twenty minutes before, Tuesday may still start.
        assert_eq!(daily_reach(&s, s.close_of(tue) - 1200), tue + 1);
        // Friday after the close: the weekend has no rounds, so Monday and Tuesday.
        let fri = days_from_civil(2026, 12, 4) as u32;
        assert_eq!(daily_reach(&s, s.close_of(fri) + 60), fri + 4);
        // A month ahead is refused.
        assert!(tue + 30 > daily_reach(&s, s.close_of(tue) + 60));
    }
}
