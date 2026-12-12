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

#### Numbers on 2026-12-11 (a snapshot)

The tables below are a snapshot dated 2026-12-11. For the current count, see
the live page: https://stookstreet.xyz/calibration.

Read from the live ledger's `/calibration` on 2026-12-11 (devnet). 933
settled rounds counted; 70 voided rounds are left out, and 8 more were still
being read. Every counted round's opening odds were pinned exactly from its
own transactions.

| | Rounds | Dates (close) | Middle half: landed / held | Middle 80%: landed / held | Odds of the landing floor | Brier (even odds 0.984) | Skill |
|---|---|---|---|---|---|---|---|
| All | 933 | Sep 23 to Dec 11 | 59.3% (553) / 54.7% | 85.2% (795) / 82.6% | 7.29% | 0.925 | 6.0% |
| Floors (daily) | 161 | Sep 24 to Dec 10 | 64.6% (104) / 54.6% | 87.6% (141) / 82.6% | 7.59% | 0.919 | 6.7% |
| The Cone (15 min) | 771 | Dec 4 to Dec 11 | 58.1% (448) / 54.7% | 84.7% (653) / 82.6% | 7.22% | 0.927 | 5.8% |
| Hourly | 1 | Sep 23 | too few | | | | |

Even odds give the landing floor 1.56%.

All rounds, by the opening odds of a floor:

| Opening odds | Floors | Average odds | Landings expected | Landed |
|---|---|---|---|---|
| 0-2% | 46,732 | 0.16% | 75.2 | 86 (0.18%) |
| 2-5% | 3,728 | 3.26% | 121.7 | 92 (2.47%) |
| 5-10% | 8,986 | 7.85% | 705.7 | 735 (8.18%) |
| 10-20% | 264 | 11.38% | 30.0 | 20 (7.58%) |
| 20%+ | 2 | 21.40% | 0.4 | 0 |

By game and price (middle half landed / held):

- The Cone, ZEC: 285 rounds, 52.6% / 54.6%. NVDAx: 67, 64.2% / 55.0%. WIF: 52, 46.2% / 54.9%.
- The Cone, earlier rounds in test tokens no longer listed: 367, 62.9% / 54.6%.
- Floors, ETH: 26 rounds, 65.4% / 54.5%. BTC: 25, 76.0% / 54.8%. SOL: 25, 64.0% / 54.7%. DOGE: 16, 75.0% / 54.6%. Earlier rounds in unlisted test tokens: 58, 56.9% / 54.6%. ZEC, NVDAx and WIF have 2 to 5 daily rounds each: too few.

What this says:

- Floors' opening odds are too wide: 104 of 161 closes landed in the middle half that held 55%. That gap is about 2.6 standard errors. The daily bell gives the far floors more odds than the closes earned. It is the next thing to tune.
- The Cone's opening odds are a little wide overall (58% in a middle half that held 55%) and close to right on ZEC, its largest table (53% / 55%). NVDAx and WIF have too few rounds to say.
- Both beat even odds clearly: the landing floor had opened at 7.3% on average, against 1.6% for even odds.

Limits: The Cone's four rounds overlap in time, so neighboring rounds are not independent. Floors in one round are not independent either. The dates are short for The Cone (8 days). These numbers will change as rounds settle; the page shows the live count.
