-- Run after dashboard_test.sql and before atomic_cycles_test.sql. Leaves no trace.
do $$
declare
  since constant timestamptz := '2026-12-23 00:00+00';
  report text;
begin
  assert not exists (select 1 from cron.job), 'log deletion is switched off';
  perform cron.schedule('paper-sim-start-epoch', '* * * * *', 'x');
  insert into public.sim_runs (portfolio_id, strategy_key, cash_usd, equity_usd, status, summary, ran_at)
    select p.id, p.strategy_key, 500, 500, 'ok', 'fine', '2026-12-24 00:00+00' from public.sim_portfolios p, generate_series(1, 20);
  insert into public.sim_whale_lots (wallet_address, token_mint, last_swap_at) values ('w', 'm', now());

  assert private.sim_start_ready_books('2026-12-25 00:00+00', since) like '%binance_momentum_15m: 0 of 20 runs%', 'runs of an older version do not count';

  -- Binance holds a trade, stocks are mid-run, Base failed once, and no whale book has held anything.
  insert into public.sim_positions (portfolio_id, strategy_key, market, symbol, status, quantity, notional_entry_usd,
    entry_price, highest_price, trail_pct, trailing_stop_price, entry_reason)
    select id, strategy_key, 'binance_spot', 'X', 'open', 1, 1, 1, 1, 1, 1, 't' from public.sim_portfolios where strategy_key like 'binance%';
  update public.sim_portfolios set lease_expires_at = now() + interval '1 minute' where strategy_key like 'bstocks%' or strategy_key ~ '^(pullback|trend|random)';
  update public.sim_runs set status = 'error' where id = (select max(id) from public.sim_runs where strategy_key like 'base%');
  report := private.sim_start_ready_books(since, since);
  assert report like '%binance_momentum_15m: trades open%' and report like '%bstocks_momentum_15m: run in progress%'
    and report like '%base_whale_copy: 20 of 20 runs, 1 failed%' and report like '%eth_whale_copy: whale watch proven in 0%', report;
  assert report not like '%started%', 'nothing starts early';

  -- One book becoming ready does not wait for the others.
  delete from public.sim_positions;
  report := private.sim_start_ready_books(since, since);
  assert report like '%binance_momentum_15m: started%' and report not like '%bstocks_momentum_15m: started%', report;
  assert (public.sim_dashboard_data((select decrypted_secret from vault.decrypted_secrets where name = 'paper_sim_dashboard_key')) -> 'strategies')
    @> '[{"key":"binance_momentum_15m","measuring":true},{"key":"bstocks_momentum_15m","measuring":false}]', 'measuring is per book';
  assert private.sim_start_ready_books(since, since) not like '%binance%', 'a started book is left alone';

  update public.sim_portfolios set lease_expires_at = null;
  update public.sim_runs set status = 'ok', open_positions_count = 1, summary = 'Scanned 10 | fine';
  update public.sim_runs set summary = 'WARN whale watch X' where id in (select id from public.sim_runs where strategy_key = 'solana_whale_copy' limit 3);
  report := private.sim_start_ready_books(since, since);
  assert report like '%solana_whale_copy: whale watch proven in 20 of 20 runs, 3 blind%' and report like '%eth_whale_copy: started%', report;
  assert exists (select 1 from cron.job), 'the starter stays while a book waits';
  update public.sim_runs set summary = 'fine';
  assert private.sim_start_ready_books(since, since) = 'solana_whale_copy: 0 of 10 scans, 0 incomplete; ', 'needs real scans';
  update public.sim_runs set summary = 'Scanned 10 | WARN trades X: HTTP 429' where strategy_key = 'solana_whale_copy';
  assert private.sim_start_ready_books(since, since) = 'solana_whale_copy: 10 of 10 scans, 10 incomplete; ', 'throttled scans block the start';
  update public.sim_runs set summary = 'Scanned 10 | fine';
  assert private.sim_start_ready_books(since, since) = 'solana_whale_copy: started; ', 'the last book starts';
  assert not exists (select 1 from cron.job), 'the starter removes itself';

  assert (select count(*) from public.sim_runs where strategy_key like '%\_\_epoch1' and strategy_key !~ '^(nojump|costsfirst|takeprofit|widestop|maxprofit|hold|swing)') = 180, 'old logs kept';
  assert (select count(*) from private.sim_whale_lots__epoch1) = 1, 'old whale lots kept';
  assert (select count(*) from public.sim_portfolios where strategy_key not like '%\_\_%' and cash_usd = 500) = 16, 'fresh books';
  raise exception 'undo';
exception when raise_exception then
  if sqlerrm <> 'undo' then raise; end if;
end $$;
