# @stook/sim: simulated users on devnet

A fleet of wallets that use Stook the way people do in the app: buy lines and
ranges, sell them, deposit as the house, fund rounds, collect after the close.
A few (the "arb" persona, 7 in 100) are arbitrageurs: they price each band
from a lognormal around the live price and buy the bands the crowd prices
under fair (or sell held ones it prices over), never past fair, so the
round's odds stay smooth.
Every transaction is built as the app builds it (`apps/stook`: Ticket,
LpPanel, StartRound, lib/collect, Faucet) through `@sooth/sdk-solana`, heap
frame first.

    pnpm -F @sooth/sdk-solana build      # the sim imports the SDK's dist
    node src/index.mjs --plan 20         # read the chain, print what it would do; no send, no file
    node src/index.mjs --once 3          # three turns now, then exit
    node src/index.mjs --watch           # the service (infra/vps/stook-sim.service)
    node --test test/*.test.mjs

How it runs on the box, its files and its settings: `infra/vps/README.md`,
"Simulated users". The modules:

- `schedule.mjs`: New York hours, the arrival process, the pauses
- `rate.mjs`: the per-minute send cap and the RPC bucket (429 back-off)
- `personas.mjs`: who each wallet is, from its index and the seed
- `pricing.mjs`: a view of the close, the line for it, the size a budget buys
- `arb.mjs`: fair and crowd odds per band, the arbitrageur's buy and sale and their sizes
- `actions.mjs`: deciding and building one turn
- `chain.mjs`: batched reads and the one guarded sender
- `budget.mjs`: the treasury's daily allowance and top-ups
- `classify.mjs`, `store.mjs`: failure classes, the action log, the issue book
- `sim.mjs`: the loop, funding, alerts, the daily report
- `bot.mjs`: the Telegram bot's poll loop and the box's commands (below)
- `userbot.mjs`: what the bot does for everyone, its file, the routing
- `bell.mjs`: the note after each close, the channel post

## The Telegram bot

`@stookstreet_bot` (its name is read with getMe at start) polls getUpdates, so
a webhook must never be set on it. The box's commands answer only `TG_CHAT_ID`,
in a private chat. Everyone, in private chats: `/start <wallet>`,
`/follow <wallet>`, `/call SYM`, `/calls`, `/stop [wallet]`, `/help`.

**The bell.** Once a minute it asks the box's ledger for each followed wallet's
rounds. A round that is settled or void, with a call held at the close and over
since the chat began to follow, gets one note: the close, what the calls pay
after the mint's transfer fee, and a button to `/yours?tab=collect`. A note is
marked on disk before it is sent, so a crash can lose one but never repeat it.
It is sent again only after a 429 or a connection that was never made. The
mint's fee is looked up once a pass, for at most 5 seconds; a winner's note
waits up to 15 minutes for it. Rounds
over for more than 7 days get none.

**The channel.** With `TG_CHANNEL_ROUNDS=1` and `TG_CHANNEL`, one post as each
round opens, with the call link, from the keeper's `EVENTS_FILE`. Off unless set.

Settings, all optional: `BELL_FILE` (`~/stook-bell.json`, 0600: chat id,
followed wallets with since when, sent markers), `LEDGER_URL`
(`http://127.0.0.1:8792`), `TG_CHANNEL_ROUNDS` (off), `EVENTS_FILE`
(`~/stook-events.log`). The limits are in `userbot.mjs`: 500 chats, 5 wallets a
chat, 15 messages a minute from one chat, 20 answers at once (a batch waits up
to 10 seconds for a free place). `SIM_DIR` need not exist.
