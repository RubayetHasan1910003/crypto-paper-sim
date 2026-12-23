-- Phase 15: a slow daily trend book, a random control book, and trades that remember how much their whales sold.

insert into public.sim_portfolios (strategy_key, display_name, initial_cash_usd, cash_usd, peak_equity_usd)
values
  ('trend_daily', 'Binance Daily Trend ($500 Paper)', 500, 500, 500),
  ('random_15m', 'Random Picks, the Control Group ($500 Paper)', 500, 500, 500)
on conflict (strategy_key) do nothing;

-- Same as 011, but an open trade's signal_meta can be updated too.
create or replace function public.sim_commit_cycle(p_strategy_key text, p_lease_token uuid, p_cycle jsonb)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  pf public.sim_portfolios%rowtype;
  new_pf jsonb := p_cycle -> 'portfolio';
  run jsonb := p_cycle -> 'run';
  updates jsonb := coalesce(p_cycle -> 'updates', '[]'::jsonb);
  equity numeric := (run ->> 'equity_usd')::numeric;
  btc numeric := (p_cycle ->> 'btc_price_usd')::numeric;
  whale_chain text := coalesce(p_cycle ->> 'chain', 'solana');
  affected integer;
  expected_cash numeric;
  open_count integer;
begin
  select * into pf from public.sim_portfolios where strategy_key = p_strategy_key for update;
  if pf.id is null or pf.lease_token is distinct from p_lease_token then
    raise exception 'Lease lost for %', p_strategy_key;
  end if;

  update public.sim_positions p
  set status = u.status,
      highest_price = u.highest_price,
      trailing_stop_price = u.trailing_stop_price,
      exit_price = u.exit_price,
      exit_fee_usd = u.exit_fee_usd,
      net_pnl_usd = u.net_pnl_usd,
      net_pnl_pct = u.net_pnl_pct,
      exit_reason = u.exit_reason,
      closed_at = u.closed_at,
      last_checked_at = u.last_checked_at,
      data_missing_since = u.data_missing_since,
      signal_meta = coalesce(u.signal_meta, p.signal_meta),
      updated_at = now()
  from jsonb_to_recordset(updates) as u(
    id bigint, status text, highest_price numeric, trailing_stop_price numeric, exit_price numeric,
    exit_fee_usd numeric, net_pnl_usd numeric, net_pnl_pct numeric, exit_reason text,
    closed_at timestamptz, last_checked_at timestamptz, data_missing_since timestamptz, signal_meta jsonb
  )
  where p.id = u.id and p.portfolio_id = pf.id and p.status = 'open';
  get diagnostics affected = row_count;
  if affected <> jsonb_array_length(updates) then
    raise exception 'Expected to update % open positions, matched %', jsonb_array_length(updates), affected;
  end if;

  insert into public.sim_positions (
    portfolio_id, strategy_key, market, symbol, status, quantity, notional_entry_usd, entry_price,
    highest_price, trail_pct, trailing_stop_price, take_profit_price, entry_fee_usd, slippage_bps,
    entry_reason, signal_meta, signal_key, opened_at, last_checked_at
  )
  select pf.id, p_strategy_key, i.market, i.symbol, 'open', i.quantity, i.notional_entry_usd, i.entry_price,
    i.highest_price, i.trail_pct, i.trailing_stop_price, i.take_profit_price, i.entry_fee_usd, i.slippage_bps,
    i.entry_reason, i.signal_meta, i.signal_key, i.opened_at, i.last_checked_at
  from jsonb_to_recordset(coalesce(p_cycle -> 'inserts', '[]'::jsonb)) as i(
    market text, symbol text, quantity numeric, notional_entry_usd numeric, entry_price numeric,
    highest_price numeric, trail_pct numeric, trailing_stop_price numeric, take_profit_price numeric,
    entry_fee_usd numeric, slippage_bps numeric, entry_reason text, signal_meta jsonb, signal_key text,
    opened_at timestamptz, last_checked_at timestamptz
  );

  -- Each closed trade must be worth exactly what its own fill says.
  if exists (
    select 1
    from jsonb_to_recordset(updates) as u(id bigint, status text)
    join public.sim_positions p on p.id = u.id
    where u.status = 'closed'
      and abs(p.net_pnl_usd - (p.quantity * p.exit_price - p.exit_fee_usd - p.notional_entry_usd - p.entry_fee_usd)) > 0.01
  ) then
    raise exception 'Profit does not match the exit fill for %', p_strategy_key;
  end if;

  -- Last line of defence: money must balance and the position cap must hold, or nothing is saved.
  select pf.initial_cash_usd
      + coalesce(sum(net_pnl_usd) filter (where status = 'closed'), 0)
      - coalesce(sum(notional_entry_usd + entry_fee_usd) filter (where status = 'open'), 0),
    count(*) filter (where status = 'open')
  into expected_cash, open_count
  from public.sim_positions where portfolio_id = pf.id;
  if abs(expected_cash - (new_pf ->> 'cash_usd')::numeric) > 0.01 then
    raise exception 'Cash mismatch for %: expected %, got %', p_strategy_key, expected_cash, new_pf ->> 'cash_usd';
  end if;
  if open_count > 4 then
    raise exception 'Position cap exceeded for %: % open', p_strategy_key, open_count;
  end if;

  update public.sim_portfolios p
  set cash_usd = (new_pf ->> 'cash_usd')::numeric,
      realized_pnl_usd = (new_pf ->> 'realized_pnl_usd')::numeric,
      total_fees_usd = (new_pf ->> 'total_fees_usd')::numeric,
      wins_count = (new_pf ->> 'wins_count')::integer,
      losses_count = (new_pf ->> 'losses_count')::integer,
      peak_equity_usd = greatest(coalesce(p.peak_equity_usd, p.initial_cash_usd), equity),
      max_drawdown_pct = greatest(
        p.max_drawdown_pct,
        (1 - equity / greatest(coalesce(p.peak_equity_usd, p.initial_cash_usd), equity)) * 100
      ),
      lease_token = null,
      lease_expires_at = null,
      updated_at = now()
  where p.id = pf.id;

  insert into public.sim_runs (
    portfolio_id, strategy_key, scanned_count, opened_count, closed_count, open_positions_count,
    cash_usd, equity_usd, status, summary
  )
  values (
    pf.id, p_strategy_key, (run ->> 'scanned_count')::integer, (run ->> 'opened_count')::integer,
    (run ->> 'closed_count')::integer, open_count, (new_pf ->> 'cash_usd')::numeric, equity, 'ok', run ->> 'summary'
  );

  -- Only the Binance run knows the BTC price; reuse today's for the other strategies.
  if btc is null then
    select d.btc_close_usd into btc from public.sim_equity_daily d
    where d.day = (now() at time zone 'utc')::date and d.btc_close_usd is not null
    order by d.portfolio_id desc limit 1;
  end if;

  insert into public.sim_equity_daily as d (
    portfolio_id, day, open_equity_usd, high_equity_usd, low_equity_usd, close_equity_usd, btc_open_usd, btc_close_usd
  )
  values (pf.id, (now() at time zone 'utc')::date, equity, equity, equity, equity, btc, btc)
  on conflict (portfolio_id, day) do update
  set high_equity_usd = greatest(d.high_equity_usd, excluded.high_equity_usd),
      low_equity_usd = least(d.low_equity_usd, excluded.low_equity_usd),
      close_equity_usd = excluded.close_equity_usd,
      btc_open_usd = coalesce(d.btc_open_usd, excluded.btc_open_usd),
      btc_close_usd = coalesce(excluded.btc_close_usd, d.btc_close_usd),
      runs_count = d.runs_count + 1;

  insert into public.sim_whale_wallets as w (
    chain, wallet_address, observed_swaps_count, completed_roundtrips, winning_roundtrips, estimated_pnl_usd,
    total_buy_volume_usd, avg_hold_seconds, is_flagged_mev_or_wash, trust_score, last_token_symbol, last_seen_at, updated_at
  )
  select whale_chain, x.wallet_address, x.observed_swaps_count, x.completed_roundtrips, x.winning_roundtrips, x.estimated_pnl_usd,
    x.total_buy_volume_usd, x.avg_hold_seconds, x.is_flagged_mev_or_wash, x.trust_score, x.last_token_symbol,
    x.last_seen_at, now()
  from jsonb_to_recordset(coalesce(p_cycle -> 'whales', '[]'::jsonb)) as x(
    wallet_address text, observed_swaps_count integer, completed_roundtrips integer, winning_roundtrips integer,
    estimated_pnl_usd numeric, total_buy_volume_usd numeric, avg_hold_seconds integer,
    is_flagged_mev_or_wash boolean, trust_score numeric, last_token_symbol text, last_seen_at timestamptz
  )
  on conflict (chain, wallet_address) do update
  set observed_swaps_count = excluded.observed_swaps_count,
      completed_roundtrips = excluded.completed_roundtrips,
      winning_roundtrips = excluded.winning_roundtrips,
      estimated_pnl_usd = excluded.estimated_pnl_usd,
      total_buy_volume_usd = excluded.total_buy_volume_usd,
      avg_hold_seconds = excluded.avg_hold_seconds,
      is_flagged_mev_or_wash = excluded.is_flagged_mev_or_wash,
      trust_score = excluded.trust_score,
      last_token_symbol = excluded.last_token_symbol,
      last_seen_at = excluded.last_seen_at,
      updated_at = now();

  insert into public.sim_whale_lots as l (
    chain, wallet_address, token_mint, open_tokens, open_cost_usd, bought_tokens, realized_pnl_usd,
    opened_at, last_swap_at, last_marked_at, last_buy_at, price_missing_since
  )
  select whale_chain, x.wallet_address, x.token_mint, x.open_tokens, x.open_cost_usd, x.bought_tokens, x.realized_pnl_usd,
    x.opened_at, x.last_swap_at, x.last_marked_at, x.last_buy_at, x.price_missing_since
  from jsonb_to_recordset(coalesce(p_cycle -> 'lots', '[]'::jsonb)) as x(
    wallet_address text, token_mint text, open_tokens numeric, open_cost_usd numeric, bought_tokens numeric,
    realized_pnl_usd numeric, opened_at timestamptz, last_swap_at timestamptz, last_marked_at timestamptz,
    last_buy_at timestamptz, price_missing_since timestamptz
  )
  on conflict (chain, wallet_address, token_mint) do update
  set open_tokens = excluded.open_tokens,
      open_cost_usd = excluded.open_cost_usd,
      bought_tokens = excluded.bought_tokens,
      realized_pnl_usd = excluded.realized_pnl_usd,
      opened_at = excluded.opened_at,
      last_swap_at = excluded.last_swap_at,
      last_marked_at = excluded.last_marked_at,
      last_buy_at = excluded.last_buy_at,
      price_missing_since = excluded.price_missing_since;
end;
$$;

-- Same as 014, with filters for the new books.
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
    "trend": "strategy_key like ''trend%''", "random": "strategy_key like ''random%''", "solana": "strategy_key like ''solana%''", "bnb": "strategy_key like ''bnb%''",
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
