# @stook/ledger: every round a wallet played

The Yours page lists the accounts a wallet holds. Collecting a round closes
them (the rent comes back), so a finished round leaves no trace there. The
ledger keeps the trace: it reads every sooth_core transaction once, turns it
into rows per wallet, and serves each wallet's rounds, with what went in, what
came back and how the round ended, to the History tab.

Read only. It holds no key and sends nothing.

    node --experimental-sqlite src/index.mjs      # the service (infra/vps/stook-ledger.service)
    node --experimental-sqlite --test test/*.test.mjs
    node test/record.mjs <name>=<signature> ...    # record a transaction as a test fixture

## What it reads

- `getSignaturesForAddress(program)`: a backfill newest first down to the
  program's first transaction, then a poll every `LEDGER_POLL_MS` (15 s) with
  `until` the newest signature it has taken. Finalized only, so nothing it
  records can be rolled back. Failed transactions are skipped.
- `getTransaction(sig, jsonParsed, maxSupportedTransactionVersion 0)` for each.
- `getMultipleAccounts`, rarely: a round whose events it never saw (a log cut
  short) is filled in from its account once the backfill is done.

All under one token bucket (`LEDGER_RPS`, 3) with exponential back-off on 429
and 5xx (honouring Retry-After). `/health` counts calls per method.

## How a transaction becomes rows (`src/decode.mjs`)

Events come from the "Program data:" logs (Anchor's `emit!`): the first 8 bytes
are `sha256("event:<Name>")`, the rest the struct in borsh, as in
`programs/sooth-core/src/events.rs` and `instructions/{ladder,series}.rs`.
Each event is tied to the top-level instruction that logged it. Instructions
are told apart by `sha256("global:<name>")[..8]` and read by account position.

| instruction | row | wallet | amount |
|---|---|---|---|
| `ladder_create` | start | creator | the seed (first house deposit) |
| `ladder_trade`, shares > 0 | buy (call, or add when it held that call) | user | paid |
| `ladder_trade`, shares < 0 | sell | user | received |
| `ladder_lp_join` | deposit | lp | paid |
| `ladder_redeem` | collect (refund on a void) | the position's owner | received |
| `ladder_claim_lp` | claim | the tranche's owner | received |
| `ladder_collect_fees` | fees | the creator's token account owner | received |
| `ladder_sweep` | sweep (closed, paid nothing) | the position's owner | 0 |

Redeem emits no event: its amount is what reached the owner's token account.
An amount is the wallet's token balance change when only one of our
instructions in the transaction moves that account, so a coin's transfer fee
is counted as the wallet saw it; otherwise it is what the program moved
(event fields, or the inner transfer). A redeem, claim or sweep signed by
someone else (a keeper, 30 days after the close) belongs to the owner, with
the signer in `by`.

Open, settle, void and close write round facts (grid, settled floor and price,
void, close), and `SeriesCreated` the series' feed and mint. Each field comes
from one kind of event, so they merge the same in any order.

## What it serves (`src/history.mjs`)

`GET /history?wallet=<address>&limit=20&before=<cursor>&coin=<SYMBOL|mint>&result=<won|missed|refunded|open|unclaimed>`

    { wallet,
      totals: { rounds, results: {won, missed, …}, coins: [{ mint, coin, decimals, rounds, paid, got, net, owed }] },
      matching, next,                       // next: the cursor for the following page, or null
      rounds: [{ ladder, coin, quoteMint, decimals, feed, index, settlesAt, status,
                 settled: { price, bin, band }, result, paid, got, net, owed, claimable,
                 calls: ["Near 65,000 ±3", …], house,
                 actions: [{ sig, time, kind, name, shape, shares, amountIn, amountOut, fee, by }] }],
      indexed: { through, complete } }

Amounts are base units of each round's coin, as strings. Totals are per coin;
the app adds them up in dollars. `coin` narrows the rounds and the totals;
`result` narrows only the rounds.

Results: `open` (not settled or voided yet), `unclaimed` (finished, and a
paying call, a refund or a house deposit is still to collect), `refunded`,
`won` (a call paid; a house-only round: got back more than it put in),
`missed`.

`GET /leaderboard?coin=<SYMBOL>&days=<0|7|30>&limit=50` (`src/board.mjs`)

    { coin, decimals, days, since, players, people, scoredAt,
      board:       [{ rank, wallet, bot, rounds, won, missed, hit, paid, back, net, best, last }],
      peopleBoard: [ the same, the sim's wallets left out, ranked among themselves ],
      indexed }

A wallet's record is the settled rounds of that coin where it made a call:
won when a call paid (collected or still to collect), missed when none did.
`back` is what came back plus what is still owed; `net` = back − paid; `best`
the best single round. Voids, house deposits and rounds whose floor is
unknown count for nothing. Best net first, then hit rate, then rounds.
`bot` is the persona for a wallet on the sim's list (`LEDGER_BOTS`, else
`SIM_DIR/wallets.txt`), else null. The rounds are scored every five minutes;
each answer ranks from the last scoring (`scoredAt`).

`GET /stats` (`src/stats.mjs`): the usage counts, taken every five minutes with
the board's scoring. Also at `/leaderboard?stats=1`, the path the tape passes on.

    { sinceDec1: P, allTime: P, listed: { sim, operators }, at, indexed }
    P = { since, rounds: { settled, voided, coins }, people: G, sim: G, operators: G }
    G = { calls, callers, roundsCalled, collects, collectors, coins: { SYMBOL: the same five } }

- `since`: `2026-12-01T00:00Z` as unix seconds (`sinceDec1`), or null.
- Groups: `operators` is `LEDGER_OPERATORS`, `sim` the sim's list, `people`
  every other wallet. Each wallet is in one group, operators first. A wallet
  nobody listed counts as a person. Without both lists, or with a bad entry in
  `LEDGER_OPERATORS`, the answer is 503.
- `calls`: successful buys, a buy that adds to a call included; sells are not.
  `callers`: the wallets that made them. `roundsCalled`: the rounds they are in.
- `collects`: calls the wallet collected itself for more than 0 in a round that
  was not voided. House claims, refunds, and payouts a keeper pushed are not
  counted. `collectors`: the wallets that did. A collect counts in the period
  it happened, even when the round settled before it.
- `rounds.settled`, `rounds.voided`: every group's rounds, by when they ended.
  Rounds nobody called are included.
- Wallets are addresses: one person with two wallets counts twice, and a wallet
  active in two coins counts in both, so add no per-coin wallet counts together.
- `coins`: by symbol, as the history. A round in some other token, or one whose
  coin is not known, is `OTHER`.

`GET /days?coin=<SYMBOL>&from=<index>&to=<index>` (at most 62 days): the coin's
finished days, closed rounds included, for the coin page's calendar:
`{ coin, days: [{ index, ladder, status, bin, p0, expo, stepBps, closed }] }`.

`GET /calibration` (`src/calibration.mjs`, also at `/leaderboard?calibration=1`,
the path the tape passes on; the site serves it as `/calibration.json`): are
the opening odds right? Every settled round's opening odds against the floor
it settled on, worked out at most every five minutes.

    { all: G, games: { floors: G, cone: G, … }, coins: [{ game, coin, symbol, ...G }],
      left: { voided, waiting, unread, reasons: { why: count } }, method, at, indexed }
    G = { n, from, to, thin, brier, brierEven, skill, hitOdds, hitOddsEven,
          buckets: [{ lo, hi, bands, odds, hits, expected, landed }],
          central: [{ size, held, hits, landed }] }

- `buckets`: every floor of every round, by its opening odds (0-2%, 2-5%,
  5-10%, 10-20%, 20%+): how many floors, their average odds, how many caught
  the close. `expected` is the sum of their odds (the landings right odds
  would give).
- `brier`: the mean over rounds of Σ (p − hit)² over the 64 floors. Even odds
  (1/64 each) score `brierEven` = 0.984375; `skill` = 1 − brier / brierEven.
- `hitOdds`: the average opening odds of the floor the close landed on.
- `central`: the smallest run of whole floors around the middle holding at
  least 50% (80%) of the odds. `held` is what it held on average, `landed`
  how often the close was in it.
- `thin`: fewer than 30 rounds. `from`/`to`: the first and last close counted.
- Games by the series' period: `floors` (daily), `cone` (15 minutes),
  `hourly`. Voided rounds count for nothing (`left.voided`).

The opening odds (`src/opening.mjs`): `ladder_open` sets them to
`prior(var_bands_e9 · 1e9)` and the depth to `b = liquidity_for_deposit(bell,
deposits)`. The event carries `b`, not the width, and most rounds are closed
by the time anyone asks. So for each settled round the ledger reads the
round's own transactions up to its open (`getSignaturesForAddress(ladder,
before: the open)`, then `getTransaction` each: about three calls a round),
adds up the deposits made before the open (LadderCreated's seed, a house's
HouseStarted, each LadderLpJoined made while seeding) and searches for the
width whose bell gives back `b` exactly. That width is stored on the round as
`opening: { varBandsE9, matches, deposit, b, decimals }`. A round where no
width gives back `b` exactly is stored as `opening: { fail }` and left out of
`/calibration`, by reason. `LEDGER_OPENINGS` rounds a pass (25), every two
minutes, newest first, once the backfill is done.

`GET /houses/history?house=<address>` (also `/leaderboard?houses=1&house=`):
the house's share value once a UTC day (`src/houses.mjs`), and `rounds`, what
it put into each round and got back (`src/houseRounds.mjs`):

    { house, rows: [{ day, sharePrice, assets }],
      rounds: { count, won, lost, voided, sent, returned, net, ratio,
                best, worst, last: [{ ladder, index, settlesAt, time, void, sent, returned, net, ratio, total }],
                complete } }

`sent` and `returned` come from the program's `HouseCollected` and
`HouseRoundCollected` events (returned includes the fees); `total` is the
running total; best and worst are by `ratio` (net per unit put in), voids
left out. The ledger decoded these events only from this change on, so once,
every finished round of a house's series is checked through its house tranche
(touched only by `house_start` and the collect): 100 rounds every five
minutes after the backfill. `complete` is false until that is done.

`GET /health`: the poll's age, the backfill's progress, row counts, RPC calls.

## Storage

`LEDGER_DIR` (`~/ledger`): `ledger.db` with node:sqlite (Node 22.5+, behind
`--experimental-sqlite` before 22.13), else `ledger.jsonl`, append only,
replayed into memory on start, plus `cursor.json`. Every write is idempotent:
reading a transaction twice changes nothing.

## Settings

`LEDGER_RPC_URL` (https://api.devnet.solana.com), `LEDGER_RPS` (3),
`LEDGER_DIR`, `LEDGER_PORT` (8792), `LEDGER_HOST` (127.0.0.1),
`LEDGER_POLL_MS` (15000), `LEDGER_BOTS` (the sim's wallets.txt), `LEDGER_OPERATORS` (our own
wallets, `keeper:<address>,house:<address>,…`, names optional), `LEDGER_STORE` (auto, sqlite, jsonl),
`LEDGER_BACKFILL_MAX` (stop the backfill after that many signatures; for a
local sample), `LEDGER_MINTS` or `DEVNET_MINTS` ({symbol: mint}; else the
`DEVNET_MINTS` line of `~/sim/sim.env`), `LEDGER_OPENINGS` (25: settled rounds
whose opening odds are read per two-minute pass; 0 turns it off).

How it runs on the box: `infra/vps/README.md`, "Ledger".
