import type { BookQuote, Candle, EngineConfig, EntrySignal, PortfolioState, Position } from "./types.ts";

const MIN_PRICE = 1e-15;
const WRITE_OFF_AFTER_HOURS = 6;

export const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;
export const round4 = (v: number): number => Math.round(v * 1e4) / 1e4;
const iso = (ms: number): string => new Date(ms).toISOString();

export function computeEquity(
  portfolio: PortfolioState,
  openPositions: Position[],
  quotes: Map<string, BookQuote>,
): number {
  let openVal = 0;
  for (const pos of openPositions) {
    const q = quotes.get(pos.symbol);
    // Without a live price, assume the stop level rather than pretending nothing was lost.
    openVal += pos.quantity * (q && q.bidPrice > 0 ? q.bidPrice : pos.trailing_stop_price);
  }
  return round6(portfolio.cash_usd + openVal);
}

export function closePosition(
  feeRate: number,
  portfolio: PortfolioState,
  pos: Position,
  fillPrice: number,
  reason: string,
  closedMs: number,
): void {
  const fill = Math.max(fillPrice, MIN_PRICE);
  const gross = pos.quantity * fill;
  const exitFee = gross * feeRate;
  const totalCost = pos.notional_entry_usd + pos.entry_fee_usd;
  const netPnl = round6(gross - exitFee - totalCost);

  pos.status = "closed";
  pos.exit_price = fill;
  pos.exit_fee_usd = round6(exitFee);
  pos.net_pnl_usd = netPnl;
  pos.net_pnl_pct = round4(totalCost > 0 ? (netPnl / totalCost) * 100 : 0);
  pos.exit_reason = reason;
  pos.closed_at = iso(closedMs);

  portfolio.cash_usd = round6(portfolio.cash_usd + totalCost + netPnl);
  portfolio.total_fees_usd = round6(portfolio.total_fees_usd + exitFee);
  portfolio.realized_pnl_usd = round6(portfolio.realized_pnl_usd + netPnl);
  if (netPnl > 0) portfolio.wins_count += 1;
  else portfolio.losses_count += 1;
}

/** Locks in a little more than the costs, so that a trade saved this way does not end at zero. */
const LOCK_CUSHION = 0.001;

function ratchet(cfg: EngineConfig, pos: Position, high: number): void {
  if (high > pos.highest_price) {
    pos.highest_price = high;
    pos.trailing_stop_price = Math.max(pos.trailing_stop_price, high * (1 - pos.trail_pct / 100));
  }
  if (cfg.lockCosts === undefined) return;
  const armsAtPct = cfg.lockCosts === "trail" ? pos.trail_pct : cfg.lockCosts;
  if (pos.highest_price >= pos.entry_price * (1 + armsAtPct / 100)) {
    const kept = pos.quantity * (1 - cfg.slippageBps / 10000) * (1 - cfg.feeRate);
    const coversCosts = (pos.notional_entry_usd + pos.entry_fee_usd) / kept;
    pos.trailing_stop_price = Math.max(pos.trailing_stop_price, coversCosts * (1 + LOCK_CUSHION));
  }
}

/**
 * Applies closed one-minute candles in time order, each exactly once. A low is only ever compared
 * with the stop that existed before that candle, so an old low cannot trigger a newer, higher stop.
 * Returns true when the position closed.
 */
export function applyCandles(
  cfg: EngineConfig,
  portfolio: PortfolioState,
  pos: Position,
  candles: Candle[],
  nowMs: number,
): boolean {
  const slip = 1 - cfg.slippageBps / 10000;
  for (const c of candles) {
    if (c.openTimeMs < Date.parse(pos.last_checked_at) || c.closeTimeMs >= nowMs) continue;
    pos.last_checked_at = iso(c.closeTimeMs + 1);

    if (c.low <= pos.trailing_stop_price) {
      closePosition(cfg.feeRate, portfolio, pos, Math.min(c.open, pos.trailing_stop_price) * slip, "trailing_stop", c.closeTimeMs);
      return true;
    }
    if (pos.take_profit_price != null && c.high >= pos.take_profit_price) {
      closePosition(cfg.feeRate, portfolio, pos, pos.take_profit_price * slip, "take_profit", c.closeTimeMs);
      return true;
    }
    ratchet(cfg, pos, c.high);
    // The close comes after the high, so a close under the new stop means the stop was crossed.
    if (c.close <= pos.trailing_stop_price) {
      closePosition(cfg.feeRate, portfolio, pos, pos.trailing_stop_price * slip, "trailing_reversal", c.closeTimeMs);
      return true;
    }
  }
  return false;
}

