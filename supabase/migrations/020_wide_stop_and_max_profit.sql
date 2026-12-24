-- Phase 20: the breakout book with its stop twice as far away, and a weekly book that holds the strongest coins.

-- The weekly book has no stop, which is stored as a stop at zero.
alter table public.sim_positions drop constraint if exists sim_positions_trailing_stop_price_check;
alter table public.sim_positions add constraint sim_positions_trailing_stop_price_check check (trailing_stop_price >= 0);

insert into public.sim_portfolios (strategy_key, display_name, initial_cash_usd, cash_usd, peak_equity_usd)
values
  ('widestop_15m', 'Binance Breakout, Wide Stop ($500 Paper)', 500, 500, 500),
  ('maxprofit_weekly', 'Max Profit, the Four Strongest Coins ($500 Paper)', 500, 500, 500)
on conflict (strategy_key) do nothing;

-- As in 017, the measured period starts at once, before the first run.
do $$
declare
  k text;
begin
  foreach k in array array['widestop_15m', 'maxprofit_weekly'] loop
    if not exists (select 1 from public.sim_portfolios where strategy_key = k || '__epoch1') then
      perform private.sim_start_new_epoch(k, 'epoch1');
    end if;
  end loop;
end;
$$;

-- Same as 019, with filters for the new books.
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
    "stocks": "strategy_key like ''bstocks%''", "pullback": "strategy_key like ''pullback%''",
    "trend": "strategy_key like ''trend%''", "random": "strategy_key like ''random%''", "nojump": "strategy_key like ''nojump%''", "costsfirst": "strategy_key like ''costsfirst%''", "takeprofit": "strategy_key like ''takeprofit%''", "widestop": "strategy_key like ''widestop%''", "maxprofit": "strategy_key like ''maxprofit%''", "solana": "strategy_key like ''solana%''", "bnb": "strategy_key like ''bnb%''",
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
        "proven": "not is_flagged_mev_or_wash and trust_score >= 12 and winning_roundtrips >= 5 and winning_roundtrips * 2 >= completed_roundtrips and estimated_pnl_usd > 0 and total_buy_volume_usd >= 10000",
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
