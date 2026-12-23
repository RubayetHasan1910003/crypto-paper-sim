-- Phase 14: a news diary. Headlines, the coins they name, and the price before and after. Display and study
-- only: nothing in the trading functions reads these tables.

create table if not exists public.sim_news (
  id bigint generated always as identity primary key,
  source text not null,
  url text not null unique check (url like 'https://%'),
  title text not null,
  kind text not null check (kind in ('listing', 'delisting', 'security', 'legal', 'other')),
  coins text[] not null default '{}',
  published_at timestamptz not null,
  -- The moment a bot reading this feed could have acted. Results are measured from here, not from publication.
  seen_at timestamptz not null default now()
);
create index if not exists sim_news_published_idx on public.sim_news (published_at desc);

create table if not exists public.sim_news_coins (
  news_id bigint not null references public.sim_news(id) on delete cascade,
  symbol text not null,
  price_published numeric, btc_published numeric,
  price_seen numeric, btc_seen numeric,
  price_1h numeric, btc_1h numeric,
  price_24h numeric, btc_24h numeric,
  -- Moments already looked up, including those where the coin had no price.
  checked text[] not null default '{}',
  primary key (news_id, symbol)
);
create index if not exists sim_news_coins_open_idx on public.sim_news_coins (news_id) where cardinality(checked) < 4;

create table if not exists public.sim_market_mood (
  day date primary key,
  value integer not null check (value between 0 and 100),
  label text not null
);
create table if not exists public.sim_news_sources (
  source text primary key,
  last_ok_at timestamptz,
  last_error_at timestamptz,
  last_error text
);

do $$
declare
  t text;
begin
  foreach t in array array['sim_news', 'sim_news_coins', 'sim_market_mood', 'sim_news_sources'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on table public.%I to service_role', t);
    execute format('drop policy if exists %I on public.%I', 'service_role_all_' || t, t);
    execute format('create policy %I on public.%I for all to service_role using (true) with check (true)', 'service_role_all_' || t, t);
  end loop;
end $$;

-- Saves stories not seen before. Stories older than a day are skipped: their effect is over.
create or replace function public.sim_news_ingest(p_items jsonb, p_sources jsonb, p_mood jsonb)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  added integer;
begin
  with fresh as (
    insert into public.sim_news (source, url, title, kind, coins, published_at)
    select distinct on (x.url) x.source, x.url, x.title, x.kind, coalesce(x.coins, '{}'), least(x.published_at, now())
    from jsonb_to_recordset(p_items) as x(source text, url text, title text, kind text, coins text[], published_at timestamptz)
    where x.published_at > now() - interval '24 hours'
    order by x.url
    on conflict (url) do nothing
    returning id, coins
  ), linked as (
    insert into public.sim_news_coins (news_id, symbol) select f.id, c from fresh f, unnest(f.coins) c returning 1
  )
  select count(*) into added from fresh;

  insert into public.sim_news_sources as s (source, last_ok_at, last_error_at, last_error)
  select x.source, case when x.error is null then now() end, case when x.error is not null then now() end, x.error
  from jsonb_to_recordset(p_sources) as x(source text, error text)
  on conflict (source) do update
  set last_ok_at = coalesce(excluded.last_ok_at, s.last_ok_at),
      last_error_at = coalesce(excluded.last_error_at, s.last_error_at),
      last_error = coalesce(excluded.last_error, s.last_error);

  if p_mood is not null and p_mood <> 'null'::jsonb then
    insert into public.sim_market_mood (day, value, label)
    values ((p_mood ->> 'day')::date, (p_mood ->> 'value')::integer, p_mood ->> 'label')
    on conflict (day) do update set value = excluded.value, label = excluded.label;
  end if;
  return added;
end;
$$;

-- Prices whose moment has passed but which have not been looked up yet, oldest first.
create or replace function public.sim_news_due()
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(d)), '[]'::jsonb) from (
    select c.news_id, c.symbol, m.moment, m.at
    from public.sim_news_coins c
    join public.sim_news n on n.id = c.news_id
    cross join lateral (values ('published', n.published_at), ('seen', n.seen_at),
      ('1h', n.seen_at + interval '1 hour'), ('24h', n.seen_at + interval '24 hours')) as m(moment, at)
    where cardinality(c.checked) < 4 and m.moment <> all (c.checked) and m.at < now() - interval '2 minutes'
    order by m.at limit 90
  ) d;
$$;