/**
 * Applies the live quote after any candles. Returns true when the position closed.
 * Set `raiseStop` only when no candles are replayed: a mid-minute quote that raised the stop would
 * later be compared with a low from earlier in that same minute.
 */
export function applyQuote(
  cfg: EngineConfig,
  portfolio: PortfolioState,
  pos: Position,
  quote: BookQuote,
  nowMs: number,
  opts: { feeRate?: number; raiseStop?: boolean } = {},
): boolean {
  const feeRate = opts.feeRate ?? cfg.feeRate;
  const fill = quote.bidPrice * (1 - cfg.slippageBps / 10000);
  pos.data_missing_since = null;
  if (quote.bidPrice <= pos.trailing_stop_price) {
    closePosition(feeRate, portfolio, pos, fill, "trailing_stop", nowMs);
    return true;
  }
  if (pos.take_profit_price != null && quote.bidPrice >= pos.take_profit_price) {
    closePosition(feeRate, portfolio, pos, pos.take_profit_price * (1 - cfg.slippageBps / 10000), "take_profit", nowMs);
    return true;
  }
  if (opts.raiseStop) ratchet(cfg, pos, quote.bidPrice);
  if (nowMs - Date.parse(pos.opened_at) >= cfg.maxHoldHours * 3600_000) {
    closePosition(feeRate, portfolio, pos, fill, `time_stop_${Math.trunc(cfg.maxHoldHours)}h`, nowMs);
    return true;
  }
  return false;
}

/**
 * "No data" is not "worth zero". Hold the position, and only write it off once every source has
 * been silent for hours. Returns true when written off.
 */
export function handleMissingData(
  cfg: EngineConfig,
  portfolio: PortfolioState,
  pos: Position,
  nowMs: number,
): boolean {
  pos.data_missing_since ??= iso(nowMs);
  if (nowMs - Date.parse(pos.data_missing_since) < WRITE_OFF_AFTER_HOURS * 3600_000) return false;
  closePosition(cfg.feeRate, portfolio, pos, pos.entry_price * 0.175, "data_unavailable_writeoff", nowMs);
  return true;
}

export function openPosition(
  cfg: EngineConfig,
  portfolio: PortfolioState,
  signal: EntrySignal,
  quote: BookQuote,
  equityUsd: number,
  openPositions: Position[],
  nowMs: number,
): Position | null {
  if (openPositions.length >= cfg.maxOpenPositions) return null;
  if (openPositions.some((p) => p.symbol === signal.symbol)) return null;
  if (quote.askPrice <= 0) return null;

  const budget = round6(Math.min(equityUsd * cfg.maxPositionPct, portfolio.cash_usd));
  if (budget < cfg.minNotionalUsd) return null;

  const fillEntry = quote.askPrice * (1 + cfg.slippageBps / 10000);
  const notional = round6(budget / (1 + (signal.feeRate ?? cfg.feeRate)));
  const entryFee = round6(budget - notional);

  portfolio.cash_usd = round6(portfolio.cash_usd - budget);
  portfolio.total_fees_usd = round6(portfolio.total_fees_usd + entryFee);

  return {
    portfolio_id: portfolio.id,
    strategy_key: portfolio.strategy_key,
    market: signal.market,
    symbol: signal.symbol,
    status: "open",
    quantity: notional / fillEntry,
    notional_entry_usd: notional,
    entry_price: fillEntry,
    highest_price: fillEntry,
    trail_pct: signal.trailPct,
    trailing_stop_price: fillEntry * (1 - signal.trailPct / 100),
    take_profit_price: signal.takeProfitPct != null ? fillEntry * (1 + signal.takeProfitPct / 100) : null,
    exit_price: null,
    entry_fee_usd: entryFee,
    exit_fee_usd: 0,
    slippage_bps: cfg.slippageBps,
    net_pnl_usd: null,
    net_pnl_pct: null,
    entry_reason: signal.reason,
    exit_reason: null,
    signal_meta: signal.meta,
    signal_key: signal.signalKey,
    opened_at: iso(nowMs),
    closed_at: null,
    last_checked_at: iso(nowMs),
    data_missing_since: null,
  };
}

export const signedUsd = (v: number | null): string => `${(v ?? 0) >= 0 ? "+" : ""}${(v ?? 0).toFixed(2)} USD`;
