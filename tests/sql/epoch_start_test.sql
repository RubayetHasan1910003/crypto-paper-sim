-- Run after dashboard_test.sql and before atomic_cycles_test.sql. Leaves no trace.
do $$
begin
  assert not exists (select 1 from cron.job), 'log deletion is switched off';
  perform cron.schedule('paper-sim-start-epoch', '* * * * *', 'select private.sim_start_epoch_when_ready()');
  insert into public.sim_runs (portfolio_id, strategy_key, cash_usd, equity_usd, status, summary)
    select p.id, p.strategy_key, 500, 500, 'ok', 'fine' from public.sim_portfolios p, generate_series(1, 20);
  insert into public.sim_whale_lots (wallet_address, token_mint, last_swap_at) values ('w', 'm', now());

  insert into public.sim_positions (portfolio_id, strategy_key, market, symbol, status, quantity, notional_entry_usd,
    entry_price, highest_price, trail_pct, trailing_stop_price, entry_reason)
    select id, strategy_key, 'binance_spot', 'X', 'open', 1, 1, 1, 1, 1, 1, 't' from public.sim_portfolios limit 1;
  assert private.sim_start_epoch_when_ready('2026-12-23 00:00+00') = 'waiting: trades open', 'waits for open trades';
  delete from public.sim_positions;

  update public.sim_portfolios set lease_expires_at = now() + interval '1 minute';
  assert private.sim_start_epoch_when_ready('2026-12-23 00:00+00') = 'waiting: run in progress', 'waits for a running cycle';
  update public.sim_portfolios set lease_expires_at = null;

  update public.sim_runs set status = 'error' where id = (select max(id) from public.sim_runs);
  assert private.sim_start_epoch_when_ready('2026-12-23 00:00+00') like 'waiting: recent runs%', 'waits for healthy runs';
  update public.sim_runs set status = 'ok';

  assert private.sim_start_epoch_when_ready('2026-12-23 00:00+00') like 'waiting: whale watch proven in 0%', 'idle runs prove nothing';
  update public.sim_runs set open_positions_count = 1, ran_at = '2026-12-24 00:00+00';
  update public.sim_runs set summary = 'WARN whale watch X' where id in (select id from public.sim_runs where strategy_key = 'solana_whale_copy' limit 3);
  assert private.sim_start_epoch_when_ready('2026-12-23 00:00+00') = 'waiting: whale watch proven in 20 of 20 runs, 3 blind', 'a blind watch blocks the start';
  update public.sim_runs set summary = 'fine';

  assert private.sim_start_epoch_when_ready('2026-12-25 00:00+00') like 'waiting: recent runs%', 'runs of an older version do not count';
  assert private.sim_start_epoch_when_ready('2026-12-23 00:00+00') = 'started', 'starts when everything is ready';
  assert (select count(*) from public.sim_runs where strategy_key like '%\_\_epoch1') = 40, 'old logs kept';
  assert (select count(*) from private.sim_whale_lots__epoch1) = 1, 'old whale lots kept';
  assert (select count(*) from public.sim_portfolios where strategy_key not like '%\_\_%' and cash_usd = 500) = 2, 'fresh books';
  assert not exists (select 1 from cron.job), 'the starter removes itself';
  raise exception 'undo';
exception when raise_exception then
  if sqlerrm <> 'undo' then raise; end if;
end $$;
