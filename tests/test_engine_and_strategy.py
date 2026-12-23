from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone

from paper_sim.binance_momentum import (
    MomentumParams,
    evaluate_breakout_signal,
    select_candidate_symbols,
)
from paper_sim.engine import EngineConfig, PaperTradingEngine
from paper_sim.indicators import atr_wilder, ema, rsi_wilder, sma
from paper_sim.models import BookQuote, Candle, EntrySignal
from paper_sim.storage import MemoryStorage


class PaperEngineTests(unittest.TestCase):
    def setUp(self) -> None:
        self.storage = MemoryStorage()
        self.portfolio = self.storage.get_or_create_portfolio(
            strategy_key="binance_momentum_15m",
            display_name="Test Paper Portfolio",
            initial_cash_usd=500.0,
        )
        self.engine = PaperTradingEngine(
            EngineConfig(
                fee_rate=0.001,
                slippage_bps=5.0,
                max_position_pct=0.15,
                max_open_positions=4,
                min_notional_usd=15.0,
                max_hold_hours=36.0,
            )
        )

    def test_open_position_enforces_hardcoded_15pct_cap_and_deducts_fee(self) -> None:
        sig = EntrySignal(
            symbol="PEPEUSDT",
            market="binance_spot",
            trail_pct=3.0,
            reason="breakout test",
            score=25.0,
        )
        quote = BookQuote(symbol="PEPEUSDT", bid_price=99.95, ask_price=100.0)
        now = datetime(2026, 12, 22, 12, 0, tzinfo=timezone.utc)

        pos = self.engine.open_position(
            portfolio=self.portfolio,
            signal=sig,
            quote=quote,
            current_equity_usd=500.0,
            open_positions=[],
            now_utc=now,
        )
        self.assertIsNotNone(pos)
        assert pos is not None

        # Max 15% of $500 = $75 total cash outlay (notional + entry fee)
        self.assertAlmostEqual(self.portfolio.cash_usd, 425.0, places=5)
        self.assertAlmostEqual(pos.total_cost_usd, 75.0, places=4)
        self.assertGreater(pos.entry_fee_usd, 0.07)
        # Slippage of +5 bps on $100 ask -> $100.05 entry price
        self.assertAlmostEqual(pos.entry_price, 100.05, places=4)

    def test_trailing_stop_ratchets_up_only_and_closes_on_pullback(self) -> None:
        sig = EntrySignal(
            symbol="SOLUSDT",
            market="binance_spot",
            trail_pct=2.0,
            reason="breakout test",
            score=20.0,
        )
        now = datetime(2026, 12, 22, 12, 0, tzinfo=timezone.utc)
        pos = self.engine.open_position(
            portfolio=self.portfolio,
            signal=sig,
            quote=BookQuote(symbol="SOLUSDT", bid_price=99.95, ask_price=100.0),
            current_equity_usd=500.0,
            open_positions=[],
            now_utc=now,
        )
        assert pos is not None
        initial_stop = pos.trailing_stop_price

        # Price climbs to 110 -> stop must ratchet up to 110 * 0.98 = 107.80
        pos, closed, modified = self.engine.evaluate_open_position(
            portfolio=self.portfolio,
            position=pos,
            quote=BookQuote(symbol="SOLUSDT", bid_price=109.5, ask_price=109.6),
            interval_high=110.0,
            interval_low=101.0,
            now_utc=now + timedelta(minutes=15),
        )
        self.assertFalse(closed)
        self.assertTrue(modified)
        self.assertGreater(pos.trailing_stop_price, initial_stop)
        self.assertAlmostEqual(pos.trailing_stop_price, 107.8, places=4)

        # Price dips slightly to 108.5 (still above 107.8 stop) -> stop MUST NOT move down
        pos, closed, _ = self.engine.evaluate_open_position(
            portfolio=self.portfolio,
            position=pos,
            quote=BookQuote(symbol="SOLUSDT", bid_price=108.5, ask_price=108.6),
            interval_high=109.0,
            interval_low=108.2,
            now_utc=now + timedelta(minutes=30),
        )
        self.assertFalse(closed)
        self.assertAlmostEqual(pos.trailing_stop_price, 107.8, places=4)

        # Price drops through 107.8 stop to 107.5 -> closes with profit after fees & slippage
        pos, closed, _ = self.engine.evaluate_open_position(
            portfolio=self.portfolio,
            position=pos,
            quote=BookQuote(symbol="SOLUSDT", bid_price=107.5, ask_price=107.6),
            interval_high=108.4,
            interval_low=107.4,
            now_utc=now + timedelta(minutes=45),
        )
        self.assertTrue(closed)
        self.assertEqual(pos.status, "closed")
        self.assertEqual(pos.exit_reason, "trailing_stop")
        assert pos.net_pnl_usd is not None
        self.assertGreater(pos.net_pnl_usd, 0.0)
        self.assertEqual(self.portfolio.wins_count, 1)
        # Conservation identity: initial_cash + realized_pnl == final cash (when 0 open trades)
        self.assertAlmostEqual(
            self.portfolio.initial_cash_usd + self.portfolio.realized_pnl_usd,
            self.portfolio.cash_usd,
            places=3,
        )

    def test_flat_trade_loses_due_to_realistic_spread_slippage_and_fees(self) -> None:
        """Proves why flat green/red candle chopping bleeds capital after real costs."""
        sig = EntrySignal(
            symbol="DOGEUSDT",
            market="binance_spot",
            trail_pct=0.5,
            reason="tight chop test",
            score=10.0,
        )
        now = datetime(2026, 12, 22, 12, 0, tzinfo=timezone.utc)
        pos = self.engine.open_position(
            portfolio=self.portfolio,
            signal=sig,
            quote=BookQuote(symbol="DOGEUSDT", bid_price=99.95, ask_price=100.0),
            current_equity_usd=500.0,
            open_positions=[],
            now_utc=now,
        )
        assert pos is not None

        # Time-stop exit at exact same bid/ask quote -> net loss from spread + slippage + 2x fees
        pos, closed, _ = self.engine.evaluate_open_position(
            portfolio=self.portfolio,
            position=pos,
            quote=BookQuote(symbol="DOGEUSDT", bid_price=99.95, ask_price=100.0),
            interval_high=100.1,
            interval_low=99.8,
            now_utc=now + timedelta(hours=37),
        )
        self.assertTrue(closed)
        assert pos.net_pnl_usd is not None
        self.assertLess(pos.net_pnl_usd, 0.0)
        self.assertEqual(self.portfolio.losses_count, 1)


