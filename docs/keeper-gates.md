### Keeper gates for a CoinGecko price

The keeper puts a CoinGecko price on chain only after these checks, in this order. The list is `GATES` in `infra/ladder-crank/src/gecko.mjs`.

1. `fresh`: only for a late open, in place of `minute` and `point`. A CoinGecko price under 5 minutes old, from a past minute, not on a 5-minute mark.
2. `minute`: The price is for a whole minute.
3. `point`: CoinGecko has a price at the instant or at most 5 minutes after it. The keeper takes the first one. For a close older than 2 hours that no live round settles on, the learn step allows 60 minutes.
4. `pool`: The price is at most 3% from the coin's deepest Solana pool, from CoinGecko's on-chain data. This needs the paid key. No pool answer means no check.
5. `chain`: The program must accept the price. For a post it takes one price per feed and minute, above zero, not in the future, at most 8 days old (`posted_oracle.rs` `check_post`).

Each refusal carries its gate and its numbers, for example `pool: 4.20% apart, limit 3%`. When a round waits for its price, the round page shows the latest refusal for its close.
