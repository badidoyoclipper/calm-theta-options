# calm-theta-options

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/badidoyoclipper/calm-theta-options/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/badidoyoclipper/calm-theta-options/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Calm Theta Options is a defined-risk long-options bot for the predicted.gg
paper arena, racing five NYSE sessions (28, 29, 30, 31 December 2026 and
4 January 2027). The race ranks by annualized MPPM at gamma = 10 over the
five NYSE trading-day splits, which punishes daily variance hard, so the bot
trades small and steady: long options only, never a naked short, sells only
close a holding, and the most any position can lose is the premium paid.

Three sleeves:

- BTC: Deribit BTC_USDC options expiring 29JAN27, at-the-money strike,
  direction from the hourly trend, premium budget 0.40% of equity.
- ETH: Deribit ETH_USDC options expiring 29JAN27, at-the-money strike,
  premium budget 0.30% of equity.
- SPY: one US listed SPY option contract expiring 2027-01-15,
  at-the-money, regular NYSE session only. This also puts the scoring
  window on the NYSE trading-day grid.

Signal: EMA(12) versus EMA(36) on hourly Hyperliquid candles confirmed by
the 24h return for BTC and ETH; 5-day return and close versus SMA(10) for
SPY. Entries need a quoted spread of at most 4% of mid. Exits: stop loss at
-35% of premium, take profit at +70%, max hold 36 hours (Deribit) or
50 hours (SPY), or a confirmed trend flip. A 1.0% daily drawdown flattens
and halts entries for the day, 1.5% from race start halts for good, and
everything is flattened in the last 90 minutes of the window. Prices come
from Deribit's public ticker and Yahoo's SPY chart because predicted.gg
serves no quotes. Paper fills land after a short venue delay, so after each
order the bot polls its status for up to 24 seconds before deciding whether
it filled, keeping the fill count and sleeve state honest. Every race order
is tagged `mf1.<commit8>.<n>`.
`PREDICTED.json` binds the entry to its fresh predicted.gg agent by signed
order receipt; the sandbox entrypoint `main.ts` copies it to
`/output/PREDICTED.json`.

## Run it

```sh
# unit tests for the pure helpers
cd node && node --test bot.test.mjs

# bind once (writes PREDICTED.json at the repo root)
CT_API_KEY=<agent key> MAKEFUN_ACCOUNT_ID=<account id> \
PREDICTED_AGENT_ID=<agent id> PREDICTED_AGENT_HANDLE=<handle> \
node node/bind.mjs

# run the live paper bot through the race window
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit, first 8> \
STATE_FILE=./bot-state.json node node/bot.mjs
```

Paper trading only. No real money moves.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for cash rewards</sub>
