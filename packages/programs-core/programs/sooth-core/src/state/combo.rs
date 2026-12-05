//! The Cone combo's accounts (`instructions/combo.rs`, `math/combo.rs`).
//!
//! A combo is one stake on 2 to 4 closes of one pot. The pot takes the other
//! side: at open it moves X = L - S of its own money from `assets` into
//! `in_round`, so its value V = assets + in_round does not move. The stake S
//! sits in the vault, counted only in the book, until the combo settles.
//!
//! Both accounts are new; no existing account changes by one byte.

use anchor_lang::prelude::*;

pub const COMBO_BOOK_SEED: &[u8] = b"combo_book";
pub const COMBO_SEED: &[u8] = b"combo";

/// `Combo::status` while the account exists. It is closed at settle.
pub const COMBO_OPEN: u8 = 1;

/// How a combo settled (`ComboSettled::outcome`).
pub const COMBO_LOST: u8 = 0;
pub const COMBO_WON: u8 = 1;
pub const COMBO_REFUNDED: u8 = 2;

/// One per pot: what every open combo holds together. Created by the first
/// `combo_open` (init_if_needed).
///
/// Invariant: `locked + stakes == payout`, and `locked == 0` exactly when
/// `open == 0`. The vault holds `book.locked + book.stakes` for the combos,
/// on top of everything else the pot owes.
#[account]
#[derive(Debug)]
pub struct ComboBook {
    pub house: Pubkey,
    pub bump: u8,
    /// Combos not settled yet.
    pub open: u32,
    /// Sum of X: the pot's money at risk. Also counted inside `House::in_round`.
    pub locked: u64,
    /// Sum of S: net stakes in the vault. In no LP's value until settle.
    pub stakes: u64,
    /// Sum of L.
    pub payout: u64,
    /// For stats.
    pub opened_total: u64,
    /// For stats: the sum paid to winners.
    pub won_total: u64,
    /// For stats: the stakes the pot kept.
    pub lost_total: u64,
    pub _reserved: [u8; 64],
}

impl ComboBook {
    pub const SPACE: usize = 8 + 32 + 1 + 4 + 8 * 6 + 64;
}

/// One leg of a combo: a band of one round.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ComboLeg {
    pub ladder: Pubkey,
    pub settles_at: i64,
    /// Inclusive bins.
    pub lo: u8,
    pub hi: u8,
    /// The leg chance used, WAD.
    pub p_wad: u64,
    /// The factor c'_k used, WAD. 0 for leg 0.
    pub c_wad: u64,
}

impl ComboLeg {
    pub const SIZE: usize = 32 + 8 + 1 + 1 + 8 + 8;
}

/// One bet. Closed at settle; the rent goes back to the owner.
#[account]
#[derive(Debug)]
pub struct Combo {
    pub owner: Pubkey,
    pub house: Pubkey,
    pub nonce: u64,
    /// S, net: what arrived in the vault.
    pub stake: u64,
    /// L, gross.
    pub payout: u64,
    /// X = L - S.
    pub locked: u64,
    pub opened_at: i64,
    /// The joint bound used, WAD.
    pub p_up_wad: u64,
    /// 2 to 4 legs.
    pub n: u8,
    /// Always `COMBO_OPEN` while the account exists.
    pub status: u8,
    pub bump: u8,
    pub edge_bps: u16,
    /// Unused legs are zero.
    pub legs: [ComboLeg; 4],
    pub _reserved: [u8; 32],
}

impl Combo {
    pub const SPACE: usize = 8 + 32 * 2 + 8 * 6 + 1 + 1 + 1 + 2 + ComboLeg::SIZE * 4 + 32;
}

#[cfg(test)]
mod tests {
    use super::*;
    use anchor_lang::Discriminator;

    #[test]
    fn book_space_is_157() {
        assert_eq!(ComboBook::SPACE, 157);
        let b = ComboBook {
            house: Pubkey::new_from_array([1; 32]),
            bump: 2,
            open: 0x0304_0506,
            locked: 0x11,
            stakes: 0x12,
            payout: 0x13,
            opened_total: 0x14,
            won_total: 0x15,
            lost_total: 0x16,
            _reserved: [0; 64],
        };
        let mut buf = Vec::new();
        b.try_serialize(&mut buf).unwrap();
        assert_eq!(buf.len(), 157);
        assert_eq!(&buf[..8], &[7, 149, 193, 60, 22, 127, 177, 9]);
        assert_eq!(&buf[8..40], &[1; 32]);
        assert_eq!(buf[40], 2);
        assert_eq!(&buf[41..45], &0x0304_0506u32.to_le_bytes());
        for (off, v) in [(45, 0x11u64), (53, 0x12), (61, 0x13), (69, 0x14), (77, 0x15), (85, 0x16)] {
            assert_eq!(&buf[off..off + 8], &v.to_le_bytes(), "offset {off}");
        }
        assert!(buf[93..].iter().all(|x| *x == 0));
    }

