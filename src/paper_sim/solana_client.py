from __future__ import annotations

import json
from typing import Any

from paper_sim.http_utils import http_request
from paper_sim.models import BookQuote, Candle, SolanaSwap, SolanaTokenSnapshot
from paper_sim.storage import _parse_iso_dt

import time
from datetime import datetime, timezone

GECKOTERMINAL_BASE = "https://api.geckoterminal.com/api/v2"
DEXSCREENER_BASE = "https://api.dexscreener.com"

# Base quote assets on Solana DEXes (WSOL, USDC, USDT, mSOL, JitoSOL, bSOL)
SOLANA_QUOTE_MINTS: frozenset[str] = frozenset(
    {
        "So11111111111111111111111111111111111111112",  # WSOL
        "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",  # USDC
        "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",  # USDT
        "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So",  # mSOL
        "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn",  # JitoSOL
        "bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1",  # bSOL
    }
)


def make_dex_book_quote(symbol: str, price_usd: float, liquidity_usd: float) -> BookQuote:
    """Estimate realistic DEX AMM half-spread from pool liquidity depth."""
    # Deeper pools ($250k+) have ~12 bps effective spread; shallower ($35k) ~35 bps
    if liquidity_usd >= 250_000.0:
        half_spread = 0.0006
    elif liquidity_usd >= 100_000.0:
        half_spread = 0.0010
    else:
        half_spread = 0.0018
    bid = max(price_usd * (1.0 - half_spread), 1e-12)
    ask = max(price_usd * (1.0 + half_spread), bid)
    return BookQuote(symbol=symbol, bid_price=bid, ask_price=ask)


