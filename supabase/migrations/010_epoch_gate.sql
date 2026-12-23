-- Phase 10: the start check takes the moment the current bot version went live, so earlier runs never count.

drop function if exists private.sim_start_epoch_when_ready();

create or replace function private.sim_start_epoch_when_ready(p_bot_live_since timestamptz)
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
      select status from public.sim_runs where strategy_key = strategy and ran_at > p_bot_live_since order by ran_at desc limit 20
    ) r;
    if seen < 20 or failed > 0 then
      return 'waiting: recent runs of ' || strategy || ' are not healthy';
    end if;
  end loop;

  -- An idle run has no whale to watch, so its silence proves nothing. Count since the current bot version went live.
  select count(*), count(*) filter (where r.summary like '%WARN whale watch%') into seen, blind
  from (
    select summary from public.sim_runs
    where strategy_key = 'solana_whale_copy' and ran_at > p_bot_live_since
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
revoke all on function private.sim_start_epoch_when_ready(timestamptz) from public;
