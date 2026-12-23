from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from paper_sim.models import BookQuote, Candle, EntrySignal, PortfolioState, Position


@dataclass(frozen=True, slots=True)
class EngineConfig:
    """Hardcoded risk and cost guardrails shared across all paper strategies."""

    fee_rate: float = 0.001  # 0.10% per side (0.20% round-trip)
    slippage_bps: float = 5.0  # 0.05% adverse fill slippage beyond top-of-book
    max_position_pct: float = 0.15  # Never risk >15% of equity in one coin
    max_open_positions: int = 4  # Maximum concurrent open positions
    min_notional_usd: float = 15.0  # Skip dust trades
    max_hold_hours: float = 36.0  # Close stagnant positions after 36h


WRITE_OFF_AFTER = timedelta(hours=6)


class PaperTradingEngine:
    def __init__(self, config: EngineConfig | None = None) -> None:
        self.config = config or EngineConfig()

    def compute_equity(
        self,
        portfolio: PortfolioState,
        open_positions: list[Position],
        quotes: dict[str, BookQuote],
    ) -> float:
        open_value = 0.0
        for pos in open_positions:
            quote = quotes.get(pos.symbol)
            has_quote = quote is not None and quote.bid_price > 0
            mark_price = quote.bid_price if has_quote else pos.trailing_stop_price
            open_value += pos.quantity * mark_price
        return round(portfolio.cash_usd + open_value, 6)

    def evaluate_open_position(
        self,
        portfolio: PortfolioState,
        position: Position,
        quote: BookQuote,
        interval_high: float,
        interval_low: float,
        now_utc: datetime | None = None,
        raise_stop: bool = True,
    ) -> tuple[Position, bool, bool]:
        """Evaluate an open position against live quote and intra-bar high/low.

        Returns (position, was_closed, was_modified).
        """
        now = now_utc or datetime.now(timezone.utc)
        slip_mult_sell = 1.0 - (self.config.slippage_bps / 10_000.0)

        # 1. Conservative check: did price hit existing trailing stop first?
        effective_low = min(quote.bid_price, interval_low)
        if effective_low <= position.trailing_stop_price:
            raw_exit = min(quote.bid_price, position.trailing_stop_price)
            fill_exit = max(raw_exit * slip_mult_sell, 1e-12)
            self._close_position(portfolio, position, fill_exit, "trailing_stop", now)
            return position, True, True

        # 2. Optional take-profit check
        effective_high = max(quote.bid_price, interval_high)
        if (
            position.take_profit_price is not None
            and effective_high >= position.take_profit_price
        ):
            raw_exit = position.take_profit_price
            fill_exit = max(raw_exit * slip_mult_sell, 1e-12)
            self._close_position(portfolio, position, fill_exit, "take_profit", now)
            return position, True, True

        # 3. Ratchet highest_price and trailing_stop_price upward (never downward)
        modified = False
        if raise_stop and effective_high > position.highest_price:
            position.highest_price = effective_high
            candidate_stop = effective_high * (1.0 - position.trail_pct / 100.0)
            if candidate_stop > position.trailing_stop_price:
                position.trailing_stop_price = candidate_stop
            modified = True

        # Check if price spiked to a new peak inside the bar and already reversed below the new stop
        if quote.bid_price <= position.trailing_stop_price:
            fill_exit = max(quote.bid_price * slip_mult_sell, 1e-12)
            self._close_position(portfolio, position, fill_exit, "trailing_reversal", now)
            return position, True, True

        # 4. Stagnation time-stop check
        age_hours = (now - position.opened_at).total_seconds() / 3600.0
        if age_hours >= self.config.max_hold_hours:
            fill_exit = max(quote.bid_price * slip_mult_sell, 1e-12)
            reason = f"time_stop_{int(self.config.max_hold_hours)}h"
            self._close_position(portfolio, position, fill_exit, reason, now)
            return position, True, True

        return position, False, modified

    def apply_new_candles(
        self,
        portfolio: PortfolioState,
        position: Position,
        candles: list[Candle],
        now_utc: datetime,
    ) -> bool:
        """Apply closed one-minute candles in time order, each exactly once.

        A low is only compared with the stop that existed before that candle, so an old low
        cannot trigger a newer, higher stop. Returns True when the position closed.
        """
        for candle in candles:
            opened = datetime.fromtimestamp(candle.open_time_ms / 1000, timezone.utc)
            closed = datetime.fromtimestamp((candle.close_time_ms + 1) / 1000, timezone.utc)
            if opened < (position.last_checked_at or position.opened_at) or closed > now_utc:
                continue
            position.last_checked_at = closed
            bar_quote = BookQuote(position.symbol, candle.close, candle.close)
            _, was_closed, _ = self.evaluate_open_position(
                portfolio, position, bar_quote, candle.high, candle.low, closed
            )
            if was_closed:
                return True
        return False

    def handle_missing_data(
        self, portfolio: PortfolioState, position: Position, now_utc: datetime
    ) -> bool:
        """Hold through a data gap; write off only after hours of silence."""
        position.data_missing_since = position.data_missing_since or now_utc
        if now_utc - position.data_missing_since < WRITE_OFF_AFTER:
            return False
        fill = max(position.entry_price * 0.175, 1e-12)
        self._close_position(portfolio, position, fill, "data_unavailable_writeoff", now_utc)
        return True

    def open_position(
        self,
        portfolio: PortfolioState,
        signal: EntrySignal,
        quote: BookQuote,
        current_equity_usd: float,
        open_positions: list[Position],
        now_utc: datetime | None = None,
    ) -> Position | None:
        now = now_utc or datetime.now(timezone.utc)
        if len(open_positions) >= self.config.max_open_positions:
            return None
        if any(p.symbol == signal.symbol for p in open_positions):
            return None
        if quote.ask_price <= 0:
            return None

        target_budget = min(
            current_equity_usd * self.config.max_position_pct,
            portfolio.cash_usd,
        )
        if target_budget < self.config.min_notional_usd:
            return None

        slip_mult_buy = 1.0 + (self.config.slippage_bps / 10_000.0)
        fill_entry_price = quote.ask_price * slip_mult_buy

        notional_entry_usd = target_budget / (1.0 + self.config.fee_rate)
        entry_fee_usd = target_budget - notional_entry_usd
        quantity = notional_entry_usd / fill_entry_price

        trailing_stop_price = fill_entry_price * (1.0 - signal.trail_pct / 100.0)
        take_profit_price = (
            fill_entry_price * (1.0 + signal.take_profit_pct / 100.0)
            if signal.take_profit_pct is not None
            else None
        )

        portfolio.cash_usd = max(0.0, round(portfolio.cash_usd - target_budget, 6))
        portfolio.total_fees_usd = round(portfolio.total_fees_usd + entry_fee_usd, 6)

        return Position(
            id=None,
            portfolio_id=portfolio.id,
            strategy_key=portfolio.strategy_key,
            market=signal.market,
            symbol=signal.symbol,
            status="open",
            quantity=quantity,
            notional_entry_usd=round(notional_entry_usd, 6),
            entry_price=fill_entry_price,
            highest_price=fill_entry_price,
            trail_pct=signal.trail_pct,
            trailing_stop_price=trailing_stop_price,
            take_profit_price=take_profit_price,
            entry_fee_usd=round(entry_fee_usd, 6),
            slippage_bps=self.config.slippage_bps,
            entry_reason=signal.reason,
            signal_meta=dict(signal.meta),
            opened_at=now,
            last_checked_at=now,
        )

    def _close_position(
        self,
        portfolio: PortfolioState,
        position: Position,
        fill_exit_price: float,
        exit_reason: str,
        now_utc: datetime,
    ) -> None:
        gross_proceeds = position.quantity * fill_exit_price
        exit_fee_usd = gross_proceeds * self.config.fee_rate
        net_proceeds = gross_proceeds - exit_fee_usd

        total_entry_cost = position.notional_entry_usd + position.entry_fee_usd
        net_pnl_usd = net_proceeds - total_entry_cost
        net_pnl_pct = (net_pnl_usd / total_entry_cost) * 100.0 if total_entry_cost > 0 else 0.0

        position.status = "closed"
        position.exit_price = fill_exit_price
        position.exit_fee_usd = round(exit_fee_usd, 6)
        position.net_pnl_usd = round(net_pnl_usd, 6)
        position.net_pnl_pct = round(net_pnl_pct, 4)
        position.exit_reason = exit_reason
        position.closed_at = now_utc

        portfolio.cash_usd = round(portfolio.cash_usd + net_proceeds, 6)
        portfolio.total_fees_usd = round(portfolio.total_fees_usd + exit_fee_usd, 6)
        portfolio.realized_pnl_usd = round(portfolio.realized_pnl_usd + net_pnl_usd, 6)
        if net_pnl_usd > 0:
            portfolio.wins_count += 1
        else:
            portfolio.losses_count += 1
