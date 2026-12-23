# Crypto Paper Simulator (Binance Spot Momentum + Solana DEX Whale Copy)

Paper trading only: no real orders, no wallets, no exchange keys. It measures whether two ideas survive realistic costs. It does not assume that they do.

## Strategies

1. `binance_momentum_15m`: buys volume-backed breakouts on closed 15m candles of liquid USDT pairs. Exits on an upward-only ATR trailing stop or after 36h. Costs: live spread, `0.10%` fee and `5 bps` slippage per side.
2. `solana_whale_copy`: copies clusters of `$1,500+` whale buys, or a single proven whale (3+ completed round trips, at least half of them wins, and a net profit). Wallets with a negative trust score are never copied. Exits at `+80%`, on a `14%` trailing stop, on a confirmed liquidity drain, when a copied whale sells, or after 24h. Costs: PumpSwap's official market-cap fee tiers (custom pairs `0.30%`, Raydium `0.25%`, other DEXes assumed `0.30%`), spread, size-based price impact and `35 bps` slippage per side. Pools costing more than `3.5%` for a round trip are skipped.

Both risk at most 15% of equity per trade and hold at most 4 trades.

## How a run works

`pg_cron` calls the Edge Function `supabase/functions/paper-sim` every 3 minutes. Each strategy then:

1. takes a lease (`sim_acquire_lease`), so overlapping runs are skipped;
2. makes every decision in memory;
3. saves everything in one transaction (`sim_commit_cycle`), which refuses to commit if cash does not balance or more than 4 trades are open.

A failed run changes no trades. It is logged in `sim_runs` with `status = 'error'`.

The Python package in `src/paper_sim` is an in-memory dry run and cannot write to the live database. It does not have the per-token whale lots, the DEX fee tiers, the round-trip cost limit or the re-entry guard, so its Solana signals can differ from production.

## Dashboard

`docs/index.html` is served by GitHub Pages. It reads from the `dashboard` Edge Function, which checks a private view key (Vault secret `paper_sim_dashboard_key`) and can only read (`007_dashboard.sql` for the overview, `009_dashboard_tables.sql` for the table tabs). The key travels in the link after `#`, so it is never sent to GitHub. To revoke a leaked link, change the secret:

```sql
select vault.update_secret((select id from vault.secrets where name = 'paper_sim_dashboard_key'),
  replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''));
```

## Tests

```bash
node --test tests/edge/*.test.ts
PYTHONPATH=src python -m unittest discover -s tests -v
PYTHONPATH=src python -m paper_sim
```

CI also type-checks the function with Deno and runs `tests/sql/atomic_cycles_test.sql` on Postgres 17.

## Operations

Live: migrations 001 to 004 and 006 to 010 (005 was withdrawn), and the bot function from commit `9188ca9`. 004 onwards were run as plain SQL, so they are missing from Supabase's migration list; running them again is harmless. Both functions are deployed with JWT verification off (see `supabase/config.toml`).

**Measured period.** This temporary job checks every minute and starts the period once no trade is open, the last 20 runs of the current bot version had no error in both strategies, and the whale watch has worked in 20 runs that held a Solana trade. It archives the old books under `<strategy>__epoch1` and whale data in the `private` schema, opens fresh $500 portfolios, then removes itself:

```sql
select cron.schedule('paper-sim-start-epoch', '* * * * *', 'select private.sim_start_epoch_when_ready(''<time this bot version was deployed>'')');
```

**Nothing is deleted.** The free plan allows 500 MB. `sim_runs` adds roughly 250 MB a year and the whale tables grow too, possibly by a few MB a day, so check the size monthly: `select pg_size_pretty(pg_database_size(current_database()));`. `PREREGISTRATION.md` says what to do near 400 MB.

**Health check:**

```sql
select strategy_key, count(*) as runs,
  count(*) filter (where status = 'error') as errors,
  count(*) filter (where summary like '%WARN whale watch%') as blind_exits,
  count(*) filter (where summary like '%WARN%') as warnings
from public.sim_runs where ran_at > now() - interval '1 hour' group by 1;
```

To roll back the bot, redeploy the function from commit `55d0ba0`; the later migrations are compatible with it.

## Known limits

- Solana exits see one price every 3 minutes, so a spike or dip in between is missed.
- Copied buys can be up to 20 minutes old. `signal_age_sec` and `price_vs_whale_pct` are stored with each trade to measure what that delay costs.
- For coins not paired with SOL or USDC, the extra swap into the pairing token is not charged.
- GeckoTerminal returns at most 300 trades per pool and rate-limits. When whale trades cannot be read, the run summary says `WARN whale watch`.
- Open whale bags that lose half their value, or are under water after 24h, count as losses. Paper gains are not counted as wins. A token that providers stop listing for 48h counts as a total loss. This is deliberately pessimistic.
- Whale trades under $500 are not tracked.
