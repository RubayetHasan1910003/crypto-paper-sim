-- Phase 4: run lease, single-transaction cycle commits, whale lots, daily equity.
-- Backward compatible: the previous Edge Function keeps working until the new one is deployed.

alter table public.sim_portfolios
  add column if not exists lease_token uuid,
  add column if not exists lease_expires_at timestamptz,
  add column if not exists peak_equity_usd numeric(18, 6),
  add column if not exists max_drawdown_pct numeric(10, 4) not null default 0;

update public.sim_portfolios p
set peak_equity_usd = greatest(
  p.initial_cash_usd,
  coalesce((select max(r.equity_usd) from public.sim_runs r where r.portfolio_id = p.id), 0)
)
where p.peak_equity_usd is null;

-- Existing open trades start from now(): replaying their history against today's stop is the very bug being fixed.
alter table public.sim_positions
  add column if not exists last_checked_at timestamptz not null default now(),
  add column if not exists data_missing_since timestamptz,
  add column if not exists signal_key text;

-- Ten decimals lose precision on sub-micro-dollar tokens.
alter table public.sim_positions
  alter column entry_price type numeric(38, 18),
  alter column highest_price type numeric(38, 18),
  alter column trailing_stop_price type numeric(38, 18),
  alter column take_profit_price type numeric(38, 18),
  alter column exit_price type numeric(38, 18);

create unique index if not exists sim_positions_one_trade_per_signal_idx
  on public.sim_positions (strategy_key, signal_key)
  where signal_key is not null;

-- One row per wallet and token, so a buy sold in slices counts as one round trip.
create table if not exists public.sim_whale_lots (
  wallet_address text not null,
  token_mint text not null,
  open_tokens numeric not null default 0 check (open_tokens >= 0),
  open_cost_usd numeric not null default 0 check (open_cost_usd >= 0),
  bought_tokens numeric not null default 0 check (bought_tokens >= 0),
  realized_pnl_usd numeric not null default 0,
  opened_at timestamptz,
  last_swap_at timestamptz not null,
  last_marked_at timestamptz,
  primary key (wallet_address, token_mint)
);

create index if not exists sim_whale_lots_mark_queue_idx
  on public.sim_whale_lots (last_marked_at nulls first)
  where open_tokens > 0;

create table if not exists public.sim_equity_daily (
  portfolio_id bigint not null references public.sim_portfolios(id) on delete cascade,
  day date not null,
  open_equity_usd numeric(18, 6) not null,
  high_equity_usd numeric(18, 6) not null,
  low_equity_usd numeric(18, 6) not null,
  close_equity_usd numeric(18, 6) not null,
  btc_open_usd numeric(18, 6),
  btc_close_usd numeric(18, 6),
  runs_count integer not null default 1,
  primary key (portfolio_id, day)
);

alter table public.sim_whale_lots enable row level security;
alter table public.sim_equity_daily enable row level security;
revoke all on table public.sim_whale_lots, public.sim_equity_daily from anon, authenticated;
grant select, insert, update, delete on table public.sim_whale_lots, public.sim_equity_daily to service_role;

drop policy if exists "service_role_all_sim_whale_lots" on public.sim_whale_lots;
create policy "service_role_all_sim_whale_lots"
  on public.sim_whale_lots for all to service_role using (true) with check (true);
drop policy if exists "service_role_all_sim_equity_daily" on public.sim_equity_daily;
create policy "service_role_all_sim_equity_daily"
  on public.sim_equity_daily for all to service_role using (true) with check (true);

-- Claims the strategy for one run. Returns the portfolio row, or null while another run holds it.
create or replace function public.sim_acquire_lease(p_strategy_key text, p_ttl_seconds integer default 170)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  claimed jsonb;
begin
  update public.sim_portfolios p
  set lease_token = gen_random_uuid(),
      lease_expires_at = now() + make_interval(secs => p_ttl_seconds)
  where p.strategy_key = p_strategy_key
    and (p.lease_expires_at is null or p.lease_expires_at < now())
  returning to_jsonb(p.*) into claimed;

  if claimed is null
     and not exists (select 1 from public.sim_portfolios where strategy_key = p_strategy_key) then
    raise exception 'Unknown strategy %', p_strategy_key;
  end if;
  return claimed;
end;
$$;

