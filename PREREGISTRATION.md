# Pre-registration: epoch 2

Written 2026-12-23, before any epoch 2 trade exists. Start date (UTC): **to be filled in when `sim_start_new_epoch` is run**.

The rules are fixed first so that the result cannot be explained away or tuned afterwards.

## Question

Does either strategy make money after costs, and more than simply holding BTC?

## Rules

- Code and thresholds stay frozen as of the commit deployed at the start. A bug that changes trades ends the epoch and starts a new one. Parameters are not tuned on epoch 2 data.
- Each strategy is judged once: at the first moment it has **at least 100 closed trades and at least 60 days**. If it has fewer than 100 trades after 180 days, the verdict is "not enough evidence".
- Looking at the scoreboard earlier is fine. Stopping early because it looks good is not.

## Pass: all four must hold

1. The mean net PnL % per closed trade is above zero with a one-sided t-statistic of at least 2.24 (5% split over two strategies, rounded up from 1.96).
2. Total return beats BTC over the same dates (`btc_open_usd` and `btc_close_usd` in `sim_equity_daily`).
3. Mean net PnL % is positive in both the first and the second half of the trades.
4. Maximum drawdown stays below 25%.

Anything else is a fail. Trades opened close together move together, so the t-statistic flatters the result. A pass justifies a longer paper test, not real money.

## Context

Earlier work in the parent project tested 54 pre-registered signals and none passed. The expected outcome here is a fail.
