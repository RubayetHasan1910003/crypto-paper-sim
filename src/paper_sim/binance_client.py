from __future__ import annotations

import time
import urllib.error
from typing import Any

from paper_sim.http_utils import http_request
from paper_sim.models import BookQuote, Candle

# data-api.binance.vision is Binance's official global public market-data endpoint
# and is accessible from US-hosted GitHub Actions runners without HTTP 451 geoblocking.
DEFAULT_BASE_URLS: tuple[str, ...] = (
    "https://data-api.binance.vision/api/v3",
    "https://api.binance.com/api/v3",
)


class BinancePublicClient:
    """Keyless public market-data client for Binance Spot (zero third-party dependencies)."""

    def __init__(
        self,
        base_urls: tuple[str, ...] = DEFAULT_BASE_URLS,
        timeout_sec: float = 10.0,
    ) -> None:
        self._base_urls = base_urls
        self._timeout = timeout_sec

    def _get(self, path: str, params: dict[str, Any] | None = None) -> Any:
        last_err: Exception | None = None
        for base in self._base_urls:
            url = f"{base.rstrip('/')}/{path.lstrip('/')}"
            for attempt in range(2):
                try:
                    resp = http_request(
                        "GET",
                        url,
                        params=params,
                        timeout_sec=self._timeout,
                    )
                    if resp.status_code == 451:
                        last_err = RuntimeError(f"HTTP 451 geoblocked on {base}")
                        break
                    if resp.status_code in (429, 500, 502, 503, 504) and attempt == 0:
                        time.sleep(0.8)
                        continue
                    if resp.status_code >= 400:
                        raise RuntimeError(
                            f"HTTP {resp.status_code}: {resp.body_text[:250]}"
                        )
                    return resp.json()
                except (urllib.error.URLError, TimeoutError, OSError, RuntimeError) as exc:
                    last_err = exc
                    if attempt == 0:
                        time.sleep(0.5)
        raise RuntimeError(f"Binance public API call failed for {path}: {last_err}")

    def fetch_24h_tickers(self) -> list[dict[str, Any]]:
        data = self._get("ticker/24hr")
        if not isinstance(data, list):
            raise RuntimeError("Unexpected ticker/24hr payload type")
        return data

    def fetch_book_quotes(self, symbols: list[str] | None = None) -> dict[str, BookQuote]:
        data = self._get("ticker/bookTicker")
        if not isinstance(data, list):
            raise RuntimeError("Unexpected bookTicker payload type")
        wanted = set(symbols) if symbols is not None else None
        out: dict[str, BookQuote] = {}
        for item in data:
            sym = str(item.get("symbol", ""))
            if wanted is not None and sym not in wanted:
                continue
            bid = float(item.get("bidPrice", 0.0))
            ask = float(item.get("askPrice", 0.0))
            if bid > 0.0 and ask >= bid:
                out[sym] = BookQuote(symbol=sym, bid_price=bid, ask_price=ask)
        return out

    def fetch_klines(
        self,
        symbol: str,
        interval: str = "15m",
        limit: int = 120,
        start_time_ms: int | None = None,
    ) -> list[Candle]:
        params: dict[str, Any] = {"symbol": symbol, "interval": interval, "limit": limit}
        if start_time_ms is not None:
            params["startTime"] = start_time_ms
        raw = self._get("klines", params=params)
        if not isinstance(raw, list):
            raise RuntimeError(f"Unexpected klines payload for {symbol}")
        candles: list[Candle] = []
        for row in raw:
            candles.append(
                Candle(
                    open_time_ms=int(row[0]),
                    open=float(row[1]),
                    high=float(row[2]),
                    low=float(row[3]),
                    close=float(row[4]),
                    volume=float(row[5]),
                    close_time_ms=int(row[6]),
                    quote_volume=float(row[7]),
                )
            )
        return candles