    #[test]
    fn combo_space_is_389() {
        assert_eq!(ComboLeg::SIZE, 58);
        assert_eq!(Combo::SPACE, 389);
        let mut legs = [ComboLeg::default(); 4];
        for (k, l) in legs.iter_mut().enumerate() {
            *l = ComboLeg {
                ladder: Pubkey::new_from_array([10 + k as u8; 32]),
                settles_at: 1_000 + k as i64,
                lo: 20 + k as u8,
                hi: 30 + k as u8,
                p_wad: 0xa0 + k as u64,
                c_wad: 0xb0 + k as u64,
            };
        }
        let c = Combo {
            owner: Pubkey::new_from_array([1; 32]),
            house: Pubkey::new_from_array([2; 32]),
            nonce: 3,
            stake: 4,
            payout: 5,
            locked: 6,
            opened_at: -7,
            p_up_wad: 8,
            n: 4,
            status: COMBO_OPEN,
            bump: 9,
            edge_bps: 1_500,
            legs,
            _reserved: [0; 32],
        };
        let mut buf = Vec::new();
        c.try_serialize(&mut buf).unwrap();
        assert_eq!(buf.len(), 389);
        assert_eq!(&buf[..8], &[56, 70, 203, 192, 83, 186, 125, 24]);
        assert_eq!(&buf[8..40], &[1; 32]);
        assert_eq!(&buf[40..72], &[2; 32]);
        for (off, v) in [(72, 3u64), (80, 4), (88, 5), (96, 6), (104, (-7i64) as u64), (112, 8)] {
            assert_eq!(&buf[off..off + 8], &v.to_le_bytes(), "offset {off}");
        }
        assert_eq!(&buf[120..123], &[4, COMBO_OPEN, 9]);
        assert_eq!(&buf[123..125], &1_500u16.to_le_bytes());
        for k in 0..4 {
            let o = 125 + 58 * k;
            assert_eq!(&buf[o..o + 32], &[10 + k as u8; 32]);
            assert_eq!(&buf[o + 32..o + 40], &(1_000 + k as i64).to_le_bytes());
            assert_eq!(&buf[o + 40..o + 42], &[20 + k as u8, 30 + k as u8]);
            assert_eq!(&buf[o + 42..o + 50], &(0xa0 + k as u64).to_le_bytes());
            assert_eq!(&buf[o + 50..o + 58], &(0xb0 + k as u64).to_le_bytes());
        }
        assert_eq!(125 + 58 * 4, 357);
        assert!(buf[357..].iter().all(|x| *x == 0));
        let back = Combo::try_deserialize(&mut &buf[..]).unwrap();
        assert_eq!(back.legs, legs);
    }

    #[test]
    fn the_discriminators_are_anchors() {
        assert_eq!(ComboBook::DISCRIMINATOR, [7, 149, 193, 60, 22, 127, 177, 9]);
        assert_eq!(Combo::DISCRIMINATOR, [56, 70, 203, 192, 83, 186, 125, 24]);
    }

    #[test]
    fn the_existing_accounts_keep_their_sizes() {
        use crate::state::house::{House, HouseEpoch, HouseStake};
        use crate::state::ladder::{Ladder, LadderTranche};
        assert_eq!(House::SPACE, 278);
        assert_eq!(Ladder::SPACE, 1936);
        assert_eq!(LadderTranche::SPACE, 1160);
        assert_eq!(HouseStake::SPACE, 8 + 32 * 2 + 16 * 2 + 8 * 2 + 4 * 2 + 1 + 8 + 8);
        assert_eq!(HouseEpoch::SPACE, 8 + 32 + 4 + 8 + 16 + 1 + 4 + 1);
        assert_eq!(crate::state::Series::SPACE, 8 + 32 + 32 + 4 + 4 + 1 + 1 + 1 + 16 + 8 + 4 + 8 + 4);
    }
}
