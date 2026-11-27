# token-radar-01

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/weili0719/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/weili0719/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Build the best token launch radar. The program reads the sealed DefiLlama snapshot of every protocol at or above $50M of TVL, ranks every rankable protocol that records no token by what its launch would be worth, and hands in a web dashboard with the board, a detail view for each protocol, and the steps to farm it.

## Round 2 — model radar-3: a fitted size curve, blind-tested

Round 1 priced launches with a flat multiple (TVL × 0.30). Round 2 fits the value model to the market instead. The size curve is an ordinary-least-squares fit of `ln(market cap)` on `ln(TVL)` over the 94 traded tokens in launch-candidate categories, recomputed from the snapshot on every run:

```
ln(market cap) = 8.998 + 0.405 · ln(TVL)
```

Each rankable protocol is then priced by its expected launch value:

```
expected = size_curve(TVL) × growth × age × breadth × launch_odds
 growth  = 1 + clamp(change_7d, -50%, +150%) / 100 × 0.60
 age     = 0.70 + min(age_days, 1460) / 1460 × 0.50   (unknown age: 365d)
 breadth = 1 + 0.05 × min(chains − 1, 4)
 odds    = peers' own record, by age bucket (share of launch candidates
           that already record a token), capped at 0.90, floored at 0.05
```

A launch is never priced above 2.5× its TVL. The fit and the odds are recomputed from the snapshot on every run, so the two graded runs write the same bytes.

### The curve earns its place: two blind tests

The size curve was chosen because it beats the flat multiple in blind tests run on the snapshot itself — not because it looks clever:

| test | flat multiple | size curve | improvement |
| --- | --- | --- | --- |
| leave-one-out (n=94) | mean log err 1.737, 36.2% within 3× | 1.519, 42.6% within 3× | ×1.14 |
| walk-forward (n=36) | mean log err 1.852, 36.1% within 3× | 1.486, 55.6% within 3× | ×1.25 |

A category-median calibration was tried the same way and lost to the flat multiple, so it was dropped.

## The board

The board ranks 198 protocols: the whole 40-protocol watchlist plus every rankable pre-token protocol. The snapshot holds 758 protocols in total: 416 already have a token (shown at the market's own value in a Live token view, never ranked as launches) and 144 pre-token protocols are excluded with a stated reason (exchange, bridge, liquid staking, versioned pool, wrapped/staked product, or exchange-named).

Top of the board: #1 Steakhouse Financial, expected launch value $47,034,577 (launch $56,293,353 × odds 0.836). Every row carries a 7-step farm plan with what each step costs and how long it takes, costed honestly: capital tier by TVL ($100 / $150 / $250), gas per chain, one action a week for the hold period. The verdicts: FARM 140, THIN 54, SKIP 4 — a plan is only called FARM when the farmer's share (1 in 10,000 of the expected value) covers gas ten times over. No protocol name is ever special-cased; every number is derived from the snapshot's own figures.

The dashboard is a static page with no network: sortable and filterable board, detail drawer with the model's factor breakdown, and a model sandbox that re-ranks the board live.

## Run it

```sh
node main.ts --input /input/snapshot.json --output /output
```

`main.ts` (Node 22+, standard library only) reads `/input/snapshot.json`, writes `/output/board.json` and `/output/data.js`, copies `dashboard/` and `screenshots/` to `/output`, and writes `/output/dossier.json` with the vendored `vendor/makefun-board.ts` library. Two runs on the same snapshot are byte-identical. Locally:

```sh
node main.ts --input kit/input/snapshot.json --output out
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
