-- Phase 2: Solana Whale Wallet Registry & DEX Copy-Trading Paper Portfolio

create table if not exists public.sim_whale_wallets (
  id bigint generated always as identity primary key,
  wallet_address text not null unique,
  observed_swaps_count integer not null default 0 check (observed_swaps_count >= 0),
  completed_roundtrips integer not null default 0 check (completed_roundtrips >= 0),
  winning_roundtrips integer not null default 0 check (winning_roundtrips >= 0),
  estimated_pnl_usd numeric(18, 4) not null default 0,
  total_buy_volume_usd numeric(18, 4) not null default 0 check (total_buy_volume_usd >= 0),
  avg_hold_seconds integer not null default 0 check (avg_hold_seconds >= 0),
  is_flagged_mev_or_wash boolean not null default false,
  trust_score numeric(10, 4) not null default 0,
  last_token_symbol text,
  last_seen_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists sim_whale_wallets_trust_idx
  on public.sim_whale_wallets (is_flagged_mev_or_wash, trust_score desc);

alter table public.sim_whale_wallets enable row level security;

revoke all on table public.sim_whale_wallets from anon, authenticated;
grant select, insert, update, delete on table public.sim_whale_wallets to service_role;
grant usage, select on all sequences in schema public to service_role;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'sim_whale_wallets' and policyname = 'service_role_all_sim_whale_wallets'
  ) then
    create policy "service_role_all_sim_whale_wallets"
      on public.sim_whale_wallets for all to service_role using (true) with check (true);
  end if;
end $$;

insert into public.sim_portfolios (strategy_key, display_name, initial_cash_usd, cash_usd)
values ('solana_whale_copy', 'Solana DEX Whale Copy + Anti-Rug ($500 Paper)', 500.000000, 500.000000)
on conflict (strategy_key) do nothing;
