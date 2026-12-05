# ladder-crank

Teaches each series its closes, opens, settles and voids rounds, sweeps
positions owed nothing, pays out positions and deposits left uncollected 30
days after the close, collects the fee shares and closes finished rounds.

Both devnet tables use CoinGecko prices (`src/gecko.mjs`). The keeper reads the
price for an instant and posts it once, in the same transaction as the open,
settle or learn step that uses it. Only the keeper wallet may post. Pyth feeds
and Raydium pools are also supported. Anyone may run every other step.

```bash
pnpm install && pnpm -F @sooth/sdk-solana build
node src/index.mjs --plan    # what is each market waiting for?
node src/index.mjs --watch   # every CRANK_INTERVAL_SECS (default 5)
node src/index.mjs --learn --clear-up   # one pass of everything
```

`--plan` sends nothing, so it goes alone: beside `--learn`, `--clear-up` or
`--watch` it is refused with an argument error. `pnpm test` runs the loop
against mocks (`test/`).

The decisions (which step a market needs, whether an update will be
accepted, whether it proves a void, which closes a series still needs) live
in the SDK (`src/ladder/crank.ts`, `src/ladder/series.ts`) and are
unit-tested. This file is the I/O: read ladders and series, ask for the
price at the instant, post it and consume it. A CoinGecko price is posted and
read in one transaction, and its account stays for good. A Pyth update goes
through the Pyth receiver, is consumed in a transaction of our own with the
heap frame, and its account is closed for its rent.

What a pass does:

- **Learn.** Every close a series has not taken, oldest first, from the
  update at that second (`/v2/updates/price/{close}`). The program takes them
  strictly in order and decides whether each teaches a return or only moves
  the series on. A close that can never be posted (a retired Wormhole
  guardian set) is remembered and passed only where the program allows it
  (`mayObserve`): a week after that close for a warmed-up series; for one
  still warming up, only onto the one close the program allows at that
  moment (`restartTarget`: where a new series would start, or on a period
  under about eight hours the close after the last one a week old), where
  its warm-up starts again. Each post is the first close, in order, that the
  program would take and that is not known unpostable; the search looks past
  any number of those (up to 4096 indices, plus that one target) and asks
  Hermes at most ten times per series per pass. Pending
  closes none of which may be taken yet are waiting, not a failure.
  Learning runs first, so a round opening at yesterday's close finds it
  counted. A close CoinGecko has no price for counts as failing two hours on,
  and is passed over after a week. A request that fails is always tried again.
- **Open.** A round's opening price is THE update at `opens_at`, if the open
  lands within five minutes of it. Later, up to an hour, it opens late on a
  live price. For a CoinGecko feed that is the simple quote, or the newest
  5-minute chart point when the quote is too old; both must be under 300
  seconds old. The age of a refused quote is logged. The price is posted for
  the whole minute it is from, never a later one. A quote from a minute on
  the five-minute grid is not used: that minute can be a close. The program
  takes a price for a whole minute in the past, at most 900 seconds old. The keeper waits while the series is
  still warming up or has not learned the last close (`openBlocker`), since
  the program would refuse the open.
- **Settle, or void with proof.** After the close it fetches the close's
  update. If that update cannot settle the round (late, unsure, another
  exponent) it is the proof `ladder_void` needs, and the keeper voids at
  once. A round that never opened is voided without proof after its window,
  and one with no postable update a week after its close.
- **Heartbeat and health.** Under `--watch` it writes `HEARTBEAT_FILE`
  after every pass that could read the chain (the keeper is alive), and
  `HEALTH_FILE` (default `~/ladder-crank.health`) only after a pass with
  nothing failing: no step that threw, none still backing off after a
  failure, and the last learn clean too. Waiting (a series warming up, Hermes
  without the update yet) is not a failure. Clear-up failures are logged but
  counted in neither: a finished round that cannot be cleared says nothing of
  the rounds being run. The box's watchdog restarts a keeper whose heartbeat
  is 5 minutes stale; when only health is 15 minutes stale it logs it and
  restarts at most once an hour, since a round the program keeps refusing
  stays refused.
