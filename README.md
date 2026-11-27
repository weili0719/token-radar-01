# token-radar-01

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/weili0719/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/weili0719/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Build the best token launch radar. The program reads the sealed DefiLlama snapshot of every protocol at or above $5M of TVL, ranks every rankable protocol that records no token by what its launch would be worth, and hands in a web dashboard with the board, a detail view for each protocol, and the steps to farm it.

The board ranks 198 protocols: the whole 40-protocol watchlist plus every rankable pre-token protocol below the $50M floor. The radar-2 model scores each one from the snapshot's own figures only:

```
implied = TVL × 0.30 × growth × age × breadth
 growth  = 1 + clamp(change_7d, -50%, +150%) / 100 × 0.60
 age     = 0.70 + min(age_days, 1460) / 1460 × 0.50   (unknown age: 365d)
 breadth = 1 + 0.05 × min(chains − 1, 4)
```

No protocol name is ever special-cased. Protocols whose token already trades are kept apart in a Live token view, shown at the market's own value and never ranked as launches. Every row carries a 7-step farm plan with what each step costs and how long it takes. The dashboard is a static page with no network: sortable and filterable board, detail drawer with the model's factor breakdown, and a model sandbox that re-ranks the board live.

## Run it

```sh
node main.ts --input /input/snapshot.json --output /output
```

`main.ts` (Node 22, standard library only) reads `/input/snapshot.json`, writes `/output/board.json` and `/output/data.js`, copies `dashboard/` and `screenshots/` to `/output`, and writes `/output/dossier.json` with the vendored `vendor/makefun-board.ts` library. Locally:

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input kit/input/snapshot.json
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
