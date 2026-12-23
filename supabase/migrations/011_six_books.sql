-- Phase 11: six separate $500 books, whale data per blockchain, and a measured period that starts per book.
-- Backward compatible with the function at commit 9188ca9: whales without a chain belong to Solana.

alter table public.sim_positions drop constraint if exists sim_positions_market_check;
alter table public.sim_positions add constraint sim_positions_market_check
  check (market in ('binance_spot', 'solana_dex', 'bsc_dex', 'base_dex', 'eth_dex'));

-- The same address can exist on several chains, and its record on one says nothing about another.
alter table public.sim_whale_wallets add column if not exists chain text not null default 'solana';
alter table public.sim_whale_lots add column if not exists chain text not null default 'solana';
alter table public.sim_whale_wallets drop constraint if exists sim_whale_wallets_wallet_address_key;
create unique index if not exists sim_whale_wallets_chain_wallet_idx on public.sim_whale_wallets (chain, wallet_address);
do $$
begin
  if (select count(*) from information_schema.key_column_usage
      where table_schema = 'public' and table_name = 'sim_whale_lots' and constraint_name = 'sim_whale_lots_pkey') = 2 then
    alter table public.sim_whale_lots drop constraint sim_whale_lots_pkey;
    alter table public.sim_whale_lots add primary key (chain, wallet_address, token_mint);
  end if;
end $$;
drop index if exists public.sim_whale_lots_mark_queue_idx;
create index if not exists sim_whale_lots_chain_mark_queue_idx
  on public.sim_whale_lots (chain, last_marked_at nulls first) where open_tokens > 0;

insert into public.sim_portfolios (strategy_key, display_name, initial_cash_usd, cash_usd, peak_equity_usd)
values
  ('bstocks_momentum_15m', 'Binance bStocks 15m Momentum ($500 Paper)', 500, 500, 500),
  ('bnb_whale_copy', 'BNB Chain DEX Whale Copy ($500 Paper)', 500, 500, 500),
  ('base_whale_copy', 'Base DEX Whale Copy ($500 Paper)', 500, 500, 500),
  ('eth_whale_copy', 'Ethereum DEX Whale Copy ($500 Paper)', 500, 500, 500)
on conflict (strategy_key) do nothing;

-- Same as 006, with whales and lots stored per chain.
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
      updated_at = now()
  from jsonb_to_recordset(updates) as u(
    id bigint, status text, highest_price numeric, trailing_stop_price numeric, exit_price numeric,
    exit_fee_usd numeric, net_pnl_usd numeric, net_pnl_pct numeric, exit_reason text,
    closed_at timestamptz, last_checked_at timestamptz, data_missing_since timestamptz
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

-- One request per call, so each group of strategies gets its own time limit.
create or replace function private.trigger_paper_sim_edge(p_strategies text[])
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
    url := base_url || '/functions/v1/paper-sim',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-token', token),
    body := jsonb_build_object('source', 'pg_cron', 'triggered_at', now(), 'strategies', to_jsonb(p_strategies)),
    timeout_milliseconds := 55000
  ) into req_id;
  return req_id;
end;
$$;
revoke all on function private.trigger_paper_sim_edge(text[]) from public, anon, authenticated, service_role;

-- Archives one book under <strategy>__<suffix> with its whales, and opens a fresh one. Nothing is deleted for good.
drop function if exists private.sim_start_new_epoch(text);
create or replace function private.sim_start_new_epoch(p_strategy_key text, p_archive_suffix text)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  book public.sim_portfolios%rowtype;
  archived_key text := p_strategy_key || '__' || p_archive_suffix;
  whale_chain text := case p_strategy_key when 'solana_whale_copy' then 'solana' when 'bnb_whale_copy' then 'bsc'
    when 'base_whale_copy' then 'base' when 'eth_whale_copy' then 'eth' end;
  t text;
