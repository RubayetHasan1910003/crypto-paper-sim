from __future__ import annotations

from datetime import datetime, timezone
from typing import Protocol

from paper_sim.models import (
    PortfolioState,
    Position,
    RunRecord,
    WhaleWalletProfile,
)


class StorageBackend(Protocol):
    def get_or_create_portfolio(
        self,
        strategy_key: str,
        display_name: str,
        initial_cash_usd: float,
    ) -> PortfolioState: ...

    def update_portfolio(self, portfolio: PortfolioState) -> None: ...

    def list_open_positions(self, strategy_key: str) -> list[Position]: ...

    def insert_position(self, position: Position) -> Position: ...

    def update_position(self, position: Position) -> None: ...

    def insert_run(self, run: RunRecord) -> None: ...

    def get_whale_wallets(
        self,
        addresses: list[str],
    ) -> dict[str, WhaleWalletProfile]: ...

    def upsert_whale_wallets(
        self,
        profiles: list[WhaleWalletProfile],
    ) -> None: ...


def parse_iso_dt(raw: str | None) -> datetime | None:
    if not raw:
        return None
    normalized = raw.replace("Z", "+00:00")
    dt = datetime.fromisoformat(normalized)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt


class MemoryStorage:
    """In-memory storage used for unit tests and keyless local dry-runs."""

    def __init__(self) -> None:
        self._portfolios: dict[str, PortfolioState] = {}
        self._positions: list[Position] = []
        self._whales: dict[str, WhaleWalletProfile] = {}
        self.runs: list[RunRecord] = []
        self._next_portfolio_id = 1
        self._next_pos_id = 1

    def get_or_create_portfolio(
        self,
        strategy_key: str,
        display_name: str,
        initial_cash_usd: float,
    ) -> PortfolioState:
        existing = self._portfolios.get(strategy_key)
        if existing is not None:
            return existing
        created = PortfolioState(
            id=self._next_portfolio_id,
            strategy_key=strategy_key,
            display_name=display_name,
            initial_cash_usd=initial_cash_usd,
            cash_usd=initial_cash_usd,
        )
        self._next_portfolio_id += 1
        self._portfolios[strategy_key] = created
        return created

    def update_portfolio(self, portfolio: PortfolioState) -> None:
        self._portfolios[portfolio.strategy_key] = portfolio

    def list_open_positions(self, strategy_key: str) -> list[Position]:
        return [
            p
            for p in self._positions
            if p.strategy_key == strategy_key and p.status == "open"
        ]

    def insert_position(self, position: Position) -> Position:
        position.id = self._next_pos_id
        self._next_pos_id += 1
        self._positions.append(position)
        return position

    def update_position(self, position: Position) -> None:
        for idx, existing in enumerate(self._positions):
            if existing.id == position.id:
                self._positions[idx] = position
                return

    def insert_run(self, run: RunRecord) -> None:
        self.runs.append(run)

    def get_whale_wallets(
        self,
        addresses: list[str],
    ) -> dict[str, WhaleWalletProfile]:
        return {
            addr: self._whales[addr]
            for addr in addresses
            if addr in self._whales
        }

    def upsert_whale_wallets(
        self,
        profiles: list[WhaleWalletProfile],
    ) -> None:
        for prof in profiles:
            self._whales[prof.wallet_address] = prof
