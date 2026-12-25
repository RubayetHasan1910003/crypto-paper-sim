# Crypto Paper Simulator

Paper trading only: no real orders, no wallets, no exchange keys, no futures. It measures whether a few ideas survive realistic costs. It does not assume that they do.

## Strategies

Sixteen separate $500 books, so each result can be read on its own. Each puts at most 15% of equity into a trade (`maxprofit_weekly` and `swing_4h`: 25%, `hold_btc`: all of it) and holds at most 4 trades.

**Breakouts** (`binance.ts`, lists in `universe.ts`). Buys volume-backed breakouts on closed 15m candles. Exits on an upward-only ATR trailing stop or after 36h. Costs: live spread and `0.10%` fee, plus slippage.

- `binance_momentum_15m`: 40 coins, the 12 core ones and the most traded others from an allowlist. `5 bps` slippage per side.
- `bstocks_momentum_15m`: 24 large companies as Binance bStocks (tokenized shares). `15 bps`, because they trade less.

- `nojump_15m`: the same as `binance_momentum_15m`, but it skips coins already 10% or more above their 24-hour low. The pair shows what that one rule is worth.
- `costsfirst_15m`: buys the same as `binance_momentum_15m`, but once a coin is up 1% its stop is at least where a sale covers all costs (`lockCosts`).
- `takeprofit_15m`: buys the same as `binance_momentum_15m`, but sells everything at a profit target 1.5 times as far away as the stop.
- `widestop_15m`: buys the same as `binance_momentum_15m`, but its stop is twice as far away.

**Pullback** (`binance.ts`): `pullback_15m` scans the same 40 coins with the same costs and exits, but buys the first green 15m candle after a dip in an uptrend: EMA25 above EMA99, a fall of at least 1.5 ATR from the 5-hour high down to EMA25 without breaking EMA99, then a green candle of at least half an ATR on 1.2x volume that is still below that high.

**4-hour pullback** (`binance.ts`): `swing_4h` is the pullback rule on 4-hour candles, without the volume condition. It scans in the 30 minutes after each 4-hour close, skips a coin that has moved more than 1.5% since, trails 2.2 ATR behind (4% to 10%) and holds for at most 14 days.

**Daily trend** (`binance.ts`): `trend_daily` looks once a day, just after 00:00 UTC, for a daily close above the highest price of the 20 days before it. It trails three daily ATRs behind (8% to 25%) and may hold for 60 days. Once the price has risen by as much as the trail, the stop moves up to 0.1% above the price that covers all costs (`lockCosts`).

**Max profit** (`rotation.ts`): `maxprofit_weekly` splits the whole account over the 4 of the 40 coins that rose most in 30 days, and rechecks them every Monday (UTC). It only holds coins while BTC's last daily close is above its 50-day average, and has no stop (stored as a stop at zero).

**Buy and hold** (`hold.ts`): `hold_btc` buys BTC with the whole account in its first run and never sells. It has no stop. A run without a BTC price fails and changes nothing.

**Control group** (`binance.ts`): `random_15m` buys the same 40 coins by lottery, about as often as the breakout rule fires, with the breakout book's costs and exits. It is a yardstick, not a strategy.

**Whale copy, stopped** (`dex.ts`, per-chain settings in `chains.ts`): since 2026-12-24 these books buy nothing (`WHALE_BUYING`), because copying lost money. They sell what they still hold and keep recording whales. The rules they traded by: `solana_whale_copy`, `bnb_whale_copy`, `base_whale_copy`, `eth_whale_copy`. Copies clusters of `$1,500+` whale buys, or a single proven whale (then: 3+ completed round trips; now: 5+ wins, no more losses than wins, a net profit and $10,000+ bought). Wallets with a negative trust score are never copied. Exits at `+80%`, on a `14%` trailing stop, on a confirmed liquidity drain, when a copied whale has sold half of what it bought in the signal, or after 24h. Costs: spread, size-based price impact, `35 bps` slippage per side and the swap fee. Pools costing more than `3.5%` for a round trip are skipped.