begin
  if p_archive_suffix !~ '^[a-z0-9_]{2,30}$' then
    raise exception 'Suffix must be 2-30 lowercase letters, digits or underscores';
  end if;
  select * into book from public.sim_portfolios where strategy_key = p_strategy_key for update;
  if book.id is null then
    raise exception 'Unknown strategy %', p_strategy_key;
  end if;
  if book.lease_expires_at > now() then
    raise exception 'A run is in progress; try again in a minute';
  end if;
  if exists (select 1 from public.sim_positions where portfolio_id = book.id and status = 'open') then
    raise exception 'Trades are still open and would be frozen in the archive; wait until they close';
  end if;

  update public.sim_portfolios set strategy_key = archived_key, display_name = book.display_name || ' [archived]' where id = book.id;
  update public.sim_positions set strategy_key = archived_key where portfolio_id = book.id;
  update public.sim_runs set strategy_key = archived_key where portfolio_id = book.id;
  insert into public.sim_portfolios (strategy_key, display_name, initial_cash_usd, cash_usd, peak_equity_usd)
  values (p_strategy_key, book.display_name, book.initial_cash_usd, book.initial_cash_usd, book.initial_cash_usd);

  if whale_chain is not null then
    foreach t in array array['sim_whale_wallets', 'sim_whale_lots'] loop
      execute format('create table if not exists private.%I (like public.%I)', t || '__' || p_archive_suffix, t);
      execute format('insert into private.%I select * from public.%I where chain = $1', t || '__' || p_archive_suffix, t) using whale_chain;
      execute format('delete from public.%I where chain = $1', t) using whale_chain;
    end loop;
  end if;
end;
$$;
revoke all on function private.sim_start_new_epoch(text, text) from public;

-- Called every minute by a temporary cron job. Starts each book's measured period on its own, at the first
-- moment that it has no open trade, its last 20 runs since the bot version went live had no error, and (for
-- whale books) the whale watch has worked in 20 runs that held a trade. Removes the job after the last book.
drop function if exists private.sim_start_epoch_when_ready();
drop function if exists private.sim_start_epoch_when_ready(timestamptz);
create or replace function private.sim_start_ready_books(p_bot_live_since timestamptz)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  book record;
  seen integer;
  failed integer;
  blind integer;
  waiting integer := 0;
  report text := '';
begin
  for book in
    select p.id, p.strategy_key as key, p.lease_expires_at from public.sim_portfolios p
    where p.strategy_key not like '%\_\_%'
      and not exists (select 1 from public.sim_portfolios a where a.strategy_key = p.strategy_key || '__epoch1')
    order by p.strategy_key
  loop
    waiting := waiting + 1;
    if book.lease_expires_at > now() then
      report := report || book.key || ': run in progress; ';
      continue;
    end if;
    if exists (select 1 from public.sim_positions where portfolio_id = book.id and status = 'open') then
      report := report || book.key || ': trades open; ';
      continue;
    end if;
    select count(*), count(*) filter (where r.status = 'error') into seen, failed
    from (select status from public.sim_runs where portfolio_id = book.id and ran_at > p_bot_live_since order by ran_at desc limit 20) r;
    if seen < 20 or failed > 0 then
      report := report || format('%s: %s of 20 runs, %s failed; ', book.key, seen, failed);
      continue;
    end if;
    if book.key like '%whale%' then
      -- An idle run has no whale to watch, so its silence proves nothing.
      select count(*), count(*) filter (where r.summary like '%WARN whale watch%') into seen, blind
      from (
        select summary from public.sim_runs
        where portfolio_id = book.id and ran_at > p_bot_live_since and (open_positions_count > 0 or closed_count > 0)
        order by ran_at desc limit 20
      ) r;
      if seen < 20 or blind > 2 then
        report := report || format('%s: whale watch proven in %s of 20 runs, %s blind; ', book.key, seen, blind);
        continue;
      end if;
    end if;
    perform private.sim_start_new_epoch(book.key, 'epoch1');
    waiting := waiting - 1;
    report := report || book.key || ': started; ';
  end loop;
  if waiting = 0 then
    perform cron.unschedule(j.jobname) from cron.job j where j.jobname = 'paper-sim-start-epoch';
  end if;
  return coalesce(nullif(report, ''), 'all started');
