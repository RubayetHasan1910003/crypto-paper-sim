-- Run after supabase_stub.sql, 001, 002, 004, 006, and 007 to 021 on a throwaway database.
do $$
declare
  k text;
  d jsonb;
  v text;
  f text;
  s text;
begin
  select decrypted_secret into k from vault.decrypted_secrets where name = 'paper_sim_dashboard_key';
  assert k ~ '^[0-9a-f]{64}$', 'key format matches what the function accepts';
  assert public.sim_dashboard_data(null) is null and public.sim_dashboard_data('x') is null, 'wrong key gets nothing';
  d := public.sim_dashboard_data(k);
  assert jsonb_array_length(d -> 'strategies') = 16, 'every live book listed';
  assert d -> 'trades' = '[]'::jsonb and d -> 'strategies' -> 0 -> 'measuring' = 'false'::jsonb, 'empty books are valid';
  assert (d ->> 'db_bytes')::bigint > 0, 'size of the database';
  assert not has_function_privilege('anon', 'public.sim_dashboard_data(text)', 'execute'), 'anon cannot call it';

  assert public.sim_dashboard_table('x', 'trades') is null, 'tables need the key too';
  assert public.sim_dashboard_table(k, 'vault.secrets') ? 'error', 'only listed views exist';
  assert not has_function_privilege('anon', 'public.sim_dashboard_table(text,text,boolean,integer,text,boolean,text,text)', 'execute'), 'anon cannot read tables';
  insert into public.sim_whale_wallets (wallet_address, trust_score) select 'wallet' || lpad(i::text, 3, '0'), i - 60 from generate_series(1, 120) i;

  -- Every view, filter and era must run, including hostile sort, filter and search text.
  foreach v in array array['trades', 'runs', 'whales', 'holdings', 'days', 'accounts', 'news'] loop
    foreach f in array array['all', 'binance', 'stocks', 'pullback', 'trend', 'random', 'nojump', 'costsfirst', 'takeprofit', 'widestop', 'maxprofit', 'hold', 'swing', 'solana', 'bnb', 'base', 'eth', 'open', 'won', 'lost', 'traded', 'problems', 'proven', 'losing', 'bots', '1=1; drop table x'] loop
      foreach s in array array['', 'a''; drop table public.sim_runs; --'] loop
        assert public.sim_dashboard_table(k, v, false, 0, 'id; select 1', true, f, s) ? 'rows', v || ' ' || f;
        assert public.sim_dashboard_table(k, v, true, 0, null, false, f, s) ? 'rows', v || ' archive ' || f;
      end loop;
    end loop;
  end loop;

  d := public.sim_dashboard_table(k, 'whales', false, 2, 'trust_score', true, 'all', '');
  assert (d ->> 'total')::int = 120 and jsonb_array_length(d -> 'rows') = 20, 'last page is partial';
  assert d -> 'rows' -> 0 ->> 'wallet_address' = 'wallet020', 'pages continue in order';
  d := public.sim_dashboard_table(k, 'whales', false, 0, 'trust_score', true, 'losing', 'WALLET00');
  assert (d ->> 'total')::int = 9 and (d -> 'counts' ->> 'losing')::int = 59, 'search and filter combine';
  assert not (public.sim_dashboard_table(k, 'accounts') -> 'rows' -> 0 ? 'lease_token'), 'internal tokens stay hidden';
  delete from public.sim_whale_wallets;
end $$;
