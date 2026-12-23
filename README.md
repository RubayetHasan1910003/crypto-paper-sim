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

`docs/index.html` is served by GitHub Pages. It reads from the `dashboard` Edge Function, which checks a private view key (Vault secret `paper_sim_dashboard_key`) and can only read (`007_dashboard.sql`). The key travels in the link after `#`, so it is never sent to GitHub. To revoke a leaked link, change the secret:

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

## Rolling out

Live: migrations 001 to 004, 006 and 007, and the function from step 1. 004, 006 and 007 were run as plain SQL, so they are missing from Supabase's migration list; running them again is harmless.

1. Run `006_review_fixes.sql`, then deploy all files in `supabase/functions/paper-sim` with JWT verification off (see `supabase/config.toml`).
2. Watch about 20 runs per strategy. Frequent `WARN whale watch` means the main Solana exit is blind; fix that before measuring anything.

   ```sql
   select strategy_key, count(*) as runs,
     count(*) filter (where status = 'error') as errors,
     count(*) filter (where summary like '%WARN whale watch%') as blind_exits,
     count(*) filter (where summary like '%WARN%') as warnings
   from public.sim_runs where ran_at > now() - interval '1 hour' group by 1;
   ```
3. Run `005_retention.sql`.
4. When no trade is open, start the measured period with `select private.sim_start_new_epoch('epoch1');`. It archives the old books under `<strategy>__epoch1`, clears whale reputations and opens fresh $500 portfolios. Fill in the start date in `PREREGISTRATION.md`. Reputations from before this point mix old and new scoring and should not be trusted.

To roll back step 1, redeploy the function from commit `32e6e7e`; migration 006 is compatible with it.

## Known limits

- Solana exits see one price every 3 minutes, so a spike or dip in between is missed.
- Copied buys can be up to 20 minutes old. `signal_age_sec` and `price_vs_whale_pct` are stored with each trade to measure what that delay costs.
- For coins not paired with SOL or USDC, the extra swap into the pairing token is not charged.
- GeckoTerminal returns at most 300 trades per pool and rate-limits. When whale trades cannot be read, the run summary says `WARN whale watch`.
- Open whale bags that lose half their value, or are under water after 24h, count as losses. Paper gains are not counted as wins. A token that providers stop listing for 48h counts as a total loss. This is deliberately pessimistic.
- Whale trades under $500 are not tracked.
