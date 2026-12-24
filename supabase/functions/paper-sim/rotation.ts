import { BINANCE_CFG, DAY_MS, fetchDailyBars, fetchKlines, fetchQuotes, scannedCoins } from "./binance.ts";
import { runCycle } from "./cycle.ts";
import type { Lease, SupabaseDb } from "./db.ts";
import { applyQuote, closePosition, computeEquity, handleMissingData, openPosition, round4, signedUsd } from "./engine.ts";
import { errorText } from "./http.ts";
import type { Candle, CycleResult, EngineConfig, Position } from "./types.ts";

export const MAX_PROFIT_KEY = "maxprofit_weekly";

/** The whole account in four equal parts. No stop and no time limit: only the two rules below sell. */
const MAX_PROFIT_CFG: EngineConfig = { ...BINANCE_CFG, maxPositionPct: 0.25, maxHoldHours: Infinity };
/** A trail of 100% puts the stop at zero, which is how "no stop" is stored. */
const NO_STOP_PCT = 100;

// Round numbers, fixed on 2026-12-25 without testing alternatives.
const FILTER_DAYS = 50;
const RANK_DAYS = 30;
const COINS_HELD = 4;

const WEEK_MS = 7 * DAY_MS;
/** 1970-01-05, the first Monday after the Unix epoch. */
const FIRST_MONDAY_MS = 4 * DAY_MS;
const mondayOf = (ms: number): string =>
  new Date(Math.floor((ms - FIRST_MONDAY_MS) / WEEK_MS) * WEEK_MS + FIRST_MONDAY_MS).toISOString().slice(0, 10);

interface Ranked {
  symbol: string;
  risePct: number;
}

/** How far BTC's last daily close is above (+) or below (-) its 50-day average, in %. Null without fresh data. */
export function btcAboveAveragePct(candles: Candle[], nowMs: number): number | null {
  const closed = candles.filter((c) => c.closeTimeMs < nowMs);
  if (closed.length < FILTER_DAYS || nowMs - closed[closed.length - 1].closeTimeMs > DAY_MS) return null;
  const average = closed.slice(-FILTER_DAYS).reduce((a, c) => a + c.close, 0) / FILTER_DAYS;
  return (closed[closed.length - 1].close / average - 1) * 100;
}

/** Coins that rose over the last 30 closed days, strongest first. Coins without fresh or enough history are left out. */
export function rankByMonth(histories: Map<string, Candle[]>, nowMs: number): Ranked[] {
  const ranked: Ranked[] = [];
  for (const [symbol, candles] of histories) {
    const closed = candles.filter((c) => c.closeTimeMs < nowMs);
    if (closed.length <= RANK_DAYS || nowMs - closed[closed.length - 1].closeTimeMs > DAY_MS) continue;
    const risePct = (closed[closed.length - 1].close / closed[closed.length - 1 - RANK_DAYS].close - 1) * 100;
    if (risePct > 0) ranked.push({ symbol, risePct });
  }
  return ranked.sort((a, b) => b.risePct - a.risePct);
}