end;
$$;
revoke all on function private.sim_start_ready_books(timestamptz) from public;

-- Same as 008, for every live book, with 'measuring' per book.
create or replace function public.sim_dashboard_data(candidate_key text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  live_keys text[] := array(select strategy_key from public.sim_portfolios where strategy_key not like '%\_\_%');
  expected text;
begin
  select decrypted_secret into expected from vault.decrypted_secrets where name = 'paper_sim_dashboard_key' limit 1;
  if expected is null or candidate_key is null or candidate_key <> expected then
    return null;
  end if;

  return jsonb_build_object(
    'generated_at', now(),
    'strategies', (
      select jsonb_agg(jsonb_build_object(
        -- A book is only archived when its own measured period starts.
        'measuring', exists (select 1 from public.sim_portfolios a where a.strategy_key = p.strategy_key || '__epoch1'),
        'key', p.strategy_key, 'initial', p.initial_cash_usd, 'cash', p.cash_usd,
        'equity', coalesce(last_run.equity_usd, p.cash_usd), 'fees', p.total_fees_usd,
        'wins', p.wins_count, 'losses', p.losses_count, 'max_drawdown_pct', p.max_drawdown_pct,
        'started_at', p.created_at, 'last_run_at', last_run.ran_at, 'last_status', last_run.status,
        'last_summary', last_run.summary, 'runs_24h', day.runs, 'errors_24h', day.errors, 'warnings_24h', day.warnings
      ) order by p.strategy_key)
      from public.sim_portfolios p
      left join lateral (
        select r.equity_usd, r.ran_at, r.status, r.summary from public.sim_runs r
        where r.portfolio_id = p.id order by r.ran_at desc limit 1
      ) last_run on true
      left join lateral (
        select count(*) as runs, count(*) filter (where r.status = 'error') as errors,
          count(*) filter (where r.summary like '%WARN%') as warnings
        from public.sim_runs r where r.portfolio_id = p.id and r.ran_at > now() - interval '24 hours'
      ) day on true
      where p.strategy_key = any (live_keys)
    ),
    'trades', (
      select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) from (
        select s.id, s.strategy_key as key, s.symbol, s.status, s.quantity, s.entry_price, s.exit_price,
          s.trailing_stop_price, s.take_profit_price, s.notional_entry_usd, s.net_pnl_usd, s.net_pnl_pct,
          s.slippage_bps, s.entry_reason, s.exit_reason, s.opened_at, s.closed_at,
          s.signal_meta -> 'spread_bps' as spread_bps, s.signal_meta -> 'liquidity_usd' as liquidity_usd,
          s.signal_meta ? 'price_pool_address' as has_impact
        from public.sim_positions s where s.strategy_key = any (live_keys)
        order by s.status = 'open' desc, s.opened_at desc limit 300
      ) t
    ),
    'hourly', (
      select coalesce(jsonb_agg(jsonb_build_object('key', h.strategy_key, 't', h.ran_at, 'equity', h.equity_usd) order by h.ran_at), '[]'::jsonb)
      from (
        select distinct on (r.strategy_key, date_trunc('hour', r.ran_at)) r.strategy_key, r.ran_at, r.equity_usd
        from public.sim_runs r where r.strategy_key = any (live_keys) and r.status = 'ok' and r.ran_at > now() - interval '14 days'
        order by r.strategy_key, date_trunc('hour', r.ran_at), r.ran_at desc
      ) h
    ),
    'daily', (
      select coalesce(jsonb_agg(jsonb_build_object('key', p.strategy_key, 'day', d.day, 'equity', d.close_equity_usd) order by d.day), '[]'::jsonb)
      from public.sim_equity_daily d join public.sim_portfolios p on p.id = d.portfolio_id
      where p.strategy_key = any (live_keys)
    )
  );
end;
$$;

-- Same as 009, with filters for the new books and chains.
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
    "stocks": "strategy_key like ''bstocks%''", "solana": "strategy_key like ''solana%''", "bnb": "strategy_key like ''bnb%''",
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

  return result || jsonb_build_object('counts', counts, 'page_size', page_size);
end;
$$;