create or replace function public.sim_news_mark(p_marks jsonb)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  x record;
begin
  for x in select * from jsonb_to_recordset(p_marks) as m(news_id bigint, symbol text, moment text, price numeric, btc numeric) loop
    update public.sim_news_coins c
    set price_published = case x.moment when 'published' then x.price else c.price_published end,
        btc_published = case x.moment when 'published' then x.btc else c.btc_published end,
        price_seen = case x.moment when 'seen' then x.price else c.price_seen end,
        btc_seen = case x.moment when 'seen' then x.btc else c.btc_seen end,
        price_1h = case x.moment when '1h' then x.price else c.price_1h end,
        btc_1h = case x.moment when '1h' then x.btc else c.btc_1h end,
        price_24h = case x.moment when '24h' then x.price else c.price_24h end,
        btc_24h = case x.moment when '24h' then x.btc else c.btc_24h end,
        checked = array_append(c.checked, x.moment)
    where c.news_id = x.news_id and c.symbol = x.symbol
      and x.moment in ('published', 'seen', '1h', '24h') and x.moment <> all (c.checked);
  end loop;
end;
$$;

revoke all on function public.sim_news_ingest(jsonb, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.sim_news_due() from public, anon, authenticated;
revoke all on function public.sim_news_mark(jsonb) from public, anon, authenticated;
grant execute on function public.sim_news_ingest(jsonb, jsonb, jsonb) to service_role;
grant execute on function public.sim_news_due() to service_role;
grant execute on function public.sim_news_mark(jsonb) to service_role;

create or replace function private.trigger_news_edge()
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  base_url text;
  token text;
  req_id bigint;
begin
  select decrypted_secret into base_url from vault.decrypted_secrets where name = 'paper_sim_project_url' limit 1;
  select decrypted_secret into token from vault.decrypted_secrets where name = 'paper_sim_cron_token' limit 1;
  if base_url is null or token is null then
    raise exception 'Missing paper_sim Vault secrets';
  end if;
  select net.http_post(
    url := base_url || '/functions/v1/news',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-token', token),
    body := '{}'::jsonb,
    timeout_milliseconds := 55000
  ) into req_id;
  return req_id;
end;
$$;
revoke all on function private.trigger_news_edge() from public, anon, authenticated, service_role;

-- Same as 013, plus the news view.
create or replace function public.sim_dashboard_table(
  candidate_key text,
  p_view text,
  p_archive boolean default false,
  p_page integer default 0,
  p_sort text default null,
  p_desc boolean default true,
  p_filter text default 'all',
  p_search text default ''
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  page_size constant integer := 50;
  by_strategy constant jsonb := '{"all": "true", "binance": "strategy_key like ''binance%''",
    "stocks": "strategy_key like ''bstocks%''", "pullback": "strategy_key like ''pullback%''", "solana": "strategy_key like ''solana%''", "bnb": "strategy_key like ''bnb%''",
    "base": "strategy_key like ''base%''", "eth": "strategy_key like ''eth%''"}';
  src text;
  cols text := '*';
  sorts text[];
  tie text;
  filters jsonb;
  search_cols text := null;
  era text := case when p_archive then 'strategy_key like ''%\_\_%''' else 'strategy_key not like ''%\_\_%''' end;
  cond text;
  sort_col text;
  counts jsonb;
  counts_sql text;
  result jsonb;
begin
  if not private.sim_dashboard_key_ok(candidate_key) then
    return null;
  end if;

  case p_view
    when 'trades' then
      src := 'public.sim_positions';
      sorts := array['opened_at', 'closed_at', 'net_pnl_usd', 'net_pnl_pct', 'symbol'];
      tie := 'id';
      filters := by_strategy || '{"open": "status = ''open''", "won": "net_pnl_usd > 0", "lost": "net_pnl_usd <= 0"}';
      search_cols := 'symbol';
    when 'runs' then
      src := 'public.sim_runs';
      sorts := array['ran_at', 'equity_usd'];
      tie := 'id';
      filters := by_strategy || '{"traded": "opened_count + closed_count > 0", "problems": "status = ''error'' or summary like ''%WARN%''"}';
      search_cols := 'summary';
    when 'whales' then
      src := case when p_archive then 'private.sim_whale_wallets__epoch1' else 'public.sim_whale_wallets' end;
      era := 'true';
      sorts := array['trust_score', 'estimated_pnl_usd', 'completed_roundtrips', 'winning_roundtrips', 'total_buy_volume_usd',
        'avg_hold_seconds', 'observed_swaps_count', 'last_seen_at'];
      tie := 'wallet_address, chain';
      -- "proven" mirrors isProvenWhale in whales.ts.
      filters := '{"all": "true",
        "proven": "not is_flagged_mev_or_wash and trust_score >= 12 and completed_roundtrips >= 3 and estimated_pnl_usd > 0 and winning_roundtrips * 2 >= completed_roundtrips",
        "losing": "not is_flagged_mev_or_wash and trust_score < 0", "bots": "is_flagged_mev_or_wash", "solana": "chain = ''solana''", "bnb": "chain = ''bsc''", "base": "chain = ''base''", "eth": "chain = ''eth''"}';
      search_cols := 'wallet_address || '' '' || coalesce(last_token_symbol, '''')';
    when 'holdings' then
      src := case when p_archive then 'private.sim_whale_lots__epoch1' else 'public.sim_whale_lots' end;
      era := 'true';
      sorts := array['open_cost_usd', 'realized_pnl_usd', 'opened_at', 'last_swap_at'];
      tie := 'wallet_address, token_mint, chain';
      filters := '{"open": "open_tokens > 0", "all": "true", "solana": "chain = ''solana''", "bnb": "chain = ''bsc''", "base": "chain = ''base''", "eth": "chain = ''eth''"}';
      search_cols := 'wallet_address || '' '' || token_mint';
    when 'days' then
      src := '(select d.*, p.strategy_key from public.sim_equity_daily d join public.sim_portfolios p on p.id = d.portfolio_id)';
      sorts := array['day'];
      tie := 'portfolio_id';
      filters := by_strategy;
    when 'accounts' then
      src := 'public.sim_portfolios';
      era := 'true';
      cols := 'id, strategy_key, display_name, initial_cash_usd, cash_usd, realized_pnl_usd, total_fees_usd, wins_count, losses_count,
        peak_equity_usd, max_drawdown_pct, created_at, updated_at,
        (select r.equity_usd from public.sim_runs r where r.portfolio_id = t.id order by r.ran_at desc limit 1) as equity_usd';
      sorts := array['created_at'];
      tie := 'id';
      filters := '{"all": "true"}';
    when 'news' then
      src := '(select n.*, (select jsonb_agg(to_jsonb(c) - ''news_id'' order by c.symbol) from public.sim_news_coins c where c.news_id = n.id) as marks from public.sim_news n)';
      era := 'true';
      sorts := array['published_at', 'seen_at'];
      tie := 'id';
      filters := '{"all": "true", "coins": "cardinality(coins) > 0", "listing": "kind = ''listing''", "delisting": "kind = ''delisting''",
        "security": "kind = ''security''", "legal": "kind = ''legal''"}';
      search_cols := 'title || '' '' || array_to_string(coins, '' '')';
    else
      return jsonb_build_object('error', 'unknown view');
  end case;

  if src like 'private.%' and to_regclass(src) is null then
    return jsonb_build_object('rows', '[]'::jsonb, 'total', 0, 'counts', '{}'::jsonb, 'page_size', page_size);
  end if;

  sort_col := case when p_sort = any (sorts) then p_sort else sorts[1] end;
  cond := format('(%s) and (%s)', era, coalesce(filters ->> p_filter, 'true'));
  if search_cols is not null and coalesce(p_search, '') <> '' then
    cond := cond || format(' and strpos(lower(%s), lower($1)) > 0', search_cols);
  end if;

  select string_agg(format('%L, count(*) filter (where %s)', f.key, f.value), ', ') into counts_sql from jsonb_each_text(filters) f;
  execute format('select jsonb_build_object(%s) from %s t where %s', counts_sql, src, era) into counts;

  execute format(
    'select jsonb_build_object(
       ''total'', (select count(*) from %1$s t where %2$s),
       ''rows'', coalesce((select jsonb_agg(to_jsonb(x)) from (
         select %3$s from %1$s t where %2$s order by %4$I %5$s nulls last, %6$s limit %7$s offset %8$s
       ) x), ''[]''::jsonb))',
    src, cond, cols, sort_col, case when p_desc then 'desc' else 'asc' end, tie, page_size,
    least(greatest(coalesce(p_page, 0), 0), 100000) * page_size
  ) into result using coalesce(p_search, '');

  if p_view = 'news' then
    result := result || jsonb_build_object(
      'mood', (select to_jsonb(d) from public.sim_market_mood d order by d.day desc limit 1),
      'sources', (select coalesce(jsonb_agg(to_jsonb(s) order by s.source), '[]'::jsonb) from public.sim_news_sources s));
  end if;
  return result || jsonb_build_object('counts', counts, 'page_size', page_size);
end;
$$;