class CandleReplayTests(unittest.TestCase):
    def test_rising_trade_is_not_stopped_by_its_own_earlier_low(self) -> None:
        engine = PaperTradingEngine()
        portfolio = MemoryStorage().get_or_create_portfolio("s", "s", 500.0)
        start = datetime(2026, 12, 22, 12, 0, tzinfo=timezone.utc)
        base_ms = int(start.timestamp() * 1000)
        pos = engine.open_position(
            portfolio,
            EntrySignal("XUSDT", "binance_spot", trail_pct=2.0, reason="t", score=1.0),
            BookQuote("XUSDT", 100.0, 100.0),
            500.0,
            [],
            start,
        )
        assert pos is not None
        candles = [
            Candle(base_ms + i * 60_000, 100.0 + i, 101.0 + i, 100.0 + i, 101.0 + i, 1.0,
                   base_ms + (i + 1) * 60_000 - 1, 1.0)
            for i in range(-1, 10)
        ]
        for minute in (3, 6, 9):
            closed = engine.apply_new_candles(
                portfolio, pos, candles, start + timedelta(minutes=minute)
            )
            self.assertFalse(closed)
        self.assertAlmostEqual(pos.highest_price, 109.0)


class StrategyAndIndicatorTests(unittest.TestCase):
    def test_indicators_produce_valid_readings(self) -> None:
        closes = [100.0 + (i * 0.25) for i in range(110)]
        self.assertIsNotNone(sma(closes, 25))
        self.assertIsNotNone(ema(closes, 99))
        rsi = rsi_wilder(closes, 14)
        self.assertIsNotNone(rsi)
        assert rsi is not None
        self.assertGreater(rsi, 70.0)

        candles = [
            Candle(
                open_time_ms=i * 900_000,
                open=100.0 + i * 0.1,
                high=101.0 + i * 0.1,
                low=99.5 + i * 0.1,
                close=100.5 + i * 0.1,
                volume=1000.0,
                close_time_ms=(i + 1) * 900_000 - 1,
                quote_volume=100_000.0,
            )
            for i in range(30)
        ]
        atr = atr_wilder(candles, 14)
        self.assertIsNotNone(atr)
        assert atr is not None
        self.assertGreater(atr, 0.0)

    def test_breakout_signal_detects_clean_volume_breakout(self) -> None:
        candles: list[Candle] = []
        # 108 steady consolidation candles with gradual uptrend so EMA25 > EMA99 and RSI ~65
        price = 95.0
        for i in range(420):
            step = 0.05 if i % 3 != 0 else -0.04
            o = price
            c = price + step
            candles.append(
                Candle(
                    open_time_ms=i * 900_000,
                    open=o,
                    high=max(o, c) + 0.12,
                    low=min(o, c) - 0.12,
                    close=c,
                    volume=1000.0,
                    close_time_ms=(i + 1) * 900_000 - 1,
                    quote_volume=100_000.0,
                )
            )
            price = c

        # Closed breakout candle (index -2): +1.4% green candle breaking 20-bar high on 2.8x volume
        prior_20_high = max(x.high for x in candles[-20:])
        bo_open = price
        bo_close = max(prior_20_high * 1.008, bo_open * 1.014)
        bo_high = bo_close * 1.001
        bo_low = bo_open * 0.999
        candles.append(
            Candle(
                open_time_ms=420 * 900_000,
                open=bo_open,
                high=bo_high,
                low=bo_low,
                close=bo_close,
                volume=2800.0,
                close_time_ms=421 * 900_000 - 1,
                quote_volume=280_000.0,
            )
        )
        # Forming candle (index -1)
        candles.append(
            Candle(
                open_time_ms=421 * 900_000,
                open=bo_close,
                high=bo_close * 1.002,
                low=bo_close * 0.999,
                close=bo_close * 1.001,
                volume=300.0,
                close_time_ms=422 * 900_000 - 1,
                quote_volume=30_000.0,
            )
        )

        quote = BookQuote(
            symbol="PEPEUSDT",
            bid_price=bo_close * 1.0005,
            ask_price=bo_close * 1.001,
        )
        sig = evaluate_breakout_signal("PEPEUSDT", candles, quote, MomentumParams())
        self.assertIsNotNone(sig)
        assert sig is not None
        self.assertEqual(sig.symbol, "PEPEUSDT")
        self.assertGreaterEqual(sig.trail_pct, 1.8)

    def test_select_candidate_symbols_excludes_stablecoins(self) -> None:
        tickers: list[dict[str, object]] = [
            {"symbol": "USDCUSDT", "quoteVolume": "900000000", "priceChangePercent": "5.0"},
            {"symbol": "TURBOUSDT", "quoteVolume": "45000000", "priceChangePercent": "18.5"},
        ]
        selected = select_candidate_symbols(tickers, MomentumParams())
        self.assertNotIn("USDCUSDT", selected)
        self.assertIn("TURBOUSDT", selected)


if __name__ == "__main__":
    unittest.main()
