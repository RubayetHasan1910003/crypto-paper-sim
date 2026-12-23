-- Phase 7: read-only data feed for the dashboard page, protected by its own view key.
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'paper_sim_dashboard_key') then
    perform vault.create_secret(
      replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
      'paper_sim_dashboard_key'
    );
  end if;
end $$;

-- STABLE, so Postgres itself refuses any write from in here. Returns null for a wrong key.
create or replace function public.sim_dashboard_data(candidate_key text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  live_keys constant text[] := array['binance_momentum_15m', 'solana_whale_copy'];
  expected text;
begin
  select decrypted_secret into expected from vault.decrypted_secrets where name = 'paper_sim_dashboard_key' limit 1;
  if expected is null or candidate_key is null or candidate_key <> expected then
    return null;
  end if;

  return jsonb_build_object(
    'generated_at', now(),
    -- Books are only archived when the measured period starts.
    'measuring', exists (select 1 from public.sim_portfolios where strategy_key like '%\_\_%'),
    'strategies', (
      select jsonb_agg(jsonb_build_object(
        'key', p.strategy_key, 'initial', p.initial_cash_usd, 'cash', p.cash_usd,
        'equity', coalesce(last_run.equity_usd, p.cash_usd), 'fees', p.total_fees_usd,
        'wins', p.wins_count, 'losses', p.losses_count, 'max_drawdown_pct', p.max_drawdown_pct,
        'started_at', p.created_at, 'last_run_at', last_run.ran_at, 'last_status', last_run.status,
        'last_summary', last_run.summary, 'runs_24h', day.runs, 'errors_24h', day.errors, 'warnings_24h', day.warnings
      ) order by p.strategy_key)
      from public.sim_portfolios p
      left join lateral (
        select r.equity_usd, r.ran_at, r.status, r.summary from public.sim_runs r
        where r.portfolio_id = p.id order by r.ran_at desc limit 1
      ) last_run on true
      left join lateral (
        select count(*) as runs, count(*) filter (where r.status = 'error') as errors,
          count(*) filter (where r.summary like '%WARN%') as warnings
        from public.sim_runs r where r.portfolio_id = p.id and r.ran_at > now() - interval '24 hours'
      ) day on true
      where p.strategy_key = any (live_keys)
    ),
    'trades', (
      select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) from (
        select s.id, s.strategy_key as key, s.symbol, s.status, s.quantity, s.entry_price, s.exit_price,
          s.trailing_stop_price, s.take_profit_price, s.notional_entry_usd, s.net_pnl_usd, s.net_pnl_pct,
          s.slippage_bps, s.entry_reason, s.exit_reason, s.opened_at, s.closed_at,
          s.signal_meta -> 'spread_bps' as spread_bps, s.signal_meta -> 'liquidity_usd' as liquidity_usd,
          s.signal_meta ? 'price_pool_address' as has_impact
        from public.sim_positions s where s.strategy_key = any (live_keys)
        order by s.status = 'open' desc, s.opened_at desc limit 300
      ) t
    ),
    'hourly', (
      select coalesce(jsonb_agg(jsonb_build_object('key', h.strategy_key, 't', h.ran_at, 'equity', h.equity_usd) order by h.ran_at), '[]'::jsonb)
      from (
        select distinct on (r.strategy_key, date_trunc('hour', r.ran_at)) r.strategy_key, r.ran_at, r.equity_usd
        from public.sim_runs r where r.strategy_key = any (live_keys) and r.status = 'ok'
        order by r.strategy_key, date_trunc('hour', r.ran_at), r.ran_at desc
      ) h
    ),
    'daily', (
      select coalesce(jsonb_agg(jsonb_build_object('key', p.strategy_key, 'day', d.day, 'equity', d.close_equity_usd) order by d.day), '[]'::jsonb)
      from public.sim_equity_daily d join public.sim_portfolios p on p.id = d.portfolio_id
      where p.strategy_key = any (live_keys)
    )
  );
end;
$$;

revoke all on function public.sim_dashboard_data(text) from public, anon, authenticated;
grant execute on function public.sim_dashboard_data(text) to service_role;
