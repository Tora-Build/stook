//! The Cone combo: one stake on 2 to 4 closes of one pot, paid only if every
//! close lands in its band (`state/combo.rs`, `math/combo.rs`).
//!
//! `combo_open` prices the combo on a safe bound of the joint chance, takes
//! the stake into the pot's vault, and moves X = L - S of the pot's own money
//! from `assets` into `in_round`. V = assets + in_round does not move, so the
//! share price, the peak and the drawdown do not move either.
//!
//! `combo_settle` reads the legs' rounds. One miss loses at once, even while
//! later legs are still open. A void with no miss refunds the whole stake,
//! once every leg is final. All hits pay L. Anyone may call it, and it works
//! while the protocol is paused.
//!
//! While a combo is open, the pot cannot drain: `house_collect_round` reads
//! the book and refuses the last collect of the day (`ComboOpen`). So every
//! deposit and withdrawal is priced with every combo result already booked.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{get_stack_height, TRANSACTION_LEVEL_STACK_HEIGHT};
use anchor_lang::pubkey;
use anchor_lang::solana_program::sysvar::instructions::{load_current_index_checked, load_instruction_at_checked};
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

use crate::error::SoothCoreError;
use crate::instructions::house::send;
use crate::instructions::ladder::{one_token, pull};
use crate::math::combo::*;
use crate::math::ladder::{prior, BINS};
use crate::math::wad_div;
use crate::state::combo::*;
use crate::state::house::{drawn_down, is_pot, share_price, House, HOUSE_SEED};
use crate::state::ladder::*;
use crate::state::{require_not_paused, ProtocolConfig, Series, PROTOCOL_CONFIG_SEED};

// ── events ──────────────────────────────────────────────────────────────────

#[event]
pub struct ComboOpened {
    pub combo: Pubkey,
    pub owner: Pubkey,
    pub house: Pubkey,
    pub stake: u64,
    pub payout: u64,
    pub locked: u64,
    pub p_up_wad: u64,
    pub n: u8,
    /// Unused legs are the default key.
    pub ladders: [Pubkey; 4],
    pub lo: [u8; 4],
    pub hi: [u8; 4],
}

#[event]
pub struct ComboSettled {
    pub combo: Pubkey,
    pub owner: Pubkey,
    pub house: Pubkey,
    /// `COMBO_LOST` (0), `COMBO_WON` (1) or `COMBO_REFUNDED` (2).
    pub outcome: u8,
    /// Sent to the owner from the vault: L on a win, S on a refund, else 0.
    pub paid: u64,
    /// Booked back into `house.assets`: X + S on a loss, X on a refund, 0 on a win.
    pub to_pot: u64,
}

// ── open ────────────────────────────────────────────────────────────────────

/// Fixed size: 41 bytes, so the instruction data is 49 bytes with its
/// 8-byte discriminator.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ComboOpenArgs {
    pub nonce: u64,
    /// S, net: what must arrive in the vault.
    pub stake: u64,
    /// The most that may leave the wallet, the coin's transfer fee included.
    pub max_gross: u64,
    /// Refuse if L would be lower.
    pub min_payout: u64,
    pub n: u8,
    pub lo: [u8; 4],
    pub hi: [u8; 4],
}

#[derive(Accounts)]
#[instruction(args: ComboOpenArgs)]
pub struct ComboOpen<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(seeds = [PROTOCOL_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, ProtocolConfig>>,

    #[account(mut, seeds = [HOUSE_SEED, house.series.as_ref()], bump = house.bump)]
    pub house: Box<Account<'info, House>>,

    #[account(address = house.series @ SoothCoreError::ComboWrongAccount)]
    pub series: Box<Account<'info, Series>>,

    #[account(
        init_if_needed,
        payer = owner,
        space = ComboBook::SPACE,
        seeds = [COMBO_BOOK_SEED, house.key().as_ref()],
        bump,
    )]
    pub combo_book: Box<Account<'info, ComboBook>>,

    #[account(
        init,
        payer = owner,
        space = Combo::SPACE,
        seeds = [COMBO_SEED, house.key().as_ref(), owner.key().as_ref(), &args.nonce.to_le_bytes()],
        bump,
    )]
    pub combo: Box<Account<'info, Combo>>,

    #[account(mut, address = house.vault @ SoothCoreError::ComboWrongAccount)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(mut, token::mint = quote_mint, token::authority = owner, token::token_program = token_program)]
    pub owner_token: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(address = house.quote_mint @ SoothCoreError::ComboWrongAccount)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,

    /// CHECK: the instructions sysvar, by address.
    #[account(address = anchor_lang::solana_program::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,

    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
    // remaining_accounts: the leg ladders, writable, in leg order.
}

