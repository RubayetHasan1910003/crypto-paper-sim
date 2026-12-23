-- Run after all migrations except 003 on a throwaway database. Any failure raises and stops.
do $$
declare
  k constant text := 'binance_momentum_15m';
  lease jsonb;
  tok uuid;
  pos_id bigint;
  buy jsonb;
  failed boolean;
begin
  lease := public.sim_acquire_lease(k);
  tok := (lease ->> 'lease_token')::uuid;
  assert tok is not null, 'first run gets the lease';
  assert public.sim_acquire_lease(k) is null, 'second run is refused';

  buy := '{"market":"binance_spot","symbol":"XUSDT","quantity":606888000000,"notional_entry_usd":74.925,"entry_price":1.23456789e-10,
    "highest_price":1.23456789e-10,"trail_pct":2,"trailing_stop_price":1.2e-10,"take_profit_price":null,"entry_fee_usd":0.075,
    "slippage_bps":5,"entry_reason":"t","signal_meta":{},"signal_key":"XUSDT:1","opened_at":"2026-12-22T12:00:00Z",
    "last_checked_at":"2026-12-22T12:00:00Z"}';

  -- Wrong cash: the insert must roll back with everything else.
  failed := false;
  begin
    perform public.sim_commit_cycle(k, tok, jsonb_build_object('inserts', jsonb_build_array(buy),
      'portfolio', '{"cash_usd":500,"realized_pnl_usd":0,"total_fees_usd":0,"wins_count":0,"losses_count":0}'::jsonb,
      'run', '{"scanned_count":1,"opened_count":1,"closed_count":0,"equity_usd":500,"summary":"s"}'::jsonb));
  exception when raise_exception then failed := true;
  end;
  assert failed, 'unbalanced cash is refused';
  assert not exists (select 1 from public.sim_positions), 'nothing was half saved';

  perform public.sim_commit_cycle(k, tok, jsonb_build_object('inserts', jsonb_build_array(buy), 'btc_price_usd', 90000,
    'portfolio', '{"cash_usd":425,"realized_pnl_usd":0,"total_fees_usd":0.075,"wins_count":0,"losses_count":0}'::jsonb,
    'run', '{"scanned_count":1,"opened_count":1,"closed_count":0,"equity_usd":450,"summary":"s"}'::jsonb));
  select id into pos_id from public.sim_positions where entry_price = 1.23456789e-10;
  assert pos_id is not null, 'tiny prices keep full precision';
  assert (select max_drawdown_pct from public.sim_portfolios where strategy_key = k) = 10, 'drawdown tracked';

  -- A stale run holding the old token cannot write.
  failed := false;
  begin
    perform public.sim_commit_cycle(k, tok, '{}'::jsonb);
  exception when raise_exception then failed := true;
  end;
  assert failed, 'old lease token is fenced off';

  tok := (public.sim_acquire_lease(k) ->> 'lease_token')::uuid;
  perform public.sim_fail_cycle(k, tok, 'ERROR: boom');
  assert (select equity_usd from public.sim_runs where status = 'error') = 450, 'errors are logged with last equity';

  tok := (public.sim_acquire_lease(k) ->> 'lease_token')::uuid;
  assert tok is not null, 'a failed run frees the lease';
  -- What a whale has sold so far is kept with the open trade, and older versions that do not send it erase nothing.
  perform public.sim_commit_cycle(k, tok, jsonb_build_object(
    'updates', jsonb_build_array(jsonb_build_object('id', pos_id, 'status', 'open', 'highest_price', 2e-10, 'trailing_stop_price', 1.9e-10,
      'exit_fee_usd', 0, 'last_checked_at', now(), 'signal_meta', '{"whale_sold":{"w":5}}'::jsonb)),
    'portfolio', '{"cash_usd":425,"realized_pnl_usd":0,"total_fees_usd":0.075,"wins_count":0,"losses_count":0}'::jsonb,
    'run', '{"scanned_count":1,"opened_count":0,"closed_count":0,"equity_usd":450,"summary":"s"}'::jsonb));
  tok := (public.sim_acquire_lease(k) ->> 'lease_token')::uuid;
  perform public.sim_commit_cycle(k, tok, jsonb_build_object(
    'updates', jsonb_build_array(jsonb_build_object('id', pos_id, 'status', 'open', 'highest_price', 2e-10, 'trailing_stop_price', 1.9e-10,
      'exit_fee_usd', 0, 'last_checked_at', now())),
    'portfolio', '{"cash_usd":425,"realized_pnl_usd":0,"total_fees_usd":0.075,"wins_count":0,"losses_count":0}'::jsonb,
    'run', '{"scanned_count":1,"opened_count":0,"closed_count":0,"equity_usd":450,"summary":"s"}'::jsonb));
  assert (select signal_meta = '{"whale_sold":{"w":5}}' from public.sim_positions where id = pos_id), 'sales survive between runs';
  tok := (public.sim_acquire_lease(k) ->> 'lease_token')::uuid;
  -- Profit that disagrees with the fill is refused, even though cash was adjusted to match it.
  failed := false;
  begin
    perform public.sim_commit_cycle(k, tok, jsonb_build_object(
      'updates', jsonb_build_array(jsonb_build_object('id', pos_id, 'status', 'closed', 'highest_price', 2e-10,
        'trailing_stop_price', 1.9e-10, 'exit_price', 1.32e-10, 'exit_fee_usd', 0.1, 'net_pnl_usd', 50, 'net_pnl_pct', 66,
        'exit_reason', 'trailing_stop', 'closed_at', now(), 'last_checked_at', now())),
      'portfolio', '{"cash_usd":550,"realized_pnl_usd":50,"total_fees_usd":0.175,"wins_count":1,"losses_count":0}'::jsonb,
      'run', '{"scanned_count":1,"opened_count":0,"closed_count":1,"equity_usd":550,"summary":"s"}'::jsonb));
  exception when raise_exception then failed := sqlerrm like 'Profit does not match%';
  end;
  assert failed, 'profit must match the fill';

  failed := false;
  begin
    perform private.sim_start_new_epoch(k, 'epoch1');
  exception when raise_exception then failed := true;
  end;
  assert failed, 'no new epoch while trades are open';

  perform public.sim_commit_cycle(k, tok, jsonb_build_object(
    'updates', jsonb_build_array(jsonb_build_object('id', pos_id, 'status', 'closed', 'highest_price', 2e-10,
      'trailing_stop_price', 1.9e-10, 'exit_price', 1.32e-10, 'exit_fee_usd', 0.1, 'net_pnl_usd', 5, 'net_pnl_pct', 6.6667,
      'exit_reason', 'trailing_stop', 'closed_at', now(), 'last_checked_at', now())),
    'portfolio', '{"cash_usd":505,"realized_pnl_usd":5,"total_fees_usd":0.175,"wins_count":1,"losses_count":0}'::jsonb,
    'run', '{"scanned_count":1,"opened_count":0,"closed_count":1,"equity_usd":505,"summary":"s"}'::jsonb));
  assert (select count(*) = 1 and bool_and(runs_count = 4 and low_equity_usd = 450 and close_equity_usd = 505 and btc_close_usd = 90000)
    from public.sim_equity_daily), 'daily equity rolled up';

  -- The same signal may not be bought twice, even after the first trade closed.
  tok := (public.sim_acquire_lease(k) ->> 'lease_token')::uuid;
  failed := false;
  begin
    perform public.sim_commit_cycle(k, tok, jsonb_build_object('inserts', jsonb_build_array(buy),
      'portfolio', '{"cash_usd":430,"realized_pnl_usd":5,"total_fees_usd":0.25,"wins_count":1,"losses_count":0}'::jsonb,
      'run', '{"scanned_count":1,"opened_count":1,"closed_count":0,"equity_usd":505,"summary":"s"}'::jsonb));
  exception when unique_violation then failed := true;
  end;
  assert failed, 'a signal trades once';
  perform public.sim_fail_cycle(k, tok, 'done');

  tok := (public.sim_acquire_lease('solana_whale_copy') ->> 'lease_token')::uuid;
  perform public.sim_commit_cycle('solana_whale_copy', tok, jsonb_build_object('btc_price_usd', null,
    'portfolio', '{"cash_usd":500,"realized_pnl_usd":0,"total_fees_usd":0,"wins_count":0,"losses_count":0}'::jsonb,
    'run', '{"scanned_count":1,"opened_count":0,"closed_count":0,"equity_usd":500,"summary":"s"}'::jsonb));
  assert (select count(*) from public.sim_equity_daily where btc_close_usd = 90000) = 2, 'both strategies get the BTC benchmark';

  -- The same address on two chains is two whales, and only the archived book's chain is reset.
  tok := (public.sim_acquire_lease('eth_whale_copy') ->> 'lease_token')::uuid;
  perform public.sim_commit_cycle('eth_whale_copy', tok, jsonb_build_object('chain', 'eth',
    'whales', '[{"wallet_address":"w","observed_swaps_count":1,"completed_roundtrips":0,"winning_roundtrips":0,"estimated_pnl_usd":0,"total_buy_volume_usd":9,"avg_hold_seconds":0,"is_flagged_mev_or_wash":false,"trust_score":7,"last_seen_at":"2026-12-23T00:00:00Z"}]'::jsonb,
    'lots', '[{"wallet_address":"w","token_mint":"m","open_tokens":1,"open_cost_usd":1,"bought_tokens":1,"realized_pnl_usd":0,"last_swap_at":"2026-12-23T00:00:00Z"}]'::jsonb,
    'portfolio', '{"cash_usd":500,"realized_pnl_usd":0,"total_fees_usd":0,"wins_count":0,"losses_count":0}'::jsonb,
    'run', '{"scanned_count":1,"opened_count":0,"closed_count":0,"equity_usd":500,"summary":"s"}'::jsonb));
  insert into public.sim_whale_wallets (wallet_address) values ('w');
  assert (select count(*) from public.sim_whale_wallets where wallet_address = 'w') = 2, 'chains do not collide';
  perform private.sim_start_new_epoch(k, 'epoch1');
  perform private.sim_start_new_epoch('solana_whale_copy', 'epoch1');
  assert (select cash_usd from public.sim_portfolios where strategy_key = k) = 500, 'fresh books';
  assert (select cash_usd from public.sim_portfolios where strategy_key = k || '__epoch1') = 505, 'old books kept';
  assert (select count(*) from public.sim_positions where strategy_key = k || '__epoch1') = 1, 'old trades kept';
  assert (select count(*) from private.sim_whale_wallets__epoch1) = 1, 'old reputations kept';
  assert not exists (select 1 from public.sim_whale_wallets where chain = 'solana'), 'reputations restart';
  assert (select trust_score from public.sim_whale_wallets where chain = 'eth') = 7 and exists (select 1 from public.sim_whale_lots where chain = 'eth'), 'other chains are untouched';
  perform private.sim_start_new_epoch('eth_whale_copy', 'epoch1');
  assert (select count(*) from private.sim_whale_wallets__epoch1) = 2, 'a second chain joins the same archive';
  assert not has_function_privilege('anon', 'public.sim_commit_cycle(text,uuid,jsonb)', 'execute'), 'anon cannot commit';
  assert has_function_privilege('service_role', 'public.sim_commit_cycle(text,uuid,jsonb)', 'execute'), 'service role can';
end $$;
