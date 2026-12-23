-- Phase 12: whale books now scan in turns. The measured period of a whale book also needs its last 10 scans to
-- have been (nearly) complete, and counts from its own go-live time, so a whale change does not reset the others.

drop function if exists private.sim_start_ready_books(timestamptz);
create or replace function private.sim_start_ready_books(p_bot_live_since timestamptz, p_whales_live_since timestamptz)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  book record;
  since timestamptz;
  seen integer;
  failed integer;
  blind integer;
  waiting integer := 0;
  report text := '';
begin
  for book in
    select p.id, p.strategy_key as key, p.lease_expires_at from public.sim_portfolios p
    where p.strategy_key not like '%\_\_%'
      and not exists (select 1 from public.sim_portfolios a where a.strategy_key = p.strategy_key || '__epoch1')
    order by p.strategy_key
  loop
    waiting := waiting + 1;
    since := case when book.key like '%whale%' then p_whales_live_since else p_bot_live_since end;
    if book.lease_expires_at > now() then
      report := report || book.key || ': run in progress; ';
      continue;
    end if;
    if exists (select 1 from public.sim_positions where portfolio_id = book.id and status = 'open') then
      report := report || book.key || ': trades open; ';
      continue;
    end if;
    select count(*), count(*) filter (where r.status = 'error') into seen, failed
    from (select status from public.sim_runs where portfolio_id = book.id and ran_at > since order by ran_at desc limit 20) r;
    if seen < 20 or failed > 0 then
      report := report || format('%s: %s of 20 runs, %s failed; ', book.key, seen, failed);
      continue;
    end if;
    if book.key like '%whale%' then
      -- An idle run has no whale to watch, so its silence proves nothing.
      select count(*), count(*) filter (where r.summary like '%WARN whale watch%') into seen, blind
      from (
        select summary from public.sim_runs
        where portfolio_id = book.id and ran_at > since and (open_positions_count > 0 or closed_count > 0)
        order by ran_at desc limit 20
      ) r;
      if seen < 20 or blind > 2 then
        report := report || format('%s: whale watch proven in %s of 20 runs, %s blind; ', book.key, seen, blind);
        continue;
      end if;
      -- A book that cannot see the whales buy would be tested on the few trades that slipped through.
      select count(*), count(*) filter (where r.summary ~ 'WARN (trending|trades|DexScreener)') into seen, blind
      from (
        select summary from public.sim_runs
        where portfolio_id = book.id and ran_at > since and summary like 'Scanned%'
        order by ran_at desc limit 10
      ) r;
      if seen < 10 or blind > 2 then
        report := report || format('%s: %s of 10 scans, %s incomplete; ', book.key, seen, blind);
        continue;
      end if;
    end if;
    perform private.sim_start_new_epoch(book.key, 'epoch1');
    waiting := waiting - 1;
    report := report || book.key || ': started; ';
  end loop;
  if waiting = 0 then
    perform cron.unschedule(j.jobname) from cron.job j where j.jobname = 'paper-sim-start-epoch';
  end if;
  return coalesce(nullif(report, ''), 'all started');
end;
$$;
revoke all on function private.sim_start_ready_books(timestamptz, timestamptz) from public;