- Solana fees: PumpSwap's official market-cap tiers (custom pairs `0.30%`), Raydium `0.25%`, other DEXes assumed `0.30%`.
- BNB Chain, Base and Ethereum fees: read from the pool name, else `0.30%` for v2 pools and `1%` for unknown ones, plus an assumed network fee ($0.05, $0.05 and $0.30 per swap). Before buying, GoPlus must confirm that the token can be sold and takes at most `1%` per transfer.

## How a run works

`pg_cron` calls the Edge Function `supabase/functions/paper-sim` with a list of strategies. The jobs run every 3 minutes. GeckoTerminal, the source of all whale trades, limits calls per minute, so the four whale books check their open trades on every run but take turns looking for new ones (`isScanTurn`): each chain scans every 12 minutes. A scan reads the trades of 3 pools, one fewer per open trade and at least 1. The jobs start in different minutes: when all four shared one, a scan throttled the whale watch of the others, which matters more.

Each strategy then:

1. takes a lease (`sim_acquire_lease`), so overlapping runs are skipped;
2. makes every decision in memory;
3. saves everything in one transaction (`sim_commit_cycle`), which refuses to commit if cash does not balance or more than 4 trades are open.

A failed run changes no trades. It is logged in `sim_runs` with `status = 'error'`.

The Python package in `src/paper_sim` is an in-memory dry run and cannot write to the live database. It does not have the bStocks or the other chains, the per-token whale lots, the DEX fee tiers, the round-trip cost limit or the re-entry guard, so its Solana signals can differ from production.

## Dashboard

`docs/index.html` is served by GitHub Pages. It reads from the `dashboard` Edge Function, which checks a private view key (Vault secret `paper_sim_dashboard_key`) and can only read (`007_dashboard.sql` for the overview, `009_dashboard_tables.sql` for the table tabs). The key travels in the link after `#`, so it is never sent to GitHub. To revoke a leaked link, change the secret:

```sql
select vault.update_secret((select id from vault.secrets where name = 'paper_sim_dashboard_key'),
  replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''));
```

## News diary

The `news` Edge Function runs every 5 minutes, separate from the bot. It stores headlines from Cointelegraph, Decrypt and Binance announcements, the coins they name, and the coin's and Bitcoin's price at publication, when we first saw it, and 1 and 24 hours after that (`014_news.sql`). **No trading code reads these tables.** Coins and types come from word matching without an AI model, so expect mistakes. Binance's announcement feed is undocumented and may stop working; `sim_news_sources` shows when each source last answered. Any trading rule based on this needs its own pre-registration and data collected after it.

```sql
select cron.schedule('paper-sim-news', '4-59/5 * * * *', 'select private.trigger_news_edge()');
```

## Tests

```bash
node --test tests/edge/*.test.ts
PYTHONPATH=src python -m unittest discover -s tests -v
PYTHONPATH=src python -m paper_sim
```

CI also type-checks the function with Deno and runs `tests/sql/atomic_cycles_test.sql` on Postgres 17.

## Operations

Live: migrations 001 to 004 and 006 to 023 (005 was withdrawn), and the bot function from commit `2b7ff18` (the Binance books are unchanged since `f561bfe`). 004 onwards were run as plain SQL, so they are missing from Supabase's migration list; running 021 and 023 again is harmless, but do not rerun 004 to 020 or 022 after them, because they would restore older functions. All three functions are deployed with JWT verification off (see `supabase/config.toml`).

The schedule (the old `paper-sim-every-3m` job is gone):

