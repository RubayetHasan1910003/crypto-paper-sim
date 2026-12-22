-- Paper Trading Simulator Schema (Binance Spot Momentum + Solana DEX Whale Copy)

create table if not exists public.sim_portfolios (
  id bigint generated always as identity primary key,
  strategy_key text not null unique,
  display_name text not null,
  initial_cash_usd numeric(18, 6) not null check (initial_cash_usd > 0),
  cash_usd numeric(18, 6) not null check (cash_usd >= 0),
  realized_pnl_usd numeric(18, 6) not null default 0,
  total_fees_usd numeric(18, 6) not null default 0,
  wins_count integer not null default 0 check (wins_count >= 0),
  losses_count integer not null default 0 check (losses_count >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.sim_positions (
  id bigint generated always as identity primary key,
  portfolio_id bigint not null references public.sim_portfolios(id) on delete cascade,
  strategy_key text not null,
  market text not null check (market in ('binance_spot', 'solana_dex')),
  symbol text not null,
  status text not null check (status in ('open', 'closed')),
  quantity numeric(28, 10) not null check (quantity > 0),
  notional_entry_usd numeric(18, 6) not null check (notional_entry_usd > 0),
  entry_price numeric(24, 10) not null check (entry_price > 0),
  highest_price numeric(24, 10) not null check (highest_price > 0),
  trail_pct numeric(10, 4) not null check (trail_pct > 0),
  trailing_stop_price numeric(24, 10) not null check (trailing_stop_price > 0),
  take_profit_price numeric(24, 10),
  exit_price numeric(24, 10),
  entry_fee_usd numeric(18, 6) not null default 0,
  exit_fee_usd numeric(18, 6) not null default 0,
  slippage_bps numeric(10, 2) not null default 0,
  net_pnl_usd numeric(18, 6),
  net_pnl_pct numeric(10, 4),
  entry_reason text not null,
  exit_reason text,
  signal_meta jsonb not null default '{}'::jsonb,
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  updated_at timestamptz not null default now()
);

create index if not exists sim_positions_portfolio_id_idx
  on public.sim_positions (portfolio_id);

create unique index if not exists sim_positions_one_open_per_symbol_idx
  on public.sim_positions (strategy_key, symbol)
  where status = 'open';

create index if not exists sim_positions_status_opened_at_idx
  on public.sim_positions (strategy_key, status, opened_at desc);

create table if not exists public.sim_runs (
  id bigint generated always as identity primary key,
  portfolio_id bigint not null references public.sim_portfolios(id) on delete cascade,
  strategy_key text not null,
  scanned_count integer not null default 0,
  opened_count integer not null default 0,
  closed_count integer not null default 0,
  open_positions_count integer not null default 0,
  cash_usd numeric(18, 6) not null,
  equity_usd numeric(18, 6) not null,
  status text not null check (status in ('ok', 'error')),
  summary text not null,
  ran_at timestamptz not null default now()
);

create index if not exists sim_runs_portfolio_id_ran_at_idx
  on public.sim_runs (portfolio_id, ran_at desc);

create or replace view public.sim_scoreboard
with (security_invoker = true)
as
select
  p.strategy_key,
  p.display_name,
  round(p.initial_cash_usd, 2) as initial_usd,
  round(p.cash_usd, 2) as cash_usd,
  (select count(*) from public.sim_positions sp where sp.portfolio_id = p.id and sp.status = 'open') as open_trades,
  p.wins_count,
  p.losses_count,
  case
    when (p.wins_count + p.losses_count) > 0
    then round((p.wins_count::numeric / (p.wins_count + p.losses_count)::numeric) * 100, 2)
    else 0
  end as win_rate_pct,
  round(p.total_fees_usd, 4) as total_fees_usd,
  round(p.realized_pnl_usd, 2) as realized_pnl_usd,
  coalesce(
    (select round(r.equity_usd, 2) from public.sim_runs r where r.portfolio_id = p.id order by r.ran_at desc limit 1),
    round(p.cash_usd, 2)
  ) as latest_equity_usd,
  p.updated_at
from public.sim_portfolios p;

alter table public.sim_portfolios enable row level security;
alter table public.sim_positions enable row level security;
alter table public.sim_runs enable row level security;

revoke all on table public.sim_portfolios from anon, authenticated;
revoke all on table public.sim_positions from anon, authenticated;
revoke all on table public.sim_runs from anon, authenticated;
revoke all on table public.sim_scoreboard from anon, authenticated;

grant select, insert, update, delete on table public.sim_portfolios to service_role;
grant select, insert, update, delete on public.sim_positions to service_role;
grant select, insert, update, delete on table public.sim_runs to service_role;
grant select on table public.sim_scoreboard to service_role;
grant usage, select on all sequences in schema public to service_role;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'sim_portfolios' and policyname = 'service_role_all_sim_portfolios'
  ) then
    create policy "service_role_all_sim_portfolios"
      on public.sim_portfolios for all to service_role using (true) with check (true);
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'sim_positions' and policyname = 'service_role_all_sim_positions'
  ) then
    create policy "service_role_all_sim_positions"
      on public.sim_positions for all to service_role using (true) with check (true);
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'sim_runs' and policyname = 'service_role_all_sim_runs'
  ) then
    create policy "service_role_all_sim_runs"
      on public.sim_runs for all to service_role using (true) with check (true);
  end if;
end $$;

insert into public.sim_portfolios (strategy_key, display_name, initial_cash_usd, cash_usd)
values ('binance_momentum_15m', 'Binance 15m Momentum + Trailing Stop ($500 Paper)', 500.000000, 500.000000)
on conflict (strategy_key) do nothing;
