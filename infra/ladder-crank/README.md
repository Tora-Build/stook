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
verified updates, `RUSH_SERIES` (15-minute series keys, comma separated) and
`RUSH_DEPOSIT` (whole tokens per 15-minute round).

## Hosted

Runs on the box under systemd (`infra/vps`), as its own devnet wallet
`AWJiY5es1XWzba2QMQxU3jYEabBR5wxP2QKgJfVYB65r` (needs SOL for fees; ~0.01 SOL
per settle). `deploy/deploy.sh` rsyncs the repo and restarts it (and the
tape). Secrets live only in `~/stook.env` on the box, written by hand over
ssh stdin. Log: `~/ladder-crank.log`.
