# Pre-registration: epoch 2

Written 2026-12-23, before any epoch 2 trade exists. It replaces the two-strategy version of the same day, whose measured period never started. Each book starts on its own; its start is the `created_at` of its live row in `sim_portfolios`, set by the database.

The rules are fixed first so that the result cannot be explained away or tuned afterwards.

## Question

Does any of these books make money after costs, and more than simply holding BTC?

| Book | Markets | Rules |
|---|---|---|
| `binance_momentum_15m` | 12 core coins plus the most traded others from a fixed list, 40 in total | 15m breakout |
| `bstocks_momentum_15m` | 24 large companies as Binance bStocks, no funds | the same breakout, 15 bps slippage |
| `pullback_15m` (added later on 2026-12-23, before its first trade) | the same 40 coins | first green 15m candle after a dip in an uptrend; costs and exits as the breakout book |
| `solana_whale_copy`, `bnb_whale_copy`, `base_whale_copy`, `eth_whale_copy` | top trending DEX pools of that chain | whale copy, identical except for costs, and a scam check on the last three. All check open trades every 3 minutes and take turns looking for new ones, 12 minutes apart |

Spot only. No futures and no leverage.

## Rules

- Bot code (`supabase/functions/paper-sim`) and thresholds stay frozen: the two breakout books at commit `26dca0d` (their periods began 2026-12-23 13:37 UTC), the four whale books at `fb907b7`, which was live before any of their periods began and leaves the breakout code untouched. The pullback book is frozen at `02d452b`; replaying live data showed that adding it changed no breakout decision. The dashboard may change. A bug that changes trades ends the epoch of the affected books and starts a new one. Parameters are not tuned on epoch 2 data.
- Each book is judged once: at the first moment it has **at least 100 closed trades and at least 60 days**. If it has fewer than 100 trades after 180 days, the verdict is "not enough evidence".
- Looking at the scoreboard earlier is fine. Stopping early because it looks good is not.
- If the database nears 400 MB, export and then remove only wallets unseen for 30 days with fewer than 3 completed round trips, plus lots untouched for 30 days. No other data is removed during the epoch.

## Pass: all four must hold

1. The mean net PnL % per closed trade is above zero with a one-sided t-statistic of at least 2.69 (5% split over seven books, using the stricter two-sided value; it was 2.64 for six, and the stricter bar applies to all).
2. Total return beats BTC over the same dates (`btc_open_usd` and `btc_close_usd` in `sim_equity_daily`).
3. Mean net PnL % is positive in both the first and the second half of the trades.
4. Maximum drawdown stays below 25%.

Anything else is a fail. Trades opened close together move together, also across books, so the t-statistic flatters the result. With seven attempts, the best one will look good by luck alone, so only the bar above counts, not the ranking. A pass justifies a longer paper test, not real money.

## Context

Earlier work in the parent project tested 54 pre-registered signals and none passed. The expected outcome here is a fail.