class SolanaPublicDexClient:
    """Keyless, wallet-less public data client for Solana DEX pools and whale swaps."""

    def __init__(
        self,
        timeout_sec: float = 12.0,
        gecko_delay_sec: float = 2.20,
    ) -> None:
        self._timeout = timeout_sec
        self._gecko_delay = gecko_delay_sec
        self._last_gecko_call = 0.0

    def _get_json(self, url: str, params: dict[str, Any] | None = None, pace: bool = False) -> Any:
        if pace and self._last_gecko_call > 0.0:
            elapsed = time.monotonic() - self._last_gecko_call
            if elapsed < self._gecko_delay:
                time.sleep(self._gecko_delay - elapsed)

        backoff_schedule = (3.0, 7.0, 14.0)
        for attempt in range(len(backoff_schedule) + 1):
            resp = http_request("GET", url, params=params, timeout_sec=self._timeout)
            if pace:
                self._last_gecko_call = time.monotonic()
            if resp.status_code == 429 and attempt < len(backoff_schedule):
                time.sleep(backoff_schedule[attempt])
                continue
            if resp.status_code >= 400:
                raise RuntimeError(f"HTTP {resp.status_code} calling {url}: {resp.body_text[:240]}")
            try:
                return resp.json()
            except json.JSONDecodeError as exc:
                raise RuntimeError(f"Invalid JSON from {url}: {exc}") from exc
        raise RuntimeError(f"Rate-limited calling {url}")

    def fetch_trending_pools(self, max_pools: int = 10) -> list[dict[str, Any]]:
        payload = self._get_json(
            f"{GECKOTERMINAL_BASE}/networks/solana/trending_pools",
            params={"page": 1},
            pace=True,
        )
        rows = payload.get("data", []) if isinstance(payload, dict) else []
        out: list[dict[str, Any]] = []
        for item in rows:
            attrs = item.get("attributes") or {}
            rels = item.get("relationships") or {}
            base_id = (
                ((rels.get("base_token") or {}).get("data") or {}).get("id", "")
            )
            quote_id = (
                ((rels.get("quote_token") or {}).get("data") or {}).get("id", "")
            )
            base_mint = base_id.removeprefix("solana_") if base_id.startswith("solana_") else ""
            quote_mint = quote_id.removeprefix("solana_") if quote_id.startswith("solana_") else ""

            target_mint = ""
            if base_mint and base_mint not in SOLANA_QUOTE_MINTS:
                target_mint = base_mint
            elif quote_mint and quote_mint not in SOLANA_QUOTE_MINTS:
                target_mint = quote_mint

            pool_addr = str(attrs.get("address", ""))
            try:
                reserve_usd = float(attrs.get("reserve_in_usd") or 0.0)
            except (TypeError, ValueError):
                reserve_usd = 0.0

            if pool_addr and target_mint and reserve_usd >= 25_000.0:
                out.append(
                    {
                        "pool_address": pool_addr,
                        "token_mint": target_mint,
                        "name": str(attrs.get("name", "")),
                        "reserve_usd": reserve_usd,
                    }
                )
            if len(out) >= max_pools:
                break
        return out

    def fetch_pool_whale_swaps(
        self,
        pool_address: str,
        target_mint: str,
        min_volume_usd: float = 1000.0,
    ) -> list[SolanaSwap]:
        payload = self._get_json(
            f"{GECKOTERMINAL_BASE}/networks/solana/pools/{pool_address}/trades",
            params={"trade_volume_in_usd_greater_than": int(min_volume_usd)},
            pace=True,
        )
        rows = payload.get("data", []) if isinstance(payload, dict) else []
        swaps: list[SolanaSwap] = []
        for item in rows:
            attrs = item.get("attributes") or {}
            if attrs.get("is_anomalous") is True:
                continue
            wallet = str(attrs.get("tx_from_address", "")).strip()
            tx_hash = str(attrs.get("tx_hash", "")).strip()
            from_tok = str(attrs.get("from_token_address", "")).strip()
            to_tok = str(attrs.get("to_token_address", "")).strip()
            ts = _parse_iso_dt(attrs.get("block_timestamp"))
            if not wallet or not tx_hash or ts is None:
                continue

            try:
                vol_usd = float(attrs.get("volume_in_usd") or 0.0)
                block_num = int(attrs.get("block_number") or 0)
                if to_tok == target_mint:
                    side = "buy"
                    tok_amt = float(attrs.get("to_token_amount") or 0.0)
                    tok_price = float(attrs.get("price_to_in_usd") or 0.0)
                elif from_tok == target_mint:
                    side = "sell"
                    tok_amt = float(attrs.get("from_token_amount") or 0.0)
                    tok_price = float(attrs.get("price_from_in_usd") or 0.0)
                else:
                    continue
            except (TypeError, ValueError):
                continue

            if vol_usd <= 0.0 or tok_amt <= 0.0 or tok_price <= 0.0:
                continue

            swaps.append(
                SolanaSwap(
                    tx_hash=tx_hash,
                    block_number=block_num,
                    timestamp=ts,
                    wallet_address=wallet,
                    side=side,  # type: ignore[arg-type]
                    token_mint=target_mint,
                    token_amount=tok_amt,
                    token_price_usd=tok_price,
                    volume_usd=vol_usd,
                    pool_address=pool_address,
                )
            )
        return swaps

    def fetch_pool_ohlcv_15m(self, pool_address: str, limit: int = 6) -> list[Candle]:
        payload = self._get_json(
            f"{GECKOTERMINAL_BASE}/networks/solana/pools/{pool_address}/ohlcv/minute",
            params={"aggregate": 15, "limit": limit},
            pace=True,
        )
        raw_list = (
            ((payload.get("data") or {}).get("attributes") or {}).get("ohlcv_list") or []
            if isinstance(payload, dict)
            else []
        )
        candles: list[Candle] = []
        for row in raw_list:
            if not isinstance(row, list) or len(row) < 6:
                continue
            ts_sec = int(row[0])
            candles.append(
                Candle(
                    open_time_ms=ts_sec * 1000,
                    open=float(row[1]),
                    high=float(row[2]),
                    low=float(row[3]),
                    close=float(row[4]),
                    volume=float(row[5]),
                    close_time_ms=(ts_sec + 900) * 1000 - 1,
                    quote_volume=float(row[5]),
                )
            )
        candles.sort(key=lambda c: c.open_time_ms)
        return candles

    def fetch_token_snapshots(
        self,
        mints: list[str],
        now_utc: datetime | None = None,
    ) -> dict[str, SolanaTokenSnapshot]:
        unique_mints = list(dict.fromkeys(m for m in mints if m and m not in SOLANA_QUOTE_MINTS))
        if not unique_mints:
            return {}

        now_ms = int((now_utc or datetime.now(timezone.utc)).timestamp() * 1000)
        snapshots: dict[str, SolanaTokenSnapshot] = {}

        # DexScreener supports up to 30 comma-separated token addresses per call
        for idx in range(0, len(unique_mints), 25):
            chunk = unique_mints[idx : idx + 25]
            csv_mints = ",".join(chunk)
            payload = self._get_json(f"{DEXSCREENER_BASE}/latest/dex/tokens/{csv_mints}")
            pairs = payload.get("pairs") or [] if isinstance(payload, dict) else []

            best_pair_by_mint: dict[str, dict[str, Any]] = {}
            for pair in pairs:
                if pair.get("chainId") != "solana":
                    continue
                base_tok = pair.get("baseToken") or {}
                mint = str(base_tok.get("address", ""))
                if mint not in chunk:
                    continue
                liq_usd = float((pair.get("liquidity") or {}).get("usd") or 0.0)
                prev_best = best_pair_by_mint.get(mint)
                prev_liq = (
                    float((prev_best.get("liquidity") or {}).get("usd") or 0.0)
                    if prev_best
                    else -1.0
                )
                if liq_usd > prev_liq:
                    best_pair_by_mint[mint] = pair

            for mint, pair in best_pair_by_mint.items():
                base_tok = pair.get("baseToken") or {}
                txns_h1 = (pair.get("txns") or {}).get("h1") or {}
                vol_h24 = float((pair.get("volume") or {}).get("h24") or 0.0)
                liq_usd = float((pair.get("liquidity") or {}).get("usd") or 0.0)
                price_str = pair.get("priceUsd")
                if not price_str:
                    continue
                try:
                    price_usd = float(price_str)
                except (TypeError, ValueError):
                    continue
                if price_usd <= 0.0:
                    continue

                created_ms = pair.get("pairCreatedAt")
                if isinstance(created_ms, (int, float)) and created_ms > 0:
                    age_min = max(0.0, (now_ms - float(created_ms)) / 60_000.0)
                else:
                    age_min = 1440.0  # Older established pools sometimes omit pairCreatedAt

                chg_h1 = float((pair.get("priceChange") or {}).get("h1") or 0.0)
                snapshots[mint] = SolanaTokenSnapshot(
                    token_mint=mint,
                    base_symbol=str(base_tok.get("symbol") or "SPL"),
                    token_name=str(base_tok.get("name") or ""),
                    pool_address=str(pair.get("pairAddress") or ""),
                    dex_id=str(pair.get("dexId") or "solana_dex"),
                    price_usd=price_usd,
                    liquidity_usd=liq_usd,
                    volume_h24_usd=vol_h24,
                    buys_h1=int(txns_h1.get("buys") or 0),
                    sells_h1=int(txns_h1.get("sells") or 0),
                    price_change_h1_pct=chg_h1,
                    age_minutes=age_min,
                )
        return snapshots
