-- Phase 8: keep every log, archive whale lots too, and start the measured period by itself.
-- Replaces 005, which was never run and would have deleted old data.

do $$
begin
  if exists (select 1 from cron.job where jobname = 'paper-sim-prune-old-runs') then
    perform cron.unschedule('paper-sim-prune-old-runs');
  end if;
end $$;

-- Same as 006, plus a copy of the whale lots.
create or replace function private.sim_start_new_epoch(p_archive_suffix text)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if p_archive_suffix !~ '^[a-z0-9_]{2,30}$' then
    raise exception 'Suffix must be 2-30 lowercase letters, digits or underscores';
  end if;
  lock table public.sim_portfolios in share row exclusive mode;
  if exists (select 1 from public.sim_portfolios where lease_expires_at > now()) then
    raise exception 'A run is in progress; try again in a minute';
  end if;

  if exists (
    select 1 from public.sim_positions
    where status = 'open' and strategy_key in ('binance_momentum_15m', 'solana_whale_copy')
  ) then
    raise exception 'Trades are still open and would be frozen in the archive; wait until they close';
  end if;

  create temporary table epoch_books on commit drop as
    select id, strategy_key, display_name, initial_cash_usd
    from public.sim_portfolios where strategy_key in ('binance_momentum_15m', 'solana_whale_copy');

  update public.sim_portfolios p
  set strategy_key = b.strategy_key || '__' || p_archive_suffix, display_name = b.display_name || ' [archived]'
  from pg_temp.epoch_books b where p.id = b.id;
  update public.sim_positions s set strategy_key = b.strategy_key || '__' || p_archive_suffix
  from pg_temp.epoch_books b where s.portfolio_id = b.id;
  update public.sim_runs r set strategy_key = b.strategy_key || '__' || p_archive_suffix
  from pg_temp.epoch_books b where r.portfolio_id = b.id;

  insert into public.sim_portfolios (strategy_key, display_name, initial_cash_usd, cash_usd, peak_equity_usd)
  select strategy_key, display_name, initial_cash_usd, initial_cash_usd, initial_cash_usd from pg_temp.epoch_books;

  -- Old reputations were inflated by the slicing bug. Keep them for reference, start clean.
  execute format('create table private.%I as table public.sim_whale_wallets', 'sim_whale_wallets__' || p_archive_suffix);
  execute format('create table private.%I as table public.sim_whale_lots', 'sim_whale_lots__' || p_archive_suffix);
  delete from public.sim_whale_lots;
  delete from public.sim_whale_wallets;
end;
$$;

-- Called every minute by a temporary cron job. Starts the measured period at the first moment that
-- no trade is open, the last 20 runs of both strategies had no error, and the whale watch has worked
-- across 20 runs that actually held a Solana trade. Then it removes the job.
create or replace function private.sim_start_epoch_when_ready()
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  strategy text;
  seen integer;
  failed integer;
  blind integer;
begin
  if exists (select 1 from public.sim_portfolios where strategy_key like '%\_\_epoch1') then
    perform cron.unschedule(j.jobname) from cron.job j where j.jobname = 'paper-sim-start-epoch';
    return 'already started';
  end if;
  if exists (select 1 from public.sim_portfolios where lease_expires_at > now()) then
    return 'waiting: run in progress';
  end if;
  if exists (select 1 from public.sim_positions where status = 'open') then
    return 'waiting: trades open';
  end if;
  foreach strategy in array array['binance_momentum_15m', 'solana_whale_copy'] loop
    select count(*), count(*) filter (where r.status = 'error') into seen, failed
    from (
      select status from public.sim_runs where strategy_key = strategy order by ran_at desc limit 20
    ) r;
    if seen < 20 or failed > 0 then
      return 'waiting: recent runs of ' || strategy || ' are not healthy';
    end if;
  end loop;

  -- An idle run has no whale to watch, so its silence proves nothing. Count since the current bot version went live.
  select count(*), count(*) filter (where r.summary like '%WARN whale watch%') into seen, blind
  from (
    select summary from public.sim_runs
    where strategy_key = 'solana_whale_copy' and ran_at > '2026-12-23 07:30:43+00'
      and (open_positions_count > 0 or closed_count > 0)
    order by ran_at desc limit 20
  ) r;
  if seen < 20 or blind > 2 then
    return format('waiting: whale watch proven in %s of 20 runs, %s blind', seen, blind);
  end if;

  perform private.sim_start_new_epoch('epoch1');
  perform cron.unschedule(j.jobname) from cron.job j where j.jobname = 'paper-sim-start-epoch';
  return 'started';
end;
$$;
revoke all on function private.sim_start_epoch_when_ready() from public;

-- Hourly points now come from the last 14 days only; older days use the daily table.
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
        from public.sim_runs r where r.strategy_key = any (live_keys) and r.status = 'ok' and r.ran_at > now() - interval '14 days'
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
