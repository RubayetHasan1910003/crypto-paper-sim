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
| `nojump_15m` (added on 2026-12-24, before its first run) | the same 40 coins | the 15m breakout of `binance_momentum_15m` with the same costs and exits, but no coin whose signal candle closes 10% or more above the lowest price of the 24 hours before that candle |
| `costsfirst_15m` (added on 2026-12-24, before its first run) | the same 40 coins | buys, costs and trail of `binance_momentum_15m`; once the highest price is 1% above the entry, the stop is at least 0.1% above the price that covers all costs |
| `takeprofit_15m` (added on 2026-12-24, before its first run) | the same 40 coins | buys, costs and trail of `binance_momentum_15m`, plus a profit target: everything is sold once the price is 1.5 times the trail % above the entry |
| `widestop_15m` (added on 2026-12-25, before its first run) | the same 40 coins | buys, costs and 36h limit of `binance_momentum_15m`, with the trail % doubled (3.6% to 12%) |
| `maxprofit_weekly` (added on 2026-12-25, before its first run) | the same 40 coins | while BTC's last daily close is above its 50-day average: the 4 coins that rose most over the last 30 closed days, a quarter of the account each, rechecked in the first run after Monday 00:00 UTC. Otherwise all cash. No stop |
| `hold_btc` (added on 2026-12-25, before its first run) | BTC only | buys once with the whole account and never sells. A yardstick like `random_15m`, never judged itself |
| `swing_4h` (added on 2026-12-25, before its first run) | the same 40 coins | the pullback rule on 4-hour candles without its volume condition, bought within 30 minutes of the close if the price is within 1.5% of it; a quarter of the account per trade; trail 2.2 ATR between 4% and 10%; at most 14 days |
| `solana_whale_copy`, `bnb_whale_copy`, `base_whale_copy`, `eth_whale_copy` | top trending DEX pools of that chain | whale copy, identical except for costs, and a scam check on the last three. All check open trades every 3 minutes and take turns looking for new ones, 12 minutes apart (since they stopped buying and hold nothing, they only run on their turn) |

Spot only. No futures and no leverage.

## Rules

- Bot code (`supabase/functions/paper-sim`) and thresholds stay frozen: the two breakout books at commit `26dca0d` (their periods began 2026-12-23 13:37 UTC), the four whale books, `trend_daily` and `random_15m` at `f561bfe`, which was live before any of their periods began. The pullback book is frozen at `02d452b`; replaying live data showed that neither this nor the later books changed a breakout or pullback decision. The dashboard may change. A bug that changes trades ends the epoch of the affected books and starts a new one. Parameters are not tuned on epoch 2 data.
- Each book is judged once: at the first moment it has **at least 100 closed trades and at least 60 days**. If it has fewer than 100 trades after 180 days, the verdict is "not enough evidence". `trend_daily`, `maxprofit_weekly` and `swing_4h` trade rarely, so they need 40 trades and 180 days, with a limit of 365 days.
- Looking at the scoreboard earlier is fine. Stopping early because it looks good is not.
- If the database nears 400 MB, export and then remove only wallets unseen for 30 days with fewer than 3 completed round trips, plus lots untouched for 30 days. No other data is removed during the epoch.

- **Stopped early, 2026-12-24: the four whale books.** After 22 closed trades (5 won, -$45.28, of which about -$20 before costs) they stopped buying. They count as failed, not as unfinished, and their losses stay in the record. Trades still open are sold under the old rules. Whale data is still collected; copying again needs a new pre-registration, tested only on trades made after it. They still count when the bar below is split over all books, although fewer now compete.

- **Changed on 2026-12-24, frozen at commit `3a59607`: the exit of `trend_daily`.** Once the highest price is as far above the entry as the stop trails, the stop moves up to 0.1% above the price that covers all costs. The book had closed no trade yet. The idea came from its only open trade (DIA), so DIA does not count: it is left out of the trade count and all averages, and its profit or loss is taken off the total return. A replay over about 2.7 years, on coins that are popular today, showed no harm (776 trades: +1.45% on average against +1.32%, both with an error near 1%), which is no proof of a gain. No other book changed.
- **Added on 2026-12-24: `nojump_15m`.** The idea came from a losing trade (RVN), and a replay of 8 to 23 December then supported it: 162 breakout signals in coins already up 10% averaged -0.56%, the other 279 averaged +0.28%. That history suggested the rule, so it proves nothing; only trades made after the start count. The 10% was fixed before the replay. Frozen at commit `78880f6`. No trial phase: the measured period starts before its first run. The breakout book itself does not change.

- **Added on 2026-12-24: `costsfirst_15m`.** The user's priority is not to turn a small gain into a loss. A replay of about 16 days earned the same as the breakout rule (+$63 against +$66 over all signals) with more winners (69% against 42%), so the expectation is a smoother result, not a larger one. That history proves nothing; only trades made after the start count. Frozen at commit `5e76ec6`. No trial phase.

- **Added on 2026-12-24: `takeprofit_15m`.** The user wants to test selling at a set profit instead of waiting for the price to turn, and accepts a smaller result. The 1.5 is a round guess that was not replayed. A replay of about 16 days with a much closer target ($0.50 on a $75 trade) had lost money (-$17 against +$66, with 71% winners against 42%), so more winners but a smaller result is expected. Only trades made after the start count. If a candle touches both the stop and the target, the stop counts. Frozen at commit `c43ab00`. No trial phase.

