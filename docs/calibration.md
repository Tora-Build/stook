### Are the opening odds right?

Every round opens with odds on each of its 64 floors and settles on one floor. If the odds are right, floors opened at about 5% catch the close about 5% of the time. The ledger counts this over every settled round. The site shows it at `/calibration` (data: `/calibration.json`, the ledger's `/calibration`).

#### Where the opening odds come from

`ladder_open` sets the odds to `prior(var_bands_e9 · 1e9)`: a bell whose width comes from the series' volatility at the open. It also sets the depth `b = liquidity_for_deposit(bell, deposits)`. The program keeps no other opening curve: `init_round` stores a flat placeholder, and every deposit made before the open is booked at the open's odds.

Most rounds are closed soon after they settle, so their accounts are gone. The LadderOpened event carries `b` but not the width. So the ledger (`infra/ledger/src/opening.mjs`) reads each settled round's own transactions up to its open:

1. the deposits made before the open: LadderCreated's `seed`, a house's HouseStarted `amount`, and each LadderLpJoined made while seeding (`b = 0` in the event);
2. `b` from LadderOpened.

Then it searches for the width whose bell gives back that `b` exactly, with the SDK's bit-exact `prior` and `liquidityForDeposit`. Only an exact match counts. A round with no exact match is left out, with the reason (for example a round funded under the earlier rule, where depth was bought while seeding). Nothing is guessed.

#### What is counted

For each settled round, `p` = the 64 opening odds, `k` = the floor it settled on. Voided rounds count for nothing.

- **Buckets.** Every floor of every round goes into a bucket by its opening odds: 0-2%, 2-5%, 5-10%, 10-20%, 20% and up. For each bucket: the number of floors, their average odds, and how many caught the close. Right odds put each dot on the diagonal: average odds = share that caught the close.
- **Brier score.** The mean over rounds of Σ (pᵢ − hitᵢ)² over the 64 floors. 0 is perfect. Even odds (1/64 each) score 63/64² + (63/64)² = 0.984375. Skill = 1 − Brier / 0.984375.
- **Odds of the landing floor.** The average opening odds of the floor the close landed on. Even odds give 1/64 = 1.56%.
- **Central ranges.** The smallest run of whole floors around the middle that holds at least 50% (80%) of the odds. Whole floors hold a little more than 50% (80%), so the page compares the share of closes inside with the average share the range held.

Groups: all rounds, each game (Floors: daily series; The Cone: 15-minute series; hourly series apart), and each game and price feed. A group under 30 rounds is marked thin.

#### Current numbers

Computed on 2026-12-10 from devnet, read only, with the ledger's own code (`opening.mjs`, `calibration.mjs`). The list of finished rounds came from the live ledger (the site's `/days` and `/lines`); each round's opening came from its transactions on chain. All 377 settled rounds were pinned exactly: one width each gave back the opening depth to the last unit, and none failed. 20 voided rounds are left out.

| | Rounds | Dates (close) | Middle half: landed / held | Middle 80%: landed / held | Odds of the landing floor | Brier (even odds 0.984) | Skill |
|---|---|---|---|---|---|---|---|
| All | 377 | Sep 23 to Dec 10 | 57.6% (217) / 54.7% | 83.3% (314) / 82.6% | 7.23% | 0.927 | 5.8% |
| Floors (daily) | 100 | Sep 24 to Dec 9 | 69.0% (69) / 54.6% | 88.0% (88) / 82.6% | 7.75% | 0.916 | 7.0% |
| The Cone (15 min) | 276 | Dec 4 to Dec 10 | 53.3% (147) / 54.7% | 81.5% (225) / 82.6% | 7.01% | 0.932 | 5.4% |
| Hourly | 1 | Sep 23 | too few | | | | |

Even odds give the landing floor 1.56%.

All rounds, by the opening odds of a floor:

| Opening odds | Floors | Average odds | Landings expected | Landed |
|---|---|---|---|---|
| 0-2% | 18,904 | 0.16% | 30.2 | 42 (0.22%) |
| 2-5% | 1,502 | 3.27% | 49.1 | 37 (2.46%) |
| 5-10% | 3,596 | 7.86% | 282.6 | 287 (7.98%) |
| 10-20% | 124 | 11.83% | 14.7 | 11 (8.87%) |
| 20%+ | 2 | 21.40% | 0.4 | 0 |

By game and price (middle half landed / held):

- The Cone, ZEC: 225 rounds, 52.4% / 54.6%; middle 80% 81.8% / 82.6%.
- The Cone, NVDAx: 51 rounds, 56.9% / 55.2%; middle 80% 80.4% / 82.8%.
- Floors, ETH: 26 rounds, 65.4% / 54.5%. BTC: 25, 76.0% / 54.8%. SOL: 25, 64.0% / 54.7%. DOGE: 16, 75.0% / 54.6%. Four newer feeds have 1 to 4 rounds each: too few. (ETH, BTC, SOL and DOGE are the earlier Pyth feeds; their rounds read exactly, so none are left out.)

What this says:

- The Cone's opening odds are close to right: 53% of closes in the middle half that held 55%, 82% in the middle 80% that held 83%.
- Floors' opening odds are too wide: 69 of 100 closes landed in the middle half that held 55%. With 100 rounds that gap is about three standard errors, so it is unlikely to be chance. Each Floors coin shows it (64% to 76%). The daily bell gives the far floors more odds than the closes earned.
- Both beat even odds clearly: the landing floor had opened at 7.2% on average, against 1.6% for even odds.

Limits: The Cone's four rounds overlap in time, so neighboring rounds are not independent. Floors in one round are not independent either. The dates are short for The Cone (6 days). These numbers will change as rounds settle; the page shows the live count.
