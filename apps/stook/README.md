# @stook/app

Stook's front end. Vite + React, Wallet Standard adapters, `@sooth/sdk-solana`
for every number and every instruction.

```bash
pnpm -F @sooth/sdk-solana build
cp .env.example .env.local           # or run scripts/devnet/setup.mjs, which writes it
pnpm -F @stook/app dev               # http://127.0.0.1:5180
```

Pages: `/` the street, `/call/:symbol` today's round from a call link,
`/c/:symbol` a coin's calendar (fund a day), `/m/:id` a round (chart, trade,
liquidity), `/yours` your rounds and payouts, `/board` the season board, `/how`
the walk-through. `/list` says that listing is closed for now.

Design rules the pages keep to:

- Every quote shown is the program's own number, computed by the SDK's
  bit-exact port and sent as the trade's limit. Nothing is estimated.
- The chart is the market: bars are the crowd's odds per band, a click draws a
  line, a drag draws a range, and the payout the shape makes at every band is
  drawn over the bars.
- Live prices are display only and come from the Worker; the browser never
  holds an API key. The devnet tables settle on CoinGecko prices posted on
  chain. Their feeds are set in `VITE_FEED_OVERRIDES`.
- The devnet faucet's key ships in the bundle on purpose: the devnet coins
  and mock token are worthless and handing them out is the faucet's job. It
  only mints: the devnet coins' fee and withheld-withdraw authorities belong
  to the deployer. Nothing else secret is ever built in.
- Every coin amount shows its dollar value, from the coin's price on `/coins`
  (the devnet test coins are valued as the real ones).

Deployed by the `stook-street` Worker (`site/`), which serves `dist/` with
the security headers in `public/_headers`, and these data routes, cached at
the edge unless the row says otherwise:

| Route | What | Source |
|---|---|---|
| `/prices` | each coin's anchor price and 24h move | CoinGecko, then Yahoo |
| `/chart?coin=` or `?sym=` | the anchor over the last day | CoinGecko, then Yahoo |
| `/usd`, `/coins` | each coin's dollar price (and 24h move) | CoinGecko with a key, then Jupiter |
| `/pyth?id=` | the live price for one of the app's feeds | CoinGecko for the test tables, Hermes for Pyth feeds |
| `/stats` | the usage count | the ledger |
| `/api/*` | call and collect transactions, not cached | the call-link Worker (`infra/actions`) |
| `/chatter` | the floor's conversations, new every minute | a template grammar on live numbers, plus hourly lines from Workers AI (Llama 3.3 70B, free allowance) that must quote only real numbers; `POST /chatter/refresh` with the tape token runs the hourly job now |

`wrangler.toml` here is only the redirect from the old `app.stooks.xyz` to stookstreet.xyz.
