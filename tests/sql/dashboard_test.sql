-- Run after vault_stub.sql, 001, 002, 004, 006 and 007 on a throwaway database.
do $$
declare
  k text;
  d jsonb;
begin
  select decrypted_secret into k from vault.decrypted_secrets where name = 'paper_sim_dashboard_key';
  assert k ~ '^[0-9a-f]{64}$', 'key format matches what the function accepts';
  assert public.sim_dashboard_data(null) is null and public.sim_dashboard_data('x') is null, 'wrong key gets nothing';
  d := public.sim_dashboard_data(k);
  assert jsonb_array_length(d -> 'strategies') = 2, 'both strategies listed';
  assert d -> 'trades' = '[]'::jsonb and d -> 'measuring' = 'false'::jsonb, 'empty books are valid';
  assert not has_function_privilege('anon', 'public.sim_dashboard_data(text)', 'execute'), 'anon cannot call it';
end $$;
