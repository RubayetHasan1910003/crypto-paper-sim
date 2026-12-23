from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone

from paper_sim.binance_client import BinancePublicClient
from paper_sim.engine import PaperTradingEngine
from paper_sim.indicators import atr_wilder, ema, rsi_wilder, sma
from paper_sim.models import BookQuote, Candle, EntrySignal, RunRecord
from paper_sim.storage import StorageBackend

STRATEGY_KEY = "binance_momentum_15m"
DISPLAY_NAME = "Binance 15m Momentum + Trailing Stop ($500 Paper)"
INITIAL_CASH_USD = 500.0

CORE_WATCHLIST: tuple[str, ...] = (
    "BTCUSDT",
    "ETHUSDT",
    "SOLUSDT",
    "DOGEUSDT",
    "PEPEUSDT",
    "SHIBUSDT",
    "BONKUSDT",
    "WIFUSDT",
    "FLOKIUSDT",
    "SUIUSDT",
    "XRPUSDT",
    "AVAXUSDT",
)

EXCLUDED_BASES: frozenset[str] = frozenset(
    {
        "USDC",
        "FDUSD",
        "TUSD",
        "USDP",
        "DAI",
        "BUSD",
        "USDE",
        "EUR",
        "GBP",
        "TRY",
        "BRL",
        "AEUR",
        "EURI",
        "PAXG",
        "WBTC",
    }
)


# EMA99 is still dominated by its seed on short histories.
MIN_BARS = 400
KLINE_LIMIT = 500


@dataclass(frozen=True, slots=True)
class MomentumParams:
    min_24h_quote_vol_usd: float = 20_000_000.0
    max_dynamic_movers: int = 12
    min_candle_body_pct: float = 0.70
    min_close_range_pos: float = 0.65
    breakout_lookback: int = 20
    min_volume_ratio: float = 1.75
    min_pre_rsi: float = 45.0
    max_pre_rsi: float = 75.0
    max_chase_above_close_pct: float = 1.50
    max_spread_bps: float = 25.0
    min_trail_pct: float = 1.80
    max_trail_pct: float = 6.00
    atr_trail_mult: float = 2.20


def select_candidate_symbols(
    tickers_24h: list[dict[str, object]],
    params: MomentumParams,
) -> list[str]:
    """Combine core majors/memecoins with top liquid 24h momentum gainers."""
    candidates: list[str] = list(CORE_WATCHLIST)
    movers: list[tuple[float, str]] = []

    for row in tickers_24h:
        symbol = str(row.get("symbol", ""))
        if not symbol.endswith("USDT"):
            continue
        base = symbol[:-4]
        if base in EXCLUDED_BASES or base.endswith(("UP", "DOWN", "BULL", "BEAR")):
            continue
        try:
            quote_vol = float(row.get("quoteVolume", 0.0))  # type: ignore[arg-type]
            pct_change = float(row.get("priceChangePercent", 0.0))  # type: ignore[arg-type]
        except (TypeError, ValueError):
            continue

        if quote_vol >= params.min_24h_quote_vol_usd and pct_change > 1.0:
            movers.append((pct_change, symbol))

    movers.sort(key=lambda item: item[0], reverse=True)
    for _, sym in movers[: params.max_dynamic_movers]:
        if sym not in candidates:
            candidates.append(sym)
    return candidates


