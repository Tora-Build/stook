# Stook

Price prediction on Solana. You call where an asset closes, and you trade
against a curve that prices every band at once: a target pays most on its
band and less on each band away, a range pays the same anywhere inside.

A Stook market is not "will X happen" but "where will X be". The answer is
a distribution across price bands, and the market's job is to price all of them
together so they always sum to one. Place your call, buy the band it falls in,
and sell out any time before trading locks.

**Live on devnet:** https://stookstreet.xyz. Two tables, one round each a day,
closing at 4 PM New York:

| Table | The round asks | Paid in | Price source |
|---|---|---|---|
| [ZCAT](https://stookstreet.xyz/call/ZCAT) | where ZEC closes | ZCAT test coins | CoinGecko, `zcash` |
| [SI](https://stookstreet.xyz/call/SI) (Super Inu, paired with Nvidia xStock) | where NVDAx closes | SI test coins | CoinGecko, `nvidia-xstock` |

### The Cone: the 15-minute game

[The Cone](https://stookstreet.xyz/cone) runs on ZCAT's second series: a
ZEC round closes every 15 minutes, and four rounds take calls at once.

- **What you see.** The ZEC price, and a cone of where the market thinks it
  goes in the next hour. The darker the gold, the more money says it lands there.
- **One swipe.** Draw a line through the cone. It crosses the next four closes.
  Narrow points pay more, wide points hit more often.
- **One signature.** The four points are four calls in four rounds, placed
  together in one transaction.
- **Four calls, a score out of 4.** Each point pays on its own. Hit 2 of 4 and
  you collect for 2.
- **Ghost race.** Watch your line again next to the lines other players drew
  for the same hour.

A 15-minute round thins its depth as the close nears, like L·√(T−t), so late
calls move the price more. That idea comes from the
[pm-AMM paper by Paradigm](https://www.paradigm.xyz/2024/11/pm-amm). The keeper
funds each round and gets its rent back after the round settles
(`infra/ladder-crank/src/rush.mjs`).

Program: [`55kGEMHJyNbD3qcdonCD8UPTqzM85yg2kr6M5UF5P353`](https://explorer.solana.com/address/55kGEMHJyNbD3qcdonCD8UPTqzM85yg2kr6M5UF5P353?cluster=devnet)

## How it works

- **One market, many bands.** A market on an asset and a settlement time is
  divided into 64 price bands. A single LMSR prices all of them from one shared
  liquidity subsidy, so the bands cannot drift apart and the crowd's belief is
  readable straight off the curve.
- **Liquidity is provided, not assumed.** Each coin has a house: one vault that
  funds its rounds day after day. A round can also be deepened by its own
  deposits before it locks. LPs earn 90% of the fees: 2% a trade, rising over
  a round's last six hours to 5% an hour before the close. A house round thins
  toward the lock, so late calls cost more.
- **Any token as the quote.** A market is denominated in whatever it names:
  a stablecoin, a tokenized equity, or a coin paired with one. Token-2022 mints
  are vetted by what their extensions actually do.
- **Settlement is a number with a source.** The close lands in one band. No
  vote, no committee. A round names its price source when it is made, and the
  program accepts no other. If no price ever comes, the round can be voided a
  week after the close: deposits come back first, and open calls share the rest.
- **Bands the anchor sets.** Each coin's series learns its anchor's volatility
  on chain from daily closes, and a round's band width is set from it when the
  round opens. A series needs 20 daily returns before it opens rounds.

### Price sources in the program

| Source | Where | Used today |
|---|---|---|
| CoinGecko price, posted by the keeper | `posted_oracle.rs` | both devnet tables |
| Raydium CLMM pool, ten-minute average | `pool_oracle.rs` | no live table; tested on LiteSVM |
| Pyth price update | `oracle.rs` | no live table |

A posted price is accepted only in the devnet build.

## Sharing, a free first call, and the bell

Share a link in any chat. The person who opens it lands on today's round.

1. **The link.** `/call/ZCAT` or `/call/SI` opens the coin's round of the day
   on the same page as every round (`apps/stook/src/pages/CallLink.tsx`).
2. **The API.** `GET /api/call/:SYM` describes the round, and `POST` with a
   wallet address returns one unsigned transaction. The wallet signs it.
   `/api/collect/:ladder` does the same for a payout. The shape is Solana
   Actions, so other wallets and apps can use it (`infra/actions`).
3. **The first call.** When sponsoring is on, a wallet's first call of up to $5
   costs it nothing: Stook pays the fee and the rent and adds any test coins it
   lacks. The server builds, simulates and signs its half. The app checks that
   the transaction holds only the user's own trade, the wallet signs, and the
   app sends it. If the server says no, the call goes the normal way
   (`infra/actions/src/sponsor.mjs`, limits in `limits.mjs`).
4. **The bell.** On Telegram, `@stookstreet_bot` follows a wallet you name.
   After the close it sends one note per round: the closing price, what your
   calls pay, and a Collect button. A note is marked before it is sent, so it
   never repeats (`infra/sim/src/userbot.mjs`, `bell.mjs`).
5. **The count.** `GET /stats` counts calls, callers and collects, with people,
   simulated wallets and our own wallets kept apart (`infra/ledger/src/stats.mjs`).

Sponsoring is off until `SPONSOR_KEY` is set on the Worker, and `/stats` answers
503 until our own wallets are listed. Nobody gives a key to the bot or the API:
the bot stores a chat id and public wallet addresses.

## How CoinGecko API is used

CoinGecko is the price behind both tables.

| What | Endpoint | Where |
|---|---|---|
| The open and the close of every round | `/coins/{id}/market_chart/range`: the first price at or within five minutes after that instant | `infra/ladder-crank/src/gecko.mjs` |
| A round opened late | `/simple/price`, with its update time; else the newest point of `/coins/{id}/market_chart/range` under five minutes old | `gecko.mjs` |
| A new series' past closes, for its volatility | `/coins/{id}/market_chart/range`, up to 46 days | `gecko.mjs` |
| The live price on the round page and the call card | `/simple/price` | `site/worker.js`, route `/pyth` |
| The day's chart and the table's price | `/coins/{id}/market_chart` | `site/worker.js` |
| Dollar values of ZCAT and SI | `/onchain/simple/networks/solana/token_price/{mints}` | `site/worker.js`, route `/coins` |

How a price gets on chain: the round's feed id is the text
`coingecko:<coin id>`. The keeper reads the price and posts it with
`post_price`, in the same transaction as the open, settle or learn step that
reads it. There is one account per feed and instant. It can be written once
and never changed, so everyone can check the number a round settled on. Only
the keeper's wallet may post.

The API key is optional. With it the calls use the paid API; without it the
public one. It is sent only as a request header, from the server. Dollar values
use the key when it is set and Jupiter otherwise. Charts fall back to Yahoo. Those
two are for display and never settle a round. Data by
[CoinGecko API](https://www.coingecko.com/en/api).

## How Solana is used

- **The market is the program.** Pricing, deposits, the close and payouts all
  run in `sooth_core` (Anchor). No server holds user funds.
- **One signature per call.** A call is one instruction. The fee payer can be
  another wallet, which is how a first call can be free.
- **Token-2022.** The test coins carry the same transfer fees as the real
  coins, and the quote includes them.
- **The SDK quotes to the base unit.** `packages/sdk-solana` runs the program's
  own maths, so the price on the button is the price on chain.
- **Anyone can run the steps.** Opening, settling and paying out finished
  rounds need no special wallet. Posting a CoinGecko price does.
- **Prices are accounts.** Posted prices, Pyth updates and Raydium's pool
  history are all read by the program on chain.

## Try it in a minute

1. Open https://stookstreet.xyz/call/ZCAT with a Solana wallet set to devnet.
   If calls are closed, the next round opens after the bell, at 4 PM New York.
2. Connect. Press **Test coins** if you need coins. Unless your first call is
   sponsored, the wallet also needs a little devnet SOL for fees
   (https://faucet.solana.com).
3. Pick a floor, pick Tight, Medium or Wide, and sign.
4. Press **Open Telegram** under the round to get the bell.
5. After 4 PM New York, open https://stookstreet.xyz/yours?tab=collect.

You can also read the API with no wallet:

```bash
curl -s https://stookstreet.xyz/api/health?coin=SI
curl -s https://stookstreet.xyz/api/call/ZCAT
```

## Run and test it

Needs Node 22.13 or newer and pnpm 9. Rust and the Solana tools are only for
the program.

```bash
pnpm install && pnpm -F @sooth/sdk-solana build

# the call API and the sponsored call, the bell, the counts, the keeper
(cd infra/actions && pnpm test)
(cd infra/sim && node --test test/*.test.mjs)
(cd infra/ledger && pnpm test)
(cd infra/ladder-crank && pnpm test)

# the program, then every flow against the real binary in LiteSVM
cargo test -p sooth_core --lib
cargo build-sbf --manifest-path packages/programs-core/programs/sooth-core/Cargo.toml
pnpm -F @sooth/sdk-solana test

# the app
cp apps/stook/.env.example apps/stook/.env.local
pnpm -F @stook/app dev                              # http://127.0.0.1:5180
```

The LiteSVM tests read `target/deploy/sooth_core.so`, or the file named in
`STOOK_SO`. The app's live tables need the devnet test mints in
`VITE_DEVNET_MINTS` and their feeds in `VITE_FEED_OVERRIDES`. Those values are
not in any config file here, so use the live site to try a round. Every `.env.example`
lists names only.

## What is in the repo

```
packages/programs-core/   the Anchor program (sooth_core)
packages/sdk-solana/      quotes exact to the base unit, decoders, builders, keeper logic
apps/stook/               the app, served at stookstreet.xyz
infra/actions/            the call-link Worker: call and collect transactions, the sponsored first call
infra/ladder-crank/       the keeper: posts prices, opens, settles, voids and clears up rounds
infra/ledger/             reads every program transaction once: history, the board, the usage count
infra/sim/                simulated wallets on devnet, and the Telegram bot with the bell
infra/tape/               live pool prices for display
infra/rpc-proxy/          Worker that keeps the RPC key out of the browser (method allowlist, rate limit)
infra/vps/                the services that run the keeper, ledger, tape and bot
site/                     the stookstreet.xyz Worker (serves the app, /prices, /chart, /api)
scripts/devnet/           protocol init, test coins, series, rounds from the CLI
scripts/mainnet/          a mainnet build and setup, in order (mainnet is closed today)
scripts/backtest/         the replay behind band width, opening odds and the fee
docs/architecture.md      the design, and the decisions behind it
docs/feasibility.md       the measurements the design rests on
docs/design-review/       blind designs of the mechanism, and the dated audits
docs/research/            who else built this, and how
```

The program's frame (the Anchor project, the 256 KB allocator, the protocol
config) was inherited from Sooth's `sooth_core`, and the name stayed. The
market engine is Stook's own; Sooth's binary AMM, order book and adjudication
stack were removed once the ladder could stand without them.

## Status

Devnet only. Coins and SOL there have no value. The dated reviews in
`docs/design-review/` were run by the team.

## Licence

Apache-2.0