- **Clear up.** Sweeps positions owed nothing, pays out what is still owed 30
  days after the close to owners who have a token account for the coin (it
  never creates one for someone else: the owner could close it and keep the
  rent, and skips one the coin's issuer has frozen), collects the fee shares,
  and closes the round. A round whose treasury or creator account is frozen
  waits. A round that fails backs off like any other step.

- **The Cone's 15-minute rounds** (`src/rush.mjs`, only for the series in `RUSH_SERIES`). A
  short series (e.g. 15-minute ZCAT, `scripts/devnet/rush-series.mjs`) has
  no house: the keeper makes its rounds itself with `ladder_create`, funded
  by its own deposit (`RUSH_DEPOSIT` whole tokens, default 1000). A round
  trades for `roundSpan` = min(24 h, 4 periods), so four overlap. Each is
  made 10 to 2 minutes before it opens, for the next close and the five
  after it; then it opens exactly on a close. At that close the settle of
  round i and the open of round i+4 read one posted price: the pass does
  settles first, then the on-time 15-minute opens, then the rest, so both go
  in the same pass once CoinGecko has the 5-minute point. An on-time open
  that fails is tried again within 5 s. Each open logs how late it landed.
  Right after the settle (or void) the keeper claims its own deposit, sweeps
  the losing lines, collects the fees and closes the round, so the rent
  comes back at once. Only a winner who has not collected blocks the close
  (anyone may pay them out after the 30-day grace); that round waits in a
  cache and is not read again until its count moves.
- **More than one table.** `RUSH_SERIES` takes any number of 15-minute
  series (ZCAT on ZEC, SI on NVDAx). Each one is handled on its own: its own
  pot when it has one (else our deposit), its own closes, and its own part
  of the health line, e.g. `SI 15m: 12 made today, closed until Mon 9:30 AM
  New York, pot: ...`. Make a new table with
  `scripts/devnet/cone-series-setup.mjs --coin SI` (dry run by default).
- **Trading hours** (`RUSH_HOURS_<COIN>`, e.g. `RUSH_HOURS_SI=09:30-16:00`).
  The keeper makes that coin's rounds only when the whole round (one hour)
  is inside these New York hours, on NYSE trading days. So the first SI
  round opens at 9:30 and the last one settles at 16:00. The series still
  learns every close, all week. Why SI: over 30 days of CoinGecko data, an
  hour of NVDAx moved a median 0.73% in market hours, 0.43% before and after
  them, 0.36% at night and 0.17% at weekends. Off-hours rounds would be
  near-flat bets on a thin token price. Early-close days (13:00) are not
  known to the keeper: on those, the last rounds settle on the after-hours
  price.
- **CoinGecko calls.** One `/simple/price` request answers every coin (the
  odds bot and late opens), at most once per 20 s. A prefetch window that
  already covers the closes (ZCAT's daily and 15-minute series) is not asked
  again. With two tables this is at most about 5,000 calls a day (150,000 a
  month), well inside a plan of 500 a minute and 500,000 a month.
- **The Cone's shared pot** (`RUSH_HOUSE=1`). The 15-minute series has one
  house, a pot, that funds all its rounds (`house_start`): each round takes
  1% of the pot, and the money stays in the pot's vault, so ZCAT's transfer
  fee is paid once, on the deposit into the pot, not twice on every round.
  Right after a pot round settles or voids, the keeper books it home
  (`house_collect_round`; anyone may), then sweeps and closes it as above.
  The program holds the limits, so the keeper only checks them first and
  skips a round it would refuse, logged once, not counted as a failure:
  - at most 8 rounds live, each started at most 10 minutes before it opens;
  - the daily drain: no round closes from 00:00 to 01:10 UTC, so once a day
    the pot has no live round. Deposits and withdrawals asked while rounds
    are live wait for that moment and are priced on every round's result;
  - a 20% fall of the value per share from its peak pauses new rounds. The
    keeper sends one Telegram note. The owner looks, then lifts the pause
    with `house_rearm` (protocol authority; refused on a house that is not
    a pot);
  - a stuck round: while one pot round is not settled, the pot cannot drain,
    so every deposit and withdrawal waits. The keeper sends one Telegram note
    when a pot round is still not settled an hour after its close. With no
    proof that it cannot settle, a pot round may be voided two hours after
    its close (any other round waits a week), and the keeper voids it then.
  Only a series of 15 minutes or less has a pot, and only on a devnet build.
  A house that was in a daily-style round when the program was upgraded is
  collected by the daily loop, then left to the 15-minute code.
  The health line shows the pot: `pot: 98,400 ZCAT, 5 live (4,920 in rounds),
  peak -1.6%, ok`. A series with no pot yet keeps the keeper's own deposit,
  and rounds made before the switch finish as they are. Set up the pot with
  `scripts/devnet/cone-house-setup.mjs` (plan only; `--send` sends).
- **Daily.** Once a day it closes the price accounts older than 8 days and
  an hour (`closePostedPriceIx`), eight to a transaction; the rent goes back
  to the poster.
- **Counts.** The health file holds the time and one line of today's counts:
  opens on time and late (and the latest), price accounts made (and the
  extra ones, for late opens), rounds made and closed, and SOL lost (fees)
  against SOL locked (rent held, less rent back). The same line goes to the
  log every hour.
- **Scans.** A clear-up reads 12 bytes of each finished round
  (`dataSlice`), and the full round only when there is something to do. The
  learn pass asks CoinGecko once per series for all the recent closes it may
  take (`prefetch`), not once per close.

Things learned on the first runs, all fixed:

- **The consume transaction is ours, not the builder's.** The receiver's
  builder batches by byte size; once `ladder_settle` grew to eight accounts it
  no longer fit beside the VAA post and was moved to a transaction of its
  own, without the heap frame. Now: the builder posts, we send
  `withHeap([ix])`, then close the price account.
- **`@pythnetwork/pyth-solana-receiver` is loaded through `require`.** Its ESM
  build imports `jito-ts` without a file extension, which Node refuses. The
  root `package.json` also pins one `@solana/web3.js` across the workspace,
  because the receiver's own copy pulled a second `rpc-websockets` that broke
  under pnpm's hoisting.

ENV: `RPC_URL` (sends and reads), `WS_URL` (confirmations), `SCAN_RPC_URL`
(`getProgramAccounts`, which keyed free tiers refuse), `KEYPAIR`,
`COINGECKO_API_KEY` (optional: the paid API; without it the public one),
`ORACLE_SOURCE` and `LEARN_SOURCE` (Pyth feeds only), `PYTH_API_KEY`
(`ORACLE_SOURCE=hermes` only), `HERMES_URL`, `PRIORITY_MICROLAMPORTS`, and
`FULL_VERIFICATION=1` on mainnet, where the program accepts only fully
verified updates, `RUSH_SERIES` (15-minute series keys, comma separated),
`RUSH_DEPOSIT` (whole tokens per 15-minute round), `RUSH_HOUSE=1` (fund
those rounds from each series' pot) and `RUSH_HOURS_<COIN>` (New York hours
for that coin's rounds, e.g. `RUSH_HOURS_SI=09:30-16:00`).

## The odds bot (`src/odds.mjs`)

Off by default. Turn it on with `ODDS=1` and `ODDS_SERIES` (series keys,
comma separated). It runs inside the keeper process, on its own timer.
Devnet only: with `FULL_VERIFICATION=1` (mainnet) it stays off.

What it does, every 15 to 30 s (random):

1. It looks at the open rounds of `ODDS_SERIES`, from the keeper's last scan
   (or its own scan, every 5 minutes at most, when that scan is old). It
   skips a round whose series has no learned variance yet (warming up, or
   restarted by a price jump): its fair odds would not be real.
2. For each round it works out fair odds from the live price. The model is a
   lognormal around the price, with the series' learned variance, over the
   time left (at least 60 s). The maths is `fairOdds` in
   `infra/sim/src/arb.mjs`.
3. It ranks the rounds by how far their crowd odds are from fair. It counts
   only what it can act on: bands priced under fair by more than the fee and
   `ODDS_MARGIN` (if it still has budget), and its own lines priced over fair
   by as much. It reads the top round again from the chain. If that round has
   no trade worth making, it tries the next one, up to `ODDS_TRY_ROUNDS` (3)
   rounds in one tick. If it cannot read a round, it does not trade it.
4. It makes at most one trade. First it tries to sell a line it holds that
   the crowd prices too high. If there is none, it buys the band the crowd
   prices too low. Each band must beat the trade fee (at the current ramp),
   the coin's transfer fee and `ODDS_MARGIN`.
5. It sends only when the gain at fair odds is at least `ODDS_MIN_EDGE_FRAC`
   of the trade and at least `ODDS_MIN_EDGE_TOKENS` (0.02). The limit is set at the
   quote, so a moved curve fails the trade, not the budget.

Limits:

- Size of one trade: `ODDS_DEPTH_FRAC` (2%) of the round's depth now.
- Per round: `ODDS_MAX_ROUND` tokens out (buys less sales). Per UTC day:
  `ODDS_MAX_DAY` tokens out per coin, that is what it spent that day less
  what came back from sales and payouts, and `ODDS_MAX_TRADES_DAY` (600)
  trades. Never more than the wallet holds.
- No trades in the last `ODDS_STOP_SECS` (90) before a short round's lock,
  or the last `ODDS_STOP_SECS_DAILY` (1800) before a daily round's lock.
- A price older than `ODDS_MAX_PRICE_AGE` (90 s) is not used.
- It stops for the day after `ODDS_SOL_DAY` SOL of fees, and stops while the
  wallet holds less than `ODDS_MIN_SOL` SOL.
- At most `ODDS_LINES_ROUND` lines in one round. Each new line locks about
  0.0017 SOL of rent until it is collected or swept.

Every 10 ticks it collects its winning lines in settled rounds. The keeper's
clear-up sweeps the losing ones.

Errors: a failed tick is logged and counted in the bot's own line. It waits
longer after each error in a row (at most 5 minutes). Its errors never count
toward the keeper's failing steps, its health file age or its watchdog. If a
send fails, the bot reads that round's lines from the chain before it trades
the round again, so a send that did land is never repeated blind. A buy's
spend is counted in the limits before it is sent. If the send fails, the bot
checks the chain: when the buy landed, the spend stays and the trade counts;
when it did not, the spend is given back.

State: `ODDS_STATE` (default `~/stook-odds-state.json`) keeps today's counts,
the open lines and what each cost. It survives a restart. At startup one scan
finds the wallet's lines on chain.

Wallet: `ODDS_KEYPAIR`, its own wallet, never the keeper's, so its profit and
loss stay apart. Add it to `LEDGER_OPERATORS` as `odds:<address>` so the
ledger shows it as ours.

Health: the bot adds one segment to the health line, for example
`odds: 12 trades, spent 3,400, back 3,520 (+120 realized), open 800 cost / 830 fair, SOL 0.0007, 0 errors`.

RPC: per tick one price read (CoinGecko answers are cached 20 s), one to
`ODDS_TRY_ROUNDS` round reads and at most one send. About 3 to 12 requests a
minute.

## Combos (`src/combo.mjs`)

A combo is one bet on 2 to 4 rounds of one pot. It is an on-chain account
(`Combo`). Each pot has one `ComboBook` that counts the open combos. Pots are
devnet only.

What the keeper does:

1. **Settle combos.** Each pass, after the settles and voids, it reads each
   pot's book. If `open` is above 0, it lists that pot's combos
   (`getProgramAccounts`, disc at 0, house at 40) and works out each one from
   its leg rounds:
   - a settled leg missed: lost (even if later legs are still open);
   - a leg still open: wait;
   - a leg voided, no miss: refund;
   - all legs hit: won.

   For lost, won or refund it sends `combo_settle`. A loss passes no token
   account. A win or a refund pays the owner's token account; the keeper
   makes it first if it is missing. A frozen account waits. A failed settle
   backs off (key `<combo>:combo`) and counts as failing.
2. **Pass the book.** Every `house_collect_round` carries the pot's
   `ComboBook` as its last account. The program reads it only on the last
   live round (the drain) and refuses the drain while a combo is open (6069
   `ComboOpen`). The program before combos ignores the extra account.
3. **Wait for the drain.** If the round to collect is the last live one and
   the book shows open combos, the keeper does not send. It logs
   `waiting on combos` and tries again next pass. A 6069 refusal is handled
   the same way. Neither counts as failing.

`COMBO_CRANK=0` turns step 1 off. Otherwise it runs only when the RPC's
genesis hash is devnet's (`EtWTRABZ...`), and never with
`FULL_VERIFICATION=1`. `--plan` prints one line per open combo
(`<combo> combo 3 legs lost`) and sends nothing.

## Hosted

Runs on the box under systemd (`infra/vps`), as its own devnet wallet
`AWJiY5es1XWzba2QMQxU3jYEabBR5wxP2QKgJfVYB65r` (needs SOL for fees; ~0.01 SOL
per settle). `deploy/deploy.sh` rsyncs the repo and restarts it (and the
tape). Secrets live only in `~/stook.env` on the box, written by hand over
ssh stdin. Log: `~/ladder-crank.log`.
