-- Keep archived runs, and stop the whale tables growing for ever.
do $$
begin
  if exists (select 1 from cron.job where jobname = 'paper-sim-prune-old-runs') then
    perform cron.unschedule('paper-sim-prune-old-runs');
  end if;
end $$;

select cron.schedule(
  'paper-sim-prune-old-runs',
  '17 3 * * *',
  $$
  delete from public.sim_runs where ran_at < now() - interval '14 days' and strategy_key not like '%\_\_%';
  delete from public.sim_whale_lots where last_swap_at < now() - interval '30 days';
  delete from public.sim_whale_wallets
    where last_seen_at < now() - interval '30 days' and completed_roundtrips < 3 and not is_flagged_mev_or_wash;
  $$
);
