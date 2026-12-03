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
/// How far back a past close may be posted: a new series' backfill window, and a day.
pub const POSTED_MAX_AGE_SECS: i64 = 46 * 24 * 60 * 60;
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
}
