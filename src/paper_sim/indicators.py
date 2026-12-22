from __future__ import annotations

from collections.abc import Sequence

from paper_sim.models import Candle


def sma(values: Sequence[float], period: int) -> float | None:
    if period <= 0 or len(values) < period:
        return None
    window = values[-period:]
    return sum(window) / float(period)


def ema(values: Sequence[float], period: int) -> float | None:
    if period <= 0 or len(values) < period:
        return None
    multiplier = 2.0 / (float(period) + 1.0)
    current = sum(values[:period]) / float(period)
    for val in values[period:]:
        current = (val - current) * multiplier + current
    return current


def rsi_wilder(closes: Sequence[float], period: int = 14) -> float | None:
    if period <= 0 or len(closes) < period + 1:
        return None

    gains: list[float] = []
    losses: list[float] = []
    for idx in range(1, len(closes)):
        delta = closes[idx] - closes[idx - 1]
        gains.append(delta if delta > 0.0 else 0.0)
        losses.append(-delta if delta < 0.0 else 0.0)

    avg_gain = sum(gains[:period]) / float(period)
    avg_loss = sum(losses[:period]) / float(period)

    for idx in range(period, len(gains)):
        avg_gain = ((avg_gain * (period - 1)) + gains[idx]) / float(period)
        avg_loss = ((avg_loss * (period - 1)) + losses[idx]) / float(period)

    if avg_loss == 0.0:
        return 100.0 if avg_gain > 0.0 else 50.0
    rs = avg_gain / avg_loss
    return 100.0 - (100.0 / (1.0 + rs))


def atr_wilder(candles: Sequence[Candle], period: int = 14) -> float | None:
    if period <= 0 or len(candles) < period + 1:
        return None

    true_ranges: list[float] = []
    for idx in range(1, len(candles)):
        cur = candles[idx]
        prev_close = candles[idx - 1].close
        tr = max(
            cur.high - cur.low,
            abs(cur.high - prev_close),
            abs(cur.low - prev_close),
        )
        true_ranges.append(tr)

    atr = sum(true_ranges[:period]) / float(period)
    for tr in true_ranges[period:]:
        atr = ((atr * (period - 1)) + tr) / float(period)
    return atr