async function decide(db: SupabaseDb, { portfolio }: Lease): Promise<CycleResult> {
  const nowMs = Date.now();
  const week = mondayOf(nowMs);
  const cfg = MAX_PROFIT_CFG;
  const notes: string[] = [];
  const openPositions = await db.listOpenPositions(MAX_PROFIT_KEY);

  // Unknown is not "down": without BTC's history nothing is bought or sold.
  let btcPct: number | null = null;
  try {
    btcPct = btcAboveAveragePct(await fetchKlines("BTCUSDT", "1d", FILTER_DAYS + 10), nowMs);
    if (btcPct === null) notes.push("WARN BTC history is too short or old");
  } catch (e) {
    notes.push(`WARN no BTC history: ${errorText(e).slice(0, 80)}`);
  }
  const marketUp = btcPct !== null && btcPct > 0;
  if (btcPct !== null) {
    const distance = `BTC is ${Math.abs(btcPct).toFixed(1)}% ${marketUp ? "above" : "below"} its ${FILTER_DAYS}-day average`;
    notes.push(marketUp ? distance : `${distance}, so everything stays in cash`);
  }

  // Once a week, and whenever nothing is held. Ranked only on complete data: a coin that failed to load
  // must not be sold for being missing from the list.
  let candidates: string[] = [];
  let ranked: Ranked[] | null = null;
  if (marketUp && (!openPositions.length || openPositions.some((p) => p.signal_meta.week !== week))) {
    try {
      candidates = await scannedCoins();
      ranked = rankByMonth(await fetchDailyBars(candidates, RANK_DAYS + 5), nowMs);
    } catch (e) {
      notes.push(`WARN no weekly check: ${errorText(e).slice(0, 80)}`);
    }
  }

  const quotes = await fetchQuotes(new Set(["BTCUSDT", ...openPositions.map((p) => p.symbol), ...candidates]));
  const held = new Set(openPositions.map((p) => p.symbol));
  const target = ranked
    ?.filter(({ symbol }) => held.has(symbol) || (quotes.get(symbol)?.spreadBps ?? Infinity) <= 25)
    .slice(0, COINS_HELD);

  const stillOpen: Position[] = [];
  for (const pos of openPositions) {
    const q = quotes.get(pos.symbol);
    if (!q) {
      if (!handleMissingData(cfg, portfolio, pos, nowMs)) {
        notes.push(`WARN ${pos.symbol} has no price`);
        // There is no stop level to value it at, so use its cost until the price returns or it is written off.
        quotes.set(pos.symbol, { symbol: pos.symbol, bidPrice: pos.entry_price, askPrice: 0, spreadBps: Infinity });
      }
    } else {
      applyQuote(cfg, portfolio, pos, q, nowMs, { raiseStop: true });
      pos.last_checked_at = new Date(nowMs).toISOString();
      let why: string | null = null;
      if (btcPct !== null && !marketUp) why = "market_filter";
      else if (target && !target.some((t) => t.symbol === pos.symbol)) why = "rotated_out";
      if (why) closePosition(cfg.feeRate, portfolio, pos, q.bidPrice * (1 - cfg.slippageBps / 10000), why, nowMs);
    }
    if (pos.status === "closed") {
      notes.push(`EXIT ${pos.symbol} (${pos.exit_reason}: ${signedUsd(pos.net_pnl_usd)})`);
    } else {
      if (target) pos.signal_meta = { ...pos.signal_meta, week };
      stillOpen.push(pos);
    }
  }

  const opened: Position[] = [];
  if (target?.length) {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    const traded = new Set((await db.listRecentTrades(MAX_PROFIT_KEY, nowMs - DAY_MS)).map((t) => t.signal_key));
    for (const [i, { symbol, risePct }] of target.entries()) {
      const signalKey = `${symbol}:${day}`;
      if (held.has(symbol) || traded.has(signalKey)) continue;
      const signal = {
        symbol,
        market: "binance_spot" as const,
        signalKey,
        trailPct: NO_STOP_PCT,
        takeProfitPct: null,
        reason: `number ${i + 1} of ${candidates.length} coins over ${RANK_DAYS} days: +${risePct.toFixed(1)}%`,
        score: round4(risePct),
        meta: { week, rise_30d_pct: round4(risePct), btc_above_average_pct: round4(btcPct ?? 0) },
      };
      const equity = computeEquity(portfolio, stillOpen, quotes);
      const pos = openPosition(cfg, portfolio, signal, quotes.get(symbol)!, equity, stillOpen, nowMs);
      if (!pos) continue;
      opened.push(pos);
      stillOpen.push(pos);
      notes.push(`BUY ${symbol} @ ${pos.entry_price.toPrecision(6)}`);
    }
  }

  const equity = computeEquity(portfolio, stillOpen, quotes);
  return {
    portfolio,
    updates: openPositions,
    inserts: opened,
    whales: [],
    lots: [],
    btc_price_usd: quotes.get("BTCUSDT")?.bidPrice ?? null,
    run: {
      scanned_count: candidates.length,
      opened_count: opened.length,
      closed_count: openPositions.filter((p) => p.status === "closed").length,
      equity_usd: equity,
      summary: `Scanned ${candidates.length} coins | Open: ${stillOpen.length} | Equity: $${equity.toFixed(2)} (Cash: $${portfolio.cash_usd.toFixed(2)}, Fees: $${portfolio.total_fees_usd.toFixed(4)}) | ${notes.join("; ")}`,
    },
  };
}

export const runMaxProfit = (db: SupabaseDb): Promise<string> =>
  runCycle(db, MAX_PROFIT_KEY, (lease) => decide(db, lease));