def evaluate_breakout_signal(
    symbol: str,
    candles: list[Candle],
    quote: BookQuote,
    params: MomentumParams | None = None,
) -> EntrySignal | None:
    """Evaluate closed 15m candle for volume-backed green momentum breakout."""
    cfg = params or MomentumParams()
    if len(candles) < MIN_BARS:
        return None
    if quote.spread_bps > cfg.max_spread_bps:
        return None

    # candles[-1] is the forming live candle; candles[-2] is the most recent fully closed 15m candle
    closed_candles = candles[:-1]
    signal_candle = closed_candles[-1]
    prior_window = closed_candles[-(cfg.breakout_lookback + 1) : -1]
    if len(prior_window) < cfg.breakout_lookback or signal_candle.open <= 0:
        return None

    # 1. Solid green candle closing near the top of its range (no heavy upper-wick rejection)
    body_pct = ((signal_candle.close - signal_candle.open) / signal_candle.open) * 100.0
    if body_pct < cfg.min_candle_body_pct:
        return None

    candle_range = signal_candle.high - signal_candle.low
    if candle_range <= 0:
        return None
    close_pos = (signal_candle.close - signal_candle.low) / candle_range
    if close_pos < cfg.min_close_range_pos:
        return None

    # 2. Price breakout above prior 20 closed 15m candles (5-hour high)
    prior_high = max(c.high for c in prior_window)
    if signal_candle.close <= prior_high:
        return None

    # 3. Volume surge vs prior 20 closed candles
    avg_prior_qvol = sum(c.quote_volume for c in prior_window) / float(len(prior_window))
    if avg_prior_qvol <= 0:
        return None
    vol_ratio = signal_candle.quote_volume / avg_prior_qvol
    if vol_ratio < cfg.min_volume_ratio:
        return None

    # 4. Trend alignment and pre-breakout RSI exhaustion guard
    # Check RSI prior to the breakout bar so clean tight-base breakouts are caught
    # while multi-bar late-stage vertical pumps (already overbought) are rejected.
    closes = [c.close for c in closed_candles]
    ema_25 = ema(closes, 25)
    ema_99 = ema(closes, 99)
    sma_25 = sma(closes, 25)
    pre_rsi_14 = rsi_wilder(closes[:-1], 14)
    rsi_14 = rsi_wilder(closes, 14)
    atr_14 = atr_wilder(closed_candles, 14)

    if (
        ema_25 is None
        or ema_99 is None
        or sma_25 is None
        or pre_rsi_14 is None
        or rsi_14 is None
        or atr_14 is None
    ):
        return None

    if not (signal_candle.close > ema_25 and ema_25 >= ema_99 * 0.995):
        return None
    if not (cfg.min_pre_rsi <= pre_rsi_14 <= cfg.max_pre_rsi):
        return None

    # 5. Live execution sanity check: don't chase an overextended spike or buy a failed breakdown
    if quote.ask_price <= signal_candle.open:
        return None
    chase_pct = ((quote.ask_price - signal_candle.close) / signal_candle.close) * 100.0
    if chase_pct > cfg.max_chase_above_close_pct or chase_pct < -0.60:
        return None

    atr_pct = (atr_14 / quote.ask_price) * 100.0
    trail_pct = round(
        min(cfg.max_trail_pct, max(cfg.min_trail_pct, atr_pct * cfg.atr_trail_mult)),
        4,
    )
    score = round((vol_ratio * 10.0) + body_pct, 3)

    reason = (
        f"15m breakout +{body_pct:.2f}% | vol {vol_ratio:.1f}x | "
        f"preRSI {pre_rsi_14:.1f} | trail {trail_pct:.2f}%"
    )
    return EntrySignal(
        symbol=symbol,
        market="binance_spot",
        trail_pct=trail_pct,
        reason=reason,
        score=score,
        meta={
            "body_pct": round(body_pct, 3),
            "vol_ratio": round(vol_ratio, 2),
            "pre_rsi_14": round(pre_rsi_14, 2),
            "rsi_14": round(rsi_14, 2),
            "atr_pct": round(atr_pct, 3),
            "prior_20_high": prior_high,
            "spread_bps": round(quote.spread_bps, 2),
        },
    )