```sql
select cron.schedule('paper-sim-binance', '*/3 * * * *', $$select private.trigger_paper_sim_edge(array['binance_momentum_15m', 'nojump_15m', 'costsfirst_15m', 'takeprofit_15m', 'widestop_15m', 'bstocks_momentum_15m', 'pullback_15m'])$$);
select cron.schedule('paper-sim-binance-2', '1-59/3 * * * *', $$select private.trigger_paper_sim_edge(array['trend_daily', 'random_15m', 'maxprofit_weekly', 'hold_btc', 'swing_4h'])$$);
select cron.schedule('paper-sim-solana', '1-59/12 * * * *', $$select private.trigger_paper_sim_edge(array['solana_whale_copy'])$$);
select cron.schedule('paper-sim-bnb', '4-59/12 * * * *', $$select private.trigger_paper_sim_edge(array['bnb_whale_copy'])$$);
select cron.schedule('paper-sim-base', '7-59/12 * * * *', $$select private.trigger_paper_sim_edge(array['base_whale_copy'])$$);
select cron.schedule('paper-sim-eth', '10-59/12 * * * *', $$select private.trigger_paper_sim_edge(array['eth_whale_copy'])$$);
select cron.schedule('paper-sim-prune-cron-log', '23 3 * * *', $$delete from cron.job_run_details where start_time < now() - interval '7 days'$$);
```

The whale jobs only collect data now. Their minutes matter: a chain looks at new trades only in its own 3 minutes out of every 12 (`isScanTurn` in `dex.ts`), so a plain `*/12` would silence three of the four. If they ever buy again, put them back on every 3 minutes, because open trades need it. The last job clears only the scheduler's own log.

**Measured period.** All books that still trade have started, and 016 removed the job that did it. It checked every minute and starts each book on its own, once that book has no open trade, its last 20 runs of the current bot version had no error, and (whale books) the whale watch has worked in 20 runs that held a trade and at most 2 of the last 10 scans were incomplete. It archives the old book under `<strategy>__epoch1` and its whale data in the `private` schema, opens a fresh $500 portfolio, and removes itself after the last book:

```sql
select cron.schedule('paper-sim-start-epoch', '* * * * *', 'select private.sim_start_ready_books(''<time the bot went live>'', ''<time the whale books last changed>'')');
```

**No result is deleted.** The free plan allows 500 MB and then turns read-only, which stops the bot. On 2026-12-24 the database held 24 MB; the books add about 1.7 MB a day to `sim_runs` (600 MB a year), and the whale tables a few MB a day. The dashboard shows the size and warns from 400 MB. Then follow `supabase/maintenance/prune_whales.sql`, which applies the rule in `PREREGISTRATION.md` and is never scheduled.

**Health check:**

```sql
select strategy_key, count(*) as runs,
  count(*) filter (where status = 'error') as errors,
  count(*) filter (where summary like '%WARN whale watch%') as blind_exits,
  count(*) filter (where summary like '%WARN%') as warnings
from public.sim_runs where ran_at > now() - interval '1 hour' group by 1;
```

To roll back the bot, first unschedule the BNB, Base and Ethereum jobs and move their rows out of `sim_whale_wallets` and `sim_whale_lots`: older versions do not know about chains and would book those whales as Solana losses. Then redeploy the function from commit `9188ca9`.

## Known limits

- Whale-copy exits see one price every 3 minutes, so a spike or dip in between is missed.
- Assumed network fees are fixed. A gas spike on Ethereum would cost more than is charged here.
- Concentrated pools (v3, v4) are priced like classic ones, which is only an approximation of their price impact.
- bStocks trade around the clock but thinly at weekends. A stock split would look like a price crash. Whether they may be bought depends on the country.
- The coin list is fixed. Coins listed after 2026-12-23 are not scanned.
- Copied buys can be up to 20 minutes old. `signal_age_sec` and `price_vs_whale_pct` are stored with each trade to measure what that delay costs.
- For coins not paired with SOL or USDC, the extra swap into the pairing token is not charged.
- GeckoTerminal returns at most 300 trades per pool and rate-limits. When whale trades cannot be read, the run summary says `WARN whale watch`.
- Open whale bags that lose half their value, or are under water after 24h, count as losses. Paper gains are not counted as wins. A token that providers stop listing for 48h counts as a total loss. This is deliberately pessimistic.
- Whale trades under $500 are not tracked.
- A pool drained to exactly zero reports no price, so the trade is written off after 6 hours at an 82.5% loss instead of being closed at once.