const COMPUTE_BUDGET_ID: Pubkey = pubkey!("ComputeBudget111111111111111111111111111111");
const MEMO_V1_ID: Pubkey = pubkey!("Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo");
const MEMO_V2_ID: Pubkey = pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
/// The guard instructions some wallets add to a transaction.
const LIGHTHOUSE_ID: Pubkey = pubkey!("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95");

/// May this instruction sit beside `combo_open`? Only one of a program that
/// calls no other program for its caller. Any other program could call
/// `sooth_core` through a CPI, trade a leg's band down before the combo and
/// back up after it, all in one transaction, and the check on top-level
/// program ids alone would not see it.
pub fn harmless_neighbor(program_id: &Pubkey, data: &[u8]) -> bool {
    if *program_id == anchor_spl::associated_token::ID {
        // Create (0, or no data) and create-idempotent (1) only. RecoverNested
        // moves tokens, and a Token-2022 transfer can run a mint's hook.
        return data.is_empty() || data == [0] || data == [1];
    }
    // Token-2022 is left out on purpose: its transfers run transfer hooks.
    [COMPUTE_BUDGET_ID, anchor_lang::system_program::ID, anchor_spl::token::ID, MEMO_V1_ID, MEMO_V2_ID, LIGHTHOUSE_ID].contains(program_id)
}