def run_binance_momentum_cycle(
    storage: StorageBackend,
    client: BinancePublicClient | None = None,
    engine: PaperTradingEngine | None = None,
    params: MomentumParams | None = None,
) -> RunRecord:
    api = client or BinancePublicClient()
    sim = engine or PaperTradingEngine()
    cfg = params or MomentumParams()
    now_utc = datetime.now(timezone.utc)

    portfolio = storage.get_or_create_portfolio(
        strategy_key=STRATEGY_KEY,
        display_name=DISPLAY_NAME,
        initial_cash_usd=INITIAL_CASH_USD,
    )
    open_positions = storage.list_open_positions(STRATEGY_KEY)

    tickers_24h = api.fetch_24h_tickers()
    candidate_symbols = select_candidate_symbols(tickers_24h, cfg)
    all_needed_symbols = list(
        dict.fromkeys([p.symbol for p in open_positions] + candidate_symbols)
    )
    quotes = api.fetch_book_quotes(all_needed_symbols)

    closed_count = 0
    closed_notes: list[str] = []
    still_open: list = []

    # Step 1: Update & check exits on all existing open positions
    for pos in open_positions:
        quote = quotes.get(pos.symbol)
        if quote is None:
            was_closed = sim.handle_missing_data(portfolio, pos, now_utc)
        else:
            pos.data_missing_since = None
            since = pos.last_checked_at or pos.opened_at
            minutes = api.fetch_klines(
                pos.symbol,
                interval="1m",
                limit=1000,
                start_time_ms=int(since.timestamp() * 1000),
            )
            was_closed = sim.apply_new_candles(portfolio, pos, minutes, now_utc)
            if not was_closed:
                _, was_closed, _ = sim.evaluate_open_position(
                    portfolio,
                    pos,
                    quote,
                    quote.bid_price,
                    quote.bid_price,
                    now_utc,
                    raise_stop=False,
                )
        storage.update_position(pos)
        if was_closed:
            closed_count += 1
            pnl = pos.net_pnl_usd or 0.0
            closed_notes.append(f"EXIT {pos.symbol} ({pos.exit_reason}: {pnl:+.2f} USD)")
        else:
            still_open.append(pos)

    # Step 2: Scan candidates for fresh 15m momentum breakouts if slots remain
    signals: list[EntrySignal] = []
    open_syms = {p.symbol for p in still_open}
    if len(still_open) < sim.config.max_open_positions:
        for sym in candidate_symbols:
            if sym in open_syms:
                continue
            quote = quotes.get(sym)
            if quote is None:
                continue
            candles = api.fetch_klines(sym, interval="15m", limit=KLINE_LIMIT)
            sig = evaluate_breakout_signal(sym, candles, quote, cfg)
            if sig is not None:
                signals.append(sig)

    signals.sort(key=lambda s: s.score, reverse=True)

    opened_count = 0
    opened_notes: list[str] = []
    for sig in signals:
        if len(still_open) >= sim.config.max_open_positions:
            break
        quote = quotes.get(sig.symbol)
        if quote is None:
            continue
        equity_now = sim.compute_equity(portfolio, still_open, quotes)
        new_pos = sim.open_position(
            portfolio=portfolio,
            signal=sig,
            quote=quote,
            current_equity_usd=equity_now,
            open_positions=still_open,
            now_utc=now_utc,
        )
        if new_pos is not None:
            saved_pos = storage.insert_position(new_pos)
            still_open.append(saved_pos)
            opened_count += 1
            opened_notes.append(f"BUY {sig.symbol} @ {saved_pos.entry_price:.6g}")

    final_equity = sim.compute_equity(portfolio, still_open, quotes)
    storage.update_portfolio(portfolio)

    notes = closed_notes + opened_notes
    note_str = "; ".join(notes) if notes else "No new breakouts or exits this cycle"
    summary = (
        f"Scanned {len(candidate_symbols)} coins | Open: {len(still_open)} | "
        f"Equity: ${final_equity:.2f} (Cash: ${portfolio.cash_usd:.2f}, "
        f"Fees: ${portfolio.total_fees_usd:.4f}) | {note_str}"
    )

    run_rec = RunRecord(
        portfolio_id=portfolio.id,
        strategy_key=STRATEGY_KEY,
        scanned_count=len(candidate_symbols),
        opened_count=opened_count,
        closed_count=closed_count,
        open_positions_count=len(still_open),
        cash_usd=portfolio.cash_usd,
        equity_usd=final_equity,
        status="ok",
        summary=summary,
    )
    storage.insert_run(run_rec)
    return run_rec
