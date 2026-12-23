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
| `trend_daily` (added later on 2026-12-23, before its first trade) | the same 40 coins | daily close above the 20-day high, wide trailing stop |
| `random_15m` (added with it) | the same 40 coins | a lottery with the breakout book's exits: the control group, never judged itself |
| `solana_whale_copy`, `bnb_whale_copy`, `base_whale_copy`, `eth_whale_copy` | top trending DEX pools of that chain | whale copy, identical except for costs, and a scam check on the last three. All check open trades every 3 minutes and take turns looking for new ones, 12 minutes apart |

Spot only. No futures and no leverage.

## Rules

- Bot code (`supabase/functions/paper-sim`) and thresholds stay frozen: the two breakout books at commit `26dca0d` (their periods began 2026-12-23 13:37 UTC), the four whale books, `trend_daily` and `random_15m` at `f561bfe`, which was live before any of their periods began. The pullback book is frozen at `02d452b`; replaying live data showed that neither this nor the later books changed a breakout or pullback decision. The dashboard may change. A bug that changes trades ends the epoch of the affected books and starts a new one. Parameters are not tuned on epoch 2 data.
- Each book is judged once: at the first moment it has **at least 100 closed trades and at least 60 days**. If it has fewer than 100 trades after 180 days, the verdict is "not enough evidence". `trend_daily` trades rarely, so it needs 40 trades and 180 days, with a limit of 365 days.
- Looking at the scoreboard earlier is fine. Stopping early because it looks good is not.
- If the database nears 400 MB, export and then remove only wallets unseen for 30 days with fewer than 3 completed round trips, plus lots untouched for 30 days. No other data is removed during the epoch.

## Pass: all that apply must hold

1. The mean net PnL % per closed trade is above zero with a one-sided t-statistic of at least 2.73 (5% split over eight books, using the stricter two-sided value; it was lower while there were fewer books, and the stricter bar applies to all).
2. Total return beats BTC over the same dates (`btc_open_usd` and `btc_close_usd` in `sim_equity_daily`).
3. Mean net PnL % is positive in both the first and the second half of the trades.
4. Maximum drawdown stays below 25%.
5. For `binance_momentum_15m` and `pullback_15m`: the mean net PnL % per trade is above that of `random_15m` over the same dates. Added on 2026-12-23, before any trade of these books had closed.

Anything else is a fail. Trades opened close together move together, also across books, so the t-statistic flatters the result. With eight attempts, the best one will look good by luck alone, so only the bar above counts, not the ranking. A pass justifies a longer paper test, not real money.

## Context

Earlier work in the parent project tested 54 pre-registered signals and none passed. The expected outcome here is a fail.