/// Is this the only `sooth_core` instruction of its transaction, called by
/// the transaction itself and not through another program? Its neighbors may
/// only be compute-budget, ATA-create and other programs that call no other
/// program (`harmless_neighbor`).
fn alone(ix_sysvar: &AccountInfo) -> Result<bool> {
    if get_stack_height() != TRANSACTION_LEVEL_STACK_HEIGHT {
        return Ok(false);
    }
    let me = load_current_index_checked(ix_sysvar)? as usize;
    let count = {
        let data = ix_sysvar.try_borrow_data()?;
        require!(data.len() >= 2, SoothCoreError::ComboNotAlone);
        u16::from_le_bytes([data[0], data[1]]) as usize
    };
    for i in 0..count {
        if i == me {
            continue;
        }
        let ix = load_instruction_at_checked(i, ix_sysvar)?;
        if !harmless_neighbor(&ix.program_id, &ix.data) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// The smallest stake: 0.01 coin, and never 0. On a coin with fewer than 2
/// decimals, 0.01 coin rounds to 0, and a stake of 0 would pass every check
/// (0 pays 0, which is "at least 1.1x" of 0) and hold up the drain for free.
pub fn min_stake(decimals: u8) -> Result<u64> {
    Ok((one_token(decimals)? / 100).max(1))
}

/// `quote(w, Shape::band(lo, hi))`: a band's price, summed straight from the
/// ladder's stored weights.
fn band_quote(weights: &[[u8; 16]; BINS], sum: i128, lo: u8, hi: u8) -> Result<i128> {
    let mut s = 0i128;
    for w in &weights[lo as usize..=hi as usize] {
        s = s.checked_add(i128::from_le_bytes(*w)).ok_or(SoothCoreError::MathOverflow)?;
    }
    Ok(wad_div(s, sum).map_err(|_| SoothCoreError::MathOverflow)?)
}

/// The opening bell of `var_bands_e9`, on the heap.
#[inline(never)]
fn opening_bell(var_bands_e9: u64) -> Result<(Vec<i128>, i128)> {
    let (w, sum) = prior(var_bands_e9 as i128 * 1_000_000_000).map_err(|_| SoothCoreError::MathOverflow)?;
    Ok((w.to_vec(), sum))
}

fn band_of(w: &[i128], sum: i128, lo: u8, hi: u8) -> Result<i128> {
    let mut s = 0i128;
    for v in &w[lo as usize..=hi as usize] {
        s = s.checked_add(*v).ok_or(SoothCoreError::MathOverflow)?;
    }
    Ok(wad_div(s, sum).map_err(|_| SoothCoreError::MathOverflow)?)
}

fn math_err(e: ComboMathError) -> Error {
    match e {
        ComboMathError::BadLegs => error!(SoothCoreError::ComboBadLegs),
        ComboMathError::Overflow => error!(SoothCoreError::MathOverflow),
    }
}

pub fn combo_open_handler<'info>(ctx: Context<'_, '_, 'info, 'info, ComboOpen<'info>>, args: ComboOpenArgs) -> Result<()> {
    // 1. Not paused.
    require_not_paused(&ctx.accounts.config)?;
    let now = Clock::get()?.unix_timestamp;
    let house_key = ctx.accounts.house.key();

    // 2. A warmed-up pot with a live round.
    let series = &ctx.accounts.series;
    require!(is_pot(series.period_secs) && series.warmed_up(), SoothCoreError::ComboNotPot);
    let (assets, in_round) = (ctx.accounts.house.assets, ctx.accounts.house.in_round);
    require!(ctx.accounts.house.live_rounds > 0, SoothCoreError::ComboNotPot);

    // 3. Not drawn down.
    let h = &ctx.accounts.house;
    require!(!drawn_down(share_price(assets.saturating_add(in_round), h.total_shares), h.peak_price), SoothCoreError::HousePaused);

    // 4. Alone in its transaction, and not through a CPI.
    require!(alone(&ctx.accounts.instructions.to_account_info())?, SoothCoreError::ComboNotAlone);

    // 5. Leg count and stake.
    let n = args.n as usize;
    let legs_ai = ctx.remaining_accounts;
    require!(
        (COMBO_MIN_LEGS..=COMBO_MAX_LEGS).contains(&n)
            && legs_ai.len() == n
            && args.stake >= min_stake(ctx.accounts.quote_mint.decimals)?,
        SoothCoreError::ComboBadLegs
    );

    // 6. Each leg: a live round of this pot, at least 180 s before its lock,
    //    closes rising by at least one period.
    let mut legs = [ComboLegIn::default(); COMBO_MAX_LEGS];
    let mut keys = [Pubkey::default(); COMBO_MAX_LEGS];
    let mut expo0 = 0i32;
    let mut bell: Option<(u64, Vec<i128>, i128)> = None;
    for k in 0..n {
        let ai = &legs_ai[k];
        require!(ai.is_writable, SoothCoreError::ComboWrongAccount);
        let loader = AccountLoader::<Ladder>::try_from(ai)?;
        let l = loader.load()?;
        require!(l.shared_vault() && l.vault == h.vault && l.series == h.series, SoothCoreError::ComboWrongAccount);
        require!(l.tradeable(now) && now + COMBO_LEAD_SECS <= l.locks_at, SoothCoreError::ComboLegLate);
        if k == 0 {
            expo0 = l.p0_expo;
        }
        let (lo, hi) = (args.lo[k], args.hi[k]);
        require!(
            l.p0 > 0
                && l.step_bps > 0
                && l.var_bands_e9 > 0
                && l.p0_expo == expo0
                && lo <= hi
                && hi as usize <= BINS - 1
                && !(lo == 0 && hi as usize == BINS - 1),
            SoothCoreError::ComboBadLegs
        );
        if k > 0 {
            let floor = legs[k - 1].settles_at.checked_add(series.period_secs as i64).ok_or(SoothCoreError::MathOverflow)?;
            require!(l.settles_at >= floor, SoothCoreError::ComboBadLegs);
        }
        // 7a. The leg's odds: live, and at the round's open.
        let live = band_quote(&l.weights, l.sum_wad(), lo, hi)?;
        if bell.as_ref().map(|b| b.0) != Some(l.var_bands_e9) {
            let (w, s) = opening_bell(l.var_bands_e9)?;
            bell = Some((l.var_bands_e9, w, s));
        }
        let (_, bw, bs) = bell.as_ref().ok_or(SoothCoreError::MathOverflow)?;
        let open = band_of(bw, *bs, lo, hi)?;
        legs[k] = ComboLegIn {
            p0: l.p0,
            step_bps: l.step_bps,
            var_bands_e9: l.var_bands_e9,
            opens_at: l.opens_at,
            settles_at: l.settles_at,
            lo,
            hi,
            live_wad: live,
            open_wad: open,
        };
        keys[k] = ai.key();
    }

    // 7b, 8. The bound, the payout, and the pot's checks.
    let priced = price_combo(&legs[..n], series.variance(), args.stake).map_err(math_err)?;
    let payout = priced.payout;
    let x = combo_terms(args.stake, payout, args.min_payout, assets, in_round, ctx.accounts.combo_book.locked).map_err(|r| match r {
        ComboRefusal::NotWorth => error!(SoothCoreError::ComboNotWorth),
        ComboRefusal::Slippage => error!(SoothCoreError::SlippageExceeded),
        ComboRefusal::TooBig => error!(SoothCoreError::ComboTooBig),
    })?;

    // The stake, net of the coin's fee, into the pot's vault.
    pull(
        args.stake,
        args.max_gross,
        &ctx.accounts.owner_token.to_account_info(),
        &ctx.accounts.owner.to_account_info(),
        &ctx.accounts.quote_mint,
        &mut ctx.accounts.vault,
        &ctx.accounts.token_program,
    )?;

    // 9. A new book.
    let book = &mut ctx.accounts.combo_book;
    if book.house == Pubkey::default() {
        book.house = house_key;
        book.bump = ctx.bumps.combo_book;
    }

    // Writes.
    let h = &mut ctx.accounts.house;
    h.assets = h.assets.checked_sub(x).ok_or(SoothCoreError::MathOverflow)?;
    h.in_round = h.in_round.checked_add(x).ok_or(SoothCoreError::MathOverflow)?;
    book.open = book.open.checked_add(1).ok_or(SoothCoreError::MathOverflow)?;
    book.locked = book.locked.checked_add(x).ok_or(SoothCoreError::MathOverflow)?;
    book.stakes = book.stakes.checked_add(args.stake).ok_or(SoothCoreError::MathOverflow)?;
    book.payout = book.payout.checked_add(payout).ok_or(SoothCoreError::MathOverflow)?;
    book.opened_total = book.opened_total.checked_add(1).ok_or(SoothCoreError::MathOverflow)?;
    for ai in legs_ai.iter().take(n) {
        let loader = AccountLoader::<Ladder>::try_from(ai)?;
        let mut l = loader.load_mut()?;
        l.open_positions = l.open_positions.checked_add(1).ok_or(SoothCoreError::MathOverflow)?;
    }

    let p_up_wad = u64::try_from(priced.bound.p_up).map_err(|_| SoothCoreError::MathOverflow)?;
    let c = &mut ctx.accounts.combo;
    c.owner = ctx.accounts.owner.key();
    c.house = house_key;
    c.nonce = args.nonce;
    c.stake = args.stake;
    c.payout = payout;
    c.locked = x;
    c.opened_at = now;
    c.p_up_wad = p_up_wad;
    c.n = args.n;
    c.status = COMBO_OPEN;
    c.bump = ctx.bumps.combo;
    c.edge_bps = COMBO_EDGE_BPS;
    for k in 0..n {
        c.legs[k] = ComboLeg {
            ladder: keys[k],
            settles_at: legs[k].settles_at,
            lo: legs[k].lo,
            hi: legs[k].hi,
            p_wad: priced.bound.p[k] as u64,
            c_wad: priced.bound.c[k] as u64,
        };
    }

    let mut lo = [0u8; 4];
    let mut hi = [0u8; 4];
    lo[..n].copy_from_slice(&args.lo[..n]);
    hi[..n].copy_from_slice(&args.hi[..n]);
    emit!(ComboOpened {
        combo: c.key(),
        owner: c.owner,
        house: house_key,
        stake: args.stake,
        payout,
        locked: x,
        p_up_wad,
        n: args.n,
        ladders: keys,
        lo,
        hi,
    });
    Ok(())
}

// ── settle ──────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct ComboSettle<'info> {
    /// Anyone.
    pub cranker: Signer<'info>,

    #[account(mut, address = combo.house @ SoothCoreError::ComboWrongAccount)]
    pub house: Box<Account<'info, House>>,

    #[account(mut, seeds = [COMBO_BOOK_SEED, house.key().as_ref()], bump = combo_book.bump)]
    pub combo_book: Box<Account<'info, ComboBook>>,

    #[account(
        mut,
        has_one = house @ SoothCoreError::ComboWrongAccount,
        has_one = owner @ SoothCoreError::ComboWrongAccount,
        close = owner,
    )]
    pub combo: Box<Account<'info, Combo>>,

    /// CHECK: the combo's owner (`has_one`); gets the rent back.
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,

    #[account(mut, address = house.vault @ SoothCoreError::ComboWrongAccount)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Needed only to pay a win or a refund. Pass the program id for none.
    #[account(mut, token::mint = quote_mint, token::authority = owner, token::token_program = token_program)]
    pub owner_token: Option<Box<InterfaceAccount<'info, TokenAccount>>>,

    #[account(address = house.quote_mint @ SoothCoreError::ComboWrongAccount)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,

    pub token_program: Interface<'info, TokenInterface>,
    // remaining_accounts: the leg ladders, writable, in leg order.
}

