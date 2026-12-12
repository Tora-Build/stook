# Stook

**Call where the price closes, not just up or down.**

Stook is for two people:

- **A holder or trader** of a long-tail asset (ZEC, the Nvidia stock token
  NVDAx, WIF) who has a view on where it closes today. They pick a price
  band, see the odds and the past 30 days from CoinGecko, and size the
  position before they sign.
- **A liquidity provider** who takes the other side. Each asset has one
  house. The house earns 90% of every fee, and the round page shows what it
  has at stake.

Every round settles on a CoinGecko price that the keeper writes on chain
once, after it checks it against the asset's deepest Solana pool. Anyone can
check a settled round against CoinGecko. Everything runs on devnet, so it is
paper trading with test coins.

How the market works: a round splits the price into 64 bands, and one curve
prices all of them at once, so the odds always add up to 100%. A target pays
most on its band and less on each band away; a range pays the same anywhere
inside. You can sell out any time before trading locks.

**Live on devnet:** https://stookstreet.xyz. Three tables. Each has two games:
Floors, one round a day that closes at 4 PM New York, and the Cone, a round
every 15 minutes. Call links cover ZCAT and SI.

| Table | The round asks | Paid in | Price source |
|---|---|---|---|
| [ZCAT](https://stookstreet.xyz/call/ZCAT) | where ZEC closes | ZCAT test coins | CoinGecko, `zcash` |
| [SI](https://stookstreet.xyz/call/SI) (Super Inu, paired with Nvidia xStock) | where NVDAx closes | SI test coins | CoinGecko, `nvidia-xstock` |
| [WIF](https://stookstreet.xyz/floors?t=WIF) (dogwifhat, a Solana community coin) | where WIF closes | WIF test coins | CoinGecko, `dogwifcoin` |

### Judge in 2 minutes

1. **The Cone:** https://stookstreet.xyz/cone. With no wallet, press
   **No wallet? Try it first** and draw a line in practice
   (https://stookstreet.xyz/cone?practice=1).
2. **Floors and the risk panel:** https://stookstreet.xyz/floors?t=ZCAT.
   Scroll to the risk panel: the learned move beside CoinGecko's last 30
   closes, and how often each call width paid.
3. **A settled round:**
   https://stookstreet.xyz/m/GiDbNHXWqXNJXEFLbxrr83Dsd4p6mUGkNLChKVgvYrw
   (ZCAT on ZEC, Dec 11). Scroll to **Check the close**: the price on chain
   beside CoinGecko's answer for the same minute.
4. **Are the odds right?** https://stookstreet.xyz/calibration.
5. Demo video: <link>

### CoinGecko data at a glance

- `/coins/{id}/market_chart/range` -> the keeper settles each round's open and close -> **Check the close** on a settled round (step 3)
- `/simple/price` -> the live price, and a late open -> the price on https://stookstreet.xyz/cone
- `/coins/{id}/market_chart/range`, 30 days -> the risk panel's past closes -> https://stookstreet.xyz/floors?t=ZCAT
- `/onchain/.../pools` and `/ohlcv/minute` -> the `pool` check before a price goes on chain -> shown on a round that waits for its price
- `/coins/{id}/market_chart` -> the price chart -> https://stookstreet.xyz

Full detail: [How CoinGecko API is used](#how-coingecko-api-is-used).

| Floors: pick where the price closes | The Cone: draw the next hour | Check the close |
|---|---|---|
| ![Floors](docs/screens/floors.jpg) | ![The Cone](docs/screens/cone.jpg) | ![Check the close](docs/screens/check-the-close.jpg) |

The risk panel on every round: the learned move beside CoinGecko's last 30
closes, how often each call width paid, and what the house has at stake.

<img src="docs/screens/risk-panel.jpg" alt="The risk panel" width="560">

### The Cone: the 15-minute game

[The Cone](https://stookstreet.xyz/cone) gives a table a second series,
with a round that closes every 15 minutes. Four rounds take calls at once.
It runs on all three tables: ZEC and WIF around the clock, NVDAx in market
hours.

- **What you see.** The asset's live price, and a cone of where the market thinks it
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
| CoinGecko price, posted by the keeper | `posted_oracle.rs` | all three devnet tables |
| Raydium CLMM pool, ten-minute average | `pool_oracle.rs` | no live table; tested on LiteSVM |
| Pyth price update | `oracle.rs` | no live table |

A posted price is accepted only in the devnet build.

## Sharing, a free first call, and the bell

Share a link in any chat. The person who opens it lands on today's round.

1. **The link.** `/call/ZCAT` or `/call/SI` opens the coin's round of the day (call links cover these two tables)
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

## Built from 1 Dec 2026

Stook's daily price ladder existed before December. Everything below was built
from 1 Dec 2026:

- **CoinGecko prices on chain.** A round's feed can be `coingecko:<coin id>`.
  The keeper posts CoinGecko's price for an instant into an account that is
  written once and never changed, and the program opens, settles and learns
  from it ([`c06fcbb`](https://github.com/Tora-Build/stook/commit/c06fcbb), [`d75dfbb`](https://github.com/Tora-Build/stook/commit/d75dfbb), [`5d2a55a`](https://github.com/Tora-Build/stook/commit/5d2a55a)).
- **Three tables on long-tail assets:** ZCAT on ZEC, SI on NVDAx, a
  tokenized Nvidia stock, and WIF, the dogwifhat community coin on Solana
  (rank about 200 on CoinGecko), all priced by CoinGecko. A new daily table starts
  warm: its volatility is seeded once from CoinGecko's last 30 daily closes
  (`series_seed`, `scripts/devnet/seed-gecko.mjs`) ([`d75dfbb`](https://github.com/Tora-Build/stook/commit/d75dfbb), [`abaf19e`](https://github.com/Tora-Build/stook/commit/abaf19e), [`37e9b5d`](https://github.com/Tora-Build/stook/commit/37e9b5d), [`aab25e4`](https://github.com/Tora-Build/stook/commit/aab25e4)).
- **The Cone,** the 15-minute game: draw the next hour, four calls with one
  signature, rounds that overlap and thin toward the close, a shared house pot
  and a house odds bot, on all three tables ([`a8544b4`](https://github.com/Tora-Build/stook/commit/a8544b4), [`439db74`](https://github.com/Tora-Build/stook/commit/439db74), [`0b6a8ab`](https://github.com/Tora-Build/stook/commit/0b6a8ab), [`84dad88`](https://github.com/Tora-Build/stook/commit/84dad88), [`cd0eba8`](https://github.com/Tora-Build/stook/commit/cd0eba8), [`11a18bc`](https://github.com/Tora-Build/stook/commit/11a18bc)).
- **Check the close:** every settled round shows the price on chain beside
  CoinGecko's own answer for the same instant, asked again (`/gecko/at`), and
  says whether they match. The CoinGecko credit now uses CoinGecko's own
  wording and logo ([`bca9dc3`](https://github.com/Tora-Build/stook/commit/bca9dc3)).
- **A second look before posting:** the keeper checks each CoinGecko price
  against the same asset's deepest Solana pool (CoinGecko's on-chain OHLCV)
  and refuses to post one more than 3% apart. A round with no price voids
  after a week and pays everyone back, rather than settle on a wrong number
  ([`e1a86c9`](https://github.com/Tora-Build/stook/commit/e1a86c9)).
- **The risk panel** on every round: the daily move the program learned
  from the closes posted on chain beside CoinGecko's own last 30 closes, and
  how often a Tight, Medium or Wide call on the opening price would have paid,
  with the return per 1 spent at today's odds, fee included. Past closes use
  the settlement rule where CoinGecko has 5-minute data, and the panel says
  which ones do not ([`25b4d14`](https://github.com/Tora-Build/stook/commit/25b4d14), [`3cf734c`](https://github.com/Tora-Build/stook/commit/3cf734c)).
- **Are the odds right?** The [calibration page](https://stookstreet.xyz/calibration)
  puts every settled round's opening odds beside where the price closed:
  a reliability chart, a Brier score against even odds, and how often the
  close fell in the middle half and the middle 80% of the odds. On over 950
  settled rounds (live count on https://stookstreet.xyz/calibration) the
  daily odds were too wide (65% of closes in a middle half that held 55%),
  and the Cone's were a little wide (60% against 55%), close to right on ZEC. That is the next thing to tune. Method and numbers: [`docs/calibration.md`](docs/calibration.md) ([`af4022d`](https://github.com/Tora-Build/stook/commit/af4022d)).
- **House risk in numbers:** the round page shows the house's worst floor
  and its best one for the round as it stands, and the share of the fund at
  risk. A house can lose at most what it put into a round. The house page
  shows each house's past rounds: up, down, net, best and worst ([`2d6b20c`](https://github.com/Tora-Build/stook/commit/2d6b20c)).
- **Named checks before a price goes on chain:** `fresh`, `minute`, `point`,
  `pool` and `chain`. A round that waits for its price shows which check
  refused it and why ([`6f4ec0e`](https://github.com/Tora-Build/stook/commit/6f4ec0e), [`docs/keeper-gates.md`](docs/keeper-gates.md)).
- **Prices that stay up:** the site's Worker runs only for its data routes,
  the browser reads the chain from the public devnet RPC, and when a data
  route fails the browser asks CoinGecko and Jupiter directly
  ([`c4e9c1b`](https://github.com/Tora-Build/stook/commit/c4e9c1b), [`03f24de`](https://github.com/Tora-Build/stook/commit/03f24de), [`7e181d3`](https://github.com/Tora-Build/stook/commit/7e181d3)).
- **Call links and the free first call:** a Solana Actions Worker that builds
  a call or collect transaction from a link, a sponsored first call, the
  Telegram bell and public counts ([`817cbdd`](https://github.com/Tora-Build/stook/commit/817cbdd), [`bc8dfe5`](https://github.com/Tora-Build/stook/commit/bc8dfe5), [`100c179`](https://github.com/Tora-Build/stook/commit/100c179), [`58821d1`](https://github.com/Tora-Build/stook/commit/58821d1)).
- **On-chain combos** on the Cone, priced on a safe upper bound of the joint
  chance. Live on devnet, hidden in the app ([`fd1558e`](https://github.com/Tora-Build/stook/commit/fd1558e), [`26af57a`](https://github.com/Tora-Build/stook/commit/26af57a)).
- **The app:** Floors and the Cone as equal games, a phone tab bar, plain
  words for every error, a faucet that also covers SOL fees ([`84ed1c9`](https://github.com/Tora-Build/stook/commit/84ed1c9), [`1364a4b`](https://github.com/Tora-Build/stook/commit/1364a4b), [`bf49ccf`](https://github.com/Tora-Build/stook/commit/bf49ccf)).
- **A full review and its fixes:** a daily house can no longer be held a month,
  freeze authorities need approval, house shares use full-width maths, the
  ledger counts only what the program moved, rate limits on the call links
  ([`a583c33`](https://github.com/Tora-Build/stook/commit/a583c33), [`37e9b5d`](https://github.com/Tora-Build/stook/commit/37e9b5d), [`7c08d85`](https://github.com/Tora-Build/stook/commit/7c08d85), [`8d855a3`](https://github.com/Tora-Build/stook/commit/8d855a3), [`622d302`](https://github.com/Tora-Build/stook/commit/622d302), [`868b29e`](https://github.com/Tora-Build/stook/commit/868b29e)).

## How CoinGecko API is used

CoinGecko is the price behind all three tables, and the data behind their risk numbers.

Six endpoints, by job:

**Settles rounds** (the keeper, `infra/ladder-crank/src/gecko.mjs`)

| Job | Endpoint |
|---|---|
| Open and close price | `/coins/{id}/market_chart/range` |
| Late open | `/simple/price` |
| Price check | `/onchain/networks/solana/tokens/{mint}/pools`<br>`/onchain/networks/solana/pools/{pool}/ohlcv/minute` |
| Volatility of a new table | `/coins/{id}/market_chart/range` |

**Shows risk and proof** (the site, `site/worker.js`, and the app)

| Job | Endpoint |
|---|---|
| Risk panel | `/coins/{id}/market_chart/range` |
| Check the close | `/coins/{id}/market_chart/range` |
| Live price | `/simple/price` |
| Price chart | `/coins/{id}/market_chart` |
| Dollar value of each coin | `/onchain/simple/networks/solana/token_price/{mints}` |

What each job does:

- **Open and close price:** the first CoinGecko price at, or up to five
  minutes after, the round's open or close. A late open takes the newest
  price under five minutes old.
- **Price check:** before any price goes on chain, the keeper reads the same
  asset on its deepest Solana pool. More than 3% apart, and it does not post.
- **Volatility of a new table:** the last 30 daily closes seed the table's
  band width (`scripts/devnet/seed-gecko.mjs`).
- **Risk panel:** the last 30 daily closes, how far each day moved, and how
  often Tight, Medium and Wide would have paid (`RiskPanel.tsx`, route `/gecko/history`).
- **Check the close:** a settled round's price, asked again by the keeper's
  rule, beside the price on chain (`CloseCheck.tsx`, route `/gecko/at`).
- **When the site's Worker is down,** the browser asks CoinGecko directly
  (`apps/stook/src/lib/direct.ts`).

Freshness and errors:

- **Cache times.** The site's Worker (`site/worker.js`) keeps each answer at
  the edge, so CoinGecko sees one request per route and coin, not one per
  visitor: live price (`/pyth`) 5 seconds, prices (`/prices`) 60 seconds,
  price chart (`/chart`) 5 minutes, risk panel data (`/gecko/history`) 10
  minutes, a found close (`/gecko/at`) one day. A partial or empty answer is
  kept only 10 seconds. The keeper keeps live quotes 20 seconds and past
  prices 10 minutes, and asks again every 10 seconds for a close under 7
  minutes old.
- **Rate limits (429).** After a 429 the keeper pauses every CoinGecko
  request for the time in `Retry-After` (60 seconds if there is none, 5
  minutes at most). The open, settle and learn passes and the odds bot share
  that one pause. No price is posted while it lasts; the round waits and the
  keeper tries again.
- **Fallback order, display only.** The Worker asks CoinGecko first (the paid
  API with a key, else the public one). For ZEC and NVDAx prices and charts it
  then asks Yahoo. For `/prices` it then serves the last good quote from the
  past hour, marked stale. If a Worker route fails, the browser asks
  CoinGecko's public API itself. A round never settles on a fallback price.
- **What users see.** A live price older than 10 minutes is dimmed, and its
  tooltip gives its age. With no price, the round says "live price
  unavailable". The risk panel says "CoinGecko's past closes are not
  available just now", and Check the close says "CoinGecko did not answer
  just now. Try again later." A round that waits for its price names the
  keeper check that refused it.

How a price gets on chain: the round's feed id is the text
`coingecko:<coin id>`. The keeper reads the price and posts it with
`post_price`, in the same transaction as the open, settle or learn step that
reads it. There is one account per feed and instant. It can be written once
and never changed, so everyone can check the number a round settled on. Only
the keeper's wallet may post.

Before it posts, the keeper runs five named checks: `fresh` (late opens only),
`minute`, `point`, `pool` and `chain`. A refused price is not posted, the
keeper tries again, and a round that waits shows the reason, for example
"pool: 4.2% apart, limit 3%". The list is in
[`docs/keeper-gates.md`](docs/keeper-gates.md).

The API key is optional. With it the calls use the paid API; without it the
public one. It is sent only as a request header, from the server. Dollar values
use the key when it is set and Jupiter otherwise. Charts fall back to Yahoo.
Jupiter and Yahoo are for display only and never settle a round. Every CoinGecko number in the
app carries "Powered by CoinGecko API" and CoinGecko's logo, linked to
[coingecko.com/en/api](https://www.coingecko.com/en/api).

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

1. Open https://stookstreet.xyz with a Solana wallet set to devnet and pick
   any table: ZCAT (Zcash), SI (the Nvidia stock token) or WIF (dogwifhat).
   If calls are closed, the next round opens after the bell, at 4 PM New York.
2. Connect. Press **Test coins** if you need coins. Unless your first call is
   sponsored, the wallet also needs a little devnet SOL for fees
   (https://faucet.solana.com).
3. Pick a floor, pick Tight, Medium or Wide, and sign.
4. Press **Open Telegram** under the round to get the bell.
5. After 4 PM New York, open https://stookstreet.xyz/yours?tab=collect.
6. Open any settled round, for example
   https://stookstreet.xyz/m/HeY4ZpRrDJjqmAcMcVYLAfnNht8Zqxm5yXxyx5VRAMz6,
   and scroll to **Check the close**: the price on chain, CoinGecko's answer
   for the same minute, and whether they match.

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
not in any config file here, so the live site is the build to judge. Locally
the app, the tests and the program all run as above. Every `.env.example`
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

## Known limits and next steps

- **Test coins on devnet.** Every table pays in devnet test coins with no
  value.
- **Daily odds are too wide.** On the live count of 2026-12-12, 106 of 164
  daily closes (65%) landed in the middle half of the opening odds, which
  held 55%. Most of the gap comes from the older BTC, ETH, SOL and DOGE
  rounds: 64 of 92 (70%), about 14 of the 16 extra landings. The three live
  tables have 13 daily rounds so far, too few to judge alone.
- **The Cone is close on ZEC:** 237 of 413 rounds (57%) against 55%.
- **Real users are few.** `/stats` counts people apart from simulated
  wallets and our own wallets.
- **One keeper posts the price.** Only the keeper's wallet may post a
  CoinGecko price. Anyone can check it against CoinGecko with Check the close.
- **Next steps:** a narrower band scale for daily rounds, then the choice of
  oracle for mainnet.

## Status

Devnet only. Coins and SOL there have no value. The dated reviews in
`docs/design-review/` were run by the team.

## Licence

Apache-2.0
