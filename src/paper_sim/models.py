from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal

MarketType = Literal["binance_spot", "solana_dex"]
PositionStatus = Literal["open", "closed"]
RunStatus = Literal["ok", "error"]


@dataclass(slots=True)
class Candle:
    open_time_ms: int
    open: float
    high: float
    low: float
    close: float
    volume: float
    close_time_ms: int
    quote_volume: float


@dataclass(slots=True)
class BookQuote:
    symbol: str
    bid_price: float
    ask_price: float

    @property
    def mid_price(self) -> float:
        return (self.bid_price + self.ask_price) / 2.0

    @property
    def spread_bps(self) -> float:
        if self.bid_price <= 0:
            return 99999.0
        return ((self.ask_price - self.bid_price) / self.bid_price) * 10_000.0


@dataclass(slots=True)
class PortfolioState:
    id: int
    strategy_key: str
    display_name: str
    initial_cash_usd: float
    cash_usd: float
    realized_pnl_usd: float = 0.0
    total_fees_usd: float = 0.0
    wins_count: int = 0
    losses_count: int = 0


@dataclass(slots=True)
class Position:
    id: int | None
    portfolio_id: int
    strategy_key: str
    market: MarketType
    symbol: str
    status: PositionStatus
    quantity: float
    notional_entry_usd: float
    entry_price: float
    highest_price: float
    trail_pct: float
    trailing_stop_price: float
    entry_reason: str
    opened_at: datetime
    take_profit_price: float | None = None
    exit_price: float | None = None
    entry_fee_usd: float = 0.0
    exit_fee_usd: float = 0.0
    slippage_bps: float = 0.0
    net_pnl_usd: float | None = None
    net_pnl_pct: float | None = None
    exit_reason: str | None = None
    signal_meta: dict[str, Any] = field(default_factory=dict)
    closed_at: datetime | None = None

    @property
    def total_cost_usd(self) -> float:
        return self.notional_entry_usd + self.entry_fee_usd


@dataclass(slots=True)
class EntrySignal:
    symbol: str
    market: MarketType
    trail_pct: float
    reason: str
    score: float
    take_profit_pct: float | None = None
    meta: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class RunRecord:
    portfolio_id: int
    strategy_key: str
    scanned_count: int
    opened_count: int
    closed_count: int
    open_positions_count: int
    cash_usd: float
    equity_usd: float
    status: RunStatus
    summary: str
