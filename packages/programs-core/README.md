# programs-core

The Anchor program behind Stook: `sooth_core`, program id
`55kGEMHJyNbD3qcdonCD8UPTqzM85yg2kr6M5UF5P353`.

```
programs/sooth-core/src/
├── lib.rs              # declare_id!, the 256 KB bump allocator, 35 handlers
├── error.rs            # SoothCoreError, append-only
├── events.rs           # protocol events; market events sit beside their handlers
├── oracle.rs           # Pyth PriceUpdateV2 parser and the settlement-instant rule
├── posted_oracle.rs    # CoinGecko prices posted by the keeper, devnet build only
├── pool_oracle.rs      # Raydium CLMM pool, ten-minute average
├── token_guard.rs      # which Token-2022 mints a vault may hold, and on whose say-so
├── instructions/
│   ├── ladder.rs       # a round: create, open, trade, LP join, settle, void,
│   │                   #   redeem, LP claim, fees, sweep, close, mint approval
│   ├── series.rs       # a coin's series: create, pause, seed, observe a close
│   ├── house.rs        # a coin's house: deposit, withdraw, fund and collect its rounds
│   ├── combo.rs        # the Cone combo: one stake on 2 to 4 closes of a pot, settled from its rounds
│   ├── listing.rs      # self-serve listing: list, activate, reject a coin
│   ├── listing_off.rs  # the stub for builds with listing off
│   └── protocol.rs     # initialise, pause, treasury, authority hand-over
├── state/
│   ├── combo.rs        # ComboBook (157 B, one per pot) and Combo (389 B, one per bet)
│   ├── ladder.rs       # Ladder (zero-copy, 1,928 B + 8 discriminator), LadderPosition,
│   │                   #   LadderTranche (1,152 B + 8), MintApproval
│   ├── series.rs       # Series (115 B + 8): the clock, and variance learned from closes
│   ├── house.rs
│   ├── listing.rs
│   └── protocol_config.rs
└── math/
    ├── wad.rs          # WAD fixed point, exact to 2^96 divisors
    ├── lmsr.rs         # exp_wad, ln_wad, the binary LMSR
    ├── lmsr_n.rs       # N-outcome LMSR, the reference the ladder is tested against
    ├── combo.rs        # the combo's joint-chance bound, its normal table, the payout
    ├── calendar.rs     # civil dates, the New York close through daylight saving, NYSE holidays
    └── ladder.rs       # the 64-bin ladder: shapes, trades, tranches, band width
```

## Instructions

| Group | Instructions |
| ----- | ------------ |
| Protocol | `initialize_protocol`, `set_paused`, `set_treasury`, `transfer_authority`, `accept_authority` |
| Quote mints | `approve_quote_mint`, `revoke_quote_mint` |
| Series | `series_create`, `series_set` (pause only), `series_seed`, `series_observe` |
| House | `house_create`, `house_deposit`, `house_withdraw`, `house_cancel_deposit`, `house_claim`, `house_start`, `house_collect` |
| Combos | `combo_open` (devnet pots only), `combo_settle` (anyone, never paused) |
| Listing | `list_anchor_set`, `list_fee_set`, `coin_list`, `coin_activate`, `coin_reject` |
| Prices | `post_price` (keeper wallet only, refused on mainnet) |
| Round | `ladder_create`, `ladder_open`, `ladder_trade`, `ladder_lp_join`, `ladder_settle`, `ladder_void` |
| Collection | `ladder_redeem`, `ladder_claim_lp`, `ladder_collect_fees`, `ladder_sweep`, `ladder_close` |

The protocol authority creates and pauses series, and sets the listing anchors
and fee. Only the keeper wallet may call `post_price`. The rest of a round's
life needs no special wallet. Anyone may fund a day's round (`ladder_create`, up to 31 days
ahead), teach a series a close, and open, settle, void, sweep and close
rounds: each is a clock and oracle read that anyone may trigger. Each
price source has one price for an instant: the Pyth update, the pool average,
or the posted price. So who calls never changes the outcome; `docs/architecture.md`
has the rules for opening, settling and voiding.

## The one thing every caller must know

**Prepend `ComputeBudgetInstruction::request_heap_frame(256 * 1024)` to every
transaction.** The program installs a 256 KB bump allocator and the runtime
maps that region only when asked. Without the frame the first allocation
aborts with "Access violation in heap section". `stook.withHeap` in the SDK
does it.

## Build and test

```bash
cargo test -p sooth_core --lib                                    # over 100 unit tests
cargo build-sbf --manifest-path packages/programs-core/programs/sooth-core/Cargo.toml
pnpm -F @sooth/sdk-solana test                                    # LiteSVM, real binary
```

`--features mainnet` raises the oracle bar to fully verified Pyth updates
only, and lets only `protocol::INITIALIZER` call `initialize_protocol` (set it
to the deployer before that build).