/// A combo's outcome from its legs' rounds: `(status, settled_bin)` each.
/// `None` while a leg it depends on is still open.
pub fn combo_outcome(legs: &[(u8, u8, u8, u8)]) -> Option<u8> {
    // (status, settled_bin, lo, hi)
    let miss = legs.iter().any(|&(s, b, lo, hi)| s == STATUS_SETTLED && (b < lo || b > hi));
    if miss {
        return Some(COMBO_LOST);
    }
    if legs.iter().any(|&(s, ..)| s == STATUS_OPEN || s == STATUS_SEEDING) {
        return None;
    }
    if legs.iter().any(|&(s, ..)| s == STATUS_VOID) {
        return Some(COMBO_REFUNDED);
    }
    Some(COMBO_WON)
}

pub fn combo_settle_handler<'info>(ctx: Context<'_, '_, 'info, 'info, ComboSettle<'info>>) -> Result<()> {
    let c = &ctx.accounts.combo;
    let n = c.n as usize;
    let legs_ai = ctx.remaining_accounts;
    require!((1..=COMBO_MAX_LEGS).contains(&n) && legs_ai.len() == n, SoothCoreError::ComboWrongAccount);

    let mut seen = [(0u8, 0u8, 0u8, 0u8); COMBO_MAX_LEGS];
    for k in 0..n {
        let ai = &legs_ai[k];
        require!(ai.is_writable && ai.key() == c.legs[k].ladder, SoothCoreError::ComboWrongAccount);
        let loader = AccountLoader::<Ladder>::try_from(ai)?;
        let l = loader.load()?;
        seen[k] = (l.status, l.settled_bin, c.legs[k].lo, c.legs[k].hi);
    }
    let outcome = combo_outcome(&seen[..n]).ok_or(SoothCoreError::ComboNotDone)?;

    let (stake, payout, x) = (c.stake, c.payout, c.locked);
    let (combo_key, owner_key) = (c.key(), c.owner);
    let house_key = ctx.accounts.house.key();

    let (paid, to_pot) = match outcome {
        COMBO_LOST => (0, x.checked_add(stake).ok_or(SoothCoreError::MathOverflow)?),
        COMBO_WON => (payout, 0),
        _ => (stake, x),
    };
    if paid > 0 {
        let to = ctx.accounts.owner_token.as_ref().ok_or(SoothCoreError::ComboWrongAccount)?;
        let h = &ctx.accounts.house;
        let series = h.series;
        let seeds: &[&[&[u8]]] = &[&[HOUSE_SEED, series.as_ref(), &[h.bump]]];
        send(paid, &ctx.accounts.vault, &to.to_account_info(), &h.to_account_info(), seeds, &ctx.accounts.quote_mint, &ctx.accounts.token_program)?;
    }

    let h = &mut ctx.accounts.house;
    h.in_round = h.in_round.checked_sub(x).ok_or(SoothCoreError::MathOverflow)?;
    h.assets = h.assets.checked_add(to_pot).ok_or(SoothCoreError::MathOverflow)?;

    let b = &mut ctx.accounts.combo_book;
    b.open = b.open.checked_sub(1).ok_or(SoothCoreError::MathOverflow)?;
    b.locked = b.locked.checked_sub(x).ok_or(SoothCoreError::MathOverflow)?;
    b.stakes = b.stakes.checked_sub(stake).ok_or(SoothCoreError::MathOverflow)?;
    b.payout = b.payout.checked_sub(payout).ok_or(SoothCoreError::MathOverflow)?;
    match outcome {
        COMBO_LOST => b.lost_total = b.lost_total.saturating_add(stake),
        COMBO_WON => b.won_total = b.won_total.saturating_add(payout),
        _ => {}
    }

    for ai in legs_ai.iter().take(n) {
        let loader = AccountLoader::<Ladder>::try_from(ai)?;
        let mut l = loader.load_mut()?;
        l.open_positions = l.open_positions.saturating_sub(1);
    }

    emit!(ComboSettled { combo: combo_key, owner: owner_key, house: house_key, outcome, paid, to_pot });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use anchor_lang::{Discriminator, InstructionData};

    #[test]
    fn the_discriminators_match_the_spec() {
        assert_eq!(crate::instruction::ComboOpen::DISCRIMINATOR, [64, 195, 14, 2, 16, 69, 41, 26]);
        assert_eq!(crate::instruction::ComboSettle::DISCRIMINATOR, [116, 75, 158, 251, 57, 174, 13, 203]);
        assert_eq!(ComboOpened::DISCRIMINATOR, [57, 139, 240, 192, 168, 206, 180, 26]);
        assert_eq!(ComboSettled::DISCRIMINATOR, [98, 35, 128, 90, 48, 4, 59, 152]);
    }

    #[test]
    fn the_open_args_are_41_bytes_49_with_the_discriminator() {
        let a = ComboOpenArgs { nonce: 1, stake: 2, max_gross: 3, min_payout: 4, n: 2, lo: [5, 6, 0, 0], hi: [7, 8, 0, 0] };
        let mut data = Vec::new();
        crate::instruction::ComboOpen { args: a }.write_to(&mut data);
        // 4 x u64 + u8 + [u8; 4] x 2 = 41 bytes; 49 with the discriminator.
        assert_eq!(data.len(), 8 + 41);
        assert_eq!(&data[8..16], &1u64.to_le_bytes());
        assert_eq!(data[40], 2);
        assert_eq!(&data[41..45], &[5, 6, 0, 0]);
        assert_eq!(&data[45..49], &[7, 8, 0, 0]);
    }

    #[test]
    fn the_smallest_stake_is_never_zero() {
        assert_eq!(min_stake(6).unwrap(), 10_000);
        assert_eq!(min_stake(2).unwrap(), 1);
        // 0.01 coin rounds to 0 here: one base unit is the least.
        assert_eq!(min_stake(1).unwrap(), 1);
        assert_eq!(min_stake(0).unwrap(), 1);
    }

    #[test]
    fn only_programs_that_call_no_one_may_sit_beside_a_combo() {
        // What the app sends beside it: heap and budget, the ATA made if needed.
        assert!(harmless_neighbor(&COMPUTE_BUDGET_ID, &[1, 0, 0, 4, 0]));
        assert!(harmless_neighbor(&anchor_spl::associated_token::ID, &[1]));
        assert!(harmless_neighbor(&anchor_spl::associated_token::ID, &[0]));
        assert!(harmless_neighbor(&anchor_spl::associated_token::ID, &[]));
        assert!(harmless_neighbor(&anchor_lang::system_program::ID, &[2, 0, 0, 0]));
        assert!(harmless_neighbor(&MEMO_V2_ID, b"hi"));
        // sooth_core itself, any other program (it could call sooth_core),
        // Token-2022 (transfer hooks), and the ATA's RecoverNested.
        assert!(!harmless_neighbor(&crate::ID, &[]));
        assert!(!harmless_neighbor(&Pubkey::new_unique(), &[]));
        assert!(!harmless_neighbor(&anchor_spl::token_2022::ID, &[12]));
        assert!(!harmless_neighbor(&anchor_spl::associated_token::ID, &[2]));
    }

    #[test]
    fn a_miss_loses_at_once_and_a_void_refunds_only_when_all_are_final() {
        const S: u8 = STATUS_SETTLED;
        const O: u8 = STATUS_OPEN;
        const V: u8 = STATUS_VOID;
        // Leg 0 missed, the rest still open: lost now.
        assert_eq!(combo_outcome(&[(S, 9, 10, 12), (O, NO_BIN, 10, 12), (O, NO_BIN, 10, 12)]), Some(COMBO_LOST));
        // A miss beats a void.
        assert_eq!(combo_outcome(&[(V, NO_BIN, 10, 12), (S, 13, 10, 12)]), Some(COMBO_LOST));
        // A void with a leg still open: wait.
        assert_eq!(combo_outcome(&[(V, NO_BIN, 10, 12), (O, NO_BIN, 10, 12)]), None);
        assert_eq!(combo_outcome(&[(S, 10, 10, 12), (STATUS_SEEDING, NO_BIN, 10, 12)]), None);
        // A void, the rest hit: refund.
        assert_eq!(combo_outcome(&[(S, 12, 10, 12), (V, NO_BIN, 10, 12)]), Some(COMBO_REFUNDED));
        // All hit, edges inclusive.
        assert_eq!(combo_outcome(&[(S, 10, 10, 12), (S, 12, 10, 12), (S, 0, 0, 3), (S, 63, 60, 63)]), Some(COMBO_WON));
    }
}
