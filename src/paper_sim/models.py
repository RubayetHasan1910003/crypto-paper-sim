from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal

MarketType = Literal["binance_spot", "solana_dex"]
PositionStatus = Literal["open", "closed"]
RunStatus = Literal["ok", "error"]
SwapSide = Literal["buy", "sell"]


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
    # Prices up to this instant have already been applied to the stop.
    last_checked_at: datetime | None = None
    data_missing_since: datetime | None = None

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


@dataclass(slots=True)
class SolanaSwap:
    tx_hash: str
    block_number: int
    timestamp: datetime
    wallet_address: str
    side: SwapSide
    token_mint: str
    token_amount: float
    token_price_usd: float
    volume_usd: float
    pool_address: str


@dataclass(slots=True)
class SolanaTokenSnapshot:
    token_mint: str
    base_symbol: str
    token_name: str
    pool_address: str
    dex_id: str
    price_usd: float
    liquidity_usd: float
    volume_h24_usd: float
    buys_h1: int
    sells_h1: int
    price_change_h1_pct: float
    age_minutes: float

    @property
    def position_symbol(self) -> str:
        clean = "".join(ch for ch in self.base_symbol.upper() if ch.isalnum())[:10] or "SPL"
        return f"{clean}:{self.token_mint[:6]}"


@dataclass(slots=True)
class WhaleWalletProfile:
    wallet_address: str
    observed_swaps_count: int = 0
    completed_roundtrips: int = 0
    winning_roundtrips: int = 0
    estimated_pnl_usd: float = 0.0
    total_buy_volume_usd: float = 0.0
    avg_hold_seconds: int = 0
    is_flagged_mev_or_wash: bool = False
    trust_score: float = 0.0
    last_token_symbol: str | None = None
    last_seen_at: datetime | None = None
