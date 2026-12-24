-- Sample data for supabase/maintenance/prune_whales.sql, checked by prune_whales_test.sql.
-- An almost empty database may be pruned here only because the limit is lowered.
set prune.min_mb = '0';
insert into public.sim_whale_wallets (chain, wallet_address, completed_roundtrips, last_seen_at) values
  ('eth', 'prune-old', 2, now() - interval '31 days'),
  ('eth', 'prune-old-good', 3, now() - interval '31 days'),
  ('eth', 'prune-recent', 0, now() - interval '29 days');
insert into public.sim_whale_lots (chain, wallet_address, token_mint, last_swap_at) values
  ('eth', 'prune-old', 'stale', now() - interval '31 days'),
  ('eth', 'prune-old-good', 'fresh', now() - interval '29 days');
