//! A CoinGecko price, written on chain by Stook's poster, for an anchor whose
//! Pyth price account is not kept up (devnet). One account per feed and
//! instant, made once: what it says for an instant can never be changed, so
//! every open, settle and observe of that instant reads the same price.
//!
//! The feed id is the text `coingecko:<coin id>`, zero-padded to 32 bytes, so
//! a posted price can never stand in for a Pyth feed or a Raydium pool.
//!
//! Never on mainnet: there a price comes from Pyth or a pool, and this source
//! is refused both where it is written and where it is read.

use anchor_lang::prelude::*;

use crate::error::SoothCoreError;
use crate::oracle::{OraclePrice, Verification};

/// The keeper, the one wallet that posts.
pub const POSTER: Pubkey = pubkey!("AWJiY5es1XWzba2QMQxU3jYEabBR5wxP2QKgJfVYB65r");
pub const POSTED_SEED: &[u8] = b"posted";
pub const POSTED_PREFIX: &[u8] = b"coingecko:";
pub const POSTED_EXPONENT: i32 = -8;
/// How far back a past instant may be posted: past the week a round may wait
/// to settle before it voids (`VOID_FALLBACK_SECS`) and the week after which a
/// skipped close stops mattering (`SKIP_AFTER_SECS`), and a day. Short, so an
/// account can be closed soon after (`close_posted_price`): a fifteen-minute
/// series posts ~100 prices a day. A new daily series cannot backfill its
/// twenty closes from posted prices, so the authority seeds it warm from its
/// latest close (`series_seed`).
pub const POSTED_MAX_AGE_SECS: i64 = 8 * 24 * 60 * 60;

/// How much older than the posting window a price must be before its account
/// may be closed: an hour, so no clock skew can let an instant be closed and
/// then posted again with another price.
pub const POSTED_CLOSE_MARGIN_SECS: i64 = 60 * 60;
/// Prices are for whole minutes.
pub const POSTED_STEP_SECS: i64 = 60;

#[account]
pub struct PostedPrice {
    pub feed_id: [u8; 32],
    pub price: i64,
    /// The instant the price is for (unix seconds).
    pub at: i64,
    pub bump: u8,
}

impl PostedPrice {
    pub const SPACE: usize = 8 + 32 + 8 + 8 + 1;
}

#[derive(Accounts)]
#[instruction(feed_id: [u8; 32], at: i64)]
pub struct PostPrice<'info> {
    #[account(mut, address = POSTER @ SoothCoreError::Unauthorized)]
    pub poster: Signer<'info>,

    /// `init`: a second price for the same instant is refused.
    #[account(init, payer = poster, space = PostedPrice::SPACE, seeds = [POSTED_SEED, &feed_id, &at.to_le_bytes()], bump)]
    pub posted: Account<'info, PostedPrice>,

    pub system_program: Program<'info, System>,
}

/// What may be posted, apart from the accounts.
fn check_post(feed_id: &[u8; 32], at: i64, price: i64, now: i64) -> Result<()> {
    require!(!cfg!(feature = "mainnet"), SoothCoreError::Unauthorized);
    require!(feed_id.starts_with(POSTED_PREFIX), SoothCoreError::OracleWrongFeed);
    require!(price > 0, SoothCoreError::OracleNonPositive);
    require!(at <= now && at >= now - POSTED_MAX_AGE_SECS && at % POSTED_STEP_SECS == 0, SoothCoreError::OracleStale);
    Ok(())
}

pub fn post_price_handler(ctx: Context<PostPrice>, feed_id: [u8; 32], at: i64, price: i64) -> Result<()> {
    check_post(&feed_id, at, price, Clock::get()?.unix_timestamp)?;
    let p = &mut ctx.accounts.posted;
    p.feed_id = feed_id;
    p.price = price;
    p.at = at;
    p.bump = ctx.bumps.posted;
    Ok(())
}

#[derive(Accounts)]
pub struct ClosePostedPrice<'info> {
    /// Anyone: the rent goes back to the poster, who paid it.
    pub closer: Signer<'info>,

    /// `Account` checks the owner (this program) and the discriminator, so
    /// nothing but a posted price can be closed here.
    #[account(mut, close = poster)]
    pub posted: Account<'info, PostedPrice>,

    /// CHECK: receives the rent; must be the poster.
    #[account(mut, address = POSTER @ SoothCoreError::Unauthorized)]
    pub poster: UncheckedAccount<'info>,
}