- **Added on 2026-12-25 (Bangladesh time, still 24 December in UTC): `widestop_15m`.** The idea came from the first day: 11 of 12 coins sold by the breakout book stood higher hours later, in a market that rose about 6%. That is one rising day and proves nothing. Doubling is a round guess that was not replayed. The loss per losing trade should be about twice as large. Frozen at commit `05c0736`. No trial phase.
- **Added on 2026-12-25 (Bangladesh time, still 24 December in UTC): `maxprofit_weekly`.** The user wants one book that aims for the highest profit and accepts the risk: it can use the whole account and has no stop. The 50 days, 30 days and 4 coins are round guesses that were not replayed. Known before the start: BTC is about 19% below its 50-day average, so the book begins in cash and may stay there for weeks. The filter was not changed because of that. Details: coins that did not rise are not bought; a coin still among the 4 is kept without resizing; a coin it does not hold is skipped if its spread is above 25 bps; it also ranks whenever it holds nothing and the filter allows buying; if any price history fails to load, the check waits for the next run. Time in cash counts as time. Frozen at commit `05c0736`. No trial phase.

- **Added on 2026-12-25: `hold_btc`.** After two days no book had beaten holding BTC, so the user wants holding as a book of its own. That was a rising market and proves nothing: this book earns exactly what BTC does, up or down, less one purchase. It makes no choices that could be right or wrong, so it gets no verdict and the bar of 2.89 does not change. The other books are still compared with BTC over their own dates, not with this book, because it started later. Frozen at commit `fd7519c`; the commit changed no other book.

- **Added on 2026-12-25: `swing_4h`.** The user wants fewer trades that are held for longer. The first two days pointed the same way: the four breakout books had lost about $21, of which about $20 were costs. The pullback rule was chosen while it was ahead (+$17 after 11 trades), which may be luck. Before the start only the number of signals was counted, never their result: with the volume condition of the 15m rule there were 2 in 60 days, and over 20 months it removed three of four signals. Four-hour volume mostly follows the time of day, so the condition was dropped. That leaves about 46 signals a month on coins that are popular today, very unevenly: few or none while the market falls. The 4%, 10%, 30 minutes and 14 days are guesses that were not replayed. It has no control group with the same exits, so it is compared with BTC only. Its open trades count at the moment of judgement, as described below for the slow books. No trial phase. **Changed later the same day, before its first scan and first trade:** 25% of the account per trade instead of 15%, so that it can be fully invested like the BTC it is compared with (gains and losses both grow by two thirds), and a price limit of 1.5% either way instead of the 15m rule's -0.6% to +0.5%. The old limit would have blocked 1.4% of 930 past signals; their results were not looked at. Frozen at commit `2b7ff18`.

## How the numbers are measured

Written on 2026-12-24, before any book was near its verdict, to remove ambiguity.

- **Moment of judgement:** the first run in `sim_runs` after which both minimums are met. Total return is that run's `equity_usd`, open trades included, against $500.
- **BTC:** from the `btc_open_usd` of the book's first day to the `btc_close_usd` of the day of judgement, both in `sim_equity_daily`.
- **Halves:** trades ordered by `closed_at`, then `id`; the first `floor(N / 2)` are the first half.
- **Against `random_15m`:** its trades with both `opened_at` and `closed_at` between the later start of the two books and the moment of judgement, against the judged book's trades in the same window.
- **Open trades of `maxprofit_weekly`, `trend_daily` and `swing_4h`** (added on 2026-12-25 Bangladesh time, before the first trade of the former and before any countable trade of the latter had closed): at the moment of judgement every open trade counts as sold then, at the last closed 1-minute price on Binance less the book's slippage and fee. It enters the average, the t-statistic and the second half like a closed trade. It does not count towards the 40 trades. Reason: these books keep their winners and sell their losers, so closed trades alone would look worse than the book is. The bar of 2.89 did not change. A profit that rests on a few trades is less certain, and the t-statistic is meant to say so.
- **t-statistic:** ordinary one-sample: the mean of `net_pnl_pct` over closed trades, divided by its sample standard deviation over the square root of N.

## Pass: all that apply must hold

1. The mean net PnL % per closed trade is above zero with a one-sided t-statistic of at least 2.91 (raised from 2.73 on 2026-12-24 and 2026-12-25 for the ninth to fourteenth book, before any verdict; 5% split over fourteen books, using the stricter two-sided value; it was lower while there were fewer books, and the stricter bar applies to all).
2. Total return beats BTC over the same dates (`btc_open_usd` and `btc_close_usd` in `sim_equity_daily`).
3. Mean net PnL % is positive in both the first and the second half of the trades.
4. Maximum drawdown stays below 25%.
5. For `binance_momentum_15m` and `pullback_15m`: the mean net PnL % per trade is above that of `random_15m` over the same dates. Added on 2026-12-23, before any trade of these books had closed.
6. For `nojump_15m`, `costsfirst_15m`, `takeprofit_15m` and `widestop_15m`: the mean net PnL % per trade is above that of both `random_15m` and `binance_momentum_15m`, measured the same way.

Anything else is a fail. Trades opened close together move together, also across books, so the t-statistic flatters the result. With fourteen attempts, the best one will look good by luck alone, so only the bar above counts, not the ranking. A pass justifies a longer paper test, not real money.

## Context

Earlier work in the parent project tested 54 pre-registered signals and none passed. The expected outcome here is a fail.
