-- Run after dashboard_test.sql. Leaves no trace.
do $$
declare
  items jsonb := jsonb_build_array(
    jsonb_build_object('source', 'A', 'url', 'https://a/1', 'title', 'Zcash up', 'kind', 'other', 'coins', '["ZEC","BTC"]'::jsonb, 'published_at', now() - interval '10 minutes'),
    jsonb_build_object('source', 'A', 'url', 'https://a/2', 'title', 'No coin', 'kind', 'legal', 'coins', '[]'::jsonb, 'published_at', now() - interval '5 minutes'),
    jsonb_build_object('source', 'A', 'url', 'https://a/3', 'title', 'Old', 'kind', 'other', 'coins', '["BTC"]'::jsonb, 'published_at', now() - interval '3 days'));
  due jsonb;
  d jsonb;
  k text;
begin
  assert public.sim_news_ingest(items, '[{"source":"A","error":null},{"source":"B","error":"HTTP 429"}]', '{"day":"2026-12-23","value":10,"label":"Extreme Fear"}') = 2, 'old stories are skipped';
  assert public.sim_news_ingest(items, '[{"source":"A","error":"HTTP 500"}]', null) = 0, 'a story is stored once';
  assert (select last_ok_at is not null and last_error = 'HTTP 500' from public.sim_news_sources where source = 'A'), 'a failure keeps the last success';

  due := public.sim_news_due();
  assert jsonb_array_length(due) = 2 and due -> 0 ->> 'moment' = 'published', 'only past moments are due';
  update public.sim_news set seen_at = now() - interval '25 hours';
  assert jsonb_array_length(public.sim_news_due()) = 8, 'four moments per coin';
  perform public.sim_news_mark((select jsonb_agg(x || '{"price":110,"btc":100}') from jsonb_array_elements(public.sim_news_due()) x where x ->> 'symbol' = 'ZEC'));
  perform public.sim_news_mark('[{"news_id":0,"symbol":"ZEC","moment":"1h","price":1,"btc":1}]');
  assert (select price_1h = 110 and btc_24h = 100 and cardinality(checked) = 4 from public.sim_news_coins where symbol = 'ZEC'), 'all prices saved';
  perform public.sim_news_mark((select jsonb_agg(x || '{"price":null,"btc":100}') from jsonb_array_elements(public.sim_news_due()) x));
  assert public.sim_news_due() = '[]'::jsonb, 'a coin without a price is not asked for again';

  select decrypted_secret into k from vault.decrypted_secrets where name = 'paper_sim_dashboard_key';
  d := public.sim_dashboard_table(k, 'news', false, 0, null, true, 'coins', 'zec');
  assert (d ->> 'total')::int = 1 and d -> 'mood' ->> 'value' = '10' and jsonb_array_length(d -> 'rows' -> 0 -> 'marks') = 2, 'the dashboard gets prices and mood';
  assert public.sim_dashboard_table('x', 'news') is null, 'news needs the key too';
  assert not has_function_privilege('anon', 'public.sim_news_ingest(jsonb,jsonb,jsonb)', 'execute') and not has_table_privilege('anon', 'public.sim_news', 'select'), 'anon is locked out';
  raise exception 'undo';
exception when raise_exception then
  if sqlerrm <> 'undo' then raise; end if;
end $$;