/// May a price for `at` be closed at `now`? Only once `post_price` would
/// refuse that instant, with an hour to spare: a closed instant can never be
/// posted again, so what it said can never change. And only well after every
/// round that could read it has settled or become voidable.
fn check_close(at: i64, now: i64) -> Result<()> {
    require!(!cfg!(feature = "mainnet"), SoothCoreError::Unauthorized);
    require!(at < now - POSTED_MAX_AGE_SECS - POSTED_CLOSE_MARGIN_SECS, SoothCoreError::PostedTooYoung);
    Ok(())
}

pub fn close_posted_price_handler(ctx: Context<ClosePostedPrice>) -> Result<()> {
    check_close(ctx.accounts.posted.at, Clock::get()?.unix_timestamp)
}

/// Is `account` one of this program's, so a posted price if anything?
pub fn is_posted(account: &AccountInfo) -> bool {
    !cfg!(feature = "mainnet") && *account.owner == crate::ID
}

/// The posted price in `account` for `feed_id`, as THE update for its instant.
pub fn read_posted(account: &AccountInfo, feed_id: &[u8; 32]) -> Result<OraclePrice> {
    require!(is_posted(account), SoothCoreError::OracleWrongOwner);
    require!(feed_id.starts_with(POSTED_PREFIX), SoothCoreError::OracleWrongFeed);
    let data = account.try_borrow_data()?;
    require!(data.len() == PostedPrice::SPACE, SoothCoreError::OracleAccountMalformed);
    // Checks the discriminator, so no other account of ours reads as a price.
    let p = PostedPrice::try_deserialize(&mut &data[..]).map_err(|_| error!(SoothCoreError::OracleAccountMalformed))?;
    require!(&p.feed_id == feed_id, SoothCoreError::OracleWrongFeed);
    Ok(OraclePrice {
        feed_id: p.feed_id,
        price: p.price,
        conf: 0,
        exponent: POSTED_EXPONENT,
        publish_time: p.at,
        prev_publish_time: p.at - 1,
        verification: Verification::Full,
    })
}

#[cfg(all(test, not(feature = "mainnet")))]
mod tests {
    use super::*;

    fn feed(s: &str) -> [u8; 32] {
        let mut f = [0u8; 32];
        f[..s.len()].copy_from_slice(s.as_bytes());
        f
    }

    #[test]
    fn only_a_coingecko_feed_a_real_price_and_a_past_minute() {
        let (f, now) = (feed("coingecko:zcash"), 1_800_000_000);
        assert!(check_post(&f, now, 1, now).is_ok());
        assert!(check_post(&f, now - POSTED_MAX_AGE_SECS, 1, now).is_ok());
        assert!(check_post(&f, now - POSTED_MAX_AGE_SECS - 60, 1, now).is_err(), "too old");
        assert!(check_post(&f, now + 60, 1, now).is_err(), "the future");
        assert!(check_post(&f, now - 1, 1, now).is_err(), "not a whole minute");
        assert!(check_post(&f, now, 0, now).is_err(), "no price");
        assert!(check_post(&feed("zcash"), now, 1, now).is_err(), "not a CoinGecko feed");
    }

    #[test]
    fn a_price_is_closed_only_once_it_can_never_be_posted_again() {
        assert!(POSTED_MAX_AGE_SECS > crate::state::ladder::VOID_FALLBACK_SECS);
        assert!(POSTED_MAX_AGE_SECS > crate::state::series::SKIP_AFTER_SECS);
        let (f, at) = (feed("coingecko:zcash"), 1_800_000_000);
        let edge = at + POSTED_MAX_AGE_SECS + POSTED_CLOSE_MARGIN_SECS;
        assert!(check_close(at, at).is_err(), "just posted");
        assert!(check_close(at, at + POSTED_MAX_AGE_SECS + 60).is_err(), "too old to post, but inside the margin");
        assert!(check_close(at, edge).is_err(), "not yet past the margin");
        assert!(check_close(at, edge + 1).is_ok());
        // and from the moment it may be closed, that instant can never be posted again
        for now in [edge + 1, edge + 86_400, edge + 365 * 86_400] {
            assert!(check_close(at, now).is_ok());
            assert!(check_post(&f, at, 1, now).is_err(), "re-post at a closed instant");
        }
        // nor at any moment it could not be closed but was already too old
        for now in (at + POSTED_MAX_AGE_SECS + 1..=edge).step_by(60) {
            assert!(check_post(&f, at, 1, now).is_err());
        }
    }
}
