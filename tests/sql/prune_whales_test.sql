-- Run in the same session after prune_whales_setup.sql and supabase/maintenance/prune_whales.sql.
do $$
begin
  assert (select array_agg(wallet_address order by wallet_address) from public.sim_whale_wallets where wallet_address like 'prune%')
    = array['prune-old-good', 'prune-recent'], 'only old wallets with fewer than 3 round trips go';
  assert (select array_agg(token_mint) from public.sim_whale_lots where wallet_address like 'prune%') = array['fresh'], 'only untouched lots go';
end;
$$;
delete from public.sim_whale_wallets where wallet_address like 'prune%';
delete from public.sim_whale_lots where wallet_address like 'prune%';
reset prune.min_mb;
