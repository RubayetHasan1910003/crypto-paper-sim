from __future__ import annotations

import os
from datetime import datetime, timezone
from typing import Any, Protocol

from paper_sim.http_utils import http_request
from paper_sim.models import (
    MarketType,
    PortfolioState,
    Position,
    PositionStatus,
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


def _parse_iso_dt(raw: str | None) -> datetime | None:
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


class SupabaseRestStorage:
    """PostgREST storage client compatible with both sb_secret_ and service_role keys."""

    def __init__(
        self,
        supabase_url: str,
        secret_key: str,
        timeout_sec: float = 15.0,
    ) -> None:
        clean_url = supabase_url.strip().rstrip("/")
        if not clean_url.startswith("https://"):
            raise ValueError("SUPABASE_URL must start with https://")
        clean_key = secret_key.strip()
        if not clean_key:
            raise ValueError("SUPABASE_SECRET_KEY must not be empty")

        self._rest_base = f"{clean_url}/rest/v1"
        self._timeout = timeout_sec
        self._base_headers: dict[str, str] = {"apikey": clean_key}
        if not clean_key.startswith("sb_"):
            self._base_headers["Authorization"] = f"Bearer {clean_key}"

    @classmethod
    def from_env(cls) -> SupabaseRestStorage:
        url = os.environ.get("SUPABASE_URL", "").strip()
        key = (
            os.environ.get("SUPABASE_SECRET_KEY", "").strip()
            or os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()
        )
        if not url or not key:
            raise RuntimeError(
                "Missing SUPABASE_URL or SUPABASE_SECRET_KEY environment variables."
            )
        return cls(supabase_url=url, secret_key=key)

    def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, str] | None = None,
        json_body: Any = None,
        prefer: str | None = None,
    ) -> Any:
        headers = dict(self._base_headers)
        if prefer:
            headers["Prefer"] = prefer

        resp = http_request(
            method=method,
            url=f"{self._rest_base}/{path.lstrip('/')}",
            params=params,
            headers=headers,
            json_body=json_body,
            timeout_sec=self._timeout,
        )
        if resp.status_code >= 400:
            safe_body = resp.body_text[:400]
            raise RuntimeError(
                f"Supabase REST {method} /{path} failed with HTTP {resp.status_code}: {safe_body}"
            )
        return resp.json()

    def get_or_create_portfolio(
        self,
        strategy_key: str,
        display_name: str,
        initial_cash_usd: float,
    ) -> PortfolioState:
        rows = self._request(
            "GET",
            "sim_portfolios",
            params={"strategy_key": f"eq.{strategy_key}", "select": "*"},
        )
        if rows:
            return self._row_to_portfolio(rows[0])

        inserted = self._request(
            "POST",
            "sim_portfolios",
            json_body={
                "strategy_key": strategy_key,
                "display_name": display_name,
                "initial_cash_usd": initial_cash_usd,
                "cash_usd": initial_cash_usd,
            },
            prefer="return=representation",
        )
        return self._row_to_portfolio(inserted[0])

    def update_portfolio(self, portfolio: PortfolioState) -> None:
        now_iso = datetime.now(timezone.utc).isoformat()
        self._request(
            "PATCH",
            "sim_portfolios",
            params={"id": f"eq.{portfolio.id}"},
            json_body={
                "cash_usd": portfolio.cash_usd,
                "realized_pnl_usd": portfolio.realized_pnl_usd,
                "total_fees_usd": portfolio.total_fees_usd,
                "wins_count": portfolio.wins_count,
                "losses_count": portfolio.losses_count,
                "updated_at": now_iso,
            },
        )

    def list_open_positions(self, strategy_key: str) -> list[Position]:
        rows = self._request(
            "GET",
            "sim_positions",
            params={
                "strategy_key": f"eq.{strategy_key}",
                "status": "eq.open",
                "select": "*",
                "order": "opened_at.asc",
            },
        )
        return [self._row_to_position(r) for r in rows]

    def insert_position(self, position: Position) -> Position:
        inserted = self._request(
            "POST",
            "sim_positions",
            json_body={
                "portfolio_id": position.portfolio_id,
                "strategy_key": position.strategy_key,
                "market": position.market,
                "symbol": position.symbol,
                "status": position.status,
                "quantity": position.quantity,
                "notional_entry_usd": position.notional_entry_usd,
                "entry_price": position.entry_price,
                "highest_price": position.highest_price,
                "trail_pct": position.trail_pct,
                "trailing_stop_price": position.trailing_stop_price,
                "take_profit_price": position.take_profit_price,
                "entry_fee_usd": position.entry_fee_usd,
                "slippage_bps": position.slippage_bps,
                "entry_reason": position.entry_reason,
                "signal_meta": position.signal_meta,
                "opened_at": position.opened_at.isoformat(),
            },
            prefer="return=representation",
        )
        position.id = int(inserted[0]["id"])
        return position

    def update_position(self, position: Position) -> None:
        if position.id is None:
            raise ValueError("Cannot update a position without an ID")
        now_iso = datetime.now(timezone.utc).isoformat()
        self._request(
            "PATCH",
            "sim_positions",
            params={"id": f"eq.{position.id}"},
            json_body={
                "status": position.status,
                "highest_price": position.highest_price,
                "trailing_stop_price": position.trailing_stop_price,
                "exit_price": position.exit_price,
                "exit_fee_usd": position.exit_fee_usd,
                "net_pnl_usd": position.net_pnl_usd,
                "net_pnl_pct": position.net_pnl_pct,
                "exit_reason": position.exit_reason,
                "closed_at": position.closed_at.isoformat() if position.closed_at else None,
                "updated_at": now_iso,
            },
        )

    def insert_run(self, run: RunRecord) -> None:
        self._request(
            "POST",
            "sim_runs",
            json_body={
                "portfolio_id": run.portfolio_id,
                "strategy_key": run.strategy_key,
                "scanned_count": run.scanned_count,
                "opened_count": run.opened_count,
                "closed_count": run.closed_count,
                "open_positions_count": run.open_positions_count,
                "cash_usd": run.cash_usd,
                "equity_usd": run.equity_usd,
                "status": run.status,
                "summary": run.summary,
            },
        )

    def get_whale_wallets(
        self,
        addresses: list[str],
    ) -> dict[str, WhaleWalletProfile]:
        unique_addrs = list(dict.fromkeys(a for a in addresses if a))
        if not unique_addrs:
            return {}
        out: dict[str, WhaleWalletProfile] = {}
        # Batch in chunks of 50 to keep URL query lengths small
        for idx in range(0, len(unique_addrs), 50):
            chunk = unique_addrs[idx : idx + 50]
            in_expr = f"in.({','.join(chunk)})"
            rows = self._request(
                "GET",
                "sim_whale_wallets",
                params={"wallet_address": in_expr, "select": "*"},
            )
            for row in rows or []:
                prof = self._row_to_whale(row)
                out[prof.wallet_address] = prof
        return out

    def upsert_whale_wallets(
        self,
        profiles: list[WhaleWalletProfile],
    ) -> None:
        if not profiles:
            return
        now_iso = datetime.now(timezone.utc).isoformat()
        payload = [
            {
                "wallet_address": p.wallet_address,
                "observed_swaps_count": p.observed_swaps_count,
                "completed_roundtrips": p.completed_roundtrips,
                "winning_roundtrips": p.winning_roundtrips,
                "estimated_pnl_usd": round(p.estimated_pnl_usd, 4),
                "total_buy_volume_usd": round(p.total_buy_volume_usd, 4),
                "avg_hold_seconds": int(p.avg_hold_seconds),
                "is_flagged_mev_or_wash": p.is_flagged_mev_or_wash,
                "trust_score": round(p.trust_score, 4),
                "last_token_symbol": p.last_token_symbol,
                "last_seen_at": (
                    p.last_seen_at.isoformat() if p.last_seen_at else now_iso
                ),
                "updated_at": now_iso,
            }
            for p in profiles
        ]
        # Single batch upsert instead of N+1 requests
        for idx in range(0, len(payload), 100):
            self._request(
                "POST",
                "sim_whale_wallets",
                params={"on_conflict": "wallet_address"},
                json_body=payload[idx : idx + 100],
                prefer="resolution=merge-duplicates",
            )

    @staticmethod
    def _row_to_portfolio(row: dict[str, Any]) -> PortfolioState:
        return PortfolioState(
            id=int(row["id"]),
            strategy_key=str(row["strategy_key"]),
            display_name=str(row["display_name"]),
            initial_cash_usd=float(row["initial_cash_usd"]),
            cash_usd=float(row["cash_usd"]),
            realized_pnl_usd=float(row.get("realized_pnl_usd", 0.0)),
            total_fees_usd=float(row.get("total_fees_usd", 0.0)),
            wins_count=int(row.get("wins_count", 0)),
            losses_count=int(row.get("losses_count", 0)),
        )

    @staticmethod
    def _row_to_position(row: dict[str, Any]) -> Position:
        market_val: MarketType = (
            "solana_dex" if row["market"] == "solana_dex" else "binance_spot"
        )
        status_val: PositionStatus = "closed" if row["status"] == "closed" else "open"
        opened_dt = _parse_iso_dt(str(row["opened_at"])) or datetime.now(timezone.utc)
        closed_dt = _parse_iso_dt(row.get("closed_at"))

        return Position(
            id=int(row["id"]),
            portfolio_id=int(row["portfolio_id"]),
            strategy_key=str(row["strategy_key"]),
            market=market_val,
            symbol=str(row["symbol"]),
            status=status_val,
            quantity=float(row["quantity"]),
            notional_entry_usd=float(row["notional_entry_usd"]),
            entry_price=float(row["entry_price"]),
            highest_price=float(row["highest_price"]),
            trail_pct=float(row["trail_pct"]),
            trailing_stop_price=float(row["trailing_stop_price"]),
            take_profit_price=(
                float(row["take_profit_price"])
                if row.get("take_profit_price") is not None
                else None
            ),
            exit_price=(
                float(row["exit_price"]) if row.get("exit_price") is not None else None
            ),
            entry_fee_usd=float(row.get("entry_fee_usd", 0.0)),
            exit_fee_usd=float(row.get("exit_fee_usd", 0.0)),
            slippage_bps=float(row.get("slippage_bps", 0.0)),
            net_pnl_usd=(
                float(row["net_pnl_usd"]) if row.get("net_pnl_usd") is not None else None
            ),
            net_pnl_pct=(
                float(row["net_pnl_pct"]) if row.get("net_pnl_pct") is not None else None
            ),
            entry_reason=str(row["entry_reason"]),
            exit_reason=str(row["exit_reason"]) if row.get("exit_reason") else None,
            signal_meta=dict(row.get("signal_meta") or {}),
            opened_at=opened_dt,
            closed_at=closed_dt,
        )

    @staticmethod
    def _row_to_whale(row: dict[str, Any]) -> WhaleWalletProfile:
        return WhaleWalletProfile(
            wallet_address=str(row["wallet_address"]),
            observed_swaps_count=int(row.get("observed_swaps_count", 0)),
            completed_roundtrips=int(row.get("completed_roundtrips", 0)),
            winning_roundtrips=int(row.get("winning_roundtrips", 0)),
            estimated_pnl_usd=float(row.get("estimated_pnl_usd", 0.0)),
            total_buy_volume_usd=float(row.get("total_buy_volume_usd", 0.0)),
            avg_hold_seconds=int(row.get("avg_hold_seconds", 0)),
            is_flagged_mev_or_wash=bool(row.get("is_flagged_mev_or_wash", False)),
            trust_score=float(row.get("trust_score", 0.0)),
            last_token_symbol=(
                str(row["last_token_symbol"])
                if row.get("last_token_symbol")
                else None
            ),
            last_seen_at=_parse_iso_dt(row.get("last_seen_at")),
        )
