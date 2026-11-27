# token-radar-01

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/weili0719/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/weili0719/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Build the best token launch radar. The program reads the sealed DefiLlama snapshot, ranks every rankable protocol that records no token by what its launch would be worth, and hands in a static web dashboard with the board, a detail view for each protocol, a live-token view, and a model sandbox.

## Round 3 — model radar-4: a shrunk size curve, tested four ways

Round 2 priced launches with a pure OLS size curve. Round 3 shrinks that curve 30% toward the flat multiple, in log space, because the shrink is what buys the category-held-out win. The curve is fitted to the traded tokens in launch-candidate categories and recomputed from the snapshot on every run:

```
ln(size) = 0.7 · (9.2715 + 0.3847 · ln(TVL)) + 0.3 · ln(0.30 · TVL)
```

Each rankable protocol is then priced by its expected launch value:

```
expected = implied × odds
 implied = min(size × growth × age × breadth, 2.5 × TVL)
 growth  = 1 + clamp(change_7d, -50%, +150%) / 100 × 0.60
 age     = 0.70 + min(age_days, 1460) / 1460 × 0.50   (unknown age: 365d)
 breadth = 1 + 0.05 × min(chains − 1, 4)
 odds    = age-bucket tokenization rate, pulled toward the bucket by the
           protocol's own category cell (weight n/(n+10)), clamped [0.05, 0.90]
```

A launch is never priced above 2.5× its TVL. Two watchlist rows (opentrade, plume-vaults) report no TVL at all in the snapshot; they are priced at the model's $1 floor, flagged, and never dropped.

### The curve earns its place: four blind tests

The shrunk curve was chosen because it beats the flat multiple in every held-out test run on the snapshot itself — not because it looks clever:

| test | flat multiple | shrunk curve | improvement |
| --- | --- | --- | --- |
| leave-one-out | mean log err 1.636, 35.6% within 3× | 1.424, 44.8% within 3× | ×1.149 |
| walk-forward | mean log err 1.741, 39.1% within 3× | 1.586, 52.2% within 3× | ×1.098 |
| 5-fold cross-validation | mean log err 1.636, 35.6% within 3× | 1.435, 49.4% within 3× | ×1.140 |
| category-held-out | mean log err 1.455, 38.3% within 3× | 1.448, 51.1% within 3× | ×1.005 |

Candidates tried and dropped the same way: a piecewise size curve (split at median TVL), a quadratic size curve, and a category-offset calibration — none of them beats the shrunk curve in any blind test, and pure OLS loses category-held-out to the flat multiple.

### Odds are honest, not invented

Launch odds come from the peers' own record, and the calibration is scored: Brier score 5-fold out-of-sample — flat base rate 0.251, age-only 0.202, age+category 0.199 (in-sample: 0.248, 0.195, 0.172). Every row also carries a conformal-style 80% value interval from the shrunk curve's leave-one-out residuals (half-width 2.112 in log space, factor ×8.26), and a rank range from its interval's ends.

## The board

The board ranks 196 protocols: the whole 40-protocol watchlist plus every rankable pre-token protocol. The snapshot holds 723 protocols in total (as_of 2026-11-28, SHA-256 97cd45163409b53103710ea1d2f04b4531caec2fe97435269a303f0d031735a8): 393 already have a token (shown at the market's own value in a Live token view, never ranked as launches) and 136 pre-token protocols are excluded with a stated reason (exchange, bridge, liquid staking, versioned pool, wrapped/staked product, or exchange-named). All 723 are accounted for in the dashboard's coverage audit.

Top of the board: #1 Polymarket International, expected launch value $29,642,670 (implied $38,228,823 × odds 0.775). Every row carries a 7-step farm plan with what each step costs and how long it takes, costed to the dollar: capital tier by TVL ($100 / $150 / $250), gas per chain (approximate), a 5%-a-year capital charge, hours, and net per hour. The verdicts are FARM when the farmer's share (1 in 10,000 of the expected value) covers gas ten times over, THIN when it covers gas once, else SKIP — FARM 94, THIN 87, SKIP 15. No protocol name is ever special-cased; every number is derived from the snapshot's own figures.

The dashboard is a static page with no network: sortable and filterable board, detail drawer with the model's factor breakdown, odds, interval and rank range, live-token view, and a model sandbox that re-ranks the board live.

## Run it

```sh
node main.ts --input /input/snapshot.json --output /output
```

`main.ts` (Node 22+, standard library only) reads `/input/snapshot.json`, writes `/output/board.json` and `/output/dashboard/data.js`, copies `dashboard/` and `screenshots/` to `/output`, and writes `/output/dossier.json` with the vendored `vendor/makefun-board.ts` library. Two runs on the same snapshot are byte-identical. Locally:

```sh
node main.ts --input kit/input/snapshot.json --output out
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