-- Applies a whole cycle or nothing. The lease token acts as a fencing token against stale runs.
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
    wallet_address, observed_swaps_count, completed_roundtrips, winning_roundtrips, estimated_pnl_usd,
    total_buy_volume_usd, avg_hold_seconds, is_flagged_mev_or_wash, trust_score, last_token_symbol, last_seen_at, updated_at
  )
  select x.wallet_address, x.observed_swaps_count, x.completed_roundtrips, x.winning_roundtrips, x.estimated_pnl_usd,
    x.total_buy_volume_usd, x.avg_hold_seconds, x.is_flagged_mev_or_wash, x.trust_score, x.last_token_symbol,
    x.last_seen_at, now()
  from jsonb_to_recordset(coalesce(p_cycle -> 'whales', '[]'::jsonb)) as x(
    wallet_address text, observed_swaps_count integer, completed_roundtrips integer, winning_roundtrips integer,
    estimated_pnl_usd numeric, total_buy_volume_usd numeric, avg_hold_seconds integer,
    is_flagged_mev_or_wash boolean, trust_score numeric, last_token_symbol text, last_seen_at timestamptz
  )
  on conflict (wallet_address) do update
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
    wallet_address, token_mint, open_tokens, open_cost_usd, bought_tokens, realized_pnl_usd,
    opened_at, last_swap_at, last_marked_at
  )
  select x.wallet_address, x.token_mint, x.open_tokens, x.open_cost_usd, x.bought_tokens, x.realized_pnl_usd,
    x.opened_at, x.last_swap_at, x.last_marked_at
  from jsonb_to_recordset(coalesce(p_cycle -> 'lots', '[]'::jsonb)) as x(
    wallet_address text, token_mint text, open_tokens numeric, open_cost_usd numeric, bought_tokens numeric,
    realized_pnl_usd numeric, opened_at timestamptz, last_swap_at timestamptz, last_marked_at timestamptz
  )
  on conflict (wallet_address, token_mint) do update
  set open_tokens = excluded.open_tokens,
      open_cost_usd = excluded.open_cost_usd,
      bought_tokens = excluded.bought_tokens,
      realized_pnl_usd = excluded.realized_pnl_usd,
      opened_at = excluded.opened_at,
      last_swap_at = excluded.last_swap_at,
      last_marked_at = excluded.last_marked_at;
end;
$$;

-- Records a failed run (no trading state changes) and frees the lease if this run still holds it.
create or replace function public.sim_fail_cycle(p_strategy_key text, p_lease_token uuid, p_message text)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  insert into public.sim_runs (
    portfolio_id, strategy_key, open_positions_count, cash_usd, equity_usd, status, summary
  )
  select p.id, p.strategy_key,
    (select count(*) from public.sim_positions s where s.portfolio_id = p.id and s.status = 'open'),
    p.cash_usd,
    coalesce((select r.equity_usd from public.sim_runs r where r.portfolio_id = p.id order by r.ran_at desc limit 1), p.cash_usd),
    'error', left(p_message, 1000)
  from public.sim_portfolios p where p.strategy_key = p_strategy_key;

  update public.sim_portfolios
  set lease_token = null, lease_expires_at = null
  where strategy_key = p_strategy_key and lease_token = p_lease_token;
end;
$$;

revoke all on function public.sim_acquire_lease(text, integer) from public, anon, authenticated;
revoke all on function public.sim_commit_cycle(text, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.sim_fail_cycle(text, uuid, text) from public, anon, authenticated;
grant execute on function public.sim_acquire_lease(text, integer) to service_role;
grant execute on function public.sim_commit_cycle(text, uuid, jsonb) to service_role;
grant execute on function public.sim_fail_cycle(text, uuid, text) to service_role;

-- Run by hand once, after the new Edge Function is live. Renames the old books to an archive key
-- (nothing is deleted) and opens fresh $500 portfolios under the original keys.
create schema if not exists private;
create or replace function private.sim_start_new_epoch(p_archive_suffix text)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if p_archive_suffix !~ '^[a-z0-9_]{2,30}$' then
    raise exception 'Suffix must be 2-30 lowercase letters, digits or underscores';
  end if;
  lock table public.sim_portfolios in share row exclusive mode;
  if exists (select 1 from public.sim_portfolios where lease_expires_at > now()) then
    raise exception 'A run is in progress; try again in a minute';
  end if;

  create temporary table epoch_books on commit drop as
    select id, strategy_key, display_name, initial_cash_usd
    from public.sim_portfolios where strategy_key in ('binance_momentum_15m', 'solana_whale_copy');

  update public.sim_portfolios p
  set strategy_key = b.strategy_key || '__' || p_archive_suffix, display_name = b.display_name || ' [archived]'
  from pg_temp.epoch_books b where p.id = b.id;
  update public.sim_positions s set strategy_key = b.strategy_key || '__' || p_archive_suffix
  from pg_temp.epoch_books b where s.portfolio_id = b.id;
  update public.sim_runs r set strategy_key = b.strategy_key || '__' || p_archive_suffix
  from pg_temp.epoch_books b where r.portfolio_id = b.id;

  insert into public.sim_portfolios (strategy_key, display_name, initial_cash_usd, cash_usd, peak_equity_usd)
  select strategy_key, display_name, initial_cash_usd, initial_cash_usd, initial_cash_usd from pg_temp.epoch_books;

  -- Old reputations were inflated by the slicing bug. Keep them for reference, start clean.
  execute format('create table private.%I as table public.sim_whale_wallets', 'sim_whale_wallets__' || p_archive_suffix);
  delete from public.sim_whale_lots;
  delete from public.sim_whale_wallets;
end;
$$;
revoke all on function private.sim_start_new_epoch(text) from public;
