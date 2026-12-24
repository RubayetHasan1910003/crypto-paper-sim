-- Frees space near the 500 MB limit, by the rule in PREREGISTRATION.md. Never scheduled: run it by hand.
-- 1. Export sim_whale_wallets and sim_whale_lots first. Nothing below can be undone.
-- 2. Run this file. It refuses to work below 400 MB.
-- 3. Deleted rows keep their space until each of these has run on its own:
--      vacuum full public.sim_whale_lots;
--      vacuum full public.sim_whale_wallets;
do $$
declare
  min_mb constant numeric := coalesce(nullif(current_setting('prune.min_mb', true), '')::numeric, 400);
  size_mb constant numeric := pg_database_size(current_database()) / 1048576.0;
  lots integer;
  wallets integer;
begin
  if size_mb < min_mb then
    raise exception 'The database is % MB, below the % MB at which data may be removed', round(size_mb), min_mb;
  end if;

  delete from public.sim_whale_lots
  where greatest(last_swap_at, last_buy_at) < now() - interval '30 days';
  get diagnostics lots = row_count;

  delete from public.sim_whale_wallets
  where last_seen_at < now() - interval '30 days' and completed_roundtrips < 3;
  get diagnostics wallets = row_count;

  raise notice 'Removed % lots and % wallets', lots, wallets;
end;
$$;
